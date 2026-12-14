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

            code2, ended_snap = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code2 == 200, ended_snap
            RunSnapshotResponse.model_validate(ended_snap)
            assert ended_snap["run_state"] == "ended"
            assert (ended_snap["sim_ms"], ended_snap["time_epoch"]) == (30, 3)
            assert ended_snap["peers"]["Engine"]["availability"] == {"io.lamp": "active", "rpm": "active"}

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

            # 3. Run ends while active GET /snapshot RPC fails -> serves frozen 200 ended snapshot.
            src.read_entered.clear()
            src.release_read.clear()
            src.fail_next = SourceError("unavailable", "UNAVAILABLE: server closed on end")
            req_end = asyncio.create_task(env.client.get(f"api/runs/{run_id}/snapshot"))
            await src.read_entered.wait()
            fake_run.emit(
                "result",
                run=run_id,
                result={"vehicle_sil_run": 3, "result": "passed", "ok": True, "end": "completed"},
                launcher_ends=True,
                status={},
            )
            await fake_run.finish()
            src.release_read.set()
            code_end, body_end = await req_end
            assert code_end == 200, body_end
            RunSnapshotResponse.model_validate(body_end)
            assert body_end["run_state"] == "ended"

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
            assert ended["peers"]["Engine"]["availability"] == {"rpm": "inactive"}

    asyncio.run(scenario())
