"""control.GrpcSource (the launcher's control server as the source of the variables) against the stand-in for
that server (fake_control.py), in this process: the threads, the token, losing the connection, a flood."""

from __future__ import annotations

import asyncio
import os
import socket
import stat
import threading
import time

import pytest
from conftest import scaled
from fake_control import variables
from vehicle_sil_gui import control
from vehicle_sil_gui.source import SnapshotInfo, SourceError, TimeInfo

MS = 1_000_000
TOKEN = "a-token-of-this-test-0123456789"


class Sink:
    def __init__(self):
        self.calls: list[tuple] = []
        self.news = asyncio.Event()
        self.thread = threading.get_ident()

    def _note(self, *call) -> None:
        assert threading.get_ident() == self.thread, "the sink is called on the event loop only"
        self.calls.append(call)
        self.news.set()

    def on_peers(self, peers, removed):
        self._note("peers", [p.name for p in peers], removed)
        self.peers = getattr(self, "peers", {}) | {p.name: p for p in peers}

    def on_samples(self, samples):
        self._note("samples", samples)

    def on_operations(self, operations):
        self._note("operations", operations)

    def on_time(self, time_):
        self._note("time", time_)

    def on_synced(self):
        self._note("synced")

    def on_dropped(self):
        self._note("dropped")

    def on_lost(self, reason, fatal):
        self._note("lost", reason, fatal)

    def on_availability(self, peer, incarnation, states):
        self._note("availability", peer, incarnation, states)

    def kinds(self) -> list[str]:
        return [c[0] for c in self.calls]

    async def until(self, kind: str, timeout: float = 10) -> tuple:
        async with asyncio.timeout(scaled(timeout)):
            while True:
                found = [c for c in self.calls if c[0] == kind]
                if found:
                    return found[-1]
                self.news.clear()
                await self.news.wait()


@pytest.fixture
def fake(control_env):
    import fake_control
    made = []

    def make(**options):
        server = fake_control.FakeControl({"Engine": variables("Engine"), "Body": variables("Body")}, **options)
        server.start()
        made.append(server)
        return server
    yield make
    for server in made:
        server.stop()


def library() -> control.Library:
    return control.load()


def test_the_state_the_values_a_write_and_its_result(fake) -> None:
    server = fake(token=TOKEN)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        kinds = sink.kinds()  # the peers (in one or more parts), the time, and then the word that this is all
        assert kinds[-2:] == ["time", "synced"] and set(kinds[:-2]) == {"peers"}
        # What it asked the server to send along: the operations (but the scenario's), the time and the availability,
        # not the values.
        asked = server.requests[0]
        assert (asked.values, asked.events, asked.operations, asked.time, asked.availability) == \
            (False, False, True, True, True)
        assert list(asked.operation_clients_excluded) == ["scenario"]
        assert [p.name for p in await source.read_peers(2)] == ["Engine", "Body"]
        engine = sink.peers["Engine"]
        # every ECU has ecu.connected first (vehicle-sil adds it), then its own variables
        assert (engine.incarnation, engine.connected) == ("1", True)
        assert [v["name"] for v in engine.variables] == ["ecu.connected", "engine.demand", "engine.speed",
                                                         "engine.mode"]
        assert engine.variables[0]["builtin"] is True
        assert engine.variables[1] == {"name": "engine.demand", "type": "real", "role": "input", "unit": "%",
                                       "min": 0.0, "max": 100.0, "step": None, "description": "requested level",
                                       "enum": [], "builtin": False, "availability": None}
        assert engine.variables[3]["enum"] == [("off", 0), ("on", 1)] and engine.variables[3]["role"] == "parameter"
        # Before the first step: the time, and for every name asked for that there is no sample (a peer that
        # has none yet, a name that is no peer's).
        assert await source.read_snapshot(["Engine", "Nobody"], 2) == SnapshotInfo(
            TimeInfo(0, False, False, False),
            {"Engine": None, "Nobody": None},
            False,
            False,
            peer_settled={"Engine": False, "Nobody": False},
            peer_incarnation={"Engine": "1", "Nobody": ""},
            peer_connected={"Engine": True, "Nobody": False},
            peer_virtual_time={"Engine": True, "Nobody": None},
        )
        assert await source.read_operation(99, 2) is None

        seq = await source.write([("Engine", "engine.demand", 12.5), ("Engine", "engine.mode", "on"),
                                  ("Body", "body.demand", 3.0)], 100 * MS, "reject", 2,
                                 targets={"Engine": ("1", server.peer_connection_ids["Engine"]),
                                          "Body": ("1", server.peer_connection_ids["Body"])})
        assert seq == 1
        sent_writes = {w.name: w for w in server.write_requests[-1].writes}
        assert sent_writes["engine.mode"].HasField("item") and not sent_writes["engine.mode"].HasField("value")
        assert sent_writes["engine.mode"].item == "on"
        assert sent_writes["engine.demand"].HasField("value") and not sent_writes["engine.demand"].HasField("item")
        queued = await source.wait_queued(1, 2)
        assert queued is not None and not queued.done
        assert [(t.peer, t.status) for t in queued.targets] == [("Engine", "queued"), ("Body", "queued")]
        assert await source.wait_queued(99, 2) is None
        operations = (await sink.until("operations"))[1]
        assert [(t.peer, t.status) for t in operations[0].targets] == [("Engine", "queued"), ("Body", "queued")]
        server.step(0)
        server.step(100)
        server.set_time(200, True)
        del sink.calls[:]
        await sink.until("time")
        done = (await sink.until("operations"))[1][0]
        assert done.done and [(t.status, t.applied_at_ns) for t in done.targets] == [("applied", 100 * MS)] * 2
        assert await source.read_operation(1, 2) == done
        # If the Hub rejects an enum item name (e.g. after an ECU restart/renumbering), the reason surfaces clearly.
        bad_seq = await source.write([("Engine", "engine.mode", "sideways")], None, "reject", 2,
                                     targets={"Engine": ("1", server.peer_connection_ids["Engine"])})
        bad_op = await source.wait_queued(bad_seq, 2)
        assert bad_op is not None and bad_op.done
        assert bad_op.targets[0].status == "invalid"
        assert "unknown enum item 'sideways'" in bad_op.targets[0].reason
        assert "off (0), on (1)" in bad_op.targets[0].reason
        assert "samples" not in sink.kinds()  # the values are read when asked for, not sent along
        # Standing still at 200: the time and the values of that moment, in one call.
        read = await source.read_snapshot(["Body", "Engine", "Body"], 2)
        assert (read.time, read.consistent, list(read.samples)) == (TimeInfo(200 * MS, True, True, False), True,
                                                                    ["Body", "Engine"])
        sample = read.samples["Engine"]
        types = [v["type"] for v in engine.variables]
        assert (sample.incarnation, sample.time_ns, sample.count) == ("1", 100 * MS, 4)
        assert sample.decode(types) == [True, 12.5, 225, 1]
        # The server reads the time first: a step that runs before it reads the values is in them, and then they
        # are not those of the time read.
        server.between_reads = lambda: server.step(200)
        read = await source.read_snapshot(["Engine"], 2)
        server.between_reads = None
        assert (read.time.now_ns, read.samples["Engine"].time_ns, read.consistent) == (200 * MS, 200 * MS, True)
        server.between_reads = lambda: server.step(210)
        read = await source.read_snapshot(["Engine"], 2)
        server.between_reads = None
        assert (read.time.now_ns, read.samples["Engine"].time_ns, read.consistent) == (200 * MS, 210 * MS, False)
        server.set_time(210, True)
        assert (await source.read_snapshot(["Engine"], 2)).consistent is True
        # An answer that would be too large says so (fewer peers may fit).
        server.max_snapshot_bytes = 10
        with pytest.raises(SourceError) as e:
            await source.read_snapshot(["Engine", "Body"], 2)
        assert e.value.kind == "too-large"
        server.max_snapshot_bytes = 4 * 1024 * 1024
        server.set_time(220, False, running=False, ended=True)
        assert (await source.read_snapshot(["Engine"], 2)).consistent is False
        await source.close()
        await source.close()
        assert not source._thread.is_alive()
        with pytest.raises(SourceError) as e:
            await source.read_snapshot(["Engine"], 1)
        assert e.value.kind == "unavailable"
    asyncio.run(main())


def test_the_availability_of_the_variables_comes_after_the_peers(fake) -> None:
    server = fake(availability={"Engine": {"engine.speed": ("unknown", "active"), "engine.demand": ("unknown",
                                                                                                    "inactive")}})

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, None)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        # The peers declare which variables report and how they start; the states now come after the peers, for
        # Engine only (Body reports none), before the word that this is all.
        engine = sink.peers["Engine"]
        assert [v["availability"] for v in engine.variables] == [None, "unknown", "unknown", None]
        assert {v["availability"] for v in sink.peers["Body"].variables} == {None}
        kinds = sink.kinds()
        assert kinds.index("availability") > kinds.index("peers") and kinds[-1] == "synced"
        assert [c[1:] for c in sink.calls if c[0] == "availability"] == \
            [("Engine", "1", ["active", "unknown", "unknown", "active"])]
        del sink.calls[:]
        server.step(0)  # sets the states its availability names
        assert (await sink.until("availability"))[1:] == ("Engine", "1", ["active", "inactive", "active", "active"])
        await source.close()
    asyncio.run(main())


def test_a_control_server_without_the_snapshot_is_not_used(fake) -> None:
    server = fake(snapshot=False)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, None)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        with pytest.raises(SourceError) as e:
            await source.read_snapshot(["Engine"], 2.0)
        assert e.value.kind == "refused" and "UNIMPLEMENTED" in str(e.value)
        await source.close()
        assert not source._thread.is_alive()
    asyncio.run(main())


def test_a_wrong_token_is_refused_for_good_and_never_shown(fake) -> None:
    server = fake(token=TOKEN + "-other")

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        source.start(sink)
        _, reason, fatal = await sink.until("lost")
        assert fatal and "refused this GUI server (UNAUTHENTICATED" in reason and TOKEN not in reason
        with pytest.raises(SourceError) as e:
            await source.write([("Engine", "engine.demand", 1.0)], None, "reject", 2,
                               targets={"Engine": ("1", 1)})
        assert e.value.kind == "refused" and TOKEN not in str(e.value)
        assert source._thread_done is not None and source._thread is not None
        await asyncio.wait_for(source._thread_done.wait(), timeout=scaled(2.0))
        await asyncio.to_thread(source._thread.join, scaled(2.0))
        assert server.calls.count("Watch") == 1 and not source._thread.is_alive()  # it does not try again
        await source.close()
    asyncio.run(main())


def test_a_credential_that_may_only_read_cannot_write(fake) -> None:
    server = fake(token=TOKEN, role="viewer")

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        with pytest.raises(SourceError) as e:
            await source.write([("Engine", "engine.demand", 1.0)], None, "reject", 2,
                               targets={"Engine": ("1", 1)})
        assert e.value.kind == "refused" and "PERMISSION_DENIED" in str(e.value) and TOKEN not in str(e.value)
        await source.close()
    asyncio.run(main())


def test_what_the_control_server_says_is_turned_into_the_servers_words(control_env) -> None:
    lib = library()
    pb = lib.pb
    source = control.GrpcSource(lib, "127.0.0.1:1", None)
    statuses = ["sent", "queued", "disconnected", "applied", "late", "rejected", "cancelled", "invalid", "busy",
                "unknown"]
    targets = [pb.TargetResult(peer=name, status=getattr(pb, "TARGET_STATUS_" + name.upper())) for name in statuses]
    targets[3].applied_at_ns = 5 * MS
    targets[4].late, targets[5].reason = True, "a setter threw"
    targets[3].applied_writes = 2
    targets[5].applied_writes, targets[5].failed_write = 0, 0  # 0 is told apart from not set
    targets[6].reason = "the simulation ended"  # cancelled with applied_writes unset (None)
    targets.append(pb.TargetResult(peer="cancelled_zero", status=pb.TARGET_STATUS_CANCELLED,
                                   reason="the simulation ended", applied_writes=0))
    targets.append(pb.TargetResult(peer="cancelled_partial", status=pb.TARGET_STATUS_CANCELLED,
                                   reason="the simulation ended", applied_writes=1))
    targets.append(pb.TargetResult(peer="none"))  # unspecified
    targets.append(pb.TargetResult(peer="later", status=99))  # a status of a newer server
    op = source._operation(pb.Operation(seq=7, targets=targets, done=True))
    assert (op.seq, op.done) == (7, True)
    assert [t.status for t in op.targets] == statuses + ["cancelled", "cancelled", "unknown", "unknown"]
    assert [t.applied_at_ns for t in op.targets[:5]] == [None, None, None, 5 * MS, None]
    assert op.targets[4].late and op.targets[5].reason == "a setter threw"
    assert [(t.applied_writes, t.failed_write) for t in op.targets[2:6]] == [(None, None), (2, None), (None, None), (0, 0)]
    assert (op.targets[6].status, op.targets[6].applied_writes, op.targets[6].failed_write) == ("cancelled", None, None)
    assert (op.targets[10].status, op.targets[10].applied_writes, op.targets[10].failed_write) == ("cancelled", 0, None)
    assert (op.targets[11].status, op.targets[11].applied_writes, op.targets[11].failed_write) == ("cancelled", 1, None)
    peer = source._peer(pb.PeerInfo(participant="P", incarnation="i", connected=False, simulation_state="Running", schema=[
        pb.VariableInfo(name="a", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_INPUT, builtin=True),
        pb.VariableInfo(name="b", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, min=-1, max=2, step=0.5,
                        builtin=False),
        pb.VariableInfo(name="c", type=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_PARAMETER, unit="V"),
        pb.VariableInfo(name="d", type=pb.VALUE_TYPE_ENUM, items=[pb.EnumItem(name="x", value=-3)]),
        pb.VariableInfo(name="e", type=77, causality=55),  # of a newer server: no type, read-only
    ]))
    assert (peer.name, peer.incarnation, peer.connected, peer.simulation_state) == ("P", "i", False, "Running")
    assert [(v["type"], v["role"], v["builtin"]) for v in peer.variables] == [
        ("bool", "input", True), ("integer", "output", False), ("real", "parameter", False),
        ("enum", "output", False), ("", "output", False)]
    assert (peer.variables[1]["min"], peer.variables[1]["max"], peer.variables[1]["step"]) == (-1, 2, 0.5)
    assert (peer.variables[0]["min"], peer.variables[2]["unit"], peer.variables[3]["enum"]) == (None, "V", [("x", -3)])
    snapshot = pb.Snapshot(time_ns=9, sequence=4, values=[
        pb.Value(b=True), pb.Value(i=-5), pb.Value(d=float("nan")), pb.Value(i=-3), pb.Value(d=float("inf")),
        pb.Value(d=1.5), pb.Value()])
    sample = control._Snapshot("i", snapshot)
    assert (sample.time_ns, sample.sequence, sample.count) == (9, 4, 7)
    assert sample.decode(["bool", "integer", "real", "enum", "", "", ""]) == [True, -5, None, -3, None, 1.5, None]
    assert control._time(pb.TimeState(now_ns=3, paused=True, running=False, ended=True)) == TimeInfo(3, True, False, True)


def test_a_server_that_takes_the_call_and_says_nothing_is_given_up_and_tried_again(fake, monkeypatch) -> None:
    server = fake()
    monkeypatch.setattr(control, "SYNC_TIMEOUT_S", 0.15)
    monkeypatch.setattr(control, "RECONNECT_MIN_S", 0.05)

    async def main() -> None:
        with server.changed:  # the server's Watch waits for this lock: it sends nothing
            source = control.GrpcSource(library(), server.address, None)
            sink = Sink()
            source.start(sink)
            _, reason, fatal = await sink.until("lost")
            assert not fatal and reason.endswith("did not send its state in 0.15 s")
        await sink.until("synced")  # it answers again: the next try gets through
        await source.close()
    asyncio.run(main())


def test_a_server_that_is_not_there_yet_is_tried_again_and_one_that_goes_is_noticed(fake, control_env, monkeypatch) -> None:
    import fake_control
    monkeypatch.setattr(control, "RECONNECT_MIN_S", 0.05)
    monkeypatch.setattr(control, "RECONNECT_MAX_S", 0.1)
    # Reserve an ephemeral port bound without listen() so connections fail with ECONNREFUSED
    # while no concurrent process can claim the port before FakeControl binds it.
    reserved = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    reserved.bind(("127.0.0.1", 0))
    port = reserved.getsockname()[1]

    async def main() -> None:
        source = control.GrpcSource(library(), f"127.0.0.1:{port}", None)
        sink = Sink()
        server = None
        try:
            source.start(sink)
            _, reason, fatal = await sink.until("lost")
            assert not fatal and reason == f"the control server at 127.0.0.1:{port} cannot be reached"
            with pytest.raises(SourceError) as e:
                await source.read_snapshot(["Engine"], 0.3)
            assert e.value.kind in ("unavailable", "timeout")
            reserved.close()
            server = fake_control.FakeControl({"Engine": variables("Engine")})
            server.start(f"127.0.0.1:{port}")
            await sink.until("synced")
            del sink.calls[:]
            started = time.monotonic()
            server.stop()
            await sink.until("lost")
            assert time.monotonic() - started < scaled(5)
            # the loop stays free while it tries again
            for _ in range(5):
                before = time.monotonic()
                await asyncio.sleep(0.01)
                assert time.monotonic() - before < scaled(1.0)
        finally:
            reserved.close()
            if server is not None:
                server.stop()
            await source.close()
        assert not source._thread.is_alive()
    asyncio.run(main())


def test_a_call_that_gets_no_answer_ends_in_its_time_and_does_not_hold_the_loop(fake) -> None:
    server = fake()

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, None)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        # (a) An unresponsive RPC ends with a timeout at the specified 150 ms deadline.
        with server.changed:  # the server's calls wait for this lock: no answer
            started = time.monotonic()
            with pytest.raises(SourceError) as e:
                await source.read_snapshot(["Engine"], 0.15)
            elapsed = time.monotonic() - started
            assert e.value.kind == "timeout"
            assert 0.1 < elapsed < scaled(3.0), elapsed

        # (b) While the RPC is actively held waiting for a response on the server thread,
        # another task on the same event loop runs to completion without waiting for the RPC.
        loop = asyncio.get_running_loop()
        rpc_entered = asyncio.Event()
        release_rpc = threading.Event()

        def hold_snapshot(_request, _context) -> None:
            loop.call_soon_threadsafe(rpc_entered.set)
            release_rpc.wait(timeout=scaled(5.0))

        server.snapshot_error = hold_snapshot
        try:
            call = asyncio.create_task(source.read_snapshot(["Engine"], scaled(5.0)))
            await asyncio.wait_for(rpc_entered.wait(), timeout=scaled(5.0))
            assert not call.done()

            other_task_ran = asyncio.Event()

            async def other_task() -> None:
                other_task_ran.set()

            probe = asyncio.create_task(other_task())
            await asyncio.wait_for(other_task_ran.wait(), timeout=scaled(5.0))
            await probe
            assert not call.done()

            release_rpc.set()
            snapshot = await asyncio.wait_for(call, timeout=scaled(5.0))
            assert "Engine" in snapshot.samples
        finally:
            release_rpc.set()
            server.snapshot_error = None
        await source.close()
    asyncio.run(main())


def test_the_credentials_file_is_private_and_holds_one_operator(tmp_path) -> None:
    path, token = control.credentials_file()
    try:
        assert path.read_text() == f"operator vehicle-sil-gui {token}\n" and len(token) >= 32
        if os.name == "posix":
            assert stat.S_IMODE(path.stat().st_mode) == 0o600
        other, other_token = control.credentials_file()
        assert other != path and other_token != token
        control.remove(other)
    finally:
        control.remove(path)
        control.remove(path)  # twice is fine
    assert not path.exists() and not other.exists()


@pytest.mark.parametrize("address", ["127.0.0.1:0", "127.0.0.1:65536", "localhost:5", "control.example:8510",
                                     "127.0.0.1:80@evil.example", "unix:/tmp/x", "[::1]:5", "", None, 5,
                                     "127.0.0.1:5\n", "10.0.0.1:5"])
def test_only_this_computers_address_is_connected_to(address) -> None:
    with pytest.raises(ValueError):
        control.check_address(address)
    assert control.check_address("127.0.0.1:34089") == "127.0.0.1:34089"


def test_close_wakes_on_reader_exit_without_sleep_polling(fake, monkeypatch) -> None:
    server = fake(token=TOKEN)
    sleeps: list[float] = []
    real_sleep = asyncio.sleep

    async def spy_sleep(delay, *args, **kwargs):
        sleeps.append(delay)
        return await real_sleep(delay, *args, **kwargs)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        source.start(sink)
        await sink.until("synced")
        monkeypatch.setattr(asyncio, "sleep", spy_sleep)
        began = time.monotonic()
        await source.close()
        elapsed = time.monotonic() - began
        assert sleeps == [], f"close() should wake via event, not sleep-poll: {sleeps}"
        assert not source._thread.is_alive()
        assert elapsed < scaled(1.0)
    asyncio.run(main())


def test_close_respects_close_wait_s_when_reader_is_stuck(fake, monkeypatch) -> None:
    server = fake(token=TOKEN)
    gate = threading.Event()
    monkeypatch.setattr(control, "CLOSE_WAIT_S", 0.05)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        monkeypatch.setattr(source, "_read_loop", lambda: gate.wait(5.0))
        sink = Sink()
        source.start(sink)
        began = time.monotonic()
        await source.close()
        elapsed = time.monotonic() - began
        assert 0.04 <= elapsed < scaled(1.0)
        gate.set()
        source._thread.join(timeout=scaled(2.0))
        assert not source._thread.is_alive()
    asyncio.run(main())


def test_close_while_reader_waits_for_taken_has_no_lost_wakeup(fake, monkeypatch) -> None:
    """Closing while _read_loop transitions from _follow() into the _taken wait wakes immediately under _cond."""
    server = fake(token=TOKEN)

    async def main() -> None:
        # 1) close() arrives while _read_loop is blocked waiting for _taken_flag (simulating a delayed _take()).
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        take_called = asyncio.Event()

        def hold_take() -> None:
            # Take pending state without setting _taken_flag so _read_loop stays parked in _cond.wait_for.
            with source._cond:
                source._scheduled = False
                source._lost = None
            take_called.set()

        monkeypatch.setattr(source, "_follow", lambda call, watchdog: (_ for _ in ()).throw(RuntimeError("drop")))
        monkeypatch.setattr(source, "_take", hold_take)
        source.start(sink)
        await asyncio.wait_for(take_called.wait(), timeout=scaled(2.0))
        began = time.monotonic()
        await source.close()
        elapsed = time.monotonic() - began
        assert not source._thread.is_alive()
        assert elapsed < scaled(1.0)

        # 2) close() arrives right after _follow() returns, before _read_loop acquires _cond to clear _taken_flag.
        source2 = control.GrpcSource(library(), server.address, TOKEN)
        after_follow = asyncio.Event()
        proceed = threading.Event()
        loop = asyncio.get_running_loop()

        def gated_follow(call, watchdog) -> bool:
            loop.call_soon_threadsafe(after_follow.set)
            proceed.wait(timeout=scaled(5.0))
            return False

        monkeypatch.setattr(source2, "_follow", gated_follow)
        source2.start(Sink())
        await asyncio.wait_for(after_follow.wait(), timeout=scaled(2.0))
        close_task = asyncio.create_task(source2.close())
        while not source2._closed:
            await asyncio.sleep(0)
        began = time.monotonic()
        proceed.set()
        await asyncio.wait_for(close_task, timeout=scaled(2.0))
        elapsed = time.monotonic() - began
        assert not source2._thread.is_alive()
        assert elapsed < scaled(1.0)
    asyncio.run(main())


def test_close_from_other_loop_wakes_without_sleep_polling_or_blocking_loop(fake, monkeypatch) -> None:
    """Closing a GrpcSource on a different event loop uses wrap_future/to_thread with zero asyncio.sleep polling
    and without blocking the caller's event loop during thread.join()."""
    server = fake(token=TOKEN)
    source = control.GrpcSource(library(), server.address, TOKEN)

    async def start_on_loop_a() -> None:
        sink = Sink()
        source.start(sink)
        await sink.until("synced")

    # Start on loop A, then close loop A while the reader thread is still running.
    asyncio.run(start_on_loop_a())
    assert source._thread is not None and source._thread.is_alive()

    # Hold the reader thread after _notify_thread_done() until loop B's ticker proves
    # close() awaits thread.join() off-loop rather than blocking loop B directly.
    real_notify = source._notify_thread_done
    notified = threading.Event()
    allow_exit = threading.Event()

    def gated_os_exit() -> None:
        real_notify()
        notified.set()
        allow_exit.wait(timeout=scaled(5.0))

    monkeypatch.setattr(source, "_notify_thread_done", gated_os_exit)

    async def close_on_loop_b() -> None:
        sleeps: list[float] = []
        real_sleep = asyncio.sleep
        post_notify_ticks = 0

        async def ticker() -> None:
            nonlocal post_notify_ticks
            while True:
                await real_sleep(0.005)
                if notified.is_set():
                    post_notify_ticks += 1
                    if post_notify_ticks >= 2:
                        allow_exit.set()

        async def spy_sleep(delay, *args, **kwargs):
            sleeps.append(delay)
            return await real_sleep(delay, *args, **kwargs)

        probe = asyncio.create_task(ticker())
        monkeypatch.setattr(asyncio, "sleep", spy_sleep)
        try:
            began = time.monotonic()
            await source.close()
            elapsed = time.monotonic() - began
        finally:
            allow_exit.set()
            monkeypatch.setattr(asyncio, "sleep", real_sleep)
            probe.cancel()
            await asyncio.gather(probe, return_exceptions=True)

        assert sleeps == [], f"cross-loop close() must not sleep-poll: {sleeps}"
        assert not source._thread.is_alive()
        assert notified.is_set() and post_notify_ticks >= 2, (notified.is_set(), post_notify_ticks)
        assert elapsed < scaled(1.0), elapsed

    asyncio.run(close_on_loop_b())


def test_grpc_source_can_query_methods_unimplemented_and_normalized(fake) -> None:
    """GrpcSource returns None on UNIMPLEMENTED and normalized dicts matching Pydantic contracts when supported."""
    from concurrent import futures
    from vehicle_sil_gui import contracts as C

    # 1. FakeControl does not implement GetCanSummary/QueryCanFrames/GetCanBuckets -> returns None cleanly
    server_no_can = fake(token=TOKEN)

    # 2. Minimal gRPC server implementing the 3 CAN query RPCs
    lib = library()
    grpc_mod, pb, rpc = lib.grpc, lib.pb, lib.rpc
    seen_reqs: list[object] = []

    class CanOnlyServicer(rpc.ControlServiceServicer):
        def _retention(self):
            return pb.CanRetention(
                available=True, recording=True, closed=False, clean_close=False,
                max_bytes=65_536, retained_bytes=128, chunk_count=1, chunk_target_bytes=65_536,
                total_frames=2, retained_frames=2, dropped_frames=0, untimed_dropped=0,
                oldest_seq=1, latest_seq=2, oldest_at_ns=1_000_000, latest_at_ns=2_000_000,
            )

        def GetCanSummary(self, request, context):
            seen_reqs.append(request)
            return pb.GetCanSummaryReply(
                retention=self._retention(),
                networks=[pb.CanNetworkSummary(name="J1939_CAN", total_frames=2, dropped_frames=0, untimed_dropped=0)],
            )

        def QueryCanFrames(self, request, context):
            seen_reqs.append(request)
            return pb.QueryCanFramesReply(
                retention=self._retention(),
                networks=["J1939_CAN"],
                items=[
                    pb.CanFrameRecord(
                        seq=1, at_ns=1_000_000, net_idx=0, id=0x0CF00400,
                        flags=1, dlc=8, data=b"\x01\x02\x03\x04\x05\x06\x07\x08",
                    ),
                ],
                has_more=True, scan_limited=False, cursor_seq=1,
                scanned_chunks=1, skipped_chunks=0, total_chunks_in_range=1, requested_evicted=False,
            )

        def GetCanBuckets(self, request, context):
            seen_reqs.append(request)
            return pb.GetCanBucketsReply(
                retention=self._retention(),
                buckets=[pb.CanBucket(from_ns=1_000_000, to_ns=2_000_000, count=2, first_seq=1, last_seq=2)],
                approximate=False, complete=True,
            )

        def GetCanLatest(self, request, context):
            seen_reqs.append(request)
            return pb.GetCanLatestReply(
                retention=self._retention(),
                networks=["J1939_CAN"],
                entries=[
                    pb.CanLatestEntry(
                        latest=pb.CanFrameRecord(
                            seq=2, at_ns=2_000_000, net_idx=0, id=0x0CF00400,
                            flags=1, dlc=8, data=b"\x11\x22\x33\x44\x55\x66\x77\x88",
                        ),
                        prev_data=b"\x01\x02\x03\x04\x05\x06\x07\x08",
                        prev_dlc=8,
                        count=2,
                        last_interval_ns=1_000_000,
                        last_at_ns=2_000_000,
                    ),
                ],
                overflow=0,
            )

    can_srv = grpc_mod.server(futures.ThreadPoolExecutor(max_workers=2))
    rpc.add_ControlServiceServicer_to_server(CanOnlyServicer(), can_srv)
    port = can_srv.add_insecure_port("127.0.0.1:0")
    can_srv.start()

    async def main() -> None:
        src_old = control.GrpcSource(lib, server_no_can.address, TOKEN)
        try:
            assert await src_old.can_summary(timeout_s=2.0) is None
            assert await src_old.query_can_frames(limit=10, timeout_s=2.0) is None
            assert await src_old.can_buckets(bucket_count=4, timeout_s=2.0) is None
            assert await src_old.can_latest(max_keys=128, timeout_s=2.0) is None
        finally:
            await src_old.close()

        src_new = control.GrpcSource(lib, f"127.0.0.1:{port}", TOKEN)
        try:
            s = await src_new.can_summary(timeout_s=2.0)
            assert s is not None
            C.CanRunSummaryResponse.model_validate(s)
            assert s["format"] == 1 and s["retention"]["total_frames"] == 2

            q = await src_new.query_can_frames(
                networks=["J1939_CAN"], pgns=[0xF004], direction="backward", before_seq=5, limit=1, timeout_s=2.0,
            )
            assert q is not None
            C.CanFramesQueryResponse.model_validate(q)
            assert q["items"][0]["id_hex"] == "0x0CF00400" and q["items"][0]["j1939"]["pgn"] == 0xF004
            assert q["items"][0]["data"] == "0102030405060708"

            # limit=0 returns empty items with has_more=True
            q0 = await src_new.query_can_frames(limit=0, timeout_s=2.0)
            assert q0 is not None and q0["items"] == [] and q0["has_more"] is True

            b = await src_new.can_buckets(from_ns=1_000_000, to_ns=2_000_000, bucket_count=1, timeout_s=2.0)
            assert b is not None
            C.CanBucketsResponse.model_validate(b)
            assert b["from_ms"] == 1.0 and b["to_ms"] == 2.0 and b["buckets"][0]["count"] == 2

            lat = await src_new.can_latest(max_keys=128, timeout_s=2.0)
            assert lat is not None
            C.CanLatestResponse.model_validate(lat)
            assert lat["entries"][0]["count"] == 2
            assert lat["entries"][0]["prev_data"] == "0102030405060708"
            assert lat["entries"][0]["prev_dlc"] == 8
            assert lat["entries"][0]["last_interval_ms"] == 1.0
        finally:
            await src_new.close()

    try:
        asyncio.run(main())
    finally:
        can_srv.stop(grace=0)


def test_grpc_source_coalesced_reconnect_and_stale_values_guard(control_env) -> None:
    """B2 + OCD-1: GrpcSource delivers coalesced F->T disconnects, drops stale pre-reconnect values,
    and preserves values on pure SIL Kit simulation_state updates."""
    from concurrent import futures
    import queue
    from vehicle_sil_gui.variables import Variables, Watch

    lib = library()
    grpc_mod, pb, rpc = lib.grpc, lib.pb, lib.rpc
    schema = [pb.VariableInfo(name="rpm", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)]

    def make_peer(connected: bool, *, sim_state: str = "Running", inc: str = "a"):
        return pb.PeerInfo(
            participant="Engine",
            incarnation=inc,
            connected=connected,
            simulation_state=sim_state,
            schema=schema,
        )

    def make_values(seq: int, rpm: int, *, inc: str = "a", t_ms: int = 90):
        return pb.PeerValues(
            peer="Engine",
            incarnation=inc,
            snapshot=pb.Snapshot(time_ns=t_ms * MS, sequence=seq, values=[pb.Value(i=rpm)]),
        )

    # 1. Deterministic multi-batch single-stream _follow() + _take() checks (no scheduling jitter).
    batches: list[list[object]] = [
        # Batch 0: initial sync establishes Engine connected in Running state
        [
            pb.Update(peer=make_peer(True, sim_state="Running")),
            pb.Update(initial_done=True),
        ],
        # Batch 1 (a): coalesced pre-disconnect values + F -> T (even with sim_state change!):
        #              delivers connected=False before connected=True and drops stale pre-disconnect values.
        [
            pb.Update(values=make_values(10, 1250)),
            pb.Update(peer=make_peer(False, sim_state="Running")),
            pb.Update(peer=make_peer(True, sim_state="Paused")),
        ],
        # Batch 2 (b): unchanged-state T -> T Hub link replacement with buffered pre-reconnect values drops stale values.
        [
            pb.Update(values=make_values(11, 1300)),
            pb.Update(peer=make_peer(True, sim_state="Paused")),
        ],
        # Batch 3 (c): pure SIL Kit simulation_state change (Paused -> Running) preserves buffered values.
        [
            pb.Update(values=make_values(12, 1350)),
            pb.Update(peer=make_peer(True, sim_state="Running")),
        ],
        # Batch 4 (d): post-reconnect values arriving AFTER peer(True) in the same batch ARE delivered.
        [
            pb.Update(peer=make_peer(False, sim_state="Running")),
            pb.Update(peer=make_peer(True, sim_state="Running")),
            pb.Update(values=make_values(13, 1400)),
        ],
    ]

    batch_events: list[list[tuple]] = []
    current_events: list[tuple] = []

    class RecordingSink:
        def on_peers(self, peers, removed):
            current_events.append(
                ("peers", [(p.name, p.incarnation, p.connected, p.simulation_state) for p in peers], removed)
            )

        def on_samples(self, samples):
            current_events.append(("samples", {k: v.sequence for k, v in samples.items()}))

        def on_operations(self, ops):
            pass

        def on_time(self, t):
            pass

        def on_synced(self):
            current_events.append(("synced",))

        def on_dropped(self):
            pass

        def on_availability(self, peer, incarnation, states):
            pass

        def on_lost(self, reason, fatal):
            pass

    class DummyTimer:
        def cancel(self):
            pass

    src = control.GrpcSource(lib, "127.0.0.1:1", None)
    try:
        src._sink = RecordingSink()

        def stream_with_batch_drains():
            for batch in batches:
                src._scheduled = True  # suppress loop.call_soon_threadsafe during this batch
                yield from batch
                current_events.clear()
                src._take()
                batch_events.append(list(current_events))

        src._follow(stream_with_batch_drains(), DummyTimer())
    finally:
        src._channel.close()

    assert batch_events[0] == [("peers", [("Engine", "a", True, "Running")], []), ("synced",)]
    assert batch_events[1] == [
        ("peers", [("Engine", "a", False, "Running")], []),
        ("peers", [("Engine", "a", True, "Paused")], []),
    ]
    assert batch_events[2] == [("peers", [("Engine", "a", True, "Paused")], [])]
    assert batch_events[3] == [
        ("peers", [("Engine", "a", True, "Running")], []),
        ("samples", {"Engine": 12}),
    ]
    assert batch_events[4] == [
        ("peers", [("Engine", "a", False, "Running")], []),
        ("peers", [("Engine", "a", True, "Running")], []),
        ("samples", {"Engine": 13}),
    ]

    # 2. Loopback gRPC server + real GrpcSource + Variables end-to-end check across back-to-back F->T + stale values.
    q: queue.Queue[object | None] = queue.Queue()
    snapshot_omit = {"Engine": False}
    snapshot_calls = {"count": 0}

    class StreamServicer(rpc.ControlServiceServicer):
        def Watch(self, request, context):
            yield pb.Update(peer=make_peer(True, sim_state="Running"))
            yield pb.Update(time=pb.TimeState(now_ns=90 * MS, paused=True, running=True, ended=False))
            yield pb.Update(initial_done=True)
            while context.is_active():
                try:
                    item = q.get(timeout=0.05)
                except queue.Empty:
                    continue
                if item is None:
                    break
                yield item

        def GetSnapshot(self, request, context):
            snapshot_calls["count"] += 1
            pv = pb.PeerValues(peer="Engine", incarnation="a")
            if not snapshot_omit["Engine"]:
                pv.snapshot.CopyFrom(pb.Snapshot(time_ns=90 * MS, sequence=9, values=[pb.Value(i=1200)]))
            return pb.GetSnapshotReply(
                time=pb.TimeState(now_ns=100 * MS, paused=True, running=True, ended=False),
                values=[pv],
                consistent=True,
                settled=True,
            )

    srv = grpc_mod.server(futures.ThreadPoolExecutor(max_workers=2))
    rpc.add_ControlServiceServicer_to_server(StreamServicer(), srv)
    port = srv.add_insecure_port("127.0.0.1:0")
    srv.start()

    async def main_e2e() -> None:
        v = Variables("run-1", lambda _msgs: None)
        grpc_src = control.GrpcSource(lib, f"127.0.0.1:{port}", None)
        v.connect(grpc_src)
        try:
            for _ in range(100):
                if v.state == "ready":
                    break
                await asyncio.sleep(0.01)
            assert v.state == "ready"
            await v.refresh()
            watch = Watch(1, None, 0.02, 0.0, lambda _w: None)
            m0 = v.values_message(watch)
            assert (m0["paused"], m0["peers"]["Engine"]["values"]["rpm"]) == (True, 1200)

            # Back-to-back stale values + F -> T reconnect while Hub omits GetSnapshot (has_live_sample=false).
            snapshot_omit["Engine"] = True
            q.put(pb.Update(values=make_values(10, 1250)))
            q.put(pb.Update(peer=make_peer(False, sim_state="Running")))
            q.put(pb.Update(peer=make_peer(True, sim_state="Paused")))
            q.put(pb.Update(time=pb.TimeState(now_ns=100 * MS, paused=True, running=True, ended=False)))
            for _ in range(100):
                if "Engine" in v._awaiting_live_sample and v.peers["Engine"].simulation_state == "Paused":
                    break
                await asyncio.sleep(0.01)
            assert "Engine" in v._awaiting_live_sample
            assert v.peers["Engine"].connected is True

            snapshot_calls["count"] = 0
            for _ in range(6):
                await v.refresh()
                await asyncio.sleep(0.01)
            m1 = v.values_message(watch)
            assert (m1["paused"], m1["sim_ms"]) == (True, 100)
            assert m1["peers"]["Engine"]["values"]["rpm"] in (1200, 1250)
            assert snapshot_calls["count"] == 1
        finally:
            q.put(None)
            await v.close()

    try:
        asyncio.run(main_e2e())
    finally:
        srv.stop(grace=0)


def test_read_snapshot_settle_fallback_does_not_blacklist_too_large_or_fake_paused(fake) -> None:
    """RESOURCE_EXHAUSTED (waiting slots) and DEADLINE_EXCEEDED on settle_timeout_ms > 0
    fall back once to settle_timeout_ms=0 without classifying as 'too-large' or emitting paused=True when unsettled."""
    import grpc

    from vehicle_sil_gui.variables import Variables, Watch

    server = fake()
    server.step(0)
    server.step(100)
    server.set_time(200, True)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, None)
        v = Variables("run-1", lambda _msgs: None)
        v.connect(source)
        try:
            for _ in range(100):
                if v.state == "ready":
                    break
                await asyncio.sleep(0.01)
            assert v.state == "ready"

            # 1. Bounded settle_timeout_ms (capped at 500 ms) is sent and settled=True is propagated.
            server.snapshot_requests.clear()
            snap = await source.read_snapshot(["Engine"], 2.0)
            assert [r.settle_timeout_ms for r in server.snapshot_requests] == [500]
            assert snap.consistent is True and snap.settled is True

            # 2. Waiting-slot RESOURCE_EXHAUSTED on settle_timeout_ms > 0 falls back once to settle_timeout_ms=0
            #    with settled=False -> NOT blacklisted in _too_large and values_message has paused=False.
            server.snapshot_requests.clear()
            server.snapshot_settled = False

            def reject_waiting_slots(request, context):
                if request.settle_timeout_ms > 0:
                    context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, "too many waiting calls")

            server.snapshot_error = reject_waiting_slots
            v.unsettle()
            await v.refresh({"Engine"})
            assert [r.settle_timeout_ms for r in server.snapshot_requests] == [500, 0]
            assert "Engine" not in v._too_large
            assert v._read_failures == 0
            watch = Watch(1, None, 0.02, 0.0, lambda _w: None)
            msg = v.values_message(watch)
            assert msg["paused"] is False
            assert msg["peers"]["Engine"]["values"]["engine.speed"] == 100

            # 3. DEADLINE_EXCEEDED on settle_timeout_ms > 0 falls back once to settle_timeout_ms=0
            #    with settled=False -> live values kept, _read_failures stays 0, paused=False.
            server.snapshot_requests.clear()

            def settle_deadline(request, context):
                if request.settle_timeout_ms > 0:
                    context.abort(grpc.StatusCode.DEADLINE_EXCEEDED, "the snapshot did not settle in time")

            server.snapshot_error = settle_deadline
            v.unsettle()
            await v.refresh({"Engine"})
            assert [r.settle_timeout_ms for r in server.snapshot_requests] == [500, 0]
            assert "Engine" not in v._too_large
            assert v._read_failures == 0
            assert v.values_message(watch)["paused"] is False

            # 4. Short-timeout caller (timeout_s <= 0.5) caps settle_timeout_ms strictly below timeout_s
            #    so the server settle timeout returns before the client deadline and falls back cleanly.
            server.snapshot_requests.clear()
            server.snapshot_settled = False
            server.snapshot_error = settle_deadline
            short_snap = await source.read_snapshot(["Engine"], 0.3)
            assert [r.settle_timeout_ms for r in server.snapshot_requests] == [150, 0]
            assert short_snap.consistent is True and short_snap.settled is False

            # 5. Genuine reply-too-large RESOURCE_EXHAUSTED on settle_timeout_ms=0 still maps to "too-large".
            server.snapshot_error = None
            server.snapshot_settled = None
            server.snapshot_requests.clear()
            server.max_snapshot_bytes = 10
            with pytest.raises(SourceError) as err:
                await source.read_snapshot(["Engine"], 2.0)
            assert err.value.kind == "too-large"
            assert [r.settle_timeout_ms for r in server.snapshot_requests] == [500, 0]
        finally:
            server.snapshot_error = None
            server.snapshot_settled = None
            server.max_snapshot_bytes = 4 * 1024 * 1024
            await v.close()

    asyncio.run(main())


def test_read_operation_rejects_out_of_uint64_range_without_value_error(fake) -> None:
    """GrpcSource.read_operation guards uint64 bounds so seq >= 2^64 or < 0 never leaks protobuf ValueError."""
    server = fake(token=TOKEN)

    async def main() -> None:
        source = control.GrpcSource(library(), server.address, TOKEN)
        sink = Sink()
        source.start(sink)
        try:
            await sink.until("synced")
            assert await source.read_operation((1 << 64) - 1, 2) is None
            assert await source.read_operation(1 << 64, 2) is None
            assert await source.read_operation(-1, 2) is None
            assert await source.wait_queued(1 << 64, 2) is None
        finally:
            await source.close()

    asyncio.run(main())


def test_grpc_source_write_uses_shared_ordered_builder_and_single_deadline(
    control_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GrpcSource.write shares build_write_request (preserving order, duplicate keys, at_ns=0 vs None,
    late='apply'/'reject') and wait_queued/write/read_snapshot enforce single monotonic deadlines without
    +0.5s padding or expired-deadline resurrection."""
    lib = library()
    pb = lib.pb

    async def main() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [50.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        source = control.GrpcSource(lib, "127.0.0.1:1", None)
        dispatched: list[tuple[str, object, float]] = []

        async def fake_unary(method, request, timeout_s: float, **_kw):
            name = (
                "Ping" if method is source._stub.Ping else (
                    "WriteBound" if method is source._stub.WriteBound else (
                        "WaitOperation" if method is source._stub.WaitOperation else "GetSnapshot"
                    )
                )
            )
            dispatched.append((name, request, timeout_s))
            if name == "Ping":
                return pb.PingReply(features=["bound-write-v1"])
            if name == "WriteBound":
                return pb.WriteReply(seq=sum(1 for n, _, _ in dispatched if n == "WriteBound"))
            if name == "WaitOperation":
                return pb.Operation(
                    seq=request.seq,
                    done=False,
                    targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                )
            fake_now[0] += 5.0
            raise SourceError("timeout", "DEADLINE_EXCEEDED: the snapshot did not settle in time")

        source._unary = fake_unary  # type: ignore[method-assign]
        try:
            # 1. Duplicate (peer, name) rows and exact ordering are preserved; at_ns=0 vs None distinct;
            #    late="apply" -> LATE_POLICY_APPLY_NEXT, late="reject" -> LATE_POLICY_REJECT.
            seq1 = await source.write(
                [("Engine", "x", 10), ("Body", "flag", True), ("Engine", "x", 20), ("Engine", "mode", "on")],
                0,
                "apply",
                1.5,
                targets={"Engine": ("e1", 1), "Body": ("b1", 2)},
            )
            assert seq1 == 1
            _, req1, t1 = dispatched[-1]
            assert t1 == pytest.approx(1.5)
            assert req1.HasField("at_ns") and req1.at_ns == 0
            assert req1.late == pb.LATE_POLICY_APPLY_NEXT
            assert [(w.peer, w.name) for w in req1.writes] == [
                ("Engine", "x"),
                ("Body", "flag"),
                ("Engine", "x"),
                ("Engine", "mode"),
            ]
            assert (req1.writes[0].value.i, req1.writes[1].value.b, req1.writes[2].value.i, req1.writes[3].item) == (
                10,
                True,
                20,
                "on",
            )

            seq2 = await source.write([("Engine", "x", 30)], None, "reject", 2.0, targets={"Engine": ("e1", 1)})
            assert seq2 == 2
            _, req2, t2 = dispatched[-1]
            assert t2 == pytest.approx(2.0)
            assert not req2.HasField("at_ns")
            assert req2.late == pb.LATE_POLICY_REJECT

            with pytest.raises(ValueError, match="late"):
                await source.write([("Engine", "x", 1)], None, "bogus", 1.0, targets={"Engine": ("e1", 1)})

            # 2. wait_queued passes exact remaining timeout (NO +0.5s padding) and exact ceil ms.
            op_info = await source.wait_queued(1, 0.25)
            assert op_info is not None and op_info.seq == 1
            name_w, req_w, t_w = dispatched[-1]
            assert name_w == "WaitOperation"
            assert req_w.timeout_ms == 250
            assert t_w == pytest.approx(0.25)

            # 3. Non-positive timeout_s fails before dispatch with 0 RPCs (no 1 ms resurrection).
            before = len(dispatched)
            for bad_timeout in (0.0, -0.5, float("nan"), float("inf")):
                with pytest.raises(SourceError) as e_write:
                    await source.write([("Engine", "x", 1)], None, "reject", bad_timeout, targets={"Engine": ("e1", 1)})
                assert e_write.value.kind == "timeout"
                with pytest.raises(SourceError) as e_wait:
                    await source.wait_queued(1, bad_timeout)
                assert e_wait.value.kind == "timeout"
                with pytest.raises(SourceError) as e_snap:
                    await source.read_snapshot(["Engine"], bad_timeout)
                assert e_snap.value.kind == "timeout"
            assert len(dispatched) == before

            # 4. read_snapshot does NOT resurrect a 0.2s fallback RPC when overall deadline already expired.
            before_snap = len(dispatched)
            with pytest.raises(SourceError) as e_snap_exp:
                await source.read_snapshot(["Engine"], 1.0, settle=True)
            assert e_snap_exp.value.kind == "timeout"
            assert len(dispatched) == before_snap + 1

            # 5. Clock expiring during build_write_request prevents physical _unary dispatch.
            orig_builder = control.build_write_request

            def slow_builder(*args, **kwargs):
                fake_now[0] += 2.0
                return orig_builder(*args, **kwargs)

            monkeypatch.setattr(control, "build_write_request", slow_builder)
            before_slow = len(dispatched)
            with pytest.raises(SourceError) as e_slow:
                await source.write([("Engine", "x", 1)], None, "reject", 1.0, targets={"Engine": ("e1", 1)})
            assert e_slow.value.kind == "timeout"
            assert len(dispatched) == before_slow
        finally:
            await source.close()

    asyncio.run(main())


@pytest.mark.parametrize("path", ["normal", "step-write"])
@pytest.mark.parametrize("order", ["before", "batch", "split"])
def test_x6_recording_apply_order_across_paths_and_notification_orderings(
    control_env, path: str, order: str
) -> None:
    """X6 permanent regression: request 9 ms value 10 and 1 ms value 20 both applied at 10 ms produce
    1 YAML entry at 10 ms with final value 10 across all 3 notification orderings (pre-ack before Write
    reply, reverse-order batched, reverse-order split) on both normal write x2 and normal write +
    StepCoordinator._run_stage_write."""
    from types import SimpleNamespace as NS
    import yaml

    from vehicle_sil_gui.recording import Recording
    from vehicle_sil_gui.run_manager import RunManager
    from vehicle_sil_gui.step_coordinator import StepCoordinator
    from vehicle_sil_gui.variables import READY, Variables

    lib = library()
    pb = lib.pb

    async def main() -> None:
        rec = Recording()

        def emit(messages: list[dict]) -> None:
            for msg in messages:
                if msg.get("type") == "operation":
                    rec.on_operation(msg)

        v = Variables("run-x6", emit)
        v.state = READY
        src = control.GrpcSource(lib, "127.0.0.1:1", None)
        v.source = src
        v.check_write = lambda body: (  # type: ignore[method-assign]
            [("Engine", "x", body["writes"]["Engine"]["x"])],
            {"Engine": ("e1", 1)},
            body["at_ms"] * MS,
            "reject",
        )
        run = NS(
            variables=v,
            recording=rec,
            session=NS(
                id="run-x6",
                state="running",
                launcher_running=True,
                launcher_state=None,
                scenario=None,
                scenario_handed_over=False,
                stop="none",
                phase="running",
                result=None,
            ),
            handle=NS(can_send=lambda: True),
        )
        host = NS(current=run, closing=False, instance="inst-1", _starting=False, _normal_writes_in_flight={})
        host.step_coord = StepCoordinator(host)

        def proto_op(seq: int, *, done: bool) -> object:
            if done:
                target = pb.TargetResult(
                    peer="Engine",
                    status=pb.TARGET_STATUS_APPLIED,
                    applied_at_ns=10 * MS,
                    applied_writes=1,
                )
            else:
                target = pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)
            return pb.Operation(seq=seq, done=done, targets=[target])

        seq_counter = 0
        encoded_writes: list[tuple[int, int, int, int]] = []

        async def fake_unary(method, request, timeout_s: float, **_kw):
            nonlocal seq_counter
            if method is src._stub.Ping:
                return pb.PingReply(features=["bound-write-v1"])
            if method is src._stub.WriteBound:
                seq_counter += 1
                encoded_writes.append((seq_counter, request.at_ns, request.writes[0].value.i, request.late))
                if order == "before":
                    v.on_operations([src._operation(proto_op(seq_counter, done=True))])
                return pb.WriteReply(seq=seq_counter)
            return proto_op(request.seq, done=False)

        src._unary = fake_unary  # type: ignore[method-assign]
        try:
            r1 = await RunManager.write_variables(
                host, {"instance": "inst-1", "run_id": "run-x6", "writes": {"Engine": {"x": 10}}, "at_ms": 9}
            )
            assert r1["operation"] == 1 and r1["all_queued"] is True

            if path == "normal":
                r2 = await RunManager.write_variables(
                    host, {"instance": "inst-1", "run_id": "run-x6", "writes": {"Engine": {"x": 20}}, "at_ms": 1}
                )
                seq2 = r2["operation"]
                assert r2["all_queued"] is True
            else:
                step = NS(
                    deadline=asyncio.get_running_loop().time() + 3.0,
                    stop_event=asyncio.Event(),
                    shutdown_event=asyncio.Event(),
                    stop_requested=False,
                    pause_requested=False,
                    run_ended=False,
                    mutated=False,
                    operation_seq=None,
                    expected_epoch=None,
                    confirmed_window=None,
                    is_caller_gone=lambda: False,
                )
                await host.step_coord._run_stage_write(
                    run, step, [("Engine", "x", 20)], {"Engine": ("e1", 1)}, 1 * MS, "reject", 3000
                )
                seq2 = step.operation_seq
            assert seq2 == 2

            assert encoded_writes == [
                (1, 9 * MS, 10, pb.LATE_POLICY_REJECT),
                (2, 1 * MS, 20, pb.LATE_POLICY_REJECT),
            ]

            if order == "batch":
                v.on_operations([src._operation(proto_op(2, done=True)), src._operation(proto_op(1, done=True))])
            elif order == "split":
                v.on_operations([src._operation(proto_op(2, done=True))])
                v.on_operations([src._operation(proto_op(1, done=True))])

            rendered = rec.to_json("run-x6", "sim.yaml", "running", {})
            assert (rendered["writes"], rendered["omitted"], rendered["steps"]) == (1, 0, 1)
            loaded = yaml.safe_load(rendered["yaml"])
            assert loaded["steps"] == [{"at_ms": 10, "set": {"Engine.x": 10}}]
        finally:
            await src.close()

    asyncio.run(main())


@pytest.mark.parametrize("path", ["normal", "step-write"])
def test_a5_expired_deadline_after_write_skips_wait_preserves_seq_and_recovers(
    control_env, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    """When monotonic clock advances past deadline right after Write returns seq=1:
    - fails with 504 write-timeout preserving seq=1 (and operation_record for step-write),
    - issues 0 WaitOperation RPCs for seq=1,
    - late Watch notification does not turn seq=1 into success while still recording into Recording,
    - immediate next independent write succeeds with seq=2 (and X6 apply order keeps value 10)."""
    from types import SimpleNamespace as NS
    import yaml

    from vehicle_sil_gui.recording import Recording
    from vehicle_sil_gui.refusal import Refused
    from vehicle_sil_gui.run_manager import RunManager
    from vehicle_sil_gui.step_coordinator import StepCoordinator
    from vehicle_sil_gui.variables import READY, Variables

    lib = library()
    pb = lib.pb

    async def main() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [10.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        rec = Recording()

        def emit(messages: list[dict]) -> None:
            for msg in messages:
                if msg.get("type") == "operation":
                    rec.on_operation(msg)

        v = Variables("run-exp", emit)
        v.state = READY
        src = control.GrpcSource(lib, "127.0.0.1:1", None)
        v.source = src
        v.check_write = lambda body: (  # type: ignore[method-assign]
            [("Engine", "x", body["writes"]["Engine"]["x"])],
            {"Engine": ("e1", 1)},
            body["at_ms"] * MS,
            "reject",
        )
        run = NS(
            variables=v,
            recording=rec,
            session=NS(
                id="run-exp",
                state="running",
                launcher_running=True,
                launcher_state=None,
                scenario=None,
                scenario_handed_over=False,
                stop="none",
                phase="running",
                result=None,
            ),
            handle=NS(can_send=lambda: True),
        )
        host = NS(current=run, closing=False, instance="inst-1", _starting=False, _normal_writes_in_flight={})
        host.step_coord = StepCoordinator(host)

        def proto_op(seq: int, *, done: bool) -> object:
            if done:
                target = pb.TargetResult(
                    peer="Engine",
                    status=pb.TARGET_STATUS_APPLIED,
                    applied_at_ns=10 * MS,
                    applied_writes=1,
                )
            else:
                target = pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)
            return pb.Operation(seq=seq, done=done, targets=[target])

        seq_counter = 0
        wait_rpcs: list[tuple[int, float]] = []

        async def fake_unary(method, request, timeout_s: float, **_kw):
            nonlocal seq_counter
            if method is src._stub.Ping:
                return pb.PingReply(features=["bound-write-v1"])
            if method is src._stub.WriteBound:
                seq_counter += 1
                if seq_counter == 1:
                    fake_now[0] += 60.0
                return pb.WriteReply(seq=seq_counter)
            wait_rpcs.append((request.seq, timeout_s))
            return proto_op(request.seq, done=False)

        src._unary = fake_unary  # type: ignore[method-assign]
        try:
            if path == "normal":
                with pytest.raises(Refused) as exc:
                    await RunManager.write_variables(
                        host, {"instance": "inst-1", "run_id": "run-exp", "writes": {"Engine": {"x": 10}}, "at_ms": 9}
                    )
                assert (exc.value.status, exc.value.code, exc.value.detail) == (
                    504,
                    "write-timeout",
                    {"operation": 1, "state": "sent"},
                )
                assert host._normal_writes_in_flight == {}
            else:
                step = NS(
                    deadline=fake_now[0] + 3.0,
                    stop_event=asyncio.Event(),
                    shutdown_event=asyncio.Event(),
                    stop_requested=False,
                    pause_requested=False,
                    run_ended=False,
                    mutated=False,
                    operation_seq=None,
                    expected_epoch=None,
                    confirmed_window=None,
                    is_caller_gone=lambda: False,
                )
                with pytest.raises(Refused) as exc:
                    await host.step_coord._run_stage_write(
                        run, step, [("Engine", "x", 10)], {"Engine": ("e1", 1)}, 9 * MS, "reject", 3000
                    )
                assert (exc.value.status, exc.value.code) == (504, "write-timeout")
                assert exc.value.detail is not None
                assert exc.value.detail["mutated"] is True
                assert exc.value.detail["operation"]["seq"] == 1
                assert exc.value.detail["operation"]["state"] == "sent"

            # Zero WaitOperation RPCs sent for expired seq=1, and FIFO locks released.
            assert wait_rpcs == []
            assert not v._writing.locked() and not v._write_slots.locked()

            # Immediate subsequent independent write succeeds with seq=2 (exact budget, no +0.5s padding).
            r2 = await RunManager.write_variables(
                host, {"instance": "inst-1", "run_id": "run-exp", "writes": {"Engine": {"x": 20}}, "at_ms": 1}
            )
            assert r2["operation"] == 2 and r2["all_queued"] is True
            assert len(wait_rpcs) == 1
            assert wait_rpcs[0][0] == 2 and wait_rpcs[0][1] == pytest.approx(v.limits.write_timeout_s)

            # Late Watch notifications arrive in reverse order -> both recorded with X6 priority (10 wins).
            v.on_operations([src._operation(proto_op(2, done=True))])
            v.on_operations([src._operation(proto_op(1, done=True))])
            rendered = rec.to_json("run-exp", "sim.yaml", "running", {})
            assert (rendered["writes"], rendered["omitted"], rendered["steps"]) == (1, 0, 1)
            assert yaml.safe_load(rendered["yaml"])["steps"] == [{"at_ms": 10, "set": {"Engine.x": 10}}]
        finally:
            await src.close()

    asyncio.run(main())


def test_grpc_source_bound_write_feature_guard_and_caching(control_env) -> None:
    """GrpcSource.write() verifies PingReply.features=='bound-write-v1' before sending any write RPC:
    - old 0.14.0/v1 server (features=[], WriteBound UNIMPLEMENTED, legacy Write name-only) refuses with
      SourceError('unsupported-server') and 0 Write / 0 WriteBound RPCs;
    - server falsely advertising bound-write-v1 without WriteBound maps UNIMPLEMENTED to
      SourceError('unsupported-server') with 0 legacy Write fallback and resets verification;
    - new server verifies Ping once per run (0 extra Ping on subsequent writes) and calls WriteBound only."""
    import fake_control

    lib = library()

    # 1. Old 0.14.0/v1 server: features=[], WriteBound UNIMPLEMENTED, legacy Write accepts target-less writes.
    old_srv = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine")},
        features=(),
        has_write_bound=False,
        allow_legacy_targetless_write=True,
    )
    old_srv.values["Engine"][1] = 20.0
    old_addr = old_srv.start()

    # 2. Lying server: advertises bound-write-v1, but WriteBound is UNIMPLEMENTED.
    lying_srv = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine")},
        features=("bound-write-v1",),
        has_write_bound=False,
        allow_legacy_targetless_write=True,
    )
    lying_srv.values["Engine"][1] = 20.0
    lying_addr = lying_srv.start()

    # 3. New server: advertises bound-write-v1 and implements WriteBound.
    new_srv = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine")},
        features=("bound-write-v1",),
        has_write_bound=True,
    )
    new_addr = new_srv.start()

    async def main() -> None:
        src_old = control.GrpcSource(lib, old_addr, None)
        try:
            with pytest.raises(SourceError) as exc_old:
                await src_old.write([("Engine", "engine.demand", 66.0)], None, "reject", 5.0, targets={"Engine": ("1", 1)})
            assert exc_old.value.kind == "unsupported-server"
            assert old_srv.calls.count("Ping") == 1
            assert old_srv.calls.count("Write") == 0
            assert old_srv.calls.count("WriteBound") == 0
            assert old_srv.values["Engine"][1] == 20.0
        finally:
            await src_old.close()

        src_lying = control.GrpcSource(lib, lying_addr, None)
        try:
            with pytest.raises(SourceError) as exc_lying:
                await src_lying.write([("Engine", "engine.demand", 66.0)], None, "reject", 5.0, targets={"Engine": ("1", 1)})
            assert exc_lying.value.kind == "unsupported-server"
            assert src_lying._bound_write_verified is False
            assert lying_srv.calls.count("Ping") == 1
            assert lying_srv.calls.count("Write") == 0
            assert lying_srv.calls.count("WriteBound") == 1
            assert lying_srv.values["Engine"][1] == 20.0
        finally:
            await src_lying.close()

        src_new = control.GrpcSource(lib, new_addr, None)
        try:
            seq1 = await src_new.write([("Engine", "engine.demand", 30.0)], None, "reject", 5.0, targets={"Engine": ("1", 1)})
            seq2 = await src_new.write([("Engine", "engine.demand", 40.0)], None, "reject", 5.0, targets={"Engine": ("1", 1)})
            assert (seq1, seq2) == (1, 2)
            assert src_new._bound_write_verified is True
            assert new_srv.calls.count("Ping") == 1
            assert new_srv.calls.count("Write") == 0
            assert new_srv.calls.count("WriteBound") == 2
        finally:
            await src_new.close()

    try:
        asyncio.run(main())
    finally:
        old_srv.stop()
        lying_srv.stop()
        new_srv.stop()


def test_grpc_source_does_not_reconnect_watch_after_terminal_ended_time(control_env) -> None:
    """Once Watch observes TimeState.ended=True, GrpcSource._read_loop() must deliver the stream's
    end without opening a spurious second Watch stream (on clean EOF or RpcError), while unary RPCs
    continue working until close() and non-ended transient disconnects still reconnect."""
    from types import SimpleNamespace

    lib = library()
    pb = lib.pb

    class _FakeRpcError(lib.grpc.RpcError):
        def __init__(self, code, details: str):
            super().__init__()
            self._code = code
            self._details = details

        def code(self):
            return self._code

        def details(self):
            return self._details

        def trailing_metadata(self):
            return ()

    class _FakeWatchCall:
        def __init__(self, items, exc=None):
            self._items = items
            self._exc = exc

        def cancel(self):
            pass

        def __iter__(self):
            yield from self._items
            if self._exc is not None:
                raise self._exc

    class _RecordingSink:
        def __init__(self):
            self.events: list[tuple[str, object]] = []
            self.lost_event = asyncio.Event()
            self.lost_count = 0

        def on_peers(self, peers, removed):
            self.events.append(("peers", [(p.name, p.connected, p.incarnation, p.connection_id) for p in peers]))

        def on_availability(self, name, incarnation, states):
            self.events.append(("availability", name))

        def on_samples(self, samples):
            self.events.append(("samples", sorted(samples)))

        def on_operations(self, operations):
            self.events.append(("operations", [o.seq for o in operations]))

        def on_time(self, info):
            self.events.append(("time", info.ended))

        def on_synced(self):
            self.events.append(("synced", True))

        def on_dropped(self):
            self.events.append(("dropped", True))

        def on_lost(self, reason, fatal):
            self.events.append(("lost", fatal))
            self.lost_count += 1
            self.lost_event.set()

    async def run_case(*, ended: bool, stream_exc, expect_watch_calls: int) -> None:
        watch_calls = 0
        second_watch_seen = asyncio.Event()
        loop = asyncio.get_running_loop()
        src = control.GrpcSource(lib, "127.0.0.1:1", None, run_id="run-watch-end")

        def fake_watch(request, metadata=None):
            nonlocal watch_calls
            watch_calls += 1
            if watch_calls == 1:
                return _FakeWatchCall(
                    [
                        pb.Update(peer=pb.PeerInfo(
                            participant="Engine", incarnation="1", connected=True,
                            has_agent=True, virtual_time=True, connection_id=1,
                        )),
                        pb.Update(time=pb.TimeState(
                            now_ns=200_000_000, paused=not ended, running=not ended, ended=ended, time_epoch=3,
                        )),
                        pb.Update(initial_done=True),
                    ],
                    exc=stream_exc,
                )
            loop.call_soon_threadsafe(second_watch_seen.set)
            raise _FakeRpcError(lib.grpc.StatusCode.UNAUTHENTICATED, "stop-reconnect")

        class _DoneFuture:
            def __init__(self, reply):
                self._reply = reply

            def add_done_callback(self, cb):
                cb(self)

            def result(self):
                return self._reply

            def cancel(self):
                return False

        def fake_get_snapshot_future(request, timeout=None, metadata=None):
            return _DoneFuture(
                pb.GetSnapshotReply(
                    time=pb.TimeState(now_ns=200_000_000, paused=False, running=False, ended=True, time_epoch=3),
                    values=[],
                    consistent=False,
                    settled=False,
                )
            )

        src._stub = SimpleNamespace(
            Watch=fake_watch,
            GetSnapshot=SimpleNamespace(future=fake_get_snapshot_future),
        )
        sink = _RecordingSink()
        src.start(sink)
        try:
            await asyncio.wait_for(sink.lost_event.wait(), timeout=scaled(5.0))
            assert src._thread_done is not None
            await asyncio.wait_for(src._thread_done.wait(), timeout=scaled(5.0))
            assert watch_calls == expect_watch_calls
            assert ("time", ended) in sink.events
            assert ("lost", False) in sink.events
            if ended:
                assert not second_watch_seen.is_set()
                # Unary final-read RPCs must still work on the channel after Watch exits on ended=True.
                snap = await src.read_snapshot([], timeout_s=1.0, settle=False)
                assert snap.time.ended is True
            else:
                assert second_watch_seen.is_set()
        finally:
            await src.close()

    async def main() -> None:
        # 1. Clean EOF after TimeState.ended=True -> no reconnect.
        await run_case(ended=True, stream_exc=None, expect_watch_calls=1)
        # 2. UNAVAILABLE RpcError after TimeState.ended=True -> no reconnect.
        await run_case(
            ended=True,
            stream_exc=_FakeRpcError(lib.grpc.StatusCode.UNAVAILABLE, "shutting down"),
            expect_watch_calls=1,
        )
        # 3. Control check: transient UNAVAILABLE while ended=False still reconnects.
        await run_case(
            ended=False,
            stream_exc=_FakeRpcError(lib.grpc.StatusCode.UNAVAILABLE, "transient"),
            expect_watch_calls=2,
        )

    asyncio.run(main())




