"""Unit and in-process WebSocket tests for bounded live CAN trace ingestion and opt-in streaming."""

from __future__ import annotations

import asyncio
import json

import pytest

from conftest import is_ended, is_synced
from fake_runtime import DEFAULT_FEATURES, in_process_gui
from vehicle_sil_gui.can_trace import CAN_LIMITS, CAN_LIVE_FEATURE, CanLimits, CanTraceStore, check_can_watch
from vehicle_sil_gui.session import Session
from vehicle_sil_gui.variables_state import Rejected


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
    assert check_can_watch({"type": "watch_can"}, CAN_LIMITS) == (0, 0.1)
    assert check_can_watch({"type": "watch_can", "after_seq": 42, "period_ms": 250}, CAN_LIMITS) == (42, 0.25)
    assert check_can_watch({"type": "watch_can", "after_seq": 0, "period_ms": 1}, CAN_LIMITS) == (0, 0.05)
    assert check_can_watch({"type": "watch_can", "after_seq": 0, "period_ms": 99_999}, CAN_LIMITS) == (0, 5.0)

    for bad in (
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

            # Client asks for after_seq=0 -> falls behind oldest_seq=71 -> reports exact client_dropped=70
            await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            got = await sock.until(lambda m: m["type"] == "can_frames")
            first = got[-1]
            assert first["client_dropped"] == 70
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
