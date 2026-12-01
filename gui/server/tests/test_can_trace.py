"""Unit and in-process WebSocket tests for bounded live CAN trace ingestion and opt-in streaming."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from conftest import is_ended, is_synced
from fake_runtime import DEFAULT_FEATURES, in_process_gui
from vehicle_sil_gui.can_trace import CAN_LIMITS, CAN_LIVE_FEATURE, CanLimits, CanTraceStore, check_can_watch
from vehicle_sil_gui.session import Session
from vehicle_sil_gui.variables_state import Rejected

ROOT = Path(__file__).resolve().parents[3]
ESBUILD = ROOT / "gui" / "web" / "node_modules" / "esbuild" / "bin" / "esbuild"
CLIENT_ENTRY = ROOT / "gui" / "client" / "src" / "index.ts"
NODE = shutil.which("node")


# ------------------------------------------------------------ CanTraceStore unit tests


def test_can_trace_store_initial_states_and_status_transitions() -> None:
    s_off = CanTraceStore(record_can=False, supported=True)
    assert s_off.summary()["state"] == "off"
    assert s_off.summary()["reason"] == "not-requested"

    s_unsup = CanTraceStore(record_can=True, supported=False)
    assert s_unsup.summary()["state"] == "off"
    assert s_unsup.summary()["reason"] == "unsupported"

    s_wait = CanTraceStore(record_can=True, supported=True)
    assert s_wait.summary()["state"] == "waiting"
    assert s_wait.summary()["reason"] is None

    assert s_wait.on_status("no_can_networks", []) is True
    assert s_wait.summary()["state"] == "off"
    assert s_wait.summary()["reason"] == "no-can-networks"
    assert s_wait.end() is False
    assert s_wait.summary()["state"] == "off"
    assert s_wait.summary()["reason"] == "no-can-networks"

    s_rec = CanTraceStore(record_can=True, supported=True)
    assert s_rec.on_status("recording", ["CAN_A", "CAN_B"]) is True
    assert s_rec.summary()["state"] == "recording"
    assert s_rec.summary()["networks"] == ["CAN_A", "CAN_B"]
    assert s_rec.on_status("ended", ["CAN_A", "CAN_B"]) is True
    assert s_rec.summary()["state"] == "ended"
    assert s_rec.end() is False


def test_can_trace_store_network_remapping_null_at_ms_and_drop_breakdown() -> None:
    store = CanTraceStore(record_can=True, supported=True)
    assert store.add_batch(
        ["CAN_A", "CAN_B"],
        [
            [1.5, 0, 0x123, 0, 2, "AABB"],
            [None, 1, 0x0CF00400, 1, 8, "0102030405060708"],
        ],
    ) is True  # waiting -> recording
    # Second batch lists networks in reversed order; canonical store indices stay stable
    assert store.add_batch(["CAN_B", "CAN_A"], [[2.0, 0, 0x18EAFF17, 1, 3, "04F000"]]) is False
    store.add_dropped({"CAN_A": 4}, {"CAN_A": 2, "CAN_B": 1}, {"CAN_B": 3})

    summary = store.summary()
    assert summary["state"] == "recording"
    assert summary["networks"] == ["CAN_A", "CAN_B"]
    assert summary["total_frames"] == 3
    assert summary["kept_frames"] == 3
    assert summary["oldest_seq"] == 1
    assert summary["latest_seq"] == 3
    assert summary["dropped"] == {
        "total": 10,
        "queue": 4,
        "stream": 3,
        "untimed": 3,
        "buffer": 0,
        "by_network": {
            "CAN_A": {"total": 6, "queue": 4, "stream": 2, "untimed": 0, "buffer": 0},
            "CAN_B": {"total": 4, "queue": 0, "stream": 1, "untimed": 3, "buffer": 0},
        },
    }

    res = store.read_after(0)
    assert res.networks == ["CAN_A", "CAN_B"]
    assert res.frames == [
        [1, 1.5, 0, 0x123, 0, 2, "AABB"],
        [2, None, 1, 0x0CF00400, 1, 8, "0102030405060708"],
        [3, 2.0, 1, 0x18EAFF17, 1, 3, "04F000"],
    ]
    assert res.client_dropped == 0
    assert res.has_more is False


def test_can_trace_store_eviction_global_per_network_and_bytes() -> None:
    # 1. Per-network eviction: flooding CAN_A does not evict CAN_B
    store = CanTraceStore(
        limits=CanLimits(max_frames=10, max_frames_per_network=3, max_bytes=1024 * 1024),
        record_can=True,
    )
    store.add_batch(["CAN_B"], [[0.0, 0, 0x100, 0, 1, "01"]])
    store.add_batch(["CAN_A"], [[float(i), 0, 0x200, 0, 1, "AA"] for i in range(1, 6)])
    assert store.kept_frames == 4  # 1 CAN_B + 3 CAN_A
    assert store.oldest_seq == 1
    assert store.latest_seq == 6
    assert store.dropped_dict()["buffer"] == 2
    assert store.dropped_dict()["by_network"]["CAN_A"]["buffer"] == 2
    assert "CAN_B" not in store.dropped_dict()["by_network"]
    read = store.read_after(0)
    assert [f[0] for f in read.frames] == [1, 4, 5, 6]

    # 2. Global max_frames eviction
    store2 = CanTraceStore(
        limits=CanLimits(max_frames=4, max_frames_per_network=10, max_bytes=1024 * 1024),
        record_can=True,
    )
    store2.add_batch(["CAN_A"], [[float(i), 0, 0x100 + i, 0, 2, "0011"] for i in range(7)])
    assert store2.kept_frames == 4
    assert store2.oldest_seq == 4
    assert store2.latest_seq == 7
    assert store2.dropped_dict()["buffer"] == 3
    assert store2.dropped_dict()["by_network"]["CAN_A"]["buffer"] == 3

    # 3. Byte-budget eviction (96 overhead + 16 hex chars = 112 bytes per 8-byte frame)
    store3 = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=100, max_bytes=250),
        record_can=True,
    )
    store3.add_batch(["CAN_A"], [[float(i), 0, 0x100, 0, 8, "0011223344556677"] for i in range(5)])
    assert store3.kept_frames == 2  # 2 * 112 = 224 <= 250; 3 * 112 = 336 > 250
    assert store3.bytes_used <= 250
    assert store3.oldest_seq == 4
    assert store3.dropped_dict()["buffer"] == 3


def test_can_trace_store_read_after_chunking_and_slow_client_drops() -> None:
    store = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=100, ws_batch_frames=4),
        record_can=True,
    )
    store.add_batch(["CAN_A"], [[float(i), 0, 0x100, 0, 1, "00"] for i in range(10)])

    r1 = store.read_after(0)
    assert [f[0] for f in r1.frames] == [1, 2, 3, 4]
    assert r1.client_dropped == 0
    assert r1.has_more is True

    r2 = store.read_after(r1.cursor)
    assert [f[0] for f in r2.frames] == [5, 6, 7, 8]
    assert r2.client_dropped == 0
    assert r2.has_more is True

    r3 = store.read_after(r2.cursor)
    assert [f[0] for f in r3.frames] == [9, 10]
    assert r3.client_dropped == 0
    assert r3.has_more is False

    # Flood beyond max_backlog (ws_batch_frames * 8 = 32)
    store.add_batch(["CAN_A"], [[float(i), 0, 0x100, 0, 1, "00"] for i in range(50)])
    # Store now has seq 1..60; client at seq 10 has backlog 50 > 32 -> skips 18 frames
    slow = store.read_after(10)
    assert slow.client_dropped == 18
    assert slow.frames[0][0] == 29
    assert len(slow.frames) == 4
    assert slow.has_more is True


def test_check_can_watch_validation_and_period_clamping() -> None:
    assert check_can_watch({"type": "watch_can"}, CAN_LIMITS) == (0, 0.1, None)
    assert check_can_watch({"type": "watch_can", "run_id": None}, CAN_LIMITS) == (0, 0.1, None)
    assert check_can_watch(
        {"type": "watch_can", "run_id": "run-1", "after_seq": 42, "period_ms": 250}, CAN_LIMITS
    ) == (42, 0.25, "run-1")
    assert check_can_watch({"type": "watch_can", "after_seq": 0, "period_ms": 1}, CAN_LIMITS) == (0, 0.05, None)
    assert check_can_watch({"type": "watch_can", "after_seq": 0, "period_ms": 99_999}, CAN_LIMITS) == (0, 5.0, None)

    for bad in (
        {"type": "watch_can", "run_id": ""},
        {"type": "watch_can", "run_id": 123},
        {"type": "watch_can", "run_id": True},
        {"type": "watch_can", "after_seq": -1},
        {"type": "watch_can", "after_seq": True},
        {"type": "watch_can", "after_seq": "0"},
        {"type": "watch_can", "after_seq": None},
        {"type": "watch_can", "period_ms": 0},
        {"type": "watch_can", "period_ms": -5},
        {"type": "watch_can", "period_ms": None},
    ):
        with pytest.raises(Rejected) as exc:
            check_can_watch(bad, CAN_LIMITS)
        assert exc.value.code == "invalid-watch"


def test_can_trace_store_disjoint_buffer_and_client_drops_including_asymmetric_multibus_and_oversized() -> None:
    # 1. Oversized single frame: accounted in dropped.buffer only, never double-counted in client_dropped
    tiny = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=100, max_bytes=150),
        record_can=True,
    )
    tiny.add_batch(["CAN_A"], [[1.0, 0, 0x100, 0, 64, "AA" * 64]])
    assert tiny.total_frames == 1
    assert tiny.kept_frames == 0
    r_tiny = tiny.read_after(0)
    assert r_tiny.frames == []
    assert r_tiny.dropped["buffer"] == 1
    assert r_tiny.client_dropped == 0
    assert r_tiny.cursor == 1
    assert r_tiny.has_more is False
    assert r_tiny.dropped["buffer"] + r_tiny.client_dropped == 1

    # 2. Single-bus late joiner exceeding both max_frames_per_network and backlog_cap
    # 120 frames, max_frames_per_network=50 -> 70 buffer-evicted, 50 kept; backlog_cap=24 -> 26 client_dropped, 24 delivered
    store = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=50, ws_batch_frames=3),
        record_can=True,
    )
    store.add_batch(["CAN_A"], [[float(i), 0, 0x100, 0, 1, "00"] for i in range(120)])
    cursor = 0
    received_seqs: list[int] = []
    total_client_dropped = 0
    while True:
        res = store.read_after(cursor)
        total_client_dropped += res.client_dropped
        received_seqs.extend(f[0] for f in res.frames)
        cursor = res.cursor
        if not res.has_more:
            break
    assert store.dropped_dict()["buffer"] == 70
    assert total_client_dropped == 26
    assert len(received_seqs) == 24
    assert received_seqs[0] == 97 and received_seqs[-1] == 120
    assert store.dropped_dict()["buffer"] + total_client_dropped + len(received_seqs) == store.total_frames

    # 3. Asymmetric multi-bus per-network eviction where raw seq span > backlog_cap, but kept frames <= backlog_cap:
    # SLOW keeps seq=1, FAST floods 600 frames with max_frames_per_network=20 (buffer=580), backlog_cap=40 -> kept=21 <= 40
    asym = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=20, ws_batch_frames=5),
        record_can=True,
    )
    asym.add_batch(["SLOW"], [[0.0, 0, 0x111, 0, 1, "01"]])
    asym.add_batch(["FAST"], [[float(i), 0, 0x222, 0, 1, "02"] for i in range(1, 601)])
    assert asym.kept_frames == 21
    assert asym.dropped_dict()["buffer"] == 580
    r_asym_0 = asym.read_after(0)
    assert r_asym_0.client_dropped == 0
    assert r_asym_0.frames[0][0] == 1  # SLOW's surviving seq=1 is preserved!
    assert r_asym_0.frames[1][0] == 582

    # Reading from after_seq=1 skips only evicted FAST holes with client_dropped=0
    r_asym_1 = asym.read_after(1)
    assert r_asym_1.client_dropped == 0
    assert r_asym_1.frames[0][0] == 582

    # 4. Asymmetric multi-bus eviction where surviving kept frames ALSO exceed backlog_cap:
    # SLOW keeps seq=1, FAST keeps 50 (evicts 50), backlog_cap=24 -> kept=51 > 24 -> client_dropped=27, received=24
    asym2 = CanTraceStore(
        limits=CanLimits(max_frames=200, max_frames_per_network=50, ws_batch_frames=3),
        record_can=True,
    )
    asym2.add_batch(["SLOW"], [[0.0, 0, 0x111, 0, 1, "01"]])
    asym2.add_batch(["FAST"], [[float(i), 0, 0x222, 0, 1, "02"] for i in range(1, 101)])
    cursor = 0
    got_seqs: list[int] = []
    client_skipped = 0
    while True:
        res = asym2.read_after(cursor)
        client_skipped += res.client_dropped
        got_seqs.extend(f[0] for f in res.frames)
        cursor = res.cursor
        if not res.has_more:
            break
    assert asym2.dropped_dict()["buffer"] == 50
    assert client_skipped == 27
    assert len(got_seqs) == 24
    assert asym2.dropped_dict()["buffer"] + client_skipped + len(got_seqs) == asym2.total_frames


# ------------------------------------------------------------ Session Events v4 ingestion


def test_session_ingests_can_events_without_generic_ws_events_or_seq_gaps() -> None:
    sess = Session("r1", "simulation.yaml", [], 1, False, intent={"record_can": True})
    assert sess.summary()["can"]["state"] == "waiting"

    m1 = sess.feed_event({"event": "can_status", "seq": 1, "t_ms": 10, "state": "recording", "networks": ["CAN_A"]}, 80)
    assert len(m1) == 1 and m1[0]["type"] == "can_status" and m1[0]["can"]["state"] == "recording"

    m2 = sess.feed_event({
        "event": "can_batch", "seq": 2, "t_ms": 20, "networks": ["CAN_A"],
        "frames": [[5.0, 0, 0x123, 0, 2, "ABCD"]],
    }, 100)
    assert m2 == []

    m3 = sess.feed_event({
        "event": "can_dropped", "seq": 3, "t_ms": 30,
        "count": 5, "queue": {"CAN_A": 2}, "stream": {"CAN_A": 3}, "untimed": {},
    }, 90)
    assert m3 == []

    # Subsequent regular event sees last_seq == 3 (no seq-order/seq-gap problem)
    m4 = sess.feed_event({"event": "phase", "seq": 4, "t_ms": 40, "phase": "running"}, 60)
    assert [m["type"] for m in m4] == ["event"]
    assert sess.last_seq == 4
    assert sess.problems == []
    assert sess.summary()["can"]["total_frames"] == 1
    assert sess.summary()["can"]["dropped"]["total"] == 5

    # Invalid CAN event produces bad-event problem
    m_bad = sess.feed_event({"event": "can_batch", "seq": 5, "t_ms": 50, "networks": [], "frames": [[1.0, 0, 1, 0, 0, ""]]}, 80)
    assert m_bad[0]["type"] == "error" and m_bad[0]["code"] == "bad-event"


# ------------------------------------------------------------ In-process WS gateway & slow-client tests


def test_ws_opt_in_can_streaming_limits_and_isolation() -> None:
    async def scenario() -> None:
        async with in_process_gui(can_limits=CanLimits(ws_period_ms_min=50, ws_period_ms_default=50)) as g:
            status, app = await g.client.get("api/app")
            assert status == 200
            assert app["limits"]["can"]["max_frames"] == 20_000
            assert app["limits"]["can"]["ws_batch_frames"] == 512

            watcher = await g.client.ws()
            bystander = await g.client.ws()
            await watcher.until(is_synced)
            await bystander.until(is_synced)

            await watcher.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=started["run_id"], id=1)
            run.emit("can_status", run=started["run_id"], state="recording", networks=["CAN_A"])
            run.emit("can_batch", run=started["run_id"], networks=["CAN_A"], frames=[
                [1.0, 0, 0x101, 0, 2, "0102"],
                [2.5, 0, 0x0CF00400, 1, 8, "0000001027000000"],
            ])
            run.emit("can_dropped", run=started["run_id"], count=2, queue={"CAN_A": 1}, stream={"CAN_A": 1}, untimed={})

            got = await watcher.until(lambda m: m["type"] == "can_frames" and len(m["frames"]) == 2)
            frame_msg = got[-1]
            assert "stream_seq" not in frame_msg
            assert frame_msg["run_id"] == started["run_id"]
            assert frame_msg["networks"] == ["CAN_A"]
            assert [f[0] for f in frame_msg["frames"]] == [1, 2]
            assert frame_msg["client_dropped"] == 0
            assert frame_msg["has_more"] is False

            # Unwatch stops further CAN frames
            await watcher.send({"type": "unwatch_can"})
            await asyncio.sleep(0.05)
            run.emit("can_batch", run=started["run_id"], networks=["CAN_A"], frames=[[3.0, 0, 0x102, 0, 1, "FF"]])
            run.emit("can_status", run=started["run_id"], state="ended", networks=["CAN_A"])
            run.emit("result", run=started["run_id"], result={"result": "passed", "ok": True})
            await run.finish()

            await watcher.until(is_ended)
            await bystander.until(is_ended)

            # Bystander received can_status, NEVER received can_frames or generic can_batch event
            assert any(m["type"] == "can_status" for m in bystander.received)
            assert not any(m["type"] == "can_frames" for m in bystander.received)
            assert not any(
                m["type"] == "event" and m["event"]["event"] in ("can_status", "can_batch", "can_dropped")
                for m in bystander.received
            )
            # Watcher did not receive frame seq 3 after unwatch_can
            watcher_seqs = [f[0] for m in watcher.received if m["type"] == "can_frames" for f in m["frames"]]
            assert 3 not in watcher_seqs

            await watcher.close()
            await bystander.close()

    asyncio.run(scenario())


def test_ws_slow_client_drop_accounting_and_buffer_flood_isolation() -> None:
    async def scenario() -> None:
        tight = CanLimits(
            max_frames=30,
            max_frames_per_network=30,
            ws_batch_frames=5,
            ws_period_ms_min=50,
            ws_period_ms_default=50,
        )
        async with in_process_gui(can_limits=tight) as g:
            sock = await g.client.ws()
            await sock.until(is_synced)
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=started["run_id"], id=1)
            run.emit("can_status", run=started["run_id"], state="recording", networks=["CAN_A"])
            # Flood 100 frames into a 30-frame server ring before watching -> 70 buffer-evicted, oldest_seq = 71
            run.emit("can_batch", run=started["run_id"], networks=["CAN_A"], frames=[
                [float(i), 0, 0x100 + (i % 16), 0, 2, "BEEF"] for i in range(100)
            ])
            assert g.server.runs.session is not None
            assert g.server.runs.session.can_trace.kept_frames == 30
            assert g.server.runs.session.can_trace.oldest_seq == 71

            # Client asks for after_seq=0 -> 70 server buffer-evicted, 30 surviving <= backlog_cap(40) -> client_dropped=0
            await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            got = await sock.until(lambda m: m["type"] == "can_frames")
            first = got[-1]
            assert first["client_dropped"] == 0
            assert first["dropped"]["buffer"] == 70
            assert first["frames"][0][0] == 71
            assert len(first["frames"]) == 5
            assert first["has_more"] is True
            assert not any(m["type"] == "resync" for m in sock.received)

            # Invalid watch_can produces error without disconnecting
            await sock.send({"type": "watch_can", "after_seq": -5})
            err = await sock.until(lambda m: m["type"] == "error")
            assert err[-1]["code"] == "invalid-watch"

            run.emit("result", run=started["run_id"], result={"result": "passed", "ok": True})
            await run.finish()
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(scenario())


def test_can_status_visibility_reasons_not_requested_unsupported_and_no_networks() -> None:
    async def scenario() -> None:
        # 1. not-requested
        async with in_process_gui() as g:
            st, started = await g.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            _, sess_body = await g.client.get("api/session")
            assert sess_body["session"]["can"]["state"] == "off"
            assert sess_body["session"]["can"]["reason"] == "not-requested"
            await g.runtime.runs[-1].finish()

        # 2. unsupported (launcher lacks "can-live")
        no_can_live = tuple(f for f in DEFAULT_FEATURES if f != CAN_LIVE_FEATURE)
        async with in_process_gui(features=no_can_live) as g:
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            _, sess_body = await g.client.get("api/session")
            assert sess_body["session"]["can"]["state"] == "off"
            assert sess_body["session"]["can"]["reason"] == "unsupported"
            await g.runtime.runs[-1].finish()

        # 3. no-can-networks from launcher can_status
        async with in_process_gui() as g:
            sock = await g.client.ws()
            await sock.until(is_synced)
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=started["run_id"], id=1)
            run.emit("can_status", run=started["run_id"], state="no_can_networks", networks=[])
            got = await sock.until(lambda m: m["type"] == "can_status")
            assert got[-1]["can"]["state"] == "off"
            assert got[-1]["can"]["reason"] == "no-can-networks"
            await run.finish()
            await sock.close()

    asyncio.run(scenario())


def test_ws_watch_can_resets_after_seq_on_run_id_mismatch_and_silence_stream_seq_order() -> None:
    async def scenario() -> None:
        async with in_process_gui(can_limits=CanLimits(ws_period_ms_min=50, ws_period_ms_default=50)) as g:
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=started["run_id"], id=1)
            run.emit("can_status", run=started["run_id"], state="recording", networks=["CAN_A"])
            run.emit(
                "can_batch",
                run=started["run_id"],
                networks=["CAN_A"],
                frames=[[float(i), 0, 0x100, 0, 1, "AA"] for i in range(1, 21)],
            )

            # Reconnecting client sends stale run_id + after_seq=15 -> server resets after_seq to 0 and delivers 1..20
            sock = await g.client.ws()
            await sock.until(is_synced)
            await sock.send({"type": "watch_can", "run_id": "stale-run-id", "after_seq": 15, "period_ms": 50})
            got = await sock.until(lambda m: m["type"] == "can_frames" and len(m["frames"]) == 20)
            assert [f[0] for f in got[-1]["frames"]] == list(range(1, 21))
            assert got[-1]["client_dropped"] == 0

            # Silence recovery followed by can_status must have strictly ascending stream_seq
            assert g.server.runs.session is not None
            g.server.runs.session.silent_s = 12
            before_count = len(sock.received)
            run.emit("can_status", run=started["run_id"], state="ended", networks=["CAN_A"])
            await sock.until(lambda m: m["type"] == "can_status" and m["can"]["state"] == "ended")
            tail = [m for m in sock.received[before_count:] if "stream_seq" in m]
            seqs = [m["stream_seq"] for m in tail]
            assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)

            run.emit("result", run=started["run_id"], result={"result": "passed", "ok": True})
            await run.finish()
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(scenario())


@pytest.mark.skipif(
    NODE is None or not ESBUILD.is_file(),
    reason="requires node and gui/web/node_modules esbuild",
)
def test_real_gui_client_reconnect_and_connected_run_switch_regression(tmp_path: Path) -> None:
    """Real GuiServer + real GuiClient (default batchMs=100) regression for B1 (reconnect) and B2 (connected burst)."""
    assert NODE is not None
    bundle_path = tmp_path / "vehicle-sil-gui-client.mjs"
    built = subprocess.run(
        [
            NODE,
            str(ESBUILD),
            str(CLIENT_ENTRY),
            "--bundle",
            "--format=esm",
            "--platform=neutral",
            "--target=es2022",
            f"--outfile={bundle_path}",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        stdin=subprocess.DEVNULL,
    )
    assert built.returncode == 0, built.stderr
    bundle_url = bundle_path.resolve().as_uri()
    node_script = f"""
import readline from 'node:readline';
import {{ createClient }} from {json.dumps(bundle_url)};

const [baseUrl, token] = process.argv.slice(1);
const client = createClient({{ baseUrl, token }});
client.connect();
const stopWatch = client.can.watch({{ periodMs: 50 }});

const snapSummary = () => {{
  const s = client.can.state();
  return {{
    runId: s.runId,
    frames: s.frames.length,
    firstSeq: s.frames[0]?.seq ?? null,
    lastSeq: s.frames.at(-1)?.seq ?? null,
    latestSeq: s.latestSeq,
    clientDropped: s.clientDropped,
    connection: client.connection.state.get(),
  }};
}};

const waitFor = (pred, timeoutMs = 15000) => new Promise((resolve, reject) => {{
  const check = () => {{
    const s = snapSummary();
    if (pred(s)) {{
      clearTimeout(timer);
      unsubCan();
      unsubConn();
      resolve(s);
    }}
  }};
  const timer = setTimeout(() => {{
    unsubCan();
    unsubConn();
    reject(new Error('timeout waiting; last=' + JSON.stringify(snapSummary())));
  }}, timeoutMs);
  const unsubCan = client.can.subscribe(check);
  const unsubConn = client.connection.state.subscribe(check);
  check();
}});

const rl = readline.createInterface({{ input: process.stdin }});
rl.on('line', async (line) => {{
  const cmd = JSON.parse(line);
  try {{
    if (cmd.op === 'wait') {{
      const s = await waitFor(
        (cur) => cur.runId === cmd.runId && cur.latestSeq >= cmd.latestSeq,
      );
      // Allow an extra 250 ms for any spurious duplicate watch_can response (B2 guard)
      await new Promise((r) => setTimeout(r, 250));
      process.stdout.write(JSON.stringify({{ ok: true, snap: snapSummary(), initial: s }}) + '\\n');
    }} else if (cmd.op === 'wait_closed') {{
      const s = await waitFor((cur) => cur.connection !== 'open');
      process.stdout.write(JSON.stringify({{ ok: true, snap: s }}) + '\\n');
    }} else if (cmd.op === 'quit') {{
      stopWatch();
      client.close();
      process.stdout.write(JSON.stringify({{ ok: true }}) + '\\n');
      process.exit(0);
    }}
  }} catch (err) {{
    process.stdout.write(JSON.stringify({{ ok: false, error: String(err) }}) + '\\n');
    process.exit(1);
  }}
}});
"""

    async def scenario() -> None:
        limits = CanLimits(ws_batch_frames=100, ws_period_ms_min=50, ws_period_ms_default=50)
        async with in_process_gui(can_limits=limits) as g:
            base_url = f"http://127.0.0.1:{g.port}/"
            proc = await asyncio.create_subprocess_exec(
                NODE,
                "--input-type=module",
                "-e",
                node_script,
                base_url,
                g.token,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            assert proc.stdin is not None and proc.stdout is not None

            async def ask(cmd: dict) -> dict:
                proc.stdin.write((json.dumps(cmd) + "\n").encode("utf-8"))
                await proc.stdin.drain()
                raw = await asyncio.wait_for(proc.stdout.readline(), timeout=20)
                assert raw, f"node exited early: {await proc.stderr.read() if proc.stderr else b''}"
                resp = json.loads(raw.decode("utf-8"))
                assert resp.get("ok"), resp
                return resp

            try:
                # --- B1: WS disconnect across run switch -> frames 1..80 delivered, clientDropped == 0 ---
                st, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
                assert st == 200
                run1 = g.runtime.runs[-1]
                await run1.started.wait()
                run1.emit("run_start", run=r1["run_id"], id=1)
                run1.emit("can_status", run=r1["run_id"], state="recording", networks=["CAN_A"])
                run1.emit(
                    "can_batch",
                    run=r1["run_id"],
                    networks=["CAN_A"],
                    frames=[[float(i), 0, 0x100, 0, 1, "AA"] for i in range(1, 61)],
                )
                resp1 = await ask({"op": "wait", "runId": r1["run_id"], "latestSeq": 60})
                assert resp1["snap"]["frames"] == 60
                assert resp1["snap"]["clientDropped"] == 0

                # Drop client WS while switching from run 1 -> run 2 (80 frames)
                for ws in list(g.server.ws._sockets):
                    await ws.close(code=1001, message=b"simulated-drop")
                await ask({"op": "wait_closed"})

                run1.emit("can_status", run=r1["run_id"], state="ended", networks=["CAN_A"])
                run1.emit("result", run=r1["run_id"], result={"result": "passed", "ok": True})
                await run1.finish()

                st, r2 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
                assert st == 200
                run2 = g.runtime.runs[-1]
                await run2.started.wait()
                run2.emit("run_start", run=r2["run_id"], id=2)
                run2.emit("can_status", run=r2["run_id"], state="recording", networks=["CAN_A"])
                run2.emit(
                    "can_batch",
                    run=r2["run_id"],
                    networks=["CAN_A"],
                    frames=[[float(i), 0, 0x200, 0, 1, "BB"] for i in range(1, 81)],
                )

                resp2 = await ask({"op": "wait", "runId": r2["run_id"], "latestSeq": 80})
                assert resp2["snap"]["frames"] == 80
                assert resp2["snap"]["firstSeq"] == 1
                assert resp2["snap"]["lastSeq"] == 80
                assert resp2["snap"]["clientDropped"] == 0

                # --- B2: Connected run switch bursting past backlog_cap (800) -> clientDropped == 200 (never 400) ---
                run2.emit("can_status", run=r2["run_id"], state="ended", networks=["CAN_A"])
                run2.emit("result", run=r2["run_id"], result={"result": "passed", "ok": True})
                await run2.finish()

                st, r3 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
                assert st == 200
                run3 = g.runtime.runs[-1]
                await run3.started.wait()
                run3.emit("run_start", run=r3["run_id"], id=3)
                run3.emit("can_status", run=r3["run_id"], state="recording", networks=["CAN_A"])
                run3.emit(
                    "can_batch",
                    run=r3["run_id"],
                    networks=["CAN_A"],
                    frames=[[float(i), 0, 0x300, 0, 1, "CC"] for i in range(1, 1001)],
                )

                resp3 = await ask({"op": "wait", "runId": r3["run_id"], "latestSeq": 1000})
                assert resp3["snap"]["frames"] == 800
                assert resp3["snap"]["firstSeq"] == 201
                assert resp3["snap"]["lastSeq"] == 1000
                assert resp3["snap"]["clientDropped"] == 200

                run3.emit("can_status", run=r3["run_id"], state="ended", networks=["CAN_A"])
                run3.emit("result", run=r3["run_id"], result={"result": "passed", "ok": True})
                await run3.finish()
                await ask({"op": "quit"})
            finally:
                if proc.returncode is None:
                    proc.kill()
                await proc.wait()

    asyncio.run(scenario())
