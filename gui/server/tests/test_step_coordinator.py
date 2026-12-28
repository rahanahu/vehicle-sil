"""Deterministic unit and HTTP integration tests for `StepCoordinator` and `POST /api/runs/{run_id}/step-and-read`."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import pytest
from conftest import CONFIGS
from fake_runtime import FakeRun, in_process_gui

from vehicle_sil_gui.contracts import StepAndReadErrorDetail, StepAndReadResponse
from vehicle_sil_gui.source import (
    ListSample,
    OperationInfo,
    PeerInfo,
    SnapshotInfo,
    SourceError,
    TargetInfo,
    TimeInfo,
)

MS = 1_000_000


class _StepSource:
    """Controllable in-process Variable Source for deterministic StepCoordinator tests."""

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
        self.read_snapshot_calls: list[tuple[list[str], bool]] = []
        self.read_operation_calls: list[int] = []
        self.write_calls: list[tuple[list[tuple[str, str, object]], int | None, str]] = []
        self.write_entered: asyncio.Event | None = None
        self.write_gate: asyncio.Event | None = None
        self.wait_queued_entered: asyncio.Event | None = None
        self.wait_queued_gate: asyncio.Event | None = None
        self.snapshot_entered: asyncio.Event | None = None
        self.snapshot_gate: asyncio.Event | None = None
        self.snapshot_gate_peers: set[str] | None = None
        self.snapshot_error_peers: dict[str, SourceError] = {}
        self.snapshot_multi_too_large = False
        self.peer_times: dict[str, TimeInfo] = {}
        self.write_error: SourceError | None = None
        self.wait_queued_error: SourceError | None = None
        self.read_operation_entered: asyncio.Event | None = None
        self.read_operation_gate: asyncio.Event | None = None
        self.read_operation_error: SourceError | None = None
        self.on_snapshot: Callable[[_StepSource], None] | None = None

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        self.read_snapshot_calls.append((list(peers), settle))
        should_gate = self.snapshot_gate_peers is None or any(p in self.snapshot_gate_peers for p in peers)
        if should_gate and self.snapshot_entered is not None:
            self.snapshot_entered.set()
        if should_gate and self.snapshot_gate is not None:
            await self.snapshot_gate.wait()
        if self.snapshot_multi_too_large and len(peers) > 1:
            raise SourceError("too-large", "RESOURCE_EXHAUSTED: combined snapshot too large")
        for p in peers:
            if p in self.snapshot_error_peers:
                raise self.snapshot_error_peers[p]
        if self.on_snapshot is not None:
            self.on_snapshot(self)
        chunk_time = self.peer_times[peers[0]] if len(peers) == 1 and peers[0] in self.peer_times else self.time
        settled_map = {p: self.peer_settled.get(p, self.consistent) for p in peers}
        return SnapshotInfo(
            time=chunk_time,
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
        self.write_calls.append((list(writes), at_ns, late))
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


def _ok_allowed(*, write_ok: bool = True, write_reason: str | None = None) -> dict[str, dict[str, Any]]:
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    out = {k: dict(ok) for k in ("pause", "resume", "step", "speed", "run_until", "stop", "write")}
    if not write_ok:
        out["write"] = {
            "ok": False,
            "reason": write_reason or "scenario-running",
            "message": "scenario is running",
            "caution": None,
        }
    return out


def _emit_state(
    fake_run: FakeRun,
    *,
    rev: int,
    paused: bool,
    paused_at_ms: int | None,
    holding: bool = False,
    time_epoch: int = 0,
    phase: str = "running",
    scenario: bool = False,
    handed_over: bool = False,
    write_ok: bool = True,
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
        scenario=scenario,
        handed_over=handed_over,
        scenario_over_at_ms=None,
        allowed=_ok_allowed(write_ok=write_ok),
        outside=[],
    )


def _emit_command(
    fake_run: FakeRun,
    *,
    command: str,
    cmd_id: int,
    accepted: bool,
    time_epoch: int | None = None,
    reason: str | None = None,
    message: str | None = None,
    ms: int | None = None,
    at_ms: int | None = None,
) -> None:
    fields: dict[str, Any] = {
        "run": fake_run.spec.config,
        "command": command,
        "source": "stdin",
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


async def _wait_for(predicate: Callable[[], bool], *, limit: int = 200) -> None:
    for _ in range(limit):
        if predicate():
            return
        await asyncio.sleep(0)
    raise AssertionError("condition did not become true")


async def _setup_paused_run(
    env,
    sources: list[_StepSource],
    *,
    start_paused: bool = True,
    paused_at_ms: int = 0,
    holding: bool = True,
    time_epoch: int = 1,
    extra_peers: list[PeerInfo] | None = None,
    scenario: bool = False,
    handed_over: bool = False,
) -> tuple[str, str, FakeRun, _StepSource]:
    st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": start_paused})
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
            [
                {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
                {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
            ],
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
    src.time = TimeInfo(paused_at_ms * MS, True, not holding, False, holding=holding, time_epoch=time_epoch)
    src.consistent = True
    src.samples["Engine"] = ListSample("e1", paused_at_ms * MS, 1, [0.0, 800.0])
    src.peer_settled["Engine"] = True
    src.sink.on_time(src.time)
    src.sink.on_synced()
    _emit_state(
        fake_run,
        rev=1,
        paused=True,
        paused_at_ms=paused_at_ms,
        holding=holding,
        time_epoch=time_epoch,
        scenario=scenario,
        handed_over=handed_over,
        write_ok=(not scenario) or handed_over,
    )
    return run_id, inst, fake_run, src


def test_step_and_read_happy_path_strict_window_recording_and_run_until() -> None:
    """Normal 200 with writes + step_ms/run_until_ms + read, strict 6-key StepWindow, changed/sample_updated, and recording."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=True, time_epoch=1)

            # Seed initial sample into Variables so prev_samples has a baseline (800.0 at seq 1)
            code, _ = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert code == 200

            req_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 50}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed", "thr": "Engine.engine.throttle"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd = fake_run.time_commands[0]
            assert cmd["command"] == "step"
            assert cmd["ms"] == 10
            assert cmd["if_time_epoch"] == 1
            cmd_id = cmd["id"]

            # Simulate launcher accepting step, applying write, producing new sample, and pausing at 10ms
            _emit_command(fake_run, command="step", cmd_id=cmd_id, accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [50.0, 1500.0])
            src.operations[1] = OperationInfo(
                seq=1,
                done=True,
                targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=0, late=False, applied_writes=1)],
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            code, body = await req_task
            assert code == 200, body
            StepAndReadResponse.model_validate(body)
            assert body["status"] == "ok"
            assert body["instance"] == inst
            assert body["run_id"] == run_id
            assert body["time_epoch"] == 2
            assert body["all_writes_applied"] is True
            assert set(body["time"].keys()) == {"from_ms", "to_ms", "delta_ms", "from_ns", "to_ns", "initial_hold"}
            assert body["time"] == {
                "from_ms": 0,
                "to_ms": 10,
                "delta_ms": 10,
                "from_ns": 0,
                "to_ns": 10 * MS,
                "initial_hold": True,
            }
            assert body["writes"]["Engine"]["engine.throttle"] == {
                "status": "applied",
                "peer": "Engine",
                "name": "engine.throttle",
                "value": 50.0,
                "seq": 1,
                "applied_at_ms": 0,
                "late": False,
            }
            assert body["readings"]["rpm"]["status"] == "observed"
            assert body["readings"]["rpm"]["value"] == 1500.0
            assert body["readings"]["rpm"]["changed"] is True
            assert body["readings"]["rpm"]["sample_updated"] is True
            assert body["readings"]["rpm"]["step_ms"] == 10
            assert body["readings"]["rpm"]["sample_period_ms"] == 10
            assert body["staged_writes"] is None
            assert body["operation"]["seq"] == 1
            assert body["operation"]["done"] is True
            assert body["error"] is None

            # Verify on_wrote=run.recording.wrote populated GET /api/recording
            rec_code, rec = await env.client.get("api/recording")
            assert rec_code == 200
            assert rec["recording"]["writes"] == 1
            assert "Engine.engine.throttle: 50.0" in rec["recording"]["yaml"]

            # Second step using run_until_ms: new sample seq 3 with identical value -> sample_updated=True, changed=False
            req2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "run_until_ms": 25, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 2)
            cmd2 = fake_run.time_commands[1]
            assert cmd2["command"] == "run_until"
            assert cmd2["at_ms"] == 25
            assert cmd2["if_time_epoch"] == 2
            _emit_command(fake_run, command="run_until", cmd_id=cmd2["id"], accepted=True, time_epoch=3, at_ms=25)
            src.time = TimeInfo(25 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 25 * MS, 3, [50.0, 1500.0])
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=25, holding=False, time_epoch=3)

            code2, body2 = await req2
            assert code2 == 200, body2
            StepAndReadResponse.model_validate(body2)
            assert body2["time"] == {
                "from_ms": 10,
                "to_ms": 25,
                "delta_ms": 15,
                "from_ns": 10 * MS,
                "to_ns": 25 * MS,
                "initial_hold": False,
            }
            assert body2["writes"] == {}
            assert body2["all_writes_applied"] is True
            assert body2["operation"] is None
            assert body2["readings"]["rpm"]["sample_updated"] is True
            assert body2["readings"]["rpm"]["changed"] is False

            await fake_run.finish()

    asyncio.run(scenario())


def _append(sources: list[_StepSource]) -> _StepSource:
    src = _StepSource()
    sources.append(src)
    return src


def test_step_and_read_variables_off_pure_step_and_not_ready_refusal() -> None:
    """Pure step with empty writes/read/staged_operation_seq succeeds while variables.state=='connecting'; any non-empty returns 409."""

    async def scenario() -> None:
        async with in_process_gui(CONFIGS) as env:
            st, started = await env.client.post("api/run", {"file": "simulation.yaml", "start_paused": True})
            assert st == 200, started
            run_id, inst = started["run_id"], started["instance"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            _emit_state(fake_run, rev=1, paused=True, paused_at_ms=0, holding=True, time_epoch=0)

            # Non-empty writes, read, or staged_operation_seq -> 409 variables-not-ready (mutated: false)
            for payload in (
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 10}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                {"instance": inst, "step_ms": 10, "staged_operation_seq": 1},
            ):
                code, err = await env.client.post(f"api/runs/{run_id}/step-and-read", payload)
                assert code == 409 and err["error"]["code"] == "variables-not-ready", (payload, code, err)
                StepAndReadErrorDetail.model_validate(err["error"]["detail"])
                assert err["error"]["detail"]["mutated"] is False

            # Pure time step with all empty -> allowed even when variables.state == "connecting"
            req_task = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd = fake_run.time_commands[0]
            _emit_command(fake_run, command="step", cmd_id=cmd["id"], accepted=True, time_epoch=1, ms=10)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=1)

            code, body = await req_task
            assert code == 200, body
            StepAndReadResponse.model_validate(body)
            assert body["status"] == "ok"
            assert body["readings"] == {}
            assert body["writes"] == {}
            assert body["all_writes_applied"] is True
            assert body["time"]["to_ms"] == 10
            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_partial_outcomes_all_reading_variants_and_staged_operation_seq() -> None:
    """Covers partial write failure (error.outcome=='unknown'), all 5 reading variants, queued future write, and staged_operation_seq."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            extra = [
                PeerInfo("Hung", "h1", True, [{"name": "v", "type": "integer", "role": "output"}], virtual_time=True, connection_id=1),
                PeerInfo("Waiting", "w1", True, [{"name": "v", "type": "integer", "role": "output"}], virtual_time=True, connection_id=1),
                PeerInfo("Off", "o1", False, [{"name": "v", "type": "integer", "role": "output"}], virtual_time=True, connection_id=1),
            ]
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=True, time_epoch=1, extra_peers=extra
            )
            src.samples["Hung"] = ListSample("h1", 0, 1, [42])
            src.samples["Waiting"] = None
            src.samples["Off"] = ListSample("o1", 0, 1, [99])
            src.peer_settled = {"Engine": True, "Hung": False, "Waiting": True, "Off": True}

            # Pre-stage a Step-0 parameter write via POST /api/write (seq = 1)
            wcode, wbody = await env.client.post(
                "api/write",
                {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            assert wcode == 200 and wbody["operation"] == 1

            # Now step-and-read with writes (seq = 2) that fails on step + staged_operation_seq=1 (rejected) + all 5 readings
            req_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 60}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "staged_operation_seq": 1,
                        "read": {
                            "ok": "Engine.engine.speed",
                            "hung": "Hung.v",
                            "wait": "Waiting.v",
                            "disc": "Off.v",
                            "miss_peer": "Ghost.x",
                            "miss_var": "Engine.no_such",
                        },
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd = fake_run.time_commands[0]
            _emit_command(fake_run, command="step", cmd_id=cmd["id"], accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [25.0, 1200.0])
            # Staged op 1 applied; op 2 rejected
            src.operations[1] = OperationInfo(
                seq=1,
                done=True,
                targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=0, late=False, applied_writes=1)],
            )
            src.operations[2] = OperationInfo(
                seq=2,
                done=True,
                targets=[TargetInfo(peer="Engine", status="rejected", reason="parameter locked", applied_writes=0)],
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            code, body = await req_task
            assert code == 200, body
            StepAndReadResponse.model_validate(body)
            assert body["status"] == "partial"
            assert body["all_writes_applied"] is False
            assert body["error"] is not None
            assert body["error"]["outcome"] == "unknown"
            assert body["writes"]["Engine"]["engine.throttle"]["status"] == "not-applied"
            assert body["staged_writes"]["Engine"]["engine.throttle"]["status"] == "applied"
            assert body["readings"]["ok"]["status"] == "observed"
            assert body["readings"]["hung"]["status"] == "not-settled"
            assert body["readings"]["hung"]["last_sample_ns"] == 0
            assert body["readings"]["hung"]["last_sample_seq"] == 1
            assert body["readings"]["wait"]["status"] == "waiting"
            assert body["readings"]["disc"]["status"] == "ecu-disconnected"
            assert body["readings"]["disc"]["last_value"] is None
            assert body["readings"]["disc"]["last_sample_ns"] is None
            assert body["readings"]["miss_peer"]["status"] == "missing"
            assert body["readings"]["miss_var"]["status"] == "missing"
            assert 1 in src.read_operation_calls and 2 in src.read_operation_calls

            # Future write remaining queued -> status=="ok", all_writes_applied==False, error is None
            req2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 70}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "at_ms": 50,
                        "read": {"ok": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 2)
            cmd2 = fake_run.time_commands[1]
            _emit_command(fake_run, command="step", cmd_id=cmd2["id"], accepted=True, time_epoch=3, ms=10)
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 3, [25.0, 1250.0])
            # Operation 3 remains queued (at_ms=50 > to_ms=20)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)

            code2, body2 = await req2
            assert code2 == 200, body2
            StepAndReadResponse.model_validate(body2)
            assert body2["status"] == "ok"
            assert body2["all_writes_applied"] is False
            assert body2["writes"]["Engine"]["engine.throttle"]["status"] == "queued"
            assert body2["error"] is None

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_exclusion_five_rejected_five_passthrough_and_scenario_gate() -> None:
    """Tests non-queued 409 step-in-progress on 5 conflicting ops, 0-wait pass-through on 5 ops, and scenario !handed_over."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)

            # Start step-and-read and park in Stage 6 (moving)
            step_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 50, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd = fake_run.time_commands[0]
            _emit_command(fake_run, command="step", cmd_id=cmd["id"], accepted=True, time_epoch=2, ms=50)
            src.time = TimeInfo(0, False, True, False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=False, paused_at_ms=None, holding=False, time_epoch=2)

            # 5 conflicting operations -> 0ms 409 step-in-progress with detail.mutated == False
            c1, e1 = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            c2, e2 = await env.client.post("api/write", {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 10}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}})
            c3, e3 = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "step", "ms": 10})
            c4, e4 = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "run_until", "at_ms": 100})
            c5, e5 = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "resume"})
            for code, err in ((c1, e1), (c2, e2), (c3, e3), (c4, e4), (c5, e5)):
                assert code == 409 and err["error"]["code"] == "step-in-progress", (code, err)
                assert err["error"]["detail"]["mutated"] is False

            # Unconditional pass-through: speed (time_epoch unchanged -> step continues) + GET endpoints
            sp_code, sp_body = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": 2.0})
            assert sp_code == 200, sp_body
            # Emit intermediate state from speed change with same time_epoch=2, paused=False
            _emit_state(fake_run, rev=3, paused=False, paused_at_ms=None, holding=False, time_epoch=2)
            assert not step_task.done()

            s_code, _ = await env.client.get("api/session")
            a_code, _ = await env.client.get("api/app")
            r_code, _ = await env.client.get("api/recording")
            sn_code, sn_err = await env.client.get(f"api/runs/{run_id}/snapshot")
            assert (s_code, a_code, r_code) == (200, 200, 200)
            assert sn_code == 409 and sn_err["error"]["code"] == "not-paused"

            # Finish active step cleanly
            src.time = TimeInfo(50 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 50 * MS, 2, [0.0, 900.0])
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=50, holding=False, time_epoch=2)
            code, body = await step_task
            assert code == 200 and body["status"] == "ok", body

            # Scenario active (!handed_over): writes rejected with 409 scenario-running (mutated=False), read-only allowed
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=50, holding=False, time_epoch=2, scenario=True, handed_over=False, write_ok=False)
            sc_code, sc_err = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            assert sc_code == 409 and sc_err["error"]["code"] == "scenario-running"
            assert sc_err["error"]["detail"]["mutated"] is False

            ro_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 3)  # step, speed, step
            cmd3 = fake_run.time_commands[2]
            _emit_command(fake_run, command="step", cmd_id=cmd3["id"], accepted=True, time_epoch=3, ms=10)
            src.time = TimeInfo(60 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 60 * MS, 3, [0.0, 950.0])
            _emit_state(fake_run, rev=6, paused=True, paused_at_ms=60, holding=False, time_epoch=3, scenario=True, handed_over=False, write_ok=False)
            ro_code, ro_body = await ro_task
            assert ro_code == 200 and ro_body["status"] == "ok", ro_body

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage_interruption_matrix_and_cas_epoch_mismatch() -> None:
    """Covers Stage 1-8 pause/stop/forceStop interruptions, Stage 3->4 pause prevention, and Stage 5 epoch-mismatch."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)

            # 1. Stage 3 (with writes) + pause -> MUST prevent Stage 4 from firing, mutated=True + operation attached
            src.wait_queued_entered = asyncio.Event()
            src.wait_queued_gate = asyncio.Event()
            st3_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await src.wait_queued_entered.wait()
            # Pause passes unconditionally while Stage 3 write is in progress
            pcode, _ = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "pause"})
            assert pcode == 200
            src.wait_queued_gate.set()
            code, err = await st3_task
            assert code == 409 and err["error"]["code"] == "interrupted", (code, err)
            detail = err["error"]["detail"]
            StepAndReadErrorDetail.model_validate(detail)
            assert detail["mutated"] is True
            assert detail["reason"] == "pause-interrupted"
            assert detail["operation"]["seq"] == 1
            assert detail["phase"] == "write"
            # Verify Stage 4 step command was NEVER sent!
            assert [c["command"] for c in fake_run.time_commands] == ["pause"]
            assert env.server.runs.step_coord.active_step is None
            src.wait_queued_entered = None
            src.wait_queued_gate = None

            # 2. Stage 5 epoch-mismatch WITHOUT writes -> mutated=False
            fake_run.time_commands.clear()
            cas_ro = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="epoch-mismatch",
                message="time epoch changed",
                time_epoch=2,
            )
            c_ro, e_ro = await cas_ro
            assert c_ro == 409 and e_ro["error"]["code"] == "interrupted"
            assert e_ro["error"]["detail"]["mutated"] is False
            assert e_ro["error"]["detail"]["reason"] == "epoch-mismatch"
            assert e_ro["error"]["detail"]["operation"] is None
            assert env.server.runs.step_coord.active_step is None

            # 3. Stage 5 epoch-mismatch WITH writes -> mutated=True + operation attached
            fake_run.time_commands.clear()
            cas_wr = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="epoch-mismatch",
                message="time epoch changed",
                time_epoch=2,
            )
            c_wr, e_wr = await cas_wr
            assert c_wr == 409 and e_wr["error"]["code"] == "interrupted"
            assert e_wr["error"]["detail"]["mutated"] is True
            assert e_wr["error"]["detail"]["reason"] == "epoch-mismatch"
            assert e_wr["error"]["detail"]["operation"]["seq"] == 2
            assert env.server.runs.step_coord.active_step is None

            # 4. Stage 6 early pause (paused_at_ns < target_ns) -> 0ms release, mutated=True
            fake_run.time_commands.clear()
            early_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 100, "writes": {"Engine": {"engine.throttle": 45}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=100)
            p2, _ = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "pause"})
            assert p2 == 200
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=2)
            ce, ee = await early_task
            assert ce == 409 and ee["error"]["code"] == "interrupted"
            assert ee["error"]["detail"]["mutated"] is True
            assert ee["error"]["detail"]["reason"] == "pause-interrupted"
            assert ee["error"]["detail"]["operation"]["seq"] == 3
            assert env.server.runs.step_coord.active_step is None

            # 5. Stage 6 epoch divergence (external resume/step bumps time_epoch > expected_epoch) -> 0ms release, mutated=True
            fake_run.time_commands.clear()
            div_task = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 50})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=3, ms=50)
            _emit_state(fake_run, rev=3, paused=False, paused_at_ms=None, holding=False, time_epoch=4)
            cd, ed = await div_task
            assert cd == 409 and ed["error"]["code"] == "interrupted"
            assert ed["error"]["detail"]["mutated"] is True
            assert ed["error"]["detail"]["reason"] == "epoch-mismatch"
            assert env.server.runs.step_coord.active_step is None

            # 6. Stage 7 re-pause bumping time_epoch at same timestamp interrupts (strict epoch match required)
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=20, holding=False, time_epoch=4)
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=4)
            fake_run.time_commands.clear()
            st7_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=5, ms=10)
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=6)  # bumped by Stage 7 pause
            src.samples["Engine"] = ListSample("e1", 30 * MS, 4, [45.0, 1600.0])
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=30, holding=False, time_epoch=5)
            await src.snapshot_entered.wait()
            p7, _ = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "pause"})
            assert p7 == 200
            src.snapshot_gate.set()
            c7, b7 = await st7_task
            assert c7 == 409 and b7["error"]["code"] == "interrupted", (c7, b7)
            assert b7["error"]["detail"]["mutated"] is True
            assert b7["error"]["detail"]["phase"] == "snapshot"
            assert b7["error"]["detail"]["time"]["to_ns"] == 30 * MS
            src.snapshot_entered = None
            src.snapshot_gate = None

            # 7. Stage 3 stop_session interrupts blocked wait_queued in 0ms without firing Stage 4
            _emit_state(fake_run, rev=6, paused=True, paused_at_ms=30, holding=False, time_epoch=6)
            fake_run.time_commands.clear()
            src.wait_queued_entered = asyncio.Event()
            src.wait_queued_gate = asyncio.Event()
            st3_stop = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 55}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await src.wait_queued_entered.wait()
            stop_code, _ = await env.client.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": True})
            assert stop_code == 200
            cs, es = await st3_stop
            assert cs == 409 and es["error"]["code"] == "interrupted"
            assert es["error"]["detail"]["mutated"] is True
            assert es["error"]["detail"]["reason"] == "stop-requested"
            assert es["error"]["detail"]["operation"]["seq"] == 4
            assert fake_run.time_commands == []
            assert env.server.runs.step_coord.active_step is None

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage7_stop_and_stage6_stop_interrupts() -> None:
    """Tests stop/run-end interruption during Stage 6 and Stage 7."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            # Case A: Stage 6 stop_session
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            t6 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 50, "writes": {"Engine": {"engine.throttle": 15}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=50)
            sc, _ = await env.client.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
            assert sc == 200
            c6, e6 = await t6
            assert c6 == 409 and e6["error"]["code"] == "interrupted"
            assert e6["error"]["detail"]["mutated"] is True
            assert e6["error"]["detail"]["reason"] == "stop-requested"
            assert e6["error"]["detail"]["operation"]["seq"] == 1
            await fake_run.finish()

            # Case B: Stage 7 stop/run-ended
            run_id2, inst2, fake_run2, src2 = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            t7 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id2}/step-and-read",
                    {"instance": inst2, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run2.time_commands) == 1)
            src2.snapshot_entered = asyncio.Event()
            src2.snapshot_gate = asyncio.Event()
            _emit_command(fake_run2, command="step", cmd_id=fake_run2.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10)
            _emit_state(fake_run2, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            await src2.snapshot_entered.wait()
            sc2, _ = await env.client.post("api/stop-session", {"run_id": run_id2, "instance": inst2, "force": True})
            assert sc2 == 200
            src2.snapshot_gate.set()
            c7, e7 = await t7
            assert c7 == 409 and e7["error"]["code"] == "interrupted"
            assert e7["error"]["detail"]["mutated"] is True
            assert e7["error"]["detail"]["reason"] == "stop-requested"
            assert env.server.runs.step_coord.active_step is None
            await fake_run2.finish()

    asyncio.run(scenario())


def test_step_and_read_orphan_zero_ms_release_and_stage3_orphan() -> None:
    """Client disconnect (CancelledError) sets orphan=True, keeps 409 active, and releases in 0ms on pause/stop/target/end."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            from vehicle_sil_gui.contracts import StepAndReadRequest

            # 1. Stage 6 CancelledError -> orphan=True -> conflicting ops still get 409 -> early pause releases in 0ms
            req = StepAndReadRequest.model_validate({"instance": inst, "step_ms": 100})
            task = asyncio.create_task(env.server.runs.step_and_read(run_id, req))
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=100)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.stage == "wait-pause")

            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            active = env.server.runs.step_coord.active_step
            assert active is not None and active.orphan is True

            # Conflicting write/step still rejected while orphan=True
            c_conf, e_conf = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            assert c_conf == 409 and e_conf["error"]["code"] == "step-in-progress"
            assert e_conf["error"]["detail"]["mutated"] is False

            # Pause + early state releases orphan on owner task finally in 0ms!
            pc, _ = await env.client.post("api/time", {"run_id": run_id, "instance": inst, "command": "pause"})
            assert pc == 200
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)

            # Immediately accept next step-and-read!
            next_task = asyncio.create_task(
                env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 3)  # step, pause, step
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[2]["id"], accepted=True, time_epoch=4, ms=10)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            cn, bn = await next_task
            assert cn == 200 and bn["time"]["to_ms"] == 30

            # 2. Stage 6 orphan released in 0ms on normal target pause
            fake_run.time_commands.clear()
            t_norm = asyncio.create_task(env.server.runs.step_and_read(run_id, StepAndReadRequest.model_validate({"instance": inst, "step_ms": 10})))
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=5, ms=10)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.stage == "wait-pause")
            t_norm.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t_norm
            assert env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.orphan is True
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=40, holding=False, time_epoch=5)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)

            # 3. Stage 3 orphan: write finishes cleanly without firing Stage 4, then releases slot
            fake_run.time_commands.clear()
            src.wait_queued_entered = asyncio.Event()
            src.wait_queued_gate = asyncio.Event()
            t_wr = asyncio.create_task(
                env.server.runs.step_and_read(
                    run_id,
                    StepAndReadRequest.model_validate(
                        {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}}
                    ),
                )
            )
            await src.wait_queued_entered.wait()
            t_wr.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t_wr
            assert env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.orphan is True
            src.wait_queued_gate.set()
            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)
            assert fake_run.time_commands == []  # Stage 4 NEVER fired!

            # 4. Stage 6 orphan released in 0ms on stop_session
            src.wait_queued_entered = None
            src.wait_queued_gate = None
            t_stop = asyncio.create_task(env.server.runs.step_and_read(run_id, StepAndReadRequest.model_validate({"instance": inst, "step_ms": 50})))
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=6, ms=50)
            await _wait_for(lambda: env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.stage == "wait-pause")
            t_stop.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t_stop
            assert env.server.runs.step_coord.active_step is not None and env.server.runs.step_coord.active_step.orphan is True
            sc, _ = await env.client.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
            assert sc == 200
            await _wait_for(lambda: env.server.runs.step_coord.active_step is None)

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_timeout_504_and_shutdown_clean_exit() -> None:
    """Tests 504 step-timeout (mutated: true, operation attached) and clean shutdown waking active/orphan steps within 1s."""
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from conftest import scaled

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)

            # 1. Stage 6 timeout -> 504 step-timeout (mutated=True, operation attached, slot released)
            t_code, t_err = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "step_ms": 100,
                    "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    "timeout_ms": 20,
                },
            )
            assert t_code == 504 and t_err["error"]["code"] == "step-timeout", (t_code, t_err)
            detail = t_err["error"]["detail"]
            StepAndReadErrorDetail.model_validate(detail)
            assert detail["mutated"] is True
            assert detail["operation"]["seq"] == 1
            assert env.server.runs.step_coord.active_step is None

            coord = env.server.runs.step_coord

            @asynccontextmanager
            async def accepted_step(
                ms: int, epoch: int, timeout_ms: int, **fields: Any,
            ) -> AsyncIterator[asyncio.Task[tuple[int, dict]]]:
                # HTTP receipt can take arbitrarily many loop turns. Race actual dispatch against an early reply.
                fake_run.time_commands.clear()
                sent: asyncio.Future[None] = asyncio.get_running_loop().create_future()
                send_time = fake_run.send_time

                def observe(command: dict) -> bool:
                    ok = send_time(command)
                    if ok and not sent.done():
                        sent.set_result(None)
                    return ok

                request = None
                try:
                    fake_run.send_time = observe  # type: ignore[method-assign]
                    request = asyncio.create_task(env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {"instance": inst, "step_ms": ms, "timeout_ms": timeout_ms, **fields},
                    ))
                    await asyncio.wait({sent, request}, timeout=scaled(1.0), return_when=asyncio.FIRST_COMPLETED)
                    assert not request.done(), request.result()
                    assert sent.done(), f"step({ms}) was not sent"
                    assert len(fake_run.time_commands) == 1, fake_run.time_commands
                    cmd = fake_run.time_commands[0]
                    assert cmd["command"] == "step" and cmd["ms"] == ms and cmd["if_time_epoch"] == epoch - 1, cmd
                    assert type(cmd["id"]) is int and cmd["id"] > 0, cmd
                    assert coord.is_command_id_in_flight(run_id, cmd["id"]), cmd
                    _emit_command(fake_run, command="step", cmd_id=cmd["id"], accepted=True, time_epoch=epoch, ms=ms)
                    yield request
                    assert len(fake_run.time_commands) == 1, fake_run.time_commands
                finally:
                    fake_run.send_time = send_time  # type: ignore[method-assign]
                    sent.cancel()
                    if request is not None:
                        request.cancel()
                        await asyncio.gather(request, return_exceptions=True)

            # 2. Stage 8 overall deadline expiry on read_operation -> 504 step-timeout (mutated=True, operation attached)
            src.read_operation_entered = asyncio.Event()
            src.read_operation_gate = asyncio.Event()
            try:
                async with accepted_step(
                    ms=10, epoch=2, timeout_ms=120,
                    writes={"Engine": {"engine.throttle": 35}},
                    targets={"Engine": {"incarnation": "e1", "connection_id": 1}},
                ) as t8_task:
                    _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                    async with asyncio.timeout(scaled(1.0)):
                        c8, e8 = await t8_task
                    assert c8 == 504 and e8["error"]["code"] == "step-timeout", (c8, e8)
                    assert e8["error"]["detail"]["mutated"] is True
                    assert e8["error"]["detail"]["operation"]["seq"] == 2
                    assert e8["error"]["detail"]["phase"] == "operation"
                    assert src.read_operation_entered.is_set() and 2 in src.read_operation_calls, src.read_operation_calls
                    assert coord.active_step is None
            finally:
                src.read_operation_gate.set()
                src.read_operation_entered = None
                src.read_operation_gate = None

            # 3. Active step + begin_shutdown() wakes immediately with 503 shutting-down well within 1.0s
            try:
                async with accepted_step(ms=100, epoch=3, timeout_ms=60_000) as sh_task:
                    await _wait_for(
                        lambda: sh_task.done() or (coord.active_step is not None and coord.active_step.stage == "wait-pause")
                    )
                    assert not sh_task.done(), sh_task.result()
                    async with asyncio.timeout(1.0):
                        assert env.server.runs.begin_shutdown() is True
                        sh_code, sh_err = await sh_task
                assert sh_code == 503 and sh_err["error"]["code"] == "shutting-down", (sh_code, sh_err)
                assert sh_err["error"]["detail"]["mutated"] is True
                assert sh_err["error"]["detail"]["phase"] == "wait-pause"
                assert env.server.runs.step_coord.active_step is None
            finally:
                await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_validation_errors_always_include_mutated_false_and_stale_snapshot_time_cleared() -> None:
    """Every pre-step 4xx/503 refusal includes StepAndReadErrorDetail(mutated=False), and on_time/unsettle clear stale live _last."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=True, time_epoch=1)
            assert env.server.runs.current is not None
            variables = env.server.runs.current.variables

            # Refresh once to populate live _last, then verify on_time(running) and unsettle() invalidate it
            await variables.refresh(force=True)
            assert variables._last is not None
            variables.on_time(TimeInfo(5 * MS, False, True, False, holding=False, time_epoch=2))
            assert variables._last is None

            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            await variables.refresh(force=True)
            assert variables._last is not None
            variables.unsettle()
            assert variables._last is None

            # Validation error checks (every one has detail.mutated == False)
            bad_cases: list[tuple[str, dict[str, Any], int, str]] = [
                (run_id, {"instance": inst}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "run_until_ms": 20}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "at_ms": 5}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"x": "BadRef"}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"x": {"peer": "", "name": "rpm"}}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"x": {"peer": "Engine", "name": ""}}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"x": {"peer": "Engine"}}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"x": {"peer": "Engine", "name": "rpm", "extra": 1}}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "read": {"": {"peer": "Engine", "name": "rpm"}}}, 400, "invalid-field"),
                (run_id, {"instance": inst, "step_ms": 10, "extra": 1}, 400, "invalid-field"),
                (run_id, {"instance": "wrong-inst", "step_ms": 10}, 409, "session-changed"),
                ("no-such-run", {"instance": inst, "step_ms": 10}, 404, "not-found"),
                (run_id, {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.speed": 10}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}}, 400, "not-writable"),
                (run_id, {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 999}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}}, 400, "invalid-field"),
            ]
            for target_run, body, expected_status, expected_code in bad_cases:
                code, err = await env.client.post(f"api/runs/{target_run}/step-and-read", body)
                assert code == expected_status and err["error"]["code"] == expected_code, (body, code, err)
                StepAndReadErrorDetail.model_validate(err["error"]["detail"])
                assert err["error"]["detail"]["mutated"] is False

            # Running (!paused) -> 409 not-paused (mutated=False)
            _emit_state(fake_run, rev=2, paused=False, paused_at_ms=None, holding=False, time_epoch=2)
            c_np, e_np = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            assert c_np == 409 and e_np["error"]["code"] == "not-paused"
            assert e_np["error"]["detail"]["mutated"] is False

            # Invalid JSON -> 400 invalid-json with StepAndReadErrorDetail(mutated=False)
            async with env.client.http.post(
                f"http://127.0.0.1:{env.port}/api/runs/{run_id}/step-and-read",
                data=b"{bad json",
                headers={
                    "Authorization": f"Bearer {env.token}",
                    "Origin": f"http://127.0.0.1:{env.port}",
                    "Content-Type": "application/json",
                },
            ) as resp:
                assert resp.status == 400
                jerr = await resp.json()
                assert jerr["error"]["code"] == "invalid-json"
                StepAndReadErrorDetail.model_validate(jerr["error"]["detail"])
                assert jerr["error"]["detail"]["mutated"] is False

            # Stage 4 send_time failure: mutated=False when no writes, mutated=True when writes submitted
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            orig_send_time = fake_run.send_time
            fake_run.send_time = lambda _cmd: False  # type: ignore[method-assign]
            try:
                c_s4a, e_s4a = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
                assert c_s4a == 409 and e_s4a["error"]["code"] == "not-running"
                assert e_s4a["error"]["detail"]["mutated"] is False
                assert e_s4a["error"]["detail"]["operation"] is None

                c_s4b, e_s4b = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 12}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
                assert c_s4b == 409 and e_s4b["error"]["code"] == "not-running"
                assert e_s4b["error"]["detail"]["mutated"] is True
                assert e_s4b["error"]["detail"]["operation"]["seq"] == 1
            finally:
                fake_run.send_time = orig_send_time  # type: ignore[method-assign]

            await fake_run.finish()
            # Ended run -> 409 not-running (mutated=False)
            c_nr, e_nr = await env.client.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10})
            assert c_nr == 409 and e_nr["error"]["code"] == "not-running"
            assert e_nr["error"]["detail"]["mutated"] is False

    asyncio.run(scenario())


def test_step_and_read_stage7_availability_isolation_incarnation_and_single_observation_point() -> None:
    """Verifies Stage 7 isolates Watch availability, guards mid-flight incarnation/epoch/sample drift, and rejects lagged control-server time."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            assert env.server.runs.current is not None
            variables = env.server.runs.current.variables
            emitted: list[dict[str, Any]] = []
            orig_emit = variables._emit
            variables._emit = lambda msgs: (emitted.extend(msgs), orig_emit(msgs))  # type: ignore[method-assign]

            # 1. Stage 7 projects snapshot peer_availability without mutating Watch peer.states or dropping Watch availability diffs
            req1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {"rpm": "Engine.engine.speed", "thr": "Engine.engine.throttle"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [10.0, 1100.0])
            # engine.throttle does not declare availability (must stay "active"); engine.speed reports "inactive"
            src.peer_availability["Engine"] = {"engine.speed": "inactive", "engine.throttle": "inactive"}
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            c1, b1 = await req1
            assert c1 == 200, b1
            StepAndReadResponse.model_validate(b1)
            assert b1["readings"]["rpm"]["availability"] == "inactive"
            assert b1["readings"]["thr"]["availability"] == "active"
            # Watch-owned peer.states and summary index must remain untouched ("active")
            engine_peer = variables.peers["Engine"]
            assert engine_peer.states is None
            assert engine_peer.index["engine.speed"]["availability"] == "active"
            # Subsequent Watch on_availability("inactive") still detects a diff and emits availability
            emitted.clear()
            variables.on_availability("Engine", "e1", ["active", "inactive"])
            variables._tell_availability()
            assert any(m.get("type") == "availability" and m["peers"]["Engine"]["engine.speed"] == "inactive" for m in emitted)

            # 2. Single observation point: concurrent on_samples(seq=3) while Stage 7 snapshot returns seq=2 must NOT leak seq=3
            src.peer_availability["Engine"] = {"engine.speed": "active"}
            variables.on_availability("Engine", "e1", ["active", "active"])
            fake_run.time_commands.clear()
            req2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=3, ms=10)
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 2, [10.0, 1200.0])

            def _push_newer_sample(_src: _StepSource) -> None:
                assert src.sink is not None
                src.sink.on_samples({"Engine": ListSample("e1", 30 * MS, 3, [99.0, 9999.0])})

            src.on_snapshot = _push_newer_sample
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c2, b2 = await req2
            src.on_snapshot = None
            assert c2 == 200, b2
            assert b2["readings"]["rpm"]["status"] == "observed"
            assert b2["readings"]["rpm"]["value"] == 1200.0
            assert b2["readings"]["rpm"]["sample_seq"] == 2
            assert b2["readings"]["rpm"]["sample_ns"] == 20 * MS

            # 3. Mid-flight incarnation change (e1 -> e2) during Stage 7 raises 409 snapshot-inconsistent
            fake_run.time_commands.clear()
            req3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=4, ms=10)
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
            src.samples["Engine"] = ListSample("e1", 30 * MS, 4, [10.0, 1400.0])
            src.peer_incarnation["Engine"] = "e1"
            src.peer_availability["Engine"] = {"engine.speed": "inactive"}
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            await src.snapshot_entered.wait()
            # Peer restarts with incarnation e2 while snapshot of e1 is in flight
            assert src.sink is not None
            src.sink.on_peers(
                [
                    PeerInfo(
                        "Engine",
                        "e2",
                        True,
                        [
                            {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
                            {"name": "engine.speed", "type": "real", "role": "output", "availability": "unknown"},
                        ],
                        virtual_time=True,
                        step_ns=10 * MS,
                        sample_period_ns=10 * MS,
                     connection_id=1,)
                ],
                [],
            )
            src.snapshot_gate.set()
            c3, b3 = await req3
            src.snapshot_entered = None
            src.snapshot_gate = None
            src.peer_incarnation.clear()
            src.peer_availability["Engine"] = {"engine.speed": "unknown"}
            assert c3 == 409 and b3["error"]["code"] == "snapshot-inconsistent", (c3, b3)
            StepAndReadErrorDetail.model_validate(b3["error"]["detail"])
            assert b3["error"]["detail"]["mutated"] is True
            assert b3["error"]["detail"]["phase"] == "snapshot"
            assert b3["error"]["detail"]["time"]["to_ns"] == 30 * MS

            # 4. Stage 7 rejects lagged control-server time_epoch=0 (when expected_epoch=5) and lagged now_ns
            for bad_time in (
                TimeInfo(40 * MS, True, True, False, holding=False, time_epoch=0),
                TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=5),
                TimeInfo(40 * MS, True, False, False, holding=True, time_epoch=5),
            ):
                fake_run.time_commands.clear()
                src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
                src.samples["Engine"] = ListSample("e2", 30 * MS, 1, [0.0, 900.0])
                _emit_state(fake_run, rev=5, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
                req_bad = asyncio.create_task(
                    env.client.post(
                        f"api/runs/{run_id}/step-and-read",
                        {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                    )
                )
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=5, ms=10)
                src.time = bad_time
                src.samples["Engine"] = ListSample("e2", 40 * MS, 2, [0.0, 1000.0])
                _emit_state(fake_run, rev=6, paused=True, paused_at_ms=40, holding=False, time_epoch=5)
                cb, eb = await req_bad
                assert cb == 409 and eb["error"]["code"] == "interrupted", (bad_time, cb, eb)
                assert eb["error"]["detail"]["mutated"] is True
                assert eb["error"]["detail"]["reason"] == "epoch-mismatch"
                assert eb["error"]["detail"]["phase"] == "snapshot"

            # 5. read_snapshot_for_api never mutates live WS caches (_last / peer.read) even if _epoch advances mid-flight
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            src.time = TimeInfo(40 * MS, True, True, False, holding=False, time_epoch=5)
            src.samples["Engine"] = ListSample("e2", 40 * MS, 1, [0.0, 1000.0])
            api_task = asyncio.create_task(variables.read_snapshot_for_api(["Engine"], settle=True, timeout_s=2.0))
            await src.snapshot_entered.wait()
            variables.on_launcher_state(True, 50, 50 * MS, holding=False, time_epoch=6)
            src.snapshot_gate.set()
            merged_stale = await api_task
            src.snapshot_entered = None
            src.snapshot_gate = None
            assert merged_stale is not None
            assert variables._last is None
            assert variables.peers["Engine"].read is None

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage7_and_stage8_zero_ms_stop_and_shutdown_wake() -> None:
    """Blocked Stage 7 read_snapshot_for_api and Stage 8 read_operation wake immediately on stop/shutdown without waiting for hung RPCs."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            # Stage 7 stop wakes immediately even while snapshot_gate stays unset
            run_id, inst, fake_run, src = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            t7 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}, "timeout_ms": 60_000},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            _emit_command(fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            await src.snapshot_entered.wait()

            async with asyncio.timeout(1.0):
                sc, _ = await env.client.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": True})
                assert sc == 200
                c7, e7 = await t7
            assert c7 == 409 and e7["error"]["code"] == "interrupted"
            assert e7["error"]["detail"]["mutated"] is True
            assert e7["error"]["detail"]["reason"] == "stop-requested"
            assert env.server.runs.step_coord.active_step is None
            src.snapshot_gate.set()
            await fake_run.finish()

            # Stage 8 begin_shutdown() wakes blocked read_operation immediately within 1.0s
            run_id2, inst2, fake_run2, src2 = await _setup_paused_run(env, sources, paused_at_ms=0, holding=False, time_epoch=1)
            src2.read_operation_entered = asyncio.Event()
            src2.read_operation_gate = asyncio.Event()
            t8 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id2}/step-and-read",
                    {
                        "instance": inst2,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "timeout_ms": 60_000,
                    },
                )
            )
            await _wait_for(lambda: len(fake_run2.time_commands) == 1)
            _emit_command(fake_run2, command="step", cmd_id=fake_run2.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10)
            _emit_state(fake_run2, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            await src2.read_operation_entered.wait()

            async with asyncio.timeout(1.0):
                assert env.server.runs.begin_shutdown() is True
                c8, e8 = await t8
            assert c8 == 503 and e8["error"]["code"] == "shutting-down"
            assert e8["error"]["detail"]["mutated"] is True
            assert e8["error"]["detail"]["operation"]["seq"] == 1
            assert e8["error"]["detail"]["phase"] == "operation"
            assert env.server.runs.step_coord.active_step is None
            src2.read_operation_gate.set()
            await fake_run2.finish()

    asyncio.run(scenario())


def test_step_and_read_outer_cancel_tick_sweep_stages_3_7_8() -> None:
    """Outer task cancellation across event-loop ticks in Stages 3, 7, and 8 is never swallowed and releases the slot."""
    from vehicle_sil_gui.contracts import StepAndReadRequest

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            # Stage 3 tick sweep: cancelling at any tick after write_gate opens must never fire Stage 4 or leak slot
            for tick in range(10):
                run_id, inst, fake_run, src = await _setup_paused_run(
                    env, sources, paused_at_ms=0, holding=False, time_epoch=1
                )
                coord = env.server.runs.step_coord
                src.write_entered = asyncio.Event()
                src.write_gate = asyncio.Event()
                req = StepAndReadRequest(instance=inst, step_ms=10, writes={"Engine": {"engine.throttle": 55}}, targets={"Engine": {"incarnation": "e1", "connection_id": 1}})
                task = asyncio.create_task(coord.step_and_read(run_id, req))
                await src.write_entered.wait()
                src.write_gate.set()
                for _ in range(tick):
                    await asyncio.sleep(0)
                cmds_before = len(fake_run.time_commands)
                if not task.done():
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    assert len(fake_run.time_commands) == cmds_before, (
                        f"tick={tick}: Stage 4 send_time fired AFTER task.cancel() "
                        f"({cmds_before} -> {len(fake_run.time_commands)})"
                    )
                # If Stage 4 already fired BEFORE task.cancel() (later ticks), finish the step cleanly
                if fake_run.time_commands:
                    _emit_command(
                        fake_run,
                        command="step",
                        cmd_id=fake_run.time_commands[0]["id"],
                        accepted=True,
                        time_epoch=2,
                        ms=10,
                    )
                    _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)
                await fake_run.finish()

            # Stage 7 tick sweep: cancelling at any tick while draining snapshot waiters must propagate CancelledError
            for tick in range(8):
                run_id, inst, fake_run, src = await _setup_paused_run(
                    env, sources, paused_at_ms=0, holding=False, time_epoch=1
                )
                coord = env.server.runs.step_coord
                req = StepAndReadRequest(instance=inst, step_ms=10, read={"rpm": "Engine.engine.speed"})
                task = asyncio.create_task(coord.step_and_read(run_id, req))
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                src.snapshot_entered = asyncio.Event()
                src.snapshot_gate = asyncio.Event()
                _emit_command(
                    fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
                )
                src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
                src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 1200.0])
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                await src.snapshot_entered.wait()
                src.snapshot_gate.set()
                for _ in range(tick):
                    await asyncio.sleep(0)
                if not task.done():
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    res = task.result()
                    assert res["status"] == "ok"
                await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)
                await fake_run.finish()

            # Stage 8 tick sweep: cancelling at any tick while draining operation waiters must propagate CancelledError
            for tick in range(8):
                run_id, inst, fake_run, src = await _setup_paused_run(
                    env, sources, paused_at_ms=0, holding=False, time_epoch=1
                )
                coord = env.server.runs.step_coord
                src.read_operation_entered = asyncio.Event()
                src.read_operation_gate = asyncio.Event()
                req = StepAndReadRequest(instance=inst, step_ms=10, writes={"Engine": {"engine.throttle": 25}}, targets={"Engine": {"incarnation": "e1", "connection_id": 1}})
                task = asyncio.create_task(coord.step_and_read(run_id, req))
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                _emit_command(
                    fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
                )
                src.operations[1] = OperationInfo(
                    seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS)]
                )
                _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
                await src.read_operation_entered.wait()
                src.read_operation_gate.set()
                for _ in range(tick):
                    await asyncio.sleep(0)
                if not task.done():
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    res = task.result()
                    assert res["status"] == "ok"
                await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)
                await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage3_orphan_zero_ms_release_and_run2_not_locked_out() -> None:
    """Stage 3 orphan releases in 0ms on stop/forceStop/phase=stopping/on_run_ended and never blocks Run 2."""
    from vehicle_sil_gui.contracts import StepAndReadRequest

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            coord = env.server.runs.step_coord

            # 1. stop-session (force=True) releases Stage 3 orphan synchronously in 0ms
            run_id1, inst1, fake_run1, src1 = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            src1.wait_queued_entered = asyncio.Event()
            src1.wait_queued_gate = asyncio.Event()
            t1 = asyncio.create_task(
                coord.step_and_read(
                    run_id1,
                    StepAndReadRequest(
                        instance=inst1,
                        step_ms=10,
                        writes={"Engine": {"engine.throttle": 40}},
                        targets={"Engine": {"incarnation": "e1", "connection_id": 1}},
                        timeout_ms=30_000,
                    ),
                )
            )
            await src1.wait_queued_entered.wait()
            t1.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t1
            assert coord.active_step is not None and coord.active_step.orphan is True
            assert coord.active_step.stage == "write"

            sc, _ = await env.client.post("api/stop-session", {"run_id": run_id1, "instance": inst1, "force": True})
            assert sc == 200
            await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)
            await fake_run1.finish()

            # 2. phase=stopping releases Stage 3 orphan synchronously in 0ms
            run_id2, inst2, fake_run2, src2 = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            src2.wait_queued_entered = asyncio.Event()
            src2.wait_queued_gate = asyncio.Event()
            t2 = asyncio.create_task(
                coord.step_and_read(
                    run_id2,
                    StepAndReadRequest(
                        instance=inst2,
                        step_ms=10,
                        writes={"Engine": {"engine.throttle": 45}},
                        targets={"Engine": {"incarnation": "e1", "connection_id": 1}},
                        timeout_ms=30_000,
                    ),
                )
            )
            await src2.wait_queued_entered.wait()
            t2.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t2
            assert coord.active_step is not None and coord.active_step.orphan is True
            fake_run2.emit("phase", phase="stopping")
            await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)
            await fake_run2.finish()

            # 3. Full Run 1 exit while Stage 3 orphan wait_queued is blocked must NEVER lock out Run 2
            run_id3, inst3, fake_run3, src3 = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            src3.wait_queued_entered = asyncio.Event()
            src3.wait_queued_gate = asyncio.Event()
            t3 = asyncio.create_task(
                coord.step_and_read(
                    run_id3,
                    StepAndReadRequest(
                        instance=inst3,
                        step_ms=10,
                        writes={"Engine": {"engine.throttle": 50}},
                        targets={"Engine": {"incarnation": "e1", "connection_id": 1}},
                        timeout_ms=30_000,
                    ),
                )
            )
            await src3.wait_queued_entered.wait()
            t3.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t3
            assert coord.active_step is not None and coord.active_step.orphan is True

            fake_run3.emit("result", result="passed", ok=True)
            await fake_run3.finish()
            await _wait_for(lambda: coord.active_step is None and len(coord._bg_tasks) == 0)

            # Start Run 2 and immediately execute step-and-read -> HTTP 200 (not 409 step-in-progress)
            run_id4, inst4, fake_run4, src4 = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            step2_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id4}/step-and-read",
                    {"instance": inst4, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run4.time_commands) == 1)
            _emit_command(
                fake_run4, command="step", cmd_id=fake_run4.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
            )
            src4.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src4.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 1100.0])
            _emit_state(fake_run4, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            c4, b4 = await step2_task
            assert c4 == 200, b4
            assert b4["status"] == "ok"
            assert b4["readings"]["rpm"]["value"] == 1100.0
            await fake_run4.finish()

    asyncio.run(scenario())


def test_step_and_read_stage7_get_snapshot_never_blocked_by_reading_lock() -> None:
    """GET /api/runs/{run_id}/snapshot responds with zero lock wait while Stage 7 or Watch refresh is blocked."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            body_peer = PeerInfo(
                "Body",
                "b1",
                True,
                [{"name": "body.speed", "type": "real", "role": "output"}],
                virtual_time=True,
                step_ns=10 * MS,
                sample_period_ns=10 * MS,
             connection_id=1,)
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1, extra_peers=[body_peer]
            )
            src.samples["Body"] = ListSample("b1", 10 * MS, 1, [42.0])
            src.peer_settled["Body"] = True

            # Hold Stage 7 read_snapshot_for_api on Engine; Body reads return immediately
            step_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}, "timeout_ms": 10_000},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_entered = asyncio.Event()
            src.snapshot_gate = asyncio.Event()
            src.snapshot_gate_peers = {"Engine"}
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
            )
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 1500.0])
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            await src.snapshot_entered.wait()

            run = env.server.runs.current
            assert run is not None
            assert run.variables._reading.locked() is False

            # Concurrent GET /snapshot?peer=Body returns immediately while Stage 7 is blocked on Engine
            async with asyncio.timeout(1.0):
                gs, gb = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Body")
            assert gs == 200, gb
            assert gb["peers"]["Body"]["status"] == "observed"
            assert gb["peers"]["Body"]["values"]["body.speed"] == 42.0

            # Even when Watch refresh() holds _reading on Engine, GET /snapshot?peer=Body still returns immediately
            watch_refresh = asyncio.create_task(run.variables.refresh({"Engine"}, force=True))
            await _wait_for(lambda: run.variables._reading.locked())
            async with asyncio.timeout(1.0):
                gs2, gb2 = await env.client.get(f"api/runs/{run_id}/snapshot?peer=Body")
            assert gs2 == 200, gb2
            assert gb2["peers"]["Body"]["values"]["body.speed"] == 42.0

            # Release Stage 7 & Watch refresh cleanly
            src.snapshot_gate.set()
            cs, cb = await step_task
            assert cs == 200, cb
            assert cb["readings"]["rpm"]["value"] == 1500.0
            await watch_refresh
            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage1_and_stage2_pre_mutation_validation() -> None:
    """Invalid run_until_ms < current_ms and disallowed launcher step/run_until fail pre-mutation with 0 writes."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            # 1. run_until_ms < current_ms with writes -> 400 invalid-field, mutated=False, 0 writes sent
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=50, holding=False, time_epoch=2
            )
            c1, b1 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": inst,
                    "run_until_ms": 10,
                    "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert c1 == 400 and b1["error"]["code"] == "invalid-field", (c1, b1)
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["phase"] == "validate"
            assert len(src.write_calls) == 0
            assert len(fake_run.time_commands) == 0

            # 2. launcher_state.allowed.step=outside-real-time with writes -> 409 outside-real-time, mutated=False, 0 writes
            allowed_bad = _ok_allowed()
            allowed_bad["step"] = {
                "ok": False,
                "reason": "outside-real-time",
                "message": "step is unavailable in real-time mode",
                "caution": None,
            }
            allowed_bad["run_until"] = {
                "ok": False,
                "reason": "not-set-up",
                "message": "simulation is not set up for run_until",
                "caution": None,
            }
            fake_run.emit(
                "state",
                run=fake_run.spec.config,
                rev=2,
                phase="running",
                paused=True,
                paused_at_ms=50,
                paused_at_ns=50 * MS,
                holding=False,
                time_epoch=2,
                speed=1,
                pacing="on-time",
                stop={"requests": 0, "by": None},
                scenario=False,
                handed_over=False,
                scenario_over_at_ms=None,
                allowed=allowed_bad,
                outside=[],
            )
            c2, b2 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            assert c2 == 409 and b2["error"]["code"] == "outside-real-time", (c2, b2)
            assert b2["error"]["detail"]["mutated"] is False
            assert b2["error"]["detail"]["phase"] == "validate"
            assert len(src.write_calls) == 0

            c3, b3 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "run_until_ms": 60, "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            assert c3 == 409 and b3["error"]["code"] == "not-set-up", (c3, b3)
            assert b3["error"]["detail"]["mutated"] is False
            assert b3["error"]["detail"]["phase"] == "validate"
            assert len(src.write_calls) == 0
            await fake_run.finish()

            # 3. holding=True, paused_at_ms=0, run_until_ms=0 remains allowed (strict < check)
            run_id_h, inst_h, fake_run_h, src_h = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=True, time_epoch=1
            )
            hold_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id_h}/step-and-read",
                    {"instance": inst_h, "run_until_ms": 0, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run_h.time_commands) == 1)
            _emit_command(
                fake_run_h,
                command="run_until",
                cmd_id=fake_run_h.time_commands[0]["id"],
                accepted=True,
                time_epoch=2,
                at_ms=0,
            )
            src_h.time = TimeInfo(0, True, True, False, holding=False, time_epoch=2)
            src_h.samples["Engine"] = ListSample("e1", 0, 2, [0.0, 850.0])
            _emit_state(fake_run_h, rev=2, paused=True, paused_at_ms=0, holding=False, time_epoch=2)
            ch, bh = await hold_task
            assert ch == 200, bh
            assert bh["time"]["initial_hold"] is True
            assert bh["time"]["to_ms"] == 0
            await fake_run_h.finish()

    asyncio.run(scenario())


def test_step_and_read_stage3_write_refusal_mutated_flag() -> None:
    """Pre-registration Stage 3 write refusals report mutated=False; timeout or assigned seq keeps mutated=True."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None

            # 1. SourceError("refused") -> 400 write-refused, mutated=False, operation=None
            src.write_error = SourceError("refused", "variable out of range")
            c1, b1 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            src.write_error = None
            assert c1 == 400 and b1["error"]["code"] == "write-refused", (c1, b1)
            assert b1["error"]["detail"]["mutated"] is False
            assert b1["error"]["detail"]["operation"] is None

            # 2. write-busy (_write_slots exhausted before source.write) -> 503 write-busy, mutated=False
            src.write_calls.clear()
            acquired = 0
            while not run.variables._write_slots.locked():
                await run.variables._write_slots.acquire()
                acquired += 1
            try:
                c2, b2 = await env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 25}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            finally:
                for _ in range(acquired):
                    run.variables._write_slots.release()
            assert c2 == 503 and b2["error"]["code"] == "write-busy", (c2, b2)
            assert b2["error"]["detail"]["mutated"] is False
            assert b2["error"]["detail"]["operation"] is None
            assert len(src.write_calls) == 0

            # 3. SourceError("timeout") in source.write -> 504 write-timeout, mutated=True
            src.write_error = SourceError("timeout", "DEADLINE_EXCEEDED")
            c4, b4 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 35}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            src.write_error = None
            assert c4 == 504 and b4["error"]["code"] == "write-timeout", (c4, b4)
            assert b4["error"]["detail"]["mutated"] is True

            # 4. SourceError("timeout") in wait_queued AFTER operation_seq assigned -> 504 write-timeout, mutated=True
            src.wait_queued_error = SourceError("timeout", "DEADLINE_EXCEEDED")
            c5, b5 = await env.client.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
            )
            src.wait_queued_error = None
            assert c5 == 504 and b5["error"]["code"] == "write-timeout", (c5, b5)
            assert b5["error"]["detail"]["mutated"] is True
            assert b5["error"]["detail"]["operation"]["seq"] == 1

            # 5. variables-not-ready raised inside write() (lost connection while waiting on _writing) -> mutated=False
            src.write_calls.clear()
            await run.variables._writing.acquire()
            req3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.throttle": 30}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}}},
                )
            )
            await _wait_for(
                lambda: env.server.runs.step_coord.active_step is not None
                and env.server.runs.step_coord.active_step.stage == "write"
            )
            run.variables.on_lost("connection dropped", False)
            run.variables._writing.release()
            c3, b3 = await req3
            assert c3 == 409 and b3["error"]["code"] == "variables-not-ready", (c3, b3)
            assert b3["error"]["detail"]["mutated"] is False
            assert b3["error"]["detail"]["operation"] is None
            assert len(src.write_calls) == 0
            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_too_large_peer_and_future_sample_trivial_settled_guard() -> None:
    """Multi-peer too-large bisects to 200, single-peer too-large fails 502 without mutating _too_large, and future samples are not promoted."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            big_peer = PeerInfo(
                "BigEcu",
                "big1",
                True,
                [{"name": "big.val", "type": "real", "role": "output"}],
                virtual_time=True,
                step_ns=10 * MS,
                sample_period_ns=10 * MS,
             connection_id=1,)
            logger_peer = PeerInfo(
                "Logger",
                "log1",
                True,
                [{"name": "log.count", "type": "integer", "role": "output"}],
                virtual_time=False,
             connection_id=1,)
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1, extra_peers=[big_peer, logger_peer]
            )
            run = env.server.runs.current
            assert run is not None

            # 1. Multi-peer too-large bisects cleanly into single-peer calls -> 200 ok
            src.snapshot_multi_too_large = True
            t0 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {"rpm": "Engine.engine.speed", "big": "BigEcu.big.val"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
            )
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [0.0, 1250.0])
            src.samples["BigEcu"] = ListSample("big1", 10 * MS, 2, [42.0])
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            c0, b0 = await t0
            src.snapshot_multi_too_large = False
            assert c0 == 200, b0
            assert b0["status"] == "ok"
            assert b0["readings"]["rpm"]["value"] == 1250.0
            assert b0["readings"]["big"]["value"] == 42.0
            assert "BigEcu" not in run.variables._too_large

            # 2. Mixed read where BigEcu hits single-peer too-large in Stage 7 -> 502 snapshot-failed (mutated=True, operation attached, _too_large untouched)
            fake_run.time_commands.clear()
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 15}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed", "big": "BigEcu.big.val"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_error_peers["BigEcu"] = SourceError("too-large", "RESOURCE_EXHAUSTED")
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=3, ms=10
            )
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = ListSample("e1", 20 * MS, 3, [15.0, 1300.0])
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c1, e1 = await t1
            assert c1 == 502 and e1["error"]["code"] == "snapshot-failed", (c1, e1)
            StepAndReadErrorDetail.model_validate(e1["error"]["detail"])
            assert e1["error"]["detail"]["mutated"] is True
            assert e1["error"]["detail"]["operation"]["seq"] == 1
            assert e1["error"]["detail"]["phase"] == "snapshot"
            assert e1["error"]["detail"]["time"]["to_ns"] == 20 * MS
            assert "BigEcu" not in run.variables._too_large

            # 3. Even if live WS previously marked BigEcu in _too_large, Stage 2/7 still issues a strict API read (consistent with GET /snapshot)
            run.variables._too_large.add("BigEcu")
            fake_run.time_commands.clear()
            src.snapshot_error_peers.clear()
            t2 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"big": "BigEcu.big.val"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_error_peers["BigEcu"] = SourceError("too-large", "RESOURCE_EXHAUSTED")
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=4, ms=10
            )
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            c2, e2 = await t2
            assert c2 == 502 and e2["error"]["code"] == "snapshot-failed", (c2, e2)
            assert e2["error"]["detail"]["mutated"] is True
            assert e2["error"]["detail"]["phase"] == "snapshot"
            run.variables._too_large.discard("BigEcu")

            # 4. Non-virtual-time peer is latest-at-read (never judged against virtual sim_ns, diff is null/null)
            fake_run.time_commands.clear()
            src.snapshot_error_peers.clear()
            src.consistent = True
            src.peer_settled["Logger"] = False
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"log": "Logger.log.count"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=5, ms=10
            )
            src.time = TimeInfo(40 * MS, True, True, False, holding=False, time_epoch=5)
            src.samples["Logger"] = ListSample("log1", 50 * MS, 5, [7])
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=40, holding=False, time_epoch=5)
            c3, b3 = await t3
            assert c3 == 200, b3
            assert b3["status"] == "ok"
            assert b3["readings"]["log"]["status"] == "observed"
            assert b3["readings"]["log"]["value"] == 7
            assert b3["readings"]["log"]["sample_ns"] == 50 * MS
            assert b3["readings"]["log"]["changed"] is None
            assert b3["readings"]["log"]["sample_updated"] is None
            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_stage7_source_errors_and_inconsistent_split_chunks() -> None:
    """Stage 7 SourceError (timeout->504, unavailable->502, split partial failure->502) and split consistent=False->409 preserve mutated=True + operation."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            body_peer = PeerInfo(
                "Body",
                "b1",
                True,
                [{"name": "body.temp", "type": "real", "role": "output"}],
                virtual_time=True,
                step_ns=10 * MS,
                sample_period_ns=10 * MS,
             connection_id=1,)
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1, extra_peers=[body_peer]
            )
            run = env.server.runs.current
            assert run is not None

            # 1. Stage 7 SourceError("timeout") -> 504 snapshot-timeout (mutated=True, operation & confirmed time attached)
            t1 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 20}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_error_peers["Engine"] = SourceError("timeout", "DEADLINE_EXCEEDED")
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=2, ms=10
            )
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)
            c1, e1 = await t1
            assert c1 == 504 and e1["error"]["code"] == "snapshot-timeout", (c1, e1)
            StepAndReadErrorDetail.model_validate(e1["error"]["detail"])
            assert e1["error"]["detail"]["mutated"] is True
            assert e1["error"]["detail"]["reason"] == "snapshot-timeout"
            assert e1["error"]["detail"]["operation"]["seq"] == 1
            assert e1["error"]["detail"]["phase"] == "snapshot"
            assert e1["error"]["detail"]["time"]["to_ns"] == 10 * MS
            assert env.server.runs.step_coord.active_step is None

            # 2. Stage 7 SourceError("unavailable") -> 502 snapshot-failed (mutated=True, operation attached)
            fake_run.time_commands.clear()
            src.snapshot_error_peers.clear()
            t2 = asyncio.create_task(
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
            src.snapshot_error_peers["Engine"] = SourceError("unavailable", "channel closed")
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=3, ms=10
            )
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c2, e2 = await t2
            assert c2 == 502 and e2["error"]["code"] == "snapshot-failed", (c2, e2)
            StepAndReadErrorDetail.model_validate(e2["error"]["detail"])
            assert e2["error"]["detail"]["mutated"] is True
            assert e2["error"]["detail"]["reason"] == "snapshot-failed"
            assert e2["error"]["detail"]["operation"]["seq"] == 2
            assert e2["error"]["detail"]["phase"] == "snapshot"
            assert e2["error"]["detail"]["time"]["to_ns"] == 20 * MS

            # 3. Split-chunk partial failure (Engine succeeds, Body raises unavailable) -> 502 snapshot-failed
            fake_run.time_commands.clear()
            src.snapshot_error_peers.clear()
            run.variables._per_call = 1
            t3 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 40}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed", "temp": "Body.body.temp"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.snapshot_error_peers["Body"] = SourceError("unavailable", "body chunk failed")
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=4, ms=10
            )
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
            src.samples["Engine"] = ListSample("e1", 30 * MS, 4, [40.0, 1400.0])
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            c3, e3 = await t3
            assert c3 == 502 and e3["error"]["code"] == "snapshot-failed", (c3, e3)
            StepAndReadErrorDetail.model_validate(e3["error"]["detail"])
            assert e3["error"]["detail"]["mutated"] is True
            assert e3["error"]["detail"]["operation"]["seq"] == 3
            assert e3["error"]["detail"]["phase"] == "snapshot"

            # 4. Split-chunk inconsistent time_epoch (Engine at 40ms/epoch=5, Body at 50ms/epoch=6) -> 409 interrupted (mutated=True)
            fake_run.time_commands.clear()
            src.snapshot_error_peers.clear()
            t4 = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 50}}, "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed", "temp": "Body.body.temp"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            src.peer_times["Engine"] = TimeInfo(40 * MS, True, True, False, holding=False, time_epoch=5)
            src.peer_times["Body"] = TimeInfo(50 * MS, True, True, False, holding=False, time_epoch=6)
            src.samples["Engine"] = ListSample("e1", 40 * MS, 5, [50.0, 1500.0])
            src.samples["Body"] = ListSample("b1", 50 * MS, 2, [85.0])
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=5, ms=10
            )
            _emit_state(fake_run, rev=5, paused=True, paused_at_ms=40, holding=False, time_epoch=5)
            c4, e4 = await t4
            src.peer_times.clear()
            assert c4 == 409 and e4["error"]["code"] == "interrupted", (c4, e4)
            StepAndReadErrorDetail.model_validate(e4["error"]["detail"])
            assert e4["error"]["detail"]["mutated"] is True
            assert e4["error"]["detail"]["reason"] == "epoch-mismatch"
            assert e4["error"]["detail"]["operation"]["seq"] == 4
            assert e4["error"]["detail"]["phase"] == "snapshot"

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_empty_read_zero_get_snapshot_and_same_incarnation_reconnect_waiting() -> None:
    """Empty read ({} or None) issues 0 GetSnapshot calls; same-incarnation reconnect with sample=None returns waiting."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            run = env.server.runs.current
            assert run is not None
            assert src.sink is not None

            # 1. Empty read={} and read=None -> ZERO GetSnapshot RPCs (no wildcard peers=[] call)
            src.read_snapshot_calls.clear()
            for idx, read_arg in enumerate((None, {}), start=1):
                fake_run.time_commands.clear()
                body: dict[str, Any] = {"instance": inst, "step_ms": 10}
                if read_arg is not None:
                    body["read"] = read_arg
                task = asyncio.create_task(env.client.post(f"api/runs/{run_id}/step-and-read", body))
                await _wait_for(lambda: len(fake_run.time_commands) == 1)
                _emit_command(
                    fake_run,
                    command="step",
                    cmd_id=fake_run.time_commands[0]["id"],
                    accepted=True,
                    time_epoch=1 + idx,
                    ms=10,
                )
                _emit_state(
                    fake_run,
                    rev=1 + idx,
                    paused=True,
                    paused_at_ms=10 * idx,
                    holding=False,
                    time_epoch=1 + idx,
                )
                code, resp = await task
                assert code == 200, resp
                StepAndReadResponse.model_validate(resp)
                assert resp["status"] == "ok"
                assert resp["readings"] == {}
                assert resp["time"]["to_ns"] == 10 * idx * MS
            assert src.read_snapshot_calls == []

            # 2. Same-incarnation reconnect with sample=None -> waiting (never promotes stale peer.sample to observed)
            # Populate peer.sample at 20ms, disconnect & reconnect with same incarnation "e1" (arms _awaiting_live_sample)
            src.sink.on_samples({"Engine": ListSample("e1", 20 * MS, 2, [10.0, 1200.0])})
            engine_schema = [
                {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
                {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
            ]
            src.sink.on_peers([PeerInfo("Engine", "e1", False, engine_schema, virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS, connection_id=1)], [])
            src.sink.on_peers([PeerInfo("Engine", "e1", True, engine_schema, virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS, connection_id=1)], [])
            assert "Engine" in run.variables._awaiting_live_sample

            fake_run.time_commands.clear()
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            src.samples["Engine"] = None
            src.peer_settled["Engine"] = True
            t_wait = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {"instance": inst, "step_ms": 10, "read": {"rpm": "Engine.engine.speed"}},
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run, command="step", cmd_id=fake_run.time_commands[0]["id"], accepted=True, time_epoch=4, ms=10
            )
            src.time = TimeInfo(30 * MS, True, True, False, holding=False, time_epoch=4)
            _emit_state(fake_run, rev=4, paused=True, paused_at_ms=30, holding=False, time_epoch=4)
            cw, bw = await t_wait
            assert cw == 200, bw
            StepAndReadResponse.model_validate(bw)
            assert bw["status"] == "partial"
            assert bw["readings"]["rpm"]["status"] == "waiting"
            assert "value" not in bw["readings"]["rpm"]

            await fake_run.finish()

    asyncio.run(scenario())


def test_step_and_read_variable_ref_dual_format_dotted_peer_and_all_unknown_zero_rpc() -> None:
    """Tests mixed string + {peer, name} reads, dotted peer preservation, missing outcomes, and 0-RPC all-unknown."""

    async def scenario() -> None:
        sources: list[_StepSource] = []

        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=False, time_epoch=1
            )
            assert src.sink is not None
            dotted_schema = [
                {"name": "rpm", "type": "integer", "role": "output", "availability": "active"},
                {"name": "eng.temp", "type": "real", "role": "input", "min": -50.0, "max": 200.0},
            ]
            src.sink.on_peers([
                PeerInfo("ecu.left", "l1", True, dotted_schema, virtual_time=True, step_ns=10 * MS, sample_period_ns=10 * MS, connection_id=1),
            ], [])
            src.samples["ecu.left"] = ListSample("l1", 0, 1, [900, 20.0])
            src.peer_availability["ecu.left"] = {"rpm": "active"}
            src.peer_settled["ecu.left"] = True

            # 1. Mixed string + VariableRefInput with dotted peer & dotted variable name + write to dotted peer
            src.read_snapshot_calls.clear()
            fake_run.time_commands.clear()
            t_mix = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"ecu.left": {"eng.temp": 42.5}}, "targets": {"ecu.left": {"incarnation": "l1", "connection_id": 1}},
                        "read": {
                            "eng_rpm": "Engine.engine.speed",
                            "left_rpm": {"peer": "ecu.left", "name": "rpm"},
                            "left_temp": {"peer": "ecu.left", "name": "eng.temp"},
                            "miss_peer": {"peer": "ghost.ecu", "name": "sig"},
                            "miss_var": {"peer": "ecu.left", "name": "no_such"},
                        },
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd = fake_run.time_commands[0]
            _emit_command(fake_run, command="step", cmd_id=cmd["id"], accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(10 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 10 * MS, 2, [25.0, 1400.0])
            src.samples["ecu.left"] = ListSample("l1", 10 * MS, 2, [1100, 42.5])
            src.operations[1] = OperationInfo(
                seq=1,
                done=True,
                targets=[TargetInfo(peer="ecu.left", status="applied", applied_at_ns=0, applied_writes=1)],
            )
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=10, holding=False, time_epoch=2)

            code, body = await t_mix
            assert code == 200, body
            StepAndReadResponse.model_validate(body)
            assert body["status"] == "partial"
            assert body["all_writes_applied"] is True
            assert body["writes"]["ecu.left"]["eng.temp"]["status"] == "applied"
            assert body["readings"]["eng_rpm"]["status"] == "observed"
            assert body["readings"]["eng_rpm"]["value"] == 1400.0
            assert body["readings"]["left_rpm"]["status"] == "observed"
            assert body["readings"]["left_rpm"]["peer"] == "ecu.left"
            assert body["readings"]["left_rpm"]["name"] == "rpm"
            assert body["readings"]["left_rpm"]["value"] == 1100
            assert body["readings"]["left_rpm"]["changed"] is True
            assert body["readings"]["left_temp"]["status"] == "observed"
            assert body["readings"]["left_temp"]["peer"] == "ecu.left"
            assert body["readings"]["left_temp"]["name"] == "eng.temp"
            assert body["readings"]["left_temp"]["value"] == 42.5
            assert body["readings"]["miss_peer"] == {
                "status": "missing",
                "peer": "ghost.ecu",
                "name": "sig",
                "reason": "unknown-participant",
            }
            assert body["readings"]["miss_var"] == {
                "status": "missing",
                "peer": "ecu.left",
                "name": "no_such",
                "reason": "unknown-variable",
            }
            assert src.read_snapshot_calls == [
                (["Engine", "ecu.left"], False),
                (["Engine", "ecu.left"], True),
            ]

            # 2. All-unknown VariableRefInput reads (unknown peer + unknown var on dotted peer) issue ZERO GetSnapshot RPCs
            src.read_snapshot_calls.clear()
            fake_run.time_commands.clear()
            t_zero = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "read": {
                            "u_peer": {"peer": "ghost.ecu", "name": "rpm"},
                            "u_var": {"peer": "ecu.left", "name": "no_such"},
                        },
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd2 = fake_run.time_commands[0]
            _emit_command(fake_run, command="step", cmd_id=cmd2["id"], accepted=True, time_epoch=3, ms=10)
            src.time = TimeInfo(20 * MS, True, True, False, holding=False, time_epoch=3)
            _emit_state(fake_run, rev=3, paused=True, paused_at_ms=20, holding=False, time_epoch=3)
            c0, b0 = await t_zero
            assert c0 == 200, b0
            StepAndReadResponse.model_validate(b0)
            assert b0["status"] == "partial"
            assert b0["readings"]["u_peer"]["status"] == "missing"
            assert b0["readings"]["u_var"]["status"] == "missing"
            assert src.read_snapshot_calls == []

            await fake_run.finish()

    asyncio.run(scenario())



@pytest.mark.parametrize("parameter", [False, True])
def test_reset_uses_run_wide_parameter_history(parameter: bool) -> None:
    """A different tab can replay ordinary input runs, but cannot silently drop initial parameters."""
    async def scenario() -> None:
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append(sources)) as env:
            engine = PeerInfo("Controller", "c1", True, [
                {"name": "gain", "type": "integer", "role": "parameter"},
            ], virtual_time=True, connection_id=1)
            run_id, inst, old, src = await _setup_paused_run(env, sources, extra_peers=[engine])
            target = {"instance": inst, "run_id": run_id}
            writes = {"Controller": {"gain": 42}} if parameter else {"Engine": {"engine.throttle": 25}}
            write_targets = {"Controller": {"incarnation": "c1", "connection_id": 1}} if parameter else {"Engine": {"incarnation": "e1", "connection_id": 1}}
            code, receipt = await env.client.post("api/write", {**target, "writes": writes, "targets": write_targets})
            assert code == 200 and receipt["all_queued"], receipt
            # A new participant with parameters unrelated to the edited input must not block reset.
            src.sink.on_peers([PeerInfo("Other", "o1", True, engine.variables, virtual_time=True, connection_id=1)], [])
            await old.finish()
            request = {"file": "simulation.yaml", "if_current": target}
            code, response = await env.client.post("api/run", {**request, "reset_from_current": True})
            if parameter:
                assert code == 409 and response["error"]["code"] == "reset-parameters-unavailable", response
                assert len(env.runtime.runs) == 1
                code, response = await env.client.post("api/run", request)
            assert code == 200, response
            await env.runtime.runs[-1].finish()

    asyncio.run(scenario())
