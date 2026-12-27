"""Production-path HTTP/TCP regression tests for StepCoordinator contracts."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

import aiohttp
from aiohttp import web
from conftest import CONFIGS, Client, Gui
from fake_runtime import DEFAULT_FEATURES, FakeLauncher, FakeRun, FakeRuntime, default_check_result

from vehicle_sil_gui import step_coordinator as step_coord_mod
from vehicle_sil_gui.contracts import StepAndReadErrorDetail, StepAndReadResponse, VariableRefInput
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.server import GuiServer, Options
from vehicle_sil_gui.step_coordinator_payload import build_write_outcomes, parse_read_refs
from vehicle_sil_gui.source import (
    ListSample,
    OperationInfo,
    PeerInfo,
    SnapshotInfo,
    SourceError,
    TargetInfo,
    TimeInfo,
)
from vehicle_sil_gui.variables import Limits as VariableLimits

MS = 1_000_000

_ENGINE_SCHEMA: list[dict[str, Any]] = [
    {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
    {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
]
_DASHBOARD_SCHEMA: list[dict[str, Any]] = [
    {"name": "dash.mode", "type": "real", "role": "input", "min": 0.0, "max": 10.0},
    {"name": "dash.lamp", "type": "real", "role": "output", "availability": "active"},
]
_SLOW_SCHEMA: list[dict[str, Any]] = [
    {"name": "slow.out", "type": "real", "role": "output", "availability": "active"},
]


class _RegressionSource:
    """Controllable in-process Variable Source capturing RPC args, gates, and timeouts."""

    def __init__(self) -> None:
        self.sink = None
        self.time = TimeInfo(0, True, False, False, holding=True, time_epoch=0)
        self.samples: dict[str, ListSample | None] = {}
        self.peer_settled: dict[str, bool] = {}
        self.peer_availability: dict[str, dict[str, str]] = {}
        self.peer_incarnation: dict[str, str] = {}
        self.consistent = True
        self.operations: dict[int, OperationInfo] = {}
        self.next_seq = 0
        self.closed = False
        self.read_snapshot_calls: list[tuple[list[str], bool, float]] = []
        self.read_operation_calls: list[int] = []
        self.write_calls: list[tuple[list[tuple[str, str, object]], int | None, str, float]] = []
        self.write_entered: asyncio.Event | None = None
        self.write_gate: asyncio.Event | None = None
        self.wait_queued_entered: asyncio.Event | None = None
        self.wait_queued_gate: asyncio.Event | None = None
        self.snapshot_entered: asyncio.Event | None = None
        self.snapshot_gate: asyncio.Event | None = None
        self.read_operation_entered: asyncio.Event | None = None
        self.read_operation_gate: asyncio.Event | None = None
        self.write_error: SourceError | None = None
        self.wait_queued_error: SourceError | None = None
        self.snapshot_error: SourceError | None = None
        self.read_operation_error: SourceError | None = None
        self.on_snapshot: Callable[[_RegressionSource, list[str], bool], None] | None = None

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        self.read_snapshot_calls.append((list(peers), settle, timeout_s))
        if self.snapshot_entered is not None:
            self.snapshot_entered.set()
        if self.snapshot_gate is not None:
            await self.snapshot_gate.wait()
        if self.snapshot_error is not None:
            raise self.snapshot_error
        if self.on_snapshot is not None:
            self.on_snapshot(self, list(peers), settle)
        settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
        return SnapshotInfo(
            time=self.time,
            samples={p: self.samples.get(p) for p in peers},
            consistent=self.consistent,
            settled=self.consistent and all(settled_map.values()),
            peer_settled=settled_map,
            peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
            peer_incarnation={p: self.peer_incarnation[p] for p in peers if p in self.peer_incarnation},
        )

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        self.read_operation_calls.append(seq)
        if self.read_operation_entered is not None:
            self.read_operation_entered.set()
        if self.read_operation_gate is not None:
            await self.read_operation_gate.wait()
        if self.read_operation_error is not None:
            raise self.read_operation_error
        return self.operations.get(seq)

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        if self.wait_queued_entered is not None:
            self.wait_queued_entered.set()
        if self.wait_queued_gate is not None:
            await self.wait_queued_gate.wait()
        if self.wait_queued_error is not None:
            raise self.wait_queued_error
        return self.operations.get(seq)

    async def write(
        self,
        writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_s: float,
        *,
        targets=None,
    ) -> int:
        self.write_calls.append((list(writes), at_ns, late, timeout_s))
        if self.write_entered is not None:
            self.write_entered.set()
        if self.write_gate is not None:
            await self.write_gate.wait()
        if self.write_error is not None:
            raise self.write_error
        self.next_seq += 1
        seq = self.next_seq
        peers = list(dict.fromkeys(w[0] for w in writes))
        self.operations[seq] = OperationInfo(
            seq=seq,
            done=False,
            targets=[TargetInfo(peer=p, status="queued") for p in peers],
        )
        return seq

    async def close(self) -> None:
        self.closed = True


@dataclass
class _TcpGuiEnv:
    server: GuiServer
    runner: web.AppRunner
    runtime: FakeRuntime
    client: Client
    port: int
    token: str


@asynccontextmanager
async def _tcp_gui(
    *,
    sources: list[_RegressionSource],
    variable_limits: VariableLimits | None = None,
) -> AsyncIterator[_TcpGuiEnv]:
    """Starts a production-configured aiohttp AppRunner (handler_cancellation=False) on 127.0.0.1:0."""
    runtime = FakeRuntime()

    async def fake_check(argv: list[str], request, descriptions=None, text=None) -> tuple[int, dict]:
        return 0, default_check_result(argv[-1])

    def make_source(_addr: str, _tok: str) -> _RegressionSource:
        src = _RegressionSource()
        sources.append(src)
        return src

    extra: dict[str, object] = {}
    if variable_limits is not None:
        extra["variable_limits"] = variable_limits

    token = "regression-token"
    server = GuiServer(
        Options(
            root=CONFIGS,
            launcher=FakeLauncher(features=DEFAULT_FEATURES),
            port=0,
            token=token,
            stop_timeout_s=1.0,
            silent_after_s=5.0,
            source=make_source,
            runtime=runtime,
            check_runner=fake_check,
            **extra,
        )
    )
    runner = web.AppRunner(server.app(), access_log=None, handle_signals=False, shutdown_timeout=1.0)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = int(runner.addresses[0][1])
    server.hosts.discard("127.0.0.1:0")
    server.origins.discard("http://127.0.0.1:0")
    server.hosts.add(f"127.0.0.1:{port}")
    server.origins.add(f"http://127.0.0.1:{port}")
    assert runner.server is not None and runner.server.handler_cancellation is False
    http = aiohttp.ClientSession()
    gui = Gui(
        proc=None,
        port=port,
        token=token,
        url=f"http://127.0.0.1:{port}/#token={token}",
        stderr=CONFIGS / ".unused.err",
    )
    try:
        yield _TcpGuiEnv(
            server=server,
            runner=runner,
            runtime=runtime,
            client=Client(gui, http),
            port=port,
            token=token,
        )
    finally:
        await http.close()
        await server.shutdown()
        await runner.cleanup()


def _ok_allowed() -> dict[str, dict[str, Any]]:
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    return {k: dict(ok) for k in ("pause", "resume", "step", "speed", "run_until", "stop", "write")}


def _emit_state(
    fake_run: FakeRun,
    *,
    rev: int,
    paused: bool,
    paused_at_ms: int | None,
    paused_at_ns: int | None | object = ...,
    holding: bool = False,
    time_epoch: int | None = 0,
    phase: str = "running",
    stop: dict[str, Any] | None = None,
    handed_over: bool = False,
) -> None:
    if paused_at_ns is ...:
        resolved_ns = None if paused_at_ms is None else paused_at_ms * MS
    else:
        resolved_ns = paused_at_ns
    fields: dict[str, Any] = {
        "run": fake_run.spec.config,
        "rev": rev,
        "phase": phase,
        "paused": paused,
        "paused_at_ms": paused_at_ms,
        "paused_at_ns": resolved_ns,
        "holding": holding,
        "speed": 1,
        "pacing": "on-time",
        "stop": stop if stop is not None else {"requests": 0, "by": None},
        "scenario": False,
        "handed_over": handed_over,
        "scenario_over_at_ms": None,
        "allowed": _ok_allowed(),
        "outside": [],
    }
    if time_epoch is not None:
        fields["time_epoch"] = time_epoch
    fake_run.emit("state", **fields)


def _emit_command(
    fake_run: FakeRun,
    *,
    command: str,
    cmd_id: int | None,
    accepted: bool,
    source: str = "stdin",
    time_epoch: int | None = None,
    reason: str | None = None,
    message: str | None = None,
    ms: int | None = None,
    at_ms: int | None = None,
) -> None:
    fields: dict[str, Any] = {
        "run": fake_run.spec.config,
        "command": command,
        "source": source,
        "accepted": accepted,
        "reason": reason,
        "message": message,
        "id": cmd_id,
    }
    if time_epoch is not None:
        fields["time_epoch"] = time_epoch
    if ms is not None:
        fields["ms"] = ms
    if at_ms is not None:
        fields["at_ms"] = at_ms
    fake_run.emit("command", **fields)


async def _wait_for(predicate: Callable[[], bool], *, limit: int = 400) -> None:
    for _ in range(limit):
        if predicate():
            return
        await asyncio.sleep(0.005)
    raise AssertionError("condition did not become true within wait limit")


async def _setup_run(
    env: _TcpGuiEnv,
    sources: list[_RegressionSource],
    *,
    paused_at_ms: int | None = 0,
    holding: bool = False,
    time_epoch: int | None = 1,
    phase: str = "running",
    emit_initial_time: bool = True,
    extra_peers: list[PeerInfo] | None = None,
) -> tuple[str, str, FakeRun, _RegressionSource]:
    st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
    assert st == 200, started
    run_id, inst = started["run_id"], started["instance"]
    fake_run = env.runtime.runs[-1]
    await fake_run.started.wait()
    fake_run.emit("control_server", address="127.0.0.1:50060", tls=False, credentials=True)
    src = sources[-1]
    assert src.sink is not None
    peers = [
        PeerInfo(
            "Engine",
            "e1",
            True,
            _ENGINE_SCHEMA,
            virtual_time=True,
            step_ns=10 * MS,
            sample_period_ns=10 * MS,
         connection_id=1,),
        *(extra_peers or ()),
    ]
    src.sink.on_peers(peers, [])
    for p in peers:
        declared = {v["name"]: v["availability"] for v in p.variables if "availability" in v}
        if declared:
            src.peer_availability[p.name] = declared
    if emit_initial_time and paused_at_ms is not None and time_epoch is not None:
        src.time = TimeInfo(paused_at_ms * MS, True, not holding, False, holding=holding, time_epoch=time_epoch)
        src.sink.on_time(src.time)
    src.consistent = True
    src.samples["Engine"] = ListSample("e1", (paused_at_ms or 0) * MS, 1, [0.0, 800.0])
    src.peer_settled["Engine"] = True
    src.sink.on_synced()
    _emit_state(
        fake_run,
        rev=1,
        paused=True,
        paused_at_ms=paused_at_ms,
        holding=holding,
        time_epoch=time_epoch,
        phase=phase,
    )
    return run_id, inst, fake_run, src


async def _open_raw_step_post(
    env: _TcpGuiEnv,
    run_id: str,
    body: dict[str, Any],
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter, list[Any]]:
    """Opens a raw TCP socket to GuiServer and writes an HTTP/1.1 POST /api/runs/{run_id}/step-and-read."""
    assert env.runner.server is not None
    before_conns = set(env.runner.server.connections)
    reader, writer = await asyncio.open_connection("127.0.0.1", env.port)
    payload = json.dumps(body).encode("utf-8")
    raw_req = (
        f"POST /api/runs/{run_id}/step-and-read HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{env.port}\r\n"
        f"Origin: http://127.0.0.1:{env.port}\r\n"
        f"Authorization: Bearer {env.token}\r\n"
        f"Content-Type: application/json\r\n"
        f"Content-Length: {len(payload)}\r\n"
        f"Connection: close\r\n"
        f"\r\n"
    ).encode("ascii") + payload
    writer.write(raw_req)
    await writer.drain()
    await _wait_for(lambda: bool(set(env.runner.server.connections) - before_conns))
    new_conns = list(set(env.runner.server.connections) - before_conns)
    return reader, writer, new_conns


async def _close_raw_and_wait_server_detect(writer: asyncio.StreamWriter, server_conns: list[Any]) -> None:
    """Closes the client TCP socket and waits until aiohttp marks the server transport closed/closing."""
    writer.close()
    await writer.wait_closed()
    await _wait_for(
        lambda: all(conn.transport is None or conn.transport.is_closing() for conn in server_conns)
    )


# ---------------------------------------------------------------------------
# Start point, stop refusal, reservation refusal, exact arrival
# ---------------------------------------------------------------------------


def test_null_start_point_and_missing_epoch_refused_while_zero_is_valid() -> None:
    """Null paused_at_ns or absent time_epoch is refused (never filled with 0 or Watch time), while 0 is valid."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env,
                sources,
                paused_at_ms=None,
                holding=False,
                time_epoch=1,
                phase="starting",
                emit_initial_time=False,
            )

            # 1. Pre-start pause suppression (paused=True, paused_at_ns=None, variables.time=None) must be refused.
            c1, b1 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 150,
                },
            )
            assert c1 == 409, (c1, b1)
            StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["phase"] == "validate"
            assert src.write_calls == []
            assert fake_run.time_commands == []

            # 2. Even if Watch variables.time has a timestamp, null paused_at_ns on launcher state must stay refused.
            assert src.sink is not None
            src.sink.on_time(TimeInfo(50 * MS, True, True, False, holding=False, time_epoch=1))
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=1)
            c2, b2 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "timeout_ms": 150},
            )
            assert c2 == 409, (c2, b2)
            assert b2["error"]["detail"]["mutated"] is False
            assert fake_run.time_commands == []

            # 3. Missing time_epoch on launcher state must be refused (never synthesized as 0 or Watch epoch).
            src.sink.on_time(TimeInfo(0, True, False, False, holding=True, time_epoch=5))
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=0, paused_at_ns=0, holding=True, time_epoch=None)
            c3, b3 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "timeout_ms": 150},
            )
            assert c3 == 409, (c3, b3)
            assert b3["error"]["detail"]["mutated"] is False
            assert fake_run.time_commands == []

            # 4. Control: paused_at_ns == 0 and time_epoch == 0 is a valid start point and succeeds.
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=0, paused_at_ns=0, holding=True, time_epoch=0)
            req = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            assert fake_run.time_commands[0]["if_time_epoch"] == 0
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=1,
            )
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=10, holding=False, time_epoch=1)
            c4, b4 = await req
            assert c4 == 200, (c4, b4)
            StepAndReadResponse.model_validate(b4)
            assert b4["time"]["from_ns"] == 0
            assert b4["time"]["to_ns"] == 10 * MS
            assert b4["time"]["initial_hold"] is True
            assert b4["time_epoch"] == 1

            await fake_run.finish()

    asyncio.run(scenario())


def test_stop_requested_and_stopping_phase_refuse_step_with_latest_epoch() -> None:
    """Once stop is accepted or launcher is stopping, step-and-read is refused even with the latest time_epoch."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            # 1. Stop accepted via POST /api/stop-session before launcher emits phase=stopping or allowed.step.ok=False
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            st_stop, _ = await env.client.post(
                "api/stop-session", {"run_id": run_id, "instance": inst, "force": False}
            )
            assert st_stop == 200

            c1, b1 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 150,
                },
            )
            assert c1 == 409 and b1["error"]["code"] == "not-running", (c1, b1)
            StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["phase"] == "validate"
            assert src.write_calls == []
            assert fake_run.time_commands == []
            await fake_run.finish()

            # 2. Launcher state reports stop.requests > 0 even while allowed.step.ok is still True
            run_id2, inst2, fake_run2, src2 = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            _emit_state(
                fake_run2,
                rev=2,
                paused=True,
                paused_at_ms=0,
                holding=False,
                time_epoch=1,
                stop={"requests": 1, "by": "stop command"},
            )
            c2, b2 = await env.client.post(
                f"api/runs/{run_id2}/step-and-read",
                {
                    "instance": inst2,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 150,
                },
            )
            assert c2 == 409 and b2["error"]["code"] == "not-running", (c2, b2)
            assert b2["error"]["detail"]["mutated"] is False
            assert src2.write_calls == []
            assert fake_run2.time_commands == []
            await fake_run2.finish()

    asyncio.run(scenario())


def test_observed_future_pause_reservation_refused_before_write_and_runner_refusal_outcomes() -> None:
    """Observed future pause rejects relative step before writes; explicit run_until proceeds; Runner refusal maps mutated/seq."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Launcher accepts a future pause reservation at 1000ms while paused at 0ms.
            _emit_command(
                fake_run,
                command="pause",
                cmd_id=77,
                accepted=True,
                at_ms=1000,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=0, holding=False, time_epoch=2)

            # Relative step_ms=1 must be refused BEFORE Stage 3 writes and leave reservation/time/epoch intact!
            c1, b1 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "step_ms": 1,
                    "writes": {"Engine": {"engine.throttle": 42}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 150,
                },
            )
            assert c1 == 409 and b1["error"]["code"] == "future-pause", (c1, b1)
            StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["phase"] == "validate"
            assert src.write_calls == []
            assert fake_run.time_commands == []
            assert env.server.runs.step_coord._future_pause_at_ns.get(run_id) == 1000 * MS
            assert env.server.runs.current is not None
            assert env.server.runs.current.session.launcher_state is not None
            assert env.server.runs.current.session.launcher_state["paused_at_ns"] == 0
            assert env.server.runs.current.session.launcher_state["time_epoch"] == 2

            # 2. Explicit absolute run_until_ms IS permitted (replaces reservation).
            req_abs = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "run_until_ms": 20})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            assert fake_run.time_commands[0]["command"] == "run_until"
            assert fake_run.time_commands[0]["at_ms"] == 20
            _emit_command(
                fake_run,
                command="run_until",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                at_ms=20,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c_abs, b_abs = await req_abs
            assert c_abs == 200 and b_abs["time"]["to_ns"] == 20 * MS, (c_abs, b_abs)

            # 3. Unobserved reservation rejected by Runner: without writes -> mutated=False (refused).
            fake_run.time_commands.clear()
            req_ref = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="future-pause",
                message="a future pause is scheduled",
            )
            c_ref, b_ref = await req_ref
            assert c_ref == 409, (c_ref, b_ref)
            assert b_ref["error"]["detail"]["mutated"] is False
            assert b_ref["error"]["detail"]["operation"] is None
            assert b_ref["error"]["detail"]["reason"] == "future-pause"

            # 4. Unobserved reservation rejected by Runner AFTER writes -> mutated=True (unknown) + known seq.
            fake_run.time_commands.clear()
            src.read_snapshot_calls.clear()
            req_unk = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 55}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="future-pause",
                message="a future pause is scheduled",
            )
            c_unk, b_unk = await req_unk
            assert c_unk == 409, (c_unk, b_unk)
            assert b_unk["error"]["detail"]["mutated"] is True
            assert b_unk["error"]["detail"]["operation"]["seq"] == 1
            assert b_unk["error"]["detail"]["reason"] == "future-pause"
            assert env.server.runs.step_coord.active_step is None
            assert src.read_snapshot_calls == []

            await fake_run.finish()

    asyncio.run(scenario())


def test_exact_target_arrival_grid_at_ms_epoch_and_holding_cleared() -> None:
    """Require exact paused_at_ns == accepted at_ms * 1e6, epoch == E+1, holding cleared, and command match."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, _src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Overshoot (paused_at_ns=20ms > accepted at_ms=10ms) must be interrupted, never 200 OK.
            t1 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            c1, b1 = await t1
            assert c1 == 409 and b1["error"]["code"] == "interrupted", (c1, b1)
            assert b1["error"]["detail"]["mutated"] is True
            assert b1["error"]["detail"]["phase"] == "wait-pause"

            # 2. Grid-rounded accepted at_ms=10 for step_ms=1: stopping at 5ms is early-pause (not >= 1ms success!).
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=0, holding=False, time_epoch=2)
            t2 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 1})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=1,
                at_ms=10,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=5, holding=False, time_epoch=3)
            c2, b2 = await t2
            assert c2 == 409 and b2["error"]["code"] == "interrupted", (c2, b2)
            assert b2["error"]["detail"]["phase"] == "wait-pause"

            # 3. Exact match on grid-rounded accepted at_ms=10 succeeds.
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=0, holding=False, time_epoch=3)
            t3 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 1})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=1,
                at_ms=10,
                time_epoch=4,
            )
            _emit_state(fake_run, rev=6, paused=True, paused_at_ms=10, holding=False, time_epoch=4)
            c3, b3 = await t3
            assert c3 == 200 and b3["time"]["to_ns"] == 10 * MS, (c3, b3)

            # 4. Initial holding not cleared (state still has holding=True) must be interrupted.
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=7, paused=True, paused_at_ms=0, holding=True, time_epoch=4)
            t4 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=5,
            )
            _emit_state(fake_run, rev=8, paused=True, paused_at_ms=10, holding=True, time_epoch=5)
            c4, b4 = await t4
            assert c4 == 409 and b4["error"]["code"] == "interrupted", (c4, b4)

            # 5. Accepted command with unexpected time_epoch (!= E+1) must be rejected.
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=9, paused=True, paused_at_ms=10, holding=False, time_epoch=5)
            t5 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=20,
                time_epoch=7,  # expected 6
            )
            _emit_state(fake_run, rev=10, paused=True, paused_at_ms=20, holding=False, time_epoch=7)
            c5, b5 = await t5
            assert c5 == 409 and b5["error"]["code"] == "interrupted", (c5, b5)
            assert b5["error"]["detail"]["reason"] == "epoch-mismatch"

            # 6. Command event with mismatched command kind on same id must be ignored.
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=11, paused=True, paused_at_ms=10, holding=False, time_epoch=8)
            t6 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "timeout_ms": 150},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd_id6 = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="pause", cmd_id=cmd_id6, accepted=True, time_epoch=9)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=cmd_id6,
                accepted=False,
                reason="epoch-mismatch",
                message="stale epoch",
            )
            c6, b6 = await t6
            assert c6 == 409 and b6["error"]["code"] == "interrupted", (c6, b6)
            assert b6["error"]["detail"]["reason"] == "epoch-mismatch"
            assert b6["error"]["detail"]["mutated"] is False

            await fake_run.finish()

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# Pre-step baseline read, diff semantics, quarantine, and post-step snapshot consistency
# ---------------------------------------------------------------------------


def test_pre_step_baseline_diff_semantics_and_no_cross_tab_history_leak() -> None:
    """Pre-step settle=False baseline; low-period false/false, same-value new false/true, absent/bad null/null."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            # No GET /snapshot or Watch has populated peer.sample.
            assert env.server.runs.current is not None
            assert env.server.runs.current.variables.peers["Engine"].sample is None

            # 1. Low-period same sample (seq 1 before and after): 2 GetSnapshot RPCs, changed=False, sample_updated=False.
            src.read_snapshot_calls.clear()
            src.samples["Engine"] = ListSample("e1", 0, 1, [0.0, 800.0])
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            c1, b1 = await t1
            assert c1 == 200, (c1, b1)
            StepAndReadResponse.model_validate(b1)
            assert [(p, s) for p, s, _ in src.read_snapshot_calls] == [(["Engine"], False), (["Engine"], True)]
            assert b1["readings"]["rpm"]["value"] == 800.0
            assert b1["readings"]["rpm"]["changed"] is False
            assert b1["readings"]["rpm"]["sample_updated"] is False

            # 2. Same value, new sample (seq 1 -> seq 2): changed=False, sample_updated=True.
            fake_run.time_commands.clear()
            src.read_snapshot_calls.clear()
            t2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 2, [0.0, 800.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=20,
                time_epoch=3,
            )
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c2, b2 = await t2
            assert c2 == 200, (c2, b2)
            assert b2["readings"]["rpm"]["value"] == 800.0
            assert b2["readings"]["rpm"]["changed"] is False
            assert b2["readings"]["rpm"]["sample_updated"] is True

            # 3. First sample (pre-step has sample=None) even when peer.sample holds another tab's history -> null/null.
            assert src.sink is not None
            src.sink.on_samples({"Engine": ListSample("e1", 20 * MS, 2, [0.0, 800.0])})
            fake_run.time_commands.clear()
            src.samples["Engine"] = None
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.samples["Engine"] = ListSample("e1", 30 * MS, 3, [0.0, 800.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=30,
                time_epoch=4,
            )
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            c3, b3 = await t3
            assert c3 == 200, (c3, b3)
            assert b3["readings"]["rpm"]["changed"] is None
            assert b3["readings"]["rpm"]["sample_updated"] is None

            # 4. Pre-step unsettled peer -> null/null.
            fake_run.time_commands.clear()
            src.peer_settled["Engine"] = False
            src.samples["Engine"] = ListSample("e1", 30 * MS, 3, [0.0, 800.0])
            t4 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.peer_settled["Engine"] = True
            src.samples["Engine"] = ListSample("e1", 40 * MS, 4, [0.0, 900.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=40,
                time_epoch=5,
            )
            src.time = TimeInfo(40 * MS, True, True, False, holding=False, time_epoch=5)
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=40, holding=False, time_epoch=5)
            c4, b4 = await t4
            assert c4 == 200, (c4, b4)
            assert b4["readings"]["rpm"]["changed"] is None
            assert b4["readings"]["rpm"]["sample_updated"] is None

            # 5. Contradictory regressing seq (10 -> 9) -> null/null.
            fake_run.time_commands.clear()
            src.samples["Engine"] = ListSample("e1", 40 * MS, 10, [0.0, 900.0])
            t5 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.samples["Engine"] = ListSample("e1", 50 * MS, 9, [0.0, 950.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=50,
                time_epoch=6,
            )
            src.time = TimeInfo(50 * MS, True, True, False, holding=False, time_epoch=6)
            _emit_state(fake_run, rev=6, paused=True, paused_at_ms=50, holding=False, time_epoch=6)
            c5, b5 = await t5
            assert c5 == 200, (c5, b5)
            assert b5["readings"]["rpm"]["changed"] is None
            assert b5["readings"]["rpm"]["sample_updated"] is None

            # 6. Observed same-incarnation reconnect between Stage 2 and Stage 7 cuts diff comparison -> null/null.
            fake_run.time_commands.clear()
            src.samples["Engine"] = ListSample("e1", 50 * MS, 11, [0.0, 950.0])
            t6 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.sink.on_peers(
                [PeerInfo("Engine", "e1", False, _ENGINE_SCHEMA, virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS, connection_id=1)],
                [],
            )
            src.sink.on_peers(
                [PeerInfo("Engine", "e1", True, _ENGINE_SCHEMA, virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS, connection_id=1)],
                [],
            )
            src.samples["Engine"] = ListSample("e1", 60 * MS, 12, [0.0, 960.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=60,
                time_epoch=7,
            )
            src.time = TimeInfo(60 * MS, True, True, False, holding=False, time_epoch=7)
            _emit_state(fake_run, rev=7, paused=True, paused_at_ms=60, holding=False, time_epoch=7)
            c6, b6 = await t6
            assert c6 == 200, (c6, b6)
            assert b6["readings"]["rpm"]["value"] == 960.0
            assert b6["readings"]["rpm"]["changed"] is None
            assert b6["readings"]["rpm"]["sample_updated"] is None

            # 7. Cross-request history cache must not exist on StepCoordinator.
            assert not hasattr(env.server.runs.step_coord, "_last_observed_samples")

            await fake_run.finish()

    asyncio.run(scenario())


def test_pre_step_read_does_not_increment_quarantine_and_zero_rpc_for_empty_or_unknown() -> None:
    """Pre-step settle=False never bumps unsettled streaks; quarantined ECU not re-waited; empty/unknown -> 0 RPC."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            slow_peer = PeerInfo(
                "SlowEcu",
                "s1",
                True,
                _SLOW_SCHEMA,
                virtual_time=True,
                step_ns=10 * MS,
                sample_period_ns=10 * MS,
             connection_id=1,)
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1, extra_peers=[slow_peer]
            )
            run = env.server.runs.current
            assert run is not None

            # 1. Pre-step settle=False with SlowEcu unsettled must NOT increment _unsettled_attempts.
            src.read_snapshot_calls.clear()
            src.samples["SlowEcu"] = ListSample("s1", 0, 1, [1.0])
            src.peer_settled["SlowEcu"] = False
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {"rpm": "Engine.engine.speed", "slow": "SlowEcu.slow.out"},
                    },
                )
            )
            try:
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                assert len(src.read_snapshot_calls) == 1
                assert src.read_snapshot_calls[0][1] is False
                assert run.variables._unsettled_attempts.get("SlowEcu", 0) == 0

                # Quarantine SlowEcu at the target stop point (10ms, epoch 2) before Stage 7 reads -> Stage 7 must NOT settle SlowEcu.
                src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
                src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 850.0])
                run.variables._settle_key = (10 * MS, 2)
                run.variables._quarantined_peers.add("SlowEcu")
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=10,
                    time_epoch=2,
                )
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                c1, b1 = await t1
            finally:
                if not t1.done():
                    t1.cancel()
                    try:
                        await t1
                    except BaseException:
                        pass
            assert c1 == 200, (c1, b1)
            stage7_calls = [(p, s) for p, s, _ in src.read_snapshot_calls[1:]]
            assert (["Engine"], True) in stage7_calls
            assert (["SlowEcu"], False) in stage7_calls

            # 2. Empty read ({} / None) and all-unknown read issue 0 GetSnapshot RPCs total.
            src.read_snapshot_calls.clear()
            for idx, read_arg in enumerate((None, {}, {"u": "UnknownPeer.sig"}), start=1):
                fake_run.time_commands.clear()
                body: dict[str, Any] = {"instance": inst, "step_ms": 10}
                if read_arg is not None:
                    body["read"] = read_arg
                t_zero = asyncio.create_task(env.client.post(f"api/runs/{run_id}/step-and-read", body))
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=10 + 10 * idx,
                    time_epoch=2 + idx,
                )
                _emit_state(
                    fake_run,
                    rev=2 + idx,
                    paused=True,
                    paused_at_ms=10 + 10 * idx,
                    holding=False,
                    time_epoch=2 + idx,
                )
                cz, bz = await t_zero
                assert cz == 200, (cz, bz)
            assert src.read_snapshot_calls == []

            await fake_run.finish()

    asyncio.run(scenario())


def test_stage7_repause_epoch_divergence_rejected_and_post_freeze_immutable() -> None:
    """Stage 7 rejects higher epoch at same timestamp even with pause_requested; post-freeze Stage 8 is immutable."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Stage 7 re-pause epoch 2 -> 3 (and 4 -> 9) at same timestamp with pause_requested=True must interrupt!
            for idx, (start_ms, start_ep, bumped_ep) in enumerate(((0, 1, 3), (10, 3, 9)), start=1):
                fake_run.time_commands.clear()
                _emit_state(fake_run, rev=10 * idx, paused=True, paused_at_ms=start_ms, holding=False, time_epoch=start_ep)
                src.time = TimeInfo(start_ms * MS, True, True, False, holding=False, time_epoch=start_ep)
                src.snapshot_entered = None
                src.snapshot_gate = None

                target_ms = start_ms + 10
                expected_ep = start_ep + 1
                t_req = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                    )
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                # Arm Stage 7 gate AFTER pre-step read has completed and step command was sent.
                src.snapshot_entered = asyncio.Event()
                src.snapshot_gate = asyncio.Event()
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=target_ms,
                    time_epoch=expected_ep,
                )
                _emit_state(
                    fake_run,
                    rev=10 * idx + 1,
                    paused=True,
                    paused_at_ms=target_ms,
                    holding=False,
                    time_epoch=expected_ep,
                )
                await src.snapshot_entered.wait()

                # Send pause during Stage 7 -> pause_requested=True, and snapshot returns bumped_ep at same target_ms.
                p_st, _ = await env.client.post(
                    "api/time", {"run_id": run_id, "instance": inst, "command": "pause"}
                )
                assert p_st == 200
                src.time = TimeInfo(target_ms * MS, True, True, False, holding=False, time_epoch=bumped_ep)
                src.snapshot_gate.set()

                code, err = await t_req
                assert code == 409 and err["error"]["code"] == "interrupted", (bumped_ep, code, err)
                StepAndReadErrorDetail.model_validate(err["error"]["detail"])
                assert err["error"]["detail"]["mutated"] is True
                assert err["error"]["detail"]["phase"] == "snapshot"

            # 2. Post-freeze immutability: once Stage 7 fixes the result, Stage 8 pause/mutations do not alter it.
            src.snapshot_entered = None
            src.snapshot_gate = None
            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=30, paused=True, paused_at_ms=20, holding=False, time_epoch=10)
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=10)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 2, [0.0, 800.0])
            src.read_operation_entered = asyncio.Event()
            src.read_operation_gate = asyncio.Event()

            t_imm = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.samples["Engine"] = ListSample("e1", 30 * MS, 3, [40.0, 1200.0])
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=11)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=30,
                time_epoch=11,
            )
            _emit_state(fake_run, rev=31, paused=True, paused_at_ms=30, holding=False, time_epoch=11)
            await src.read_operation_entered.wait()

            # Mutate run state and sample AFTER Stage 7 froze the readings & window.
            p_st2, _ = await env.client.post(
                "api/time", {"run_id": run_id, "instance": inst, "command": "pause"}
            )
            assert p_st2 == 200
            _emit_state(fake_run, rev=32, paused=True, paused_at_ms=30, holding=False, time_epoch=12)
            src.samples["Engine"] = ListSample("e1", 30 * MS, 4, [99.0, 9999.0])
            seq = src.next_seq
            src.operations[seq] = OperationInfo(
                seq=seq, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=30 * MS)]
            )
            src.read_operation_gate.set()

            c_imm, b_imm = await t_imm
            assert c_imm == 200, (c_imm, b_imm)
            assert b_imm["time_epoch"] == 11
            assert b_imm["time"]["to_ns"] == 30 * MS
            assert b_imm["readings"]["rpm"]["value"] == 1200.0

            await fake_run.finish()

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# Reverse-order conflict, real TCP disconnect, owner task & deadline
# ---------------------------------------------------------------------------


def test_reverse_order_write_conflict_blocks_step_while_queued_allows_step() -> None:
    """In-flight normal write rejects step-and-read immediately (409); once queued, step-and-read proceeds."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            dash_peer = PeerInfo(
                "Dashboard",
                "d1",
                True,
                _DASHBOARD_SCHEMA,
                virtual_time=True,
                step_ns=10 * MS,
                sample_period_ns=10 * MS,
             connection_id=1,)
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1, extra_peers=[dash_peer]
            )

            # 1. Start a normal POST /api/write and hold it in flight before acceptance completes.
            src.write_entered = asyncio.Event()
            src.write_gate = asyncio.Event()
            normal_write = asyncio.create_task(
                env.client.post(
                    "api/write",
                    {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            try:
                await src.write_entered.wait()

                # Step-and-read WITHOUT writes must be rejected immediately (409, mutated=False, 0 step commands).
                c_empty, b_empty = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "timeout_ms": 150},
                )
                assert c_empty == 409, (c_empty, b_empty)
                StepAndReadErrorDetail.model_validate(b_empty["error"]["detail"])
                assert b_empty["error"]["detail"]["mutated"] is False
                assert b_empty["error"]["detail"]["phase"] == "validate"
                assert fake_run.time_commands == []

                # Step-and-read WITH writes on a different peer must also be rejected immediately (409).
                c_other, b_other = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Dashboard": {"dash.mode": 2}}, "targets": {"Dashboard": {"incarnation": "d1", "connection_id": 1}},
                        "timeout_ms": 150,
                    },
                )
                assert c_other == 409, (c_other, b_other)
                assert b_other["error"]["detail"]["mutated"] is False
                assert len(src.write_calls) == 1
                assert fake_run.time_commands == []

                # 2. Complete acceptance of normal write -> operation is queued (done=False), NOT yet applied.
                src.write_gate.set()
                w_code, w_body = await normal_write
                assert w_code == 200 and w_body["operation"] == 1, (w_code, w_body)
                assert src.operations[1].done is False
            finally:
                src.write_gate.set()
                if not normal_write.done():
                    normal_write.cancel()
                    try:
                        await normal_write
                    except BaseException:
                        pass

            # Queued (already accepted) normal write MUST allow step-and-read to advance virtual time!
            src.write_entered = None
            src.write_gate = None
            t_step = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": 1},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.operations[1] = OperationInfo(
                seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS)]
            )
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            cs, bs = await t_step
            assert cs == 200 and bs["staged_writes"]["Engine"]["engine.throttle"]["status"] == "applied", (cs, bs)

            # 3. Forward conflict: while step-and-read (writes=None) is active, normal writes on ANY peer get 409.
            fake_run.time_commands.clear()
            t_active = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 100})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cw_fwd, ew_fwd = await env.client.post(
                "api/write",
                {"run_id": run_id, "instance": inst, "writes": {"Dashboard": {"dash.mode": 3}}, "targets": {"Dashboard": {"incarnation": "d1", "connection_id": 1}}},
            )
            assert cw_fwd == 409 and ew_fwd["error"]["code"] == "step-in-progress"
            cs_dup, es_dup = await env.client.post(
                f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10}
            )
            assert cs_dup == 409 and es_dup["error"]["code"] == "step-in-progress"

            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=100,
                at_ms=110,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=110, holding=False, time_epoch=3)
            ca, _ = await t_active
            assert ca == 200

            # 4. Failed normal write releases in-flight counter in finally.
            src.write_error = SourceError("refused", "rejected by hub")
            cf, _ = await env.client.post(
                "api/write",
                {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 15}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            assert cf == 400
            src.write_error = None

            fake_run.time_commands.clear()
            t_after = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=120,
                time_epoch=4,
            )
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=120, holding=False, time_epoch=4)
            c_ok, _ = await t_after
            assert c_ok == 200

            await fake_run.finish()

    asyncio.run(scenario())


def test_real_tcp_disconnect_blocks_stage4_launch_records_once_and_preserves_next_slot() -> None:
    """Closing the real TCP socket mid-write or mid-pre-read blocks subsequent writes/steps, records seq once, releases slot."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Real TCP close while Stage 3 wait_queued is blocked (seq=1 already written & recorded once).
            src.wait_queued_entered = asyncio.Event()
            src.wait_queued_gate = asyncio.Event()
            _r1, w1, conns1 = await _open_raw_step_post(
                env,
                run_id,
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 45}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 200,
                },
            )
            await src.wait_queued_entered.wait()
            await _close_raw_and_wait_server_detect(w1, conns1)
            src.wait_queued_gate.set()

            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert fake_run.time_commands == [], f"unexpected launch after TCP disconnect: {fake_run.time_commands}"
            assert src.sink is not None
            assert env.server.runs.current is not None
            assert 1 in env.server.runs.current.recording._open
            src.sink.on_operations(
                [OperationInfo(seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=0)])]
            )
            rec_st, rec = await env.client.get("api/recording")
            assert rec_st == 200 and rec["recording"]["writes"] == 1

            # 2. Real TCP close while Stage 3 source.write is in flight (before on_wrote).
            src.wait_queued_entered = None
            src.wait_queued_gate = None
            src.write_entered = asyncio.Event()
            src.write_gate = asyncio.Event()
            _r2, w2, conns2 = await _open_raw_step_post(
                env,
                run_id,
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 55}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 200,
                },
            )
            await src.write_entered.wait()
            await _close_raw_and_wait_server_detect(w2, conns2)
            src.write_gate.set()

            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert fake_run.time_commands == [], f"unexpected launch after TCP disconnect: {fake_run.time_commands}"
            assert 2 in env.server.runs.current.recording._open
            src.sink.on_operations(
                [OperationInfo(seq=2, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=0)])]
            )
            rec_st2, rec2 = await env.client.get("api/recording")
            assert rec_st2 == 200 and rec2["recording"]["writes"] == 1
            assert "Engine.engine.throttle: 55.0" in (rec2["recording"]["yaml"] or "")

            # 3. Real TCP close during Stage 2 pre-step read blocks BOTH Stage 3 write and Stage 4 step.
            src.write_entered = asyncio.Event()
            src.write_gate = None
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            writes_before = len(src.write_calls)
            _r3, w3, conns3 = await _open_raw_step_post(
                env,
                run_id,
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 65}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "read": {"rpm": "Engine.engine.speed"},
                    "timeout_ms": 200,
                },
            )
            snap_wait = asyncio.create_task(src.snapshot_entered.wait())
            write_wait = asyncio.create_task(src.write_entered.wait())
            done, pending = await asyncio.wait({snap_wait, write_wait}, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
            assert snap_wait in done, "expected pre-step baseline read before Stage 3 write"
            await _close_raw_and_wait_server_detect(w3, conns3)
            src.snapshot_gate.set()

            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert len(src.write_calls) == writes_before
            assert fake_run.time_commands == []

            # 4. Subsequent step-and-read succeeds cleanly on the released slot.
            src.snapshot_entered = None
            src.snapshot_gate = None
            src.write_entered = None
            t_next = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            cn, bn = await t_next
            assert cn == 200 and bn["time"]["to_ns"] == 10 * MS

            await fake_run.finish()

    asyncio.run(scenario())


def test_single_owner_task_skips_stage7_on_tcp_disconnect_and_bounds_write_deadline() -> None:
    """Monotonic deadline: Stage 3 write receives remaining step budget; post-launch TCP disconnect skips Stage 7."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources, variable_limits=VariableLimits(write_timeout_s=30.0)) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Single monotonic deadline bounds source.write timeout_s (not 30.0s default).
            t_budget = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 250,
                    },
                )
            )
            try:
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                assert len(src.write_calls) == 1
                observed_write_timeout = src.write_calls[0][3]
                assert observed_write_timeout <= 0.35, f"expected bounded deadline <=0.35s, got {observed_write_timeout}"
                src.operations[1] = OperationInfo(
                    seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS)]
                )
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=10,
                    time_epoch=2,
                )
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                cb, _ = await t_budget
                assert cb == 200
            finally:
                if not t_budget.done():
                    t_budget.cancel()
                    try:
                        await t_budget
                    except BaseException:
                        pass

            # 2. Real TCP close AFTER Stage 4 launch (in wait-pause): keeps slot until pause, skips Stage 7, preserves next slot.
            fake_run.time_commands.clear()
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            _r, w, conns = await _open_raw_step_post(
                env,
                run_id,
                {
                    "instance": inst,
                    "step_ms": 100,
                    "read": {"rpm": "Engine.engine.speed"},
                    "timeout_ms": 5000,
                },
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=100,
                at_ms=110,
                time_epoch=3,
            )
            await _wait_for(
                lambda: env.server.runs.step_coord.active_step is not None
                and env.server.runs.step_coord.active_step.stage == "wait-pause"
            )

            await _close_raw_and_wait_server_detect(w, conns)

            # Slot remains occupied while virtual time is advancing.
            c_busy, e_busy = await env.client.post(
                f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10}
            )
            assert c_busy == 409 and e_busy["error"]["code"] == "step-in-progress"

            # Pause arrives -> slot releases cleanly AND Stage 7 GetSnapshot is skipped for the disconnected caller!
            src.read_snapshot_calls.clear()
            src.time = TimeInfo(110 * MS, True, True, False, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=110, holding=False, time_epoch=3)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert src.read_snapshot_calls == [], f"Stage 7 should be skipped after TCP disconnect: {src.read_snapshot_calls}"

            # Immediately claim next slot and confirm the prior disconnected execution never releases it.
            fake_run.time_commands.clear()
            t_next = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            assert env.server.runs.step_coord.active_step is not None
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=120,
                time_epoch=4,
            )
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=120, holding=False, time_epoch=4)
            cn, bn = await t_next
            assert cn == 200 and bn["time"]["to_ns"] == 120 * MS

            await fake_run.finish()

    asyncio.run(scenario())


def test_moving_null_paused_at_ns_old_epoch_same_batch_and_true_early_pause() -> None:
    """Stage 6 waits through moving paused_at_ns=null / speed / old epochs, requires Stage 5 acceptance, and rejects early pause."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, _src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. accepted(epoch=2, at_ms=10) -> moving(paused=False, paused_at_ns=None) -> speed state -> paused at 10ms
            t1 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=False, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=2)
            sp_st, _ = await env.client.post(
                "api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": 2.0}
            )
            assert sp_st == 200
            _emit_state(fake_run, rev=3, paused=False, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=2)
            assert not t1.done()
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=10, paused_at_ns=10 * MS, holding=False, time_epoch=2)
            c1, b1 = await t1
            assert c1 == 200 and b1["time"]["to_ns"] == 10 * MS and b1["time_epoch"] == 2, (c1, b1)

            # 2. Old epoch (epoch=2) arriving after accepted(epoch=3, at_ms=20) is ignored; target pause at epoch=3 succeeds.
            fake_run.time_commands.clear()
            t2 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=20,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=10, paused_at_ns=10 * MS, holding=False, time_epoch=2)
            await asyncio.sleep(0.01)
            assert not t2.done()
            _emit_state(fake_run, rev=6, paused=True, paused_at_ms=20, paused_at_ns=20 * MS, holding=False, time_epoch=3)
            c2, b2 = await t2
            assert c2 == 200 and b2["time"]["to_ns"] == 20 * MS and b2["time_epoch"] == 3, (c2, b2)

            # 3. Same-batch / pre-drain arrival inside send_time (before drain returns) succeeds without skipping Stage 5.
            fake_run.time_commands.clear()
            orig_send_time = fake_run.send_time

            def _send_and_emit_same_batch(cmd: dict[str, Any]) -> bool:
                ok = orig_send_time(cmd)
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=cmd["id"],
                    accepted=True,
                    ms=10,
                    at_ms=30,
                    time_epoch=4,
                )
                _emit_state(
                    fake_run, rev=7, paused=True, paused_at_ms=30, paused_at_ns=30 * MS, holding=False, time_epoch=4
                )
                return ok

            fake_run.send_time = _send_and_emit_same_batch  # type: ignore[method-assign]
            try:
                c3, b3 = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            finally:
                fake_run.send_time = orig_send_time  # type: ignore[method-assign]
            assert c3 == 200 and b3["time"]["to_ns"] == 30 * MS and b3["time_epoch"] == 4, (c3, b3)

            # 4. State arriving alone without Stage 5 command acceptance NEVER completes the step (times out as unknown).
            fake_run.time_commands.clear()
            t4 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10, "timeout_ms": 80}
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_state(fake_run, rev=8, paused=True, paused_at_ms=40, paused_at_ns=40 * MS, holding=False, time_epoch=5)
            c4, b4 = await t4
            assert c4 == 504 and b4["error"]["code"] == "step-timeout", (c4, b4)
            assert b4["error"]["detail"]["mutated"] is True
            assert b4["error"]["detail"]["phase"] == "wait-command"

            # 5. Same-timestamp re-pause (epoch=7 when expected=6) interrupts; true early pause (45ms < 50ms) interrupts.
            fake_run.time_commands.clear()
            t5 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=50,
                time_epoch=6,
            )
            _emit_state(fake_run, rev=9, paused=True, paused_at_ms=50, paused_at_ns=50 * MS, holding=False, time_epoch=7)
            c5, b5 = await t5
            assert c5 == 409 and b5["error"]["code"] == "interrupted", (c5, b5)
            assert b5["error"]["detail"]["phase"] == "wait-pause"

            fake_run.time_commands.clear()
            _emit_state(fake_run, rev=10, paused=True, paused_at_ms=40, paused_at_ns=40 * MS, holding=False, time_epoch=7)
            t6 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=50,
                time_epoch=8,
            )
            _emit_state(fake_run, rev=11, paused=True, paused_at_ms=45, paused_at_ns=45 * MS, holding=False, time_epoch=8)
            c6, b6 = await t6
            assert c6 == 409 and b6["error"]["code"] == "interrupted", (c6, b6)
            assert b6["error"]["detail"]["reason"] == "early-pause"
            assert b6["error"]["detail"]["phase"] == "wait-pause"

            await fake_run.finish()

    asyncio.run(scenario())


def test_five_fault_injection_outcomes_unknown_detail_and_stage8_partial() -> None:
    """Same step input across 5 fault points: refused(false), empty-writes post-send(true), write+refusal(true+seq), Stage7(true+time), Stage8(200 partial)."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # Pattern 1: No writes + explicit Runner refusal -> mutated=False (refused)
            t1 = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="epoch-mismatch",
            )
            c1, b1 = await t1
            assert c1 == 409 and b1["error"]["detail"]["mutated"] is False and b1["error"]["detail"]["operation"] is None

            # Pattern 2a: Empty writes + drain failure after send_time -> mutated=True (unknown)
            fake_run.time_commands.clear()
            orig_drain = fake_run.drain

            async def _fail_drain(_timeout_s: float) -> bool:
                return False

            fake_run.drain = _fail_drain  # type: ignore[method-assign]
            try:
                c2a, b2a = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            finally:
                fake_run.drain = orig_drain  # type: ignore[method-assign]
            assert c2a == 409 and b2a["error"]["code"] == "not-running"
            assert b2a["error"]["detail"]["mutated"] is True
            assert b2a["error"]["detail"]["phase"] == "step"

            # Pattern 2b: Empty writes + command response lost (timeout) -> mutated=True (unknown)
            fake_run.time_commands.clear()
            c2b, b2b = await env.client.post(
                f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10, "timeout_ms": 50}
            )
            assert c2b == 504 and b2b["error"]["code"] == "step-timeout"
            assert b2b["error"]["detail"]["mutated"] is True
            assert b2b["error"]["detail"]["phase"] == "wait-command"

            # Pattern 3: Write admitted + Runner refuses time command -> mutated=True + known seq
            fake_run.time_commands.clear()
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="future-pause",
            )
            c3, b3 = await t3
            assert c3 == 409 and b3["error"]["detail"]["mutated"] is True
            assert b3["error"]["detail"]["operation"]["seq"] == 1
            assert b3["error"]["detail"]["reason"] == "future-pause"

            # Pattern 4: Stage 6 interval confirmed + Stage 7 read fails -> mutated=True + known time/target/seq in detail
            fake_run.time_commands.clear()
            t4 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_error = SourceError("unavailable", "control channel lost")
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            c4, b4 = await t4
            src.snapshot_error = None
            assert c4 == 502 and b4["error"]["code"] == "snapshot-failed", (c4, b4)
            d4 = b4["error"]["detail"]
            StepAndReadErrorDetail.model_validate(d4)
            assert d4["mutated"] is True
            assert d4["phase"] == "snapshot"
            assert d4["instance"] == inst
            assert d4["run_id"] == run_id
            assert d4["time_epoch"] == 2
            assert d4["operation"]["seq"] == 2
            assert d4["time"] == {
                "from_ms": 0,
                "to_ms": 10,
                "delta_ms": 10,
                "from_ns": 0,
                "to_ns": 10 * MS,
                "initial_hold": False,
            }

            # Pattern 5: Stage 7 froze window & readings, Stage 8 individual read_operation fails -> 200 partial + write unknown
            fake_run.time_commands.clear()
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [30.0, 900.0])
            t5 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.read_operation_error = SourceError("unavailable", "operation lookup unavailable")
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 3, [40.0, 1100.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=20,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c5, b5 = await t5
            src.read_operation_error = None
            assert c5 == 200, (c5, b5)
            StepAndReadResponse.model_validate(b5)
            assert b5["status"] == "partial"
            assert b5["all_writes_applied"] is False
            assert b5["time"]["to_ns"] == 20 * MS
            assert b5["readings"]["rpm"]["value"] == 1100.0
            assert b5["writes"]["Engine"]["engine.throttle"]["status"] == "unknown"
            assert b5["writes"]["Engine"]["engine.throttle"]["seq"] == 3
            assert b5["error"]["outcome"] == "unknown"

            await fake_run.finish()

    asyncio.run(scenario())


def test_command_id_collision_immunity_between_standalone_time_and_step_coordinator() -> None:
    """Standalone POST /api/time ids never collide with StepCoordinator command correlation on the same Run."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, _src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # Standalone POST /api/time deliberately picks the exact next StepCoordinator base id (1_000_000_001).
            predicted_id = env.server.runs.step_coord._command_seq + 1
            st_ext, _ = await env.client.post(
                "api/time",
                {"run_id": run_id, "instance": inst, "command": "step", "ms": 10, "id": predicted_id},
            )
            assert st_ext == 200
            fake_run.time_commands.clear()

            # Start step-and-read: coordinator MUST skip predicted_id and allocate a disjoint id.
            t_step = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            coord_id = fake_run.time_commands[0]["id"]
            assert coord_id != predicted_id

            # Emit colliding events: (a) delayed standalone step with predicted_id, (b) non-stdin source with coord_id,
            # (c) pause command with coord_id -> all MUST be ignored!
            _emit_command(
                fake_run,
                command="step",
                source="stdin",
                cmd_id=predicted_id,
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_command(
                fake_run,
                command="step",
                source="scenario",
                cmd_id=coord_id,
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_command(
                fake_run,
                command="pause",
                source="stdin",
                cmd_id=coord_id,
                accepted=True,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            await asyncio.sleep(0.01)
            assert not t_step.done()

            # Only our own (stdin, step, coord_id, epoch=2) resolves Stage 5 -> Stage 6 completes cleanly.
            _emit_command(
                fake_run,
                command="step",
                source="stdin",
                cmd_id=coord_id,
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            cs, bs = await t_step
            assert cs == 200 and bs["time"]["to_ns"] == 10 * MS and bs["time_epoch"] == 2, (cs, bs)

            await fake_run.finish()

    asyncio.run(scenario())


def test_unknown_variable_on_known_peer_issues_zero_snapshot_rpcs_even_when_peer_unavailable() -> None:
    """Reading only unknown variables on a known peer issues 0 GetSnapshot RPCs and stays 200 partial if peer fails."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            src.read_snapshot_calls.clear()
            src.snapshot_error = SourceError("unavailable", "control server unavailable")

            t_req = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"x": "Engine.does_not_exist"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            code, body = await t_req
            assert code == 200, (code, body)
            StepAndReadResponse.model_validate(body)
            assert body["status"] == "partial"
            assert body["readings"]["x"] == {
                "status": "missing",
                "peer": "Engine",
                "name": "does_not_exist",
                "reason": "unknown-variable",
            }
            assert src.read_snapshot_calls == []

            await fake_run.finish()

    asyncio.run(scenario())


def test_handover_clears_future_pause_reservation_and_already_paused_run_until_preserves_it() -> None:
    """Scenario handover clears prior future pause; post-handover pause and already-paused run_until preserve it."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, _src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Scenario running: pause(at_ms=1000) accepted, then handover pauses at 500ms -> clears 1000ms reservation.
            _emit_state(fake_run, rev=2, paused=False, paused_at_ms=None, holding=False, time_epoch=1)
            _emit_command(fake_run, command="pause", cmd_id=10, accepted=True, at_ms=1000, time_epoch=2)
            assert env.server.runs.step_coord._future_pause_at_ns.get(run_id) == 1000 * MS
            _emit_state(
                fake_run,
                rev=3,
                paused=True,
                paused_at_ms=500,
                holding=False,
                time_epoch=3,
                handed_over=True,
            )
            assert run_id not in env.server.runs.step_coord._future_pause_at_ns

            # Relative step_ms=10 after handover must succeed.
            t_after = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=510,
                time_epoch=4,
            )
            _emit_state(
                fake_run,
                rev=4,
                paused=True,
                paused_at_ms=510,
                holding=False,
                time_epoch=4,
                handed_over=True,
            )
            c_after, b_after = await t_after
            assert c_after == 200 and b_after["time"]["to_ns"] == 510 * MS, (c_after, b_after)

            # 2. Post-handover pause(at_ms=2000) must NOT be erased by subsequent handed_over=True state events.
            _emit_command(fake_run, command="pause", cmd_id=11, accepted=True, at_ms=2000, time_epoch=5)
            _emit_state(
                fake_run,
                rev=5,
                paused=True,
                paused_at_ms=510,
                holding=False,
                time_epoch=5,
                handed_over=True,
            )
            assert env.server.runs.step_coord._future_pause_at_ns.get(run_id) == 2000 * MS

            # 3. run_until when already paused && now >= target (at_ms=510 or 400) early-returns in TimeGate::run_until
            #    without clearing pause_target; reservation at 2000ms must remain intact.
            _emit_command(fake_run, command="run_until", cmd_id=12, accepted=True, at_ms=510, time_epoch=6)
            _emit_state(
                fake_run,
                rev=6,
                paused=True,
                paused_at_ms=510,
                holding=False,
                time_epoch=6,
                handed_over=True,
            )
            _emit_command(fake_run, command="run_until", cmd_id=13, accepted=True, at_ms=400, time_epoch=7)
            _emit_state(
                fake_run,
                rev=7,
                paused=True,
                paused_at_ms=510,
                holding=False,
                time_epoch=7,
                handed_over=True,
            )
            assert env.server.runs.step_coord._future_pause_at_ns.get(run_id) == 2000 * MS

            c_ref, b_ref = await env.client.post(
                f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10}
            )
            assert c_ref == 409 and b_ref["error"]["code"] == "future-pause", (c_ref, b_ref)

            # 4. Explicit run_until with future target (520ms > 510ms) overwrites pause_target and clears upon arrival.
            fake_run.time_commands.clear()
            t_ru = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "run_until_ms": 520})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="run_until",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                at_ms=520,
                time_epoch=8,
            )
            _emit_state(
                fake_run,
                rev=8,
                paused=True,
                paused_at_ms=520,
                holding=False,
                time_epoch=8,
                handed_over=True,
            )
            c_ru, b_ru = await t_ru
            assert c_ru == 200 and b_ru["time"]["to_ns"] == 520 * MS, (c_ru, b_ru)
            assert run_id not in env.server.runs.step_coord._future_pause_at_ns

            await fake_run.finish()

    asyncio.run(scenario())


def test_same_batch_stage6_pause_followed_by_higher_epoch_interrupts_stage7_but_preserves_empty_read() -> None:
    """Same-batch state(E+1) then state(E+2) interrupts Stage 7 for readable peers while preserving empty-read 200 ok."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. With readable peer: same-batch command(E=2), state(10ms, E=2), state(10ms, E=3) -> 409 interrupted.
            t_read = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            # Control Server snapshot still lags at time_epoch=2 so only launcher state reveals the epoch=3 jump.
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 900.0])
            cmd_id_1 = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="step", cmd_id=cmd_id_1, accepted=True, ms=10, at_ms=10, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=10, holding=False, time_epoch=3)

            c_read, b_read = await t_read
            assert c_read == 409 and b_read["error"]["code"] == "interrupted", (c_read, b_read)
            StepAndReadErrorDetail.model_validate(b_read["error"]["detail"])
            assert b_read["error"]["detail"]["mutated"] is True
            assert b_read["error"]["detail"]["phase"] == "snapshot"

            # 2. With empty read: Stage 6 evidence stays fixed (200 ok, time_epoch=4) even if E=5 arrives in same batch.
            fake_run.time_commands.clear()
            t_empty = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd_id_2 = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="step", cmd_id=cmd_id_2, accepted=True, ms=10, at_ms=20, time_epoch=4)
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=20, holding=False, time_epoch=4)
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=20, holding=False, time_epoch=5)

            c_empty, b_empty = await t_empty
            assert c_empty == 200, (c_empty, b_empty)
            StepAndReadResponse.model_validate(b_empty)
            assert b_empty["status"] == "ok"
            assert b_empty["time_epoch"] == 4
            assert b_empty["time"]["to_ns"] == 20 * MS

            await fake_run.finish()

    asyncio.run(scenario())


def test_rejected_write_outcomes_require_strict_in_range_applied_writes() -> None:
    """Rejected peer outcomes with missing, bool, negative, or >= peer_total applied_writes project as unknown."""
    writes = [("Engine", "a", 1), ("Engine", "b", 2)]
    for bad in (None, True, False, -1, 2, 99):
        op = {
            "seq": 1,
            "state": "rejected",
            "done": True,
            "peers": {
                "Engine": {
                    "state": "rejected",
                    "applied_at_ms": None,
                    "late": False,
                    "reason": "setter failed",
                    "applied_writes": bad,
                    "failed_write": None,
                }
            },
        }
        out = build_write_outcomes(1, writes, op)
        assert out["Engine"]["a"]["status"] == "unknown", (bad, out)
        assert out["Engine"]["b"]["status"] == "unknown", (bad, out)

    op_zero = {
        "seq": 1,
        "state": "rejected",
        "done": True,
        "peers": {
            "Engine": {
                "state": "rejected",
                "applied_at_ms": None,
                "late": False,
                "reason": "first setter failed",
                "applied_writes": 0,
                "failed_write": 0,
            }
        },
    }
    out_zero = build_write_outcomes(1, writes, op_zero)
    assert out_zero["Engine"]["a"]["status"] == "not-applied"
    assert out_zero["Engine"]["b"]["status"] == "not-applied"

    op_one = {
        "seq": 1,
        "state": "rejected",
        "done": True,
        "peers": {
            "Engine": {
                "state": "rejected",
                "applied_at_ms": 10,
                "late": False,
                "reason": "second setter failed",
                "applied_writes": 1,
                "failed_write": 1,
            }
        },
    }
    out_one = build_write_outcomes(1, writes, op_one)
    assert out_one["Engine"]["a"]["status"] == "applied"
    assert out_one["Engine"]["b"]["status"] == "not-applied"


def test_stage8_individual_read_operation_timeout_returns_partial_while_deadline_expiry_returns_504() -> None:
    """Individual read_operation SourceError('timeout') with remaining step budget preserves 200 partial; deadline expiry returns 504."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )

            # 1. Remaining budget (~10s): immediate read_operation timeout keeps confirmed window & readings (200 partial).
            t_part = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                        "timeout_ms": 10_000,
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.read_operation_error = SourceError("timeout", "single GetOperation RPC timed out")
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [40.0, 1200.0])
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            c_part, b_part = await t_part
            src.read_operation_error = None
            assert c_part == 200, (c_part, b_part)
            StepAndReadResponse.model_validate(b_part)
            assert b_part["status"] == "partial"
            assert b_part["time"]["to_ns"] == 10 * MS
            assert b_part["time_epoch"] == 2
            assert b_part["readings"]["rpm"]["value"] == 1200.0
            assert b_part["writes"]["Engine"]["engine.throttle"]["status"] == "unknown"

            # 2. Overall step deadline expiry in Stage 8 still returns 504 step-timeout.
            fake_run.time_commands.clear()
            src.read_operation_entered = asyncio.Event()
            src.read_operation_gate = asyncio.Event()
            t_exp = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 50}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 120,
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=20,
                time_epoch=3,
            )
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            await src.read_operation_entered.wait()

            c_exp, b_exp = await t_exp
            src.read_operation_gate.set()
            assert c_exp == 504 and b_exp["error"]["code"] == "step-timeout", (c_exp, b_exp)
            StepAndReadErrorDetail.model_validate(b_exp["error"]["detail"])
            assert b_exp["error"]["detail"]["mutated"] is True
            assert b_exp["error"]["detail"]["phase"] == "operation"
            assert b_exp["error"]["detail"]["operation"]["seq"] == 2

            await fake_run.finish()

    asyncio.run(scenario())


def test_own_command_ids_do_not_accumulate_in_external_command_ids() -> None:
    """StepCoordinator's own echoed command ids do not accumulate in _external_command_ids across steps."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, _src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            coord = env.server.runs.step_coord
            for idx in range(1, 6):
                fake_run.time_commands.clear()
                t_step = asyncio.create_task(
                    env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                cmd_id = fake_run.time_commands[0]["id"]
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=cmd_id,
                    accepted=True,
                    ms=10,
                    at_ms=10 * idx,
                    time_epoch=1 + idx,
                )
                _emit_state(fake_run, rev=1 + idx, paused=True, paused_at_ms=10 * idx, holding=False, time_epoch=1 + idx)
                c, b = await t_step
                assert c == 200, (idx, c, b)

            assert coord._external_command_ids.get(run_id, set()) == set()

            # A future external id (> _command_seq) is still tracked and skipped.
            future_ext = coord._command_seq + 1
            coord.note_external_command_id(run_id, future_ext)
            assert future_ext in coord._external_command_ids.get(run_id, set())
            assert coord._next_command_id(run_id) != future_ext
            assert future_ext not in coord._external_command_ids.get(run_id, set())

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_write_outcome_key_collision_peer_nested() -> None:
    """Dotted peer names (e.g. 'Engine' + 'Engine.engine') never collide in writes or staged_writes."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        dotted_peer_schema: list[dict[str, Any]] = [
            {"name": "throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
            {"name": "speed", "type": "real", "role": "output", "availability": "active"},
        ]
        dotted_peer = PeerInfo(
            "Engine.engine",
            "ee1",
            True,
            dotted_peer_schema,
            virtual_time=True,
            step_ns=10 * MS,
            sample_period_ns=10 * MS,
         connection_id=1,)
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env,
                sources,
                paused_at_ms=0,
                holding=False,
                time_epoch=1,
                extra_peers=[dotted_peer],
            )
            src.samples["Engine.engine"] = ListSample("ee1", 0, 1, [0.0, 900.0])
            src.peer_settled["Engine.engine"] = True

            rev = 1
            epoch = 1
            cur_ms = 0

            async def _advance_step(step_ms: int, op_outcomes: dict[int, OperationInfo]) -> None:
                nonlocal rev, epoch, cur_ms
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                cmd = fake_run.time_commands[0]
                rev += 1
                epoch += 1
                cur_ms += step_ms
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=cmd["id"],
                    accepted=True,
                    ms=step_ms,
                    at_ms=cur_ms,
                    time_epoch=epoch,
                )
                src.time = TimeInfo(cur_ms * MS, True, True, False, holding=False, time_epoch=epoch)
                src.samples["Engine"] = ListSample("e1", cur_ms * MS, rev, [10.0, 1000.0])
                src.samples["Engine.engine"] = ListSample("ee1", cur_ms * MS, rev, [20.0, 1100.0])
                for seq, op_info in op_outcomes.items():
                    src.operations[seq] = op_info
                _emit_state(
                    fake_run,
                    rev=rev,
                    paused=True,
                    paused_at_ms=cur_ms,
                    holding=False,
                    time_epoch=epoch,
                )

            # 1. writes forward order: Engine/engine.throttle -> invalid, Engine.engine/throttle -> applied
            fake_run.time_commands.clear()
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {
                            "Engine": {"engine.throttle": 10},
                            "Engine.engine": {"throttle": 20},
                        }, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}, "Engine.engine": {"incarnation": "ee1", "connection_id": 1}},
                    },
                )
            )
            await _advance_step(
                10,
                {
                    1: OperationInfo(
                        seq=1,
                        done=True,
                        targets=[
                            TargetInfo(peer="Engine", status="invalid", reason="out of range", applied_writes=0),
                            TargetInfo(peer="Engine.engine", status="applied", applied_at_ns=10 * MS, applied_writes=1),
                        ],
                    ),
                },
            )
            c1, b1 = await t1
            assert c1 == 200, (c1, b1)
            StepAndReadResponse.model_validate(b1)
            assert b1["status"] == "partial"
            assert b1["all_writes_applied"] is False
            assert b1["error"] is not None and b1["error"]["code"] == "write-not-applied"
            assert b1["operation"]["state"] == "mixed"
            assert b1["writes"]["Engine"]["engine.throttle"]["status"] == "not-applied"
            assert b1["writes"]["Engine.engine"]["throttle"]["status"] == "applied"

            # 2. writes reverse order: Engine.engine/throttle -> applied first, Engine/engine.throttle -> invalid second
            fake_run.time_commands.clear()
            t2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {
                            "Engine.engine": {"throttle": 20},
                            "Engine": {"engine.throttle": 10},
                        }, "targets": {"Engine.engine": {"incarnation": "ee1", "connection_id": 1}, "Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
            )
            await _advance_step(
                10,
                {
                    2: OperationInfo(
                        seq=2,
                        done=True,
                        targets=[
                            TargetInfo(peer="Engine.engine", status="applied", applied_at_ns=20 * MS, applied_writes=1),
                            TargetInfo(peer="Engine", status="invalid", reason="out of range", applied_writes=0),
                        ],
                    ),
                },
            )
            c2, b2 = await t2
            assert c2 == 200, (c2, b2)
            StepAndReadResponse.model_validate(b2)
            assert b2["status"] == "partial"
            assert b2["all_writes_applied"] is False
            assert b2["error"] is not None and b2["error"]["code"] == "write-not-applied"
            assert b2["operation"]["state"] == "mixed"
            assert b2["writes"]["Engine"]["engine.throttle"]["status"] == "not-applied"
            assert b2["writes"]["Engine.engine"]["throttle"]["status"] == "applied"

            # 3a. staged_writes forward order via POST /api/write -> staged_operation_seq
            cw3, bw3 = await env.client.post(
                "api/write",
                {
                    "run_id": run_id,
                    "instance": inst,
                    "writes": {
                        "Engine": {"engine.throttle": 10},
                        "Engine.engine": {"throttle": 20},
                    }, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}, "Engine.engine": {"incarnation": "ee1", "connection_id": 1}},
                },
            )
            assert cw3 == 200, (cw3, bw3)
            staged_seq_fwd = bw3["operation"]
            fake_run.time_commands.clear()
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": staged_seq_fwd},
                )
            )
            await _advance_step(
                10,
                {
                    staged_seq_fwd: OperationInfo(
                        seq=staged_seq_fwd,
                        done=True,
                        targets=[
                            TargetInfo(peer="Engine", status="invalid", reason="out of range", applied_writes=0),
                            TargetInfo(peer="Engine.engine", status="applied", applied_at_ns=30 * MS, applied_writes=1),
                        ],
                    ),
                },
            )
            c3, b3 = await t3
            assert c3 == 200, (c3, b3)
            StepAndReadResponse.model_validate(b3)
            assert b3["status"] == "partial"
            assert b3["all_writes_applied"] is False
            assert b3["error"] is not None and b3["error"]["code"] == "write-not-applied"
            assert b3["staged_writes"]["Engine"]["engine.throttle"]["status"] == "not-applied"
            assert b3["staged_writes"]["Engine.engine"]["throttle"]["status"] == "applied"

            # 3b. staged_writes reverse order via POST /api/write -> staged_operation_seq
            cw4, bw4 = await env.client.post(
                "api/write",
                {
                    "run_id": run_id,
                    "instance": inst,
                    "writes": {
                        "Engine.engine": {"throttle": 20},
                        "Engine": {"engine.throttle": 10},
                    }, "targets": {"Engine.engine": {"incarnation": "ee1", "connection_id": 1}, "Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert cw4 == 200, (cw4, bw4)
            staged_seq_rev = bw4["operation"]
            fake_run.time_commands.clear()
            t4 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": staged_seq_rev},
                )
            )
            await _advance_step(
                10,
                {
                    staged_seq_rev: OperationInfo(
                        seq=staged_seq_rev,
                        done=True,
                        targets=[
                            TargetInfo(peer="Engine.engine", status="applied", applied_at_ns=40 * MS, applied_writes=1),
                            TargetInfo(peer="Engine", status="invalid", reason="out of range", applied_writes=0),
                        ],
                    ),
                },
            )
            c4, b4 = await t4
            assert c4 == 200, (c4, b4)
            StepAndReadResponse.model_validate(b4)
            assert b4["status"] == "partial"
            assert b4["all_writes_applied"] is False
            assert b4["error"] is not None and b4["error"]["code"] == "write-not-applied"
            assert b4["staged_writes"]["Engine"]["engine.throttle"]["status"] == "not-applied"
            assert b4["staged_writes"]["Engine.engine"]["throttle"]["status"] == "applied"

            # 4a. staged_writes fallback when operation_writes(seq) is None and external op_record exists
            ext_seq = 500
            fake_run.time_commands.clear()
            t5 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": ext_seq},
                )
            )
            await _advance_step(
                10,
                {
                    ext_seq: OperationInfo(
                        seq=ext_seq,
                        done=True,
                        targets=[
                            TargetInfo(peer="Engine", status="applied", applied_at_ns=50 * MS, applied_writes=1),
                            TargetInfo(peer="Engine.engine", status="applied", applied_at_ns=50 * MS, applied_writes=1),
                        ],
                    ),
                },
            )
            c5, b5 = await t5
            assert c5 == 200, (c5, b5)
            StepAndReadResponse.model_validate(b5)
            assert b5["status"] == "ok"
            assert b5["all_writes_applied"] is True
            assert b5["staged_writes"]["Engine"][""]["status"] == "applied"
            assert b5["staged_writes"]["Engine.engine"][""]["status"] == "applied"

            # 4b. staged_writes fallback when operation_writes(seq) is None and op_record is missing
            missing_seq = 999
            fake_run.time_commands.clear()
            t6 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": missing_seq},
                )
            )
            await _advance_step(10, {})
            c6, b6 = await t6
            assert c6 == 200, (c6, b6)
            StepAndReadResponse.model_validate(b6)
            assert b6["status"] == "partial"
            assert b6["all_writes_applied"] is False
            assert b6["staged_writes"]["*"][""]["status"] == "unknown"
            assert b6["staged_writes"]["*"][""]["reason"] == "operation not found"

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_staged_operation_seq_overflow_rejected_before_side_effects() -> None:
    """staged_operation_seq >= 2^64 returns HTTP 400 invalid-field with mutated=False and zero write/time RPCs."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            src.write_calls.clear()
            fake_run.time_commands.clear()

            code, body = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 55}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "staged_operation_seq": 18_446_744_073_709_551_616,
                    "timeout_ms": 250,
                },
            )
            assert code == 400, (code, body)
            assert body["error"]["code"] == "invalid-field"
            StepAndReadErrorDetail.model_validate(body["error"]["detail"])
            assert body["error"]["detail"]["mutated"] is False
            assert len(src.write_calls) == 0
            assert len(fake_run.time_commands) == 0

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_sent_write_projected_as_unknown_not_queued() -> None:
    """Unqueued peer state 'sent' projects as 'unknown' (status='partial'), while 'queued' stays 'queued' ('ok')."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            rev = 1
            epoch = 1
            cur_ms = 0

            async def _complete_step(step_ms: int) -> None:
                nonlocal rev, epoch, cur_ms
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                cmd = fake_run.time_commands[0]
                rev += 1
                epoch += 1
                cur_ms += step_ms
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=cmd["id"],
                    accepted=True,
                    ms=step_ms,
                    at_ms=cur_ms,
                    time_epoch=epoch,
                )
                src.time = TimeInfo(cur_ms * MS, True, True, False, holding=False, time_epoch=epoch)
                src.samples["Engine"] = ListSample("e1", cur_ms * MS, rev, [0.0, 900.0])
                _emit_state(
                    fake_run,
                    rev=rev,
                    paused=True,
                    paused_at_ms=cur_ms,
                    holding=False,
                    time_epoch=epoch,
                )

            # 1. POST /api/write times out in wait_queued -> HTTP 504 with detail.state == "sent".
            src.wait_queued_error = SourceError("timeout", "DEADLINE_EXCEEDED: wait for queued timed out")
            cw, bw = await env.client.post(
                "api/write",
                {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 45}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            src.wait_queued_error = None
            assert cw == 504, (cw, bw)
            assert bw["error"]["detail"]["state"] == "sent"
            sent_seq = bw["error"]["detail"]["operation"]
            src.operations[sent_seq] = OperationInfo(
                seq=sent_seq,
                done=False,
                targets=[TargetInfo(peer="Engine", status="sent")],
            )

            fake_run.time_commands.clear()
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": sent_seq},
                )
            )
            await _complete_step(10)
            c1, b1 = await t1
            assert c1 == 200, (c1, b1)
            StepAndReadResponse.model_validate(b1)
            assert b1["status"] == "partial"
            assert b1["all_writes_applied"] is False
            assert b1["error"] is not None
            assert b1["error"]["code"] == "write-failed"
            assert b1["error"]["outcome"] == "unknown"
            assert b1["staged_writes"]["Engine"]["engine.throttle"]["status"] == "unknown"
            assert b1["staged_writes"]["Engine"]["engine.throttle"]["peer_state"] == "sent"

            # 2. External gRPC seq (done=False, target.status="sent") passed as staged_operation_seq.
            ext_sent_seq = 777
            src.operations[ext_sent_seq] = OperationInfo(
                seq=ext_sent_seq,
                done=False,
                targets=[TargetInfo(peer="Engine", status="sent")],
            )
            fake_run.time_commands.clear()
            t2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": ext_sent_seq},
                )
            )
            await _complete_step(10)
            c2, b2 = await t2
            assert c2 == 200, (c2, b2)
            StepAndReadResponse.model_validate(b2)
            assert b2["status"] == "partial"
            assert b2["all_writes_applied"] is False
            assert b2["error"] is not None
            assert b2["error"]["code"] == "write-failed"
            assert b2["error"]["outcome"] == "unknown"
            assert b2["staged_writes"]["Engine"][""]["status"] == "unknown"
            assert b2["staged_writes"]["Engine"][""]["peer_state"] == "sent"

            # 3. Control: genuine queued write (done=False, target.status="queued") remains ok / queued.
            cw_ok, bw_ok = await env.client.post(
                "api/write",
                {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 60}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}, "at_ms": 100},
            )
            assert cw_ok == 200, (cw_ok, bw_ok)
            queued_seq = bw_ok["operation"]
            fake_run.time_commands.clear()
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "staged_operation_seq": queued_seq},
                )
            )
            await _complete_step(10)
            c3, b3 = await t3
            assert c3 == 200, (c3, b3)
            StepAndReadResponse.model_validate(b3)
            assert b3["status"] == "ok"
            assert b3["all_writes_applied"] is False
            assert b3["error"] is None
            assert b3["staged_writes"]["Engine"]["engine.throttle"]["status"] == "queued"

            await fake_run.finish()

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# Stage 3 pre-dispatch write interrupt, disconnect, deadline, and post-dispatch
# ---------------------------------------------------------------------------


@asynccontextmanager
async def _separate_tcp_client(env: _TcpGuiEnv) -> AsyncIterator[Client]:
    """Opens an independent real TCP ClientSession so concurrent HTTP requests never share a socket."""
    session = aiohttp.ClientSession(connector=aiohttp.TCPConnector(force_close=True))
    try:
        yield Client(env.client.gui, session)
    finally:
        await session.close()


@asynccontextmanager
async def _stage3_race_gate(
    env: _TcpGuiEnv,
) -> AsyncIterator[tuple[asyncio.Event, asyncio.Event]]:
    """Pauses Stage 3 right before `_race_bounded` spawns the `Variables.write` child task."""
    entered = asyncio.Event()
    release = asyncio.Event()
    orig_race = step_coord_mod._race_bounded

    async def _gated_race(coro, *, timeout_s: float, events: tuple[asyncio.Event, ...]):
        step = env.server.runs.step_coord.active_step
        if step is not None and step.stage == "write" and not entered.is_set():
            entered.set()
            await release.wait()
        return await orig_race(coro, timeout_s=timeout_s, events=events)

    step_coord_mod._race_bounded = _gated_race  # type: ignore[assignment]
    try:
        yield entered, release
    finally:
        release.set()
        step_coord_mod._race_bounded = orig_race  # type: ignore[assignment]


async def _recording_write_count(env: _TcpGuiEnv) -> int:
    st, body = await env.client.get("api/recording")
    assert st == 200, (st, body)
    return int(body["recording"]["writes"])


def _spy_recording_wrote(run: Any) -> list[int]:
    """Records every `seq` passed to `run.recording.wrote(...)` without changing its behavior."""
    calls: list[int] = []
    orig_wrote = run.recording.wrote

    def _wrapped(seq: int, *args: Any, **kwargs: Any) -> None:
        calls.append(seq)
        orig_wrote(seq, *args, **kwargs)

    run.recording.wrote = _wrapped
    return calls


def _step_commands(fake_run: FakeRun) -> list[dict[str, Any]]:
    return [c for c in fake_run.time_commands if c.get("command") in ("step", "run_until")]


def test_stage3_create_task_window_interrupts_block_write_and_report_unmutated() -> None:
    """Pause/stop/forceStop/shutdown in Stage 3 create_task FIFO window never dispatch source.write and keep mutated=False."""

    async def scenario() -> None:
        cases = [
            ("pause", False),
            ("pause", True),
            ("stop", False),
            ("stop", True),
            ("forceStop", False),
            ("forceStop", True),
            ("shutdown", False),
            ("run-replaced", False),
        ]
        for kind, with_read in cases:
            sources: list[_RegressionSource] = []
            async with _tcp_gui(sources=sources) as env:
                async with _separate_tcp_client(env) as peer_client:
                    run_id, inst, fake_run, src = await _setup_run(
                        env, sources, paused_at_ms=0, holding=False, time_epoch=1
                    )
                    run = env.server.runs.current
                    assert run is not None
                    recorded_seqs = _spy_recording_wrote(run)
                    body: dict[str, Any] = {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    }
                    if with_read:
                        body["read"] = {"rpm": "Engine.engine.speed"}

                    async with _stage3_race_gate(env) as (entered, release):
                        req = asyncio.create_task(
                            env.client.post(f"api/runs/{run_id}/step-and-read", body)
                        )
                        await asyncio.wait_for(entered.wait(), timeout=2.0)
                        assert src.write_calls == []
                        assert _step_commands(fake_run) == []

                        if kind == "pause":
                            st_int, b_int = await peer_client.post(
                                "api/time", {"run_id": run_id, "instance": inst, "command": "pause"}
                            )
                            assert st_int == 200, (kind, with_read, st_int, b_int)
                        elif kind == "stop":
                            st_int, b_int = await peer_client.post(
                                "api/stop-session", {"run_id": run_id, "instance": inst, "force": False}
                            )
                            assert st_int == 200, (kind, with_read, st_int, b_int)
                        elif kind == "forceStop":
                            st_int, b_int = await peer_client.post(
                                "api/stop-session", {"run_id": run_id, "instance": inst, "force": True}
                            )
                            assert st_int == 200, (kind, with_read, st_int, b_int)
                        elif kind == "run-replaced":
                            env.server.runs.current = None
                        else:
                            env.server.runs._closing = True
                            env.server.runs.step_coord.on_shutdown()

                        assert src.write_calls == []
                        release.set()
                        st, resp = await req

                    if kind == "run-replaced":
                        env.server.runs.current = run
                    detail = resp["error"]["detail"]
                    StepAndReadErrorDetail.model_validate(detail)
                    if kind == "shutdown":
                        assert st == 503 and resp["error"]["code"] == "shutting-down", (kind, st, resp)
                    elif kind == "run-replaced":
                        assert st == 409 and resp["error"]["code"] == "not-running", (kind, st, resp)
                    else:
                        expected_reason = "pause-interrupted" if kind == "pause" else "stop-requested"
                        assert st == 409 and resp["error"]["code"] == "interrupted", (kind, with_read, st, resp)
                        assert detail["reason"] == expected_reason, (kind, with_read, detail)
                    assert detail["mutated"] is False, (kind, with_read, detail)
                    assert detail["operation"] is None, (kind, with_read, detail)
                    assert detail["phase"] == "write", (kind, with_read, detail)
                    assert src.write_calls == [], (kind, with_read, src.write_calls)
                    assert _step_commands(fake_run) == [], (kind, with_read, fake_run.time_commands)
                    assert recorded_seqs == [] and run.recording._open == {}
                    assert env.server.runs.step_coord.active_step is None
                    assert not run.variables._writing.locked()
                    assert not run.variables._write_slots.locked()
                    if kind != "shutdown":
                        assert await _recording_write_count(env) == 0
                    await fake_run.finish()

    asyncio.run(scenario())


def test_stage3_writing_lock_wait_interrupts_block_write_and_report_unmutated() -> None:
    """Pause/stop/forceStop while waiting on `_writing.acquire()` (held or same-tick release) never dispatch write."""

    async def scenario() -> None:
        cases = [
            ("pause", False),
            ("stop-held", False),
            ("forceStop-held", False),
            ("stop-same-tick-release", True),
            ("forceStop-same-tick-release", True),
        ]
        for kind, same_tick_release in cases:
            sources: list[_RegressionSource] = []
            async with _tcp_gui(sources=sources) as env:
                async with _separate_tcp_client(env) as peer_client:
                    run_id, inst, fake_run, src = await _setup_run(
                        env, sources, paused_at_ms=0, holding=False, time_epoch=1
                    )
                    run = env.server.runs.current
                    assert run is not None
                    recorded_seqs = _spy_recording_wrote(run)
                    await run.variables._writing.acquire()
                    lock_held = True
                    try:
                        req = asyncio.create_task(
                            env.client.post(
                                f"api/runs/{run_id}/step-and-read",
                                {
                                    "instance": inst,
                                    "step_ms": 10,
                                    "writes": {"Engine": {"engine.throttle": 35}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                                },
                            )
                        )
                        await _wait_for(
                            lambda: env.server.runs.step_coord.active_step is not None
                            and env.server.runs.step_coord.active_step.stage == "write"
                            and run.variables._write_slots._value < run.variables.limits.writes_waiting
                        )
                        assert src.write_calls == []

                        if kind == "pause":
                            st_int, b_int = await peer_client.post(
                                "api/time", {"run_id": run_id, "instance": inst, "command": "pause"}
                            )
                            assert st_int == 200, (kind, st_int, b_int)
                            assert src.write_calls == []
                            run.variables._writing.release()
                            lock_held = False
                        elif not same_tick_release:
                            force = kind.startswith("forceStop")
                            st_int, b_int = await peer_client.post(
                                "api/stop-session", {"run_id": run_id, "instance": inst, "force": force}
                            )
                            assert st_int == 200, (kind, st_int, b_int)
                        else:
                            # Release _writing right ahead of stop_event.set() in the exact same event-loop turn so
                            # the Variables.write task is queued ahead of stop_event's waiter on the ready queue.
                            force = kind.startswith("forceStop")
                            coord = env.server.runs.step_coord
                            orig_on_stop = coord.on_stop_requested

                            def _release_same_tick(rid: str, *, force: bool = False) -> None:
                                nonlocal lock_held
                                if lock_held:
                                    run.variables._writing.release()
                                    lock_held = False
                                orig_on_stop(rid, force=force)

                            coord.on_stop_requested = _release_same_tick  # type: ignore[method-assign]
                            try:
                                st_int, b_int = await peer_client.post(
                                    "api/stop-session", {"run_id": run_id, "instance": inst, "force": force}
                                )
                                assert st_int == 200, (kind, st_int, b_int)
                            finally:
                                coord.on_stop_requested = orig_on_stop  # type: ignore[method-assign]

                        st, resp = await req
                    finally:
                        if lock_held:
                            run.variables._writing.release()

                    detail = resp["error"]["detail"]
                    StepAndReadErrorDetail.model_validate(detail)
                    expected_reason = "pause-interrupted" if kind == "pause" else "stop-requested"
                    assert st == 409 and resp["error"]["code"] == "interrupted", (kind, st, resp)
                    assert detail["reason"] == expected_reason, (kind, detail)
                    assert detail["mutated"] is False, (kind, detail)
                    assert detail["operation"] is None, (kind, detail)
                    assert detail["phase"] == "write", (kind, detail)
                    assert src.write_calls == [], (kind, src.write_calls)
                    assert _step_commands(fake_run) == [], (kind, fake_run.time_commands)
                    assert recorded_seqs == [] and run.recording._open == {}
                    assert await _recording_write_count(env) == 0
                    assert env.server.runs.step_coord.active_step is None
                    assert not run.variables._writing.locked()
                    assert not run.variables._write_slots.locked()
                    await fake_run.finish()

    asyncio.run(scenario())


def test_stage3_pre_dispatch_real_tcp_disconnect_blocks_write_and_releases_slot() -> None:
    """Real TCP close (handler_cancellation=False) in create_task window or _writing wait never dispatches write."""

    async def scenario() -> None:
        # 1. Disconnect during Stage 3 create_task window (both read=False and read=True)
        for with_read in (False, True):
            sources: list[_RegressionSource] = []
            async with _tcp_gui(sources=sources) as env:
                run_id, inst, fake_run, src = await _setup_run(
                    env, sources, paused_at_ms=0, holding=False, time_epoch=1
                )
                run = env.server.runs.current
                assert run is not None
                recorded_seqs = _spy_recording_wrote(run)
                body: dict[str, Any] = {
                    "instance": inst,
                    "step_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                }
                if with_read:
                    body["read"] = {"rpm": "Engine.engine.speed"}

                async with _stage3_race_gate(env) as (entered, release):
                    _reader, writer, conns = await _open_raw_step_post(env, run_id, body)
                    await asyncio.wait_for(entered.wait(), timeout=2.0)
                    assert src.write_calls == []
                    await _close_raw_and_wait_server_detect(writer, conns)
                    release.set()

                await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
                assert src.write_calls == [], (with_read, src.write_calls)
                assert fake_run.time_commands == []
                assert recorded_seqs == [] and run.recording._open == {}
                assert await _recording_write_count(env) == 0
                assert not run.variables._writing.locked()
                assert not run.variables._write_slots.locked()
                await fake_run.finish()

        # 2. Disconnect while parked on _writing.acquire() (zero monkeypatching)
        sources2: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources2) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources2, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None
            recorded_seqs2 = _spy_recording_wrote(run)
            await run.variables._writing.acquire()
            try:
                _reader, writer, conns = await _open_raw_step_post(
                    env,
                    run_id,
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 42}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
                await _wait_for(
                    lambda: env.server.runs.step_coord.active_step is not None
                    and env.server.runs.step_coord.active_step.stage == "write"
                    and run.variables._write_slots._value < run.variables.limits.writes_waiting
                )
                assert src.write_calls == []
                await _close_raw_and_wait_server_detect(writer, conns)
            finally:
                run.variables._writing.release()

            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert src.write_calls == []
            assert fake_run.time_commands == []
            assert recorded_seqs2 == [] and run.recording._open == {}
            assert await _recording_write_count(env) == 0
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()
            await fake_run.finish()

    asyncio.run(scenario())


def test_stage3_pre_dispatch_deadline_expiry_blocks_write_and_reports_unmutated() -> None:
    """Deadline expiry during create_task delay or _writing wait returns 504 step-timeout with mutated=False and 0 writes."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None
            recorded_seqs = _spy_recording_wrote(run)
            loop = asyncio.get_running_loop()

            # 1. create_task scheduling delay past step.deadline (rem was still positive when passed to _race_bounded)
            async with _stage3_race_gate(env) as (entered, release):
                req1 = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "writes": {"Engine": {"engine.throttle": 12}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                            "timeout_ms": 5000,
                        },
                    )
                )
                await asyncio.wait_for(entered.wait(), timeout=2.0)
                active = env.server.runs.step_coord.active_step
                assert active is not None
                active.deadline = loop.time() - 0.01
                release.set()
                c1, b1 = await req1

            StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
            assert c1 == 504 and b1["error"]["code"] == "step-timeout", (c1, b1)
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["operation"] is None
            assert b1["error"]["detail"]["phase"] == "write"
            assert src.write_calls == []
            assert fake_run.time_commands == []
            assert recorded_seqs == [] and run.recording._open == {}
            assert await _recording_write_count(env) == 0
            assert env.server.runs.step_coord.active_step is None
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()

            # 2. _writing held until step timeout expires (zero monkeypatching)
            await run.variables._writing.acquire()
            try:
                c2, b2 = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 13}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 60,
                    },
                )
            finally:
                run.variables._writing.release()

            StepAndReadErrorDetail.model_validate(b2["error"]["detail"])
            assert c2 == 504 and b2["error"]["code"] == "step-timeout", (c2, b2)
            assert b2["error"]["detail"]["mutated"] is False
            assert b2["error"]["detail"]["operation"] is None
            assert b2["error"]["detail"]["phase"] == "write"
            assert src.write_calls == []
            assert fake_run.time_commands == []
            assert recorded_seqs == [] and run.recording._open == {}
            assert await _recording_write_count(env) == 0
            assert env.server.runs.step_coord.active_step is None
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()

            # 3. _writing released right after step.deadline expires (before_dispatch catches expiry before source.write)
            await run.variables._writing.acquire()
            try:
                req3 = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "writes": {"Engine": {"engine.throttle": 14}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                            "timeout_ms": 5000,
                        },
                    )
                )
                await _wait_for(
                    lambda: env.server.runs.step_coord.active_step is not None
                    and env.server.runs.step_coord.active_step.stage == "write"
                    and run.variables._write_slots._value < run.variables.limits.writes_waiting
                )
                active3 = env.server.runs.step_coord.active_step
                assert active3 is not None
                active3.deadline = loop.time() - 0.01
            finally:
                run.variables._writing.release()
            c3, b3 = await req3

            StepAndReadErrorDetail.model_validate(b3["error"]["detail"])
            assert c3 == 504 and b3["error"]["code"] == "step-timeout", (c3, b3)
            assert b3["error"]["detail"]["mutated"] is False
            assert b3["error"]["detail"]["operation"] is None
            assert b3["error"]["detail"]["phase"] == "write"
            assert src.write_calls == []
            assert fake_run.time_commands == []
            assert recorded_seqs == [] and run.recording._open == {}
            assert await _recording_write_count(env) == 0
            assert env.server.runs.step_coord.active_step is None
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()

            await fake_run.finish()

    asyncio.run(scenario())


def test_stage3_post_dispatch_interrupts_preserve_mutated_true_and_single_recording() -> None:
    """Interrupts after source.write starts (seq unknown or during wait_queued) preserve mutated=True and 1 recording."""

    async def scenario() -> None:
        # 1. In-flight source.write (seq unknown) interrupted by stop
        sources1: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources1) as env:
            async with _separate_tcp_client(env) as peer_client:
                run_id, inst, fake_run, src = await _setup_run(
                    env, sources1, paused_at_ms=0, holding=False, time_epoch=1
                )
                run = env.server.runs.current
                assert run is not None
                recorded_seqs1 = _spy_recording_wrote(run)
                src.write_entered = asyncio.Event()
                src.write_gate = asyncio.Event()
                req = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 50}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                    )
                )
                await asyncio.wait_for(src.write_entered.wait(), timeout=2.0)
                st_stop, _ = await peer_client.post(
                    "api/stop-session", {"run_id": run_id, "instance": inst, "force": False}
                )
                assert st_stop == 200
                c1, b1 = await req
                src.write_gate.set()

                StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
                assert c1 == 409 and b1["error"]["code"] == "interrupted", (c1, b1)
                assert b1["error"]["detail"]["reason"] == "stop-requested"
                assert b1["error"]["detail"]["mutated"] is True
                assert b1["error"]["detail"]["operation"] is None
                assert b1["error"]["detail"]["phase"] == "write"
                assert len(src.write_calls) == 1
                assert recorded_seqs1 == []
                assert fake_run.time_commands == []
                assert env.server.runs.step_coord.active_step is None
                assert not run.variables._writing.locked()
                assert not run.variables._write_slots.locked()
                await fake_run.finish()

        # 2. In-flight source.write (seq unknown) interrupted by timeout
        sources2: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources2) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources2, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None
            recorded_seqs2 = _spy_recording_wrote(run)
            src.write_entered = asyncio.Event()
            src.write_gate = asyncio.Event()
            req = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 51}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 80,
                    },
                )
            )
            await asyncio.wait_for(src.write_entered.wait(), timeout=2.0)
            c2, b2 = await req
            src.write_gate.set()

            StepAndReadErrorDetail.model_validate(b2["error"]["detail"])
            assert c2 == 504 and b2["error"]["code"] == "step-timeout", (c2, b2)
            assert b2["error"]["detail"]["mutated"] is True
            assert b2["error"]["detail"]["operation"] is None
            assert b2["error"]["detail"]["phase"] == "write"
            assert len(src.write_calls) == 1
            assert recorded_seqs2 == []
            assert fake_run.time_commands == []
            assert env.server.runs.step_coord.active_step is None
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()
            await fake_run.finish()

        # 3. Known seq during wait_queued interrupted by stop -> mutated=True, seq=1, 1 recording, 0 time commands
        sources3: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources3) as env:
            async with _separate_tcp_client(env) as peer_client:
                run_id, inst, fake_run, src = await _setup_run(
                    env, sources3, paused_at_ms=0, holding=False, time_epoch=1
                )
                run = env.server.runs.current
                assert run is not None
                recorded_seqs3 = _spy_recording_wrote(run)
                src.wait_queued_entered = asyncio.Event()
                src.wait_queued_gate = asyncio.Event()
                req = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 52}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                    )
                )
                await asyncio.wait_for(src.wait_queued_entered.wait(), timeout=2.0)
                st_stop, _ = await peer_client.post(
                    "api/stop-session", {"run_id": run_id, "instance": inst, "force": False}
                )
                assert st_stop == 200
                c3, b3 = await req
                src.wait_queued_gate.set()

                StepAndReadErrorDetail.model_validate(b3["error"]["detail"])
                assert c3 == 409 and b3["error"]["code"] == "interrupted", (c3, b3)
                assert b3["error"]["detail"]["reason"] == "stop-requested"
                assert b3["error"]["detail"]["mutated"] is True
                assert b3["error"]["detail"]["operation"]["seq"] == 1
                assert b3["error"]["detail"]["phase"] == "write"
                assert len(src.write_calls) == 1
                assert fake_run.time_commands == []
                assert recorded_seqs3 == [1]
                assert 1 in run.recording._open
                assert src.sink is not None
                src.sink.on_operations([OperationInfo(1, True, [TargetInfo("Engine", "applied", 0)])])
                assert await _recording_write_count(env) == 1
                assert env.server.runs.step_coord.active_step is None
                assert not run.variables._writing.locked()
                assert not run.variables._write_slots.locked()
                await fake_run.finish()

        # 4. Known seq during wait_queued interrupted by timeout -> mutated=True, seq=1, 1 recording, 0 time commands
        sources4: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources4) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources4, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None
            recorded_seqs4 = _spy_recording_wrote(run)
            src.wait_queued_entered = asyncio.Event()
            src.wait_queued_gate = asyncio.Event()
            req = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 53}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 80,
                    },
                )
            )
            await asyncio.wait_for(src.wait_queued_entered.wait(), timeout=2.0)
            c4, b4 = await req
            src.wait_queued_gate.set()

            StepAndReadErrorDetail.model_validate(b4["error"]["detail"])
            assert c4 == 504 and b4["error"]["code"] == "step-timeout", (c4, b4)
            assert b4["error"]["detail"]["mutated"] is True
            assert b4["error"]["detail"]["operation"]["seq"] == 1
            assert b4["error"]["detail"]["phase"] == "write"
            assert len(src.write_calls) == 1
            assert fake_run.time_commands == []
            assert recorded_seqs4 == [1]
            assert 1 in run.recording._open
            assert src.sink is not None
            src.sink.on_operations([OperationInfo(1, True, [TargetInfo("Engine", "applied", 0)])])
            assert await _recording_write_count(env) == 1
            assert env.server.runs.step_coord.active_step is None
            assert not run.variables._writing.locked()
            assert not run.variables._write_slots.locked()
            await fake_run.finish()

    asyncio.run(scenario())


def test_stage3_pre_dispatch_interrupt_recovery_and_bidirectional_write_exclusion() -> None:
    """After a pre-dispatch interrupt, subsequent step-and-read and normal write succeed with mutual exclusion intact."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            async with _separate_tcp_client(env) as peer_client:
                run_id, inst, fake_run, src = await _setup_run(
                    env, sources, paused_at_ms=0, holding=False, time_epoch=1
                )
                run = env.server.runs.current
                assert run is not None
                recorded_seqs = _spy_recording_wrote(run)

                # 1. Pre-dispatch pause interrupt during _writing wait
                await run.variables._writing.acquire()
                try:
                    req_int = asyncio.create_task(
                        env.client.post(
                            f"api/runs/{run_id}/step-and-read",
                            {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 10}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                        )
                    )
                    await _wait_for(
                        lambda: env.server.runs.step_coord.active_step is not None
                        and env.server.runs.step_coord.active_step.stage == "write"
                        and run.variables._write_slots._value < run.variables.limits.writes_waiting
                    )
                    st_p, _ = await peer_client.post(
                        "api/time", {"run_id": run_id, "instance": inst, "command": "pause"}
                    )
                    assert st_p == 200
                finally:
                    run.variables._writing.release()
                c_int, b_int = await req_int
                assert c_int == 409 and b_int["error"]["detail"]["mutated"] is False
                assert src.write_calls == []
                assert recorded_seqs == [] and run.recording._open == {}

                # 2. Follow-up step-and-read succeeds cleanly (and rejects concurrent normal write with 409 step-in-progress)
                fake_run.time_commands.clear()
                src.snapshot_entered = asyncio.Event()
                src.snapshot_gate = asyncio.Event()
                req_ok = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                            "read": {"rpm": "Engine.engine.speed"},
                        },
                    )
                )
                await asyncio.wait_for(src.snapshot_entered.wait(), timeout=2.0)
                c_excl1, b_excl1 = await peer_client.post(
                    "api/write",
                    {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 99}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
                assert c_excl1 == 409 and b_excl1["error"]["code"] == "step-in-progress", (c_excl1, b_excl1)
                src.snapshot_gate.set()
                src.snapshot_entered = None
                src.snapshot_gate = None

                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                cmd = fake_run.time_commands[0]
                src.operations[1] = OperationInfo(
                    seq=1,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS)],
                )
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=cmd["id"],
                    accepted=True,
                    ms=10,
                    at_ms=10,
                    time_epoch=2,
                )
                src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
                src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [25.0, 950.0])
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                c_ok, b_ok = await req_ok
                assert c_ok == 200, (c_ok, b_ok)
                StepAndReadResponse.model_validate(b_ok)
                assert b_ok["time"]["to_ns"] == 10 * MS
                assert len(src.write_calls) == 1
                assert recorded_seqs == [1]
                assert await _recording_write_count(env) == 1

                # 3. Follow-up normal POST /api/write succeeds and blocks concurrent step-and-read (409 write-in-progress)
                src.write_entered = asyncio.Event()
                src.write_gate = asyncio.Event()
                req_w = asyncio.create_task(
                    env.client.post(
                        "api/write",
                        {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                    )
                )
                await asyncio.wait_for(src.write_entered.wait(), timeout=2.0)
                c_excl2, b_excl2 = await peer_client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10},
                )
                assert c_excl2 == 409 and b_excl2["error"]["code"] == "write-in-progress", (c_excl2, b_excl2)
                assert b_excl2["error"]["detail"]["mutated"] is False
                src.write_gate.set()
                c_w, b_w = await req_w
                assert c_w == 200 and b_w["operation"] == 2, (c_w, b_w)
                assert recorded_seqs == [1, 2]
                assert src.sink is not None
                src.sink.on_operations([OperationInfo(2, True, [TargetInfo("Engine", "applied", 10 * MS)])])
                st_rec, rec_body = await env.client.get("api/recording")
                assert st_rec == 200 and rec_body["recording"]["writes"] == 1
                assert "Engine.engine.throttle: 30.0" in (rec_body["recording"]["yaml"] or "")

                await fake_run.finish()

    asyncio.run(scenario())


def test_parse_read_refs_dual_format_and_known_dotted_peer_omission_not_missing() -> None:
    """parse_read_refs preserves dotted peers in {peer, name}; Stage 7 RPC omission of known dotted peer is 409 snapshot-inconsistent."""
    import pytest

    parsed = parse_read_refs({
        "a": "Engine.engine.speed",
        "b": {"peer": "ecu.left", "name": "rpm"},
        "c": VariableRefInput(peer="ecu.right", name="eng.temp"),
    })
    assert parsed == {
        "a": ("Engine", "engine.speed"),
        "b": ("ecu.left", "rpm"),
        "c": ("ecu.right", "eng.temp"),
    }
    for bad in (
        {"": "Engine.rpm"},
        {"x": "NoDot"},
        {"x": {"peer": "", "name": "rpm"}},
        {"x": {"peer": "ecu.left", "name": ""}},
        {"x": {"peer": "ecu.left", "name": "rpm", "extra": 1}},
        {"x": 123},
    ):
        with pytest.raises(Refused) as exc_info:
            parse_read_refs(bad)
        assert exc_info.value.status == 400
        assert exc_info.value.code == "invalid-field"
        assert exc_info.value.detail["mutated"] is False

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            assert src.sink is not None
            src.sink.on_peers([
                PeerInfo("ecu.left", "l1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True, connection_id=1),
            ], [])
            src.samples["ecu.left"] = ListSample("l1", 0, 1, [800])

            # Omit known dotted peer "ecu.left" only in Stage 7 (post-step) snapshot reply -> 409 snapshot-inconsistent
            orig_on_snapshot = src.on_snapshot

            def omit_dotted_on_settle(_src: _RegressionSource, _peers: list[str], settle: bool) -> None:
                if settle:
                    _src.samples.pop("ecu.left", None)

            src.on_snapshot = omit_dotted_on_settle

            async def _read_snapshot_omitted(peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
                src.read_snapshot_calls.append((list(peers), settle, timeout_s))
                returned = [p for p in peers if not (settle and p == "ecu.left")]
                return SnapshotInfo(
                    time=src.time,
                    samples={p: src.samples.get(p) for p in returned},
                    consistent=True,
                    settled=True,
                    peer_settled={p: True for p in returned},
                    peer_availability={p: dict(src.peer_availability[p]) for p in returned if p in src.peer_availability},
                    peer_connected={p: True for p in returned},
                    peer_virtual_time={p: True for p in returned},
                )

            src.read_snapshot = _read_snapshot_omitted  # type: ignore[method-assign]

            fake_run.time_commands.clear()
            t_req = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {
                            "left_rpm": {"peer": "ecu.left", "name": "rpm"},
                            "ghost": {"peer": "ghost.ecu", "name": "rpm"},
                        },
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=True,
                ms=10,
                at_ms=10,
                time_epoch=2,
            )
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            code, err = await t_req
            assert code == 409 and err["error"]["code"] == "snapshot-inconsistent", (code, err)
            assert err["error"]["detail"]["mutated"] is True
            assert err["error"]["detail"]["phase"] == "snapshot"
            src.on_snapshot = orig_on_snapshot
            await fake_run.finish()

    asyncio.run(scenario())


def test_project_one_write_cancelled_tri_state_and_adjacent_statuses() -> None:
    """project_one_write distinguishes cancelled applied_writes (None vs 0 vs positive prefix) without misclassifying unknown/partial as not-applied."""
    from vehicle_sil_gui.step_coordinator_payload import (
        build_step_and_read_response,
        build_write_outcomes,
        project_one_write,
    )

    # 1. cancelled + applied_writes=None -> unknown (never not-applied).
    r_null = project_one_write(
        seq=1, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=1,
        peer_res={"state": "cancelled", "applied_writes": None, "reason": "the simulation ended"},
    )
    assert r_null["status"] == "unknown"
    assert r_null["peer_state"] == "cancelled"

    # 2. cancelled + applied_writes=0 -> confirmed not-applied (with peer_total=1 and fallback peer_total=None).
    r_zero = project_one_write(
        seq=2, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=1,
        peer_res={"state": "cancelled", "applied_writes": 0, "reason": "the simulation ended"},
    )
    assert r_zero["status"] == "not-applied"
    r_zero_fallback = project_one_write(
        seq=2, peer_name="Engine", var_name="", value=None, idx=0, peer_total=None,
        peer_res={"state": "cancelled", "applied_writes": 0, "reason": "the simulation ended"},
    )
    assert r_zero_fallback["status"] == "not-applied"

    # 3. cancelled + known positive prefix 0 < k < n -> [0, k) applied, [k, n) not-applied.
    outcomes_partial = build_write_outcomes(
        3,
        [("Engine", "gate", False), ("Engine", "demand", 50)],
        {
            "seq": 3,
            "state": "cancelled",
            "done": True,
            "peers": {
                "Engine": {
                    "state": "cancelled",
                    "applied_at_ms": None,
                    "late": False,
                    "reason": "the simulation ended",
                    "applied_writes": 1,
                    "failed_write": None,
                },
            },
        },
    )
    assert outcomes_partial["Engine"]["gate"]["status"] == "applied"
    assert outcomes_partial["Engine"]["demand"]["status"] == "not-applied"

    # 4. cancelled + positive count at/above peer_total or peer_total=None -> unknown (never not-applied).
    for peer_total, k in ((1, 1), (1, 2), (None, 1), (2, -1), (2, True)):
        r_bad = project_one_write(
            seq=4, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=peer_total,
            peer_res={"state": "cancelled", "applied_writes": k, "reason": "the simulation ended"},
        )
        assert r_bad["status"] == "unknown", (peer_total, k, r_bad)
    # Out-of-range idx (< 0 or >= peer_total) -> unknown (never falsely applied or not-applied).
    for bad_idx in (-1, 2):
        r_bad_idx = project_one_write(
            seq=4, peer_name="Engine", var_name="v", value=1, idx=bad_idx, peer_total=2,
            peer_res={"state": "cancelled", "applied_writes": 1, "reason": "the simulation ended"},
        )
        assert r_bad_idx["status"] == "unknown", (bad_idx, r_bad_idx)

    # 5. build_step_and_read_response with only unknown cancelled write emits code='write-failed' (not 'write-not-applied').
    writes_unknown = build_write_outcomes(
        5,
        [("Engine", "v", 1)],
        {
            "seq": 5,
            "state": "cancelled",
            "done": True,
            "peers": {
                "Engine": {
                    "state": "cancelled",
                    "applied_at_ms": None,
                    "late": False,
                    "reason": "the simulation ended",
                    "applied_writes": None,
                    "failed_write": None,
                },
            },
        },
    )
    resp = build_step_and_read_response(
        instance="inst-1",
        run_id="r-1",
        final_epoch=2,
        from_ms=0,
        from_ns=0,
        to_ns=10 * MS,
        initial_hold=False,
        writes_out=writes_unknown,
        staged_out=None,
        readings={},
        op_record=None,
    )
    assert resp["status"] == "partial"
    assert resp["all_writes_applied"] is False
    assert resp["error"] is not None
    assert resp["error"]["code"] == "write-failed"
    assert resp["error"]["outcome"] == "unknown"
    assert "unknown outcome" in resp["error"]["message"]

    # 6. Pre-rejection statuses (late, invalid, busy), rejected, and applied remain intact.
    for st in ("late", "invalid", "busy"):
        r = project_one_write(
            seq=6, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=1,
            peer_res={"state": st, "applied_writes": 0, "reason": st},
        )
        assert r["status"] == "not-applied", st
    assert project_one_write(
        seq=7, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=1,
        peer_res={"state": "applied", "applied_at_ms": 10, "applied_writes": 1},
    )["status"] == "applied"
    assert project_one_write(
        seq=8, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=2,
        peer_res={"state": "rejected", "applied_writes": 1, "failed_write": 1, "reason": "setter threw"},
    )["status"] == "applied"
    assert project_one_write(
        seq=8, peer_name="Engine", var_name="w", value=2, idx=1, peer_total=2,
        peer_res={"state": "rejected", "applied_writes": 1, "failed_write": 1, "reason": "setter threw"},
    )["status"] == "not-applied"
    assert project_one_write(
        seq=9, peer_name="Engine", var_name="v", value=1, idx=0, peer_total=1,
        peer_res={"state": "rejected", "applied_writes": None, "reason": "setter threw"},
    )["status"] == "unknown"


def test_step_and_read_post_deadline_snapshot_and_stage8_never_return_200() -> None:
    """#19 B2 (4.9) regression: read-only step_and_read whose monotonic clock passes step.deadline
    during Stage 7 read_snapshot, Stage 2 preread, or before Stage 8 MUST return 504 timeout
    (never HTTP 200), preserve slot cleanup, and allow a subsequent valid step to succeed."""

    async def scenario() -> None:
        sources: list[_RegressionSource] = []
        async with _tcp_gui(sources=sources) as env:
            run_id, inst, fake_run, src = await _setup_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            loop = asyncio.get_running_loop()
            orig_time = loop.time
            clock_offset = [0.0]
            loop.time = lambda: orig_time() + clock_offset[0]  # type: ignore[method-assign]
            try:
                # 1. Exact #19 4.9: read-only step-and-read (writes omitted, read present) where
                #    Stage 7 read_snapshot advances clock past step.deadline -> 504 timeout, NEVER 200.
                def advance_on_stage7(_src: _RegressionSource, _peers: list[str], settle: bool) -> None:
                    if settle:
                        clock_offset[0] += 10.0

                src.on_snapshot = advance_on_stage7
                t1 = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "read": {"rpm": "Engine.engine.speed"},
                            "timeout_ms": 5000,
                        },
                    )
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
                src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 900.0])
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=10,
                    time_epoch=2,
                )
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                c1, b1 = await t1
                src.on_snapshot = None
                assert c1 == 504 and b1["error"]["code"] in ("snapshot-timeout", "step-timeout"), (c1, b1)
                StepAndReadErrorDetail.model_validate(b1["error"]["detail"])
                assert b1["error"]["detail"]["mutated"] is True
                assert b1["error"]["detail"]["phase"] == "snapshot"
                assert b1["error"]["detail"]["time"]["to_ns"] == 10 * MS
                assert env.server.runs.step_coord.active_step is None

                # 2. Adjacent: Stage 2 baseline preread (settle=False) advances clock past step.deadline ->
                #    504 timeout with mutated=False and 0 step commands sent.
                fake_run.time_commands.clear()

                def advance_on_stage2(_src: _RegressionSource, _peers: list[str], settle: bool) -> None:
                    if not settle:
                        clock_offset[0] += 10.0

                src.on_snapshot = advance_on_stage2
                c2, b2 = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {"rpm": "Engine.engine.speed"},
                        "timeout_ms": 5000,
                    },
                )
                src.on_snapshot = None
                assert c2 == 504 and b2["error"]["code"] in ("snapshot-timeout", "step-timeout"), (c2, b2)
                StepAndReadErrorDetail.model_validate(b2["error"]["detail"])
                assert b2["error"]["detail"]["mutated"] is False
                assert b2["error"]["detail"]["phase"] == "validate"
                assert fake_run.time_commands == []
                assert env.server.runs.step_coord.active_step is None

                # 3. Adjacent: read-only & write-less step-and-read where deadline expires right as
                #    Stage 6 pause completes -> Stage 8 rejects with 504 step-timeout (never 200).
                fake_run.time_commands.clear()
                t3 = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "timeout_ms": 5000,
                        },
                    )
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=20,
                    time_epoch=3,
                )
                active = env.server.runs.step_coord.active_step
                assert active is not None
                active.deadline = loop.time() - 0.01
                _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
                c3, b3 = await t3
                assert c3 == 504 and b3["error"]["code"] == "step-timeout", (c3, b3)
                StepAndReadErrorDetail.model_validate(b3["error"]["detail"])
                assert b3["error"]["detail"]["mutated"] is True
                assert env.server.runs.step_coord.active_step is None

                # 4. Positive legitimacy check: subsequent within-deadline read-only step-and-read succeeds (200).
                fake_run.time_commands.clear()
                src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
                src.samples["Engine"] = ListSample("e1", 20 * MS, 3, [0.0, 950.0])
                t4 = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {
                            "instance": inst,
                            "step_ms": 10,
                            "read": {"rpm": "Engine.engine.speed"},
                            "timeout_ms": 5000,
                        },
                    )
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
                src.samples["Engine"] = ListSample("e1", 30 * MS, 4, [0.0, 1100.0])
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    ms=10,
                    at_ms=30,
                    time_epoch=4,
                )
                _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
                c4, b4 = await t4
                assert c4 == 200, (c4, b4)
                StepAndReadResponse.model_validate(b4)
                assert b4["status"] == "ok"
                assert b4["readings"]["rpm"]["value"] == 1100.0
                assert b4["time"]["to_ns"] == 30 * MS
            finally:
                loop.time = orig_time  # type: ignore[method-assign]

            await fake_run.finish()

    asyncio.run(scenario())



