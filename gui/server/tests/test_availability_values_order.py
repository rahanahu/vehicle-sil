"""Causal ordering tests ensuring `availability` / `variables` precede `values` on the WebSocket wire."""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import pytest

from vehicle_sil_gui.hub import RESYNC, Client, Outgoing
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
from vehicle_sil_gui.variables import TOLD_TOGETHER_S, Variables, Watch
from vehicle_sil_gui.ws_gateway import WsGateway

MS = 1_000_000


def _variable(name: str, role: str = "input", availability: str | None = None) -> dict:
    return {
        "name": name,
        "type": "integer",
        "role": role,
        "unit": "",
        "min": None,
        "max": None,
        "step": None,
        "description": "",
        "enum": [],
        "availability": availability,
    }


ENGINE_VARS = [
    _variable("ecu.connected"),
    _variable("io.lamp", availability="unknown"),
    _variable("io.fog", availability="unknown"),
    _variable("rpm", "output"),
]


class _DummyRuns:
    def __init__(self, run: SimpleNamespace | None = None) -> None:
        self.current = run
        self.session = run.session if run is not None else None
        self.closing = False
        self.instance = "inst-1"
        self.stream_seq = 0
        self.runtime = SimpleNamespace(status=lambda: {})
        self.timelines = SimpleNamespace(summaries=lambda: [])

    def next_stream_seq(self) -> int:
        self.stream_seq += 1
        return self.stream_seq

    def session_summary(self, s):
        if s is None:
            return None
        return {"id": s.id, "state": s.state}

    def allowed(self, _s):
        return {}


class _StubSource:
    def __init__(self) -> None:
        self.sink = None
        self.time = TimeInfo(10 * MS, True, True, False, time_epoch=1)
        self.samples: dict[str, ListSample | None] = {}
        self.consistent = True
        self.settled: bool | None = True

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        del timeout_s, settle
        return SnapshotInfo(
            self.time,
            {p: self.samples.get(p) for p in peers},
            self.consistent,
            settled=self.settled,
        )

    async def read_operation(self, seq: int, timeout_s: float):
        return None

    async def wait_queued(self, seq: int, timeout_s: float):
        return None

    async def write(self, writes, at_ns, late, timeout_s: float, *, targets=None):
        return 1

    async def close(self) -> None:
        return None


def _make_harness(*, run_id: str = "run-1", ending: bool = False):
    """Creates a wired Variables + WsGateway + Hub harness where Variable emissions broadcast via Hub."""
    src = _StubSource()
    ws_holder: list[WsGateway] = []
    emitted: list[dict] = []

    def _emit(msgs: list[dict]) -> None:
        emitted.extend(msgs)
        if ws_holder:
            ws_holder[0].hub.broadcast(msgs)

    v = Variables(
        run_id,
        _emit,
        ending=lambda: ending,
        on_before_end=lambda var: ws_holder[0].flush_watches(var) if ws_holder else None,
        on_wake=lambda: ws_holder[0].wake_watches() if ws_holder else None,
    )
    v.connect(src)
    v.on_peers([PeerInfo("Engine", "a", True, ENGINE_VARS, connection_id=1)], [])
    v.on_time(src.time)
    v.on_synced()

    session = SimpleNamespace(
        id=run_id,
        state="running",
        replay=lambda _start: (None, []),
        can_trace=None,
        last_seq=0,
    )
    run = SimpleNamespace(session=session, variables=v)
    runs = _DummyRuns(run)
    ws = WsGateway(runs, auth=False)  # type: ignore[arg-type]
    ws_holder.append(ws)
    return ws, v, src, runs, emitted


async def _connect_client(
    ws: WsGateway,
    *,
    send_gate: asyncio.Event | None = None,
    on_send: list[asyncio.Event] | None = None,
) -> tuple[Client, list[dict], asyncio.Event, asyncio.Task]:
    sent: list[dict] = []
    updated = asyncio.Event()

    async def _send(text: str) -> None:
        if send_gate is not None:
            await send_gate.wait()
        sent.append(json.loads(text))
        updated.set()
        if on_send is not None:
            for ev in on_send:
                ev.set()

    client = ws.hub.client(_send)
    task = asyncio.create_task(ws.hub.serve(client, None, None))
    await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "synced" for m in msgs))
    return client, sent, updated, task


async def _wait_until(
    sent: list[dict],
    updated: asyncio.Event,
    predicate,
    *,
    timeout: float = 2.0,
) -> None:
    async with asyncio.timeout(timeout):
        while not predicate(sent):
            updated.clear()
            if predicate(sent):
                return
            await updated.wait()


def _attach_watch(ws: WsGateway, client: Client, *, watch_id: int = 1, period_s: float = 0.02) -> Watch:
    watch = Watch(watch_id, None, period_s, time.monotonic(), lambda w: ws._values_text(w, client))
    ws._watching[watch] = client
    return watch


async def _close_tasks(*tasks: asyncio.Task) -> None:
    for task in tasks:
        if not task.done():
            task.cancel()
    for task in tasks:
        with pytest.raises(asyncio.CancelledError):
            await task


def test_active_to_inactive_flushes_availability_before_values_on_tick() -> None:
    """Inside the 50 ms debounce window, active -> inactive availability must reach the wire before values."""
    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness()
        client, sent, updated, serve_task = await _connect_client(ws)
        ticker: asyncio.Task | None = None
        try:
            # Establish active availability and an initial values frame.
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v._tell_availability()
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            watch = _attach_watch(ws, client, period_s=0.02)
            ticker = asyncio.create_task(ws._tick())

            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 10
                    for m in msgs
                ),
            )
            cursor = len(sent)

            # Transition active -> inactive and immediately advance sample inside the 50 ms debounce window.
            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            assert v._availability_timer is not None
            src.time = TimeInfo(20 * MS, False, True, False, time_epoch=1)
            src.consistent = False
            src.samples["Engine"] = ListSample("a", 20 * MS, 2, [1, 1, 99, 1200], origin=1)
            v.on_time(src.time)
            watch.due = time.monotonic()
            ws._tick_now.set()

            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 99
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            avail_idx = next(
                (
                    i for i, m in enumerate(tail)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx = next(
                i for i, m in enumerate(tail)
                if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 99
            )
            assert avail_idx is not None, f"availability missing before values: {tail}"
            assert avail_idx < values_idx, f"values overtook availability: {tail}"
            # Protocol v7 values frame shape must remain unchanged.
            assert set(tail[values_idx].keys()) == {
                "type", "watch_id", "run_id", "sim_ms", "sim_ns", "time_epoch", "paused", "peers",
            }
            assert v._availability_timer is None
        finally:
            if ticker is not None:
                await _close_tasks(ticker)
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_active_to_inactive_flushes_before_already_queued_deferred_watch() -> None:
    """Even when a deferred watch is already in client.items, rendering it must send availability first."""
    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness()
        send_gate = asyncio.Event()
        send_gate.set()
        client, sent, updated, serve_task = await _connect_client(ws, send_gate=send_gate)
        try:
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v._tell_availability()
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            watch = _attach_watch(ws, client, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)

            # Block the writer on an unrelated message while the deferred watch is already queued behind it.
            cursor = len(sent)
            send_gate.clear()
            ws.hub.broadcast([{"type": "event", "run_id": "run-1", "event": {"event": "phase", "phase": "running"}}])
            client.put_deferred(watch)
            assert watch in client.deferred and watch in client.items
            # Yield so Hub.serve pops the phase event and blocks in client.send().
            await asyncio.sleep(0)
            await asyncio.sleep(0)

            # Now availability transitions active -> inactive while `watch` is ALREADY sitting in client.items.
            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            assert v._availability_timer is not None
            src.samples["Engine"] = ListSample("a", 20 * MS, 2, [1, 1, 77, 1500], origin=1)
            await v.refresh({"Engine"}, force=True)

            # Unblock the writer: Hub.serve pops the already-queued watch without _tick() running.
            send_gate.set()
            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 77
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            avail_idx = next(
                (
                    i for i, m in enumerate(tail)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx = next(
                i for i, m in enumerate(tail)
                if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 77
            )
            assert avail_idx is not None, f"availability missing before values: {tail}"
            assert avail_idx < values_idx, f"already-queued watch overtook availability: {tail}"
        finally:
            send_gate.set()
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_multi_client_both_receive_availability_before_already_queued_watch() -> None:
    """When client 1 flushes pending availability, client 2's already-queued watch still sends after availability."""
    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness()
        gate1 = asyncio.Event()
        gate2 = asyncio.Event()
        gate1.set()
        gate2.set()
        client1, sent1, updated1, task1 = await _connect_client(ws, send_gate=gate1)
        client2, sent2, updated2, task2 = await _connect_client(ws, send_gate=gate2)
        try:
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v._tell_availability()
            await _wait_until(sent1, updated1, lambda msgs: any(m.get("type") == "availability" for m in msgs))
            await _wait_until(sent2, updated2, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            watch1 = _attach_watch(ws, client1, watch_id=1, period_s=5.0)
            watch2 = _attach_watch(ws, client2, watch_id=2, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 11, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)

            cursor1, cursor2 = len(sent1), len(sent2)
            gate1.clear()
            gate2.clear()
            ws.hub.broadcast([{"type": "event", "run_id": "run-1", "event": {"event": "phase", "phase": "running"}}])
            client1.put_deferred(watch1)
            client2.put_deferred(watch2)
            await asyncio.sleep(0)
            await asyncio.sleep(0)

            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            src.samples["Engine"] = ListSample("a", 20 * MS, 2, [1, 1, 88, 1400], origin=1)
            await v.refresh({"Engine"}, force=True)

            # Release client 1 first so it flushes Variables and broadcasts availability behind watch2 in client2.items.
            gate1.set()
            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 88
                    for m in msgs[cursor1:]
                ),
            )
            # Now release client 2.
            gate2.set()
            await _wait_until(
                sent2,
                updated2,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 88
                    for m in msgs[cursor2:]
                ),
            )

            for label, tail in (("client1", sent1[cursor1:]), ("client2", sent2[cursor2:])):
                avail_idx = next(
                    (
                        i for i, m in enumerate(tail)
                        if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                    ),
                    None,
                )
                values_idx = next(
                    i for i, m in enumerate(tail)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 88
                )
                assert avail_idx is not None, f"{label}: availability missing before values: {tail}"
                assert avail_idx < values_idx, f"{label}: values overtook availability: {tail}"
        finally:
            gate1.set()
            gate2.set()
            ws.hub.close_all()
            await asyncio.gather(task1, task2)

    asyncio.run(main())


def test_inactive_to_active_flushes_availability_before_values() -> None:
    """Inside the 50 ms debounce window, inactive -> active availability must precede the first active sample."""
    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness()
        client, sent, updated, serve_task = await _connect_client(ws)
        ticker: asyncio.Task | None = None
        try:
            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            v._tell_availability()
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 0, 500], origin=1)
            watch = _attach_watch(ws, client, period_s=0.02)
            ticker = asyncio.create_task(ws._tick())

            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 0
                    for m in msgs
                ),
            )
            cursor = len(sent)

            # Transition inactive -> active and deliver the first paused step sample within the debounce window.
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            assert v._availability_timer is not None
            src.time = TimeInfo(20 * MS, True, True, False, time_epoch=2)
            src.consistent = True
            src.settled = True
            src.samples["Engine"] = ListSample("a", 20 * MS, 2, [1, 1, 42, 900], origin=1)
            v.on_time(src.time)

            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values"
                    and m.get("paused") is True
                    and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 42
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            avail_idx = next(
                (
                    i for i, m in enumerate(tail)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "active"
                ),
                None,
            )
            values_idx = next(
                i for i, m in enumerate(tail)
                if m.get("type") == "values"
                and m.get("paused") is True
                and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 42
            )
            assert avail_idx is not None, f"availability missing before values: {tail}"
            assert avail_idx < values_idx, f"values overtook availability: {tail}"
        finally:
            if ticker is not None:
                await _close_tasks(ticker)
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_pending_schema_timer_flushes_variables_before_values() -> None:
    """When _schema_timer is pending, sending values must flush the `variables` summary strictly beforehand."""
    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness()
        client, sent, updated, serve_task = await _connect_client(ws)
        try:
            watch = _attach_watch(ws, client, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 5, 800], origin=1)
            await v.refresh({"Engine"}, force=True)
            client.put_deferred(watch)
            await _wait_until(
                sent,
                updated,
                lambda msgs: any(m.get("type") == "values" for m in msgs),
            )
            cursor = len(sent)

            # New incarnation updates schema (arming _schema_timer) and reports availability within the same window.
            v.on_peers([PeerInfo("Engine", "b", True, ENGINE_VARS, connection_id=2)], [])
            v.on_availability("Engine", "b", ["active", "inactive", "inactive", "active"])
            assert v._schema_timer is not None
            src.samples["Engine"] = ListSample("b", 20 * MS, 1, [1, 0, 123, 950], origin=2)
            await v.refresh({"Engine"}, force=True)

            client.put_deferred(watch)
            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 123
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            vars_idx = next(
                (i for i, m in enumerate(tail) if m.get("type") == "variables"),
                None,
            )
            values_idx = next(
                i for i, m in enumerate(tail)
                if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 123
            )
            assert vars_idx is not None, f"variables summary missing before values: {tail}"
            assert vars_idx < values_idx, f"values overtook pending variables summary: {tail}"
            engine_vars = {
                var["name"]: var["availability"]
                for peer in tail[vars_idx]["variables"]["peers"]
                if peer["name"] == "Engine"
                for var in peer["variables"]
            }
            assert engine_vars["io.fog"] == "inactive"
            assert v._schema_timer is None
            assert v._availability_timer is None
        finally:
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_flush_watches_flushes_pending_availability_before_final_values_and_ended() -> None:
    """flush_watches() emits pending availability before final values, both directly and on run close."""
    async def main() -> None:
        # 1. Direct flush_watches() while READY with pending availability.
        ws1, v1, src1, _runs1, _emitted1 = _make_harness(run_id="run-direct")
        client1, sent1, updated1, task1 = await _connect_client(ws1)
        try:
            v1.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v1._tell_availability()
            await _wait_until(sent1, updated1, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            watch1 = _attach_watch(ws1, client1, period_s=5.0)
            cursor1 = len(sent1)
            v1.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            assert v1._availability_timer is not None
            src1.samples["Engine"] = ListSample("a", 30 * MS, 1, [1, 1, 55, 1100], origin=1)
            await v1.refresh({"Engine"}, force=True)

            ws1.flush_watches(v1)
            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 55
                    for m in msgs[cursor1:]
                ),
            )
            tail1 = sent1[cursor1:]
            avail_idx1 = next(
                (
                    i for i, m in enumerate(tail1)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx1 = next(
                i for i, m in enumerate(tail1)
                if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 55
            )
            assert avail_idx1 is not None and avail_idx1 < values_idx1, tail1
        finally:
            ws1.hub.close_all()
            await task1

        # 2. close() with want_final_read=False and pending availability + unsent values:
        # wire order must be availability -> final values -> variables(state="ended").
        ws2, v2, src2, _runs2, _emitted2 = _make_harness(run_id="run-close", ending=False)
        client2, sent2, updated2, task2 = await _connect_client(ws2)
        try:
            v2.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v2._tell_availability()
            await _wait_until(sent2, updated2, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            _attach_watch(ws2, client2, period_s=5.0)
            cursor2 = len(sent2)
            v2.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            src2.samples["Engine"] = ListSample("a", 40 * MS, 1, [1, 1, 66, 1200], origin=1)
            await v2.refresh({"Engine"}, force=True)

            await v2.close()
            await _wait_until(
                sent2,
                updated2,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor2:]
                ),
            )
            tail2 = sent2[cursor2:]
            avail_idx2 = next(
                (
                    i for i, m in enumerate(tail2)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx2 = next(
                (
                    i for i, m in enumerate(tail2)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 66
                ),
                None,
            )
            ended_idx2 = next(
                i for i, m in enumerate(tail2)
                if m.get("type") == "variables" and m["variables"]["state"] == "ended"
            )
            assert avail_idx2 is not None and values_idx2 is not None, tail2
            assert avail_idx2 < values_idx2 < ended_idx2, tail2
        finally:
            ws2.hub.close_all()
            await task2

        # 3. on_lost(ending=True) batch path with pending availability + unsent values:
        # wire order must be availability -> final values -> variables(state="ended").
        ws3, v3, src3, _runs3, _emitted3 = _make_harness(run_id="run-lost", ending=True)
        client3, sent3, updated3, task3 = await _connect_client(ws3)
        try:
            v3.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v3._tell_availability()
            await _wait_until(sent3, updated3, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            _attach_watch(ws3, client3, period_s=5.0)
            cursor3 = len(sent3)
            v3.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            src3.samples["Engine"] = ListSample("a", 50 * MS, 1, [1, 1, 77, 1300], origin=1)
            await v3.refresh({"Engine"}, force=True)

            v3.on_lost("eof", False)
            await _wait_until(
                sent3,
                updated3,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor3:]
                ),
            )
            tail3 = sent3[cursor3:]
            avail_idx3 = next(
                (
                    i for i, m in enumerate(tail3)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx3 = next(
                (
                    i for i, m in enumerate(tail3)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 77
                ),
                None,
            )
            ended_idx3 = next(
                i for i, m in enumerate(tail3)
                if m.get("type") == "variables" and m["variables"]["state"] == "ended"
            )
            assert avail_idx3 is not None and values_idx3 is not None, tail3
            assert avail_idx3 < values_idx3 < ended_idx3, tail3
        finally:
            ws3.hub.close_all()
            await task3

    asyncio.run(main())


def test_idle_debounce_coalescing_preserved_when_no_values_sent() -> None:
    """When watches have no new values to send, availability updates stay coalesced for TOLD_TOGETHER_S."""
    class _Clock(asyncio.SelectorEventLoop):
        now = 0.0

        def time(self) -> float:
            return self.now

    async def tick_clock(loop: _Clock, seconds: float) -> None:
        loop.now += seconds
        for _ in range(5):
            await asyncio.sleep(0)

    async def main(loop: _Clock) -> None:
        ws, v, src, _runs, emitted = _make_harness(run_id="run-debounce")
        client, sent, _updated, serve_task = await _connect_client(ws)
        try:
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)
            watch = _attach_watch(ws, client, period_s=0.02)
            # Deliver initial values so watch.sent == v.stamp(watch).
            client.put_deferred(watch)
            await tick_clock(loop, 0.0)
            assert any(m.get("type") == "values" for m in sent)
            assert v.stamp(watch) == watch.sent

            before_avail = len([m for m in emitted if m.get("type") == "availability"])
            # Burst availability changes within TOLD_TOGETHER_S with no value changes.
            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            await tick_clock(loop, TOLD_TOGETHER_S / 4)
            v.on_availability("Engine", "a", ["active", "inactive", "inactive", "active"])
            await tick_clock(loop, TOLD_TOGETHER_S / 4)
            v.on_availability("Engine", "a", ["active", "inactive", "active", "active"])

            # Still inside the 50 ms window: nothing flushed early, even if flush_watches runs with unchanged stamp.
            ws.flush_watches(v)
            assert len([m for m in emitted if m.get("type") == "availability"]) == before_avail

            # Once TOLD_TOGETHER_S elapses, exactly one coalesced availability update is emitted.
            await tick_clock(loop, TOLD_TOGETHER_S)
            avail_msgs = [m for m in emitted if m.get("type") == "availability"]
            assert len(avail_msgs) == before_avail + 1
            assert avail_msgs[-1]["peers"]["Engine"] == {"io.lamp": "inactive", "io.fog": "active"}
        finally:
            ws.hub.close_all()
            await serve_task

    loop = _Clock()
    try:
        loop.run_until_complete(main(loop))
    finally:
        loop.close()


def test_values_text_edge_cases_mismatched_run_empty_diff_and_resync() -> None:
    """Covers mismatched client.variables_of, empty availability diff, and RESYNC during flush."""
    async def main() -> None:
        ws, v, src, _runs, emitted = _make_harness(run_id="run-edge")
        client, sent, updated, serve_task = await _connect_client(ws)
        try:
            watch = _attach_watch(ws, client, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 12, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)

            # 1. Client belongs to another run: _values_text must not flush pending availability.
            client.variables_of = "other-run"
            v.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            before = len(emitted)
            assert ws._values_text(watch, client) is None
            assert len(emitted) == before
            assert v._availability_timer is not None
            client.variables_of = "run-edge"

            # 2. Empty availability diff (changed peer no longer exists): flush emits nothing, values still render.
            v._tell_availability()
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "availability" for m in msgs))
            v._availability_changed.add("GonePeer")
            before_empty = len(emitted)
            rendered = ws._values_text(watch, client)
            assert rendered is not None
            assert json.loads(rendered)["type"] == "values"
            assert len(emitted) == before_empty

            # 3. Queue overflowing into RESYNC during availability flush suppresses stale values frame.
            client.limit = 1
            client.items.append(Outgoing({"type": "event", "run_id": "run-edge", "event": {"event": "phase", "phase": "running"}}))
            client.items.append(Outgoing({"type": "event", "run_id": "run-edge", "event": {"event": "phase", "phase": "running"}}))
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            assert ws._values_text(watch, client) is None
            assert client.items and client.items[0] is RESYNC
        finally:
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def _peer_availability(msg: dict, peer_name: str = "Engine") -> dict[str, str]:
    return {
        var["name"]: var["availability"]
        for peer in msg["variables"]["peers"]
        if peer["name"] == peer_name
        for var in peer["variables"]
    }


def test_pending_schema_timer_on_lost_ending_flushes_variables_before_final_values() -> None:
    """New incarnation with changed declared availability (no on_availability) + on_lost(ending=True)
    must emit variables(state='ready') -> final values -> variables(state='ended')."""
    declared_inactive_vars = [
        _variable("ecu.connected"),
        _variable("io.lamp", availability="active"),
        _variable("io.fog", availability="inactive"),
        _variable("rpm", "output"),
    ]

    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness(run_id="run-schema-lost", ending=True)
        client, sent, updated, serve_task = await _connect_client(ws)
        try:
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v._tell_availability()
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            watch = _attach_watch(ws, client, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)
            client.put_deferred(watch)
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "values" for m in msgs))
            cursor = len(sent)

            # New incarnation changes declared availability of io.fog to inactive without calling on_availability.
            v.on_peers([PeerInfo("Engine", "b", True, declared_inactive_vars, connection_id=2)], [])
            assert v._schema_timer is not None
            src.samples["Engine"] = ListSample("b", 20 * MS, 1, [1, 1, 88, 1200], origin=2)
            await v.refresh({"Engine"}, force=True)

            # Run ends via on_lost() inside batch while _schema_timer is still pending.
            v.on_lost("eof", False)
            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            ready_idx = next(
                (i for i, m in enumerate(tail) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx = next(
                (
                    i for i, m in enumerate(tail)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 88
                ),
                None,
            )
            ended_idx = next(
                (i for i, m in enumerate(tail) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx is not None, f"ready variables summary missing before final values: {tail}"
            assert values_idx is not None and ended_idx is not None, tail
            assert ready_idx < values_idx < ended_idx, tail
            assert _peer_availability(tail[ready_idx])["io.fog"] == "inactive"
        finally:
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_pending_schema_timer_close_without_final_read_flushes_variables_before_final_values() -> None:
    """Pending _schema_timer + close(want_final_read=False) must emit variables(state='ready') ->
    final values -> variables(state='ended') when a watch flushes unsent values."""
    declared_inactive_vars = [
        _variable("ecu.connected"),
        _variable("io.lamp", availability="active"),
        _variable("io.fog", availability="inactive"),
        _variable("rpm", "output"),
    ]

    async def main() -> None:
        ws, v, src, _runs, _emitted = _make_harness(run_id="run-schema-close", ending=False)
        client, sent, updated, serve_task = await _connect_client(ws)
        try:
            v.on_availability("Engine", "a", ["active", "active", "active", "active"])
            v._tell_availability()
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "availability" for m in msgs))

            watch = _attach_watch(ws, client, period_s=5.0)
            src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v.refresh({"Engine"}, force=True)
            client.put_deferred(watch)
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "values" for m in msgs))
            cursor = len(sent)

            v.on_peers([PeerInfo("Engine", "b", True, declared_inactive_vars, connection_id=2)], [])
            assert v._schema_timer is not None
            src.samples["Engine"] = ListSample("b", 20 * MS, 1, [1, 1, 89, 1250], origin=2)
            await v.refresh({"Engine"}, force=True)

            await v.close()
            await _wait_until(
                sent,
                updated,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor:]
                ),
            )

            tail = sent[cursor:]
            ready_idx = next(
                (i for i, m in enumerate(tail) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx = next(
                (
                    i for i, m in enumerate(tail)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 89
                ),
                None,
            )
            ended_idx = next(
                (i for i, m in enumerate(tail) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx is not None, f"ready variables summary missing before final values: {tail}"
            assert values_idx is not None and ended_idx is not None, tail
            assert ready_idx < values_idx < ended_idx, tail
            assert _peer_availability(tail[ready_idx])["io.fog"] == "inactive"
        finally:
            ws.hub.close_all()
            await serve_task

    asyncio.run(main())


def test_pending_schema_new_variable_and_availability_on_lost_ending_precedes_values() -> None:
    """When on_peers adds a new variable and on_availability updates it before on_lost(ending=True),
    the wire order must be variables(state='ready', defining the new variable and its availability) ->
    final values -> variables(state='ended'), with no premature availability frame for the undefined variable."""
    extended_vars = [*ENGINE_VARS, _variable("io.brake", availability="unknown")]

    async def main() -> None:
        # Case 1: Separate batch for on_peers + on_availability (_schema_timer pending), then on_lost(ending=True).
        ws1, v1, src1, _runs1, _emitted1 = _make_harness(run_id="run-newvar-timer", ending=True)
        client1, sent1, updated1, task1 = await _connect_client(ws1)
        try:
            watch1 = _attach_watch(ws1, client1, period_s=5.0)
            src1.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v1.refresh({"Engine"}, force=True)
            client1.put_deferred(watch1)
            await _wait_until(sent1, updated1, lambda msgs: any(m.get("type") == "values" for m in msgs))
            cursor1 = len(sent1)

            v1.on_peers([PeerInfo("Engine", "b", True, extended_vars, connection_id=2)], [])
            v1.on_availability("Engine", "b", ["active", "active", "active", "active", "inactive"])
            assert v1._schema_timer is not None
            src1.samples["Engine"] = ListSample("b", 20 * MS, 1, [1, 1, 10, 1200, 99], origin=2)
            await v1.refresh({"Engine"}, force=True)

            v1.on_lost("eof", False)
            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor1:]
                ),
            )

            tail1 = sent1[cursor1:]
            ready_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx1 = next(
                (
                    i for i, m in enumerate(tail1)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.brake") == 99
                ),
                None,
            )
            ended_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx1 is not None, f"ready variables summary missing before values: {tail1}"
            assert values_idx1 is not None and ended_idx1 is not None, tail1
            assert ready_idx1 < values_idx1 < ended_idx1, tail1
            assert _peer_availability(tail1[ready_idx1])["io.brake"] == "inactive"
            assert not any(m.get("type") == "availability" for m in tail1[:ready_idx1]), tail1
        finally:
            ws1.hub.close_all()
            await task1

        # Case 2: Coalesced single batch (on_peers + on_availability + on_samples + on_lost(ending=True)),
        # where _batch_schema_soon is set without _schema_timer ever being armed.
        ws2, v2, src2, _runs2, _emitted2 = _make_harness(run_id="run-newvar-batch", ending=True)
        client2, sent2, updated2, task2 = await _connect_client(ws2)
        try:
            watch2 = _attach_watch(ws2, client2, period_s=5.0)
            src2.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v2.refresh({"Engine"}, force=True)
            client2.put_deferred(watch2)
            await _wait_until(sent2, updated2, lambda msgs: any(m.get("type") == "values" for m in msgs))
            cursor2 = len(sent2)

            with v2.batch():
                v2.on_peers([PeerInfo("Engine", "b", True, extended_vars, connection_id=2)], [])
                v2.on_availability("Engine", "b", ["active", "active", "active", "active", "inactive"])
                v2.on_samples({"Engine": ListSample("b", 20 * MS, 1, [1, 1, 10, 1200, 99], origin=2)})
                v2.on_lost("eof", False)

            await _wait_until(
                sent2,
                updated2,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor2:]
                ),
            )

            tail2 = sent2[cursor2:]
            ready_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx2 = next(
                (
                    i for i, m in enumerate(tail2)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.brake") == 99
                ),
                None,
            )
            ended_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx2 is not None, f"ready variables summary missing in coalesced batch: {tail2}"
            assert values_idx2 is not None and ended_idx2 is not None, tail2
            assert ready_idx2 < values_idx2 < ended_idx2, tail2
            assert _peer_availability(tail2[ready_idx2])["io.brake"] == "inactive"
            assert not any(m.get("type") == "availability" for m in tail2[:ready_idx2]), tail2
        finally:
            ws2.hub.close_all()
            await task2

    asyncio.run(main())


def test_connecting_single_batch_synced_and_lost_ending_flushes_variables_before_values() -> None:
    """In a single batch from CONNECTING (both was_ready=True reconnect and was_ready=False fast run),
    on_peers + on_availability + on_synced + on_lost(ending=True) must emit variables(state='ready')
    before final values and variables(state='ended')."""
    extended_vars = [*ENGINE_VARS, _variable("io.brake", availability="unknown")]

    async def main() -> None:
        # Case 1: Reconnect from CONNECTING (was_ready=True).
        ending_flag = [False]
        src1 = _StubSource()
        ws_holder1: list[WsGateway] = []

        def _emit1(msgs: list[dict]) -> None:
            if ws_holder1:
                ws_holder1[0].hub.broadcast(msgs)

        v1 = Variables(
            "run-conn-batch-reconnect",
            _emit1,
            ending=lambda: ending_flag[0],
            on_before_end=lambda var: ws_holder1[0].flush_watches(var) if ws_holder1 else None,
            on_wake=lambda: ws_holder1[0].wake_watches() if ws_holder1 else None,
        )
        v1.connect(src1)
        v1.on_peers([PeerInfo("Engine", "a", True, ENGINE_VARS, connection_id=1)], [])
        v1.on_time(src1.time)
        v1.on_synced()
        session1 = SimpleNamespace(
            id="run-conn-batch-reconnect",
            state="running",
            replay=lambda _start: (None, []),
            can_trace=None,
            last_seq=0,
        )
        ws1 = WsGateway(_DummyRuns(SimpleNamespace(session=session1, variables=v1)), auth=False)  # type: ignore[arg-type]
        ws_holder1.append(ws1)

        client1, sent1, updated1, task1 = await _connect_client(ws1)
        try:
            watch1 = _attach_watch(ws1, client1, period_s=5.0)
            src1.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
            await v1.refresh({"Engine"}, force=True)
            client1.put_deferred(watch1)
            await _wait_until(sent1, updated1, lambda msgs: any(m.get("type") == "values" for m in msgs))

            # Transient disconnect enters CONNECTING while was_ready=True.
            v1.on_lost("eof", False)
            assert v1.state == "connecting" and v1.was_ready is True
            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "connecting"
                    for m in msgs
                ),
            )
            cursor1 = len(sent1)

            # Single batch delivers new schema + availability + sample + on_synced + ending on_lost.
            ending_flag[0] = True
            with v1.batch():
                v1.on_peers([PeerInfo("Engine", "b", True, extended_vars, connection_id=2)], [])
                v1.on_availability("Engine", "b", ["active", "active", "active", "active", "inactive"])
                v1.on_samples({"Engine": ListSample("b", 20 * MS, 1, [1, 1, 10, 1200, 91], origin=2)})
                v1.on_synced()
                v1.on_lost("eof", False)

            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor1:]
                ),
            )

            tail1 = sent1[cursor1:]
            ready_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx1 = next(
                (
                    i for i, m in enumerate(tail1)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.brake") == 91
                ),
                None,
            )
            ended_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx1 is not None, f"ready variables summary missing before values: {tail1}"
            assert values_idx1 is not None and ended_idx1 is not None, tail1
            assert ready_idx1 < values_idx1 < ended_idx1, tail1
            assert _peer_availability(tail1[ready_idx1])["io.brake"] == "inactive"
            assert not any(m.get("type") == "availability" for m in tail1[:ready_idx1]), tail1
        finally:
            ws1.hub.close_all()
            await task1

        # Case 2: Initial fast run from CONNECTING (was_ready=False).
        src2 = _StubSource()
        ws_holder2: list[WsGateway] = []

        def _emit2(msgs: list[dict]) -> None:
            if ws_holder2:
                ws_holder2[0].hub.broadcast(msgs)

        v2 = Variables(
            "run-conn-batch-fast",
            _emit2,
            ending=lambda: True,
            on_before_end=lambda var: ws_holder2[0].flush_watches(var) if ws_holder2 else None,
            on_wake=lambda: ws_holder2[0].wake_watches() if ws_holder2 else None,
        )
        v2.connect(src2)
        assert v2.state == "connecting" and v2.was_ready is False
        session2 = SimpleNamespace(
            id="run-conn-batch-fast",
            state="running",
            replay=lambda _start: (None, []),
            can_trace=None,
            last_seq=0,
        )
        ws2 = WsGateway(_DummyRuns(SimpleNamespace(session=session2, variables=v2)), auth=False)  # type: ignore[arg-type]
        ws_holder2.append(ws2)

        client2, sent2, updated2, task2 = await _connect_client(ws2)
        try:
            _attach_watch(ws2, client2, period_s=5.0)
            cursor2 = len(sent2)

            with v2.batch():
                v2.on_peers([PeerInfo("Engine", "a", True, ENGINE_VARS, connection_id=1)], [])
                v2.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
                v2.on_samples({"Engine": ListSample("a", 10 * MS, 1, [1, 1, 55, 900], origin=1)})
                v2.on_synced()
                v2.on_lost("eof", False)

            await _wait_until(
                sent2,
                updated2,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor2:]
                ),
            )

            tail2 = sent2[cursor2:]
            ready_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "ready"),
                None,
            )
            values_idx2 = next(
                (
                    i for i, m in enumerate(tail2)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 55
                ),
                None,
            )
            ended_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert ready_idx2 is not None, f"ready variables summary missing in fast-run batch: {tail2}"
            assert values_idx2 is not None and ended_idx2 is not None, tail2
            assert ready_idx2 < values_idx2 < ended_idx2, tail2
            assert _peer_availability(tail2[ready_idx2])["io.fog"] == "inactive"
            assert not any(m.get("type") == "availability" for m in tail2[:ready_idx2]), tail2
        finally:
            ws2.hub.close_all()
            await task2

    asyncio.run(main())


def test_connecting_was_ready_updates_before_synced_flush_before_final_values() -> None:
    """When updates arrive during CONNECTING (was_ready=True) and the run ends before on_synced(),
    final values must be preceded by variables(state='connecting') (for schema updates) or
    availability (for availability-only updates) without ever emitting a fake state='ready',
    and with zero extra frames when no watch flushes values."""
    extended_vars = [*ENGINE_VARS, _variable("io.brake", availability="unknown")]
    declared_inactive_vars = [
        _variable("ecu.connected"),
        _variable("io.lamp", availability="active"),
        _variable("io.fog", availability="inactive"),
        _variable("rpm", "output"),
    ]

    async def _make_reconnecting(run_id: str, *, with_watch: bool = True):
        ending_flag = [False]
        src = _StubSource()
        ws_holder: list[WsGateway] = []
        emitted: list[dict] = []

        def _emit(msgs: list[dict]) -> None:
            emitted.extend(msgs)
            if ws_holder:
                ws_holder[0].hub.broadcast(msgs)

        v = Variables(
            run_id,
            _emit,
            ending=lambda: ending_flag[0],
            on_before_end=lambda var: ws_holder[0].flush_watches(var) if ws_holder else None,
            on_wake=lambda: ws_holder[0].wake_watches() if ws_holder else None,
        )
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "a", True, ENGINE_VARS, connection_id=1)], [])
        v.on_time(src.time)
        v.on_synced()
        v.on_availability("Engine", "a", ["active", "active", "active", "active"])
        v._tell_availability()
        session = SimpleNamespace(
            id=run_id,
            state="running",
            replay=lambda _start: (None, []),
            can_trace=None,
            last_seq=0,
        )
        ws = WsGateway(_DummyRuns(SimpleNamespace(session=session, variables=v)), auth=False)  # type: ignore[arg-type]
        ws_holder.append(ws)
        client, sent, updated, task = await _connect_client(ws)
        src.samples["Engine"] = ListSample("a", 10 * MS, 1, [1, 1, 10, 1000], origin=1)
        await v.refresh({"Engine"}, force=True)
        if with_watch:
            watch = _attach_watch(ws, client, period_s=5.0)
            client.put_deferred(watch)
            await _wait_until(sent, updated, lambda msgs: any(m.get("type") == "values" for m in msgs))

        v.on_lost("eof", False)
        assert v.state == "connecting" and v.was_ready is True
        await _wait_until(
            sent,
            updated,
            lambda msgs: any(
                m.get("type") == "variables" and m["variables"]["state"] == "connecting"
                for m in msgs
            ),
        )
        return ws, v, src, ending_flag, sent, updated, task, emitted

    async def main() -> None:
        # 1. CONNECTING (was_ready=True): on_peers (new var) + on_availability -> close() before on_synced().
        ws1, v1, _src1, _end1, sent1, updated1, task1, _em1 = await _make_reconnecting("run-conn-close-schema")
        try:
            cursor1 = len(sent1)
            v1.on_peers([PeerInfo("Engine", "b", True, extended_vars, connection_id=2)], [])
            v1.on_availability("Engine", "b", ["active", "active", "active", "active", "inactive"])
            v1.on_samples({"Engine": ListSample("b", 20 * MS, 1, [1, 1, 10, 1200, 92], origin=2)})
            # Must not emit or arm timers while still CONNECTING.
            assert v1._schema_timer is None and v1._availability_timer is None

            await v1.close()
            await _wait_until(
                sent1,
                updated1,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor1:]
                ),
            )
            tail1 = sent1[cursor1:]
            conn_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "connecting"),
                None,
            )
            values_idx1 = next(
                (
                    i for i, m in enumerate(tail1)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.brake") == 92
                ),
                None,
            )
            ended_idx1 = next(
                (i for i, m in enumerate(tail1) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert conn_idx1 is not None, f"connecting variables summary missing before values: {tail1}"
            assert values_idx1 is not None and ended_idx1 is not None, tail1
            assert conn_idx1 < values_idx1 < ended_idx1, tail1
            assert _peer_availability(tail1[conn_idx1])["io.brake"] == "inactive"
            assert not any(m.get("type") == "variables" and m["variables"]["state"] == "ready" for m in tail1), tail1
            assert not any(m.get("type") == "availability" for m in tail1[:conn_idx1]), tail1
        finally:
            ws1.hub.close_all()
            await task1

        # 2. CONNECTING (was_ready=True): on_peers (declared inactive) -> on_lost(ending=True) before on_synced().
        ws2, v2, _src2, end2, sent2, updated2, task2, _em2 = await _make_reconnecting("run-conn-lost-schema")
        try:
            cursor2 = len(sent2)
            v2.on_peers([PeerInfo("Engine", "b", True, declared_inactive_vars, connection_id=2)], [])
            v2.on_samples({"Engine": ListSample("b", 20 * MS, 1, [1, 1, 93, 1250], origin=2)})
            assert v2._schema_timer is None

            end2[0] = True
            v2.on_lost("eof", False)
            await _wait_until(
                sent2,
                updated2,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor2:]
                ),
            )
            tail2 = sent2[cursor2:]
            conn_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "connecting"),
                None,
            )
            values_idx2 = next(
                (
                    i for i, m in enumerate(tail2)
                    if m.get("type") == "values" and m["peers"].get("Engine", {}).get("values", {}).get("io.fog") == 93
                ),
                None,
            )
            ended_idx2 = next(
                (i for i, m in enumerate(tail2) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert conn_idx2 is not None, f"connecting variables summary missing before values: {tail2}"
            assert values_idx2 is not None and ended_idx2 is not None, tail2
            assert conn_idx2 < values_idx2 < ended_idx2, tail2
            assert _peer_availability(tail2[conn_idx2])["io.fog"] == "inactive"
            assert not any(m.get("type") == "variables" and m["variables"]["state"] == "ready" for m in tail2), tail2
        finally:
            ws2.hub.close_all()
            await task2

        # 3. CONNECTING (was_ready=True): on_availability ONLY -> close() before on_synced().
        ws3, v3, _src3, _end3, sent3, updated3, task3, _em3 = await _make_reconnecting("run-conn-close-avail")
        try:
            cursor3 = len(sent3)
            v3.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            assert v3._availability_timer is None

            await v3.close()
            await _wait_until(
                sent3,
                updated3,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor3:]
                ),
            )
            tail3 = sent3[cursor3:]
            avail_idx3 = next(
                (
                    i for i, m in enumerate(tail3)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx3 = next(
                (i for i, m in enumerate(tail3) if m.get("type") == "values"),
                None,
            )
            ended_idx3 = next(
                (i for i, m in enumerate(tail3) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert avail_idx3 is not None, f"availability missing before final values: {tail3}"
            assert values_idx3 is not None and ended_idx3 is not None, tail3
            assert avail_idx3 < values_idx3 < ended_idx3, tail3
            assert not any(m.get("type") == "variables" and m["variables"]["state"] == "ready" for m in tail3), tail3
        finally:
            ws3.hub.close_all()
            await task3

        # 4. CONNECTING (was_ready=True): on_availability ONLY -> on_lost(ending=True) before on_synced().
        ws4, v4, _src4, end4, sent4, updated4, task4, _em4 = await _make_reconnecting("run-conn-lost-avail")
        try:
            cursor4 = len(sent4)
            v4.on_availability("Engine", "a", ["active", "active", "inactive", "active"])
            assert v4._availability_timer is None

            end4[0] = True
            v4.on_lost("eof", False)
            await _wait_until(
                sent4,
                updated4,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor4:]
                ),
            )
            tail4 = sent4[cursor4:]
            avail_idx4 = next(
                (
                    i for i, m in enumerate(tail4)
                    if m.get("type") == "availability" and m["peers"].get("Engine", {}).get("io.fog") == "inactive"
                ),
                None,
            )
            values_idx4 = next(
                (i for i, m in enumerate(tail4) if m.get("type") == "values"),
                None,
            )
            ended_idx4 = next(
                (i for i, m in enumerate(tail4) if m.get("type") == "variables" and m["variables"]["state"] == "ended"),
                None,
            )
            assert avail_idx4 is not None, f"availability missing before final values: {tail4}"
            assert values_idx4 is not None and ended_idx4 is not None, tail4
            assert avail_idx4 < values_idx4 < ended_idx4, tail4
            assert not any(m.get("type") == "variables" and m["variables"]["state"] == "ready" for m in tail4), tail4
        finally:
            ws4.hub.close_all()
            await task4

        # 5. No-watch control: updates during CONNECTING (was_ready=True) -> close() emits ONLY variables(state='ended').
        ws5, v5, _src5, _end5, sent5, updated5, task5, _em5 = await _make_reconnecting(
            "run-conn-nowatch", with_watch=False,
        )
        try:
            cursor5 = len(sent5)
            v5.on_peers([PeerInfo("Engine", "b", True, extended_vars, connection_id=2)], [])
            v5.on_availability("Engine", "b", ["active", "active", "active", "active", "inactive"])
            await v5.close()
            await _wait_until(
                sent5,
                updated5,
                lambda msgs: any(
                    m.get("type") == "variables" and m["variables"]["state"] == "ended"
                    for m in msgs[cursor5:]
                ),
            )
            tail5 = sent5[cursor5:]
            assert [(m["type"], m.get("variables", {}).get("state")) for m in tail5] == [("variables", "ended")], tail5
            assert _peer_availability(tail5[0])["io.brake"] == "inactive"
        finally:
            ws5.hub.close_all()
            await task5

    asyncio.run(main())
