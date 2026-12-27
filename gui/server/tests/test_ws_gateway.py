"""Unit tests for WsGateway watch wakeups, read_again backoff, and unsettle epoch re-emission."""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import pytest

from vehicle_sil_gui.hub import Client
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
from vehicle_sil_gui.variables import Variables, Watch
from vehicle_sil_gui.ws_gateway import MAX_READ_BACKOFF_S, WsGateway

MS = 1_000_000


class _DummyRuns:
    def __init__(self, run):
        self.current = run
        self.session = run.session if run is not None else None
        self.closing = False
        self.instance = "inst-1"
        self.stream_seq = 0

    def next_stream_seq(self) -> int:
        self.stream_seq += 1
        return self.stream_seq

    def session_summary(self, _s):
        return None

    def allowed(self, _s):
        return {}


class _StubSource:
    def __init__(self):
        self.sink = None
        self.time = TimeInfo(0, True, False, False)
        self.samples: dict[str, ListSample | None] = {"Engine": None}
        self.consistent = True
        self.settled: bool | None = True
        self.read_calls: list[list[str]] = []
        self.read_started = asyncio.Event()
        self.read_gate: asyncio.Event | None = None

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
        self.read_calls.append(list(peers))
        self.read_started.set()
        if self.read_gate is not None:
            await self.read_gate.wait()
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

    async def write(self, writes, at_ns, late, timeout_s, *, targets=None):
        return 1

    async def close(self) -> None:
        return None


def _make_gateway_and_run():
    src = _StubSource()
    ws_holder: list[WsGateway] = []
    v = Variables(
        "run-1",
        lambda _msgs: None,
        on_wake=lambda: ws_holder[0].wake_watches() if ws_holder else None,
    )
    v.connect(src)
    v.on_peers(
        [PeerInfo("Engine", "1", True, [{"name": "rpm", "type": "integer", "role": "output"}])],
        [],
    )
    v.on_time(src.time)
    v.on_synced()
    run = SimpleNamespace(session=SimpleNamespace(id="run-1"), variables=v)
    runs = _DummyRuns(run)
    ws = WsGateway(runs, auth=False)
    ws_holder.append(ws)
    return ws, v, src


def _register_watch(ws: WsGateway, period_s: float = 1.0) -> tuple[Watch, Client, list[dict]]:
    sent: list[dict] = []

    async def _send(text: str) -> None:
        sent.append(json.loads(text))

    client = ws.hub.client(_send)
    client.variables_of = "run-1"
    watch = Watch(1, None, period_s, time.monotonic(), lambda w: ws._values_text(w, client))
    ws._watching[watch] = client
    return watch, client, sent


def test_wake_watches_during_inflight_refresh_triggers_immediate_followup() -> None:
    """Clearing _wake_urgent before await refresh() ensures an in-flight wake triggers a follow-up refresh."""
    async def main() -> None:
        ws, v, src = _make_gateway_and_run()
        src.time = TimeInfo(20 * MS, False, True, False)
        src.consistent = False
        src.samples["Engine"] = ListSample("1", 20 * MS, 1, [500])
        src.read_gate = asyncio.Event()

        watch, client, _ = _register_watch(ws, period_s=5.0)
        ticker = asyncio.create_task(ws._tick())
        try:
            await asyncio.wait_for(src.read_started.wait(), timeout=2.0)
            assert len(src.read_calls) == 1

            # While the first refresh() is in flight, transition to paused at 50 ms.
            # on_time() invokes on_wake -> ws.wake_watches(), setting _wake_urgent=True.
            src.time = TimeInfo(50 * MS, True, True, False)
            src.consistent = True
            src.settled = True
            src.samples["Engine"] = ListSample("1", 50 * MS, 2, [1300])
            v.on_time(src.time)
            assert ws._wake_urgent is True

            # Release the first refresh; the follow-up refresh must run immediately without waiting 5s.
            src.read_started.clear()
            gate = src.read_gate
            src.read_gate = None
            gate.set()

            await asyncio.wait_for(src.read_started.wait(), timeout=1.0)
            # Let the second refresh finish and queue deferred watch frame.
            for _ in range(50):
                if watch in client.items:
                    break
                await asyncio.sleep(0.01)

            assert len(src.read_calls) >= 2
            raw = watch.render()
            assert raw is not None
            msg = json.loads(raw)
            assert msg["paused"] is True
            assert msg["sim_ms"] == 50
            assert msg["peers"]["Engine"]["values"]["rpm"] == 1300
        finally:
            ticker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await ticker

    asyncio.run(main())


def test_wake_watches_bypasses_read_again_backoff_and_caps_due(monkeypatch: pytest.MonkeyPatch) -> None:
    """Urgent wake bypasses read_again; non-urgent skip caps watch.due at read_again instead of period_s/2."""
    from vehicle_sil_gui import ws_gateway as ws_gateway_mod

    async def main() -> None:
        ws, v, src = _make_gateway_and_run()
        src.time = TimeInfo(10 * MS, False, True, False)
        src.consistent = False
        src.samples["Engine"] = ListSample("1", 10 * MS, 1, [100])

        # Controllable monotonic clock: first read advances virtual time by 120 ms with zero wall-clock sleep,
        # pushing read_again out by min(elapsed, MAX_READ_BACKOFF_S).
        clock = [1000.0]
        monkeypatch.setattr(ws_gateway_mod.time, "monotonic", lambda: clock[0])

        orig_read = src.read_snapshot
        delay_first = [True]
        second_read_done = asyncio.Event()

        async def virtual_slow_once(peers: list[str], timeout_s: float) -> SnapshotInfo:
            if delay_first[0]:
                delay_first[0] = False
                clock[0] += 0.12
            res = await orig_read(peers, timeout_s)
            if len(src.read_calls) >= 2:
                second_read_done.set()
            return res

        src.read_snapshot = virtual_slow_once  # type: ignore[method-assign]

        watch, _client, _ = _register_watch(ws, period_s=10.0)
        watch.due = clock[0]
        ticker = asyncio.create_task(ws._tick())
        try:
            await asyncio.wait_for(src.read_started.wait(), timeout=2.0)
            while ws._runs.current.variables._reading.locked():
                await asyncio.sleep(0)
            assert len(src.read_calls) == 1

            # Trigger non-urgent due watch immediately while now < read_again (within 50 ms backoff):
            # watch.due must be capped at <= now + MAX_READ_BACKOFF_S (not pushed out by 5.0 s).
            before = clock[0]
            watch.due = before
            ws._tick_now.set()
            # Yield twice so _tick() processes the non-urgent wake and updates watch.due without wall-clock sleep.
            for _ in range(5):
                if watch.due > before:
                    break
                await asyncio.sleep(0)
            assert before < watch.due <= before + MAX_READ_BACKOFF_S + 1e-6

            # Now simulate an urgent pause wake while still inside read_again backoff: bypasses read_again immediately!
            src.time = TimeInfo(50 * MS, True, True, False)
            src.consistent = True
            src.settled = True
            src.samples["Engine"] = ListSample("1", 50 * MS, 2, [999])
            v.on_time(src.time)
            await asyncio.wait_for(second_read_done.wait(), timeout=1.0)
            while ws._runs.current.variables._reading.locked():
                await asyncio.sleep(0)
            assert v.peers["Engine"].sample is not None and v.peers["Engine"].sample.sequence == 2
        finally:
            ticker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await ticker

    asyncio.run(main())


def test_unsettle_and_same_sim_ms_empty_sample_reemits_values_via_epoch() -> None:
    """unsettle() increments _epoch so run_until(0) with peer.sample=None still emits a fresh values frame."""
    async def main() -> None:
        ws, v, src = _make_gateway_and_run()
        # Holding at t=0 with no sample yet.
        src.time = TimeInfo(0, True, False, False)
        src.consistent = True
        src.settled = True
        src.samples["Engine"] = None

        watch, _client, _ = _register_watch(ws, period_s=1.0)
        await v.refresh({"Engine"})
        first = v.values_message(watch)
        assert (first["paused"], first["sim_ms"], first["peers"]) == (True, 0, {})
        assert first.get("holding") is True
        assert v.stamp(watch) == watch.sent

        # run_until(0) calls unsettle() -> step 0 runs with peer still unsampled -> pauses at t=0 again.
        v.unsettle()
        src.time = TimeInfo(0, True, True, False)
        await v.refresh({"Engine"})
        assert v.stamp(watch) != watch.sent

        second = v.values_message(watch)
        assert (second["paused"], second["sim_ms"], second["peers"]) == (True, 0, {})
        assert "holding" not in second
        assert v.stamp(watch) == watch.sent

    asyncio.run(main())


def test_on_launcher_state_wakes_gateway_inside_standing_read_window(monkeypatch: pytest.MonkeyPatch) -> None:
    """Consecutive pauses within STANDING_READ_S wake WsGateway via Variables.on_launcher_state."""
    from vehicle_sil_gui import variables as variables_mod

    monkeypatch.setattr(variables_mod, "STANDING_READ_S", 60.0)

    async def main() -> None:
        ws, v, src = _make_gateway_and_run()
        src.time = TimeInfo(10 * MS, True, True, False, time_epoch=1)
        src.consistent = True
        src.settled = True
        src.samples["Engine"] = ListSample("1", 10 * MS, 1, [1000])

        watch, client, _ = _register_watch(ws, period_s=5.0)
        ticker = asyncio.create_task(ws._tick())
        try:
            await asyncio.wait_for(src.read_started.wait(), timeout=2.0)
            for _ in range(50):
                if watch in client.items:
                    break
                await asyncio.sleep(0.01)
            raw1 = watch.render()
            assert raw1 is not None
            msg1 = json.loads(raw1)
            assert (msg1["paused"], msg1["sim_ms"]) == (True, 10)
            assert msg1["peers"]["Engine"]["sample_ns"] == 10 * MS
            assert msg1["peers"]["Engine"]["sample_seq"] == 1
            client.drop_deferred(watch)

            # Still well inside STANDING_READ_S (60s): deliver next pause via on_launcher_state.
            src.read_started.clear()
            src.time = TimeInfo(20 * MS, True, True, False, time_epoch=2)
            src.samples["Engine"] = ListSample("1", 20 * MS, 2, [2000])
            v.on_launcher_state(paused=True, paused_at_ms=20, paused_at_ns=20 * MS, holding=False, time_epoch=2)

            await asyncio.wait_for(src.read_started.wait(), timeout=2.0)
            for _ in range(50):
                if watch in client.items:
                    break
                await asyncio.sleep(0.01)
            raw2 = watch.render()
            assert raw2 is not None
            msg2 = json.loads(raw2)
            assert (msg2["paused"], msg2["sim_ms"]) == (True, 20)
            assert msg2["peers"]["Engine"]["sample_ns"] == 20 * MS
            assert msg2["peers"]["Engine"]["sample_seq"] == 2
            assert msg2["peers"]["Engine"]["values"]["rpm"] == 2000

            # Synchronous paused=False unsettles immediately without waiting for gRPC Watch poll.
            v.on_launcher_state(paused=False, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=3)
            assert v.values_message(watch)["paused"] is False
        finally:
            ticker.cancel()
            with pytest.raises(asyncio.CancelledError):
                await ticker

    asyncio.run(main())

