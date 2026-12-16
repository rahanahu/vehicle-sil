"""Unit and HTTP integration tests for `GET /api/runs/{run_id}/snapshot`."""

from __future__ import annotations

import asyncio

import pytest
from conftest import CONFIGS
from fake_runtime import in_process_gui

from vehicle_sil_gui.contracts import RunSnapshotResponse
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, SourceError, TimeInfo
from vehicle_sil_gui.variables import MAX_SETTLE_ATTEMPTS, Watch

MS = 1_000_000


class _SnapshotSource:
    """Controllable in-process Variable Source for GET /api/runs/{run_id}/snapshot tests."""

    def __init__(self) -> None:
        self.sink = None
        self.calls: list[tuple[list[str], bool]] = []
        self.time = TimeInfo(0, True, False, False, holding=True, time_epoch=0)
        self.samples: dict[str, ListSample | None] = {}
        self.peer_settled: dict[str, bool] = {}
        self.peer_availability: dict[str, dict[str, str]] = {}
        self.peer_connected: dict[str, bool] = {}
        self.consistent = True
        self.on_read = None
        self.fail_next: SourceError | None = None
        self.read_entered = asyncio.Event()
        self.release_read = asyncio.Event()
        self.release_read.set()
        self.closed = False

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        self.calls.append((list(peers), settle))
        self.read_entered.set()
        await self.release_read.wait()
        if self.fail_next is not None:
            err, self.fail_next = self.fail_next, None
            raise err
        if self.on_read is not None:
            self.on_read(self)
        settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
        return SnapshotInfo(
            time=self.time,
            samples={p: self.samples.get(p) for p in peers},
            consistent=self.consistent,
            settled=self.consistent and all(settled_map.values()),
            peer_settled=settled_map,
            peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
            peer_connected={p: self.peer_connected[p] for p in peers if p in self.peer_connected},
        )

    async def read_operation(self, seq: int, timeout_s: float):
        return None

    async def wait_queued(self, seq: int, timeout_s: float):
        return None

    async def write(self, writes, at_ns, late, timeout_s):
        return 1

    async def close(self) -> None:
        self.closed = True


def _ok_allowed() -> dict[str, dict]:
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    return {k: dict(ok) for k in ("pause", "resume", "step", "speed", "run_until", "stop", "write")}


def _emit_state(
    fake_run,
    *,
    rev: int,
    phase: str = "running",
    paused: bool,
    paused_at_ms: int | None,
    holding: bool = False,
    time_epoch: int = 0,
) -> None:
    fake_run.emit(
        "state",
        run=fake_run.spec.config,
        rev=rev,
        phase=phase,
        paused=paused,
        paused_at_ms=paused_at_ms,
        paused_at_ns=None if paused_at_ms is None else paused_at_ms * MS,
        holding=holding,
        time_epoch=time_epoch,
        speed=1,
        pacing="on-time",
        stop={"requests": 0, "by": None},
        scenario=False,
        handed_over=False,
        scenario_over_at_ms=None,
        allowed=_ok_allowed(),
        outside=[],
    )


def test_run_snapshot_all_status_branches_and_query_validation() -> None:
    """Covers all decision branches (503, 400, 409 session-changed, 404, 409 not-ready, 409 not-paused, 200)."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            # Start run (variables start in state="connecting")
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200, started
            run_id = started["run_id"]
            inst = started["instance"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()

            # 2. Query validation errors (unknown key ?peers=, empty ?peer=, duplicate ?instance=, empty ?instance=)
            for qs in (
                "peers=Engine",
                "peer=",
                f"instance={inst}&instance={inst}",
                "instance=",
                "unknown_key=1",
            ):
                code, err = await env.client.get(f"api/runs/{run_id}/snapshot?{qs}")
                assert code == 400 and err["error"]["code"] == "invalid-field", (qs, code, err)
                assert err["error"]["detail"] is None

            # 3. Mismatched instance -> 409 session-changed
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot?instance=wrong-instance")
            assert code == 409 and err["error"]["code"] == "session-changed"
            assert err["error"]["detail"] is None

            # 4. Unknown run_id -> 404 not-found
            code, err = await env.client.get("api/runs/no-such-run/snapshot")
            assert code == 404 and err["error"]["code"] == "not-found"
            assert err["error"]["detail"] is None

            # 5. variables.state == "connecting" -> 409 variables-not-ready
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 409 and err["error"]["code"] == "variables-not-ready"
            assert err["error"]["detail"] == {"state": "connecting"}

            # variables.state == "failed" -> 409 variables-not-ready
            assert env.server.runs.current is not None
            env.server.runs.current.variables.fail("control server unreachable")
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 409 and err["error"]["code"] == "variables-not-ready"
            assert err["error"]["detail"] == {"state": "failed"}

            # variables.state == "off" -> 409 variables-not-ready
            env.server.runs.current.variables.set_off("disabled")
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 409 and err["error"]["code"] == "variables-not-ready"
            assert err["error"]["detail"] == {"state": "off"}

            # Bring variables to ready
            env.server.runs.current.variables.expect()
            fake_run.emit("control_server", address="127.0.0.1:50051", tls=False, credentials="")
            assert len(sources) == 1
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo(
                    "Engine", "e1", True,
                    [
                        {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
                        {"name": "engine.throttle", "type": "real", "role": "input"},
                    ],
                    virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS,
                ),
                PeerInfo(
                    "Dashboard", "d1", True,
                    [{"name": "dash.rpm", "type": "integer", "role": "output"}],
                    virtual_time=True, step_ns=10 * MS, sample_period_ns=0,
                ),
            ], [])
            src.time = TimeInfo(10 * MS, False, True, False, holding=False, time_epoch=1)
            src.consistent = False
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=False, paused_at_ms=None, holding=False, time_epoch=1)

            # 6. Active run running (!paused && !ended) -> 409 not-paused (both mixed and all-unknown 0-RPC)
            src.calls.clear()
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine&peer=Ghost")
            assert code == 409 and err["error"]["code"] == "not-paused", (code, err)
            assert err["error"]["detail"] is None

            src.calls.clear()
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost")
            assert code == 409 and err["error"]["code"] == "not-paused", (code, err)
            assert src.calls == []

            # 7. Active run running without ?peer= -> 409 not-paused
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 409 and err["error"]["code"] == "not-paused"
            assert err["error"]["detail"] is None

            # 8. Paused -> 200 OK (all peers, then filtered ?peer=Engine)
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = True
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [1500.0, 50.0])
            src.samples["Dashboard"] = ListSample("d1", 10 * MS, 2, [1500])
            src.peer_settled = {"Engine": True, "Dashboard": True}
            src.peer_availability = {"Engine": {"engine.speed": "inactive", "engine.throttle": "active"}}
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot?instance={inst}")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert snap["instance"] == inst
            assert snap["run_id"] == run_id
            assert snap["run_state"] == "paused"
            assert (snap["sim_ms"], snap["sim_ns"], snap["time_epoch"], snap["holding"]) == (10, 10 * MS, 2, False)
            assert set(snap["peers"]) == {"Engine", "Dashboard"}
            eng = snap["peers"]["Engine"]
            assert eng["status"] == "observed"
            assert (eng["connected"], eng["virtual_time"], eng["step_ns"], eng["sample_period_ns"]) == (
                True, True, 10 * MS, 10 * MS
            )
            assert (eng["sample_ms"], eng["sample_ns"], eng["sample_seq"]) == (10, 10 * MS, 2)
            assert eng["values"] == {"engine.speed": 1500.0, "engine.throttle": 50.0}
            assert eng["availability"] == {"engine.speed": "inactive", "engine.throttle": "active"}

            src.calls.clear()
            code, filtered = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine")
            assert code == 200, filtered
            RunSnapshotResponse.model_validate(filtered)
            assert list(filtered["peers"]) == ["Engine"]
            assert src.calls == [(["Engine"], True)]

            # Mixed known + unknown ?peer= queries only known peer and marks unknown peer as "missing"
            src.calls.clear()
            code, mixed = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine&peer=Ghost")
            assert code == 200, mixed
            RunSnapshotResponse.model_validate(mixed)
            assert src.calls == [(["Engine"], True)]
            assert list(mixed["peers"]) == ["Engine", "Ghost"]
            assert mixed["peers"]["Engine"]["status"] == "observed"
            assert mixed["peers"]["Ghost"] == {
                "status": "missing",
                "connected": False,
                "virtual_time": None,
                "step_ns": None,
                "sample_period_ns": None,
                "sample_ms": None,
                "sample_ns": None,
                "sample_seq": None,
                "values": {},
                "availability": {},
            }

            # All-unknown ?peer= makes ZERO gRPC calls and returns "missing"
            src.calls.clear()
            code, all_miss = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost")
            assert code == 200, all_miss
            RunSnapshotResponse.model_validate(all_miss)
            assert src.calls == []
            assert all_miss["peers"]["Ghost"]["status"] == "missing"
            assert all_miss["sim_ns"] == 10 * MS
            assert all_miss["time_epoch"] == 2

            # 1. Server shutting down (closing=True) -> 503 shutting-down (highest priority, even before query check)
            env.server.runs._closing = True
            try:
                code, err = await env.client.get(f"api/runs/{run_id}/snapshot?bad=1")
                assert code == 503 and err["error"]["code"] == "shutting-down"
                assert err["error"]["detail"] is None
            finally:
                env.server.runs._closing = False

            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_holding_not_settled_disconnected_and_ended_cache_zero_grpc() -> None:
    """Covers holding (waiting + observed), not-settled, disconnected, quarantine, and zero-gRPC ended cache."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50052", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None

            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS),
                PeerInfo("Manual", "m1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=0),
                PeerInfo("Dropped", "d1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=0),
            ], [])
            src.time = TimeInfo(0, True, False, False, holding=True, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 0, 1, [800]), "Manual": None, "Dropped": None}
            src.peer_settled = {"Engine": True, "Manual": True, "Dropped": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, phase="waiting", paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            # 1. Pre-start holding: Engine has sample -> observed; Manual has None -> waiting
            code, hold_snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, hold_snap
            RunSnapshotResponse.model_validate(hold_snap)
            assert hold_snap["run_state"] == "paused"
            assert hold_snap["holding"] is True
            assert hold_snap["time_epoch"] == 1
            assert hold_snap["peers"]["Engine"]["status"] == "observed"
            assert hold_snap["peers"]["Engine"]["values"] == {"rpm": 800}
            assert hold_snap["peers"]["Manual"]["status"] == "waiting"
            assert hold_snap["peers"]["Manual"]["sample_ms"] is None
            assert hold_snap["peers"]["Manual"]["sample_ns"] is None
            assert hold_snap["peers"]["Manual"]["sample_seq"] is None
            assert hold_snap["peers"]["Manual"]["values"] == {}

            # 2. Paused after step: Engine observed, Manual not-settled (keeps prior sample), Dropped disconnected
            #    (Dropped published sample 222 before disconnecting, matching real C++ Hub lifecycle).
            src.sink.on_samples({"Dropped": ListSample("d1", 10 * MS, 1, [222])})
            src.sink.on_peers([
                PeerInfo("Dropped", "d1", False, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=0),
            ], [])
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=4)
            src.samples = {
                "Engine": ListSample("e1", 20 * MS, 3, [2400]),
                "Manual": ListSample("m1", 10 * MS, 1, [111]),
                "Dropped": None,
            }
            src.peer_settled = {"Engine": True, "Manual": False, "Dropped": True}
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=4)

            src.calls.clear()
            for _ in range(MAX_SETTLE_ATTEMPTS):
                code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code == 200, snap
                RunSnapshotResponse.model_validate(snap)
            assert snap["holding"] is False
            assert snap["time_epoch"] == 4
            assert snap["peers"]["Engine"]["status"] == "observed"
            assert snap["peers"]["Manual"]["status"] == "not-settled"
            assert snap["peers"]["Manual"]["values"] == {"rpm": 111}
            assert snap["peers"]["Manual"]["sample_ns"] == 10 * MS
            assert snap["peers"]["Dropped"]["status"] == "disconnected"
            assert snap["peers"]["Dropped"]["connected"] is False
            assert snap["peers"]["Dropped"]["values"] == {}
            assert snap["peers"]["Dropped"]["sample_ns"] is None

            # Subsequent GET /snapshot uses settle=False for quarantined Manual peer
            src.calls.clear()
            code, _ = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200
            assert (["Manual"], False) in src.calls

            # 3. Run ends -> retained 1-Run cache responds with run_state="ended" and ZERO gRPC calls
            src.time = TimeInfo(30 * MS, False, False, True, holding=False, time_epoch=5)
            src.consistent = False
            src.samples = {
                "Engine": ListSample("e1", 30 * MS, 4, [3000]),
                "Manual": ListSample("m1", 30 * MS, 2, [333]),
                "Dropped": None,
            }
            src.peer_connected = {"Engine": True, "Manual": True, "Dropped": False}
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            assert src.closed is True

            src.calls.clear()
            code, ended_snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, ended_snap
            RunSnapshotResponse.model_validate(ended_snap)
            assert src.calls == []  # strictly 0 gRPC calls on ended cache
            assert ended_snap["run_state"] == "ended"
            assert ended_snap["holding"] is False
            assert ended_snap["sim_ms"] == 30
            assert ended_snap["sim_ns"] == 30 * MS
            assert ended_snap["time_epoch"] == 5
            assert ended_snap["peers"]["Engine"]["status"] == "observed"
            assert ended_snap["peers"]["Engine"]["values"] == {"rpm": 3000}
            assert ended_snap["peers"]["Manual"]["status"] == "observed"
            assert ended_snap["peers"]["Manual"]["values"] == {"rpm": 333}
            assert ended_snap["peers"]["Dropped"]["status"] == "disconnected"
            assert ended_snap["peers"]["Dropped"]["connected"] is False
            assert ended_snap["peers"]["Dropped"]["values"] == {}
            assert ended_snap["peers"]["Dropped"]["sample_ns"] is None

            # 4. Starting a new run evicts the previous ended run cache -> 404 not-found
            st2, started2 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st2 == 200, started2
            code_old, err_old = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_old == 404 and err_old["error"]["code"] == "not-found"
            await env.runtime.runs[-1].finish()

    asyncio.run(scenario())


def test_run_snapshot_returns_not_paused_when_run_resumes_mid_refresh() -> None:
    """If the simulation resumes during GetSnapshot refresh(), GET /snapshot returns 409 not-paused."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50053", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, time_epoch=2)
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            # Simulate simulation resuming right as GetSnapshot executes
            def resume_during_read(s: _SnapshotSource) -> None:
                s.time = TimeInfo(15 * MS, False, True, False, time_epoch=3)
                s.consistent = False

            src.on_read = resume_during_read
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 409 and err["error"]["code"] == "not-paused"
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_peer_removed_during_refresh_returns_missing() -> None:
    """If a requested ?peer= disappears during refresh(), GET /snapshot returns 200 with status='missing'."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50054", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
                PeerInfo("Dashboard", "d1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            def drop_dashboard_during_read(s: _SnapshotSource) -> None:
                assert s.sink is not None
                s.sink.on_peers([], ["Dashboard"])

            src.on_read = drop_dashboard_during_read
            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Dashboard")
            assert code == 200, (code, snap)
            RunSnapshotResponse.model_validate(snap)
            assert snap["peers"]["Dashboard"] == {
                "status": "missing",
                "connected": False,
                "virtual_time": None,
                "step_ns": None,
                "sample_period_ns": None,
                "sample_ms": None,
                "sample_ns": None,
                "sample_seq": None,
                "values": {},
                "availability": {},
            }
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_grpc_ended_before_session_ended_returns_ended_state() -> None:
    """When GetSnapshot reports time.ended=True before launcher result arrives, GET /snapshot returns run_state='ended'."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50055", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(0, True, False, False, holding=True, time_epoch=1)
            src.samples = {"Engine": ListSample("e1", 0, 1, [800])}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            # Launcher still reports paused=True, holding=True
            _emit_state(fake_run, rev=1, phase="waiting", paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            def grpc_ends_during_read(s: _SnapshotSource) -> None:
                s.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=9)
                s.consistent = False
                s.samples["Engine"] = ListSample("e1", 20 * MS, 3, [2000])
                s.peer_settled = {"Engine": False}
                s.peer_connected = {"Engine": True}

            src.on_read = grpc_ends_during_read
            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert snap["run_state"] == "ended"
            assert snap["holding"] is False
            assert snap["sim_ms"] == 20
            assert snap["sim_ns"] == 20 * MS
            assert snap["time_epoch"] == 9
            assert snap["peers"]["Engine"]["status"] == "observed"
            assert snap["peers"]["Engine"]["values"] == {"rpm": 2000}
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_fresh_not_holding_beats_stale_launcher_holding() -> None:
    """Authoritative GetSnapshot time(running=True, holding=False) overrides stale launcher_state holding=True."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50056", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            # Launcher state still holds stale holding=True from t=0 pre-start hold
            _emit_state(fake_run, rev=1, phase="waiting", paused=True, paused_at_ms=0, holding=True, time_epoch=1)
            # Fresh GetSnapshot already stepped to sim_ns=10ms with running=True, holding=False
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 2, [1500])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert snap["run_state"] == "paused"
            assert snap["sim_ms"] == 10
            assert snap["sim_ns"] == 10 * MS
            assert snap["time_epoch"] == 2
            assert snap["holding"] is False
            assert snap["peers"]["Engine"]["status"] == "observed"
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_single_observation_point_during_inflight_stop_advance() -> None:
    """When Launcher advances to 20ms/epoch=2 while GetSnapshot reads 10ms/epoch=1, never mix sim_ms=10 with time_epoch=2."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50057", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1500])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            # Hold GetSnapshot(10ms, epoch=1) mid-flight while Launcher notifies pause at 20ms/epoch=2.
            src.read_entered.clear()
            src.release_read.clear()
            req_task = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.read_entered.wait()
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            src.release_read.set()

            code, snap = await req_task
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            # Single consistent observation point (10ms, epoch=1) — never mixed with launcher epoch=2.
            assert (snap["sim_ms"], snap["sim_ns"], snap["time_epoch"], snap["holding"]) == (10, 10 * MS, 1, False)
            assert snap["peers"]["Engine"]["status"] == "observed"
            assert snap["peers"]["Engine"]["sample_ms"] == 10
            assert snap["peers"]["Engine"]["values"] == {"rpm": 1500}

            # GET /snapshot never mutates live WS Variables state; next GET /snapshot reads 20ms/epoch=2.
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert v._last is None
            assert v.peers["Engine"].read is None

            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2200])}
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["sim_ns"], snap2["time_epoch"], snap2["holding"]) == (20, 20 * MS, 2, False)
            assert snap2["peers"]["Engine"]["status"] == "observed"
            assert snap2["peers"]["Engine"]["sample_ms"] == 20
            assert snap2["peers"]["Engine"]["values"] == {"rpm": 2200}

            # Duplicate state at the same stop point (e.g. speed change while paused) does not invalidate standing WS cache.
            assert await v.refresh(force=True) is not None
            epoch_before = v._epoch
            last_before = v._last
            assert last_before is not None
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            assert v._epoch == epoch_before
            assert v._last == last_before
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_rpc_failure_returns_502_504_and_never_synthesizes_old_cache() -> None:
    """Transient SourceError on active GET /snapshot returns 504/502 (never 200 OK from old cache) and recovers cleanly."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50058", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
                PeerInfo("Logger", "l1", True, [{"name": "cnt", "type": "integer", "role": "output"}], virtual_time=False),
            ], [])
            src.time = TimeInfo(0, True, False, False, holding=True, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 0, 1, [800]), "Logger": ListSample("l1", 0, 1, [10])}
            src.peer_settled = {"Engine": True, "Logger": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, phase="waiting", paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            # 1. Establish initial snapshot at t=0, holding=True, epoch=1 (including virtual_time=False peer).
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            assert (snap1["sim_ms"], snap1["time_epoch"], snap1["holding"]) == (0, 1, True)
            assert snap1["peers"]["Engine"]["status"] == "observed"
            assert snap1["peers"]["Logger"]["status"] == "observed"

            # 2. Advance to 20ms/epoch=2 and inject SourceError("timeout") -> 504 snapshot-timeout (never 200 observed).
            _emit_state(fake_run, rev=2, phase="running", paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code2, err2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 504 and err2["error"]["code"] == "snapshot-timeout", (code2, err2)

            # 3. Advance to 30ms/epoch=3 and inject SourceError("unavailable") -> 502 snapshot-failed.
            _emit_state(fake_run, rev=3, phase="running", paused=False, paused_at_ms=None, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=4, phase="running", paused=True, paused_at_ms=30, holding=False, time_epoch=3)
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: transient")
            code3, err3 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code3 == 502 and err3["error"]["code"] == "snapshot-failed", (code3, err3)

            # 4. Once transient error clears, fresh GetSnapshot succeeds cleanly.
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples = {"Engine": ListSample("e1", 30 * MS, 3, [3000]), "Logger": ListSample("l1", 30 * MS, 3, [30])}
            code4, snap4 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code4 == 200, snap4
            RunSnapshotResponse.model_validate(snap4)
            assert (snap4["sim_ms"], snap4["sim_ns"], snap4["time_epoch"], snap4["holding"]) == (30, 30 * MS, 3, False)
            assert snap4["peers"]["Engine"]["status"] == "observed"
            assert snap4["peers"]["Engine"]["values"] == {"rpm": 3000}
            assert snap4["peers"]["Logger"]["status"] == "observed"
            assert snap4["peers"]["Logger"]["values"] == {"cnt": 30}
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_slow_ecu_settled_with_older_sample_stays_observed() -> None:
    """A slower-period ECU that is settled=True at the current stop point keeps status='observed' with sample_ns < sim_ns."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50059", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("FastEcu", "f1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS),
                PeerInfo("SlowEcu", "s1", True, [{"name": "temp", "type": "real", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=100 * MS),
            ], [])
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = True
            src.samples = {
                "FastEcu": ListSample("f1", 20 * MS, 3, [2000]),
                "SlowEcu": ListSample("s1", 0, 1, [42.5]),
            }
            src.peer_settled = {"FastEcu": True, "SlowEcu": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=20, holding=False, time_epoch=2)

            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert (snap["sim_ms"], snap["sim_ns"], snap["time_epoch"]) == (20, 20 * MS, 2)
            assert snap["peers"]["FastEcu"]["status"] == "observed"
            assert snap["peers"]["FastEcu"]["sample_ns"] == 20 * MS
            assert snap["peers"]["SlowEcu"]["status"] == "observed"
            assert snap["peers"]["SlowEcu"]["sample_ns"] == 0
            assert snap["peers"]["SlowEcu"]["sample_ms"] == 0
            assert snap["peers"]["SlowEcu"]["values"] == {"temp": 42.5}
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_inflight_read_after_unsettle_does_not_overwrite_new_launcher_stop() -> None:
    """An in-flight WS refresh() started after unsettle() must not mark stale standing state after a new launcher stop."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            _, session_body = await env.client.get("api/session")
            instance = session_body["instance"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50060", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1100])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert await v.refresh(force=True) is not None
            assert v._last == (True, 10 * MS, False, 1)

            # POST /api/time step calls run.variables.unsettle(), clearing _last and bumping _epoch.
            st_time, _ = await env.client.post(
                "api/time",
                {"command": "step", "ms": 10, "run_id": run_id, "instance": instance},
            )
            assert st_time == 200
            assert v._last is None

            # Start an in-flight WS refresh() returning the stale (10ms, epoch=1) before the new launcher state arrives.
            src.read_entered.clear()
            src.release_read.clear()
            inflight = asyncio.create_task(v.refresh(force=True))
            await src.read_entered.wait()

            # Launcher now announces the new stop point (20ms, epoch=2) while refresh(10ms/e1) is still in flight.
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            src.release_read.set()
            await inflight

            # Stale (10ms/e1) read must not pollute WS Watch state or emit paused=True@10ms.
            assert v._last is None
            assert v.peers["Engine"].read is None
            w = Watch(1, None, 0.05, 0.0, lambda _: None)
            msg = v.values_message(w)
            assert msg["paused"] is False

            # A subsequent failed GET /snapshot returns 504 snapshot-timeout (never stale 10ms/observed).
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code2, err2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 504 and err2["error"]["code"] == "snapshot-timeout", (code2, err2)
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_stale_launcher_paused_false_does_not_override_authoritative_get_snapshot() -> None:
    """Authoritative paused GetSnapshot returns 200 OK even when stdout launcher_state lags with paused=False."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50061", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            # Control Server is already paused at (20ms, epoch=2), while stdout launcher_state lags at paused=False (epoch=1).
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2100])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(TimeInfo(10 * MS, False, True, False, holding=False, time_epoch=1))
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=False, paused_at_ms=None, holding=False, time_epoch=1)

            # 1. Pre-existing stale launcher_state(paused=False) must NOT cause 409 not-paused.
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            RunSnapshotResponse.model_validate(snap1)
            assert (snap1["sim_ms"], snap1["time_epoch"]) == (20, 2)
            assert snap1["peers"]["Engine"]["status"] == "observed"
            assert snap1["peers"]["Engine"]["values"] == {"rpm": 2100}

            # 2. Late-arriving stale launcher_state(paused=False) during in-flight GetSnapshot must NOT cause 409 either.
            src.read_entered.clear()
            src.release_read.clear()
            req = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.read_entered.wait()
            _emit_state(fake_run, rev=2, paused=False, paused_at_ms=None, holding=False, time_epoch=1)
            src.release_read.set()
            code2, snap2 = await req
            assert code2 == 200, snap2
            assert (snap2["sim_ms"], snap2["time_epoch"]) == (20, 2)
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_ended_returns_unavailable_when_final_read_fails_despite_watch_availability() -> None:
    """When final read_last() fails, Watch availability stays updated while GET /snapshot returns 409 snapshot-unavailable."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50062", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [
                {"name": "io.lamp", "type": "integer", "role": "input", "availability": "unknown"},
                {"name": "rpm", "type": "integer", "role": "output"},
            ]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [0, 1200])}
            src.peer_settled = {"Engine": True}
            src.peer_availability = {"Engine": {"io.lamp": "inactive", "rpm": "active"}}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            # 1. Read snapshot at 10ms/e1 with io.lamp="inactive".
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            assert snap1["peers"]["Engine"]["availability"] == {"io.lamp": "inactive", "rpm": "active"}

            # 2. GET /snapshot did not touch WS peer.read; Watch updates io.lamp -> "active".
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert v.peers["Engine"].read is None
            src.sink.on_availability("Engine", "e1", ["active", "active"])

            # 3. Run advances to 30ms/e3 and ends while final read_last() fails with SourceError.
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: closing")
            src.sink.on_time(TimeInfo(30 * MS, False, False, True, holding=False, time_epoch=3))
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            # Live Watch summary still reflects the newer Watch availability ("active"), while GET /snapshot
            # explicitly fails with 409 snapshot-unavailable (0 RPCs) because the final read failed.
            assert v.summary()["peers"][0]["variables"][0]["availability"] == "active"
            src.calls.clear()
            code2, err2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert src.calls == []
            assert code2 == 409 and err2["error"]["code"] == "snapshot-unavailable", (code2, err2)

    asyncio.run(scenario())


def test_run_snapshot_prior_running_ws_refresh_does_not_affect_paused_snapshot() -> None:
    """An earlier running WS refresh() never causes 409 on a subsequent paused GET /snapshot or masks RPC failure."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50063", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.sink.on_synced()
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables

            # 1. Pre-state WS refresh at (20ms, paused=False, epoch=2).
            _emit_state(fake_run, rev=1, paused=False, paused_at_ms=None, holding=False, time_epoch=2)
            src.time = TimeInfo(20 * MS, False, True, False, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 20 * MS, 1, [2000])}
            src.peer_settled = {"Engine": False}
            assert await v.refresh(force=True) is not None

            # 2. Simulation pauses at same (20ms, epoch=2): GET /snapshot succeeds with 200 OK.
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = True
            src.peer_settled = {"Engine": True}
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            RunSnapshotResponse.model_validate(snap1)
            assert (snap1["sim_ms"], snap1["time_epoch"]) == (20, 2)
            assert snap1["peers"]["Engine"]["status"] == "observed"

            # 3. RPC failure at paused stop returns 504 snapshot-timeout (never 409 not-paused or synthetic 200).
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code2, err2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 504 and err2["error"]["code"] == "snapshot-timeout", (code2, err2)
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_non_interference_with_ws_reading_lock_and_live_cache() -> None:
    """GET /snapshot never waits on Variables._reading and never mutates live WS display caches."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50064", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1200])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            w = Watch(1, None, 0.05, 0.0, lambda _: None)
            stamp_before = v.stamp(w)
            epoch_before = v._epoch

            # Hold Variables._reading directly (simulating a slow WS refresh()) and verify GET /snapshot completes immediately.
            async with v._reading:
                code, snap = await asyncio.wait_for(env.client.get(f"api/runs/{run_id}/snapshot"), timeout=1.0)
            assert code == 200, snap
            assert snap["peers"]["Engine"]["values"] == {"rpm": 1200}

            # Live WS state was completely untouched by GET /snapshot.
            assert v._last is None
            assert v.peers["Engine"].read is None
            assert v.peers["Engine"].sample is None
            assert v._epoch == epoch_before
            assert v.stamp(w) == stamp_before
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_split_chunk_partial_failure_too_large_and_epoch_mismatch() -> None:
    """Covers partial chunk failure (502), single-peer too-large (502), multi-peer bisection (200), and consistent=False (409)."""

    class _SplitSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.fail_peers: dict[str, SourceError] = {}
            self.too_large_groups: set[tuple[str, ...]] = set()
            self.peer_times: dict[str, TimeInfo] = {}
            self.peer_consistent: dict[str, bool] = {}

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            if tuple(peers) in self.too_large_groups:
                raise SourceError("too-large", "RESOURCE_EXHAUSTED: reply exceeds max_snapshot_bytes")
            for p in peers:
                if p in self.fail_peers:
                    raise self.fail_peers[p]
            t = self.peer_times.get(peers[0], self.time) if peers else self.time
            cons = self.peer_consistent.get(peers[0], self.consistent) if peers else self.consistent
            settled_map = {p: self.peer_settled.get(p, cons) for p in peers}
            return SnapshotInfo(
                time=t,
                samples={p: self.samples.get(p) for p in peers},
                consistent=cons,
                settled=cons and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
            )

    async def scenario() -> None:
        sources: list[_SplitSource] = []

        def make_source(_addr: str, _tok: str) -> _SplitSource:
            src = _SplitSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50065", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
                PeerInfo("Logger", "l1", True, [{"name": "cnt", "type": "integer", "role": "output"}], virtual_time=False),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1000]), "Logger": ListSample("l1", 10 * MS, 1, [10])}
            src.peer_settled = {"Engine": True, "Logger": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            # 1. Multi-peer too-large bisects cleanly and succeeds with 200 OK.
            src.too_large_groups = {("Engine", "Logger")}
            code_bisect, snap_bisect = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_bisect == 200, snap_bisect
            assert snap_bisect["peers"]["Engine"]["values"] == {"rpm": 1000}
            assert snap_bisect["peers"]["Logger"]["values"] == {"cnt": 10}
            src.too_large_groups.clear()

            # 2. Partial chunk failure: Engine succeeds at 20ms, Logger fails -> 502 snapshot-failed (no mixed 20ms/10ms!).
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2000]), "Logger": ListSample("l1", 20 * MS, 2, [20])}
            src.fail_peers = {"Logger": SourceError("unavailable", "UNAVAILABLE: chunk dropped")}
            code_part, err_part = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_part == 502 and err_part["error"]["code"] == "snapshot-failed", (code_part, err_part)
            src.fail_peers.clear()

            # 3. Single-peer too-large -> 502 snapshot-failed (never silently omits peer or mutates _too_large).
            src.too_large_groups = {("Logger",)}
            code_tl, err_tl = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_tl == 502 and err_tl["error"]["code"] == "snapshot-failed", (code_tl, err_tl)
            assert env.server.runs.current is not None
            assert "Logger" not in env.server.runs.current.variables._too_large
            src.too_large_groups.clear()

            # 4. Split-chunk different time_epoch (Engine at 10ms/e1, Logger at 20ms/e2) -> 409 snapshot-inconsistent.
            src.peer_times = {
                "Engine": TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1),
                "Logger": TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2),
            }
            code_inc, err_inc = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_inc == 409 and err_inc["error"]["code"] == "snapshot-inconsistent", (code_inc, err_inc)

            # 5. Split-chunk where second chunk observed actual resume (paused=False) -> 409 not-paused.
            src.peer_times = {
                "Engine": TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1),
                "Logger": TimeInfo(15 * MS, False, True, False, holding=False, time_epoch=2),
            }
            src.peer_consistent = {"Engine": True, "Logger": False}
            code_res, err_res = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_res == 409 and err_res["error"]["code"] == "not-paused", (code_res, err_res)

            # 6. Split-chunk where second chunk observed ended=True while first was active -> 409 snapshot-inconsistent.
            src.peer_times = {
                "Engine": TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1),
                "Logger": TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2),
            }
            src.peer_consistent = {"Engine": True, "Logger": False}
            code_end_mix, err_end_mix = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_end_mix == 409 and err_end_mix["error"]["code"] == "snapshot-inconsistent", (code_end_mix, err_end_mix)

            # 7. Single-chunk paused=True with consistent=False -> 409 snapshot-inconsistent.
            src.peer_times.clear()
            src.peer_consistent.clear()
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.consistent = False
            code_single_inc, err_single_inc = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine")
            assert code_single_inc == 409 and err_single_inc["error"]["code"] == "snapshot-inconsistent", (
                code_single_inc, err_single_inc
            )
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_zero_peer_active_run_and_explicit_empty_read_api_contract() -> None:
    """0-peer active run fetches authoritative TimeInfo with settle=False; explicit empty peer_names makes 0 gRPC calls."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50066", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            # 0 peers synced
            src.time = TimeInfo(15 * MS, True, True, False, holding=False, time_epoch=3)
            src.consistent = True
            src.sink.on_time(src.time)
            src.sink.on_synced()

            # 1. GET /snapshot on 0-peer paused run issues 1 non-blocking GetSnapshot([], settle=False) for TimeInfo.
            src.calls.clear()
            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert src.calls == [([], False)]
            assert (snap["sim_ms"], snap["sim_ns"], snap["time_epoch"], snap["holding"]) == (15, 15 * MS, 3, False)
            assert snap["peers"] == {}

            # 2. 0-peer running run -> 409 not-paused from authoritative GetSnapshot.
            src.time = TimeInfo(20 * MS, False, True, False, holding=False, time_epoch=4)
            src.consistent = False
            code_run, err_run = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_run == 409 and err_run["error"]["code"] == "not-paused", (code_run, err_run)

            # 3. Explicit empty peer_names (e.g. step-and-read with empty read={}) makes ZERO gRPC calls and returns None,
            #    even when peers exist on the run (never fires wildcard GetSnapshotRequest(peers=[])).
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            ], [])
            src.calls.clear()
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert await v.read_snapshot_for_api([]) is None
            assert await v.read_snapshot_for_api(set()) is None
            assert src.calls == []
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_same_incarnation_reconnect_sample_none_returns_waiting_not_observed() -> None:
    """After same-incarnation reconnect with GetSnapshot sample=None, GET /snapshot returns 'waiting', not old 'observed'."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50067", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1500])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            # Populate WS live cache with sample 1500.
            assert await v.refresh(force=True) is not None

            # Same-incarnation disconnect -> reconnect; Hub clears has_live_sample so GetSnapshot returns sample=None.
            src.sink.on_peers([PeerInfo("Engine", "e1", False, schema, virtual_time=True)], [])
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.samples = {"Engine": None}

            # Live WS watch still keeps last known value 1500, while GET /snapshot returns status='waiting' (values={}).
            w = Watch(1, None, 0.05, 0.0, lambda _: None)
            assert v.values_message(w)["peers"]["Engine"]["values"] == {"rpm": 1500}

            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert snap["peers"]["Engine"]["status"] == "waiting"
            assert snap["peers"]["Engine"]["sample_ms"] is None
            assert snap["peers"]["Engine"]["values"] == {}
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_mid_read_disconnect_and_end_transitions() -> None:
    """Covers variables disconnect -> 409 variables-not-ready and run ending mid-failed-read -> 200 ended."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50068", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1500])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert await v.refresh(force=True) is not None

            # 1. Variables loses connection mid-read (and RPC fails) -> 409 variables-not-ready (not 502).
            src.read_entered.clear()
            src.release_read.clear()
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: stream dropped")
            req_disc = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.read_entered.wait()
            src.sink.on_lost("control link dropped", fatal=False)
            src.release_read.set()
            code_disc, err_disc = await req_disc
            assert code_disc == 409 and err_disc["error"]["code"] == "variables-not-ready", (code_disc, err_disc)
            assert err_disc["error"]["detail"] == {"state": "connecting"}

            # Reconnect and bring variables back to ready.
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.sink.on_synced()

            # 2. read_snapshot_for_api(settle=False) issues one non-blocking batch without splitting quarantined peers.
            v._quarantined_peers.add("Engine")
            src.calls.clear()
            snap_ns = await v.read_snapshot_for_api(["Engine"], settle=False)
            assert snap_ns is not None
            assert src.calls == [(["Engine"], False)]
            v._quarantined_peers.clear()

            # 3. Run ends while active GET /snapshot RPC fails:
            #    when close()'s final read succeeds before req_end resumes, req_end serves the frozen 200 ended snapshot.
            orig_read = src.read_snapshot
            gate_first = asyncio.Event()
            first_entered = asyncio.Event()
            first_call = True

            async def _gated_read(peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
                nonlocal first_call
                if first_call:
                    first_call = False
                    first_entered.set()
                    await gate_first.wait()
                    raise SourceError("unavailable", "UNAVAILABLE: server closed on end")
                return await orig_read(peers, timeout_s, settle=settle)

            src.read_snapshot = _gated_read  # type: ignore[method-assign]
            req_end = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await first_entered.wait()
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2200])}
            src.peer_connected = {"Engine": True}
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            gate_first.set()
            code_end, body_end = await req_end
            assert code_end == 200, body_end
            RunSnapshotResponse.model_validate(body_end)
            assert body_end["run_state"] == "ended"
            assert body_end["sim_ms"] == 20
            assert body_end["peers"]["Engine"]["values"] == {"rpm": 2200}

    asyncio.run(scenario())


def test_run_snapshot_split_mixed_ended_same_time_epoch_returns_409_and_uses_final_snapshot() -> None:
    """Mixed ended=True/False chunks at identical (now_ns, time_epoch) return 409 snapshot-inconsistent (never torn 200)."""

    class _MixedEndedSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.chunk_replies: dict[tuple[str, ...], SnapshotInfo] = {}
            self.engine_entered = asyncio.Event()
            self.release_engine = asyncio.Event()
            self.release_engine.set()

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            key = tuple(peers)
            reply = self.chunk_replies.get(key)
            if key == ("Engine",) and reply is not None:
                self.engine_entered.set()
                await self.release_engine.wait()
            if reply is not None:
                return reply
            return await super().read_snapshot(peers, timeout_s, settle=settle)

    async def scenario() -> None:
        sources: list[_MixedEndedSource] = []

        def make_source(_addr: str, _tok: str) -> _MixedEndedSource:
            src = _MixedEndedSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50069", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, schema, virtual_time=True),
                PeerInfo("Stuck", "s1", True, schema, virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1000]), "Stuck": ListSample("s1", 0, 1, [100])}
            src.peer_settled = {"Engine": True, "Stuck": False}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            # Quarantine Stuck after MAX_SETTLE_ATTEMPTS so subsequent reads split Engine(settle=True) + Stuck(settle=False).
            for _ in range(MAX_SETTLE_ATTEMPTS):
                c, _ = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert c == 200

            # 1. Active run: Engine chunk returns ended=True at (10ms, e1) while Stuck chunk returns ended=False at (10ms, e1)
            #    -> MUST return 409 snapshot-inconsistent (never torn 200 ended!).
            src.chunk_replies = {
                ("Engine",): SnapshotInfo(
                    time=TimeInfo(10 * MS, True, False, True, holding=False, time_epoch=1),
                    samples={"Engine": ListSample("e1", 10 * MS, 2, [2000])},
                    consistent=False,
                    settled=False,
                    peer_settled={"Engine": False},
                    peer_incarnation={"Engine": "e1"},
                ),
                ("Stuck",): SnapshotInfo(
                    time=TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1),
                    samples={"Stuck": ListSample("s1", 0, 1, [100])},
                    consistent=True,
                    settled=False,
                    peer_settled={"Stuck": False},
                    peer_incarnation={"Stuck": "s1"},
                ),
            }
            code_mix, err_mix = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_mix == 409 and err_mix["error"]["code"] == "snapshot-inconsistent", (code_mix, err_mix)

            # 2. If the session finishes mid-RPC while split chunks return mixed ended=True/False,
            #    GET /snapshot must serve the authoritative _final_snapshot (Stuck=999), not the torn pre-end chunk (Stuck=100).
            #    Capture torn Engine reply before blocking on release_engine; close()'s full-peer read gets final 20ms values.
            src.engine_entered.clear()
            src.release_engine.clear()
            req_mid = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.engine_entered.wait()

            # Switch source to final ended state for close()'s full-peer read (Engine + Stuck), while req_mid's in-flight
            # Engine call already captured its torn ended=True(10ms) reply and Stuck already returned ended=False(10ms, 100).
            src.chunk_replies = {}
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 20 * MS, 3, [2500]), "Stuck": ListSample("s1", 20 * MS, 2, [999])}
            src.peer_settled = {"Engine": False, "Stuck": False}
            src.peer_connected = {"Engine": True, "Stuck": True}
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            src.release_engine.set()

            code_mid, body_mid = await req_mid
            assert code_mid == 200, body_mid
            assert body_mid["run_state"] == "ended"
            assert body_mid["sim_ms"] == 20
            assert body_mid["peers"]["Stuck"]["values"] == {"rpm": 999}

    asyncio.run(scenario())


def test_run_snapshot_stopping_non_ended_read_last_does_not_freeze_stale_ended_snapshot() -> None:
    """Non-ended read_last() at phase='stopping' must not freeze _final_snapshot or hide later final values/Watch availability."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50070", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output", "availability": "active"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1000])}
            src.peer_settled = {"Engine": True}
            src.peer_availability = {"Engine": {"rpm": "active"}}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            # 1. phase='stopping' triggers read_last() while Control Server is still at (10ms, ended=False).
            fake_run.emit("phase", run=run_id, phase="stopping")
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert v._last_read is not None
            await v._last_read
            assert v._final_snapshot is None
            assert v._last_read_ended is False
            assert v._last_read is None

            # 2. Final step 20ms completes and Watch delivers on_samples and on_time(ended=True).
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2000])}
            src.peer_connected = {"Engine": True}
            src.peer_availability = {"Engine": {"rpm": "active"}}  # snapshot still saw active before Watch update
            src.sink.on_samples({"Engine": ListSample("e1", 20 * MS, 2, [2000])})
            src.sink.on_time(src.time)
            assert v._last_read is not None
            await v._last_read
            assert v._final_snapshot is not None
            # Watch delivers newer availability ("inactive") AFTER final read succeeded and before close().
            src.sink.on_availability("Engine", "e1", ["inactive"])

            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            src.calls.clear()
            code, ended = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, ended
            assert src.calls == []
            assert ended["run_state"] == "ended"
            assert (ended["sim_ms"], ended["time_epoch"]) == (20, 2)
            assert ended["peers"]["Engine"]["sample_ms"] == 20
            assert ended["peers"]["Engine"]["values"] == {"rpm": 2000}
            # Frozen final RPC availability ("active") is preserved without Watch clobbering,
            # while live Watch summary retains the Watch update ("inactive").
            assert ended["peers"]["Engine"]["availability"] == {"rpm": "active"}
            assert v.summary()["peers"][0]["variables"][0]["availability"] == "inactive"

    asyncio.run(scenario())


def test_run_snapshot_incarnation_schema_mismatch_and_unprojectable_availability() -> None:
    """Incarnation/schema mismatch returns 409 snapshot-inconsistent; unprojectable declared availability returns 502."""

    class _IncSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.peer_incarnation: dict[str, str] = {}

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            snap = await super().read_snapshot(peers, timeout_s, settle=settle)
            return SnapshotInfo(
                time=snap.time,
                samples=snap.samples,
                consistent=snap.consistent,
                settled=snap.settled,
                peer_settled=snap.peer_settled,
                peer_availability=snap.peer_availability,
                peer_incarnation={p: self.peer_incarnation[p] for p in peers if p in self.peer_incarnation},
            )

    async def scenario() -> None:
        sources: list[_IncSource] = []

        def make_source(_addr: str, _tok: str) -> _IncSource:
            src = _IncSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50071", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [
                {"name": "io.lamp", "type": "integer", "role": "input", "availability": "unknown"},
                {"name": "rpm", "type": "integer", "role": "output"},
            ]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.peer_settled = {"Engine": True}
            src.peer_availability = {"Engine": {"io.lamp": "active", "rpm": "active"}}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            # 1. Incarnation mismatch (schema has e1, RPC reply reports e2) -> 409 snapshot-inconsistent (not 200!).
            src.peer_incarnation = {"Engine": "e2"}
            src.samples = {"Engine": ListSample("e2", 10 * MS, 1, [1, 1200])}
            code_inc, err_inc = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_inc == 409 and err_inc["error"]["code"] == "snapshot-inconsistent", (code_inc, err_inc)

            # 2. Schema value-count mismatch (same incarnation e1, wrong sample.count) -> 409 snapshot-inconsistent.
            src.peer_incarnation = {"Engine": "e1"}
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1])}
            code_cnt, err_cnt = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_cnt == 409 and err_cnt["error"]["code"] == "snapshot-inconsistent", (code_cnt, err_cnt)

            # 3. Declared availability missing from RPC reply -> 502 snapshot-failed (never silently fills active/Watch!).
            src.samples = {"Engine": ListSample("e1", 10 * MS, 2, [1, 1500])}
            src.peer_availability = {}
            code_av, err_av = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_av == 502 and err_av["error"]["code"] == "snapshot-failed", (code_av, err_av)

            # 4. Partial availability map missing declared variable -> 502 snapshot-failed.
            src.peer_availability = {"Engine": {"rpm": "active"}}
            code_av2, err_av2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_av2 == 502 and err_av2["error"]["code"] == "snapshot-failed", (code_av2, err_av2)
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_non_virtual_peer_not_judged_by_virtual_clock() -> None:
    """Non-virtual peer sample carries another clock and stays observed even when sample.time_ns > sim_ns."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50072", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("RtLogger", "r1", True, [{"name": "cnt", "type": "integer", "role": "output"}], virtual_time=False),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            # Non-virtual peer sample timestamp lies ahead of simulation sim_ns (another clock).
            src.samples = {"RtLogger": ListSample("r1", 95 * MS, 5, [42])}
            src.peer_settled = {"RtLogger": False}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            rt = snap["peers"]["RtLogger"]
            assert rt["status"] == "observed", rt
            assert rt["virtual_time"] is False
            assert rt["values"] == {"cnt": 42}
            assert rt["sample_ns"] == 95 * MS
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_reverse_order_watch_connected_and_availability(control_env: dict) -> None:
    """Out-of-order Watch connected/availability vs GetSnapshot RPC returns RPC facts without erasing Watch."""
    import fake_control
    from vehicle_sil_gui import control

    async def scenario() -> None:
        peers_cfg = {"Engine": fake_control.variables("Engine")}
        av_cfg = {"Engine": {"engine.speed": ("unknown", "active"), "engine.demand": ("unknown", "inactive")}}
        fc = fake_control.FakeControl(peers_cfg, availability=av_cfg)
        addr = fc.start()
        try:
            fc.set_time(10, paused=True, running=True, ended=False, holding=False, time_epoch=2)
            fc.step(10)
            lib = control.load()
            sources: list[control.GrpcSource] = []

            def make_source(_a: str, _t: str) -> control.GrpcSource:
                src = control.GrpcSource(lib, addr, None)
                sources.append(src)
                return src

            async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
                st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
                assert st == 200
                run_id = started["run_id"]
                fake_run = env.runtime.runs[-1]
                await fake_run.started.wait()
                fake_run.emit("control_server", address=addr, tls=False, credentials="")
                assert env.server.runs.current is not None
                v = env.server.runs.current.variables
                for _ in range(100):
                    if v.state == "ready" and "Engine" in v.peers:
                        break
                    await asyncio.sleep(0.02)
                assert v.state == "ready"

                # 1. Watch delivers connected=False BEFORE GetSnapshot reply (which observed connected=True + sample)
                #    returns on the event loop: GET /snapshot must project RPC connected=True/observed while Watch keeps False.
                orig_peer_vars = [
                    {
                        "name": var["name"],
                        "type": var["type"],
                        "role": var["role"],
                        "unit": var["unit"],
                        "min": var["min"],
                        "max": var["max"],
                        "step": var["step"],
                        "description": var["description"],
                        "enum": [(i["name"], i["value"]) for i in (var["enum"] or [])],
                        "builtin": var["builtin"],
                        "availability": (
                            v.peers["Engine"].declared[idx]
                            if idx < len(v.peers["Engine"].declared)
                            else None
                        ),
                    }
                    for idx, var in enumerate(v.peers["Engine"].variables)
                ]
                v.on_peers([PeerInfo("Engine", "1", False, orig_peer_vars, virtual_time=True)], [])
                assert v.peers["Engine"].connected is False

                code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code1 == 200, snap1
                RunSnapshotResponse.model_validate(snap1)
                assert snap1["peers"]["Engine"]["connected"] is True, snap1["peers"]["Engine"]
                assert snap1["peers"]["Engine"]["status"] == "observed", snap1["peers"]["Engine"]
                assert snap1["peers"]["Engine"]["availability"]["engine.speed"] == "active"
                assert snap1["peers"]["Engine"]["availability"]["engine.demand"] == "inactive"
                # Live Watch state must NOT be erased by GET /snapshot.
                assert v.peers["Engine"].connected is False

                # 2. Same stop point (10ms, epoch=2): Watch updates availability ahead of RPC, then Hub changes availability.
                v.on_peers([PeerInfo("Engine", "1", True, orig_peer_vars, virtual_time=True)], [])
                v.on_availability("Engine", "1", ["active", "active", "inactive", "active"])
                assert v.summary()["peers"][0]["variables"][1]["availability"] == "active"  # engine.demand on Watch

                # Hub still has engine.demand="inactive", engine.speed="active" at (10ms, epoch=2).
                code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code2 == 200, snap2
                assert snap2["peers"]["Engine"]["availability"]["engine.demand"] == "inactive"
                assert snap2["peers"]["Engine"]["availability"]["engine.speed"] == "active"
                # Live Watch availability was NOT overwritten by GET /snapshot.
                assert v.summary()["peers"][0]["variables"][1]["availability"] == "active"

                # Hub changes availability at the same stop point (10ms, epoch=2) -> next GET sees new Hub fact.
                with fc.changed:
                    fc._set_states("Engine", {"engine.demand": "active", "engine.speed": "inactive"})
                code3, snap3 = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code3 == 200, snap3
                assert (snap3["sim_ns"], snap3["time_epoch"]) == (10 * MS, 2)
                assert snap3["peers"]["Engine"]["availability"]["engine.demand"] == "active"
                assert snap3["peers"]["Engine"]["availability"]["engine.speed"] == "inactive"
                await fake_run.finish()
        finally:
            fc.stop()

    asyncio.run(scenario())


def test_run_snapshot_ended_final_read_failure_returns_snapshot_unavailable_zero_rpc() -> None:
    """Failed or incomplete final read returns explicit 409 snapshot-unavailable with 0 RPCs (no stale observed)."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50073", tls=False, credentials="")
            src = sources[0]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1200])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            # Populate live WS peer.sample with 1200 before run end.
            assert await v.refresh(force=True) is not None
            assert v.peers["Engine"].sample is not None

            # Final read fails when the run ends.
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: control server exited")
            src.sink.on_time(TimeInfo(30 * MS, False, False, True, holding=False, time_epoch=3))
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            assert src.closed is True

            # Ended GET /snapshot MUST fail explicitly with 409 snapshot-unavailable and make ZERO gRPC calls.
            src.calls.clear()
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert src.calls == []
            assert code == 409 and err["error"]["code"] == "snapshot-unavailable", (code, err)

    asyncio.run(scenario())


def test_run_snapshot_preread_no_quarantine_and_watch_values_time_epoch_contract() -> None:
    """settle=False pre-read does not increment quarantine; Watch values carry sim_ns/time_epoch and reject mixed points."""
    from vehicle_sil_gui.contracts import WsValuesMessage
    from vehicle_sil_gui.variables import Variables

    async def scenario() -> None:
        v = Variables("run-s3", lambda _m: None)
        src = _SnapshotSource()
        v.connect(src)
        schema = [{"name": "rpm", "type": "integer", "role": "output"}]
        v.on_peers([
            PeerInfo("Engine", "e1", True, schema, virtual_time=True),
            PeerInfo("Body", "b1", True, schema, virtual_time=True),
        ], [])
        src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
        src.consistent = True
        src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1000]), "Body": ListSample("b1", 0, 1, [100])}
        src.peer_settled = {"Engine": True, "Body": False}
        v.on_time(src.time)
        v.on_synced()

        # 1. Watch frame before any read must NOT backfill session time from on_time().
        w = Watch(1, None, 0.05, 0.0, lambda _: None)
        unread_msg = v.values_message(w)
        WsValuesMessage.model_validate(unread_msg)
        assert unread_msg["sim_ms"] is None, unread_msg
        assert unread_msg["sim_ns"] is None, unread_msg
        assert unread_msg["time_epoch"] is None, unread_msg
        assert unread_msg["paused"] is False

        # 2. settle=False pre-read must NOT increment _unsettled_attempts or quarantine Body.
        for _ in range(MAX_SETTLE_ATTEMPTS + 1):
            await v.read_snapshot_for_api(["Engine", "Body"], settle=False)
        assert "Body" not in v._quarantined_peers
        assert v._unsettled_attempts.get("Body", 0) == 0

        # 3. Single-point Watch read carries exact sim_ns, sim_ms, time_epoch, paused.
        src.peer_settled = {"Engine": True, "Body": True}
        await v.refresh(force=True)
        synced_msg = v.values_message(w)
        WsValuesMessage.model_validate(synced_msg)
        assert synced_msg["paused"] is True
        assert synced_msg["sim_ms"] == 10
        assert synced_msg["sim_ns"] == 10 * MS
        assert synced_msg["time_epoch"] == 2

        # 4. Mixing different P across peers (same sim_ns=10ms, different time_epoch 2 vs 3) -> unconfirmed frame.
        src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=3)
        await v.refresh({"Body"}, force=True)
        mixed_msg = v.values_message(w)
        WsValuesMessage.model_validate(mixed_msg)
        assert mixed_msg["paused"] is False
        assert mixed_msg["sim_ms"] is None, mixed_msg
        assert mixed_msg["sim_ns"] is None, mixed_msg
        assert mixed_msg["time_epoch"] is None, mixed_msg
        assert "holding" not in mixed_msg
        await v.close()

    asyncio.run(scenario())


def test_run_snapshot_split_ended_failure_mixed_ended_and_disconnect_discard() -> None:
    """Split final-read partial failure or mixed ended never freezes; disconnected pre-end sample discarded on re-registration."""

    class _SplitFinalSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.fail_peers: set[str] = set()
            self.peer_times: dict[str, TimeInfo] = {}
            self.peer_connected: dict[str, bool] = {}

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            for p in peers:
                if p in self.fail_peers:
                    raise SourceError("unavailable", f"UNAVAILABLE: chunk failed for {p}")
            t = self.peer_times.get(peers[0], self.time) if peers else self.time
            settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
            return SnapshotInfo(
                time=t,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.consistent,
                settled=self.consistent and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
                peer_connected={p: self.peer_connected.get(p, True) for p in peers},
            )

    async def scenario() -> None:
        sources: list[_SplitFinalSource] = []

        def make_source(_addr: str, _tok: str) -> _SplitFinalSource:
            src = _SplitFinalSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            # 1. Split final read with partial chunk failure -> 409 snapshot-unavailable (0 RPCs after end).
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50074", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, schema, virtual_time=True),
                PeerInfo("Body", "b1", True, schema, virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1000]), "Body": ListSample("b1", 10 * MS, 1, [200])}
            src.peer_settled = {"Engine": True, "Body": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            v._per_call = 1
            assert await v.refresh(force=True) is not None

            # Reverse-order connected: Watch says Body connected=True, RPC reply says Body connected=False -> disconnected.
            src.peer_connected = {"Engine": True, "Body": False}
            src.samples["Body"] = None
            code_rev, snap_rev = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code_rev == 200, snap_rev
            assert snap_rev["peers"]["Body"]["status"] == "disconnected"
            assert snap_rev["peers"]["Body"]["connected"] is False
            assert v.peers["Body"].connected is True  # Watch live state preserved

            # New incarnation registration discards pre-disconnect sample.
            src.sink.on_peers([PeerInfo("Body", "b2", False, schema, virtual_time=True)], [])
            assert v.peers["Body"].sample is None
            code_rereg, snap_rereg = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Body")
            assert code_rereg == 200, snap_rereg
            assert snap_rereg["peers"]["Body"]["status"] == "disconnected"
            assert snap_rereg["peers"]["Body"]["values"] == {}
            assert snap_rereg["peers"]["Body"]["sample_ns"] is None

            # Final split read where Body chunk fails -> must NOT freeze partial _final_snapshot.
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.fail_peers = {"Body"}
            src.sink.on_time(src.time)
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            assert v.final_snapshot is None
            src.calls.clear()
            code_part_end, err_part_end = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert src.calls == []
            assert code_part_end == 409 and err_part_end["error"]["code"] == "snapshot-unavailable", (
                code_part_end, err_part_end
            )

            # 2. Split final read with mixed endpoints (Engine ended@20ms/e2, Body ended@30ms/e3) -> 409 snapshot-unavailable.
            st2, started2 = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st2 == 200
            run_id2 = started2["run_id"]
            fake_run2 = env.runtime.runs[-1]
            await fake_run2.started.wait()
            fake_run2.emit("control_server", address="127.0.0.1:50075", tls=False, credentials="")
            src2 = sources[-1]
            assert src2.sink is not None
            src2.sink.on_peers([
                PeerInfo("Engine", "e1", True, schema, virtual_time=True),
                PeerInfo("Body", "b1", True, schema, virtual_time=True),
            ], [])
            src2.sink.on_synced()
            assert env.server.runs.current is not None
            v2 = env.server.runs.current.variables
            v2._per_call = 1
            src2.consistent = False
            src2.peer_times = {
                "Engine": TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2),
                "Body": TimeInfo(30 * MS, False, False, True, holding=False, time_epoch=3),
            }
            src2.samples = {"Engine": ListSample("e1", 20 * MS, 1, [2000]), "Body": ListSample("b1", 30 * MS, 1, [300])}
            src2.sink.on_time(TimeInfo(30 * MS, False, False, True, holding=False, time_epoch=3))
            fake_run2.emit("phase", run=run_id2, phase="stopping")
            fake_run2.emit(
                "result",
                run=run_id2,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run2.finish()
            assert v2.final_snapshot is None
            src2.calls.clear()
            code_mix_end, err_mix_end = await env.client.get(f"api/runs/{run_id2}/snapshot")
            assert src2.calls == []
            assert code_mix_end == 409 and err_mix_end["error"]["code"] == "snapshot-unavailable", (
                code_mix_end, err_mix_end
            )

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "case",
    ["reverse_reconnect", "non_virtual_future", "same_incarnation_re_disconnect"],
)
def test_run_snapshot_disconnected_peer_never_leaks_mutable_watch_sample(case: str) -> None:
    """GET /snapshot never falls back to mutable Watch peer.sample when RPC returns sample=None."""

    class _RaceSnapshotSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.peer_connected: dict[str, bool] = {}
            self.peer_virtual_time: dict[str, bool] = {}

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            self.read_entered.set()
            await self.release_read.wait()
            if self.on_read is not None:
                self.on_read(self)
            settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.consistent,
                settled=self.consistent and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
                peer_connected={p: self.peer_connected.get(p, True) for p in peers},
                peer_virtual_time={p: self.peer_virtual_time.get(p, True) for p in peers},
            )

    async def scenario() -> None:
        sources: list[_RaceSnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _RaceSnapshotSource:
            src = _RaceSnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50076", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Body", "b1", False, schema, virtual_time=True),
                PeerInfo("Rt", "r1", False, schema, virtual_time=False),
            ], [])
            src.sink.on_synced()
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables

            src.consistent = True
            src.samples = {"Body": None, "Rt": None}
            src.peer_connected = {"Body": False, "Rt": False}
            src.peer_virtual_time = {"Body": True, "Rt": False}
            src.peer_settled = {"Body": True, "Rt": True}

            if case == "reverse_reconnect":
                # Reverse-order Watch reconnect + on_samples arrives while GetSnapshot returns
                # connected=False, sample=None at 20ms. GET /snapshot MUST NOT mix Watch's new sample into
                # the connected=False RPC snapshot.
                src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
                src.read_entered.clear()
                src.release_read.clear()
                req_1a = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot?peer=Body"))
                await src.read_entered.wait()
                src.sink.on_peers([PeerInfo("Body", "b1", True, schema, virtual_time=True)], [])
                src.sink.on_samples({"Body": ListSample("b1", 20 * MS, 5, [999])})
                src.release_read.set()
                code_1a, snap_1a = await req_1a
                assert code_1a == 200, snap_1a
                assert snap_1a["peers"]["Body"]["status"] == "disconnected"
                assert snap_1a["peers"]["Body"]["connected"] is False
                assert snap_1a["peers"]["Body"]["values"] == {}
                assert snap_1a["peers"]["Body"]["sample_ns"] is None
                assert snap_1a["peers"]["Body"]["sample_seq"] is None
            elif case == "non_virtual_future":
                # Non-virtual peer (virtual_time=False) receives a future Watch sample (999ms, 777)
                # while GetSnapshot at 10ms returns connected=False, sample=None -> MUST NOT leak into snapshot.
                src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
                src.read_entered.clear()
                src.release_read.clear()
                req_1b = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot?peer=Rt"))
                await src.read_entered.wait()
                src.sink.on_samples({"Rt": ListSample("r1", 999 * MS, 9, [777])})
                src.release_read.set()
                code_1b, snap_1b = await req_1b
                assert code_1b == 200, snap_1b
                assert snap_1b["peers"]["Rt"]["status"] == "disconnected"
                assert snap_1b["peers"]["Rt"]["connected"] is False
                assert snap_1b["peers"]["Rt"]["values"] == {}
                assert snap_1b["peers"]["Rt"]["sample_ns"] is None
            else:
                # Same-incarnation disconnect -> reconnect -> disconnect without new sample keeps old
                # Watch sample for live display (`values_message`), while GET /snapshot returns RPC sample=None ({}).
                src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
                src.sink.on_samples({"Body": ListSample("b1", 10 * MS, 2, [200])})
                src.sink.on_peers([PeerInfo("Body", "b1", False, schema, virtual_time=True)], [])
                src.sink.on_peers([PeerInfo("Body", "b1", True, schema, virtual_time=True)], [])
                src.sink.on_peers([PeerInfo("Body", "b1", False, schema, virtual_time=True)], [])
                ws_msg = v.values_message(Watch(1, None, 0.05, 0.0, lambda _: None))
                assert ws_msg["peers"]["Body"]["values"] == {"rpm": 200}

                code_1c, snap_1c = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Body")
                assert code_1c == 200, snap_1c
                assert snap_1c["peers"]["Body"]["status"] == "disconnected"
                assert snap_1c["peers"]["Body"]["connected"] is False
                assert snap_1c["peers"]["Body"]["values"] == {}
                assert snap_1c["peers"]["Body"]["sample_ns"] is None

            await fake_run.finish()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "case",
    ["disconnect_before_ended", "all_ended_no_mutable_watch_fallback"],
)
def test_run_snapshot_ended_normal_disconnect_order_and_no_mutable_connected_fallback(case: str) -> None:
    """Ended snapshot trusts authoritative RPC peer_connected (from Hub mark_run_ending), never mutable Watch peer.connected, and never promotes disconnected stale samples."""

    class _EndedOrderSource(_SnapshotSource):
        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.consistent,
                settled=self.consistent and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
                peer_connected={p: self.peer_connected.get(p, False) for p in peers},
            )

    async def scenario() -> None:
        sources: list[_EndedOrderSource] = []

        def make_source(_addr: str, _tok: str) -> _EndedOrderSource:
            src = _EndedOrderSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50077", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Body", "b1", True, schema, virtual_time=True),
                PeerInfo("SlowEcu", "s1", True, schema, virtual_time=True),
                PeerInfo("WaitingEcu", "w1", True, schema, virtual_time=True),
                PeerInfo("Dropped", "d1", True, schema, virtual_time=True),
            ], [])
            src.sink.on_synced()

            # Control Server reports authoritative presence at run end (connected=True for Body, SlowEcu,
            # WaitingEcu that were connected at mark_run_ending; connected=False for mid-run Dropped).
            # Even if a mock supplies a stale sample for Dropped with connected=False, it MUST NOT be promoted.
            src.time = TimeInfo(1000 * MS, False, False, True, holding=False, time_epoch=5)
            src.consistent = False
            src.samples = {
                "Body": ListSample("b1", 1000 * MS, 10, [2000]),
                "SlowEcu": ListSample("s1", 10 * MS, 1, [900]),
                "WaitingEcu": None,
                "Dropped": ListSample("d1", 10 * MS, 1, [1000]),
            }
            src.peer_connected = {
                "Body": True,
                "SlowEcu": True,
                "WaitingEcu": True,
                "Dropped": False,
            }

            if case == "disconnect_before_ended":
                # Watch delivers on_peers(connected=False) for all peers BEFORE on_time(ended=True).
                src.sink.on_peers([
                    PeerInfo("Body", "b1", False, schema, virtual_time=True),
                    PeerInfo("SlowEcu", "s1", False, schema, virtual_time=True),
                    PeerInfo("WaitingEcu", "w1", False, schema, virtual_time=True),
                    PeerInfo("Dropped", "d1", False, schema, virtual_time=True),
                ], [])
                src.sink.on_time(src.time)
                fake_run.emit("phase", run=run_id, phase="stopping")
                fake_run.emit(
                    "result",
                    run=run_id,
                    result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                    launcher_ends=True,
                    status={},
                )
                await fake_run.finish()

                src.calls.clear()
                code, ended_snap = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code == 200, ended_snap
                RunSnapshotResponse.model_validate(ended_snap)
                assert src.calls == []
                assert ended_snap["run_state"] == "ended"
                assert ended_snap["peers"]["Body"]["status"] == "observed"
                assert ended_snap["peers"]["Body"]["connected"] is True
                assert ended_snap["peers"]["Body"]["values"] == {"rpm": 2000}
                assert ended_snap["peers"]["Body"]["sample_ns"] == 1000 * MS
                assert ended_snap["peers"]["Body"]["sample_seq"] == 10
                # Low-rate ECU with an old sample at t=10ms remains observed (no timestamp threshold).
                assert ended_snap["peers"]["SlowEcu"]["status"] == "observed"
                assert ended_snap["peers"]["SlowEcu"]["connected"] is True
                assert ended_snap["peers"]["SlowEcu"]["values"] == {"rpm": 900}
                assert ended_snap["peers"]["SlowEcu"]["sample_ns"] == 10 * MS
                # Connected at run end without a sample (or after same-incarnation reconnect with no new sample).
                assert ended_snap["peers"]["WaitingEcu"]["status"] == "waiting"
                assert ended_snap["peers"]["WaitingEcu"]["connected"] is True
                assert ended_snap["peers"]["WaitingEcu"]["values"] == {}
                assert ended_snap["peers"]["WaitingEcu"]["sample_ns"] is None
                # Mid-run disconnected peer NEVER promotes stale sample to observed.
                assert ended_snap["peers"]["Dropped"]["status"] == "disconnected"
                assert ended_snap["peers"]["Dropped"]["connected"] is False
                assert ended_snap["peers"]["Dropped"]["values"] == {}
                assert ended_snap["peers"]["Dropped"]["sample_ns"] is None
                assert ended_snap["peers"]["Dropped"]["sample_seq"] is None
            else:
                # all_ended returned by GET /snapshot BEFORE on_time(ended=True) while Watch still holds
                # stale peer.connected=True for Dropped -> must use RPC connected=False and never promote stale sample.
                assert env.server.runs.current is not None
                assert env.server.runs.current.variables.peers["Dropped"].connected is True

                code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
                assert code2 == 200, snap2
                RunSnapshotResponse.model_validate(snap2)
                assert snap2["run_state"] == "ended"
                assert snap2["peers"]["Body"]["status"] == "observed"
                assert snap2["peers"]["Body"]["connected"] is True
                assert snap2["peers"]["Body"]["values"] == {"rpm": 2000}
                assert snap2["peers"]["SlowEcu"]["status"] == "observed"
                assert snap2["peers"]["SlowEcu"]["values"] == {"rpm": 900}
                assert snap2["peers"]["WaitingEcu"]["status"] == "waiting"
                assert snap2["peers"]["WaitingEcu"]["values"] == {}
                assert snap2["peers"]["Dropped"]["status"] == "disconnected"
                assert snap2["peers"]["Dropped"]["connected"] is False
                assert snap2["peers"]["Dropped"]["values"] == {}
                assert snap2["peers"]["Dropped"]["sample_ns"] is None
                assert snap2["peers"]["Dropped"]["sample_seq"] is None
                await fake_run.finish()

    asyncio.run(scenario())


@pytest.mark.parametrize("final_freeze_ok", [False, True])
def test_run_snapshot_partial_get_straddling_run_end_respects_final_snapshot_freeze(final_freeze_ok: bool) -> None:
    """In-flight partial GET (?peer=Engine) straddling run end uses only frozen final_snapshot (409 when freeze fails, 200 when freeze succeeds, 0 post-end RPCs)."""

    class _StraddleEndSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.hold_partial_engine = False
            self.engine_entered = asyncio.Event()
            self.release_engine = asyncio.Event()
            self.release_engine.set()
            self.fail_body = False

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            if peers == ["Engine"] and self.hold_partial_engine:
                self.engine_entered.set()
                await self.release_engine.wait()
            if self.fail_body and "Body" in peers:
                raise SourceError("unavailable", "UNAVAILABLE: body final read failed")
            settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.consistent,
                settled=self.consistent and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
                peer_connected={p: self.peer_connected.get(p, True) for p in peers},
                peer_virtual_time={p: True for p in peers},
            )

    async def scenario() -> None:
        sources: list[_StraddleEndSource] = []

        def make_source(_addr: str, _tok: str) -> _StraddleEndSource:
            src = _StraddleEndSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50078", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, schema, virtual_time=True),
                PeerInfo("Body", "b1", True, schema, virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {
                "Engine": ListSample("e1", 10 * MS, 1, [1000]),
                "Body": ListSample("b1", 10 * MS, 1, [200]),
            }
            src.peer_connected = {"Engine": True, "Body": True}
            src.peer_settled = {"Engine": True, "Body": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            # Start partial GET ?peer=Engine and hold its RPC response across run end.
            src.hold_partial_engine = True
            src.engine_entered.clear()
            src.release_engine.clear()
            inflight = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine"))
            await src.engine_entered.wait()

            # Run ends at 20ms; either Body fails during final read (final_snapshot is None) or all peers succeed.
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {
                "Engine": ListSample("e1", 20 * MS, 2, [2000]),
                "Body": ListSample("b1", 20 * MS, 2, [400]),
            }
            src.peer_settled = {"Engine": False, "Body": False}
            src.fail_body = not final_freeze_ok
            src.sink.on_time(src.time)
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            # Verify final_snapshot state and zero further RPC calls after end.
            assert env.server.runs.current is not None
            if final_freeze_ok:
                assert env.server.runs.current.variables.final_snapshot is not None
            else:
                assert env.server.runs.current.variables.final_snapshot is None

            src.calls.clear()
            src.release_engine.set()
            code1, body1 = await inflight
            code2, body2 = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine")
            assert src.calls == []  # zero post-end RPCs

            if final_freeze_ok:
                assert code1 == 200, body1
                assert code2 == 200, body2
                RunSnapshotResponse.model_validate(body1)
                RunSnapshotResponse.model_validate(body2)
                assert body1["run_state"] == "ended" and body2["run_state"] == "ended"
                assert body1["peers"]["Engine"]["values"] == {"rpm": 2000}
                assert body2["peers"]["Engine"]["values"] == {"rpm": 2000}
            else:
                assert code1 == 409 and body1["error"]["code"] == "snapshot-unavailable", (code1, body1)
                assert code2 == 409 and body2["error"]["code"] == "snapshot-unavailable", (code2, body2)

    asyncio.run(scenario())


def test_run_snapshot_ended_mid_run_disconnect_with_declared_availability_does_not_fail_run() -> None:
    """Mid-run disconnected peer with declared availability yields disconnected/unknown without invalidating ended run snapshot."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml"})
            assert st == 200
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50079", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            av_schema = [
                {"name": "io.lamp", "type": "integer", "role": "input", "availability": "unknown"},
                {"name": "rpm", "type": "integer", "role": "output"},
            ]
            src.sink.on_peers([
                PeerInfo("Engine", "e1", False, av_schema, virtual_time=True),
                PeerInfo("Body", "b1", True, av_schema, virtual_time=True),
            ], [])
            src.sink.on_synced()

            # Engine disconnected mid-run (Hub omits snapshot & availability and sets connected=False);
            # Body stayed connected through run end (Hub keeps final snapshot & availability with connected=True).
            src.time = TimeInfo(50 * MS, False, False, True, holding=False, time_epoch=3)
            src.consistent = False
            src.samples = {"Engine": None, "Body": ListSample("b1", 50 * MS, 5, [1, 1500])}
            src.peer_connected = {"Engine": False, "Body": True}
            src.peer_availability = {"Body": {"io.lamp": "active", "rpm": "active"}}
            src.sink.on_time(src.time)
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            src.calls.clear()
            code, snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200, snap
            RunSnapshotResponse.model_validate(snap)
            assert src.calls == []
            assert snap["run_state"] == "ended"
            assert snap["peers"]["Engine"]["status"] == "disconnected"
            assert snap["peers"]["Engine"]["connected"] is False
            assert snap["peers"]["Engine"]["values"] == {}
            assert snap["peers"]["Engine"]["availability"] == {"io.lamp": "unknown", "rpm": "active"}
            assert snap["peers"]["Body"]["status"] == "observed"
            assert snap["peers"]["Body"]["connected"] is True
            assert snap["peers"]["Body"]["values"] == {"io.lamp": 1, "rpm": 1500}
            assert snap["peers"]["Body"]["availability"] == {"io.lamp": "active", "rpm": "active"}

    asyncio.run(scenario())


def test_run_snapshot_missing_peer_zero_rpc_syntax_400_and_known_omission_409() -> None:
    """Verifies all-unknown 0-RPC missing, mixed known+unknown, query syntax 400, ended 0-RPC, and known RPC omission 409."""

    class _OmitEngineSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.omit_peers: set[str] = set()

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            if self.fail_next is not None:
                err, self.fail_next = self.fail_next, None
                raise err
            returned = [p for p in peers if p not in self.omit_peers]
            settled_map = {p: self.peer_settled.get(p, self.consistent) for p in returned}
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in returned},
                consistent=self.consistent,
                settled=self.consistent and all(settled_map.values()),
                peer_settled=settled_map,
                peer_availability={p: dict(self.peer_availability[p]) for p in returned if p in self.peer_availability},
                peer_connected={p: self.peer_connected.get(p, True) for p in returned},
                peer_virtual_time={p: True for p in returned},
            )

    async def run_test() -> None:
        sources: list[_OmitEngineSource] = []

        def make_source(_addr: str, _tok: str) -> _OmitEngineSource:
            src = _OmitEngineSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50080", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([
                PeerInfo("Engine", "e1", True, schema, virtual_time=True),
                PeerInfo("ecu.left", "l1", True, schema, virtual_time=True),
            ], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {
                "Engine": ListSample("e1", 10 * MS, 2, [1500]),
                "ecu.left": ListSample("l1", 10 * MS, 2, [750]),
            }
            src.peer_connected = {"Engine": True, "ecu.left": True}
            src.peer_settled = {"Engine": True, "ecu.left": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            # 1. Syntax violations -> 400 invalid-field with 0 RPCs
            src.calls.clear()
            for bad_qs in ("peer=", "peer=Engine&peer=", "peers=Engine", "peer"):
                code, err = await env.client.get(f"api/runs/{run_id}/snapshot?{bad_qs}")
                assert code == 400 and err["error"]["code"] == "invalid-field", (bad_qs, code, err)
            assert src.calls == []

            # 2. All-unknown ?peer= -> 200 missing with 0 RPCs (no wildcard full read)
            src.calls.clear()
            code, all_miss = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1&peer=ghost.ecu")
            assert code == 200, all_miss
            RunSnapshotResponse.model_validate(all_miss)
            assert src.calls == []
            assert list(all_miss["peers"]) == ["Ghost1", "ghost.ecu"]
            assert all(all_miss["peers"][p]["status"] == "missing" for p in ("Ghost1", "ghost.ecu"))

            # 3. Normal control + mixed known + unknown (including dotted known peer)
            src.calls.clear()
            code, mixed = await env.client.get(f"api/runs/{run_id}/snapshot?peer=ecu.left&peer=Ghost1")
            assert code == 200, mixed
            RunSnapshotResponse.model_validate(mixed)
            assert src.calls == [(["ecu.left"], True)]
            assert mixed["peers"]["ecu.left"]["status"] == "observed"
            assert mixed["peers"]["ecu.left"]["values"] == {"rpm": 750}
            assert mixed["peers"]["Ghost1"]["status"] == "missing"
            assert mixed["peers"]["Ghost1"]["values"] == {}
            assert mixed["peers"]["Ghost1"]["availability"] == {}

            # 4. Counterexample: known registered peer omitted from RPC reply -> 409 snapshot-inconsistent (NOT missing)
            src.omit_peers = {"Engine"}
            src.calls.clear()
            code_omit, err_omit = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine&peer=Ghost1")
            assert code_omit == 409 and err_omit["error"]["code"] == "snapshot-inconsistent", (code_omit, err_omit)
            assert src.calls == [(["Engine"], True)]
            src.omit_peers.clear()

            # 5. Ended run with frozen final_snapshot: all-unknown & mixed make 0 RPCs
            src.time = TimeInfo(20 * MS, False, False, True, holding=False, time_epoch=3)
            src.consistent = False
            src.samples = {
                "Engine": ListSample("e1", 20 * MS, 3, [2000]),
                "ecu.left": ListSample("l1", 20 * MS, 3, [900]),
            }
            src.sink.on_time(src.time)
            fake_run.emit("phase", run=run_id, phase="stopping")
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            src.calls.clear()
            code_end_miss, end_miss = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_end_miss == 200, end_miss
            RunSnapshotResponse.model_validate(end_miss)
            assert end_miss["run_state"] == "ended"
            assert end_miss["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []

            code_end_mix, end_mix = await env.client.get(f"api/runs/{run_id}/snapshot?peer=ecu.left&peer=Ghost1")
            assert code_end_mix == 200, end_mix
            RunSnapshotResponse.model_validate(end_mix)
            assert end_mix["peers"]["ecu.left"]["status"] == "observed"
            assert end_mix["peers"]["ecu.left"]["values"] == {"rpm": 900}
            assert end_mix["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []

    asyncio.run(run_test())


def test_run_snapshot_all_unknown_locally_ended_never_fabricates_paused() -> None:
    """Hub-first ended (same time_epoch) and launcher phase='ended' never fabricate 200 paused for all-unknown peers."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            # --- Case 1: Hub ends first with the SAME time_epoch as stale launcher_state(paused=True) ---
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50081", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 10 * MS, 2, [1500])}
            src.peer_connected = {"Engine": True}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            # Normal control: active paused run returns 200 paused (0 RPC).
            src.calls.clear()
            code_ok, snap_ok = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_ok == 200, snap_ok
            assert snap_ok["run_state"] == "paused"
            assert snap_ok["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []

            # Hub reports ended=True at the SAME time_epoch=2 while launcher_state still says paused=True.
            # Gate any background on_time final-snapshot freeze so final_snapshot stays None during the check.
            src.release_read.clear()
            src.time = TimeInfo(10 * MS, False, False, True, holding=False, time_epoch=2)
            src.consistent = False
            src.sink.on_time(src.time)
            calls_before = len(src.calls)
            code_hub_end, err_hub_end = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_hub_end == 409 and err_hub_end["error"]["code"] == "snapshot-inconsistent", (
                code_hub_end,
                err_hub_end,
            )
            # Only the background on_time freeze (if started) may touch src; GET ?peer=Ghost1 itself makes 0 RPCs.
            assert len(src.calls) <= calls_before + 1

            # Release freeze and verify once final_snapshot is frozen (before launcher result arrives),
            # GET ?peer=Ghost1 returns 200 run_state="ended" with 0 RPCs.
            src.release_read.set()
            assert env.server.runs.current is not None
            await env.server.runs.current.variables.refresh(force=True)
            assert env.server.runs.current.variables.final_snapshot is not None
            src.calls.clear()
            code_frozen, snap_frozen = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_frozen == 200, snap_frozen
            RunSnapshotResponse.model_validate(snap_frozen)
            assert snap_frozen["run_state"] == "ended"
            assert snap_frozen["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []

            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()

            # --- Case 2: launcher_state phase='ended' arrives first while wt still has paused=True, ended=False ---
            st2, started2 = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st2 == 200, started2
            run_id2 = started2["run_id"]
            fake_run2 = env.runtime.runs[-1]
            await fake_run2.started.wait()
            fake_run2.emit("control_server", address="127.0.0.1:50082", tls=False, credentials="")
            src2 = sources[-1]
            assert src2.sink is not None
            src2.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src2.time = TimeInfo(15 * MS, True, True, False, holding=False, time_epoch=3)
            src2.samples = {"Engine": ListSample("e1", 15 * MS, 2, [1800])}
            src2.peer_connected = {"Engine": True}
            src2.peer_settled = {"Engine": True}
            src2.sink.on_time(src2.time)
            src2.sink.on_synced()
            _emit_state(fake_run2, rev=1, phase="ended", paused=True, paused_at_ms=15, holding=False, time_epoch=3)

            src2.calls.clear()
            code_ls_end, err_ls_end = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code_ls_end == 409 and err_ls_end["error"]["code"] == "snapshot-inconsistent", (
                code_ls_end,
                err_ls_end,
            )
            assert src2.calls == []

            # Next legitimate operation: after Hub ends and launcher finishes, frozen snapshot serves 200 ended (0 RPC).
            src2.time = TimeInfo(15 * MS, False, False, True, holding=False, time_epoch=3)
            src2.consistent = False
            src2.sink.on_time(src2.time)
            fake_run2.emit(
                "result",
                run=run_id2,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run2.finish()

            src2.calls.clear()
            code_done, snap_done = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code_done == 200, snap_done
            RunSnapshotResponse.model_validate(snap_done)
            assert snap_done["run_state"] == "ended"
            assert snap_done["peers"]["Ghost1"]["status"] == "missing"
            assert src2.calls == []

    asyncio.run(scenario())


def test_run_snapshot_all_unknown_legacy_launcher_without_time_epoch() -> None:
    """Legacy launcher state without time_epoch returns 409 not-paused when running (paused=False) and 200 paused when paused."""

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50083", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            schema = [{"name": "rpm", "type": "integer", "role": "output"}]
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=0)
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1500])}
            src.peer_connected = {"Engine": True}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            # Normal control: legacy state omitting time_epoch while paused -> 200 paused (0 RPC).
            fake_run.emit(
                "state",
                run=fake_run.spec.config,
                rev=1,
                phase="running",
                paused=True,
                paused_at_ms=10,
                paused_at_ns=10 * MS,
                holding=False,
                speed=1,
                pacing="on-time",
                stop={"requests": 0, "by": None},
                scenario=False,
                handed_over=False,
                scenario_over_at_ms=None,
                allowed=_ok_allowed(),
                outside=[],
            )
            src.calls.clear()
            code_paused, snap_paused = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_paused == 200, snap_paused
            RunSnapshotResponse.model_validate(snap_paused)
            assert snap_paused["run_state"] == "paused"
            assert snap_paused["sim_ms"] == 10
            assert snap_paused["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []

            # Counterexample: legacy state omitting time_epoch resumes (paused=False) while wt is still stale paused=True.
            fake_run.emit(
                "state",
                run=fake_run.spec.config,
                rev=2,
                phase="running",
                paused=False,
                paused_at_ms=None,
                paused_at_ns=None,
                holding=False,
                speed=1,
                pacing="on-time",
                stop={"requests": 0, "by": None},
                scenario=False,
                handed_over=False,
                scenario_over_at_ms=None,
                allowed=_ok_allowed(),
                outside=[],
            )
            src.calls.clear()
            code_running, err_running = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_running == 409 and err_running["error"]["code"] == "not-paused", (
                code_running,
                err_running,
            )
            assert src.calls == []

            # Next legitimate operation: legacy launcher pauses again at 20ms -> 200 paused (0 RPC).
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=0)
            src.sink.on_time(src.time)
            fake_run.emit(
                "state",
                run=fake_run.spec.config,
                rev=3,
                phase="running",
                paused=True,
                paused_at_ms=20,
                paused_at_ns=20 * MS,
                holding=False,
                speed=1,
                pacing="on-time",
                stop={"requests": 0, "by": None},
                scenario=False,
                handed_over=False,
                scenario_over_at_ms=None,
                allowed=_ok_allowed(),
                outside=[],
            )
            src.calls.clear()
            code_paused2, snap_paused2 = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_paused2 == 200, snap_paused2
            RunSnapshotResponse.model_validate(snap_paused2)
            assert snap_paused2["run_state"] == "paused"
            assert snap_paused2["sim_ms"] == 20
            assert snap_paused2["peers"]["Ghost1"]["status"] == "missing"
            assert src.calls == []
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_all_unknown_end_paths_final_snapshot_phase_result_exit_closing() -> None:
    """Covers final_snapshot, session.phase='ended', session.result, launcher_running=False, and variables closing."""

    class _ClosingGateSource(_SnapshotSource):
        def __init__(self) -> None:
            super().__init__()
            self.close_entered = asyncio.Event()
            self.release_close = asyncio.Event()
            self.release_close.set()

        async def close(self) -> None:
            self.close_entered.set()
            await self.release_close.wait()
            await super().close()

    async def scenario() -> None:
        sources: list[_ClosingGateSource] = []

        def make_source(_addr: str, _tok: str) -> _ClosingGateSource:
            src = _ClosingGateSource()
            sources.append(src)
            return src

        schema = [{"name": "rpm", "type": "integer", "role": "output"}]

        async def start_paused_run(env, port: int):
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address=f"127.0.0.1:{port}", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 10 * MS, 2, [1500])}
            src.peer_connected = {"Engine": True}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            src.calls.clear()
            code_ok, snap_ok = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_ok == 200 and snap_ok["run_state"] == "paused", (code_ok, snap_ok)
            assert src.calls == []
            return run_id, fake_run, src

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            # 1. final_snapshot frozen while wt.ended=False, ls.phase='running', session.state='running'.
            run_id1, fake_run1, src1 = await start_paused_run(env, 50084)
            src1.time = TimeInfo(10 * MS, False, False, True, holding=False, time_epoch=2)
            src1.consistent = False
            assert env.server.runs.current is not None
            await env.server.runs.current.variables.refresh(force=True)
            assert env.server.runs.current.variables.final_snapshot is not None
            assert env.server.runs.current.variables.time is not None
            assert env.server.runs.current.variables.time.ended is False
            assert env.server.runs.current.session.state == "running"
            assert env.server.runs.current.variables.state == "ready"

            src1.calls.clear()
            code1, snap1 = await env.client.get(f"api/runs/{run_id1}/snapshot?peer=Ghost1")
            assert code1 == 200, snap1
            RunSnapshotResponse.model_validate(snap1)
            assert snap1["run_state"] == "ended"
            assert snap1["peers"]["Ghost1"]["status"] == "missing"
            assert src1.calls == []
            await fake_run1.finish()

            # 2. session.phase == "ended" arrives without launcher_state phase="ended" while final_snapshot is None.
            run_id2, fake_run2, src2 = await start_paused_run(env, 50085)
            src2.release_read.clear()
            fake_run2.emit("phase", run=run_id2, phase="ended")
            assert env.server.runs.current is not None
            assert env.server.runs.current.session.phase == "ended"
            assert env.server.runs.current.variables.final_snapshot is None

            calls_before2 = len(src2.calls)
            code2, err2 = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2 == 409 and err2["error"]["code"] == "snapshot-inconsistent", (code2, err2)
            assert len(src2.calls) <= calls_before2 + 1

            src2.time = TimeInfo(10 * MS, False, False, True, holding=False, time_epoch=2)
            src2.consistent = False
            src2.release_read.set()
            fake_run2.emit(
                "result",
                run=run_id2,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run2.finish()
            src2.calls.clear()
            code2_done, snap2_done = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_done == 200 and snap2_done["run_state"] == "ended", (code2_done, snap2_done)
            assert src2.calls == []

            # 3. session.result is not None arrives while wt.ended=False and final_snapshot is None.
            run_id3, fake_run3, src3 = await start_paused_run(env, 50086)
            src3.release_read.clear()
            fake_run3.emit(
                "result",
                run=run_id3,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            assert env.server.runs.current is not None
            assert env.server.runs.current.session.result is not None
            assert env.server.runs.current.variables.final_snapshot is None

            calls_before3 = len(src3.calls)
            code3, err3 = await env.client.get(f"api/runs/{run_id3}/snapshot?peer=Ghost1")
            assert code3 == 409 and err3["error"]["code"] == "snapshot-inconsistent", (code3, err3)
            assert len(src3.calls) <= calls_before3 + 1

            src3.time = TimeInfo(10 * MS, False, False, True, holding=False, time_epoch=2)
            src3.consistent = False
            src3.release_read.set()
            await fake_run3.finish()
            src3.calls.clear()
            code3_done, snap3_done = await env.client.get(f"api/runs/{run_id3}/snapshot?peer=Ghost1")
            assert code3_done == 200 and snap3_done["run_state"] == "ended", (code3_done, snap3_done)
            assert src3.calls == []

            # 4a. launcher_running == False (process exited) while wt.ended=False and final_snapshot is None.
            run_id4, fake_run4, src4 = await start_paused_run(env, 50087)
            fake_run4.exit_process(0)
            assert env.server.runs.current is not None
            assert env.server.runs.current.session.launcher_running is False
            assert env.server.runs.current.session.state == "running"
            assert env.server.runs.current.variables.final_snapshot is None

            src4.calls.clear()
            code4, err4 = await env.client.get(f"api/runs/{run_id4}/snapshot?peer=Ghost1")
            assert code4 == 409 and err4["error"]["code"] == "snapshot-inconsistent", (code4, err4)
            assert src4.calls == []

            src4.time = TimeInfo(10 * MS, False, False, True, holding=False, time_epoch=2)
            src4.consistent = False
            fake_run4.emit(
                "result",
                run=run_id4,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run4.finish()
            src4.calls.clear()
            code4_done, snap4_done = await env.client.get(f"api/runs/{run_id4}/snapshot?peer=Ghost1")
            assert code4_done == 200 and snap4_done["run_state"] == "ended", (code4_done, snap4_done)
            assert src4.calls == []

            # 4b. variables.closed / _closing while _close_variables awaits source.close() (even if process_exited=False).
            run_id5, fake_run5, src5 = await start_paused_run(env, 50088)
            src5.release_close.clear()
            finish_task = asyncio.create_task(fake_run5.finish(process_exited=False))
            await src5.close_entered.wait()
            assert env.server.runs.current is not None
            assert env.server.runs.current.variables.closed is True
            assert env.server.runs.current.variables.state == "ready"
            assert env.server.runs.current.session.state == "running"

            src5.calls.clear()
            code5, err5 = await env.client.get(f"api/runs/{run_id5}/snapshot?peer=Ghost1")
            assert code5 == 409 and err5["error"]["code"] == "snapshot-inconsistent", (code5, err5)
            assert src5.calls == []

            src5.release_close.set()
            await finish_task
            src5.calls.clear()
            code5_done, err5_done = await env.client.get(f"api/runs/{run_id5}/snapshot?peer=Ghost1")
            assert code5_done == 409 and err5_done["error"]["code"] == "snapshot-unavailable", (code5_done, err5_done)
            assert src5.calls == []

    asyncio.run(scenario())


def test_run_snapshot_all_unknown_legacy_launcher_step_advance_beats_stale_watch() -> None:
    """Legacy launcher (no time_epoch) stepping past stale Watch returns newer ls pause while keeping not-wt_paused rejection."""

    def emit_legacy_state(fake_run, *, rev: int, paused: bool, paused_at_ms: int | None, holding: bool) -> None:
        fake_run.emit(
            "state",
            run=fake_run.spec.config,
            rev=rev,
            phase="running",
            paused=paused,
            paused_at_ms=paused_at_ms,
            paused_at_ns=None if paused_at_ms is None else paused_at_ms * MS,
            holding=holding,
            speed=1,
            pacing="on-time",
            stop={"requests": 0, "by": None},
            scenario=False,
            handed_over=False,
            scenario_over_at_ms=None,
            allowed=_ok_allowed(),
            outside=[],
        )

    async def scenario() -> None:
        sources: list[_SnapshotSource] = []

        def make_source(_addr: str, _tok: str) -> _SnapshotSource:
            src = _SnapshotSource()
            sources.append(src)
            return src

        schema = [{"name": "rpm", "type": "integer", "role": "output"}]

        async with in_process_gui(CONFIGS, variables=True, source=make_source) as env:
            # --- Case 1: Initial hold 0ms -> same-ts hold release -> step 20ms while wt is still stale at (0ms, holding=True) ---
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id = started["run_id"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50089", tls=False, credentials="")
            src = sources[-1]
            assert src.sink is not None
            src.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src.time = TimeInfo(0, True, False, False, holding=True, time_epoch=0)
            src.samples = {"Engine": ListSample("e1", 0, 1, [800])}
            src.peer_connected = {"Engine": True}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            emit_legacy_state(fake_run, rev=1, paused=True, paused_at_ms=0, holding=True)

            # Normal control at initial hold (0ms, holding=True).
            src.calls.clear()
            code0, snap0 = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code0 == 200 and snap0["sim_ms"] == 0 and snap0["holding"] is True, (code0, snap0)
            assert snap0["time_epoch"] == 0
            assert src.calls == []

            # Same-timestamp hold release (0ms, holding=False) beats stale wt (0ms, holding=True).
            emit_legacy_state(fake_run, rev=2, paused=True, paused_at_ms=0, holding=False)
            src.calls.clear()
            code_rel, snap_rel = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_rel == 200, snap_rel
            RunSnapshotResponse.model_validate(snap_rel)
            assert (snap_rel["sim_ms"], snap_rel["holding"], snap_rel["time_epoch"]) == (0, False, None)
            assert src.calls == []

            # Step advance to (20ms, holding=False) while wt is STILL stale at (0ms, holding=True).
            emit_legacy_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False)
            src.calls.clear()
            code_step, snap_step = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_step == 200, snap_step
            RunSnapshotResponse.model_validate(snap_step)
            assert (snap_step["sim_ms"], snap_step["sim_ns"], snap_step["holding"], snap_step["time_epoch"]) == (
                20, 20 * MS, False, None
            )
            assert src.calls == []

            # Next legitimate step: Watch catches up to (20ms, holding=False, time_epoch=0).
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=0)
            src.sink.on_time(src.time)
            src.calls.clear()
            code_sync, snap_sync = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Ghost1")
            assert code_sync == 200, snap_sync
            assert (snap_sync["sim_ms"], snap_sync["holding"], snap_sync["time_epoch"]) == (20, False, 0)
            assert src.calls == []
            await fake_run.finish()

            # --- Case 2: 10ms -> paused=False -> 20ms with stale wt, plus conservative rejection when not wt_paused ---
            st2, started2 = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st2 == 200, started2
            run_id2 = started2["run_id"]
            fake_run2 = env.runtime.runs[-1]
            await fake_run2.started.wait()
            fake_run2.emit("control_server", address="127.0.0.1:50090", tls=False, credentials="")
            src2 = sources[-1]
            assert src2.sink is not None
            src2.sink.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
            src2.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=0)
            src2.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1200])}
            src2.peer_connected = {"Engine": True}
            src2.peer_settled = {"Engine": True}
            src2.sink.on_time(src2.time)
            src2.sink.on_synced()
            emit_legacy_state(fake_run2, rev=1, paused=True, paused_at_ms=10, holding=False)

            code2_0, snap2_0 = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_0 == 200 and snap2_0["sim_ms"] == 10, (code2_0, snap2_0)

            # paused=False -> 409 not-paused
            emit_legacy_state(fake_run2, rev=2, paused=False, paused_at_ms=None, holding=False)
            src2.calls.clear()
            code2_run, err2_run = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_run == 409 and err2_run["error"]["code"] == "not-paused", (code2_run, err2_run)
            assert src2.calls == []

            # Re-paused at 20ms while wt is still stale at (10ms, paused=True) -> 200 paused at 20ms.
            emit_legacy_state(fake_run2, rev=3, paused=True, paused_at_ms=20, holding=False)
            src2.calls.clear()
            code2_20, snap2_20 = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_20 == 200, snap2_20
            RunSnapshotResponse.model_validate(snap2_20)
            assert (snap2_20["sim_ms"], snap2_20["sim_ns"], snap2_20["holding"], snap2_20["time_epoch"]) == (
                20, 20 * MS, False, None
            )
            assert src2.calls == []

            # Conservative rejection preserved: when Watch reports running (not wt_paused), un-epoched ls stays 409.
            src2.time = TimeInfo(15 * MS, False, True, False, holding=False, time_epoch=0)
            src2.sink.on_time(src2.time)
            src2.calls.clear()
            code2_cons, err2_cons = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_cons == 409 and err2_cons["error"]["code"] == "not-paused", (code2_cons, err2_cons)
            assert src2.calls == []

            # Next legitimate step: Watch catches up to 20ms paused -> 200 paused at 20ms.
            src2.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=0)
            src2.sink.on_time(src2.time)
            src2.calls.clear()
            code2_ok, snap2_ok = await env.client.get(f"api/runs/{run_id2}/snapshot?peer=Ghost1")
            assert code2_ok == 200 and (snap2_ok["sim_ms"], snap2_ok["time_epoch"]) == (20, 0), (code2_ok, snap2_ok)
            assert src2.calls == []
            await fake_run2.finish()

    asyncio.run(scenario())




