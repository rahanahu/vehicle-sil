"""variables.Variables and the hub's deferred messages, with a source that the test scripts (no gRPC, no process)."""

from __future__ import annotations

import asyncio
import json
import math

import pytest
from conftest import until_async
from vehicle_sil_gui import variables as variables_mod
from vehicle_sil_gui.hub import Client, Hub, Outgoing
from vehicle_sil_gui.source import ListSample, OperationInfo, PeerInfo, SnapshotInfo, SourceError, TargetInfo, TimeInfo
from vehicle_sil_gui.variables import Limits, Rejected, Variables, Watch, check_watch

MS = 1_000_000
SCHEMA = [
    {"name": "throttle", "type": "real", "role": "input", "unit": "%", "min": 0, "max": 100, "step": None,
     "description": "", "enum": []},
    {"name": "rpm", "type": "integer", "role": "output", "unit": "rpm", "min": None, "max": None, "step": None,
     "description": "", "enum": []},
    {"name": "gear", "type": "enum", "role": "input", "unit": "", "min": None, "max": None, "step": None,
     "description": "", "enum": [("P", 0), ("D", 3)]},
    {"name": "lamp", "type": "bool", "role": "input", "unit": "", "min": None, "max": None, "step": None,
     "description": "", "enum": []},
    {"name": "count", "type": "integer", "role": "parameter", "unit": "", "min": -5, "max": 5, "step": None,
     "description": "", "enum": []},
    {"name": "free", "type": "real", "role": "input", "unit": "", "min": None, "max": None, "step": None,
     "description": "", "enum": []},
]


def running(ms: int) -> TimeInfo:
    return TimeInfo(ms * MS, False, True, False)


def standing(ms: int) -> TimeInfo:
    return TimeInfo(ms * MS, True, True, False)


def sample(ms: int, sequence: int, rpm: int = 0) -> ListSample:
    return ListSample("a", ms * MS, sequence, [0.0, rpm, 0, False, 0, 0.0])


BODY = PeerInfo("Body", "b", True, SCHEMA[:1], connection_id=1)


def body(ms: int, sequence: int) -> ListSample:
    return ListSample("b", ms * MS, sequence, [float(sequence)])


class Scripted:
    """A source whose answers the test sets: a read gives `time` and, of `values`, the peers asked for, with
    `consistent` as the control server decides it (standing still, not ended, no sample after the time). `room`:
    how many samples one answer holds (more: too-large). With `gate`, each read waits until the test lets it go."""

    def __init__(self):
        self.sink = None
        self.time = running(0)
        self.values: dict[str, ListSample] = {}
        self.operations: dict[int, OperationInfo] = {}
        self.peers: list[PeerInfo] = []
        self.written: list = []
        self.write_error: SourceError | None = None
        self.write_gate: asyncio.Event | None = None
        self.wait_queued_calls: list[tuple[int, float]] = []
        self.wait_queued_gates: dict[int, asyncio.Event] = {}
        self.wait_queued_errors: dict[int, SourceError] = {}
        self.wait_queued_answers: dict[int, OperationInfo | None] = {}
        self.gate: asyncio.Event | None = None
        self.read_error: Exception | None = None
        self.room: int | None = None
        self.reads: list[list[str]] = []
        self.closed = False

    def start(self, sink) -> None:
        self.sink = sink

    async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
        self.reads.append(list(peers))
        if self.gate is not None:
            await self.gate.wait()
        if self.read_error is not None:
            raise self.read_error
        time = self.time
        samples = {name: self.values.get(name) for name in peers}
        if self.room is not None and sum(s is not None for s in samples.values()) > self.room:
            raise SourceError("too-large", "RESOURCE_EXHAUSTED: ask for fewer peers")
        newer = any(s is not None and s.time_ns > time.now_ns for s in samples.values())
        return SnapshotInfo(time, samples, time.paused and not time.ended and not newer)

    async def read_operation(self, seq: int, timeout_s: float):
        return self.operations.get(seq)

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        self.wait_queued_calls.append((seq, timeout_s))
        gate = self.wait_queued_gates.get(seq)
        if gate is not None:
            try:
                async with asyncio.timeout(timeout_s):
                    await gate.wait()
            except TimeoutError:
                raise SourceError("timeout", "DEADLINE_EXCEEDED: WaitOperation timed out") from None
        if seq in self.wait_queued_errors:
            raise self.wait_queued_errors[seq]
        if seq in self.wait_queued_answers:
            return self.wait_queued_answers[seq]
        if seq in self.operations:
            return self.operations[seq]
        writes, _, _, _ = self.written[seq - 1]
        peers = dict.fromkeys(w[0] for w in writes)
        return OperationInfo(seq, False, [TargetInfo(peer, "queued") for peer in peers])

    async def read_peers(self, timeout_s: float):
        return list(self.peers)

    async def write(self, writes, at_ns, late, timeout_s: float, *, targets=None) -> int:
        if self.write_gate is not None:
            await self.write_gate.wait()
        if self.write_error is not None:
            raise self.write_error
        self.written.append((writes, at_ns, late, targets))
        return len(self.written)

    async def close(self) -> None:
        self.closed = True


def make(limits: Limits | None = None, ending=lambda: False, secret: str | None = None):
    sent: list[dict] = []
    v = Variables(7, sent.extend, limits=limits, ending=ending, secret=secret)
    source = Scripted()
    v.connect(source)
    v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
    return v, source, sent


def message(v: Variables, wanted=None) -> dict:
    return v.values_message(Watch(1, wanted, 0.02, 0.0, lambda w: None))


async def settle() -> None:
    for _ in range(20):
        await asyncio.sleep(0)


def install_fake_clock(monkeypatch, start: float = 100.0):
    """Advances the loop time seen by vehicle_sil_gui.variables without affecting asyncio's real scheduler."""
    now = [start]

    class _LoopProxy:
        def __init__(self, real):
            self._real = real

        def time(self) -> float:
            return now[0]

        def __getattr__(self, name: str):
            return getattr(self._real, name)

    class _AsyncioProxy:
        def get_running_loop(self):
            return _LoopProxy(asyncio.get_running_loop())

        def __getattr__(self, name: str):
            return getattr(asyncio, name)

    monkeypatch.setattr(variables_mod, "asyncio", _AsyncioProxy())

    def advance(seconds: float) -> None:
        now[0] += seconds

    return advance


# ---------------------------------------------------------------- paused, sim_ms and the values belong together


def test_paused_is_what_one_read_says_of_the_time_and_the_values(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_time(running(90))
        v.on_synced()
        assert message(v) == {
            "type": "values", "watch_id": 1, "run_id": "7",
            "sim_ms": None, "sim_ns": None, "time_epoch": None, "paused": False, "peers": {},
        }
        # While it runs: the values with the time they were read with (they are not older than it).
        source.time, source.values["Engine"] = running(80), sample(80, 8, rpm=80)
        await v.refresh({"Engine"})
        m = message(v)
        assert (m["paused"], m["sim_ms"], m["peers"]["Engine"]["sample_ms"]) == (False, 80, 80)
        # It stands still at 100. The news of that says nothing of the values; the read does, in one call.
        source.time, source.values["Engine"] = standing(100), sample(90, 9, rpm=90)
        v.on_time(standing(100))
        assert message(v)["paused"] is False and message(v)["sim_ms"] == 80
        del source.reads[:]
        await v.refresh({"Engine"})
        m = message(v)
        assert (m["paused"], m["sim_ms"]) == (True, 100) and source.reads == [["Engine"]]
        assert m["peers"]["Engine"] == {
            "sample_ms": 90, "sample_ns": 90_000_000, "sample_connection_id": 0, "sample_seq": 9,
            "values": {"throttle": 0.0, "rpm": 90, "gear": 0, "lamp": False, "count": 0, "free": 0.0},
        }
        # The step at 100 itself comes while it stands still: a second answer for the same time, with other
        # values. It is not asked for at every period (nothing else can come), but it is found, and it is news.
        watch = Watch(1, None, 0.02, 0.0, lambda w: None)
        v.values_message(watch)
        source.values["Engine"] = sample(100, 10, rpm=100)
        await v.refresh({"Engine"})
        assert source.reads == [["Engine"]] and v.stamp(watch) == watch.sent
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh({"Engine"})
        m = message(v)
        assert (m["paused"], m["sim_ms"], m["peers"]["Engine"]["sample_ms"]) == (True, 100, 100)
        assert v.stamp(watch) != watch.sent
        # Standing still on, read again: the same message, so nothing to send.
        v.values_message(watch)
        v.on_time(TimeInfo(100 * MS, True, True, False))  # told again: no news
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh({"Engine"})
        assert v.stamp(watch) == watch.sent and len(source.reads) == 3
        # A sample that comes by itself is of no read: nothing is said of its moment until the peer is read.
        v.on_samples({"Engine": sample(100, 11, rpm=101)})
        assert message(v)["paused"] is False and message(v)["peers"]["Engine"]["values"]["rpm"] == 101
        source.values["Engine"] = sample(100, 11, rpm=101)
        await v.refresh({"Engine"})  # not put off: the peer does not stand as read
        assert message(v)["paused"] is True and len(source.reads) == 4
        await v.close()
        assert message(v)["paused"] is False  # after the run: its last values
    asyncio.run(main())


def test_a_read_that_the_simulation_went_on_during_is_not_called_paused() -> None:
    async def main() -> None:
        v, source, _ = make()
        v.on_synced()
        # The time was read standing at 100, then it was stepped on before the values were read.
        source.time, source.values["Engine"] = standing(100), sample(110, 11)
        await v.refresh()
        m = message(v)
        assert (m["paused"], m["sim_ms"], m["peers"]["Engine"]["sample_ms"]) == (False, 100, 110)
        source.time = standing(110)
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 110)
        # Ended: its last values, not a standstill.
        source.time = TimeInfo(110 * MS, True, False, True)
        v.on_time(source.time)
        await settle()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (False, 110)
        await v.close()
    asyncio.run(main())


def test_peers_read_by_different_calls_are_paused_together_only_at_one_time(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_peers([BODY], [])
        v.on_synced()
        engine, both = [("Engine", "rpm")], [("Engine", "rpm"), ("Body", "throttle")]
        source.time = standing(100)
        source.values = {"Engine": sample(90, 9), "Body": body(90, 9)}
        await v.refresh({"Engine"})
        assert message(v, engine)["paused"] is True
        assert (message(v, both)["paused"], message(v, both)["sim_ms"], message(v, both)["sim_ns"], message(v, both)["time_epoch"]) == (
            False, None, None, None
        )  # Body was never read -> unconfirmed
        await v.refresh({"Body"})
        # Each was read standing at 100, by its own call: every step before 100 is in both.
        assert (message(v, both)["paused"], message(v, both)["sim_ms"]) == (True, 100)
        # A step to 110, and only the engine is read there: the body's values are still those of 100.
        source.time = standing(110)
        source.values = {"Engine": sample(100, 10), "Body": body(100, 10)}
        v.on_time(standing(110))
        await v.refresh({"Engine"})
        assert (message(v, engine)["paused"], message(v, engine)["sim_ms"]) == (True, 110)
        m = message(v, both)
        assert (m["paused"], m["sim_ms"], m["sim_ns"], m["time_epoch"], m["peers"]["Body"]["sample_ms"]) == (
            False, None, None, None, 90
        )
        assert message(v, [("Body", "throttle")])["paused"] is False  # read at 100, and it does not stand there now
        del source.reads[:]
        await v.refresh({"Body"})  # not put off, although the engine was read just now
        assert source.reads == [["Body"]] and (message(v, both)["paused"], message(v, both)["sim_ms"]) == (True, 110)
        # A peer that is another process than the one known here: its sample is not taken, and nothing is said.
        source.values["Body"] = ListSample("c", 100 * MS, 1, [5.0])
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh({"Body", "Engine"})
        assert message(v, engine)["paused"] is True and message(v, both)["paused"] is False
        assert message(v, both)["peers"]["Body"]["sample_ms"] == 100
        await v.close()
    asyncio.run(main())


def test_disconnected_peer_omitted_snapshot_preserves_sample_standstill_and_throttle(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_peers([BODY], [])
        v.on_synced()
        source.time = standing(100)
        source.values = {"Engine": sample(90, 9, rpm=1200), "Body": body(90, 9)}
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 100)
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1200

        # Engine disconnects: same incarnation keeps peer.sample per protocol, while Hub's GetSnapshot
        # omits Engine's snapshot (returns None) because the peer is disconnected.
        v.on_peers([PeerInfo("Engine", "a", False, SCHEMA, connection_id=1)], [])
        source.values["Engine"] = None
        source.time = standing(110)
        source.values["Body"] = body(100, 10)
        v.on_time(standing(110))
        del source.reads[:]
        await v.refresh()
        m = message(v)
        assert source.reads == [["Engine", "Body"]]
        assert (m["paused"], m["sim_ms"]) == (True, 110)
        assert m["peers"]["Engine"]["sample_ms"] == 90
        assert m["peers"]["Engine"]["values"]["rpm"] == 1200
        assert m["peers"]["Body"]["sample_ms"] == 100

        # While paused, STANDING_READ_S throttling must hold (no 50 Hz GetSnapshot spam).
        advance(0.02)
        await v.refresh()
        advance(0.02)
        await v.refresh()
        assert len(source.reads) == 1

        # Once STANDING_READ_S elapses, a single standstill re-check runs and re-engages the throttle.
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert len(source.reads) == 2
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 110)
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1200
        advance(0.02)
        await v.refresh()
        assert len(source.reads) == 2
        await v.close()
    asyncio.run(main())


def test_same_incarnation_reconnect_before_sample_preserves_standstill_and_incarnation_guard(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_peers([BODY], [])
        v.on_synced()
        source.time = standing(100)
        source.values = {"Engine": sample(90, 9, rpm=1500), "Body": body(90, 9)}
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 100)

        # Engine disconnects and reconnects under the same incarnation before producing a new sample:
        # Hub clears has_live_sample so GetSnapshot omits Engine's snapshot (None).
        v.on_peers([PeerInfo("Engine", "a", False, SCHEMA, connection_id=1)], [])
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        source.values["Engine"] = None
        source.time = standing(110)
        source.values["Body"] = body(100, 10)
        v.on_time(standing(110))
        del source.reads[:]
        await v.refresh()
        m = message(v)
        assert source.reads == [["Engine", "Body"]]
        assert (m["paused"], m["sim_ms"]) == (True, 110)
        assert m["peers"]["Engine"]["sample_ms"] == 90
        assert m["peers"]["Engine"]["values"]["rpm"] == 1500

        # Throttled until STANDING_READ_S passes.
        advance(0.02)
        await v.refresh()
        assert len(source.reads) == 1

        # Invalid-incarnation sample arriving from GetSnapshot is still rejected (paused becomes False).
        source.values["Engine"] = ListSample("wrong-inc", 110 * MS, 1, [0.0, 9999, 0, False, 0, 0.0])
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert message(v)["paused"] is False
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1500

        # Once a valid live sample arrives for the reconnected incarnation, it updates normally and
        # an unexpected None afterwards (without disconnect/reconnect) still drops paused to False.
        source.values["Engine"] = sample(110, 11, rpm=1600)
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1600)

        source.values["Engine"] = None
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert message(v)["paused"] is False

        # A SIL Kit simulation_state change (Running -> Paused) for an already-connected peer with a live sample
        # must NOT re-arm _awaiting_live_sample; unexpected None still drops paused to False.
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Running", connection_id=1)], [])
        assert "Engine" not in v._awaiting_live_sample
        await v.refresh()
        assert message(v)["paused"] is False
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1600

        # Restore live sample, then verify unchanged-state same-incarnation Hub link replacement (True -> True
        # with the same simulation_state) DOES arm _awaiting_live_sample and holds standstill.
        source.values["Engine"] = sample(110, 12, rpm=1650)
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1650)

        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Running", connection_id=1)], [])
        assert "Engine" in v._awaiting_live_sample
        source.values["Engine"] = None
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1650)
        await v.close()
    asyncio.run(main())


def test_on_peers_and_on_samples_awaiting_live_sample_edge_cases(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Running", connection_id=1)], [])
        v.on_synced()
        source.time = standing(100)
        source.values = {"Engine": sample(90, 9, rpm=1200)}
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1200)
        assert "Engine" not in v._awaiting_live_sample

        # 1. Pure SIL Kit simulation_state transition (Running -> Paused) on an already-connected peer with a live
        #    sample must NOT arm _awaiting_live_sample.
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Paused", connection_id=1)], [])
        assert "Engine" not in v._awaiting_live_sample
        source.values["Engine"] = None
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert message(v)["paused"] is False

        # Restore healthy live sample.
        source.values["Engine"] = sample(100, 10, rpm=1300)
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1300)

        # 2. Stale pre-disconnect Watch push (on_samples) arriving after on_peers(connected=False)
        #    must NOT clear _awaiting_live_sample while peer.connected is False.
        v.on_peers([PeerInfo("Engine", "a", False, SCHEMA, simulation_state="Paused", connection_id=1)], [])
        assert "Engine" in v._awaiting_live_sample
        v.on_samples({"Engine": sample(100, 11, rpm=1350)})
        assert "Engine" in v._awaiting_live_sample
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1350

        # A paused refresh while disconnected (sample=None) keeps peer read standing and retains the latest sample,
        # while the watch emits paused=False because zero connected peers remain in its plan.
        source.values["Engine"] = None
        source.time = standing(110)
        v.on_time(standing(110))
        await v.refresh()
        assert v.peers["Engine"].read is not None and v.peers["Engine"].read.standing is True
        assert (message(v)["paused"], message(v)["sim_ms"]) == (False, 110)
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1350
        assert "Engine" in v._awaiting_live_sample

        # Reconnect (False -> True, even with simulation_state change): arms _awaiting_live_sample,
        # and a subsequent SIL Kit simulation_state change before first sample preserves the armed generation.
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Running", connection_id=1)], [])
        armed_gen = v._awaiting_live_sample["Engine"]
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, simulation_state="Paused", connection_id=1)], [])
        assert v._awaiting_live_sample.get("Engine") == armed_gen
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 110)

        # Once connected, a post-reconnect on_samples push DOES clear _awaiting_live_sample.
        v.on_samples({"Engine": sample(110, 12, rpm=1400)})
        assert "Engine" not in v._awaiting_live_sample
        source.values["Engine"] = None
        await v.refresh()
        assert message(v)["paused"] is False
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1400
        await v.close()
    asyncio.run(main())


@pytest.mark.parametrize("mode", ["F->T", "T->T", "on_lost->T", "newer-pre-disconnect"])
def test_inflight_refresh_before_same_incarnation_reconnect_does_not_clear_awaiting_live_sample(
    monkeypatch, mode: str
) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        v.on_synced()
        s9 = sample(90, 9, rpm=1200)
        source.time = running(90)
        source.values = {"Engine": s9}
        await v.refresh()
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 1200

        # Start an in-flight GetSnapshot that captures a pre-disconnect sample (equal seq s9 or newer s10)
        # before the peer disconnects/reconnects on the Hub.
        pre_reconnect = sample(95, 10, rpm=1250) if mode == "newer-pre-disconnect" else s9
        source.time = running(95)
        source.values["Engine"] = pre_reconnect
        source.gate = asyncio.Event()
        inflight = asyncio.create_task(v.refresh())
        await settle()

        # While the RPC is in flight, on_peers delivers F->T, unchanged-state T->T link replacement,
        # or watch-stream on_lost -> F->T and Hub clears has_live_sample (subsequent GetSnapshot returns None).
        if mode == "on_lost->T":
            v.on_lost("transient stream drop", fatal=False)
            v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
            v.on_synced()
        elif mode == "T->T":
            v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        else:
            v.on_peers([PeerInfo("Engine", "a", False, SCHEMA, connection_id=1)], [])
            v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])

        # Release the stale pre-reconnect RPC response.
        source.gate.set()
        await inflight
        source.gate = None

        # Simulation pauses before the reconnected peer emits a post-reconnect live sample.
        source.values["Engine"] = None
        source.time = standing(100)
        v.on_time(standing(100))
        del source.reads[:]
        for _ in range(15):
            await v.refresh()
            advance(0.02)

        m = message(v)
        expected_rpm = 1250 if mode == "newer-pre-disconnect" else 1200
        assert (m["paused"], m["sim_ms"]) == (True, 100)
        assert m["peers"]["Engine"]["values"]["rpm"] == expected_rpm
        # 300ms window at STANDING_READ_S=0.25s must issue at most 2 reads (not 15 at 50 Hz).
        assert len(source.reads) == 2

        # Once a post-reconnect refresh (started after on_peers) delivers a live sample, awaiting clears
        # and a later unexpected None without disconnect/reconnect still drops paused to False.
        source.values["Engine"] = sample(100, 11, rpm=1300)
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert (message(v)["paused"], message(v)["peers"]["Engine"]["values"]["rpm"]) == (True, 1300)

        source.values["Engine"] = None
        advance(variables_mod.STANDING_READ_S + 0.05)
        await v.refresh()
        assert message(v)["paused"] is False
        await v.close()
    asyncio.run(main())


def test_a_command_passed_on_ends_paused_until_it_is_read_again() -> None:
    async def main() -> None:
        v, source, _ = make()
        source.time = standing(100)
        v.on_synced()
        await v.refresh()
        watch = Watch(1, None, 0.02, 0.0, lambda w: None)
        assert v.values_message(watch)["paused"] is True
        # A step was written to the launcher, which has not taken it yet: the source still says standing.
        del source.reads[:]
        v.unsettle()
        assert message(v)["paused"] is False
        await v.refresh()  # read at once, not put off
        # unsettle() bumped _epoch so a fresh values frame is emitted even when moment/version match
        assert source.reads == [["Engine"]] and message(v)["paused"] is True and v.stamp(watch) != watch.sent
        assert v.values_message(watch)["paused"] is True and v.stamp(watch) == watch.sent
        # The news of the time makes the next read find the step, without waiting.
        source.time, source.values["Engine"] = standing(110), sample(100, 10)
        v.on_time(standing(110))
        assert message(v)["sim_ms"] == 100
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 110) and len(source.reads) == 2
        # A resume: it runs.
        v.unsettle()
        source.time, source.values["Engine"] = running(130), sample(130, 13)
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (False, 130)
        await v.close()
    asyncio.run(main())


def test_a_read_that_fails_changes_nothing_and_one_read_is_made_at_a_time() -> None:
    async def main() -> None:
        v, source, sent = make()
        source.time, source.values["Engine"] = standing(100), sample(90, 9)
        v.on_synced()
        await v.refresh()
        before = message(v)
        assert before["paused"] is True
        source.time, source.values["Engine"] = standing(110), sample(100, 10)
        for error in (SourceError("timeout", "DEADLINE_EXCEEDED: no answer"), RuntimeError("a bug in a source")):
            source.read_error = error
            v.on_time(running(100) if isinstance(error, SourceError) else standing(100))  # news; maybe old
            await v.refresh()
            assert message(v) == before
        source.read_error = None
        # A second read waits for the first, and what they give is taken in that order.
        source.gate = asyncio.Event()
        v.unsettle()
        del source.reads[:]
        first, second = asyncio.create_task(v.refresh()), asyncio.create_task(v.refresh())
        await settle()
        assert source.reads == [["Engine"]]
        source.gate.set()
        await asyncio.gather(first, second)
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 110) and len(source.reads) == 2
        v.on_lost("the control server at 127.0.0.1:1 cannot be reached", False)
        assert v.state == "connecting" and not v.has_values and message(v)["paused"] is False
        assert sent[-1]["variables"]["reason"].endswith("connecting again")
        assert sent[-1]["variables"]["peers"][0]["connected"] is False
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        v.on_synced()
        assert v.state == "ready" and message(v)["paused"] is False  # read before the connection was lost
        await v.refresh()
        assert message(v)["paused"] is True
        await v.close()
    asyncio.run(main())


def test_news_that_the_time_went_on_ends_paused_even_when_no_read_works() -> None:
    async def main() -> None:
        v, source, sent = make()
        source.time, source.values["Engine"] = standing(100), sample(90, 9)
        v.on_synced()
        await v.refresh()
        watch = Watch(1, None, 0.02, 0.0, lambda w: None)
        assert v.values_message(watch)["paused"] is True
        # Another client resumed it, and the control server does not answer the reads.
        source.read_error = SourceError("timeout", "DEADLINE_EXCEEDED: no answer")
        v.on_time(running(100))  # may be news from before the standstill: says nothing
        assert v.stamp(watch) == watch.sent
        v.on_time(running(110))  # past the standstill: that cannot be old news
        assert v.stamp(watch) != watch.sent
        m = message(v)
        assert (m["paused"], m["sim_ms"], m["peers"]["Engine"]["sample_ms"]) == (False, 100, 90)
        # The reads that keep failing are told, with the state still ready (the rest works).
        del sent[:]
        for n in range(3):
            assert sent == []
            v.on_time(running(120 + n))
            await v.refresh()
        assert [(m["type"], m["variables"]["state"]) for m in sent] == [("variables", "ready")]
        assert sent[0]["variables"]["reason"].startswith(
            "the values cannot be read from the control server (timeout: DEADLINE_EXCEEDED: no answer)")
        v.on_time(running(130))
        await v.refresh()
        assert len(sent) == 1
        source.read_error = None
        source.time = standing(140)
        v.on_time(standing(140))
        await v.refresh()
        assert (sent[-1]["variables"]["state"], sent[-1]["variables"]["reason"]) == ("ready", None) and len(sent) == 2
        assert (message(v)["paused"], message(v)["sim_ms"]) == (True, 140)
        # The end of the run, told while it stood: not paused, read or not.
        source.read_error = SourceError("unavailable", "UNAVAILABLE: gone")
        v.on_time(TimeInfo(140 * MS, True, False, True))
        assert message(v)["paused"] is False
        await v.close()
    asyncio.run(main())


def test_an_answer_from_before_a_command_does_not_say_paused_after_it(monkeypatch) -> None:
    advance = install_fake_clock(monkeypatch)

    async def main() -> None:
        v, source, _ = make()
        source.time = standing(100)
        v.on_synced()
        await v.refresh()
        assert message(v)["paused"] is True
        advance(variables_mod.STANDING_READ_S + 0.05)
        source.gate = asyncio.Event()
        reading = asyncio.create_task(v.refresh())
        await settle()
        assert len(source.reads) == 2
        v.unsettle()  # a step is passed on while the read is on its way
        source.gate.set()
        await reading
        assert message(v)["paused"] is False
        await v.refresh()  # asked after the command: it stands (the launcher has not taken the step yet)
        assert message(v)["paused"] is True and len(source.reads) == 3
        await v.close()
    asyncio.run(main())


def test_values_that_do_not_fit_one_answer_are_read_with_as_many_calls_as_it_takes(caplog) -> None:
    async def main() -> None:
        v, source, _ = make()
        cabin = PeerInfo("Cabin", "b", True, SCHEMA[:1], connection_id=1)
        v.on_peers([BODY, cabin], [])
        v.on_synced()
        both, cabin_only = [("Body", "throttle"), ("Cabin", "throttle")], [("Cabin", "throttle")]
        source.time = standing(100)
        source.values = {"Engine": sample(90, 9), "Body": body(90, 9), "Cabin": body(90, 4)}
        source.room = 2
        await v.refresh()
        # The call that did not fit is asked again in two halves. Each stands at 100: so do they all.
        m = message(v)
        assert m["peers"].keys() == {"Engine", "Body", "Cabin"} and (m["paused"], m["sim_ms"]) == (True, 100)
        assert source.reads == [["Engine", "Body", "Cabin"], ["Engine"], ["Body", "Cabin"]]
        # The next reads begin with calls of the size that fitted; a small watch is one call, and says paused.
        del source.reads[:]
        v.on_time(standing(100))
        await v.refresh()
        assert source.reads == [["Engine"], ["Body"], ["Cabin"]] and message(v)["paused"] is True
        v.unsettle()
        await v.refresh({"Cabin"})
        assert (message(v, cabin_only)["paused"], message(v)["paused"]) == (True, False)
        await v.refresh()
        assert message(v)["paused"] is True
        # Calls that give different times (it runs) are not of one moment.
        times = iter([running(110), running(120), running(130)])
        answer = source.read_snapshot

        async def moving(peers, timeout_s):
            source.time = next(times)
            return await answer(peers, timeout_s)
        source.read_snapshot = moving
        v.unsettle()
        await v.refresh()
        assert (message(v)["paused"], message(v)["sim_ms"]) == (False, 110)
        source.read_snapshot = answer
        # Other peers or variables: one call is tried again.
        source.room, source.time = None, standing(140)
        v.on_peers([cabin], [])
        del source.reads[:]
        await v.refresh()
        assert source.reads == [["Engine", "Body", "Cabin"]] and (message(v)["paused"], message(v)["sim_ms"]) == (True, 140)
        # A peer whose values no answer holds is left out and not asked for again; the others are read.
        source.room = 0
        source.values = {"Engine": sample(100, 10), "Body": None, "Cabin": None}
        source.time = standing(150)
        v.on_time(standing(150))
        del source.reads[:]
        await v.refresh()
        assert source.reads == [["Engine", "Body", "Cabin"], ["Engine"], ["Body", "Cabin"]]
        assert message(v)["peers"]["Engine"]["sample_ms"] == 90 and message(v)["paused"] is False
        assert message(v, both)["paused"] is False  # their samples here are not what was read (none)
        v.unsettle()
        await v.refresh()
        assert source.reads[3:] == [["Body"], ["Cabin"]]
        assert [r.getMessage() for r in caplog.records if "Engine" in r.getMessage()] == [
            "the values of Engine do not fit one answer of the control server: they are not read"]
        # Until it is another process (or has other variables).
        source.room = None
        v.on_peers([PeerInfo("Engine", "a2", True, SCHEMA, connection_id=1)], [])
        del source.reads[:]
        v.unsettle()
        await v.refresh()
        assert source.reads == [["Engine", "Body", "Cabin"]]
        await v.close()
    asyncio.run(main())


def test_after_a_reconnection_gone_peers_are_dropped_and_open_operations_read_again() -> None:
    async def main() -> None:
        v, source, sent = make()
        v.on_peers([PeerInfo("Body", "b", True, SCHEMA[:1], connection_id=1)], [])
        v.on_synced()
        v.on_operations([OperationInfo(3, False, [TargetInfo("Engine", "queued")]),
                         OperationInfo(4, True, [TargetInfo("Engine", "applied", 0)])])
        v.on_lost("the control server ended the connection", False)
        # While it was away: the operation was applied, and Body left.
        source.operations[3] = OperationInfo(3, True, [TargetInfo("Engine", "applied", 50 * MS)])
        del sent[:]
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        v.on_synced()
        await settle()
        assert [p["name"] for p in v.summary()["peers"]] == ["Engine"]
        assert [(m["seq"], m["state"]) for m in sent if m["type"] == "operation"] == [(3, "applied")]
        # Changes were lost on the way: the peers are read again too.
        source.peers = [PeerInfo("Engine", "a", False, SCHEMA, connection_id=1), PeerInfo("Cabin", "c", True, SCHEMA[:1], connection_id=1)]
        v.on_dropped()
        assert v._reconciling is not None
        await v._reconciling
        assert [(p["name"], p["connected"]) for p in v.summary()["peers"]] == [("Engine", False), ("Cabin", True)]
        await v.close()
    asyncio.run(main())


def test_a_schema_that_changes_under_one_incarnation_drops_the_sample_read_with_the_old_one() -> None:
    async def main() -> None:
        v, source, _ = make()
        v.on_synced()
        v.on_samples({"Engine": sample(10, 1, rpm=7)})
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 7
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])  # the same schema again: the sample stays
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 7
        v.on_peers([PeerInfo("Engine", "a", True, [SCHEMA[1], SCHEMA[0], *SCHEMA[2:]], connection_id=1)], [])
        assert message(v)["peers"] == {}  # not the old values under the new names
        await v.close()
    asyncio.run(main())


# ---------------------------------------------------------------- the states


def test_states_at_the_end_of_a_run() -> None:
    async def main() -> None:
        # ready, then the run ends: ended, the values stay
        v, source, sent = make()
        v.on_samples({"Engine": sample(10, 1, rpm=5)})
        v.on_time(running(10))
        v.on_synced()
        await v.close()
        assert (v.state, v.reason, source.closed) == ("ended", None, True) and v.has_values
        assert message(v)["peers"]["Engine"]["values"]["rpm"] == 5 and message(v)["paused"] is False
        assert [m["variables"]["state"] for m in sent if m["type"] == "variables"] == ["ready", "ended"]
        # the connection ends while the launcher is stopping: the end, not a failure
        ending = [False]
        v, source, sent = make(ending=lambda: ending[0])
        v.on_synced()
        ending[0] = True
        v.on_lost("the control server ended the connection", False)
        assert (v.state, v.reason) == ("ended", None)
        await v.close()
        assert [m["variables"]["state"] for m in sent if m["type"] == "variables"] == ["ready", "ended"]
        # lost in the middle and never back: ended, and the reason says the values may be old
        v, source, sent = make()
        v.on_synced()
        v.on_lost("the control server at 127.0.0.1:1 cannot be reached", False)
        await v.close()
        assert v.state == "ended" and "may be older" in v.reason
        # never read at all
        v, source, sent = make()
        v.on_lost("the control server at 127.0.0.1:1 cannot be reached", False)
        assert (v.state, v.reason) == ("connecting", "the control server at 127.0.0.1:1 cannot be reached: "
                                                     "connecting again")
        await v.close()
        assert (v.state, v.reason) == ("failed", "the control server at 127.0.0.1:1 cannot be reached until the run "
                                                 "ended")
        # refused: failed, stays failed
        v, source, sent = make(secret="s3cr3t-token-of-the-run")
        v.on_lost("the control server refused this GUI server (UNAUTHENTICATED: bad s3cr3t-token-of-the-run)", True)
        assert v.state == "failed" and "s3cr3t" not in v.reason and "<token>" in v.reason
        await v.close()
        assert v.state == "failed" and "s3cr3t" not in json.dumps(sent)
        # the control server never started -> failed with cause
        sent = []
        v = Variables(1, sent.extend)
        await v.close()
        assert (v.state, v.reason) == ("failed", "the run ended before its control server started")
        # pre-address failure preserves primary end_reason
        sent = []
        v = Variables(1, sent.extend)
        await v.close(end_reason="the run ended before its control server started (check failed)")
        assert (v.state, v.reason) == ("failed", "the run ended before its control server started (check failed)")
    asyncio.run(main())


# ---------------------------------------------------------------- the schema's limits


def test_the_schema_is_kept_up_to_its_limits_and_the_rest_is_counted() -> None:
    async def main() -> None:
        v, source, sent = make(Limits(peers=2, variables=8, enum_items=2, name_chars=10, text_chars=5))
        odd = [dict(SCHEMA[0], name="x" * 11), dict(SCHEMA[0], name="dup"), dict(SCHEMA[0], name="dup"),
               dict(SCHEMA[2], name="many", enum=[("a", 0), ("b", 1), ("c", 2)]),
               dict(SCHEMA[0], name="long", unit="kilometres", description="d" * 9),
               dict(SCHEMA[0], name="nan", min=math.nan, max=math.inf), dict(SCHEMA[0], name="what", type="text")]
        v.on_peers([PeerInfo("Body", "b", True, odd, connection_id=1), PeerInfo("Third", "c", True, SCHEMA, connection_id=1)], [])
        s = v.summary()
        assert [p["name"] for p in s["peers"]] == ["Engine", "Body"] and s["peers_omitted"] == 1
        body = s["peers"][1]["variables"]
        assert [x["name"] for x in body] == ["dup", "long"]  # 6 of Engine and 2 here: the limit of 8
        assert body[1]["unit"] == "kilom..." and body[1]["description"] == "ddddd..."
        assert s["variables_omitted"] == len(SCHEMA) + len(odd) - 2
        # the values still fit the names that are kept (the source's order has the left-out ones too)
        v.on_synced()
        v.on_samples({"Body": ListSample("b", 0, 1, [1.0, 2.0, 3.0, 0, 5.0, 6.0, 7.0])})
        assert message(v)["peers"]["Body"]["values"] == {"dup": 2.0, "long": 5.0}
        # a sample that does not fit the schema is not taken
        v.on_samples({"Body": ListSample("b", 0, 2, [1.0]), "Engine": ListSample("other", 0, 1, [0] * 6)})
        assert message(v)["peers"].keys() == {"Body"}
        v.on_peers([], ["Body"])
        assert v.summary()["variables_omitted"] == len(SCHEMA) and "Body" not in message(v)["peers"]
        await v.close()
    asyncio.run(main())


def test_a_peer_that_is_another_process_now_loses_its_values(monkeypatch) -> None:
    monkeypatch.setattr(variables_mod, "TOLD_TOGETHER_S", 0.0)

    async def main() -> None:
        sent: list[dict] = []
        second_variables = asyncio.Event()

        def emit(messages: list[dict]) -> None:
            sent.extend(messages)
            if sum(1 for m in sent if m["type"] == "variables") >= 2:
                second_variables.set()

        v = Variables(7, emit)
        source = Scripted()
        v.connect(source)
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        v.on_synced()
        v.on_samples({"Engine": sample(10, 5)})
        v.on_peers([PeerInfo("Engine", "b", True, SCHEMA, connection_id=1)], [])
        assert message(v)["peers"] == {}
        v.on_samples({"Engine": ListSample("b", 0, 1, [1.0, 1, 0, True, 0, 0.0])})
        assert message(v)["peers"]["Engine"]["values"]["lamp"] is True
        # the changed peer is told once, a little later (peers come one by one)
        v.on_peers([PeerInfo("Engine", "b", False, SCHEMA, connection_id=1)], [])
        assert [m["type"] for m in sent] == ["variables"]
        await asyncio.wait_for(second_variables.wait(), timeout=2.0)
        assert [m["type"] for m in sent] == ["variables"] * 2 and sent[-1]["variables"]["peers"][0]["connected"] is False
        await v.close()
    asyncio.run(main())


# ---------------------------------------------------------------- watches


def test_a_watch_message_is_checked() -> None:
    limits = Limits(watch_variables=2)
    assert check_watch({"id": 3, "variables": "all"}, limits) == (3, None, 0.02)
    assert check_watch({"id": 0, "variables": [{"peer": "A", "name": "x"}, {"peer": "A", "name": "x"}],
                        "period_ms": 250}, limits) == (0, [("A", "x")], 0.25)
    for bad in ({"variables": "all"}, {"id": -1, "variables": "all"}, {"id": True, "variables": "all"},
                {"id": 1.5, "variables": "all"}, {"id": 2 ** 53 + 1, "variables": "all"}, {"id": 1},
                {"id": 1, "variables": "everything"}, {"id": 1, "variables": [{"peer": "A"}]},
                {"id": 1, "variables": [["A", "x"]]}, {"id": 1, "variables": {"A": "x"}},
                {"id": 1, "variables": "all", "period_ms": 19}, {"id": 1, "variables": "all", "period_ms": 60_001},
                {"id": 1, "variables": "all", "period_ms": 20.5}, {"id": 1, "variables": "all", "period_ms": True},
                {"id": 1, "variables": "all", "period_ms": 10 ** 400},
                {"id": 1, "variables": [{"peer": "A", "name": str(n)} for n in range(3)]}):
        with pytest.raises(Rejected) as e:
            check_watch(bad, limits)
        assert e.value.code == "invalid-watch" and "send" in str(e.value) or "at most" in str(e.value)


def test_the_stamp_of_a_watch_changes_only_with_what_it_shows() -> None:
    v, source, _ = make()
    v.on_peers([PeerInfo("Body", "b", True, SCHEMA[:1], connection_id=1)], [])
    v.on_synced()
    engine = Watch(1, [("Engine", "rpm"), ("Engine", "nothing"), ("Nobody", "x")], 0.02, 0.0, lambda w: None)
    assert engine.sent != v.stamp(engine)
    assert v.values_message(engine)["peers"] == {}
    assert engine.sent == v.stamp(engine)
    v.on_samples({"Body": ListSample("b", 0, 1, [1.0])})
    assert engine.sent == v.stamp(engine)  # another peer's sample
    v.on_samples({"Engine": sample(10, 1, rpm=7)})
    assert engine.sent != v.stamp(engine)
    assert v.values_message(engine)["peers"] == {
        "Engine": {
            "sample_ms": 10, "sample_ns": 10_000_000, "sample_connection_id": 0,
            "sample_seq": 1, "values": {"rpm": 7},
        },
    }
    v.on_time(running(20))
    assert engine.sent != v.stamp(engine)  # the time is in the message


def test_a_deferred_message_waits_once_and_is_made_when_it_is_sent() -> None:
    async def main() -> None:
        texts: list[str] = []
        state = {"n": 0}
        rendered = asyncio.Event()
        sent_two = asyncio.Event()

        class Item:
            size = 0

            def render(self):
                rendered.set()
                return None if state["n"] < 0 else json.dumps({"n": state["n"]})

        async def send(text: str) -> None:
            texts.append(text)
            if len(texts) >= 2:
                sent_two.set()
        hub = Hub(lambda session, from_seq: [{"type": "hello"}], limit=10)
        client = hub.client(send)
        item = Item()
        for n in range(1000):  # a screen that does not read: the values change a thousand times
            state["n"] = n
            client.put_deferred(item)
        assert len(client.items) == 1
        task = asyncio.create_task(hub.serve(client, None, None))
        await asyncio.wait_for(sent_two.wait(), timeout=2.0)
        assert texts == ['{"type":"hello"}', '{"n": 999}'] and not client.deferred
        # nothing for an item that has nothing to say any more
        state["n"] = -1
        rendered.clear()
        client.put_deferred(item)
        await asyncio.wait_for(rendered.wait(), timeout=2.0)
        await asyncio.sleep(0)
        assert len(texts) == 2 and not client.deferred
        # a queue that overflows with what cannot be dropped is sent again from the start; the deferred item is
        # not what overflows it, and is forgotten with the rest
        state["n"] = 5
        task.cancel()
        client.put_deferred(item)
        for _ in range(10):
            client.put(Outgoing({"type": "session", "session": {}}))
        assert len(client.items) == 11 and client.resyncs == 0
        client.put(Outgoing({"type": "session", "session": {}}))
        assert client.resyncs == 1 and not client.deferred
        client.put_deferred(item)  # nothing is taken until the resync is sent
        assert len(client.items) == 1
    asyncio.run(main())


# ---------------------------------------------------------------- writes


def ready():
    v, source, sent = make()
    v.on_synced()
    return v, source, sent


@pytest.mark.parametrize("value, expected", [
    ({"throttle": 50}, 50.0), ({"throttle": 0}, 0.0), ({"throttle": 100.0}, 100.0), ({"rpm": 1}, "not-writable"),
    ({"throttle": 100.5}, "invalid-field"), ({"throttle": -1}, "invalid-field"), ({"throttle": "50"}, "invalid-field"),
    ({"throttle": True}, "invalid-field"), ({"throttle": None}, "invalid-field"), ({"throttle": [1]}, "invalid-field"),
    ({"throttle": math.nan}, "invalid-field"), ({"throttle": math.inf}, "invalid-field"),
    ({"throttle": 10 ** 400}, "invalid-field"), ({"free": 10 ** 400}, "invalid-field"), ({"free": -1e308}, -1e308),
    ({"free": 1e308}, 1e308), ({"free": 10 ** 308}, 1e308), ({"free": -10 ** 308}, -1e308),
    ({"free": 10 ** 309}, "invalid-field"), ({"free": -10 ** 309}, "invalid-field"),
    ({"free": 2 ** 70}, float(2 ** 70)), ({"free": -math.inf}, "invalid-field"),
    ({"gear": 3}, 3), ({"gear": "D"}, "D"), ({"gear": 1}, "invalid-field"), ({"gear": "R"}, "invalid-field"),
    ({"gear": 3.0}, "invalid-field"), ({"gear": True}, "invalid-field"),
    ({"lamp": True}, True), ({"lamp": 1}, "invalid-field"), ({"lamp": "true"}, "invalid-field"),
    ({"count": 5}, 5), ({"count": -5.0}, -5), ({"count": 6}, "invalid-field"), ({"count": 1.5}, "invalid-field"),
    ({"count": 10 ** 30}, "invalid-field"), ({"count": True}, "invalid-field"), ({"count": 1e300}, "invalid-field"),
    ({"nothing": 1}, "unknown-variable"), ({}, "invalid-field"),
])
def test_a_write_is_checked_against_the_schema(value: dict, expected) -> None:
    v, _, _ = ready()
    try:
        writes, _targets, at_ns, late = v.check_write({"writes": {"Engine": value}, "targets": {"Engine": {"incarnation": "a", "connection_id": 1}}})
    except Rejected as e:
        assert e.code == expected, str(e)
        assert e.status == 400 and len(str(e)) < 400
        return
    assert writes == [("Engine", next(iter(value)), expected)] and type(writes[0][2]) is type(expected)
    assert (at_ns, late) == (None, "reject")


def test_the_rest_of_a_write_is_checked() -> None:
    v, _, _ = ready()
    ok = {"writes": {"Engine": {"throttle": 1}}, "targets": {"Engine": {"incarnation": "a", "connection_id": 1}}}
    assert v.check_write({**ok, "at_ms": 250, "late": "apply"})[2:] == (250 * MS, "apply")
    assert v.check_write({**ok, "at_ms": 10 ** 12})[2] == 10 ** 12 * MS
    for bad, code in (({}, "invalid-field"), ({"writes": []}, "invalid-field"), ({"writes": {}}, "invalid-field"),
                      ({"writes": {"Engine": {"throttle": 1}}}, "invalid-field"),
                      ({"writes": {"Engine": 1}, "targets": {"Engine": {"incarnation": "a", "connection_id": 1}}}, "invalid-field"),
                      ({**ok, "at_ms": -1}, "invalid-field"),
                      ({**ok, "at_ms": 1.5}, "invalid-field"), ({**ok, "at_ms": True}, "invalid-field"),
                      ({**ok, "at_ms": 10 ** 12 + 1}, "invalid-field"), ({**ok, "late": "apply_next"}, "invalid-field"),
                      ({**ok, "late": None}, "invalid-field"), ({**ok, "at": 5}, "invalid-field"),
                      ({"writes": {"Nobody": {"x": 1}}, "targets": {"Nobody": {"incarnation": "n", "connection_id": 1}}}, "unknown-variable"),
                      ({"writes": {"Engine": {f"v{n}": 1 for n in range(257)}}, "targets": {"Engine": {"incarnation": "a", "connection_id": 1}}}, "invalid-field")):
        with pytest.raises(Rejected) as e:
            v.check_write(bad)
        assert e.value.code == code, bad
    v.on_lost("lost", False)
    with pytest.raises(Rejected) as e:
        v.check_write(ok)
    assert (e.value.status, e.value.code) == (409, "variables-not-ready") and "lost" in str(e.value)


def test_writes_go_to_the_source_in_the_order_asked_and_fail_with_a_reason() -> None:
    async def main() -> None:
        v, source, sent = ready()
        source.write_gate = asyncio.Event()
        calls = [asyncio.create_task(v.write([("Engine", "throttle", float(n))], None, "reject", targets={"Engine": ("a", 1)})) for n in range(5)]
        await settle()
        source.write_gate.set()
        assert await asyncio.gather(*calls) == [1, 2, 3, 4, 5]
        assert [w[0][0][2] for w in source.written] == [0.0, 1.0, 2.0, 3.0, 4.0]
        # each is told as sent when registered, and is queued before write() returns
        ops = [m for m in sent if m["type"] == "operation"]
        sent_ops = [m for m in ops if m["state"] == "sent"]
        queued_ops = [m for m in ops if m["state"] == "queued"]
        assert [(m["seq"], m["done"]) for m in sent_ops] == [(n, False) for n in range(1, 6)]
        assert [(m["seq"], m["done"]) for m in queued_ops] == [(n, False) for n in range(1, 6)]
        assert sent_ops[0]["peers"] == {"Engine": {"state": "sent", "applied_at_ms": None, "late": False, "reason": None,
                                                   "applied_writes": None, "failed_write": None}}
        assert [v.operations[n]["state"] for n in range(1, 6)] == ["queued"] * 5
        unknown_calls = 0

        def _mark_unknown() -> None:
            nonlocal unknown_calls
            unknown_calls += 1

        for kind, status, code, expect_unknown in (
            ("timeout", 504, "write-timeout", 1),
            ("refused", 400, "write-refused", 0),
            ("unsupported-server", 409, "launcher-unsupported", 0),
            ("unavailable", 502, "write-failed", 1),
        ):
            before_unknown = unknown_calls
            source.write_error = SourceError(kind, "X: why")
            with pytest.raises(Rejected) as e:
                await v.write(
                    [("Engine", "throttle", 1.0)],
                    None,
                    "reject",
                    targets={"Engine": ("a", 1)},
                    on_unknown_write=_mark_unknown,
                )
            assert (e.value.status, e.value.code, e.value.detail) == (status, code, None)
            assert unknown_calls - before_unknown == expect_unknown
        await v.close()
        with pytest.raises(Rejected) as e:
            await v.write([("Engine", "throttle", 1.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert e.value.code == "variables-not-ready"
    asyncio.run(main())


def test_writes_do_not_pile_up_behind_a_source_that_does_not_answer() -> None:
    async def main() -> None:
        v, source, _ = make(Limits(writes_waiting=3, write_timeout_s=0.2))
        v.on_synced()
        source.write_gate = asyncio.Event()
        calls = [asyncio.create_task(v.write([("Engine", "throttle", 1.0)], None, "reject", targets={"Engine": ("a", 1)})) for _ in range(6)]
        results = await asyncio.gather(*calls[3:], return_exceptions=True)  # the ones over the limit: at once
        assert [r.code for r in results] == ["write-busy"] * 3
        results = await asyncio.gather(*calls[1:3], return_exceptions=True)  # waited for their turn in vain
        assert [(r.status, r.code) for r in results] == [(503, "write-busy")] * 2
        # By the time calls[1:3] timed out on write_timeout_s=0.2, calls[0]'s own single absolute deadline
        # has also expired. Releasing source.write preserves known seq=1, issues 0 wait_queued RPCs (no
        # expired-deadline 1 ms resurrection), fails with 504 write-timeout, and releases FIFO locks cleanly.
        source.write_gate.set()
        with pytest.raises(Rejected) as first_exc:
            await calls[0]
        assert (first_exc.value.status, first_exc.value.code, first_exc.value.detail) == (
            504,
            "write-timeout",
            {"operation": 1, "state": "sent"},
        )
        assert source.wait_queued_calls == []
        assert v.operations[1]["state"] == "sent" and v.operations[1]["done"] is False
        # Late Watch notification still updates operation state without turning calls[0] into success.
        v.on_operations([op(1, True, ("Engine", "applied", 10 * MS))])
        assert v.operations[1]["state"] == "applied" and v.operations[1]["done"] is True
        # FIFO / slot locks are released: an immediate independent write succeeds with seq=2.
        assert await v.write([("Engine", "throttle", 2.0)], None, "reject", targets={"Engine": ("a", 1)}) == 2
        assert [seq for seq, _ in source.wait_queued_calls] == [2]
        await v.close()
    asyncio.run(main())


# ---------------------------------------------------------------- operations


def op(seq: int, done: bool, *targets) -> OperationInfo:
    return OperationInfo(seq, done, [TargetInfo(*t) for t in targets])


def test_operations_are_told_once_per_change_and_summed_up() -> None:
    v, source, sent = ready()
    del sent[:]
    v.on_operations([op(1, False, ("Engine", "sent"))])
    v.on_operations([op(1, False, ("Engine", "sent"))])  # the same again: not told twice
    v.on_operations([op(1, False, ("Engine", "queued"), ("Body", "sent"))])
    v.on_operations([op(1, False, ("Engine", "queued"), ("Body", "disconnected"))])
    v.on_operations([op(1, True, ("Engine", "applied", 30 * MS + 5, False, "", 2), ("Body", "applied", 40 * MS, True))])
    assert [m["state"] for m in sent] == ["sent", "sent", "queued", "applied"]
    assert sent[-1] == {"type": "operation", "run_id": "7", "seq": 1, "state": "applied", "done": True, "peers": {
        "Engine": {"state": "applied", "applied_at_ms": 30, "late": False, "reason": None, "applied_writes": 2,
                   "failed_write": None},
        "Body": {"state": "applied", "applied_at_ms": 40, "late": True, "reason": None, "applied_writes": None,
                 "failed_write": None}}}
    for seq, (targets, state) in enumerate(
        (((("A", "late"),), "late"), ((("A", "rejected", None, False, "the setter failed", 1, 1),), "rejected"),
         ((("A", "applied", 0), ("B", "invalid")), "mixed"), ((("A", "busy"), ("B", "busy")), "busy"),
         ((), "unknown")),
        start=9,
    ):
        v.on_operations([op(seq, True, *targets)])
        assert sent[-1]["state"] == state
        if state == "rejected":  # the counts pass through as they came
            assert (sent[-1]["peers"]["A"]["applied_writes"], sent[-1]["peers"]["A"]["failed_write"]) == (1, 1)
    assert v.summary()["operations"] == [{k: x for k, x in m.items() if k not in ("type", "run_id")}
                                         for m in sent[3:]]


def test_operations_are_kept_up_to_a_limit_open_ones_last_and_get_their_end_with_the_run() -> None:
    async def main() -> None:
        v, source, sent = make(Limits(operations=4, operations_in_summary=2))
        v.on_synced()
        v.on_operations([op(1, False, ("Engine", "queued")), op(2, True, ("Engine", "applied", 0)),
                         op(3, True, ("Engine", "applied", 0)), op(4, False, ("Engine", "sent"), ("Body", "applied", 0)),
                         op(5, True, ("Engine", "late")), op(6, True, ("Engine", "late"))])
        assert list(v.operations) == [1, 4, 5, 6]  # the done ones went first
        # the summary: the open ones and the last two; 2 and 3 are not kept, so it is whole from 4 on
        summary = v.summary()
        assert [o["seq"] for o in summary["operations"]] == [1, 4, 5, 6]
        assert (summary["operations_from_seq"], summary["operations_open_omitted"]) == (4, 0)
        # changes were lost on the way: the open ones are read again
        source.operations[1] = op(1, True, ("Engine", "applied", 10 * MS))
        del sent[:]
        v.on_dropped()
        await settle()
        op_msgs = [m for m in sent if m["type"] == "operation"]
        var_msgs = [m for m in sent if m["type"] == "variables"]
        assert [(m["seq"], m["state"]) for m in op_msgs] == [(1, "applied")]
        assert var_msgs and var_msgs[-1]["variables"]["initial"]["state"] == "failed"
        assert var_msgs[-1]["variables"]["initial"]["code"] == "connection-changed"
        # the run ends: what is still open will not get a result
        del sent[:]
        await v.close()
        assert sent[0] == {"type": "operation", "run_id": "7", "seq": 4, "state": "mixed", "done": True, "peers": {
            "Engine": {"state": "unknown", "applied_at_ms": None, "late": False,
                       "reason": "the run ended before the result came", "applied_writes": None, "failed_write": None},
            "Body": {"state": "applied", "applied_at_ms": 0, "late": False, "reason": None, "applied_writes": None,
                     "failed_write": None}}}
        assert sent[1]["type"] == "variables" and len(sent) == 2
    asyncio.run(main())


def test_the_summary_has_every_open_operation_and_says_from_which_number_on_it_is_whole() -> None:
    v, source, sent = make()  # 256 kept, the last 32 in the summary
    v.on_synced()
    assert v.summary()["operations"] == [] and v.summary()["operations_from_seq"] == 0
    # a write made while it stands still stays open, and 39 more are made and applied after it
    v.on_operations([op(3, False, ("Engine", "queued"))])
    v.on_operations([op(n, True, ("Engine", "applied", 0)) for n in range(4, 43)])
    summary = v.summary()
    assert [o["seq"] for o in summary["operations"]] == [3, *range(11, 43)]
    assert (summary["operations_from_seq"], summary["operations_open_omitted"]) == (11, 0)
    # once it is done it is one of the old ones: not listed, and below the number
    v.on_operations([op(3, True, ("Engine", "applied", 0))])
    summary = v.summary()
    assert [o["seq"] for o in summary["operations"]] == list(range(11, 43))
    assert summary["operations_from_seq"] == 11
    # an open one with a low number that is first seen late is listed too
    v.on_operations([op(2, False, ("Engine", "queued")), op(43, False, ("Engine", "sent"))])
    summary = v.summary()
    assert [o["seq"] for o in summary["operations"]] == [*range(13, 43), 2, 43]
    assert (summary["operations_from_seq"], summary["operations_open_omitted"]) == (13, 0)
    # with 300 more open ones only open ones are kept, and the oldest 46 of them not any more: the summary
    # says so, and is whole only from the number after them
    v.on_operations([op(n, False, ("Engine", "queued")) for n in range(100, 400)])
    summary = v.summary()
    assert [o["seq"] for o in summary["operations"]] == list(range(144, 400))
    assert (summary["operations_from_seq"], summary["operations_open_omitted"]) == (144, 46)


def test_a_write_taken_while_the_run_ends_gets_its_end() -> None:
    async def main() -> None:
        v, source, sent = ready()
        source.write_gate = asyncio.Event()
        writing = asyncio.create_task(v.write([("Engine", "throttle", 1.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        closing = asyncio.create_task(v.close())
        await settle()
        del sent[:]
        source.write_gate.set()  # the source took it, but the run is over: no result will come
        assert await writing == 1
        await closing
        assert source.wait_queued_calls == []
        assert sent == [{"type": "operation", "run_id": "7", "seq": 1, "state": "unknown", "done": True, "peers": {
            "Engine": {"state": "unknown", "applied_at_ms": None, "late": False,
                       "reason": "the run ended before the result came", "applied_writes": None, "failed_write": None}}}]
        assert [o["seq"] for o in v.summary()["operations"]] == [1]

        # Multi-ECU write where one peer already reached FINAL before _closed flipped mid-source.write preserves FINAL.
        v2, source2, sent2 = make()
        v2.on_peers([PeerInfo("Body", "b", True, SCHEMA, connection_id=1)], [])
        v2.on_synced()
        source2.write_gate = asyncio.Event()
        recorded: list[dict | None] = []
        writing2 = asyncio.create_task(
            v2.write(
                [("Engine", "throttle", 12.0), ("Body", "throttle", 34.0)],
                None,
                "reject",
                on_wrote=lambda seq: recorded.append(v2.operations.get(seq)),
             targets={"Engine": ("a", 1), "Body": ("b", 1)},)
        )
        await settle()
        v2.on_operations([op(1, False, ("Engine", "applied", 10 * MS), ("Body", "sent"))])
        closing2 = asyncio.create_task(v2.close())
        await settle()
        del sent2[:]
        source2.write_gate.set()
        assert await writing2 == 1
        await closing2
        assert v2.operations[1]["state"] == "mixed" and v2.operations[1]["done"] is True
        assert v2.operations[1]["peers"]["Engine"]["state"] == "applied"
        assert v2.operations[1]["peers"]["Engine"]["applied_at_ms"] == 10
        assert v2.operations[1]["peers"]["Body"]["state"] == "unknown"
        assert recorded[0] is not None and recorded[0]["peers"]["Engine"]["state"] == "applied"
    asyncio.run(main())


def test_close_during_wait_queued_while_sent_rejects_502_and_operation_monotonicity_holds() -> None:
    async def main() -> None:
        # 1) close() cancelling in-flight wait_queued while still 'sent' & done=False MUST raise 502 write-failed
        #    (never return HTTP 200 on self._closed while unconfirmed).
        v, source, sent = make(Limits(operations=2, write_timeout_s=1.0))
        v.on_peers([PeerInfo("Body", "b", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        gate1 = source.wait_queued_gates[1] = asyncio.Event()
        source.wait_queued_errors[1] = SourceError("unavailable", "CANCELLED: channel closed")
        close_gate = asyncio.Event()
        orig_close = source.close

        async def slow_close() -> None:
            gate1.set()
            await close_gate.wait()
            await orig_close()

        source.close = slow_close  # type: ignore[method-assign]
        in_flight = asyncio.create_task(v.write([("Engine", "throttle", 15.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        assert v.operations[1]["state"] == "sent" and v.operations[1]["done"] is False
        closing = asyncio.create_task(v.close())
        with pytest.raises(Rejected) as exc_close:
            await in_flight
        assert (exc_close.value.status, exc_close.value.code, exc_close.value.detail) == (
            502,
            "write-failed",
            {"operation": 1, "state": "sent"},
        )
        close_gate.set()
        await closing
        assert v.operations[1]["state"] == "unknown" and v.operations[1]["done"] is True

        # 2) Watch advancing operation to 'queued' (done=False) before wait_queued fails DOES confirm queue arrival.
        v2, source2, sent2 = make(Limits(operations=2, write_timeout_s=1.0))
        v2.on_peers([PeerInfo("Body", "b", True, SCHEMA, connection_id=1)], [])
        v2.on_synced()
        gate_q = source2.wait_queued_gates[1] = asyncio.Event()
        source2.wait_queued_errors[1] = SourceError("unavailable", "UNAVAILABLE: transient drop")
        queued_race = asyncio.create_task(v2.write([("Engine", "throttle", 20.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        v2.on_operations([op(1, False, ("Engine", "queued"))])
        gate_q.set()
        assert await queued_race == 1
        assert v2.operations[1]["state"] == "queued" and v2.operations[1]["done"] is False

        # 3) Monotonicity: queued -> sent rewind is ignored; multi-peer FINAL -> queued is preserved;
        #    evicted done=True operation is never resurrected.
        del sent2[:]
        v2.on_operations([op(1, False, ("Engine", "sent"))])
        assert sent2 == [] and v2.operations[1]["state"] == "queued"

        v2.on_operations([op(2, False, ("Engine", "applied", 10 * MS), ("Body", "sent"))])
        assert v2.operations[2]["state"] == "sent" and v2.operations[2]["peers"]["Engine"]["state"] == "applied"
        v2.on_operations([op(2, False, ("Engine", "queued"), ("Body", "queued"))])
        assert v2.operations[2]["state"] == "queued"
        assert v2.operations[2]["peers"]["Engine"]["state"] == "applied"
        assert v2.operations[2]["peers"]["Body"]["state"] == "queued"
        v2.on_operations([op(2, False, ("Engine", "sent"), ("Body", "applied", 20 * MS))])
        assert v2.operations[2]["done"] is True and v2.operations[2]["state"] == "applied"

        # Evict done=True op 2 by completing ops 1, 3, 4 (Limits.operations == 2), then send stale queued for op 2.
        v2.on_operations([
            op(1, True, ("Engine", "applied", 10 * MS)),
            op(3, True, ("Engine", "applied", 30 * MS)),
            op(4, True, ("Engine", "applied", 40 * MS)),
        ])
        assert 2 not in v2.operations
        del sent2[:]
        v2.on_operations([op(2, False, ("Engine", "queued"))])
        assert 2 not in v2.operations and sent2 == []
        await v2.close()
    asyncio.run(main())


def test_wait_queued_runs_in_parallel_without_blocking_other_ecus_and_classifies_failures() -> None:
    async def main() -> None:
        v, source, sent = make(Limits(write_timeout_s=0.15))
        v.on_peers([PeerInfo("Body", "b", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        # Operation 1 to Engine hangs in wait_queued; operation 2 to Body registers FIFO seq=2 and finishes at once.
        source.wait_queued_gates[1] = asyncio.Event()
        slow_engine = asyncio.create_task(v.write([("Engine", "throttle", 10.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        assert not slow_engine.done()
        fast_body = await v.write([("Body", "throttle", 20.0)], None, "reject", targets={"Body": ("b", 1)})
        assert fast_body == 2
        assert v.operations[2]["state"] == "queued"

        # Slow operation 1 times out in wait_queued -> 504 write-timeout with detail {operation: 1, state: "sent"}.
        with pytest.raises(Rejected) as exc:
            await slow_engine
        assert (exc.value.status, exc.value.code, exc.value.detail) == (
            504,
            "write-timeout",
            {"operation": 1, "state": "sent"},
        )

        # Disconnect/error in wait_queued while unsettled -> 502 write-failed (never 503 write-busy).
        source.wait_queued_errors[3] = SourceError("unavailable", "UNAVAILABLE: channel closed")
        with pytest.raises(Rejected) as exc2:
            await v.write([("Engine", "throttle", 30.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert (exc2.value.status, exc2.value.code, exc2.value.detail) == (
            502,
            "write-failed",
            {"operation": 3, "state": "sent"},
        )

        # Forgotten operation (None) while unsettled -> 502 write-failed with detail.
        source.wait_queued_answers[4] = None
        with pytest.raises(Rejected) as exc3:
            await v.write([("Engine", "throttle", 40.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert (exc3.value.status, exc3.value.code, exc3.value.detail) == (
            502,
            "write-failed",
            {"operation": 4, "state": "sent"},
        )

        # Disconnect in wait_queued AFTER Watch already settled seq=5 as done=True -> returns seq=5 (HTTP 200).
        gate5 = source.wait_queued_gates[5] = asyncio.Event()
        source.wait_queued_errors[5] = SourceError("unavailable", "UNAVAILABLE: stream ended")
        settled_race = asyncio.create_task(v.write([("Engine", "throttle", 50.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        v.on_operations([op(5, True, ("Engine", "applied", 0))])
        gate5.set()
        assert await settled_race == 5
        assert v.operations[5]["done"] is True and v.operations[5]["state"] == "applied"

        # Monotonicity guard: stale queued/sent updates (or late callbacks after close) never rewind done=True.
        before_count = len(sent)
        v.on_operations([op(5, False, ("Engine", "queued")), op(5, False, ("Engine", "sent"))])
        assert len(sent) == before_count
        assert v.operations[5]["done"] is True and v.operations[5]["state"] == "applied"

        await v.close()
        closed_count = len(sent)
        v.on_operations([op(99, False, ("Engine", "queued"))])
        assert len(sent) == closed_count
        assert 99 not in v.operations
    asyncio.run(main())


def test_open_operations_that_had_to_be_forgotten_still_get_their_end() -> None:
    async def main() -> None:
        v, source, sent = make(Limits(operations=2))
        v.on_synced()
        v.on_operations([op(n, False, ("Engine", "queued")) for n in (1, 2, 3, 4)])  # all open: 1 and 2 go
        assert list(v.operations) == [3, 4]
        summary = v.summary()  # it says that open ones are missing, and is whole only from 3 on
        assert (summary["operations_from_seq"], summary["operations_open_omitted"]) == (3, 2)
        v.on_operations([op(1, True, ("Engine", "applied", 0))])  # one of the forgotten ends by itself
        del sent[:]
        await v.close()
        ends = [m for m in sent if m["type"] == "operation"]
        assert [(m["seq"], m["state"], m["done"]) for m in ends] == [(3, "unknown", True), (4, "unknown", True),
                                                                      (2, "unknown", True)]
        assert ends[-1]["peers"] == {}
    asyncio.run(main())


def test_on_synced_promotes_general_ready_while_initial_waits_for_start_catalog(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import vehicle_sil_gui.variables as variables_mod
    from vehicle_sil_gui.source import StartCatalogInfo, StartCatalogRow

    assert not hasattr(variables_mod, "INITIAL_PEERS_GRACE_S")
    assert not hasattr(Variables, "on_run_active")
    assert not hasattr(Variables, "_enter_ready")
    monkeypatch.setattr(variables_mod, "TOLD_TOGETHER_S", 10.0)

    async def main() -> None:
        sent: list[dict] = []
        v = Variables(7, sent.extend)
        v.set_final_read_peers_hint(2)
        src = Scripted()
        v.connect(src)

        # General summary.state becomes ready immediately on on_synced(), while initial stays pending.
        v.on_synced()
        assert v.state == "ready"
        assert sent[-1]["variables"]["initial"] == {"state": "pending"}

        # First peer arrives while StartCatalog has not yet arrived -> debounced by TOLD_TOGETHER_S.
        v.on_peers([PeerInfo("Engine", "e1", True, SCHEMA, virtual_time=True, connection_id=1)], [])
        assert v._schema_timer is not None
        assert v.summary()["initial"] == {"state": "pending"}

        # StartCatalog arrives naming Engine + Body -> still pending until Body arrives.
        v.on_initial_catalog(StartCatalogInfo(rows=(
            StartCatalogRow("Engine", 1, ""),
            StartCatalogRow("Body", 2, ""),
        )))
        assert v.summary()["initial"] == {"state": "pending"}

        # Body arrives -> initial transitions to ready immediately, cancelling TOLD_TOGETHER_S!
        before = len(sent)
        v.on_peers([PeerInfo("Body", "b1", True, SCHEMA[:1], virtual_time=True, connection_id=2)], [])
        assert v._schema_timer is None
        assert len(sent) == before + 1
        assert sent[-1]["variables"]["initial"] == {"state": "ready"}
        assert [p["name"] for p in sent[-1]["variables"]["peers"]] == ["Engine", "Body"]
        assert [p["step0_eligible"] for p in sent[-1]["variables"]["peers"]] == [True, True]
        await v.close()

    asyncio.run(main())


def test_merge_snapshot_reads_settled_and_on_wake_transitions() -> None:
    """merge_snapshot_reads requires settled is not False; Variables.on_time wakes on paused transitions."""
    from vehicle_sil_gui.variables_state import merge_snapshot_reads

    t = TimeInfo(50 * MS, True, True, False)
    _, _, standing_true = merge_snapshot_reads([SnapshotInfo(t, {"Engine": None}, True, settled=True)])
    _, _, standing_none = merge_snapshot_reads([SnapshotInfo(t, {"Engine": None}, True, settled=None)])
    _, _, standing_false = merge_snapshot_reads([SnapshotInfo(t, {"Engine": None}, True, settled=False)])
    assert standing_true is True
    assert standing_none is True
    assert standing_false is False

    wakes = 0

    def on_wake() -> None:
        nonlocal wakes
        wakes += 1

    async def main() -> None:
        nonlocal wakes
        v = Variables("run-wake", lambda _msgs: None, on_wake=on_wake)
        src = Scripted()
        v.connect(src)
        # Before READY: paused time does not spuriously wake (on_synced wakes via variables message).
        v.on_time(TimeInfo(0, True, False, False))
        assert wakes == 0
        v.on_peers([PeerInfo("Engine", "1", True, SCHEMA, connection_id=1)], [])
        v.on_synced()
        assert v.state == "ready"

        # Duplicate paused time does not wake.
        v.on_time(TimeInfo(0, True, False, False))
        assert wakes == 0

        # Coalesced holding -> step 0 (running False -> True while still paused at 0) wakes.
        v.on_time(TimeInfo(0, True, True, False))
        assert wakes == 1

        # Running (paused=False) does not wake.
        v.on_time(TimeInfo(10 * MS, False, True, False))
        assert wakes == 1

        # Transition paused False -> True wakes.
        v.on_time(TimeInfo(50 * MS, True, True, False))
        assert wakes == 2

        # New paused now_ns wakes.
        v.on_time(TimeInfo(100 * MS, True, True, False))
        assert wakes == 3

        await v.close()

    asyncio.run(main())


def test_pre_start_hold_values_sets_holding_flag_and_post_step0_omits_it() -> None:
    """Pre-start hold (running=False, paused=True) emits holding=True on values; post-step-0 pause omits it."""
    from vehicle_sil_gui.contracts import WS_SERVER_MESSAGE_ADAPTER, WsValuesMessage
    from vehicle_sil_gui.variables_state import merge_snapshot_reads

    # Split snapshot reads mixing pre-start hold (running=False) and post-step-0 (running=True) at 0 ms are not standing.
    t_hold = TimeInfo(0, True, False, False)
    t_post0 = TimeInfo(0, True, True, False)
    _, _, mixed_standing = merge_snapshot_reads([
        SnapshotInfo(t_hold, {"Engine": None}, True, settled=True),
        SnapshotInfo(t_post0, {"Body": None}, True, settled=True),
    ])
    assert mixed_standing is False

    wakes = 0

    def on_wake() -> None:
        nonlocal wakes
        wakes += 1

    async def main() -> None:
        nonlocal wakes
        v = Variables("run-hold", lambda _msgs: None, on_wake=on_wake)
        src = Scripted()
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        # Pre-start hold: running=False, paused=True -> paused=True, holding=True, empty peers.
        src.time = t_hold
        v.on_time(t_hold)
        await v.refresh({"Engine"})
        watch = Watch(1, None, 0.02, 0.0, lambda _w: None)
        hold_msg = v.values_message(watch)
        assert hold_msg == {
            "type": "values",
            "watch_id": 1,
            "run_id": "run-hold",
            "sim_ms": 0,
            "sim_ns": 0,
            "time_epoch": 0,
            "paused": True,
            "holding": True,
            "peers": {},
        }
        WsValuesMessage.model_validate(hold_msg)
        WS_SERVER_MESSAGE_ADAPTER.validate_python(hold_msg)
        assert v.stamp(watch) == watch.sent

        # Transition running False -> True while still paused at 0 ms ends holding standstill and wakes immediately.
        wakes_before = wakes
        v.on_time(t_post0)
        assert wakes == wakes_before + 1
        assert v.stamp(watch) != watch.sent
        mid_msg = message(v)
        assert mid_msg["paused"] is False and "holding" not in mid_msg

        # Post-step-0 snapshot read: running=True, paused=True -> paused=True with holding omitted.
        src.time = t_post0
        src.values["Engine"] = sample(0, 1, rpm=800)
        await v.refresh({"Engine"})
        post_msg = v.values_message(watch)
        assert post_msg["paused"] is True
        assert post_msg["sim_ms"] == 0
        assert "holding" not in post_msg
        assert post_msg["peers"]["Engine"]["values"]["rpm"] == 800
        WsValuesMessage.model_validate(post_msg)
        WS_SERVER_MESSAGE_ADAPTER.validate_python(post_msg)

        await v.close()

    asyncio.run(main())


def test_write_before_dispatch_exception_releases_locks_and_preserves_fifo(monkeypatch) -> None:
    """An exception in `before_dispatch` aborts before `source.write`, releases locks, and preserves FIFO order."""
    advance = install_fake_clock(monkeypatch)

    class _AbortWrite(RuntimeError):
        pass

    async def main() -> None:
        v, source, sent = make(Limits(writes_waiting=2, write_timeout_s=5.0))
        v.on_synced()

        # 1. Exception in before_dispatch prevents source.write, skips on_wrote, and releases both locks.
        on_wrote_seqs: list[int] = []

        def _abort() -> None:
            raise _AbortWrite("aborted before dispatch")

        with pytest.raises(_AbortWrite):
            await v.write(
                [("Engine", "throttle", 15.0)],
                None,
                "reject",
                on_wrote=on_wrote_seqs.append,
                before_dispatch=_abort,
             targets={"Engine": ("a", 1)},)
        assert source.written == []
        assert on_wrote_seqs == []
        assert v.operations == {}
        assert not v._writing.locked()
        assert not v._write_slots.locked()
        assert [m for m in sent if m["type"] == "operation"] == []

        # 2. Normal write without before_dispatch succeeds immediately afterwards.
        seq_ok = await v.write([("Engine", "throttle", 20.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert seq_ok == 1
        assert [w[0][0][2] for w in source.written] == [20.0]
        assert not v._writing.locked()
        assert not v._write_slots.locked()

        # 3. FIFO ordering under _writing contention: 1st succeeds, 2nd aborts in before_dispatch after acquiring
        #    _writing, 3rd succeeds next without blocking or corruption.
        source.written.clear()
        source.write_gate = asyncio.Event()
        before_called = asyncio.Event()
        events: list[str] = []

        def _abort_second() -> None:
            events.append("second-before-dispatch")
            before_called.set()
            raise _AbortWrite("second aborted")

        t1 = asyncio.create_task(v.write([("Engine", "throttle", 30.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        # Waiters must stay within writes_waiting=2; hold slot 1 in t1 and slot 2 in t2, then verify t3 after t2 fails.
        t2 = asyncio.create_task(
            v.write([("Engine", "throttle", 40.0)], None, "reject", before_dispatch=_abort_second, targets={"Engine": ("a", 1)})
        )
        await settle()
        assert not before_called.is_set()
        source.write_gate.set()
        assert await t1 == 1
        with pytest.raises(_AbortWrite):
            await t2
        assert events == ["second-before-dispatch"]
        assert [w[0][0][2] for w in source.written] == [30.0]
        assert not v._writing.locked()
        assert not v._write_slots.locked()

        # Third write runs cleanly and receives next FIFO sequence number.
        source.write_gate = None
        seq_third = await v.write([("Engine", "throttle", 50.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert seq_third == 2
        assert [w[0][0][2] for w in source.written] == [30.0, 50.0]

        # 4. before_dispatch is NOT invoked when rejected earlier by _write_slots full, remaining <= 0, or on_lost.
        unexpected_calls: list[str] = []

        def _should_not_run() -> None:
            unexpected_calls.append("called")

        # 4a. _write_slots full -> 503 write-busy without calling before_dispatch
        await v._write_slots.acquire()
        await v._write_slots.acquire()
        try:
            with pytest.raises(Rejected) as exc_slots:
                await v.write([("Engine", "throttle", 55.0)], None, "reject", before_dispatch=_should_not_run, targets={"Engine": ("a", 1)})
            assert (exc_slots.value.status, exc_slots.value.code) == (503, "write-busy")
        finally:
            v._write_slots.release()
            v._write_slots.release()
        assert unexpected_calls == []

        # 4b. remaining <= 0 after _writing.acquire() -> 503 write-busy without calling before_dispatch
        await v._writing.acquire()
        t_exp = asyncio.create_task(
            v.write([("Engine", "throttle", 56.0)], None, "reject", before_dispatch=_should_not_run, timeout_s=1.0, targets={"Engine": ("a", 1)})
        )
        await settle()
        advance(2.0)
        v._writing.release()
        with pytest.raises(Rejected) as exc_exp:
            await t_exp
        assert (exc_exp.value.status, exc_exp.value.code) == (503, "write-busy")
        assert unexpected_calls == []

        # 4c. on_lost while waiting -> 409 variables-not-ready without calling before_dispatch
        await v._writing.acquire()
        t_lost = asyncio.create_task(
            v.write([("Engine", "throttle", 57.0)], None, "reject", before_dispatch=_should_not_run, targets={"Engine": ("a", 1)})
        )
        await settle()
        v.on_lost("connection dropped", False)
        v._writing.release()
        with pytest.raises(Rejected) as exc_lost:
            await t_lost
        assert (exc_lost.value.status, exc_lost.value.code) == (409, "variables-not-ready")
        assert unexpected_calls == []
        assert not v._writing.locked()
        assert not v._write_slots.locked()

        await v.close()

    asyncio.run(main())


def test_enum_item_name_length_limit_and_collision_handling() -> None:
    """G12: Enum item names up to 256 chars round-trip verbatim; >=257 chars and prefix collisions
    are excluded via the same `limits.name_chars` / `schema_limit_hit` mechanism without truncation."""
    import yaml
    from vehicle_sil_gui.recording import Recording
    from vehicle_sil_gui.variables_state import _Peer, apply_peer_schema, normalize_variable, peer_schema_complete

    name_255 = "a" * 255
    name_256 = "b" * 256
    prefix_255_a = "c" * 255 + "A"
    prefix_255_b = "c" * 255 + "B"
    prefix_256_1 = "d" * 256 + "1"
    prefix_256_2 = "d" * 256 + "2"
    exact_256 = "e" * 256
    over_257 = "e" * 256 + "X"

    # 1. 255-char and 256-char enum item names round-trip across schema, write, record, and YAML reload
    #    (even when text_chars < name_chars: enum item names use name_chars, never cut by text_chars).
    limits = Limits(name_chars=256, text_chars=16)
    schema_ok = [
        {"name": "mode_255", "type": "enum", "role": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "d" * 40, "enum": [(name_255, 0), ("OFF", 1)]},
        {"name": "mode_256", "type": "enum", "role": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "", "enum": [(name_256, 0), (prefix_255_a, 1), (prefix_255_b, 2)]},
    ]
    v_ok, _, _ = make(limits)
    v_ok.on_peers([PeerInfo("Engine", "e1", True, schema_ok, has_agent=True, virtual_time=True, connection_id=1)], [])
    v_ok.on_synced()
    s_ok = v_ok.summary()
    assert s_ok["variables_omitted"] == 0
    assert peer_schema_complete(v_ok.peers["Engine"]) is True
    by_name = {var["name"]: var for var in s_ok["peers"][0]["variables"]}
    assert by_name["mode_255"]["enum"] == [{"name": name_255, "value": 0}, {"name": "OFF", "value": 1}]
    assert by_name["mode_255"]["description"] == "d" * 16 + "..."
    assert by_name["mode_256"]["enum"] == [
        {"name": name_256, "value": 0},
        {"name": prefix_255_a, "value": 1},
        {"name": prefix_255_b, "value": 2},
    ]

    # Write by name and by integer value, record, and reload YAML
    t_e1 = {"Engine": {"incarnation": "e1", "connection_id": 1}}
    w1, _, _, _ = v_ok.check_write({"writes": {"Engine": {"mode_255": name_255, "mode_256": name_256}}, "targets": t_e1})
    w2, _, _, _ = v_ok.check_write({"writes": {"Engine": {"mode_255": 0, "mode_256": 2}}, "targets": t_e1})
    assert w1 == [("Engine", "mode_255", name_255), ("Engine", "mode_256", name_256)]
    assert w2 == [("Engine", "mode_255", 0), ("Engine", "mode_256", 2)]
    with pytest.raises(Rejected) as bad_write:
        v_ok.check_write({"writes": {"Engine": {"mode_256": name_256 + "..."}}, "targets": t_e1})
    assert (bad_write.value.status, bad_write.value.code) == (400, "invalid-field")

    rec = Recording()
    rec.wrote(1, w1, {"seq": 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 0}}})
    rec.wrote(2, w2, {"seq": 2, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 10}}})
    enums = {("Engine", n): entry["enum"] for n, entry in v_ok.peers["Engine"].index.items() if entry.get("enum")}
    out = rec.to_json("1", "sim.yaml", "ended", enums)
    assert (out["writes"], out["omitted"], out["steps"]) == (4, 0, 2)
    doc = yaml.safe_load(out["yaml"])
    assert doc["steps"] == [
        {"at_ms": 0, "set": {"Engine.mode_255": name_255, "Engine.mode_256": name_256}},
        {"after_ms": 10, "set": {"Engine.mode_255": name_255, "Engine.mode_256": prefix_255_b}},
    ]

    # 2. 257-char item name and prefix collisions excluded via the exact same schema_limit_hit mechanism
    over_cases = [
        ("single_257", [("x" * 257, 0), ("OK", 1)]),
        ("two_257_same_prefix", [(prefix_256_1, 0), (prefix_256_2, 1)]),
        ("256_and_257_same_prefix", [(exact_256, 0), (over_257, 1)]),
    ]
    for case_name, items in over_cases:
        var_over = {"name": f"enum_{case_name}", "type": "enum", "role": "input", "unit": "",
                    "min": None, "max": None, "step": None, "description": "", "enum": items}
        var_good = {"name": "keep_me", "type": "real", "role": "input", "unit": "",
                    "min": None, "max": None, "step": None, "description": "", "enum": []}
        assert normalize_variable(var_over, Limits()) is None, case_name

        peer = _Peer("Body")
        apply_peer_schema(peer, [var_over, var_good], room=10, limits=Limits())
        assert peer.schema_limit_hit is True and peer.schema_invalid is False, case_name
        assert peer_schema_complete(peer) is False, case_name
        assert [v["name"] for v in peer.variables] == ["keep_me"], case_name
        assert peer.slots[0] is None and peer.types == ["enum", "real"], case_name

        v_over, _, _ = make(Limits())
        v_over.on_peers([PeerInfo("Body", "b1", True, [var_over, var_good], connection_id=1)], [])
        v_over.on_synced()
        assert v_over.summary()["variables_omitted"] == 1, case_name
        # Sample decoding stays slot-aligned for sibling variables
        v_over.on_samples({"Body": ListSample("b1", 0, 1, [0, 12.5])})
        assert message(v_over)["peers"]["Body"]["values"] == {"keep_me": 12.5}
        # Cannot write by full 257-char name, 256-char prefix, truncated `...` name, or integer value
        for candidate in (items[0][0], items[0][0][:256], items[0][0][:256] + "...", 0):
            with pytest.raises(Rejected) as rej:
                v_over.check_write({"writes": {"Body": {f"enum_{case_name}": candidate}}, "targets": {"Body": {"incarnation": "b1", "connection_id": 1}}})
            assert (rej.value.status, rej.value.code) == (400, "unknown-variable"), (case_name, candidate)

    # 3. Malformed enum item marks schema_invalid (not schema_limit_hit)
    bad_peer = _Peer("Bad")
    apply_peer_schema(
        bad_peer,
        [{"name": "broken", "type": "enum", "role": "input", "enum": [(123, 0)]}],
        room=10,
        limits=Limits(),
    )
    assert bad_peer.schema_invalid is True and bad_peer.schema_limit_hit is False
    assert bad_peer.variables == []


def test_real_numeric_validation_ieee754_parity_and_overflow() -> None:
    """G09: Equivalent integer and scientific notations validate identically for `real` targets,
    matching IEEE-754 double / JSON boundaries cleanly without uncaught OverflowError; `integer` rules unchanged."""
    import sys
    from vehicle_sil_gui.variables_ops import check_value
    from vehicle_sil_gui.variables_state import finite_float_or_none, finite_or_none, normalize_variable

    fmax = sys.float_info.max
    fmax_int = int(fmax)  # 2**1024 - 2**971
    overflow_threshold = 2 ** 1024 - (2 ** 971 // 2)  # 2**1024 - 2**970: exact tie-to-even -> inf
    free_real = {"name": "free", "type": "real", "min": None, "max": None}
    bounded_fmax = {"name": "bounded", "type": "real", "min": -fmax, "max": fmax}
    bounded_100 = {"name": "throttle", "type": "real", "min": 0.0, "max": 100.0}
    int_var = {"name": "count", "type": "integer", "min": None, "max": None}

    # 1. Exact equivalence between integer notation and scientific notation
    for raw_int, raw_float, expected in (
        (10 ** 308, 1e308, 1e308),
        (-(10 ** 308), -1e308, -1e308),
        (fmax_int, fmax, fmax),
        (-fmax_int, -fmax, -fmax),
        (int("17976931348623158" + "0" * 292), 1.7976931348623158e308, fmax),
        (-int("17976931348623158" + "0" * 292), -1.7976931348623158e308, -fmax),
        (overflow_threshold - 1, fmax, fmax),
        (-(overflow_threshold - 1), -fmax, -fmax),
    ):
        got_int = check_value("Engine", free_real, raw_int, {})
        got_float = check_value("Engine", free_real, raw_float, {})
        assert type(got_int) is float and got_int == expected
        assert got_int == got_float

    # 2. Overflow and non-finite rejected cleanly with 400 invalid-field (never OverflowError)
    for bad in (
        overflow_threshold,
        -overflow_threshold,
        2 ** 1024,
        -(2 ** 1024),
        10 ** 309,
        -(10 ** 309),
        10 ** 400,
        -(10 ** 400),
        float("1.7976931348623159e308"),
        float("-1.7976931348623159e308"),
        math.nan,
        math.inf,
        -math.inf,
    ):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", free_real, bad, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field"), repr(bad)[:40]

    # 3. Bounded `real` parity: integer and scientific literals rounding to the same double validate identically,
    #    matching C++ Agent::check
    bounded_max_1e23 = {"name": "r23_hi", "type": "real", "min": 0.0, "max": 1e23}
    bounded_min_neg_1e23 = {"name": "r23_lo", "type": "real", "min": -1e23, "max": 0.0}
    bounded_min_1e308 = {"name": "r308_lo", "type": "real", "min": 1e308, "max": None}
    bounded_max_neg_1e308 = {"name": "r308_hi", "type": "real", "min": None, "max": -1e308}
    for entry, sci, iv, expected in (
        (bounded_max_1e23, 1e23, 10 ** 23, 1e23),
        (bounded_min_neg_1e23, -1e23, -(10 ** 23), -1e23),
        (bounded_min_1e308, 1e308, 10 ** 308, 1e308),
        (bounded_max_neg_1e308, -1e308, -(10 ** 308), -1e308),
        (bounded_fmax, 1.7976931348623158e308, 17976931348623158 * 10 ** 292, fmax),
        (bounded_fmax, -1.7976931348623158e308, -(17976931348623158 * 10 ** 292), -fmax),
        (bounded_fmax, fmax, fmax_int, fmax),
        (bounded_fmax, -fmax, -fmax_int, -fmax),
    ):
        assert check_value("Engine", entry, sci, {}) == expected
        assert check_value("Engine", entry, iv, {}) == expected
    for out_of_bound in (overflow_threshold, -overflow_threshold):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", bounded_fmax, out_of_bound, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field")
    for entry, too_far in (
        (bounded_max_1e23, 11 * 10 ** 22),
        (bounded_min_neg_1e23, -(11 * 10 ** 22)),
        (bounded_100, 10 ** 308),
        (bounded_100, 10 ** 400),
    ):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", entry, too_far, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field")
    # Direct Python call with >4300-digit integer must raise Rejected (not ValueError from repr)
    for huge_int in (10 ** 5000, -(10 ** 5000)):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", free_real, huge_int, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field")
        assert "-bit integer>" in str(exc.value)

    # 4. Shared helpers handle huge ints without raising OverflowError
    assert finite_or_none(10 ** 308) == 10 ** 308
    assert finite_or_none(-(10 ** 308)) == -(10 ** 308)
    assert finite_or_none(overflow_threshold - 1) == overflow_threshold - 1
    assert finite_or_none(overflow_threshold) is None
    assert finite_or_none(-overflow_threshold) is None
    assert finite_or_none(10 ** 400) is None
    assert finite_or_none(math.nan) is None
    assert finite_or_none(math.inf) is None
    assert finite_or_none(True) is None
    assert finite_float_or_none(10 ** 308) == 1e308
    assert finite_float_or_none(overflow_threshold) is None
    norm = normalize_variable(
        {"name": "x", "type": "real", "role": "input", "min": -(10 ** 400), "max": 10 ** 400, "step": 10 ** 400},
        Limits(),
    )
    assert norm is not None and (norm["min"], norm["max"], norm["step"]) == (None, None, None)

    # 5. Integer target rules and exact int64 range checks above 2**53 are completely unchanged
    assert check_value("Engine", int_var, -(2 ** 63), {}) == -(2 ** 63)
    assert check_value("Engine", int_var, 2 ** 63 - 1, {}) == 2 ** 63 - 1
    assert check_value("Engine", int_var, 5.0, {}) == 5
    bounded_int_exact = {"name": "exact_int", "type": "integer", "min": -(2 ** 53), "max": 2 ** 53}
    assert check_value("Engine", bounded_int_exact, 2 ** 53, {}) == 2 ** 53
    assert check_value("Engine", bounded_int_exact, -(2 ** 53), {}) == -(2 ** 53)
    for out_int in (2 ** 53 + 1, -(2 ** 53) - 1):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", bounded_int_exact, out_int, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field"), out_int
    for bad_int in (10 ** 308, -(10 ** 308), 10 ** 5000, 2 ** 63, -(2 ** 63) - 1, 1e308, 1.5, float(2 ** 53 + 2)):
        with pytest.raises(Rejected) as exc:
            check_value("Engine", int_var, bad_int, {})
        assert (exc.value.status, exc.value.code) == (400, "invalid-field"), bad_int


def test_a5_absolute_deadline_recovery_close_cancel_and_late_notifications(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Single absolute deadline enforcement across Variables.write / wait_operation_done / read_snapshot_for_api:
    no expired-deadline resurrection, 0 post-deadline wait_queued RPCs, late notifications record without
    creating false success, close/cancel paths never lock out subsequent valid writes."""
    from vehicle_sil_gui.recording import Recording

    async def main() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [100.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        # 1. Clock advances past deadline right after source.write returns seq=1:
        #    -> 504 write-timeout carrying seq=1, 0 wait_queued RPCs, late notification records, next write -> seq=2.
        rec = Recording()
        sent: list[dict] = []

        def emit(messages: list[dict]) -> None:
            sent.extend(messages)
            for msg in messages:
                if msg.get("type") == "operation":
                    rec.on_operation(msg)

        source = Scripted()
        v = Variables("7", emit, limits=Limits(write_timeout_s=5.0, read_timeout_s=2.0))
        v.connect(source)
        v.on_peers([PeerInfo("Engine", "a", True, SCHEMA, connection_id=1)], [])
        v.on_synced()

        orig_write = source.write

        async def write_advancing_clock(writes, at_ns, late, timeout_s, *, targets=None):
            seq = await orig_write(writes, at_ns, late, timeout_s, targets=targets)
            if seq == 1:
                fake_now[0] += 60.0
            return seq

        source.write = write_advancing_clock  # type: ignore[method-assign]
        with pytest.raises(Rejected) as exc1:
            await v.write(
                [("Engine", "throttle", 10.0)],
                9 * MS,
                "reject",
                on_wrote=lambda seq: rec.wrote(seq, [("Engine", "throttle", 10.0)], v.operations.get(seq), 9),
             targets={"Engine": ("a", 1)},)
        assert (exc1.value.status, exc1.value.code, exc1.value.detail) == (
            504,
            "write-timeout",
            {"operation": 1, "state": "sent"},
        )
        assert source.wait_queued_calls == []
        assert not v._writing.locked() and not v._write_slots.locked()

        # Late applied notification for seq=1 reflects into operations and Recording without changing outcome.
        v.on_operations([op(1, True, ("Engine", "applied", 10 * MS, False, "", 1))])
        assert v.operations[1]["state"] == "applied" and v.operations[1]["done"] is True
        assert [(e[0], e[2], e[3], e[4]) for e in rec.entries] == [(10, "Engine", "throttle", 10.0)]

        # Immediate next independent write succeeds with seq=2.
        seq2 = await v.write(
            [("Engine", "throttle", 20.0)],
            1 * MS,
            "reject",
            on_wrote=lambda seq: rec.wrote(seq, [("Engine", "throttle", 20.0)], v.operations.get(seq), 1),
         targets={"Engine": ("a", 1)},)
        assert seq2 == 2
        assert len(source.wait_queued_calls) == 1
        assert source.wait_queued_calls[0][0] == 2 and source.wait_queued_calls[0][1] == pytest.approx(5.0)

        # 2. Clock expires DURING wait_queued and wait_queued returns a late OperationInfo:
        #    -> merges observed fact into operations & Recording, STILL raises 504 write-timeout (never false success).
        orig_wait_queued = source.wait_queued

        async def wait_queued_late_reply(seq: int, timeout_s: float) -> OperationInfo | None:
            if seq == 3:
                fake_now[0] += 10.0
                return op(3, True, ("Engine", "applied", 30 * MS, False, "", 1))
            return await orig_wait_queued(seq, timeout_s)

        source.wait_queued = wait_queued_late_reply  # type: ignore[method-assign]
        with pytest.raises(Rejected) as exc3:
            await v.write(
                [("Engine", "throttle", 30.0)],
                25 * MS,
                "reject",
                on_wrote=lambda seq: rec.wrote(seq, [("Engine", "throttle", 30.0)], v.operations.get(seq), 25),
             targets={"Engine": ("a", 1)},)
        assert (exc3.value.status, exc3.value.code, exc3.value.detail) == (
            504,
            "write-timeout",
            {"operation": 3, "state": "applied"},
        )
        assert v.operations[3]["state"] == "applied" and v.operations[3]["done"] is True
        assert any(e[0] == 30 and e[4] == 30.0 for e in rec.entries)
        assert not v._writing.locked() and not v._write_slots.locked()
        source.wait_queued = orig_wait_queued  # type: ignore[method-assign]

        # 3. Adjacent deadline paths: expired timeout_s / deadline on write, wait_operation_done, read_snapshot_for_api
        #    issue 0 RPCs (no 1 ms resurrection), and late read_operation reply merges fact while still timing out.
        writes_before = len(source.written)
        with pytest.raises(Rejected) as exc_zero:
            await v.write([("Engine", "throttle", 40.0)], None, "reject", timeout_s=0.0, targets={"Engine": ("a", 1)})
        assert (exc_zero.value.status, exc_zero.value.code) == (504, "write-timeout")
        assert len(source.written) == writes_before

        reads_before = len(source.reads)
        with pytest.raises(SourceError) as exc_snap:
            await v.read_snapshot_for_api(["Engine"], timeout_s=0.0)
        assert exc_snap.value.kind == "timeout"
        assert len(source.reads) == reads_before

        read_op_calls: list[tuple[int, float]] = []

        async def spy_read_operation(seq: int, timeout_s: float) -> OperationInfo | None:
            read_op_calls.append((seq, timeout_s))
            if seq == 99:
                fake_now[0] += 5.0
                return op(99, True, ("Engine", "applied", 50 * MS, False, "", 1))
            return source.operations.get(seq)

        source.read_operation = spy_read_operation  # type: ignore[method-assign]
        with pytest.raises(SourceError) as exc_op0:
            await v.wait_operation_done(98, timeout_s=0.0)
        assert exc_op0.value.kind == "timeout"
        assert read_op_calls == []

        v.on_operations([op(99, False, ("Engine", "queued"))])
        with pytest.raises(SourceError) as exc_op_late:
            await v.wait_operation_done(99, deadline=fake_now[0] + 1.0)
        assert exc_op_late.value.kind == "timeout"
        assert read_op_calls == [(99, pytest.approx(1.0))]
        assert v.operations[99]["state"] == "applied" and v.operations[99]["done"] is True

        # 4. Cancellation during source.write AND during wait_queued + late notification + next recovery.
        source.write = orig_write  # type: ignore[method-assign]
        source.write_gate = asyncio.Event()
        cancel_in_write = asyncio.create_task(v.write([("Engine", "throttle", 50.0)], None, "reject", targets={"Engine": ("a", 1)}))
        await settle()
        cancel_in_write.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancel_in_write
        source.write_gate = None
        assert not v._writing.locked() and not v._write_slots.locked()

        # Next write after cancel-in-write succeeds.
        seq_after_cancel_write = await v.write([("Engine", "throttle", 55.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert seq_after_cancel_write == 4

        # Cancel during wait_queued after seq=5 is assigned -> releases locks, late notification records, next -> seq=6.
        source.wait_queued_gates[5] = asyncio.Event()
        cancel_in_wait = asyncio.create_task(
            v.write(
                [("Engine", "throttle", 60.0)],
                40 * MS,
                "reject",
                on_wrote=lambda seq: rec.wrote(seq, [("Engine", "throttle", 60.0)], v.operations.get(seq), 40),
             targets={"Engine": ("a", 1)},)
        )
        await settle()
        assert 5 in v.operations and v.operations[5]["state"] == "sent"
        cancel_in_wait.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancel_in_wait
        assert not v._writing.locked() and not v._write_slots.locked()
        v.on_operations([op(5, True, ("Engine", "applied", 40 * MS, False, "", 1))])
        assert v.operations[5]["state"] == "applied" and v.operations[5]["done"] is True
        assert any(e[0] == 40 and e[4] == 60.0 for e in rec.entries)
        assert await v.write([("Engine", "throttle", 65.0)], None, "reject", targets={"Engine": ("a", 1)}) == 6

        await v.close()

        # 5. Close completing during wait_queued (so _finalize_close already set done=True, state="unknown"):
        #    even if wait_queued then returns a late applied OperationInfo OR raises SourceError,
        #    Variables.write MUST raise 502 write-failed (never false HTTP 200 success), and late notifications
        #    after close are ignored.
        for return_late_op in (True, False):
            v_close, src_close, _ = make(Limits(write_timeout_s=5.0))
            v_close.on_synced()
            gate = src_close.wait_queued_gates[1] = asyncio.Event()
            if return_late_op:
                src_close.wait_queued_answers[1] = op(1, True, ("Engine", "applied", 10 * MS, False, "", 1))
            else:
                src_close.wait_queued_errors[1] = SourceError("unavailable", "CANCELLED: channel closed")
            in_flight = asyncio.create_task(v_close.write([("Engine", "throttle", 70.0)], None, "reject", targets={"Engine": ("a", 1)}))
            await settle()
            await v_close.close()
            assert v_close.operations[1]["state"] == "unknown" and v_close.operations[1]["done"] is True
            gate.set()
            with pytest.raises(Rejected) as exc_closed:
                await in_flight
            assert (exc_closed.value.status, exc_closed.value.code, exc_closed.value.detail) == (
                502,
                "write-failed",
                {"operation": 1, "state": "unknown"},
            )
            assert not v_close._writing.locked() and not v_close._write_slots.locked()
            # Late Watch notification after close cannot mutate state.
            v_close.on_operations([op(1, True, ("Engine", "applied", 10 * MS, False, "", 1))])
            assert v_close.operations[1]["state"] == "unknown"
            # Subsequent write after close cleanly refuses with 409 variables-not-ready.
            with pytest.raises(Rejected) as exc_next:
                await v_close.write([("Engine", "throttle", 75.0)], None, "reject", targets={"Engine": ("a", 1)})
            assert (exc_next.value.status, exc_next.value.code) == (409, "variables-not-ready")

    asyncio.run(main())


def test_close_during_wait_queued_with_timeout_error_before_local_deadline_never_returns_200(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#19 B1 regression: close() racing with wait_queued SourceError('timeout') before local deadline
    MUST raise 504 write-timeout carrying seq & state, never falsely treat _finalize_close()'s
    synthetic done=True/state='unknown' as a confirmed write."""

    async def main() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [600.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        # 1. Exact #19 3.4a: close() completes during wait_queued (marking op 1 done=True, state='unknown')
        #    and wait_queued raises SourceError('timeout') BEFORE local effective_deadline (605.0).
        v, source, _ = make(Limits(write_timeout_s=5.0))
        v.on_synced()

        async def on_wq_close_then_timeout(seq: int, timeout_s: float) -> OperationInfo | None:
            await v.close()
            fake_now[0] = 600.5  # strictly < effective_deadline (605.0)
            raise SourceError("timeout", "DEADLINE_EXCEEDED: server wait_queued timed out")

        source.wait_queued = on_wq_close_then_timeout  # type: ignore[method-assign]
        with pytest.raises(Rejected) as exc_b1:
            await v.write([("Engine", "throttle", 1.0)], None, "reject", timeout_s=5.0, targets={"Engine": ("a", 1)})
        assert (exc_b1.value.status, exc_b1.value.code, exc_b1.value.detail) == (
            504,
            "write-timeout",
            {"operation": 1, "state": "unknown"},
        )
        assert v.operations[1]["state"] == "unknown" and v.operations[1]["done"] is True
        assert not v._writing.locked() and not v._write_slots.locked()
        with pytest.raises(Rejected) as exc_after:
            await v.write([("Engine", "throttle", 2.0)], None, "reject", targets={"Engine": ("a", 1)})
        assert (exc_after.value.status, exc_after.value.code) == (409, "variables-not-ready")

        # 2. Adjacent: close() completes during wait_queued and wait_queued raises non-timeout SourceError
        #    AFTER local deadline elapsed -> 504 write-timeout (local deadline takes precedence).
        fake_now[0] = 700.0
        v2, source2, _ = make(Limits(write_timeout_s=5.0))
        v2.on_synced()

        async def on_wq_close_after_deadline(seq: int, timeout_s: float) -> OperationInfo | None:
            await v2.close()
            fake_now[0] = 706.0  # > effective_deadline (705.0)
            raise SourceError("unavailable", "CANCELLED: channel closed")

        source2.wait_queued = on_wq_close_after_deadline  # type: ignore[method-assign]
        with pytest.raises(Rejected) as exc_b1_late:
            await v2.write([("Engine", "throttle", 3.0)], None, "reject", timeout_s=5.0, targets={"Engine": ("a", 1)})
        assert (exc_b1_late.value.status, exc_b1_late.value.code, exc_b1_late.value.detail) == (
            504,
            "write-timeout",
            {"operation": 1, "state": "unknown"},
        )

        # 3. Positive legitimacy check: when NOT closing/closed, Watch confirming queued before
        #    wait_queued raises SourceError('timeout') before local deadline STILL returns seq.
        fake_now[0] = 800.0
        v3, source3, _ = make(Limits(write_timeout_s=5.0))
        v3.on_synced()

        async def on_wq_watch_confirmed_then_timeout(seq: int, timeout_s: float) -> OperationInfo | None:
            v3.on_operations([op(seq, False, ("Engine", "queued"))])
            fake_now[0] = 800.5  # < effective_deadline (805.0)
            raise SourceError("timeout", "DEADLINE_EXCEEDED: server wait_queued timed out")

        source3.wait_queued = on_wq_watch_confirmed_then_timeout  # type: ignore[method-assign]
        assert await v3.write([("Engine", "throttle", 4.0)], None, "reject", timeout_s=5.0, targets={"Engine": ("a", 1)}) == 1
        assert not v3._writing.locked() and not v3._write_slots.locked()

    asyncio.run(main())


def test_read_snapshot_for_api_rejects_snapshot_returning_past_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#19 B2 (3.3d) regression: read_snapshot_for_api MUST raise SourceError('timeout') when the
    monotonic clock reaches or passes deadline while source.read_snapshot() is completing (both
    named-peer and 0-peer paths), and subsequent within-deadline reads succeed."""

    async def main() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [400.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        # 1. Exact #19 3.3d: named peer read_snapshot completes at now=403.0 > deadline=402.0 -> timeout.
        v, source, _ = ready()
        orig_read_snapshot = source.read_snapshot

        async def slow_read_snapshot(peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            ans = await orig_read_snapshot(peers, timeout_s)
            fake_now[0] = 403.0
            return ans

        source.read_snapshot = slow_read_snapshot  # type: ignore[method-assign]
        with pytest.raises(SourceError) as exc_snap:
            await v.read_snapshot_for_api(["Engine"], settle=True, deadline=402.0)
        assert exc_snap.value.kind == "timeout"

        # 2. Adjacent: 0-peer active run (peer_names=None, no peers) returning at/past deadline -> timeout.
        fake_now[0] = 500.0
        v0, source0, _ = make()
        v0.on_peers([], ["Engine"])
        v0.on_synced()
        orig_read_snapshot0 = source0.read_snapshot

        async def slow_empty_snapshot(peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            ans = await orig_read_snapshot0(peers, timeout_s)
            fake_now[0] = 502.0  # exact deadline equality (<= 0.0)
            return ans

        source0.read_snapshot = slow_empty_snapshot  # type: ignore[method-assign]
        with pytest.raises(SourceError) as exc_snap0:
            await v0.read_snapshot_for_api(None, settle=True, deadline=502.0)
        assert exc_snap0.value.kind == "timeout"

        # 3. Adjacent: wait_operation_done with expired deadline even after close -> timeout.
        await v0.close()
        with pytest.raises(SourceError) as exc_op:
            await v0.wait_operation_done(1, deadline=501.0)
        assert exc_op.value.kind == "timeout"

        # 4. Positive legitimacy check: subsequent within-deadline read_snapshot_for_api succeeds.
        source.read_snapshot = orig_read_snapshot  # type: ignore[method-assign]
        fake_now[0] = 410.0
        merged = await v.read_snapshot_for_api(["Engine"], settle=True, deadline=415.0)
        assert merged is not None and "Engine" in merged.samples

    asyncio.run(main())
