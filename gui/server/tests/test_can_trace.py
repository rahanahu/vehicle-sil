"""Unit and in-process WebSocket tests for bounded live CAN trace ingestion and opt-in streaming."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import threading
from pathlib import Path

import pytest

from conftest import is_ended, is_synced, scaled
from fake_runtime import DEFAULT_FEATURES, in_process_gui
from vehicle_sil_gui.can_trace import CAN_LIMITS, CAN_LIVE_FEATURE, CanLimits, CanTraceStore, check_can_watch
from vehicle_sil_gui.session import Session
from vehicle_sil_gui.variables_state import Rejected

ROOT = Path(__file__).resolve().parents[3]
ESBUILD = ROOT / "gui" / "web" / "node_modules" / "esbuild" / "bin" / "esbuild"
CLIENT_LOW_ENTRY = ROOT / "gui" / "client" / "src" / "low.ts"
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
    assert summary["total_frames"] == 10  # 3 kept + 4 queue + 3 stream (untimed excluded)
    assert summary["kept_frames"] == 3
    assert summary["oldest_seq"] == 1
    assert summary["latest_seq"] == 3
    assert summary["dropped"] == {
        "total": 7,  # 4 queue + 3 stream (untimed excluded, matching REST can_summary())
        "queue": 4,
        "stream": 3,
        "untimed": 3,
        "buffer": 0,
        "by_network": {
            "CAN_A": {"total": 6, "queue": 4, "stream": 2, "untimed": 0, "buffer": 0},
            "CAN_B": {"total": 1, "queue": 0, "stream": 1, "untimed": 3, "buffer": 0},
        },
    }
    rest = store.can_summary()
    assert summary["total_frames"] == rest["retention"]["total_frames"]
    assert summary["kept_frames"] == rest["retention"]["retained_frames"]
    assert summary["dropped"]["total"] == rest["retention"]["dropped_frames"]
    assert summary["dropped"]["untimed"] == rest["retention"]["untimed_dropped"]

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
    assert sess.summary()["can"]["total_frames"] == 6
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
            assert app["limits"]["can"]["max_frames"] == 4_000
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
            unwatched = asyncio.Event()
            orig_unwatch = g.server.ws._unwatch_can

            def tracked_unwatch(watch: object) -> None:
                try:
                    orig_unwatch(watch)  # type: ignore[arg-type]
                finally:
                    unwatched.set()

            g.server.ws._unwatch_can = tracked_unwatch  # type: ignore[method-assign]
            try:
                await watcher.send({"type": "unwatch_can"})
                await asyncio.wait_for(unwatched.wait(), timeout=5.0)
            finally:
                g.server.ws._unwatch_can = orig_unwatch  # type: ignore[method-assign]
            assert not g.server.ws._can_watching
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
    bundle_path = tmp_path / "vehicle-sil-gui-low.mjs"
    built = subprocess.run(
        [
            NODE,
            str(ESBUILD),
            str(CLIENT_LOW_ENTRY),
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
                raw = await asyncio.wait_for(proc.stdout.readline(), timeout=scaled(20))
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


# ------------------------------------------------------------ S4a: Canonical seqs, tail query/buckets & REST endpoints


def test_can_trace_store_canonical_seqs_query_and_buckets() -> None:
    from vehicle_sil_gui import contracts as C

    store = CanTraceStore(record_can=True, supported=True, limits=CanLimits(max_frames=3, max_frames_per_network=3))
    store.on_status("recording", ["CAN_A", "J1939_CAN"], max_bytes=1_048_576)
    store.add_batch(
        ["CAN_A", "J1939_CAN"],
        [
            [10.0, 0, 0x100, 0, 2, "0102"],
            [20.0, 1, 0x0CF00400, 1, 8, "0000001027000000"],
            [30.0, 1, 0x18EAFF17, 1, 3, "04F000"],
            [40.0, 0, 0x100, 4, 12, "AA" * 12],
        ],
        seqs=[101, 102, 103, 104],
    )
    # seq 101 was evicted by max_frames=3; canonical seqs 102..104 preserved
    summary = store.can_summary()
    C.CanRunSummaryResponse.model_validate(summary)
    ret = summary["retention"]
    assert ret["total_frames"] == 104
    assert ret["retained_frames"] == 3
    assert ret["oldest_seq"] == 102
    assert ret["latest_seq"] == 104
    assert ret["oldest_ms"] == 20.0
    assert ret["latest_ms"] == 40.0
    assert ret["max_bytes"] == 1_048_576
    assert ret["dropped_frames"] == 101
    assert ret["recording"] is True

    # Forward query with evicted cursor sets requested_evicted=True
    q_evicted = store.query(after_seq=50, limit=10)
    C.CanFramesQueryResponse.model_validate(q_evicted)
    assert q_evicted["requested_evicted"] is True
    assert [f["seq"] for f in q_evicted["items"]] == [102, 103, 104]
    assert q_evicted["has_more"] is False
    assert q_evicted["items"][0]["j1939"]["pgn"] == 0xF004
    assert q_evicted["items"][0]["j1939"]["sa"] == 0x00
    assert q_evicted["items"][2]["fd"] is True and q_evicted["items"][2]["dlc"] == 12

    # Backward paging
    q_back = store.query(before_seq=104, direction="backward", limit=1)
    assert [f["seq"] for f in q_back["items"]] == [103]
    assert q_back["has_more"] is True and q_back["cursor_seq"] == 103

    # J1939 & network filters
    q_j1939 = store.query(networks=["J1939_CAN"], pgns=[0xEA00], sas=[0x17], das=[0xFF])
    assert [f["seq"] for f in q_j1939["items"]] == [103]

    # Buckets
    b = store.buckets(bucket_count=2)
    C.CanBucketsResponse.model_validate(b)
    assert b["from_ms"] == 20.0 and b["to_ms"] == 40.0
    assert sum(item["count"] for item in b["buckets"]) == 3

    # Impossible filters short-circuit with scanned_chunks == 0 and requested_evicted == False
    q_imp = store.query(das=[0x10], da_kind="none", after_seq=50)
    assert q_imp["items"] == []
    assert q_imp["scanned_chunks"] == 0 and q_imp["total_chunks_in_range"] == 0
    assert q_imp["requested_evicted"] is False

    # All-evicted store (dropped_frames > 0, retained_frames == 0): requested_evicted & empty buckets parity
    evicted_store = CanTraceStore(
        record_can=True, supported=True, limits=CanLimits(max_frames=0, max_frames_per_network=0)
    )
    evicted_store.on_status("recording", ["CAN_A"])
    evicted_store.add_batch(["CAN_A"], [[10.0, 0, 0x100, 0, 1, "AA"]], seqs=[1])
    assert evicted_store.query(after_seq=0)["requested_evicted"] is True
    assert evicted_store.query(before_seq=5, direction="backward")["requested_evicted"] is True
    assert evicted_store.query(from_ns=0)["requested_evicted"] is True
    assert evicted_store.query()["requested_evicted"] is False
    assert evicted_store.query(after_seq=1)["requested_evicted"] is False
    assert evicted_store.query(after_seq=(1 << 64) - 1)["requested_evicted"] is False
    assert evicted_store.query(before_seq=1, direction="backward")["requested_evicted"] is False
    assert evicted_store.query(after_seq=50, before_seq=10)["requested_evicted"] is False
    assert evicted_store.query(after_seq=0, from_ns=50_000_000, to_ns=10_000_000)["requested_evicted"] is False
    assert evicted_store.query(networks=["NO_SUCH_NET"], after_seq=0)["requested_evicted"] is False
    ev_bk = evicted_store.buckets(bucket_count=4)
    C.CanBucketsResponse.model_validate(ev_bk)
    assert ev_bk["buckets"] == [] and ev_bk["approximate"] is False and ev_bk["complete"] is True


def test_can_trace_store_can_summary_accounts_queue_and_stream_drops_per_network() -> None:
    from vehicle_sil_gui import contracts as C

    # Regression for C-4: 1..500 received -> 200 stream drops on CAN0 -> 701..1000 received
    store = CanTraceStore(record_can=True, supported=True)
    store.on_status("recording", ["CAN0"])
    store.add_batch(
        ["CAN0"],
        [[float(i), 0, 0x100, 0, 1, "AA"] for i in range(1, 501)],
        seqs=list(range(1, 501)),
    )
    store.add_dropped({}, {"CAN0": 200}, {})
    store.add_batch(
        ["CAN0"],
        [[float(i), 0, 0x100, 0, 1, "BB"] for i in range(701, 1001)],
        seqs=list(range(701, 1001)),
    )

    summary = store.can_summary()
    C.CanRunSummaryResponse.model_validate(summary)
    ret = summary["retention"]
    assert ret["total_frames"] == 1000
    assert ret["retained_frames"] == 800
    assert ret["dropped_frames"] == 200
    assert len(summary["networks"]) == 1
    net0 = summary["networks"][0]
    assert net0["name"] == "CAN0"
    assert net0["dropped_frames"] == 200
    assert net0["total_frames"] == 1000  # 800 retained + 200 dropped == retention.total_frames
    ws_summary = store.summary()
    C.CanSummary.model_validate(ws_summary)
    assert ws_summary["total_frames"] == ret["total_frames"] == 1000
    assert ws_summary["kept_frames"] == ret["retained_frames"] == 800
    assert ws_summary["dropped"]["total"] == ret["dropped_frames"] == 200
    assert ws_summary["dropped"]["by_network"]["CAN0"]["total"] == net0["dropped_frames"] == 200

    # Multi-network mixed queue, stream, buffer, untimed, and trailing drops
    mixed = CanTraceStore(
        record_can=True,
        supported=True,
        limits=CanLimits(max_frames=100, max_frames_per_network=8),
    )
    mixed.on_status("recording", ["CAN0", "CAN1"])
    mixed.add_batch(
        ["CAN0", "CAN1"],
        [[float(i), 0, 0x100, 0, 1, "01"] for i in range(1, 11)]
        + [[float(i), 1, 0x200, 0, 1, "02"] for i in range(11, 16)],
        seqs=list(range(1, 16)),
    )
    # CAN0: 10 arrived -> 8 retained, 2 buffer evicted; CAN1: 5 arrived -> 5 retained
    # Add trailing queue/stream/untimed drops with no subsequent batch
    mixed.add_dropped({"CAN0": 5, "CAN1": 7}, {"CAN0": 3}, {"CAN0": 4, "CAN1": 1})

    mixed_summary = mixed.can_summary()
    C.CanRunSummaryResponse.model_validate(mixed_summary)
    mret = mixed_summary["retention"]
    by_net = {n["name"]: n for n in mixed_summary["networks"]}
    assert by_net["CAN0"]["dropped_frames"] == 10  # 2 buffer + 5 queue + 3 stream
    assert by_net["CAN0"]["total_frames"] == 18  # 8 retained + 10 dropped (untimed excluded)
    assert by_net["CAN0"]["untimed_dropped"] == 4
    assert by_net["CAN1"]["dropped_frames"] == 7  # 7 queue
    assert by_net["CAN1"]["total_frames"] == 12  # 5 retained + 7 dropped (untimed excluded)
    assert by_net["CAN1"]["untimed_dropped"] == 1
    assert mret["retained_frames"] == 13
    assert mret["dropped_frames"] == 17
    assert mret["total_frames"] == 30
    assert mret["untimed_dropped"] == 5
    assert sum(n["total_frames"] for n in mixed_summary["networks"]) == mret["total_frames"]

    # WS summary() must match REST can_summary() on total_frames, kept_frames, dropped.total, untimed, and per-network
    ws_mixed = mixed.summary()
    C.CanSummary.model_validate(ws_mixed)
    assert ws_mixed["total_frames"] == mret["total_frames"] == 30
    assert ws_mixed["kept_frames"] == mret["retained_frames"] == 13
    assert ws_mixed["dropped"]["total"] == mret["dropped_frames"] == 17
    assert ws_mixed["dropped"]["queue"] == 12
    assert ws_mixed["dropped"]["stream"] == 3
    assert ws_mixed["dropped"]["buffer"] == 2
    assert ws_mixed["dropped"]["untimed"] == mret["untimed_dropped"] == 5
    assert ws_mixed["dropped"]["by_network"] == {
        "CAN0": {"total": 10, "queue": 5, "stream": 3, "untimed": 4, "buffer": 2},
        "CAN1": {"total": 7, "queue": 7, "stream": 0, "untimed": 1, "buffer": 0},
    }
    assert ws_mixed["kept_frames"] + ws_mixed["dropped"]["total"] == ws_mixed["total_frames"]

    # Pure-untimed drops (no timed frames or timed drops) still appear in by_network and advance drop_activity_total
    untimed_only = CanTraceStore(record_can=True, supported=True)
    untimed_only.on_status("recording", ["CAN_U"])
    assert untimed_only.drop_activity_total == 0
    untimed_only.add_dropped({}, {}, {"CAN_U": 3})
    ws_u = untimed_only.summary()
    rest_u = untimed_only.can_summary()
    C.CanSummary.model_validate(ws_u)
    C.CanRunSummaryResponse.model_validate(rest_u)
    assert ws_u["total_frames"] == rest_u["retention"]["total_frames"] == 0
    assert ws_u["dropped"]["total"] == rest_u["retention"]["dropped_frames"] == 0
    assert ws_u["dropped"]["untimed"] == rest_u["retention"]["untimed_dropped"] == 3
    assert ws_u["dropped"]["by_network"] == {
        "CAN_U": {"total": 0, "queue": 0, "stream": 0, "untimed": 3, "buffer": 0},
    }
    assert untimed_only.drop_activity_total == 3

    # B1: unattributed canonical sequence gap followed by trailing queue/stream drops must not swallow drops,
    # and a subsequent canonical batch whose gap matches those drops must absorb them without double-counting.
    gapped = CanTraceStore(record_can=True, supported=True)
    gapped.on_status("recording", ["CAN0"])
    gapped.add_batch(["CAN0"], [[10.0, 0, 0x100, 0, 1, "AA"]], seqs=[6])
    assert gapped.total_frames == 6
    assert gapped.dropped_total == 5
    assert gapped.drop_activity_total == 5

    gapped.add_dropped({"CAN0": 3}, {}, {})
    ws_gap = gapped.summary()
    rest_gap = gapped.can_summary()
    C.CanSummary.model_validate(ws_gap)
    C.CanRunSummaryResponse.model_validate(rest_gap)
    assert ws_gap["total_frames"] == rest_gap["retention"]["total_frames"] == 9
    assert ws_gap["kept_frames"] == rest_gap["retention"]["retained_frames"] == 1
    assert ws_gap["dropped"]["total"] == rest_gap["retention"]["dropped_frames"] == 8
    assert ws_gap["dropped"]["queue"] == 3
    assert gapped.drop_activity_total == 8

    # Next batch at seq=10 has gap=3 (seqs 7..9), fully absorbed by the 3 unabsorbed queue drops (no double-count).
    gapped.add_batch(["CAN0"], [[20.0, 0, 0x100, 0, 1, "BB"]], seqs=[10])
    ws_gap2 = gapped.summary()
    rest_gap2 = gapped.can_summary()
    assert ws_gap2["total_frames"] == rest_gap2["retention"]["total_frames"] == 10
    assert ws_gap2["kept_frames"] == rest_gap2["retention"]["retained_frames"] == 2
    assert ws_gap2["dropped"]["total"] == rest_gap2["retention"]["dropped_frames"] == 8
    assert gapped.drop_activity_total == 8


def test_ws_watch_can_delivers_untimed_and_post_gap_trailing_drop_updates() -> None:
    async def scenario() -> None:
        async with in_process_gui(can_limits=CanLimits(ws_period_ms_min=50, ws_period_ms_default=50)) as g:
            sock = await g.client.ws()
            await sock.until(is_synced)
            await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=started["run_id"], id=1)
            run.emit("can_status", run=started["run_id"], state="recording", networks=["CAN_U", "CAN0"])
            run.emit("can_dropped", run=started["run_id"], count=3, queue={}, stream={}, untimed={"CAN_U": 3})

            got = await sock.until(lambda m: m["type"] == "can_frames" and m["dropped"]["untimed"] == 3)
            msg = got[-1]
            assert msg["frames"] == []
            assert msg["dropped"]["total"] == 0
            assert msg["dropped"]["untimed"] == 3
            assert msg["dropped"]["by_network"] == {
                "CAN_U": {"total": 0, "queue": 0, "stream": 0, "untimed": 3, "buffer": 0},
            }

            # Canonical gap (seqs=[6], gap=5) followed by trailing queue drop (3): WsGateway must wake and deliver!
            run.emit(
                "can_batch",
                run=started["run_id"],
                networks=["CAN0"],
                frames=[[10.0, 0, 0x100, 0, 1, "AA"]],
                seqs=[6],
            )
            got_seq6 = await sock.until(lambda m: m["type"] == "can_frames" and m["latest_seq"] == 6)
            assert got_seq6[-1]["dropped"]["total"] == 5

            run.emit("can_dropped", run=started["run_id"], count=3, queue={"CAN0": 3}, stream={}, untimed={})
            got_trail = await sock.until(lambda m: m["type"] == "can_frames" and m["dropped"]["queue"] == 3)
            assert got_trail[-1]["frames"] == []
            assert got_trail[-1]["dropped"]["total"] == 8
            assert got_trail[-1]["dropped"]["by_network"]["CAN0"]["total"] == 3

            run.emit("result", run=started["run_id"], result={"result": "passed", "ok": True})
            await run.finish()
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(scenario())


def test_can_rest_endpoints_route_live_hook_sidecar_and_fallbacks(tmp_path: Path) -> None:
    from test_timelines import _write_minimal_canlog
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.timelines import can_log_path_for

    async def scenario() -> None:
        async with in_process_gui() as g:
            # Reject invalid can_max_bytes on POST /api/run
            st_bad, err_bad = await g.client.post(
                "api/run", {"file": "simulation.yaml", "record_can": True, "can_max_bytes": 1024}
            )
            assert st_bad == 400 and err_bad["error"]["code"] == "invalid-field"

            # Unknown run_id -> 404 not-found
            st_nf, err_nf = await g.client.get("api/runs/does-not-exist/can/summary")
            assert st_nf == 404 and err_nf["error"]["code"] == "not-found"

            # Auth required -> 401 unauthorized
            async with g.client.http.get(f"http://127.0.0.1:{g.port}/api/runs/1/can/summary") as resp:
                assert resp.status == 401

            # --- Tier 3 (live CanTraceStore fallback) & POST /api/run can_max_bytes forwarding ---
            st, r1 = await g.client.post(
                "api/run", {"file": "simulation.yaml", "record_can": True, "can_max_bytes": 131_072}
            )
            assert st == 200
            rid1 = r1["run_id"]
            run1 = g.runtime.runs[-1]
            await run1.started.wait()
            assert run1.spec.timeline is not None

            _, sess_resp = await g.client.get("api/session")
            assert sess_resp["session"]["intent"]["can_max_bytes"] == 131_072

            run1.emit("run_start", run=rid1, id=1)
            run1.emit("can_status", run=rid1, state="recording", networks=["CAN_A"], max_bytes=131_072)
            run1.emit(
                "can_batch",
                run=rid1,
                networks=["CAN_A"],
                frames=[[5.0, 0, 0x101, 0, 2, "0102"], [15.0, 0, 0x102, 0, 2, "0304"]],
                seqs=[11, 12],
            )
            await asyncio.sleep(0.05)

            st_s, body_s = await g.client.get(f"api/runs/{rid1}/can/summary")
            assert st_s == 200, body_s
            C.CanRunSummaryResponse.model_validate(body_s)
            assert body_s["retention"]["oldest_seq"] == 11 and body_s["retention"]["latest_seq"] == 12
            assert body_s["retention"]["max_bytes"] == 131_072

            st_f, body_f = await g.client.get(f"api/runs/{rid1}/can/frames?limit=1&direction=backward&before_seq=12")
            assert st_f == 200, body_f
            C.CanFramesQueryResponse.model_validate(body_f)
            assert [f["seq"] for f in body_f["items"]] == [11]
            assert body_f["has_more"] is False

            st_b, body_b = await g.client.get(f"api/runs/{rid1}/can/buckets?bucket_count=2")
            assert st_b == 200, body_b
            C.CanBucketsResponse.model_validate(body_b)
            assert sum(x["count"] for x in body_b["buckets"]) == 2

            # Invalid query params -> 400 invalid-field
            for bad_qs in (
                "api/runs/{rid}/can/frames?limit=-1",
                "api/runs/{rid}/can/frames?limit=5000",
                "api/runs/{rid}/can/frames?direction=sideways",
                "api/runs/{rid}/can/frames?from_ms=10&to_ms=5",
                "api/runs/{rid}/can/frames?from_ns=1&from_ms=1",
                "api/runs/{rid}/can/frames?can_id=not_hex",
                "api/runs/{rid}/can/frames?fd=maybe",
                "api/runs/{rid}/can/buckets?bucket_count=5000",
                "api/runs/{rid}/can/latest?max_keys=0",
                "api/runs/{rid}/can/latest?max_keys=70000",
                "api/runs/{rid}/can/latest?max_keys=1&max_keys=2",
            ):
                st_q, body_q = await g.client.get(bad_qs.format(rid=rid1))
                assert st_q == 400 and body_q["error"]["code"] == "invalid-field", (bad_qs, st_q, body_q)

            # --- Tier 1: live gRPC source hook takes precedence when active ---
            fake_ret = {
                "available": True, "recording": True, "closed": False, "clean_close": False,
                "max_bytes": 131_072, "retained_bytes": 4096, "chunk_count": 4,
                "total_frames": 999, "retained_frames": 500, "dropped_frames": 499, "untimed_dropped": 0,
                "oldest_seq": 500, "latest_seq": 999,
                "oldest_at_ns": 100_000_000, "latest_at_ns": 200_000_000,
                "oldest_ms": 100.0, "latest_ms": 200.0,
            }

            class FakeLiveCanSource:
                async def can_summary(self, *, timeout_s: float = 5.0) -> dict:
                    assert timeout_s > 0
                    return {"format": 1, "retention": fake_ret, "networks": []}

                async def query_can_frames(self, **kwargs) -> dict:
                    assert kwargs["limit"] == 5 and kwargs["networks"] == ["CAN_A"]
                    assert kwargs["timeout_s"] > 0
                    return {
                        "retention": fake_ret, "networks": ["CAN_A"], "items": [],
                        "has_more": False, "scan_limited": False, "cursor_seq": None,
                        "scanned_chunks": 0, "skipped_chunks": 0, "total_chunks_in_range": 0,
                        "requested_evicted": False,
                    }

                async def can_buckets(self, **kwargs) -> dict:
                    assert kwargs["bucket_count"] == 4 and kwargs["timeout_s"] > 0
                    return {
                        "retention": fake_ret,
                        "from_ns": 100_000_000, "to_ns": 200_000_000,
                        "from_ms": 100.0, "to_ms": 200.0,
                        "buckets": [], "approximate": False, "complete": True, "cursor_seq": None,
                    }

                async def can_latest(self, **kwargs) -> dict:
                    assert kwargs.get("max_keys", 4096) == 64 and kwargs["timeout_s"] > 0
                    return {
                        "retention": fake_ret,
                        "entries": [],
                        "overflow": 3,
                    }

                async def close(self) -> None:
                    return None

            active = g.server.runs.current
            assert active is not None
            active.variables.source = FakeLiveCanSource()
            try:
                st_l, body_l = await g.client.get(f"api/runs/{rid1}/can/summary")
                assert st_l == 200 and body_l["retention"]["total_frames"] == 999
                st_lf, _ = await g.client.get(f"api/runs/{rid1}/can/frames?network=CAN_A&limit=5")
                assert st_lf == 200
                st_lb, body_lb = await g.client.get(f"api/runs/{rid1}/can/buckets?bucket_count=4")
                assert st_lb == 200 and body_lb["from_ms"] == 100.0
                st_ll, body_ll = await g.client.get(f"api/runs/{rid1}/can/latest?max_keys=64")
                assert st_ll == 200 and body_ll["retention"]["total_frames"] == 999 and body_ll["overflow"] == 3
                C.CanLatestResponse.model_validate(body_ll)
            finally:
                active.variables.source = None

            # --- Tier 2: finish run 1 with sibling .canlog sidecar ---
            import hashlib

            tl1 = run1.spec.timeline
            c1 = can_log_path_for(tl1)
            _write_minimal_canlog(
                c1,
                [
                    (10_000_000, 0, 0x101, 2, b"\xAA\xBB"),
                    (20_000_000, 0, 0x0CF00400, (1 << 4) | 8, b"\x01\x02\x03\x04\x05\x06\x07\x08"),
                    (30_000_000, 0, 0x101, 2, b"\xCC\xDD"),
                ],
            )
            c1_raw = c1.read_bytes()
            tl1.write_text(
                json.dumps(
                    {
                        "vehicle_sil_timeline": 2,
                        "recorded_to_ms": 50,
                        "can_log": {
                            "format": 1,
                            "max_bytes": 67_108_864,
                            "total_frames": 3,
                            "retained_frames": 3,
                            "dropped_frames": 0,
                            "untimed_dropped": 0,
                            "oldest_seq": 1,
                            "latest_seq": 3,
                            "oldest_ms": 10.0,
                            "latest_ms": 30.0,
                            "bytes": len(c1_raw),
                            "sha256": hashlib.sha256(c1_raw).hexdigest(),
                        },
                    }
                ),
                encoding="utf-8",
            )
            run1.emit("can_status", run=rid1, state="ended", networks=["CAN_A"])
            run1.emit("result", run=rid1, result={"result": "passed", "ok": True, "findings": []})
            await run1.finish()
            await asyncio.sleep(0.05)

            # Start & finish run 2 with INLINE JSON can_frames (no .canlog) so run 1 is no longer the current session
            st2, r2 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st2 == 200
            rid2 = r2["run_id"]
            run2 = g.runtime.runs[-1]
            await run2.started.wait()
            assert run2.spec.timeline is not None
            run2.spec.timeline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.1.0",
                    "file": "simulation.yaml",
                    "variant": None,
                    "params": [],
                    "time_step_ms": 5,
                    "scenario": None,
                    "recorded_to_ms": 100,
                    "variables": [],
                    "steps": [],
                    "series": [],
                    "lines": [],
                    "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_frames": [
                        {"at_ms": 1.0, "network": "CAN_B", "id": 0x200, "extended": False, "rtr": False, "dlc": 1, "data": "EE"},
                        {"at_ms": 2.0, "network": "CAN_B", "id": 0x201, "extended": False, "rtr": False, "dlc": 1, "data": "FF"},
                    ],
                }),
                encoding="utf-8",
            )
            run2.emit("run_start", run=rid2, id=2)
            run2.emit("result", run=rid2, result={"result": "passed", "ok": True, "findings": []})
            await run2.finish()
            await asyncio.sleep(0.05)

            # Query run 1 -> served from .canlog sidecar!
            st_c1, sum1 = await g.client.get(f"api/runs/{rid1}/can/summary")
            assert st_c1 == 200, sum1
            C.CanRunSummaryResponse.model_validate(sum1)
            assert sum1["retention"]["total_frames"] == 3 and sum1["retention"]["closed"] is True

            st_cf1, fr1 = await g.client.get(f"api/runs/{rid1}/can/frames?can_id=0x101&direction=backward&limit=1")
            assert st_cf1 == 200, fr1
            C.CanFramesQueryResponse.model_validate(fr1)
            assert [f["seq"] for f in fr1["items"]] == [3]
            assert fr1["has_more"] is True and fr1["cursor_seq"] == 3

            st_cb1, bk1 = await g.client.get(f"api/runs/{rid1}/can/buckets?bucket_count=3")
            assert st_cb1 == 200, bk1
            C.CanBucketsResponse.model_validate(bk1)
            assert sum(b["count"] for b in bk1["buckets"]) == 3

            st_cl1, lat1 = await g.client.get(f"api/runs/{rid1}/can/latest")
            assert st_cl1 == 200, lat1
            C.CanLatestResponse.model_validate(lat1)
            assert lat1["overflow"] == 0
            assert [(e["latest"]["id"], e["latest"]["data"], e["prev_data"], e["count"]) for e in lat1["entries"]] == [
                (0x101, "CCDD", "AABB", 2),
                (0x0CF00400, "0102030405060708", None, 1),
            ]

            st_cl2, lat2 = await g.client.get(f"api/runs/{rid2}/can/latest")
            assert st_cl2 == 200, lat2
            C.CanLatestResponse.model_validate(lat2)
            assert [(e["latest"]["id"], e["latest"]["data"], e["count"]) for e in lat2["entries"]] == [
                (0x200, "EE", 1),
                (0x201, "FF", 1),
            ]

            # Query run 2 -> served from inline JSON timeline fallback!
            st_c2, sum2 = await g.client.get(f"api/runs/{rid2}/can/summary")
            assert st_c2 == 200, sum2
            C.CanRunSummaryResponse.model_validate(sum2)
            assert sum2["retention"]["total_frames"] == 2 and sum2["networks"][0]["name"] == "CAN_B"

            st_cf2, fr2 = await g.client.get(f"api/runs/{rid2}/can/frames?can_id=0x201")
            assert st_cf2 == 200, fr2
            C.CanFramesQueryResponse.model_validate(fr2)
            assert len(fr2["items"]) == 1 and fr2["items"][0]["data"] == "FF"

            st_cb2, bk2 = await g.client.get(f"api/runs/{rid2}/can/buckets?bucket_count=2")
            assert st_cb2 == 200, bk2
            C.CanBucketsResponse.model_validate(bk2)
            assert sum(b["count"] for b in bk2["buckets"]) == 2

    asyncio.run(scenario())


def test_challenger_regressions_b3_b4_b5_b7_b9_od1_and_empty_direction(tmp_path: Path) -> None:
    """Regression suite covering Challenger B3, B4, B5, B7, B9, OD1, and empty ?direction=."""
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.timelines import can_log_path_for

    # B7: CanTraceStore._retention_dict must not double-count launcher queue drops with canonical seq jumps
    store = CanTraceStore(record_can=True, supported=True)
    store.on_status("recording", ["CAN_A"])
    store.add_dropped({"CAN_A": 10}, {}, {})
    store.add_batch(["CAN_A"], [[10.0, 0, 0x100, 0, 1, "AA"], [20.0, 0, 0x101, 0, 1, "BB"]], seqs=[11, 12])
    ret = store.can_summary()["retention"]
    assert ret["total_frames"] == 12 and ret["retained_frames"] == 2
    assert ret["dropped_frames"] == 10

    # OD1: cursor_seq is None when has_more is False or limit == 0
    q_all = store.query(limit=10)
    assert q_all["has_more"] is False and q_all["cursor_seq"] is None
    q_zero = store.query(limit=0)
    assert q_zero["items"] == [] and q_zero["has_more"] is True and q_zero["cursor_seq"] is None

    # B5: CanTraceStore.buckets half-open bounds + single-sided out-of-range empty buckets
    bk_ok = store.buckets(bucket_count=2)
    assert [(b["from_ns"], b["to_ns"]) for b in bk_ok["buckets"]] == [
        (10_000_000, 15_000_000),
        (15_000_000, 20_000_000),
    ]
    bk_after = store.buckets(from_ns=999_000_000, bucket_count=2)
    assert bk_after["buckets"] == [] and bk_after["complete"] is True
    with pytest.raises(ValueError):
        store.buckets(from_ns=20_000_000, to_ns=10_000_000, bucket_count=2)

    async def scenario() -> None:
        async with in_process_gui() as g:
            # B3: both POST /api/check and POST /api/run reject can_max_bytes without record_can: true
            for endpoint in ("api/check", "api/run"):
                for bad_body in (
                    {"file": "simulation.yaml", "can_max_bytes": 131_072},
                    {"file": "simulation.yaml", "record_can": False, "can_max_bytes": 131_072},
                ):
                    st_b3, body_b3 = await g.client.post(endpoint, bad_body)
                    assert (st_b3, body_b3["error"]["code"]) == (400, "invalid-field"), (endpoint, bad_body, body_b3)

            # B3: ConfigService.build_intent forwards can_max_bytes when record_can=True
            cfg = g.server.configs.resolve("simulation.yaml")
            req_ok = C.RunRequest.model_validate({"file": "simulation.yaml", "record_can": True, "can_max_bytes": 131_072})
            intent_ok, _, _ = await g.server.configs.build_intent(cfg, req_ok, None, fetch_names=False)
            assert intent_ok["can_max_bytes"] == 131_072

            # Finish run 1 with inline timeline containing 4 IDs (for B4 + B5 + B9)
            st1, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st1 == 200
            rid1 = r1["run_id"]
            run1 = g.runtime.runs[-1]
            await run1.started.wait()
            tl1 = run1.spec.timeline
            assert tl1 is not None
            tl1.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2, "vehicle_sil": "0.1.0", "file": "simulation.yaml",
                    "variant": None, "params": [], "time_step_ms": 5, "scenario": None, "recorded_to_ms": 100,
                    "variables": [], "steps": [], "series": [], "lines": [], "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_frames": [
                        {"at_ms": 0.0, "network": "CAN_A", "id": 0x100, "extended": False, "rtr": False, "dlc": 1, "data": "01"},
                        {"at_ms": 20.0, "network": "CAN_A", "id": 0x200, "extended": False, "rtr": False, "dlc": 1, "data": "02"},
                        {"at_ms": 40.0, "network": "CAN_A", "id": 0x300, "extended": False, "rtr": False, "dlc": 1, "data": "03"},
                        {"at_ms": 60.0, "network": "CAN_A", "id": 0x400, "extended": False, "rtr": False, "dlc": 1, "data": "04"},
                    ],
                }),
                encoding="utf-8",
            )
            run1.emit("run_start", run=rid1, id=1)
            run1.emit("result", run=rid1, result={"result": "passed", "ok": True, "findings": []})
            await run1.finish()
            await asyncio.sleep(0.05)

            # Non-blocking: empty ?direction= rejected with 400 invalid-field
            st_dir, body_dir = await g.client.get(f"api/runs/{rid1}/can/frames?direction=")
            assert (st_dir, body_dir["error"]["code"]) == (400, "invalid-field")

            # B4: inline-timeline /can/buckets supports multi-value can_id filters matching /can/frames
            st_f4, body_f4 = await g.client.get(f"api/runs/{rid1}/can/frames?can_id=0x100&can_id=0x200")
            st_b4, body_b4 = await g.client.get(f"api/runs/{rid1}/can/buckets?can_id=0x100&can_id=0x200&bucket_count=4")
            assert st_f4 == 200 and st_b4 == 200
            assert len(body_f4["items"]) == 2
            assert sum(b["count"] for b in body_b4["buckets"]) == 2

            # B5: single-sided from_ms > latest_ms returns 200 empty buckets
            st_b5, body_b5 = await g.client.get(f"api/runs/{rid1}/can/buckets?from_ms=99999&bucket_count=4")
            assert st_b5 == 200 and body_b5["buckets"] == []

            # Start & finish run 2 with a CORRUPT .canlog sidecar -> B9: all 3 endpoints return 500 internal
            st2, r2 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st2 == 200
            rid2 = r2["run_id"]
            run2 = g.runtime.runs[-1]
            await run2.started.wait()
            tl2 = run2.spec.timeline
            assert tl2 is not None
            tl2.write_text(
                json.dumps(
                    {
                        "vehicle_sil_timeline": 2,
                        "can_log": {
                            "format": 1,
                            "max_bytes": 67_108_864,
                            "total_frames": 1,
                            "retained_frames": 1,
                            "dropped_frames": 0,
                            "untimed_dropped": 0,
                            "oldest_seq": 1,
                            "latest_seq": 1,
                            "oldest_ms": 0.0,
                            "latest_ms": 0.0,
                        },
                    }
                ),
                encoding="utf-8",
            )
            can_log_path_for(tl2).write_bytes(b"CORRUPT_CANLOG_BYTES")
            run2.emit("run_start", run=rid2, id=2)
            run2.emit("result", run=rid2, result={"result": "passed", "ok": True, "findings": []})
            await run2.finish()
            await asyncio.sleep(0.05)

            for sub in ("summary", "frames", "buckets"):
                st_cor, body_cor = await g.client.get(f"api/runs/{rid2}/can/{sub}")
                assert (st_cor, body_cor["error"]["code"]) == (500, "internal"), (sub, st_cor, body_cor)

            # B9: inline-timeline eviction race (unlink tl1 while still registered in Timelines) -> 404 not-found
            tl1.unlink()
            for sub in ("summary", "frames", "buckets"):
                st_ev, body_ev = await g.client.get(f"api/runs/{rid1}/can/{sub}")
                assert (st_ev, body_ev["error"]["code"]) == (404, "not-found"), (sub, st_ev, body_ev)

    asyncio.run(scenario())


def test_ws_authoritative_ring_log_backed_kept_frames_oldest_seq_and_provisional_summary() -> None:
    from vehicle_sil_gui import contracts as C

    # 1. CanTraceStore ring_log_backed & exact kept_frames/oldest_seq under per-network, byte eviction, and seq gaps
    store = CanTraceStore(
        record_can=True,
        supported=True,
        limits=CanLimits(max_frames=10, max_frames_per_network=3, max_bytes=1024 * 1024, ws_batch_frames=2),
    )
    assert store.summary()["ring_log_backed"] is False
    assert store.on_status("recording", ["SLOW", "FAST"], max_bytes=64 * 1024 * 1024) is True
    assert store.summary()["ring_log_backed"] is True
    assert store.on_status("recording", ["SLOW", "FAST"], max_bytes=64 * 1024 * 1024) is False

    # Per-network eviction + canonical seq gap: SLOW keeps seq 1, FAST gets seqs 10..14 -> keeps 12,13,14 (buffer=2)
    store.add_batch(["SLOW"], [[1.0, 0, 0x100, 0, 1, "01"]], seqs=[1])
    store.add_batch(["FAST"], [[float(i), 0, 0x200, 0, 1, "AA"] for i in range(10, 15)], seqs=[10, 11, 12, 13, 14])
    res = store.read_after(0)
    assert res.kept_frames == 4
    assert res.oldest_seq == 1
    assert res.latest_seq == 14
    assert res.dropped["buffer"] == 2
    assert res.has_more is True

    # Provisional ring_log_backed summary reports format=1 and excludes WS-tail buffer drops, while direct can_summary keeps them
    direct = store.can_summary()
    provisional = store.can_summary(provisional_ring_log=True)
    C.CanRunSummaryResponse.model_validate(direct)
    C.CanRunSummaryResponse.model_validate(provisional)
    assert direct["format"] is None
    assert direct["retention"]["dropped_frames"] == 10  # 8 gap + 2 buffer
    assert provisional["format"] == 1
    assert provisional["retention"]["available"] is True
    assert provisional["retention"]["dropped_frames"] == 8  # excludes 2 WS-tail buffer evictions
    by_net_prov = {n["name"]: n for n in provisional["networks"]}
    assert by_net_prov["FAST"]["dropped_frames"] == 0

    # Preserves ring_log_backed=True across ended status (which omits max_bytes)
    assert store.on_status("ended", ["SLOW", "FAST"]) is True
    assert store.summary()["ring_log_backed"] is True

    # Byte eviction reduces kept_frames and advances oldest_seq accurately
    byte_store = CanTraceStore(
        record_can=True,
        supported=True,
        limits=CanLimits(max_frames=100, max_frames_per_network=100, max_bytes=250),
    )
    byte_store.on_status("recording", ["CAN0"], max_bytes=0)
    assert byte_store.summary()["ring_log_backed"] is False
    byte_store.add_batch(["CAN0"], [[float(i), 0, 0x100, 0, 8, "0011223344556677"] for i in range(5)])
    r_byte = byte_store.read_after(0)
    assert r_byte.kept_frames == 2 and r_byte.oldest_seq == 4

    # 2. In-process WS + REST during gRPC startup window (variables.source is None / --no-variables)
    async def scenario() -> None:
        tight = CanLimits(max_frames=5, max_frames_per_network=5, ws_batch_frames=2, ws_period_ms_min=50, ws_period_ms_default=50)
        async with in_process_gui(can_limits=tight) as g:
            sock = await g.client.ws()
            await sock.until(is_synced)
            await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            rid = started["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="recording", networks=["CAN_A"], max_bytes=67_108_864)
            run.emit(
                "can_batch",
                run=rid,
                networks=["CAN_A"],
                frames=[[float(i), 0, 0x100, 0, 1, "AA"] for i in range(1, 11)],
                seqs=list(range(1, 11)),
            )

            status_msgs = await sock.until(lambda m: m["type"] == "can_status" and m["can"]["state"] == "recording")
            assert status_msgs[-1]["can"]["ring_log_backed"] is True

            # Wait for all 5 kept frames (seqs 6..10) across multi-batch delivery (batch=2, has_more paced by watch.due)
            got = await sock.until(lambda m: m["type"] == "can_frames" and m["frames"] and m["frames"][-1][0] == 10)
            batches = [m for m in got if m["type"] == "can_frames"]
            assert len(batches) >= 3  # 2 + 2 + 1 frames
            for batch in batches:
                assert batch["kept_frames"] == 5
                assert batch["oldest_seq"] == 6
                assert batch["latest_seq"] == 10
                assert batch["dropped"]["buffer"] == 5
            assert batches[0]["has_more"] is True
            assert batches[-1]["has_more"] is False

            # GET /api/runs/{id}/can/{summary,buckets,frames,latest} while variables.source is None
            # must all exclude Python WS-tail buffer evictions from retention.dropped_frames (B2)
            assert g.server.runs.current is not None and g.server.runs.current.variables.source is None
            st_sum, body_sum = await g.client.get(f"api/runs/{rid}/can/summary")
            assert st_sum == 200
            C.CanRunSummaryResponse.model_validate(body_sum)
            assert body_sum["format"] == 1
            assert body_sum["retention"]["available"] is True
            assert body_sum["retention"]["dropped_frames"] == 0

            st_bkt, body_bkt = await g.client.get(f"api/runs/{rid}/can/buckets?bucket_count=4")
            assert st_bkt == 200
            C.CanBucketsResponse.model_validate(body_bkt)
            assert body_bkt["retention"]["dropped_frames"] == 0

            st_frm, body_frm = await g.client.get(f"api/runs/{rid}/can/frames?direction=backward&limit=5")
            assert st_frm == 200
            C.CanFramesQueryResponse.model_validate(body_frm)
            assert body_frm["retention"]["dropped_frames"] == 0
            assert body_frm["requested_evicted"] is False

            # Explicit request before Python tail oldest_seq=6 still honestly reports requested_evicted=True
            st_ev, body_ev = await g.client.get(f"api/runs/{rid}/can/frames?direction=backward&before_seq=6&limit=5")
            assert st_ev == 200
            assert body_ev["retention"]["dropped_frames"] == 0
            assert body_ev["requested_evicted"] is True

            st_lat, body_lat = await g.client.get(f"api/runs/{rid}/can/latest")
            assert st_lat == 200
            C.CanLatestResponse.model_validate(body_lat)
            assert body_lat["retention"]["dropped_frames"] == 0
            assert body_lat["overflow"] == 0
            assert len(body_lat["entries"]) == 1
            assert body_lat["entries"][0]["latest"]["id"] == 0x100
            assert body_lat["entries"][0]["count"] == 5
            assert body_lat["entries"][0]["prev_data"] == "AA"
            assert body_lat["entries"][0]["last_interval_ms"] == 1.0

            run.emit("can_status", run=rid, state="ended", networks=["CAN_A"])
            run.emit("result", run=rid, result={"result": "passed", "ok": True})
            await run.finish()
            await sock.until(is_ended)
            await sock.close()

            # Unknown run_id -> 404 on /can/latest
            st_nf, body_nf = await g.client.get("api/runs/no-such-run/can/latest")
            assert st_nf == 404 and body_nf["error"]["code"] == "not-found"

    asyncio.run(scenario())


def test_can_trace_query_early_stops_and_ws_can_frames_avoids_spurious_tick_wakeup(monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. CanTraceStore.query() decodes at most `limit` matching entries in both forward and backward directions
    store = CanTraceStore(record_can=True, supported=True)
    store.on_status("recording", ["J1939_CAN"], max_bytes=1_048_576)
    store.add_batch(
        ["J1939_CAN"],
        [[float(i), 0, 0x0CF00400, 1, 8, "0102030405060708"] for i in range(1, 501)],
        seqs=list(range(1, 501)),
    )
    decode_calls = 0
    orig_to_item = store._entry_to_query_item

    def counting_to_item(entry: list) -> dict:
        nonlocal decode_calls
        decode_calls += 1
        return orig_to_item(entry)

    monkeypatch.setattr(store, "_entry_to_query_item", counting_to_item)

    q_fwd = store.query(direction="forward", limit=5)
    assert [it["seq"] for it in q_fwd["items"]] == [1, 2, 3, 4, 5]
    assert q_fwd["has_more"] is True and q_fwd["cursor_seq"] == 5
    assert decode_calls == 5

    decode_calls = 0
    q_bwd = store.query(direction="backward", limit=5)
    assert [it["seq"] for it in q_bwd["items"]] == [496, 497, 498, 499, 500]
    assert q_bwd["has_more"] is True and q_bwd["cursor_seq"] == 496
    assert decode_calls == 5

    decode_calls = 0
    q_zero = store.query(direction="backward", limit=0)
    assert q_zero["items"] == [] and q_zero["has_more"] is True and q_zero["cursor_seq"] is None
    assert decode_calls == 0

    # 2. WsGateway._can_frames_text must NOT set _can_tick_now when has_more=True (watch.due schedules next tick)
    async def check_no_spurious_wakeup() -> None:
        tight = CanLimits(ws_batch_frames=2, ws_period_ms_min=50, ws_period_ms_default=100)
        async with in_process_gui(can_limits=tight) as g:
            st, started = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            rid = started["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="recording", networks=["CAN_A"], max_bytes=1_048_576)
            run.emit(
                "can_batch",
                run=rid,
                networks=["CAN_A"],
                frames=[[float(i), 0, 0x100, 0, 1, "AA"] for i in range(1, 7)],
                seqs=[1, 2, 3, 4, 5, 6],
            )
            await asyncio.sleep(0.02)

            from vehicle_sil_gui.can_trace import CanWatch

            dummy_client = g.server.ws.hub.client(lambda _: asyncio.sleep(0))
            dummy_client.session_of = rid
            watch = CanWatch(run_id=rid, sent_seq=0, period_s=0.1, now=0.0, render=lambda w: None)
            g.server.ws._can_tick_now.clear()
            text = g.server.ws._can_frames_text(watch, dummy_client)
            assert text is not None
            payload = json.loads(text)
            assert payload["has_more"] is True
            assert payload["kept_frames"] == 6 and payload["oldest_seq"] == 1
            assert not g.server.ws._can_tick_now.is_set()

            run.emit("result", run=rid, result={"result": "passed", "ok": True})
            await run.finish()

    asyncio.run(check_no_spurious_wakeup())


@pytest.mark.parametrize("pause_at", ["query_can_log", "file_of", "inline_timeline"])
def test_can_queries_isolated_across_run_switch_during_disk_await(
    monkeypatch: pytest.MonkeyPatch, pause_at: str
) -> None:
    """Mid-flight CAN queries for Run A must never return Run B's data if Run B starts during an await."""
    from vehicle_sil_gui import contracts as C

    async def scenario() -> None:
        async with in_process_gui() as g:
            sock = await g.client.ws()
            await sock.until(is_synced)

            # Start Run A with distinct network CAN_A and frame ID 0x111
            st_a, started_a = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st_a == 200
            rid_a = started_a["run_id"]
            run_a = g.runtime.runs[-1]
            await run_a.started.wait()
            run_a.emit("run_start", run=rid_a, id=1)
            run_a.emit("can_status", run=rid_a, state="recording", networks=["CAN_A"])
            run_a.emit(
                "can_batch",
                run=rid_a,
                networks=["CAN_A"],
                frames=[[5.0, 0, 0x111, 0, 2, "AAAA"]],
                seqs=[1],
            )
            if pause_at == "inline_timeline":
                assert run_a.spec.timeline is not None
                run_a.spec.timeline.write_text(
                    json.dumps({
                        "vehicle_sil_timeline": 2,
                        "vehicle_sil": "0.1.0",
                        "file": "simulation.yaml",
                        "variant": None,
                        "params": [],
                        "time_step_ms": 5,
                        "scenario": None,
                        "recorded_to_ms": 10,
                        "variables": [],
                        "steps": [],
                        "series": [],
                        "lines": [],
                        "findings": [],
                        "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                        "can_frames": [],
                    }),
                    encoding="utf-8",
                )
            run_a.emit("can_status", run=rid_a, state="ended", networks=["CAN_A"])
            run_a.emit("result", run=rid_a, result={"result": "passed", "ok": True, "findings": []})
            await run_a.finish()
            await sock.until(is_ended)
            assert g.server.runs.session is not None and g.server.runs.session.id == rid_a

            # Install a deterministic barrier pausing all 4 endpoints for Run A inside the threadpool await.
            loop = asyncio.get_running_loop()
            all_entered = asyncio.Event()
            release = threading.Event()
            lock = threading.Lock()
            entered_count = 0

            def pause_for_run_a() -> None:
                nonlocal entered_count
                with lock:
                    entered_count += 1
                    if entered_count == 4:
                        loop.call_soon_threadsafe(all_entered.set)
                assert release.wait(timeout=scaled(10.0)), f"timed out waiting for barrier release ({pause_at})"

            timelines = g.server.runs.timelines
            if pause_at == "query_can_log":
                orig_qcl = timelines.query_can_log

                def wrapped_qcl(run_id: str, op: str, **kwargs):
                    if run_id == rid_a:
                        pause_for_run_a()
                    return orig_qcl(run_id, op, **kwargs)

                monkeypatch.setattr(timelines, "query_can_log", wrapped_qcl)
            elif pause_at == "file_of":
                orig_file_of = timelines.file_of

                def wrapped_file_of(run_id: str):
                    if run_id == rid_a:
                        pause_for_run_a()
                    return orig_file_of(run_id)

                monkeypatch.setattr(timelines, "file_of", wrapped_file_of)
            else:
                orig_inline = g.server.runs._query_inline_timeline

                def wrapped_inline(path: Path, op: str, params: dict):
                    pause_for_run_a()
                    return orig_inline(path, op, params)

                monkeypatch.setattr(g.server.runs, "_query_inline_timeline", wrapped_inline)

            endpoints = [
                ("summary", f"api/runs/{rid_a}/can/summary"),
                ("frames", f"api/runs/{rid_a}/can/frames"),
                ("buckets", f"api/runs/{rid_a}/can/buckets?bucket_count=2"),
                ("latest", f"api/runs/{rid_a}/can/latest"),
            ]
            tasks: dict[str, asyncio.Task[tuple[int, dict]]] = {}
            run_b = None
            rid_b = None
            try:
                tasks = {name: asyncio.create_task(g.client.get(url)) for name, url in endpoints}
                await asyncio.wait_for(all_entered.wait(), timeout=scaled(5.0))

                # While all 4 Run A requests are suspended, start Run B with distinct network CAN_B and IDs 0x222/0x333.
                st_b, started_b = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
                assert st_b == 200
                rid_b = started_b["run_id"]
                assert rid_b != rid_a
                run_b = g.runtime.runs[-1]
                await run_b.started.wait()
                run_b.emit("run_start", run=rid_b, id=2)
                run_b.emit("can_status", run=rid_b, state="recording", networks=["CAN_B"])
                run_b.emit(
                    "can_batch",
                    run=rid_b,
                    networks=["CAN_B"],
                    frames=[
                        [50.0, 0, 0x222, 0, 2, "BBBB"],
                        [60.0, 0, 0x333, 0, 2, "CCCC"],
                    ],
                    seqs=[1, 2],
                )
                await sock.until(
                    lambda m: m["type"] == "can_status"
                    and m.get("run_id") == rid_b
                    and m["can"]["state"] == "recording"
                )
                assert g.server.runs.session is not None and g.server.runs.session.id == rid_b
                assert g.server.runs.session.can_trace.kept_frames == 2
            finally:
                release.set()

            results = {name: await task for name, task in tasks.items()}

            # Verify every endpoint returned Run A's data and NEVER Run B's data.
            st_sum, body_sum = results["summary"]
            assert st_sum == 200, body_sum
            C.CanRunSummaryResponse.model_validate(body_sum)
            assert body_sum["retention"]["total_frames"] == 1
            assert [n["name"] for n in body_sum["networks"]] == ["CAN_A"]

            st_frm, body_frm = results["frames"]
            assert st_frm == 200, body_frm
            C.CanFramesQueryResponse.model_validate(body_frm)
            assert body_frm["networks"] == ["CAN_A"]
            assert [(it["network"], it["id"], it["data"]) for it in body_frm["items"]] == [("CAN_A", 0x111, "AAAA")]

            st_bkt, body_bkt = results["buckets"]
            assert st_bkt == 200, body_bkt
            C.CanBucketsResponse.model_validate(body_bkt)
            assert body_bkt["retention"]["total_frames"] == 1
            assert body_bkt["from_ms"] == 5.0 and body_bkt["to_ms"] == 5.0
            assert sum(b["count"] for b in body_bkt["buckets"]) == 1

            st_lat, body_lat = results["latest"]
            assert st_lat == 200, body_lat
            C.CanLatestResponse.model_validate(body_lat)
            assert [(e["latest"]["network"], e["latest"]["id"], e["latest"]["data"]) for e in body_lat["entries"]] == [
                ("CAN_A", 0x111, "AAAA"),
            ]

            # Stop hooks before finishing Run B and checking post-replacement requests.
            monkeypatch.undo()

            # A fresh query for replaced Run A without disk files must return 404 (never Run B's data).
            if pause_at != "inline_timeline":
                for name, url in endpoints:
                    st_nf, body_nf = await g.client.get(url)
                    assert (st_nf, body_nf["error"]["code"]) == (404, "not-found"), (pause_at, name, st_nf, body_nf)

            if run_b is not None and rid_b is not None:
                run_b.emit("can_status", run=rid_b, state="ended", networks=["CAN_B"])
                run_b.emit("result", run=rid_b, result={"result": "passed", "ok": True, "findings": []})
                await run_b.finish()
                await sock.until(is_ended)
            await sock.close()

    asyncio.run(scenario())


def test_can_live_rpc_isolated_across_run_switch_and_staged_run() -> None:
    """Mid-flight live CAN RPC fallback must bind strictly to Run A and never read Run B or staged runs."""
    from vehicle_sil_gui import contracts as C

    async def scenario() -> None:
        async with in_process_gui() as g:
            sock = await g.client.ws()
            await sock.until(is_synced)

            # Start Run A with CAN_A / 0x111 and a live RPC source that pauses and then fails on run shutdown.
            st_a, started_a = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st_a == 200
            rid_a = started_a["run_id"]
            run_a = g.runtime.runs[-1]
            await run_a.started.wait()
            run_a.emit("run_start", run=rid_a, id=1)
            run_a.emit("can_status", run=rid_a, state="recording", networks=["CAN_A"])
            run_a.emit(
                "can_batch",
                run=rid_a,
                networks=["CAN_A"],
                frames=[[5.0, 0, 0x111, 0, 2, "AAAA"]],
                seqs=[1],
            )
            await sock.until(
                lambda m: m["type"] == "can_status" and m.get("run_id") == rid_a and m["can"]["state"] == "recording"
            )

            rpc_all_entered = asyncio.Event()
            rpc_release = asyncio.Event()
            rpc_entered = 0

            class PausingFailingSourceA:
                async def _pause_and_fail(self) -> dict:
                    nonlocal rpc_entered
                    rpc_entered += 1
                    if rpc_entered == 4:
                        rpc_all_entered.set()
                    await asyncio.wait_for(rpc_release.wait(), timeout=scaled(10.0))
                    raise RuntimeError("Run A control server closed")

                async def can_summary(self, *, timeout_s: float = 5.0) -> dict:
                    return await self._pause_and_fail()

                async def query_can_frames(self, **kwargs) -> dict:
                    return await self._pause_and_fail()

                async def can_buckets(self, **kwargs) -> dict:
                    return await self._pause_and_fail()

                async def can_latest(self, **kwargs) -> dict:
                    return await self._pause_and_fail()

                async def close(self) -> None:
                    return None

            active_a = g.server.runs.current
            assert active_a is not None and active_a.session.id == rid_a
            active_a.variables.source = PausingFailingSourceA()

            b_rpc_called = False

            class SourceB:
                async def can_summary(self, *, timeout_s: float = 5.0) -> dict:
                    nonlocal b_rpc_called
                    b_rpc_called = True
                    raise AssertionError("Run A request must never invoke Run B live RPC")

                async def query_can_frames(self, **kwargs) -> dict:
                    nonlocal b_rpc_called
                    b_rpc_called = True
                    raise AssertionError("Run A request must never invoke Run B live RPC")

                async def can_buckets(self, **kwargs) -> dict:
                    nonlocal b_rpc_called
                    b_rpc_called = True
                    raise AssertionError("Run A request must never invoke Run B live RPC")

                async def can_latest(self, **kwargs) -> dict:
                    nonlocal b_rpc_called
                    b_rpc_called = True
                    raise AssertionError("Run A request must never invoke Run B live RPC")

                async def close(self) -> None:
                    return None

            run_b = None
            rid_b = None
            try:
                t_sum = asyncio.create_task(g.client.get(f"api/runs/{rid_a}/can/summary"))
                t_frm = asyncio.create_task(g.client.get(f"api/runs/{rid_a}/can/frames"))
                t_bkt = asyncio.create_task(g.client.get(f"api/runs/{rid_a}/can/buckets?bucket_count=2"))
                t_lat = asyncio.create_task(g.client.get(f"api/runs/{rid_a}/can/latest"))
                await asyncio.wait_for(rpc_all_entered.wait(), timeout=scaled(5.0))

                # Finish Run A and start Run B while Run A's live RPC calls are suspended.
                run_a.emit("can_status", run=rid_a, state="ended", networks=["CAN_A"])
                run_a.emit("result", run=rid_a, result={"result": "passed", "ok": True, "findings": []})
                await run_a.finish()
                await sock.until(is_ended)

                st_b, started_b = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
                assert st_b == 200
                rid_b = started_b["run_id"]
                run_b = g.runtime.runs[-1]
                await run_b.started.wait()
                active_b = g.server.runs.current
                assert active_b is not None and active_b.session.id == rid_b
                active_b.variables.source = SourceB()
                run_b.emit("run_start", run=rid_b, id=2)
                run_b.emit("can_status", run=rid_b, state="recording", networks=["CAN_B"])
                run_b.emit(
                    "can_batch",
                    run=rid_b,
                    networks=["CAN_B"],
                    frames=[[50.0, 0, 0x222, 0, 2, "BBBB"]],
                    seqs=[1],
                )
                await sock.until(
                    lambda m: m["type"] == "can_status"
                    and m.get("run_id") == rid_b
                    and m["can"]["state"] == "recording"
                )
            finally:
                rpc_release.set()

            (st_sum, body_sum), (st_frm, body_frm), (st_bkt, body_bkt), (st_lat, body_lat) = await asyncio.gather(
                t_sum, t_frm, t_bkt, t_lat
            )
            assert b_rpc_called is False

            assert st_sum == 200, body_sum
            C.CanRunSummaryResponse.model_validate(body_sum)
            assert [n["name"] for n in body_sum["networks"]] == ["CAN_A"]
            assert body_sum["retention"]["total_frames"] == 1

            assert st_frm == 200, body_frm
            C.CanFramesQueryResponse.model_validate(body_frm)
            assert [(it["network"], it["id"], it["data"]) for it in body_frm["items"]] == [("CAN_A", 0x111, "AAAA")]

            assert st_bkt == 200, body_bkt
            C.CanBucketsResponse.model_validate(body_bkt)
            assert body_bkt["from_ms"] == 5.0 and body_bkt["to_ms"] == 5.0
            assert sum(b["count"] for b in body_bkt["buckets"]) == 1

            assert st_lat == 200, body_lat
            C.CanLatestResponse.model_validate(body_lat)
            assert [(it["latest"]["network"], it["latest"]["id"], it["count"], it["prev_dlc"]) for it in body_lat["entries"]] == [
                ("CAN_A", 0x111, 1, None)
            ]

            if g.server.runs.current is not None:
                g.server.runs.current.variables.source = None
            if run_b is not None and rid_b is not None:
                run_b.emit("can_status", run=rid_b, state="ended", networks=["CAN_B"])
                run_b.emit("result", run=rid_b, result={"result": "passed", "ok": True, "findings": []})
                await run_b.finish()
                await sock.until(is_ended)

            # Uncommitted staged runs must never be exposed by _find_run_by_id / _can_session_for / REST endpoints.
            staged_started = asyncio.Event()
            orig_start_run = g.runtime.start_run

            async def staged_start_run(spec):
                handle = await orig_start_run(spec)
                handle.waits_for_check = True
                orig_start = handle.start

                def notify_start(sink) -> None:
                    orig_start(sink)
                    staged_started.set()

                handle.start = notify_start
                return handle

            g.runtime.start_run = staged_start_run  # type: ignore[method-assign]
            staged_task = asyncio.create_task(g.client.post("api/run", {"file": "simulation.yaml", "record_can": True}))
            await asyncio.wait_for(staged_started.wait(), timeout=scaled(5.0))
            run_c = g.runtime.runs[-1]
            staged_runs = [r for r in g.server.runs._runs if r.session.staged]
            assert len(staged_runs) == 1
            staged_id = staged_runs[0].session.id
            assert g.server.runs._find_run_by_id(staged_id) is None
            assert g.server.runs._can_session_for(staged_id) is None
            for sub in ("summary", "frames", "buckets", "latest"):
                st_st, body_st = await g.client.get(f"api/runs/{staged_id}/can/{sub}")
                assert (st_st, body_st["error"]["code"]) == (404, "not-found"), (sub, st_st, body_st)

            run_c.emit("check", check={"result": "passed", "ok": True, "findings": []})
            st_c, started_c = await staged_task
            assert st_c == 200 and started_c["run_id"] == staged_id
            run_c.emit("result", run=staged_id, result={"result": "passed", "ok": True, "findings": []})
            await run_c.finish()
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(scenario())


def test_gui_rest_canlog_replay_scan_limited_empty_hops_and_budgets(tmp_path: Path) -> None:
    """GUI REST /api/runs/{id}/can/frames preserves #623 empty-hop scan_limited continuation and 1-request caps."""
    import hashlib
    import struct
    import zlib
    from vehicle_sil_control.can_log import CAN_LOG_FORMAT_VERSION
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.timelines import can_log_path_for

    CAN_LOG_MAGIC = b"VSLCAN01"
    CAN_LOG_FOOTER_MAGIC = b"VSLEND01"
    CAN_LOG_CHUNK_MAGIC = b"CHNK"
    FILE_HEADER_SIZE = 64
    FILE_FLAG_LITTLE_ENDIAN = 1 << 0
    FOOTER_FLAG_CLEAN_CLOSE = 1 << 0
    CODEC_NONE = 0
    CHUNK_FLAG_HAS_EXT = 1 << 1
    FRAME_FLAG_EXTENDED = 1 << 4

    def _splitmix64(x: int) -> int:
        x = (x + 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & 0xFFFFFFFFFFFFFFFF
        return (x ^ (x >> 31)) & 0xFFFFFFFFFFFFFFFF

    def id_bloom_bits(can_id: int, extended: bool) -> tuple[int, int, int]:
        h = _splitmix64(((1 << 32) if extended else 0) | (can_id & 0x1FFFFFFF))
        return (h & 511, (h >> 9) & 511, (h >> 18) & 511)

    def pgn_bloom_bits(pgn: int) -> tuple[int, int, int]:
        h = _splitmix64(pgn & 0x3FFFF)
        return (h & 255, (h >> 8) & 255, (h >> 16) & 255)

    def _write_multichunk_canlog(path: Path, n_chunks: int, match_chunk: int) -> dict[str, Any]:
        net_raw = b"CAN_A"
        net_table = bytearray(struct.pack("<H", len(net_raw)) + net_raw)
        if len(net_table) & 7:
            net_table.extend(b"\x00" * (8 - (len(net_table) & 7)))
        chunks_offset = FILE_HEADER_SIZE + len(net_table)
        out = bytearray(struct.pack(
            "<8sHHIQIIQQ16s",
            CAN_LOG_MAGIC, CAN_LOG_FORMAT_VERSION, FILE_HEADER_SIZE, FILE_FLAG_LITTLE_ENDIAN,
            64 * 1024 * 1024, 65536, 1, FILE_HEADER_SIZE, chunks_offset, b"\x00" * 16,
        ))
        out.extend(net_table)

        headers: list[bytes] = []
        seq = 1
        total = n_chunks * 4
        for ci in range(n_chunks):
            first_seq = seq
            payload = bytearray()
            id_bloom = [0] * 8
            pgn_bloom = [0] * 4
            sa_bitmap = [0] * 4
            min_ns = (ci * 4 + 1) * 1_000_000
            max_ns = (ci * 4 + 4) * 1_000_000
            for k in range(4):
                at_ns = (ci * 4 + k + 1) * 1_000_000
                # All frames share PGN 0xEF00 and SA 0x10; only match_chunk has DA=0x77 (others DA=0x21)
                cid = 0x18EF7710 if (ci == match_chunk and k in (1, 2)) else 0x18EF2110
                data = bytes([ci & 0xFF, k, 0xAA, 0xBB])
                for b in id_bloom_bits(cid, True):
                    id_bloom[b >> 6] |= 1 << (b & 63)
                for b in pgn_bloom_bits(0xEF00):
                    pgn_bloom[b >> 6] |= 1 << (b & 63)
                sa_bitmap[0x10 >> 6] |= 1 << (0x10 & 63)
                payload.extend(struct.pack("<qIHBB", at_ns, cid, 0, FRAME_FLAG_EXTENDED | 4, len(data)))
                payload.extend(data)
                seq += 1
            crc = zlib.crc32(payload) & 0xFFFFFFFF
            file_offset = len(out)
            hdr = struct.pack(
                "<4sBBHQIIIIqqQQ8Q4Q4Q",
                CAN_LOG_CHUNK_MAGIC, CODEC_NONE, CHUNK_FLAG_HAS_EXT, 0,
                first_seq, 4, len(payload), len(payload), crc,
                min_ns, max_ns, 1, file_offset,
                *id_bloom, *pgn_bloom, *sa_bitmap,
            )
            headers.append(hdr)
            out.extend(hdr)
            out.extend(payload)
            if len(out) & 7:
                out.extend(b"\x00" * (8 - (len(out) & 7)))

        index_offset = len(out)
        for hdr in headers:
            out.extend(hdr)
        drop_table_offset = len(out)
        out.extend(struct.pack("<QQQqq", total, 0, 0, -1, -1))
        out.extend(struct.pack(
            "<QQIIQQQQ8s",
            index_offset, drop_table_offset, n_chunks, FOOTER_FLAG_CLEAN_CLOSE,
            total, total, 1, total, CAN_LOG_FOOTER_MAGIC,
        ))
        raw = bytes(out)
        path.write_bytes(raw)
        return {
            "format": 1,
            "max_bytes": 64 * 1024 * 1024,
            "total_frames": total,
            "retained_frames": total,
            "dropped_frames": 0,
            "untimed_dropped": 0,
            "oldest_seq": 1,
            "latest_seq": total,
            "oldest_ms": 1.0,
            "latest_ms": float(total),
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
        }

    async def scenario() -> None:
        async with in_process_gui() as g:
            st1, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st1 == 200
            rid = r1["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            assert run.spec.timeline is not None

            # 12 chunks (48 frames); DA=0x77 appears ONLY in chunk 8 (seqs 34, 35).
            contract = _write_multichunk_canlog(can_log_path_for(run.spec.timeline), n_chunks=12, match_chunk=8)
            run.spec.timeline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.1.0",
                    "file": "simulation.yaml",
                    "variant": None,
                    "params": [],
                    "time_step_ms": 5,
                    "scenario": None,
                    "recorded_to_ms": 50,
                    "variables": [],
                    "steps": [],
                    "series": [],
                    "lines": [],
                    "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_log": contract,
                }),
                encoding="utf-8",
            )
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="ended", networks=["CAN_A"])
            run.emit("result", run=rid, result={"result": "passed", "ok": True, "findings": []})
            await run.finish()
            await asyncio.sleep(0.05)

            # 1. Strict REST 1-request budget validation remains enforced (limit 0..2000, scan_limit_chunks 1..256).
            for bad_qs in ("limit=2001", "scan_limit_chunks=0", "scan_limit_chunks=257"):
                st_bad, _ = await g.client.get(f"api/runs/{rid}/can/frames?{bad_qs}")
                assert st_bad == 400, bad_qs

            # 2. Forward empty-hop scan_limited continuation via CanLogReader.query() (#623 contract).
            collected_fwd: list[int] = []
            empty_hops = 0
            after_seq: int | None = None
            while True:
                qs = "da=0x77&scan_limit_chunks=3&limit=50"
                if after_seq is not None:
                    qs += f"&after_seq={after_seq}"
                st, body = await g.client.get(f"api/runs/{rid}/can/frames?{qs}")
                assert st == 200, body
                C.CanFramesQueryResponse.model_validate(body)
                seqs = [it["seq"] for it in body["items"]]
                collected_fwd.extend(seqs)
                if not body["has_more"]:
                    assert body["scan_limited"] is False
                    assert body["cursor_seq"] is None
                    break
                if not seqs:
                    empty_hops += 1
                    assert body["scan_limited"] is True
                assert body["cursor_seq"] is not None
                after_seq = body["cursor_seq"]
            assert collected_fwd == [34, 35]
            assert empty_hops == 2

            # 3. Backward empty-hop scan_limited continuation via CanLogReader.query().
            collected_bwd: list[int] = []
            bwd_empty_hops = 0
            before_seq: int | None = None
            while True:
                qs = "da=0x77&direction=backward&scan_limit_chunks=3&limit=50"
                if before_seq is not None:
                    qs += f"&before_seq={before_seq}"
                st, body = await g.client.get(f"api/runs/{rid}/can/frames?{qs}")
                assert st == 200, body
                C.CanFramesQueryResponse.model_validate(body)
                seqs = [it["seq"] for it in body["items"]]
                collected_bwd = seqs + collected_bwd
                if not body["has_more"]:
                    assert body["scan_limited"] is False
                    assert body["cursor_seq"] is None
                    break
                if not seqs:
                    bwd_empty_hops += 1
                    assert body["scan_limited"] is True
                assert body["cursor_seq"] is not None
                before_seq = body["cursor_seq"]
            assert collected_bwd == [34, 35]
            assert bwd_empty_hops == 2

    asyncio.run(scenario())


def test_can_j1939_rest_wave5_bam_rts_cross_bus_and_detail(tmp_path: Path) -> None:
    """GUI REST /can/j1939/messages & /{seq} reconstruct Wave-5 20B BAM across chunks, cross-bus same-SA, RTS/CTS + ACK, and non-complete transfers."""
    import hashlib
    import struct
    import zlib
    from vehicle_sil_control.can_log import CAN_LOG_FORMAT_VERSION
    from vehicle_sil_control.timeline import decode_j1939_id
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.timelines import can_log_path_for

    CAN_LOG_MAGIC = b"VSLCAN01"
    CAN_LOG_FOOTER_MAGIC = b"VSLEND01"
    CAN_LOG_CHUNK_MAGIC = b"CHNK"
    FILE_HEADER_SIZE = 64
    FILE_FLAG_LITTLE_ENDIAN = 1 << 0
    FOOTER_FLAG_CLEAN_CLOSE = 1 << 0
    CODEC_NONE = 0
    CHUNK_FLAG_HAS_EXT = 1 << 1
    FRAME_FLAG_EXTENDED = 1 << 4

    def _splitmix64(x: int) -> int:
        x = (x + 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & 0xFFFFFFFFFFFFFFFF
        x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & 0xFFFFFFFFFFFFFFFF
        return (x ^ (x >> 31)) & 0xFFFFFFFFFFFFFFFF

    def id_bloom_bits(can_id: int, extended: bool) -> tuple[int, int, int]:
        h = _splitmix64(((1 << 32) if extended else 0) | (can_id & 0x1FFFFFFF))
        return (h & 511, (h >> 9) & 511, (h >> 18) & 511)

    def pgn_bloom_bits(pgn: int) -> tuple[int, int, int]:
        h = _splitmix64(pgn & 0x3FFFF)
        return (h & 255, (h >> 8) & 255, (h >> 16) & 255)

    def _write_canlog_chunks(
        path: Path,
        networks: list[str],
        chunks: list[list[tuple[int, int, int, bytes]]],
    ) -> dict[str, Any]:
        net_table = bytearray()
        for name in networks:
            raw_n = name.encode("utf-8")
            net_table.extend(struct.pack("<H", len(raw_n)) + raw_n)
        if len(net_table) & 7:
            net_table.extend(b"\x00" * (8 - (len(net_table) & 7)))
        chunks_offset = FILE_HEADER_SIZE + len(net_table)
        out = bytearray(struct.pack(
            "<8sHHIQIIQQ16s",
            CAN_LOG_MAGIC, CAN_LOG_FORMAT_VERSION, FILE_HEADER_SIZE, FILE_FLAG_LITTLE_ENDIAN,
            64 * 1024 * 1024, 65536, len(networks), FILE_HEADER_SIZE, chunks_offset, b"\x00" * 16,
        ))
        out.extend(net_table)
        headers: list[bytes] = []
        seq = 1
        per_net_counts = [0] * len(networks)
        oldest_ns: int | None = None
        latest_ns: int | None = None
        for ch_frames in chunks:
            first_seq = seq
            payload = bytearray()
            id_bloom = [0] * 8
            pgn_bloom = [0] * 4
            sa_bitmap = [0] * 4
            net_mask = 0
            min_ns = ch_frames[0][0]
            max_ns = ch_frames[0][0]
            for at_ns, net_idx, cid, data in ch_frames:
                min_ns = min(min_ns, at_ns)
                max_ns = max(max_ns, at_ns)
                oldest_ns = at_ns if oldest_ns is None else min(oldest_ns, at_ns)
                latest_ns = at_ns if latest_ns is None else max(latest_ns, at_ns)
                net_mask |= 1 << net_idx
                per_net_counts[net_idx] += 1
                j = decode_j1939_id(cid)
                for b in id_bloom_bits(cid, True):
                    id_bloom[b >> 6] |= 1 << (b & 63)
                for b in pgn_bloom_bits(j["pgn"]):
                    pgn_bloom[b >> 6] |= 1 << (b & 63)
                sa_bitmap[j["sa"] >> 6] |= 1 << (j["sa"] & 63)
                payload.extend(struct.pack("<qIHBB", at_ns, cid, net_idx, FRAME_FLAG_EXTENDED | len(data), len(data)))
                payload.extend(data)
                seq += 1
            crc = zlib.crc32(payload) & 0xFFFFFFFF
            file_offset = len(out)
            hdr = struct.pack(
                "<4sBBHQIIIIqqQQ8Q4Q4Q",
                CAN_LOG_CHUNK_MAGIC, CODEC_NONE, CHUNK_FLAG_HAS_EXT, 0,
                first_seq, len(ch_frames), len(payload), len(payload), crc,
                min_ns, max_ns, net_mask, file_offset,
                *id_bloom, *pgn_bloom, *sa_bitmap,
            )
            headers.append(hdr)
            out.extend(hdr)
            out.extend(payload)
            if len(out) & 7:
                out.extend(b"\x00" * (8 - (len(out) & 7)))
        total = seq - 1
        index_offset = len(out)
        for hdr in headers:
            out.extend(hdr)
        drop_table_offset = len(out)
        for cnt in per_net_counts:
            out.extend(struct.pack("<QQQqq", cnt, 0, 0, -1, -1))
        out.extend(struct.pack(
            "<QQIIQQQQ8s",
            index_offset, drop_table_offset, len(chunks), FOOTER_FLAG_CLEAN_CLOSE,
            total, total, 1, total, CAN_LOG_FOOTER_MAGIC,
        ))
        raw = bytes(out)
        path.write_bytes(raw)
        return {
            "format": 1,
            "max_bytes": 64 * 1024 * 1024,
            "total_frames": total,
            "retained_frames": total,
            "dropped_frames": 0,
            "untimed_dropped": 0,
            "oldest_seq": 1,
            "latest_seq": total,
            "oldest_ms": (oldest_ns or 0) / 1e6,
            "latest_ms": (latest_ns or 0) / 1e6,
            "bytes": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(),
        }

    # Wave-5 20-byte BAM payload (bytes 0x10..0x23) straddling chunk 0 -> chunk 1,
    # interleaved with CAN2 same-SA (0x21) single frames, orphan DT, decoy BAM, plus
    # RTS/CTS 20B with reverse CTS, duplicate DT retransmit, distinct EOMA time, and aborted RTS.
    bam_payload = bytes(range(0x10, 0x24))
    rts_payload = bytes(range(0xA0, 0xB4))
    MS = 1_000_000
    chunk0 = [
        # seq 1: CAN1 BAM 20B PGN 0xFECA SA=0x21
        (1 * MS, 0, 0x1CECFF21, bytes([32, 20, 0, 3, 0xFF, 0xCA, 0xFE, 0x00])),
        # seq 2: CAN2 single PDU2 0xF004 SA=0x21
        (2 * MS, 1, 0x0CF00421, bytes([1, 2, 3, 4, 5, 6, 7, 8])),
        # seq 3: CAN2 orphan TP.DT #1 SA=0x21
        (3 * MS, 1, 0x1CEBFF21, bytes([1, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x00, 0x00])),
        # seq 4: CAN1 BAM DT #1
        (4 * MS, 0, 0x1CEBFF21, bytes([1]) + bam_payload[0:7]),
        # seq 5: CAN2 single PDU2 0xFEF1 SA=0x21
        (5 * MS, 1, 0x18FEF121, bytes([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])),
    ]
    chunk1 = [
        # seq 6: CAN1 BAM DT #2
        (6 * MS, 0, 0x1CEBFF21, bytes([2]) + bam_payload[7:14]),
        # seq 7: CAN2 decoy BAM 9B PGN 0xFEEB SA=0x21 (no DTs -> in_progress)
        (7 * MS, 1, 0x1CECFF21, bytes([32, 9, 0, 2, 0xFF, 0xEB, 0xFE, 0x00])),
        # seq 8: CAN1 BAM DT #3 (completes 20B BAM at 8 ms!)
        (8 * MS, 0, 0x1CEBFF21, bytes([3]) + bam_payload[14:20] + bytes([0xFF])),
        # seq 9: CAN2 single PDU1 specific DA=0x33 PGN 0xEF00 SA=0x21
        (9 * MS, 1, 0x18EF3321, bytes([0xAA, 0xBB, 0xCC, 0xDD, 0, 0, 0, 0])),
    ]
    chunk2 = [
        # seq 10: CAN1 RTS 20B PGN 0xFECE SA=0x10 -> DA=0x21
        (10 * MS, 0, 0x1CEC2110, bytes([16, 20, 0, 3, 3, 0xCE, 0xFE, 0x00])),
        # seq 11: CAN1 CTS from responder SA=0x21 -> DA=0x10
        (12 * MS, 0, 0x1CEC1021, bytes([17, 3, 1, 0xFF, 0xFF, 0xCE, 0xFE, 0x00])),
        # seq 12: CAN1 DT #1
        (14 * MS, 0, 0x1CEB2110, bytes([1]) + rts_payload[0:7]),
        # seq 13: CAN1 DT #1 retransmit (identical payload)
        (15 * MS, 0, 0x1CEB2110, bytes([1]) + rts_payload[0:7]),
        # seq 14: CAN1 DT #2
        (18 * MS, 0, 0x1CEB2110, bytes([2]) + rts_payload[7:14]),
        # seq 15: CAN1 DT #3 (SniffedTransfer::time = 22 ms!)
        (22 * MS, 0, 0x1CEB2110, bytes([3]) + rts_payload[14:20] + bytes([0xFF])),
        # seq 16: CAN1 EOM_ACK from responder at 30 ms (ack_at_ms = 30 ms != at_ms = 22 ms!)
        (30 * MS, 0, 0x1CEC1021, bytes([19, 20, 0, 3, 0xFF, 0xCE, 0xFE, 0x00])),
        # seq 17: CAN1 RTS PGN 0xFED0 SA=0x11 -> DA=0x22, aborted by receiver at seq 18
        (40 * MS, 0, 0x1CEC2211, bytes([16, 14, 0, 2, 2, 0xD0, 0xFE, 0x00])),
        (42 * MS, 0, 0x1CEC1122, bytes([255, 1, 0xFF, 0xFF, 0xFF, 0xD0, 0xFE, 0x00])),
    ]

    async def scenario() -> None:
        async with in_process_gui() as g:
            st1, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st1 == 200
            rid = r1["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            assert run.spec.timeline is not None

            contract = _write_canlog_chunks(
                can_log_path_for(run.spec.timeline),
                ["CAN1", "CAN2"],
                [chunk0, chunk1, chunk2],
            )
            run.spec.timeline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.1.0",
                    "file": "simulation.yaml",
                    "variant": None,
                    "params": [],
                    "time_step_ms": 5,
                    "scenario": None,
                    "recorded_to_ms": 50,
                    "variables": [],
                    "steps": [],
                    "series": [],
                    "lines": [],
                    "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_log": contract,
                }),
                encoding="utf-8",
            )
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="ended", networks=["CAN1", "CAN2"])
            run.emit("result", run=rid, result={"result": "passed", "ok": True, "findings": []})
            await run.finish()
            await asyncio.sleep(0.05)

            # 1. Exact original PGN query for Wave-5 20B BAM across chunk boundary + cross-bus same-SA
            st, bam_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages?pgn=0xFECA")
            assert st == 200, bam_res
            C.CanJ1939MessagesResponse.model_validate(bam_res)
            assert len(bam_res["items"]) == 1
            bam = bam_res["items"][0]
            assert bam["network"] == "CAN1"
            assert bam["transport"] == "bam"
            assert bam["status"] == "complete"
            assert bam["pgn"] == 0xFECA and bam["pgn_hex"] == "0xFECA"
            assert bam["sa"] == 0x21 and bam["da"] == 0xFF and bam["da_kind"] == "global"
            assert bam["length"] == 20 and bam["expected_length"] == 20
            assert bam["data"] == bam_payload.hex().upper()
            assert bam["first_seq"] == 1 and bam["last_seq"] == 8 and bam["frame_count"] == 4
            assert bam["at_ms"] == 8.0 and bam["started_at_ms"] == 1.0 and bam["ack_at_ms"] is None

            # 2. Detail expansion for BAM shows all 4 constituent frames in chronological order
            st_d, bam_det = await g.client.get(f"api/runs/{rid}/can/j1939/messages/{bam['seq']}")
            assert st_d == 200, bam_det
            C.CanJ1939MessageDetailResponse.model_validate(bam_det)
            assert bam_det["found"] is True and bam_det["evicted"] is False
            assert [f["frame"]["seq"] for f in bam_det["frames"]] == [1, 4, 6, 8]
            assert [f["role"] for f in bam_det["frames"]] == ["bam", "dt", "dt", "dt"]
            assert [f["tp_seq"] for f in bam_det["frames"]] == [None, 1, 2, 3]

            # 3. BAM vs PDU2 DA filter distinction
            st_none, none_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages?da_kind=none")
            assert st_none == 200
            assert {it["pgn"] for it in none_res["items"]} == {0xF004, 0xFEF1}
            assert all(it["transport"] == "single" and it["da"] is None for it in none_res["items"])

            st_glob, glob_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages?da_kind=global")
            assert st_glob == 200
            assert any(it["pgn"] == 0xFECA and it["transport"] == "bam" for it in glob_res["items"])
            assert all(it["pgn"] not in (0xF004, 0xFEF1) for it in glob_res["items"])

            # 4. Post-reconstruction pgn_prefix search ("FE") finds BAM + RTS/CTS + PDU2 + incomplete + aborted
            st_pre, pre_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages?pgn_prefix=FE")
            assert st_pre == 200
            assert {it["pgn"] for it in pre_res["items"]} == {0xFECA, 0xFEF1, 0xFEEB, 0xFECE, 0xFED0}

            # 5. RTS/CTS detail: distinct at_ms (22.0) vs ack_at_ms (30.0), reverse CTS/EOMA, retransmit DT
            st_rts, rts_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages?pgn=0xFECE")
            assert st_rts == 200 and len(rts_res["items"]) == 1
            rts = rts_res["items"][0]
            assert rts["transport"] == "rts_cts" and rts["status"] == "complete"
            assert rts["at_ms"] == 22.0 and rts["ack_at_ms"] == 30.0 and rts["started_at_ms"] == 10.0
            assert rts["retransmit_count"] == 1
            assert rts["data"] == rts_payload.hex().upper()
            st_rd, rts_det = await g.client.get(f"api/runs/{rid}/can/j1939/messages/{rts['seq']}")
            assert st_rd == 200
            C.CanJ1939MessageDetailResponse.model_validate(rts_det)
            assert [f["role"] for f in rts_det["frames"]] == ["rts", "cts", "dt", "dt", "dt", "dt", "eom_ack"]
            assert [f["direction"] for f in rts_det["frames"]] == [
                "initiator", "responder", "initiator", "initiator", "initiator", "initiator", "responder"
            ]
            assert rts_det["frames"][3]["retransmit"] is True

            # 6. Non-complete transfers (in_progress decoy BAM, aborted RTS, orphan DT) have empty data
            st_all, all_res = await g.client.get(f"api/runs/{rid}/can/j1939/messages")
            assert st_all == 200
            by_status = {it["status"]: it for it in all_res["items"]}
            assert "in_progress" in by_status and by_status["in_progress"]["data"] == ""
            assert "aborted_by_receiver" in by_status and by_status["aborted_by_receiver"]["data"] == ""
            assert by_status["aborted_by_receiver"]["abort_reason"] == 1
            assert "orphan" in by_status and by_status["orphan"]["data"] == ""

            # 7. Composite cursor paging forward & backward match full list identically
            expected_keys = [(it["at_ns"], it["seq"]) for it in all_res["items"]]
            fwd_keys: list[tuple[int, int]] = []
            after_at_ns: int | None = None
            after_seq: int | None = None
            while True:
                qs = "limit=2"
                if after_at_ns is not None and after_seq is not None:
                    qs += f"&after_at_ns={after_at_ns}&after_seq={after_seq}"
                st_p, p = await g.client.get(f"api/runs/{rid}/can/j1939/messages?{qs}")
                assert st_p == 200
                fwd_keys.extend((it["at_ns"], it["seq"]) for it in p["items"])
                if not p["has_more"]:
                    break
                after_at_ns, after_seq = p["cursor_at_ns"], p["cursor_seq"]
            assert fwd_keys == expected_keys

            bwd_keys: list[tuple[int, int]] = []
            before_at_ns: int | None = None
            before_seq: int | None = None
            while True:
                qs = "direction=backward&limit=2"
                if before_at_ns is not None and before_seq is not None:
                    qs += f"&before_at_ns={before_at_ns}&before_seq={before_seq}"
                st_p, p = await g.client.get(f"api/runs/{rid}/can/j1939/messages?{qs}")
                assert st_p == 200
                bwd_keys = [(it["at_ns"], it["seq"]) for it in p["items"]] + bwd_keys
                if not p["has_more"]:
                    break
                before_at_ns, before_seq = p["cursor_at_ns"], p["cursor_seq"]
            assert bwd_keys == expected_keys

            # 8. Validation and 404 on unknown seq
            st_404, body_404 = await g.client.get(f"api/runs/{rid}/can/j1939/messages/999999")
            assert st_404 == 404 and body_404["error"]["code"] == "not-found"
            for bad_path in (
                f"api/runs/{rid}/can/j1939/messages/abc",
                f"api/runs/{rid}/can/j1939/messages/0",
                f"api/runs/{rid}/can/j1939/messages?limit=2001",
                f"api/runs/{rid}/can/j1939/messages?transport=invalid",
                f"api/runs/{rid}/can/j1939/messages?status=bogus",
                f"api/runs/{rid}/can/j1939/messages?from_ms=20&to_ms=10",
            ):
                st_bad, _ = await g.client.get(bad_path)
                assert st_bad == 400, bad_path

    asyncio.run(scenario())


def test_can_j1939_rest_routing_live_unsupported_inline_and_run_pinning(tmp_path: Path) -> None:
    """Live gRPC hook routing, run-switch pinning across await, 400 unsupported on inline/no-gRPC, and 404 on unknown/monitor."""
    from vehicle_sil_gui import contracts as C

    class _J1939HookSource:
        def __init__(self, run_tag: str, gate: asyncio.Event | None = None) -> None:
            self.run_tag = run_tag
            self.gate = gate
            self.entered = asyncio.Event()
            self.calls: list[tuple[str, dict[str, Any]]] = []

        def start(self, sink: Any) -> None:
            _ = sink

        async def close(self) -> None:
            return None

        async def query_can_j1939_messages(self, **kwargs: Any) -> dict[str, Any]:
            self.calls.append(("messages", kwargs))
            self.entered.set()
            if self.gate is not None:
                await self.gate.wait()
            return {
                "retention": {
                    "available": True, "recording": True, "closed": False, "clean_close": True,
                    "max_bytes": 65536, "retained_bytes": 64, "chunk_count": 1,
                    "total_frames": 1, "retained_frames": 1, "dropped_frames": 0, "untimed_dropped": 0,
                    "oldest_seq": 1, "latest_seq": 1, "oldest_at_ns": 1_000_000, "latest_at_ns": 1_000_000,
                    "oldest_ms": 1.0, "latest_ms": 1.0,
                },
                "networks": [self.run_tag],
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_at_ns": None,
                "cursor_seq": None,
                "scanned_chunks": 1,
                "skipped_chunks": 0,
                "total_chunks_in_range": 1,
                "requested_evicted": False,
                "skipped_non_j1939_frames": 0,
            }

        async def get_can_j1939_message_detail(self, *, first_seq: int, timeout_s: float = 5.0) -> dict[str, Any]:
            self.calls.append(("detail", {"first_seq": first_seq, "timeout_s": timeout_s}))
            return {
                "retention": {
                    "available": True, "recording": True, "closed": False, "clean_close": True,
                    "max_bytes": 65536, "retained_bytes": 64, "chunk_count": 1,
                    "total_frames": 1, "retained_frames": 1, "dropped_frames": 0, "untimed_dropped": 0,
                    "oldest_seq": 1, "latest_seq": 1, "oldest_at_ns": 1_000_000, "latest_at_ns": 1_000_000,
                    "oldest_ms": 1.0, "latest_ms": 1.0,
                },
                "networks": [self.run_tag],
                "found": False,
                "evicted": True,
                "partial_frames_evicted": True,
                "message": None,
                "frames": [],
            }

    async def scenario() -> None:
        async with in_process_gui() as g:
            # 1. Unknown run / external monitor id -> 404 not-found
            st_nf, body_nf = await g.client.get("api/runs/can-monitor-1/can/j1939/messages")
            assert st_nf == 404 and body_nf["error"]["code"] == "not-found"

            # 2. Live run with no gRPC J1939 RPC -> 400 unsupported (never Python TP fallback)
            st1, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st1 == 200
            rid_a = r1["run_id"]
            run_a = g.runtime.runs[-1]
            await run_a.started.wait()
            run_a.emit("run_start", run=rid_a, id=1)
            run_a.emit("can_status", run=rid_a, state="recording", networks=["CAN_A"], max_bytes=65536)
            await asyncio.sleep(0.02)

            st_unsup, body_unsup = await g.client.get(f"api/runs/{rid_a}/can/j1939/messages")
            assert st_unsup == 400 and body_unsup["error"]["code"] == "unsupported"

            # 3. Attach live gRPC hook to Run A; start in-flight request, switch to Run B mid-await -> Run A stays pinned!
            gate = asyncio.Event()
            src_a = _J1939HookSource("NET_RUN_A", gate=gate)
            assert g.server.runs.current is not None
            g.server.runs.current.variables.source = src_a  # type: ignore[assignment]

            # Evicted detail returns 200 with evicted=True
            st_ev, body_ev = await g.client.get(f"api/runs/{rid_a}/can/j1939/messages/1")
            assert st_ev == 200 and body_ev["evicted"] is True and body_ev["found"] is False
            C.CanJ1939MessageDetailResponse.model_validate(body_ev)

            inflight = asyncio.create_task(g.client.get(f"api/runs/{rid_a}/can/j1939/messages?pgn_prefix=F0"))
            await src_a.entered.wait()

            # Finish Run A with inline-only timeline (no can_log) and start Run B while Run A's live RPC is awaiting
            assert run_a.spec.timeline is not None
            run_a.spec.timeline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.1.0",
                    "file": "simulation.yaml",
                    "variant": None,
                    "params": [],
                    "time_step_ms": 5,
                    "scenario": None,
                    "recorded_to_ms": 10,
                    "variables": [],
                    "steps": [],
                    "series": [],
                    "lines": [],
                    "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_frames": [],
                }),
                encoding="utf-8",
            )
            run_a.emit("result", run=rid_a, result={"result": "passed", "ok": True, "findings": []})
            await run_a.finish()
            await asyncio.sleep(0.02)

            st2, r2 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st2 == 200
            rid_b = r2["run_id"]
            assert rid_b != rid_a
            run_b = g.runtime.runs[-1]
            await run_b.started.wait()
            src_b = _J1939HookSource("NET_RUN_B")
            assert g.server.runs.current is not None
            g.server.runs.current.variables.source = src_b  # type: ignore[assignment]

            gate.set()
            st_a_res, body_a_res = await inflight
            assert st_a_res == 200 and body_a_res["networks"] == ["NET_RUN_A"]
            assert src_a.calls[-1][1]["pgn_prefix"] == "F0"

            # 4. Run A now has only an inline timeline (no .canlog) -> 400 unsupported (inline-timeline)
            st_inl, body_inl = await g.client.get(f"api/runs/{rid_a}/can/j1939/messages")
            assert st_inl == 400 and body_inl["error"]["code"] == "unsupported"
            assert body_inl["error"]["detail"]["reason"] == "inline-timeline"

            run_b.emit("result", run=rid_b, result={"result": "passed", "ok": True, "findings": []})
            await run_b.finish()

    asyncio.run(scenario())


def test_can_j1939_rest_transient_grpc_and_teardown_return_503_not_unsupported() -> None:
    """BF-1 regression: transient gRPC errors and end-of-run teardown must return 503 unavailable, never 400 unsupported-backend."""
    from vehicle_sil_gui.source import SourceError

    class _FlakyJ1939Source:
        def __init__(self) -> None:
            self.mode: str = "timeout"

        def start(self, sink: Any) -> None:
            _ = sink

        async def close(self) -> None:
            return None

        async def query_can_j1939_messages(self, **kwargs: Any) -> dict[str, Any] | None:
            _ = kwargs
            if self.mode == "timeout":
                raise SourceError("timeout", "DEADLINE_EXCEEDED: busy")
            if self.mode == "unavailable":
                raise SourceError("unavailable", "UNAVAILABLE: control server closing")
            if self.mode == "unimplemented":
                return None
            return {
                "retention": {
                    "available": True, "recording": True, "closed": False, "clean_close": True,
                    "max_bytes": 65536, "retained_bytes": 64, "chunk_count": 1,
                    "total_frames": 1, "retained_frames": 1, "dropped_frames": 0, "untimed_dropped": 0,
                    "oldest_seq": 1, "latest_seq": 1, "oldest_at_ns": 1_000_000, "latest_at_ns": 1_000_000,
                    "oldest_ms": 1.0, "latest_ms": 1.0,
                },
                "networks": ["CAN0"],
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_at_ns": None,
                "cursor_seq": None,
                "scanned_chunks": 1,
                "skipped_chunks": 0,
                "total_chunks_in_range": 1,
                "requested_evicted": False,
                "skipped_non_j1939_frames": 0,
            }

        async def get_can_j1939_message_detail(self, *, first_seq: int, timeout_s: float = 5.0) -> dict[str, Any] | None:
            _ = (first_seq, timeout_s)
            if self.mode == "timeout":
                raise SourceError("timeout", "DEADLINE_EXCEEDED: detail busy")
            return None

    async def scenario() -> None:
        async with in_process_gui() as g:
            st, r = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            rid = r["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="recording", networks=["CAN0"], max_bytes=65536)
            await asyncio.sleep(0.02)

            src = _FlakyJ1939Source()
            assert g.server.runs.current is not None
            g.server.runs.current.variables.source = src  # type: ignore[assignment]

            # 1. Transient gRPC timeout -> 503 unavailable (reason=grpc-unavailable)
            st_to, body_to = await g.client.get(f"api/runs/{rid}/can/j1939/messages")
            assert st_to == 503 and body_to["error"]["code"] == "unavailable"
            assert body_to["error"]["detail"]["reason"] == "grpc-unavailable"

            st_dto, body_dto = await g.client.get(f"api/runs/{rid}/can/j1939/messages/1")
            assert st_dto == 503 and body_dto["error"]["code"] == "unavailable"
            assert body_dto["error"]["detail"]["reason"] == "grpc-unavailable"

            # 2. Transient gRPC unavailable -> 503 unavailable
            src.mode = "unavailable"
            st_un, body_un = await g.client.get(f"api/runs/{rid}/can/j1939/messages")
            assert st_un == 503 and body_un["error"]["code"] == "unavailable"
            assert body_un["error"]["detail"]["reason"] == "grpc-unavailable"

            # 3. True gRPC UNIMPLEMENTED (returns None) while healthy -> 400 unsupported (reason=unsupported-backend)
            src.mode = "unimplemented"
            st_ui, body_ui = await g.client.get(f"api/runs/{rid}/can/j1939/messages")
            assert st_ui == 400 and body_ui["error"]["code"] == "unsupported"
            assert body_ui["error"]["detail"]["reason"] == "unsupported-backend"

            # 4. Run-teardown gap (variables closed before timeline/.canlog registered) -> 503 unavailable (reason=closing)
            src.mode = "ok"
            await g.server.runs.current.variables.close()
            st_cl, body_cl = await g.client.get(f"api/runs/{rid}/can/j1939/messages")
            assert st_cl == 503 and body_cl["error"]["code"] == "unavailable"
            assert body_cl["error"]["detail"]["reason"] == "closing"

            run.emit("result", run=rid, result={"result": "passed", "ok": True, "findings": []})
            await run.finish()

    asyncio.run(scenario())


def test_read_after_accounts_for_evicted_gap_on_reconnect_and_preserves_contiguous_control() -> None:
    """F-1: read_after(after_seq > 0) reports (oldest - 1) - after_seq in client_dropped on tail eviction gap."""
    store = CanTraceStore(
        limits=CanLimits(max_frames=100, max_frames_per_network=100, ws_batch_frames=16),
        record_can=True,
    )
    store.on_status("recording", networks=["J1939_CAN"], max_bytes=65536)
    assert store.ring_log_backed is True
    # Phase 1: initial watch receives seq 1..10
    store.add_batch(["J1939_CAN"], [[float(i * 10), 0, 0x18FF1000, 1, 2, "0102"] for i in range(1, 11)])
    r1 = store.read_after(0)
    assert [f[0] for f in r1.frames] == list(range(1, 11))
    assert r1.client_dropped == 0
    assert r1.cursor == 10

    # Control: small advance without eviction (seq 11..20) has client_dropped == 0
    store.add_batch(["J1939_CAN"], [[float(i * 10), 0, 0x18FF1000, 1, 2, "0102"] for i in range(11, 21)])
    r_ctrl = store.read_after(10)
    assert [f[0] for f in r_ctrl.frames] == list(range(11, 21))
    assert r_ctrl.client_dropped == 0
    assert r_ctrl.cursor == 20

    # Phase 2: while unwatched/disconnected, 200 more frames arrive (total=220, kept=100 -> oldest=121)
    # Skipped frames between cursor=20 and oldest=121 are seq 21..120 -> 100 frames
    store.add_batch(["J1939_CAN"], [[float(i * 10), 0, 0x18FF1000, 1, 2, "0102"] for i in range(21, 221)])
    assert store.oldest_seq == 121
    r_gap = store.read_after(20)
    assert r_gap.frames[0][0] == 121
    assert r_gap.client_dropped == 100
    assert r_gap.has_more is True

    # Follow-up batch from returned cursor does NOT double-count the gap
    r_next = store.read_after(r_gap.cursor)
    assert r_next.frames[0][0] == r_gap.cursor + 1
    assert r_next.client_dropped == 0


def test_can_id_prefix_query_params_store_and_http_endpoints() -> None:
    """Arch F6: can_id_prefix parses, validates, and filters Raw CAN frames + buckets with 3-rule semantics."""
    from vehicle_sil_gui.can_trace import parse_can_query_params

    # Parsing + validation
    p_ok = parse_can_query_params({"can_id_prefix": "  0x123  "}, for_buckets=False)
    assert p_ok["can_id_prefix"] == "0x123"
    p_blank = parse_can_query_params({"can_id_prefix": "   "}, for_buckets=True)
    assert p_blank["can_id_prefix"] is None
    with pytest.raises(ValueError, match="can_id_prefix"):
        parse_can_query_params({"can_id_prefix": "123\x00"}, for_buckets=False)
    with pytest.raises(ValueError, match="can_id_prefix"):
        parse_can_query_params({"can_id_prefix": "A" * 65}, for_buckets=False)

    # CanTraceStore query() & buckets() 3-rule semantics
    store = CanTraceStore(record_can=True)
    store.add_batch(
        ["CAN0"],
        [
            [10.0, 0, 0x123, 0, 2, "0102"],       # seq 1: STD 0x123
            [20.0, 0, 0x012, 0, 2, "0102"],       # seq 2: STD 0x012
            [30.0, 0, 0x01234567, 1, 2, "0102"],  # seq 3: EXT 0x01234567
            [40.0, 0, 0x00123456, 1, 2, "0102"],  # seq 4: EXT 0x00123456
            [50.0, 0, 0x00000012, 1, 2, "0102"],  # seq 5: EXT 0x00000012
            [60.0, 0, 0x456, 0, 2, "0102"],       # seq 6: STD 0x456
        ],
    )
    q_123 = store.query(can_id_prefix="123")
    assert [it["seq"] for it in q_123["items"]] == [1, 3, 4]
    q_0123 = store.query(can_id_prefix="0123")
    assert [it["seq"] for it in q_0123["items"]] == [1, 3]
    q_01 = store.query(can_id_prefix="01")
    assert [it["seq"] for it in q_01["items"]] == [2, 3]
    q_std_12 = store.query(can_id_prefix="12", extended=False)
    assert [it["seq"] for it in q_std_12["items"]] == [1, 2]
    b_123 = store.buckets(can_id_prefix="123", bucket_count=6)
    assert sum(b["count"] for b in b_123["buckets"]) == 3

    # End-to-end HTTP GET /api/runs/<rid>/can/{frames,buckets}?can_id_prefix=123
    async def scenario() -> None:
        async with in_process_gui() as g:
            st, r = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st == 200
            rid = r["run_id"]
            run = g.runtime.runs[-1]
            await run.started.wait()
            run.emit("run_start", run=rid, id=1)
            run.emit("can_status", run=rid, state="recording", networks=["CAN0"])
            run.emit(
                "can_batch",
                run=rid,
                networks=["CAN0"],
                frames=[
                    [10.0, 0, 0x123, 0, 2, "0102"],
                    [20.0, 0, 0x01234567, 1, 2, "0102"],
                    [30.0, 0, 0x456, 0, 2, "0102"],
                ],
            )
            await asyncio.sleep(0.03)

            st_f, body_f = await g.client.get(f"api/runs/{rid}/can/frames?can_id_prefix=123")
            assert st_f == 200
            assert [it["id"] for it in body_f["items"]] == [0x123, 0x01234567]

            st_b, body_b = await g.client.get(f"api/runs/{rid}/can/buckets?can_id_prefix=123&bucket_count=10")
            assert st_b == 200
            assert sum(b["count"] for b in body_b["buckets"]) == 2

            st_bad, body_bad = await g.client.get(f"api/runs/{rid}/can/frames?can_id_prefix={'A' * 65}")
            assert st_bad == 400 and body_bad["error"]["code"] == "invalid-field"

            run.emit("result", run=rid, result={"result": "passed", "ok": True, "findings": []})
            await run.finish()

    asyncio.run(scenario())


def test_parse_can_j1939_messages_params_preserves_strict_rest_bounds() -> None:
    from vehicle_sil_gui.can_trace import parse_can_j1939_messages_params

    ok = parse_can_j1939_messages_params({
        "pgn_prefix": " 0xF00 ",
        "transport": ["BAM", "single", "bam"],
        "status": ["Complete", "timed_out"],
        "limit": "2000",
        "scan_limit_chunks": "256",
        "before_seq": "1",
        "after_seq": str((1 << 63) - 1),
        "after_at_ns": str(-(1 << 63)),
        "before_at_ns": str((1 << 63) - 1),
    })
    assert ok["pgn_prefix"] == "0xF00"
    assert ok["transports"] == ["bam", "single"]
    assert ok["statuses"] == ["complete", "timed_out"]
    assert ok["limit"] == 2000
    assert ok["scan_limit_chunks"] == 256
    assert ok["before_seq"] == 1
    assert ok["after_seq"] == (1 << 63) - 1

    for bad_query in (
        {"limit": "2001"},
        {"scan_limit_chunks": "0"},
        {"scan_limit_chunks": "257"},
        {"before_seq": "0"},
        {"after_seq": str(1 << 63)},
        {"before_seq": str(1 << 63)},
        {"after_at_ns": str(-(1 << 63) - 1)},
        {"before_at_ns": str(1 << 63)},
        {"pgn_prefix": "A" * 65},
        {"pgn_prefix": "F0\t04"},
        {"transport": "bogus"},
        {"status": "bogus"},
    ):
        with pytest.raises(ValueError):
            parse_can_j1939_messages_params(bad_query)










def test_can_queries_inline_decode_summary_across_live_replay_inline_and_close_race(tmp_path: Path) -> None:
    import hashlib
    from test_timelines import _write_minimal_canlog
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.timelines import can_log_path_for

    root = tmp_path / "root"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (root / "codecs").mkdir()
    (root / "codecs" / "bus.yaml").write_text(
        "vehicle_sil_codec: 1\n"
        "indicators: j1939\n"
        "messages:\n"
        "  - name: Raw101\n"
        "    can_id: 0x101\n"
        "    length: 2\n"
        "    signals:\n"
        "      - {name: raw_val, start_bit: 0, length: 16, scale: 1.0, unit: cnt, indicators: none}\n"
        "  - name:EEC1\n"
        "    pgn: 0xF004\n"
        "    length: 8\n"
        "    signals:\n"
        "      - {name: rpm, start_bit: 24, length: 16, scale: 0.125, unit: rpm, indicators: none}\n".replace(
            "name:EEC1", "name: EEC1"
        ),
        encoding="utf-8",
    )

    async def scenario() -> None:
        async with in_process_gui(root) as g:
            st_chk, info = await g.client.get("api/can-codecs")
            assert st_chk == 200
            if not info["available"]:
                pytest.skip(f"native codec library unavailable: {info['reason']}")

            for net in ("CAN_A", "CAN_B"):
                st_r, _ = await g.client.post("api/can-codecs/register", {"network": net, "file": "codecs/bus.yaml"})
                assert st_r == 200

            # Start Run 1 (Live CanTraceStore + Live FakeSource for J1939, then finish with .canlog sidecar)
            st1, r1 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st1 == 200
            rid1 = r1["run_id"]
            run1 = g.runtime.runs[-1]
            await run1.started.wait()
            run1.emit("run_start", run=rid1, id=1)
            run1.emit("can_status", run=rid1, state="recording", networks=["CAN_A"])
            run1.emit(
                "can_batch",
                run=rid1,
                networks=["CAN_A"],
                frames=[
                    [5.0, 0, 0x101, 0, 2, "3412"],
                    [10.0, 0, 0x799, 0, 2, "FFFF"],
                ],
                seqs=[1, 2],
            )
            await asyncio.sleep(0.05)

            # Invalid ?decode= values -> 400 invalid-field across frames, latest, j1939/messages
            for bad_ep in (
                f"api/runs/{rid1}/can/frames?decode=full",
                f"api/runs/{rid1}/can/frames?decode=none&decode=summary",
                f"api/runs/{rid1}/can/latest?decode=yes",
                f"api/runs/{rid1}/can/j1939/messages?decode=invalid",
            ):
                st_b, err_b = await g.client.get(bad_ep)
                assert st_b == 400 and err_b["error"]["code"] == "invalid-field", (bad_ep, st_b, err_b)

            # Default / ?decode=none omits codec_revision & decode
            st_none, fr_none = await g.client.get(f"api/runs/{rid1}/can/frames?decode=none")
            assert st_none == 200
            assert "codec_revision" not in fr_none and "decode" not in fr_none["items"][0]

            # 1. Live CanTraceStore ?decode=summary on /can/frames and /can/latest
            st_lf, fr_live = await g.client.get(f"api/runs/{rid1}/can/frames?decode=summary")
            assert st_lf == 200, fr_live
            C.CanFramesQueryResponse.model_validate(fr_live)
            assert fr_live["codec_revision"] == 2
            assert fr_live["items"][0]["decode"]["message_name"] == "Raw101"
            assert fr_live["items"][0]["decode"]["status"] == "decoded"
            assert fr_live["items"][1]["decode"] is None

            st_ll, lat_live = await g.client.get(f"api/runs/{rid1}/can/latest?decode=summary")
            assert st_ll == 200, lat_live
            C.CanLatestResponse.model_validate(lat_live)
            assert lat_live["codec_revision"] == 2
            assert lat_live["entries"][0]["latest"]["decode"]["message_name"] == "Raw101"
            assert lat_live["entries"][1]["latest"]["decode"] is None

            # Live J1939 gRPC source with ?decode=summary
            class _LiveJ1939Source:
                async def query_can_j1939_messages(self, **kwargs) -> dict:
                    return {
                        "retention": fr_live["retention"],
                        "networks": ["CAN_A"],
                        "items": [
                            {
                                "seq": 1, "first_seq": 1, "last_seq": 1,
                                "at_ns": 10_000_000, "at_ms": 10.0,
                                "started_at_ns": 10_000_000, "started_at_ms": 10.0,
                                "ack_at_ns": None, "ack_at_ms": None,
                                "network": "CAN_A", "transport": "single", "status": "complete",
                                "abort_reason": 0, "priority": 3, "pgn": 0xF004, "pgn_hex": "0xF004",
                                "pdu1": False, "sa": 0x00, "sa_hex": "0x00", "da": None, "da_hex": None,
                                "da_kind": "none", "length": 8, "expected_length": 8,
                                "packets_expected": 1, "packets_received": 1, "frame_count": 1,
                                "retransmit_count": 0, "conflicting_packets": 0,
                                "data": "0000004006000000",
                            },
                        ],
                        "has_more": False, "scan_limited": False, "cursor_at_ns": None, "cursor_seq": None,
                        "scanned_chunks": 1, "skipped_chunks": 0, "total_chunks_in_range": 1,
                        "requested_evicted": False, "skipped_non_j1939_frames": 0,
                    }

                async def close(self) -> None:
                    return None

            active = g.server.runs.current
            assert active is not None
            active.variables.source = _LiveJ1939Source()
            try:
                st_lj, j_live = await g.client.get(f"api/runs/{rid1}/can/j1939/messages?decode=summary")
                assert st_lj == 200, j_live
                C.CanJ1939MessagesResponse.model_validate(j_live)
                assert j_live["codec_revision"] == 2
                assert j_live["items"][0]["decode"]["message_name"] == "EEC1"
                assert j_live["items"][0]["decode"]["signals"][0]["name"] == "rpm"
            finally:
                active.variables.source = None

            # 2. Finish Run 1 with .canlog sidecar and verify Replay ?decode=summary across frames, latest, j1939/messages
            tl1 = run1.spec.timeline
            assert tl1 is not None
            c1 = can_log_path_for(tl1)
            _write_minimal_canlog(
                c1,
                [
                    (10_000_000, 0, 0x101, 2, b"\x10\x00"),
                    (20_000_000, 0, 0x0CF00400, (1 << 4) | 8, b"\x00\x00\x00\x40\x06\x00\x00\x00"),
                ],
            )
            c1_raw = c1.read_bytes()
            tl1.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "recorded_to_ms": 50,
                    "can_log": {
                        "format": 1, "max_bytes": 67_108_864,
                        "total_frames": 2, "retained_frames": 2, "dropped_frames": 0, "untimed_dropped": 0,
                        "oldest_seq": 1, "latest_seq": 2, "oldest_ms": 10.0, "latest_ms": 20.0,
                        "bytes": len(c1_raw), "sha256": hashlib.sha256(c1_raw).hexdigest(),
                    },
                }),
                encoding="utf-8",
            )
            run1.emit("can_status", run=rid1, state="ended", networks=["CAN_A"])
            run1.emit("result", run=rid1, result={"result": "passed", "ok": True, "findings": []})
            await run1.finish()
            await asyncio.sleep(0.05)

            # 3. Run 2 with Inline Timeline JSON fallback (no .canlog)
            st2, r2 = await g.client.post("api/run", {"file": "simulation.yaml", "record_can": True})
            assert st2 == 200
            rid2 = r2["run_id"]
            run2 = g.runtime.runs[-1]
            await run2.started.wait()
            assert run2.spec.timeline is not None
            run2.spec.timeline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.1.0",
                    "file": "simulation.yaml",
                    "variant": None, "params": [], "time_step_ms": 5, "scenario": None, "recorded_to_ms": 30,
                    "variables": [], "steps": [], "series": [], "lines": [], "findings": [],
                    "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
                    "can_frames": [
                        {"at_ms": 1.0, "network": "CAN_B", "id": 0x101, "extended": False, "rtr": False, "dlc": 2, "data": "0500"},
                        {"at_ms": 2.0, "network": "CAN_B", "id": 0x202, "extended": False, "rtr": False, "dlc": 1, "data": "FF"},
                    ],
                }),
                encoding="utf-8",
            )
            run2.emit("run_start", run=rid2, id=2)
            run2.emit("result", run=rid2, result={"result": "passed", "ok": True, "findings": []})
            await run2.finish()
            await asyncio.sleep(0.05)

            # Replay .canlog ?decode=summary
            st_rf, fr_rep = await g.client.get(f"api/runs/{rid1}/can/frames?decode=summary")
            assert st_rf == 200, fr_rep
            C.CanFramesQueryResponse.model_validate(fr_rep)
            assert fr_rep["items"][0]["decode"]["message_name"] == "Raw101"

            st_rl, lat_rep = await g.client.get(f"api/runs/{rid1}/can/latest?decode=summary")
            assert st_rl == 200, lat_rep
            C.CanLatestResponse.model_validate(lat_rep)
            assert lat_rep["entries"][0]["latest"]["decode"]["message_name"] == "Raw101"

            st_rj, j_rep = await g.client.get(f"api/runs/{rid1}/can/j1939/messages?decode=summary")
            assert st_rj == 200, j_rep
            C.CanJ1939MessagesResponse.model_validate(j_rep)
            assert j_rep["items"][0]["decode"]["message_name"] == "EEC1"

            # Inline Timeline ?decode=summary
            st_if, fr_inl = await g.client.get(f"api/runs/{rid2}/can/frames?decode=summary")
            assert st_if == 200, fr_inl
            C.CanFramesQueryResponse.model_validate(fr_inl)
            assert fr_inl["items"][0]["decode"]["message_name"] == "Raw101"
            assert fr_inl["items"][1]["decode"] is None

            st_il, lat_inl = await g.client.get(f"api/runs/{rid2}/can/latest?decode=summary")
            assert st_il == 200, lat_inl
            C.CanLatestResponse.model_validate(lat_inl)
            assert lat_inl["entries"][0]["latest"]["decode"]["message_name"] == "Raw101"
            assert lat_inl["entries"][1]["latest"]["decode"] is None

            # 4. Non-fatal close() / CanCodecError guard: queries still succeed with decode=None!
            g.server.can_codecs.close()
            st_closed, fr_closed = await g.client.get(f"api/runs/{rid2}/can/frames?decode=summary")
            assert st_closed == 200, fr_closed
            C.CanFramesQueryResponse.model_validate(fr_closed)
            assert [it["decode"] for it in fr_closed["items"]] == [None, None]

    asyncio.run(scenario())


def test_parse_can_query_params_sint64_time_bounds() -> None:
    from vehicle_sil_gui.can_trace import parse_can_query_params

    ok = parse_can_query_params({"from_ns": str(-(1 << 63)), "to_ns": str((1 << 63) - 1)})
    assert ok["from_ns"] == -(1 << 63)
    assert ok["to_ns"] == (1 << 63) - 1

    for bad in (
        {"from_ns": str(-(1 << 63) - 1)},
        {"to_ns": str(1 << 63)},
    ):
        with pytest.raises(ValueError):
            parse_can_query_params(bad)


def test_can_trace_store_drop_spans_isolation_close_merge_and_boundary() -> None:
    from vehicle_sil_gui.can_trace import MAX_DROP_SPANS, DropSpan

    # 1. Mid-run drops isolate unaffected networks and subsequent post-recovery windows
    store = CanTraceStore(record_can=True, supported=True)
    store.on_status("recording", ["CAN_A", "CAN_B"])
    store.add_batch(["CAN_A", "CAN_B"], [
        [10.0, 0, 0x100, 0, 1, "01"],
        [10.0, 1, 0x200, 0, 1, "02"],
    ], seqs=[1, 2])
    # Drop occurs on CAN_A while untimed drops are ignored by timed DropSpan windows
    store.add_dropped({"CAN_A": 3}, {}, {"CAN_B": 4})
    # Open DropSpan on CAN_A is still open before any subsequent timed CAN_A frame
    assert store.query(networks=["CAN_A"], from_ns=20_000_000, to_ns=30_000_000)["requested_evicted"] is True
    assert store.query(networks=["CAN_B"], from_ns=20_000_000, to_ns=30_000_000)["requested_evicted"] is False

    # Untimed frame on CAN_A must NOT close the open timed DropSpan
    store.add_batch(["CAN_A"], [[None, 0, 0x101, 0, 1, "AA"]], seqs=[6])
    assert store.query(networks=["CAN_A"], from_ns=25_000_000, to_ns=30_000_000)["requested_evicted"] is True

    # Timed frame on CAN_A at 20 ms closes CAN_A's DropSpan at [10 ms, 20 ms]
    store.add_batch(["CAN_A"], [[20.0, 0, 0x102, 0, 1, "BB"]], seqs=[7])
    assert store.query(networks=["CAN_A"], from_ns=15_000_000, to_ns=25_000_000)["requested_evicted"] is True
    assert store.query(networks=["CAN_A"], from_ns=20_000_000, to_ns=25_000_000)["requested_evicted"] is True
    assert store.query(networks=["CAN_A"], from_ns=21_000_000, to_ns=30_000_000)["requested_evicted"] is False
    assert store.query(networks=["CAN_B"], from_ns=15_000_000, to_ns=25_000_000)["requested_evicted"] is False

    # Unexplained seq gap inserts closed wildcard DropSpan(last_at_ns_any=20ms, at_ns=30ms, network=None)
    store.add_batch(["CAN_B"], [[30.0, 0, 0x201, 0, 1, "CC"]], seqs=[10])
    assert store.query(networks=["CAN_B"], from_ns=25_000_000, to_ns=29_000_000)["requested_evicted"] is True
    assert store.query(networks=["CAN_A"], from_ns=25_000_000, to_ns=29_000_000)["requested_evicted"] is True
    assert store.query(networks=["CAN_A"], from_ns=31_000_000, to_ns=40_000_000)["requested_evicted"] is False

    # 2. close_open_spans() prevents silent buses from poisoning later windows; on_status("ended") closes too
    silent = CanTraceStore(record_can=True, supported=True)
    silent.on_status("recording", ["CAN_SILENT", "CAN_ACTIVE"])
    silent.add_batch(["CAN_SILENT"], [[5.0, 0, 0x100, 0, 1, "01"]], seqs=[1])
    silent.add_dropped({}, {"CAN_SILENT": 2}, {})
    assert silent.query(networks=["CAN_SILENT"], from_ns=50_000_000, to_ns=60_000_000)["requested_evicted"] is True
    silent.close_open_spans(20_000_000)
    assert silent.query(networks=["CAN_SILENT"], from_ns=10_000_000, to_ns=20_000_000)["requested_evicted"] is True
    assert silent.query(networks=["CAN_SILENT"], from_ns=21_000_000, to_ns=60_000_000)["requested_evicted"] is False

    # Re-opening and closing via on_status("ended") clamps upper_ns to max(lower_ns, last_at_ns_any)
    silent.add_batch(["CAN_ACTIVE"], [[40.0, 0, 0x200, 0, 1, "02"]], seqs=[4])
    silent.add_dropped({"CAN_SILENT": 1}, {}, {})
    assert silent.query(networks=["CAN_SILENT"], from_ns=45_000_000, to_ns=60_000_000)["requested_evicted"] is True
    silent.on_status("ended", ["CAN_SILENT", "CAN_ACTIVE"])
    assert silent.query(networks=["CAN_SILENT"], from_ns=35_000_000, to_ns=40_000_000)["requested_evicted"] is True
    assert silent.query(networks=["CAN_SILENT"], from_ns=41_000_000, to_ns=60_000_000)["requested_evicted"] is False

    # 3. Same-timestamp head-eviction boundary (from_ns <= oldest_at_ns) and open lower bound (from_ns=None, to_ns=...)
    head = CanTraceStore(
        limits=CanLimits(max_frames=2, max_frames_per_network=2),
        record_can=True,
        supported=True,
    )
    head.on_status("recording", ["CAN_A"])
    head.add_batch(["CAN_A"], [
        [10.0, 0, 0x100, 0, 1, "01"],
        [10.0, 0, 0x101, 0, 1, "02"],
        [20.0, 0, 0x102, 0, 1, "03"],
    ], seqs=[1, 2, 3])
    assert head.oldest_seq == 2
    # Exact boundary from_ns == oldest_at_ns (10 ms) catches same-timestamp seq=1 eviction
    assert head.query(from_ns=10_000_000, to_ns=20_000_000)["requested_evicted"] is True
    # Open lower bound with explicit to_ns catches head eviction
    assert head.query(to_ns=20_000_000)["requested_evicted"] is True
    # Strictly after oldest_at_ns and after DropSpan(0, 10ms) stays False
    assert head.query(from_ns=11_000_000, to_ns=20_000_000)["requested_evicted"] is False

    # 4. Bounded deque merge at MAX_DROP_SPANS (1024): merges oldest 2 spans on overflow
    bounded = CanTraceStore(record_can=True, supported=True)
    bounded.on_status("recording", ["CAN_A", "CAN_B"])
    bounded._append_drop_span(DropSpan(lower_ns=10, upper_ns=20, network="CAN_A"))
    bounded._append_drop_span(DropSpan(lower_ns=5, upper_ns=None, network="CAN_B"))
    for i in range(MAX_DROP_SPANS - 2):
        bounded._append_drop_span(DropSpan(lower_ns=100 + i * 2, upper_ns=101 + i * 2, network="CAN_A"))
    assert len(bounded._drop_spans) == MAX_DROP_SPANS
    # Adding one more merges the oldest two ([10, 20, CAN_A] and [5, None, CAN_B]) -> [5, None, None]
    bounded._append_drop_span(DropSpan(lower_ns=999_999, upper_ns=1_000_000, network="CAN_A"))
    assert len(bounded._drop_spans) == MAX_DROP_SPANS
    assert bounded._drop_spans[0] == DropSpan(lower_ns=5, upper_ns=None, network=None)

    # Same-network closed merge preserves network and takes max(upper_ns)
    same_net = CanTraceStore(record_can=True, supported=True)
    same_net._append_drop_span(DropSpan(lower_ns=20, upper_ns=30, network="CAN_A"))
    same_net._append_drop_span(DropSpan(lower_ns=10, upper_ns=50, network="CAN_A"))
    for i in range(MAX_DROP_SPANS - 1):
        same_net._append_drop_span(DropSpan(lower_ns=100 + i * 2, upper_ns=101 + i * 2, network="CAN_A"))
    assert len(same_net._drop_spans) == MAX_DROP_SPANS
    assert same_net._drop_spans[0] == DropSpan(lower_ns=10, upper_ns=50, network="CAN_A")


def test_run_manager_closes_open_drop_spans_on_pause_time_and_end(tmp_path: Path) -> None:
    from conftest import CONFIGS, REPLAY
    from vehicle_sil_gui.config_service import ConfigService
    from vehicle_sil_gui.hub import Hub
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.run_manager import RunManager
    from vehicle_sil_gui.session import Session

    launcher = Launcher(REPLAY)
    configs = ConfigService(CONFIGS, launcher)
    rm = RunManager(instance="inst-1", launcher=launcher, configs=configs)
    rm.bind_hub(Hub(lambda: "{}"), lambda: None, lambda: None)

    session = Session(
        "inst-1-1",
        "simple.yaml",
        [],
        None,
        False,
        intent={"record_can": True},
        can_live_supported=True,
    )
    seq = 0

    def relay(ev: dict) -> None:
        nonlocal seq
        seq += 1
        payload = {"seq": seq, **ev}
        rm.relay_event(session, payload, 128)
        assert session.problems == [], f"unexpected problem for {ev!r}: {session.problems}"

    relay({"event": "can_status", "state": "recording", "networks": ["CAN_SILENT", "CAN_ACTIVE"]})
    relay({"event": "can_batch", "networks": ["CAN_SILENT"], "frames": [[5.0, 0, 0x100, 0, 1, "01"]], "seqs": [1]})
    relay({"event": "can_dropped", "count": 1, "queue": {}, "stream": {"CAN_SILENT": 1}, "untimed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=30_000_000, to_ns=40_000_000)["requested_evicted"] is True

    # Running state (paused=False) must NOT close open drop spans.
    relay({"event": "state", "paused": False, "paused_at_ms": None, "paused_at_ns": None, "holding": False, "rev": 1, "allowed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=30_000_000, to_ns=40_000_000)["requested_evicted"] is True

    # Paused state with paused_at_ns closes open spans at paused_at_ns (preferred over paused_at_ms * 1e6).
    relay({"event": "state", "paused": True, "paused_at_ms": 20, "paused_at_ns": 20_500_000, "holding": False, "rev": 2, "allowed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=20_200_000, to_ns=20_500_000)["requested_evicted"] is True
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=20_600_000, to_ns=40_000_000)["requested_evicted"] is False

    # Legacy launcher state(paused=True) without paused_at_ns falls back to paused_at_ms * 1_000_000.
    relay({"event": "can_batch", "networks": ["CAN_SILENT"], "frames": [[25.0, 0, 0x101, 0, 1, "02"]], "seqs": [3]})
    relay({"event": "can_dropped", "count": 1, "queue": {"CAN_SILENT": 1}, "stream": {}, "untimed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=35_000_000, to_ns=40_000_000)["requested_evicted"] is True
    relay({"event": "state", "paused": True, "paused_at_ms": 30, "holding": False, "rev": 3, "allowed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=28_000_000, to_ns=30_000_000)["requested_evicted"] is True
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=31_000_000, to_ns=40_000_000)["requested_evicted"] is False

    # Drained time(sim_ms=T) closes open spans at T * 1_000_000.
    relay({"event": "can_batch", "networks": ["CAN_SILENT"], "frames": [[35.0, 0, 0x102, 0, 1, "03"]], "seqs": [5]})
    relay({"event": "can_dropped", "count": 1, "queue": {"CAN_SILENT": 1}, "stream": {}, "untimed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=50_000_000, to_ns=60_000_000)["requested_evicted"] is True
    relay({"event": "time", "sim_ms": 45})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=40_000_000, to_ns=45_000_000)["requested_evicted"] is True
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=46_000_000, to_ns=60_000_000)["requested_evicted"] is False

    # Ended run closes any remaining open drop spans via session.ended() / can_trace.end().
    relay({"event": "can_batch", "networks": ["CAN_ACTIVE"], "frames": [[55.0, 0, 0x200, 0, 1, "04"]], "seqs": [7]})
    relay({"event": "can_dropped", "count": 1, "queue": {}, "stream": {"CAN_SILENT": 1}, "untimed": {}})
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=60_000_000, to_ns=70_000_000)["requested_evicted"] is True
    session.ended()
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=50_000_000, to_ns=55_000_000)["requested_evicted"] is True
    assert session.can_trace.query(networks=["CAN_SILENT"], from_ns=56_000_000, to_ns=70_000_000)["requested_evicted"] is False
