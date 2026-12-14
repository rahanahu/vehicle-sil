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
    """Covers all 8 decision branches (503, 400, 409 session-changed, 404, 409 not-ready, 400 peer, 409 not-paused, 200)."""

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

            # 6. Unknown ?peer= -> 400 unknown-participant (checked before not-paused)
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine&peer=Ghost")
            assert code == 400 and err["error"]["code"] == "unknown-participant"
            assert err["error"]["detail"] == {"peer": "Ghost"}

            # 7. Active run running (!paused && !ended) -> 409 not-paused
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

            code, filtered = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Engine")
            assert code == 200, filtered
            RunSnapshotResponse.model_validate(filtered)
            assert list(filtered["peers"]) == ["Engine"]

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
            src.sink.on_peers([
                PeerInfo("Dropped", "d1", False, [{"name": "rpm", "type": "integer", "role": "output"}],
                         virtual_time=True, step_ns=10 * MS, sample_period_ns=0),
            ], [])
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=4)
            src.samples = {
                "Engine": ListSample("e1", 20 * MS, 3, [2400]),
                "Manual": ListSample("m1", 10 * MS, 1, [111]),
                "Dropped": ListSample("d1", 10 * MS, 1, [222]),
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
            assert snap["peers"]["Dropped"]["values"] == {"rpm": 222}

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
            assert ended_snap["peers"]["Dropped"]["values"] == {"rpm": 222}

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


def test_run_snapshot_peer_removed_during_refresh_returns_unknown_participant() -> None:
    """If a requested ?peer= disappears during refresh(), GET /snapshot returns 400 unknown-participant."""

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
            code, err = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Dashboard")
            assert code == 400 and err["error"]["code"] == "unknown-participant", (code, err)
            assert err["error"]["detail"] == {"peer": "Dashboard"}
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

            # Live Variables state did not cache the pre-advance 10ms read; next GET /snapshot reads 20ms/epoch=2.
            assert env.server.runs.current is not None
            assert env.server.runs.current.variables._last_snapshot_time is None
            assert env.server.runs.current.variables.peers["Engine"].read is None

            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2200])}
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["sim_ns"], snap2["time_epoch"], snap2["holding"]) == (20, 20 * MS, 2, False)
            assert snap2["peers"]["Engine"]["status"] == "observed"
            assert snap2["peers"]["Engine"]["sample_ms"] == 20
            assert snap2["peers"]["Engine"]["values"] == {"rpm": 2200}

            # Duplicate state at the same stop point (e.g. speed change while paused) does not invalidate standing cache.
            epoch_before = env.server.runs.current.variables._epoch
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            assert env.server.runs.current.variables._epoch == epoch_before
            assert env.server.runs.current.variables._last_snapshot_time == src.time
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_refresh_failure_at_new_stop_does_not_leak_old_cache() -> None:
    """Transient SourceError at a new stop point never mixes old _last_snapshot_time/holding/settled with new time_epoch."""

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
            ], [])
            src.time = TimeInfo(0, True, False, False, holding=True, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 0, 1, [800])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()
            _emit_state(fake_run, rev=1, phase="waiting", paused=True, paused_at_ms=0, holding=True, time_epoch=1)

            # 1. Establish cached snapshot at t=0, holding=True, epoch=1.
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            assert (snap1["sim_ms"], snap1["time_epoch"], snap1["holding"]) == (0, 1, True)
            assert snap1["peers"]["Engine"]["status"] == "observed"

            # 2. Direct pause-to-pause advance (no intermediate paused=False) to 20ms/holding=False/epoch=2,
            #    followed by transient SourceError during refresh(): must not leak t=0, holding=True, or status=observed.
            _emit_state(fake_run, rev=2, phase="running", paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["sim_ns"], snap2["time_epoch"], snap2["holding"]) == (20, 20 * MS, 2, False)
            assert snap2["peers"]["Engine"]["status"] == "not-settled"
            assert snap2["peers"]["Engine"]["sample_ms"] == 0
            assert snap2["peers"]["Engine"]["values"] == {"rpm": 800}

            # 3. Normal paused=False -> paused=True (30ms/epoch=3) while Watch time still lags at 0ms/epoch=1,
            #    with transient SourceError("unavailable"): reports coherent 30ms/epoch=3, status=not-settled.
            _emit_state(fake_run, rev=3, phase="running", paused=False, paused_at_ms=None, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=4, phase="running", paused=True, paused_at_ms=30, holding=False, time_epoch=3)
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: transient")
            code3, snap3 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code3 == 200, snap3
            RunSnapshotResponse.model_validate(snap3)
            assert (snap3["sim_ms"], snap3["sim_ns"], snap3["time_epoch"], snap3["holding"]) == (30, 30 * MS, 3, False)
            assert snap3["peers"]["Engine"]["status"] == "not-settled"

            # 4. Once transient error clears, fresh GetSnapshot succeeds cleanly.
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples = {"Engine": ListSample("e1", 30 * MS, 3, [3000])}
            code4, snap4 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code4 == 200, snap4
            RunSnapshotResponse.model_validate(snap4)
            assert (snap4["sim_ms"], snap4["sim_ns"], snap4["time_epoch"], snap4["holding"]) == (30, 30 * MS, 3, False)
            assert snap4["peers"]["Engine"]["status"] == "observed"
            assert snap4["peers"]["Engine"]["values"] == {"rpm": 3000}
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
    """An in-flight GetSnapshot started after unsettle() must not overwrite a newer launcher stop point or Watch state."""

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

            code0, snap0 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code0 == 200, snap0
            assert (snap0["sim_ms"], snap0["time_epoch"]) == (10, 1)
            assert snap0["peers"]["Engine"]["status"] == "observed"

            # POST /api/time step calls run.variables.unsettle(), clearing _last/_last_snapshot_time/_last_launcher_stop.
            st_time, _ = await env.client.post(
                "api/time",
                {"command": "step", "ms": 10, "run_id": run_id, "instance": instance},
            )
            assert st_time == 200
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert v._last is None and v._last_snapshot_time is None and v._last_launcher_stop is None

            # Start an in-flight GetSnapshot returning the stale (10ms, epoch=1) before the new launcher state arrives.
            src.read_entered.clear()
            src.release_read.clear()
            inflight = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.read_entered.wait()

            # Launcher now announces the new stop point (20ms, epoch=2) while GetSnapshot(10ms/e1) is still in flight.
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            src.release_read.set()
            code1, _ = await inflight
            assert code1 == 200

            # Stale (10ms/e1) read must not pollute cached state, clear _last_launcher_stop, or emit Watch paused=True@10ms.
            assert v._last_snapshot_time is None
            assert v.peers["Engine"].read is None
            assert v._last_launcher_stop == (20 * MS, False, 2)
            w = Watch(1, None, 0.05, 0.0, lambda _: None)
            msg = v.values_message(w)
            assert msg["paused"] is False

            # A subsequent failed GET /snapshot falls back to coherent launcher stop (20ms, epoch=2, not-settled).
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["sim_ns"], snap2["time_epoch"]) == (20, 20 * MS, 2)
            assert snap2["peers"]["Engine"]["status"] == "not-settled"
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_lagging_control_server_after_launcher_stop_does_not_cache_stale_read() -> None:
    """When control server lags behind a recorded launcher stop point, the stale read is never cached as current."""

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
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=1)
            src.consistent = True
            src.samples = {"Engine": ListSample("e1", 10 * MS, 1, [1100])}
            src.peer_settled = {"Engine": True}
            src.sink.on_time(src.time)
            src.sink.on_synced()

            # Launcher is already paused at (20ms, epoch=2), while control server still returns lagging (10ms, epoch=1).
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            code1, _ = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            assert v._last is None
            assert v._last_snapshot_time is None
            assert v.peers["Engine"].read is None
            assert v._last_launcher_stop == (20 * MS, False, 2)
            assert v._news is True
            w = Watch(1, None, 0.05, 0.0, lambda _: None)
            assert v.values_message(w)["paused"] is False

            # Next GET /snapshot fails -> must report (20ms, epoch=2, not-settled), never cached 10ms/observed.
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: transient")
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["time_epoch"]) == (20, 2)
            assert snap2["peers"]["Engine"]["status"] == "not-settled"

            # Once control server catches up to (20ms, epoch=2), cache updates and _last_launcher_stop clears.
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples = {"Engine": ListSample("e1", 20 * MS, 2, [2100])}
            code3, snap3 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code3 == 200, snap3
            assert (snap3["sim_ms"], snap3["time_epoch"]) == (20, 2)
            assert snap3["peers"]["Engine"]["status"] == "observed"
            assert v._last_launcher_stop is None
            await fake_run.finish()

    asyncio.run(scenario())


def test_run_snapshot_ended_cache_uses_newer_watch_availability_when_final_read_fails() -> None:
    """Watch availability updates clear stale peer.read availability so ended-run fallback never rewinds it."""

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

            # 2. Watch updates io.lamp -> "active"; stale peer.read.availability is cleared immediately.
            assert env.server.runs.current is not None
            v = env.server.runs.current.variables
            src.sink.on_availability("Engine", "e1", ["active", "active"])
            assert v.peers["Engine"].read is not None
            assert v.peers["Engine"].read.availability is None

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

            code2, ended_snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, ended_snap
            RunSnapshotResponse.model_validate(ended_snap)
            assert ended_snap["run_state"] == "ended"
            assert (ended_snap["sim_ms"], ended_snap["time_epoch"]) == (30, 3)
            assert ended_snap["peers"]["Engine"]["availability"] == {"io.lamp": "active", "rpm": "active"}

    asyncio.run(scenario())


def test_run_snapshot_same_epoch_pause_after_running_read_returns_200_on_refresh_failure() -> None:
    """Pausing at the same (sim_ns, time_epoch) or on a legacy launcher clears/rejects paused=False reads so GET /snapshot never returns 409."""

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

            # 1. Pre-state Watch refresh at (20ms, paused=False, epoch=2) followed by launcher pause at same (20ms, epoch=2).
            _emit_state(fake_run, rev=1, paused=False, paused_at_ms=None, holding=False, time_epoch=2)
            src.time = TimeInfo(20 * MS, False, True, False, holding=False, time_epoch=2)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 20 * MS, 1, [2000])}
            src.peer_settled = {"Engine": False}
            assert await v.refresh(force=True) is not None
            assert v._last_snapshot_time is not None and v._last_snapshot_time.paused is False

            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            assert v._last_snapshot_time is None
            assert v._last_launcher_stop == (20 * MS, False, 2)
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code1, snap1 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code1 == 200, snap1
            RunSnapshotResponse.model_validate(snap1)
            assert (snap1["sim_ms"], snap1["time_epoch"]) == (20, 2)
            assert snap1["peers"]["Engine"]["status"] == "not-settled"

            # 2. Launcher pause at (30ms, epoch=3) followed by a lagging Watch refresh returning (30ms, paused=False, epoch=3).
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=30, holding=False, time_epoch=3)
            src.time = TimeInfo(30 * MS, False, True, False, holding=False, time_epoch=3)
            src.consistent = False
            src.samples = {"Engine": ListSample("e1", 30 * MS, 2, [3000])}
            assert await v.refresh(force=True) is not None
            assert v._last_snapshot_time is None
            assert v._last_launcher_stop == (30 * MS, False, 3)
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: transient")
            code2, snap2 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, snap2
            RunSnapshotResponse.model_validate(snap2)
            assert (snap2["sim_ms"], snap2["time_epoch"]) == (30, 3)
            assert snap2["peers"]["Engine"]["status"] == "not-settled"

            # 3. Legacy launcher (no time_epoch field, control server time_epoch=0) pausing at same 40ms after running read.
            v.unsettle()
            src.time = TimeInfo(40 * MS, False, True, False, holding=False, time_epoch=0)
            src.samples = {"Engine": ListSample("e1", 40 * MS, 3, [4000])}
            assert await v.refresh(force=True) is not None
            assert v._last_snapshot_time is not None and v._last_snapshot_time.paused is False

            fake_run.emit(
                "state",
                run=fake_run.spec.config,
                rev=4,
                phase="running",
                paused=True,
                paused_at_ms=40,
                paused_at_ns=40 * MS,
                holding=False,
                speed=1,
                pacing="on-time",
                allowed=_ok_allowed(),
            )
            assert v._last_snapshot_time is None
            assert v._last_launcher_stop == (40 * MS, False, None)
            src.fail_next = SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            code3, snap3 = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code3 == 200, snap3
            RunSnapshotResponse.model_validate(snap3)
            assert snap3["sim_ms"] == 40
            assert snap3["peers"]["Engine"]["status"] == "not-settled"
            await fake_run.finish()

    asyncio.run(scenario())
