"""Focused tests for GUI retained inputs (`kept_inputs`), exact-once `unknown_writes`, and generation-separated recording."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from types import SimpleNamespace
from typing import Any

import pytest
import yaml
from conftest import CONFIGS
from fake_runtime import in_process_gui
from test_peer_transitions import _WATCHDOG, _SpySink, _attach_source, _peer_update
from test_step_coordinator import _StepSource, _emit_command, _emit_state, _setup_paused_run, _wait_for

from pydantic import ValidationError
from vehicle_sil_gui import control
from vehicle_sil_gui.contracts import RecordingResponse
from vehicle_sil_gui.recording import MAX_OPEN, MAX_WRITES, Recording
from vehicle_sil_gui.run_state import build_recording_payload
from vehicle_sil_gui.source import ListSample, OperationInfo, PeerInfo, SourceError, TargetInfo, TimeInfo
from vehicle_sil_gui.variables import Limits, Rejected, Variables

MS = 1_000_000


def _append_source(sources: list[_StepSource]) -> _StepSource:
    src = _StepSource()
    sources.append(src)
    return src


def _schema_peer(
    name: str = "Engine",
    inc: str = "e1",
    conn: int = 1,
    *,
    connected: bool = True,
    variables: list[dict[str, Any]] | None = None,
    schema_included: bool = True,
) -> PeerInfo:
    if variables is None:
        variables = [
            {"name": "demand", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
            {"name": "gain", "type": "integer", "role": "parameter", "min": 0, "max": 10},
            {
                "name": "mode",
                "type": "enum",
                "role": "input",
                "enum": [("off", 0), ("on", 1)],
            },
            {"name": "enabled", "type": "bool", "role": "input"},
            {"name": "speed", "type": "real", "role": "output"},
        ]
    return PeerInfo(
        name,
        inc,
        connected,
        variables,
        virtual_time=True,
        step_ns=10 * MS,
        sample_period_ns=10 * MS,
        connection_id=conn,
        has_agent=True,
        schema_included=schema_included,
    )


class _ScriptedWriteSource:
    """Minimal controllable Source for deterministic Variables.write() and on_operations() tests."""

    def __init__(self) -> None:
        self.sink: Variables | None = None
        self.next_seq = 0
        self.initial_targets: dict[int, list[TargetInfo]] = {}
        self.wait_results: dict[int, OperationInfo | SourceError | None] = {}
        self.write_error: SourceError | None = None
        self.write_gate: asyncio.Event | None = None
        self.write_entered: asyncio.Event | None = None
        self.push_on_write = False
        self.on_before_return_seq: Any = None
        self.closed = False

    def start(self, sink) -> None:
        self.sink = sink

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True):
        raise SourceError("unavailable", "not used")

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        return None

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        res = self.wait_results.get(seq)
        if isinstance(res, SourceError):
            raise res
        return res

    async def write(
        self,
        writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_s: float,
        *,
        targets: Mapping[str, tuple[str, int]],
    ) -> int:
        if self.write_entered is not None:
            self.write_entered.set()
        if self.write_gate is not None:
            await self.write_gate.wait()
        if self.write_error is not None:
            raise self.write_error
        self.next_seq += 1
        seq = self.next_seq
        peer_list = list(dict.fromkeys(w[0] for w in writes))
        op_targets = self.initial_targets.get(seq, [TargetInfo(peer=p, status="sent") for p in peer_list])
        if self.push_on_write and self.sink is not None:
            done = all(t.status in ("applied", "late", "rejected", "cancelled", "invalid", "busy", "unknown") for t in op_targets)
            self.sink.on_operations([OperationInfo(seq=seq, done=done, targets=op_targets)])
        if self.on_before_return_seq is not None:
            self.on_before_return_seq(seq)
        return seq

    async def close(self) -> None:
        self.closed = True


def test_kept_inputs_canonical_and_normal_control() -> None:
    """Canonical lifecycle: 40 applied at 1010 ms, 50 queued then cancelled, direct SDK 60 -> kept=50, yaml=40.

    Control: when 50 is also applied at 1020 ms, yaml records both 40 and 50.
    """

    async def main() -> None:
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            run_id, inst, _fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=1000, holding=False, time_epoch=1
            )
            assert src.sink is not None

            # Before any write: kept_inputs must be omitted (never null).
            code, empty_rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(empty_rec)
            assert "kept_inputs" not in empty_rec["recording"]

            # 1) Write 40 and apply at 1010 ms.
            code, w1 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 40}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200 and w1["operation"] == 1
            src.sink.on_operations(
                [
                    OperationInfo(
                        seq=1,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=1)],
                    )
                ]
            )

            # 2) Write 50, queued, then cancelled before apply (e.g. ECU stopped).
            code, w2 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 50}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200 and w2["operation"] == 2
            src.sink.on_operations(
                [
                    OperationInfo(
                        seq=2,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="cancelled", reason="peer stopped")],
                    )
                ]
            )

            # 3) Direct SDK write 60 (never went through Variables.write()): must NOT enter kept_inputs or yaml.
            src.sink.on_operations(
                [
                    OperationInfo(
                        seq=3,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1020 * MS, applied_writes=1)],
                    )
                ]
            )

            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            summary = rec["recording"]
            assert summary["kept_inputs"] == {
                "Engine": {
                    "engine.throttle": {
                        "value": 50.0,
                        "seq": 2,
                        "incarnation": "e1",
                        "connection_id": 1,
                    }
                }
            }
            doc = yaml.safe_load(summary["yaml"])
            assert doc["steps"] == [{"at_ms": 1010, "set": {"Engine.engine.throttle": 40.0}}]

        # Normal control: 40 applied at 1010 ms, 50 also applied at 1020 ms -> yaml has both.
        sources_ctrl: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources_ctrl)) as env:
            run_id, inst, _fake_run, src = await _setup_paused_run(
                env, sources_ctrl, paused_at_ms=1000, holding=False, time_epoch=1
            )
            assert src.sink is not None
            for expected_seq, val, apply_ms in ((1, 40, 1010), (2, 50, 1020)):
                code, reply = await env.client.post(
                    "api/write",
                    {
                        "instance": inst,
                        "run_id": run_id,
                        "writes": {"Engine": {"engine.throttle": val}},
                        "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
                assert code == 200 and reply["operation"] == expected_seq
                src.sink.on_operations(
                    [
                        OperationInfo(
                            seq=expected_seq,
                            done=True,
                            targets=[
                                TargetInfo(
                                    peer="Engine",
                                    status="applied",
                                    applied_at_ns=apply_ms * MS,
                                    applied_writes=1,
                                )
                            ],
                        )
                    ]
                )
            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            assert rec["recording"]["kept_inputs"]["Engine"]["engine.throttle"]["value"] == 50.0
            doc = yaml.safe_load(rec["recording"]["yaml"])
            assert doc["steps"] == [
                {"at_ms": 1010, "set": {"Engine.engine.throttle": 40.0}},
                {"after_ms": 10, "set": {"Engine.engine.throttle": 50.0}},
            ]

    asyncio.run(main())


def test_kept_inputs_admission_rules_ordering_partial_and_closing_race() -> None:
    """Only admitted target states commit; sent and non-admitted terminal states never commit; ordering is monotonic."""

    async def main() -> None:
        source = _ScriptedWriteSource()
        v = Variables("1", lambda _msgs: None)
        v.connect(source)
        v.on_peers([_schema_peer("Engine", "e1", 1), _schema_peer("Body", "b1", 2)], [])
        v.on_synced()

        # 1) Non-admitted terminal states (invalid, late reject, rejected, busy, unknown) never commit.
        for idx, terminal in enumerate(("invalid", "late", "rejected", "busy", "unknown"), start=1):
            source.wait_results[idx] = OperationInfo(
                seq=idx,
                done=True,
                targets=[TargetInfo(peer="Engine", status=terminal)],
            )
            seq = await v.write(
                [("Engine", "demand", float(idx))],
                None,
                "reject",
                targets={"Engine": ("e1", 1)},
            )
            assert seq == idx
            assert v.kept_inputs_snapshot() == {}
            assert idx not in v._pending_kept

        # 2) `sent` alone does not commit; wait_queued 504 leaves Engine pending, sibling Body queued commits.
        source.push_on_write = True
        source.initial_targets[6] = [
            TargetInfo(peer="Engine", status="sent"),
            TargetInfo(peer="Body", status="queued"),
        ]
        source.wait_results[6] = SourceError("timeout", "wait_queued timed out")
        with pytest.raises(Rejected) as exc_504:
            await v.write(
                [("Engine", "demand", 25.0), ("Body", "demand", 15.0)],
                None,
                "reject",
                targets={"Engine": ("e1", 1), "Body": ("b1", 2)},
            )
        assert exc_504.value.status == 504
        assert v.kept_inputs_snapshot() == {
            "Body": {"demand": {"value": 15.0, "seq": 6, "incarnation": "b1", "connection_id": 2}}
        }
        assert "Engine" in v._pending_kept[6]

        # 3) Partial multi-target: Engine queued, Body invalid -> Engine commits (seq=7), Body keeps 15.0 (seq=6).
        source.initial_targets[7] = [
            TargetInfo(peer="Engine", status="queued"),
            TargetInfo(peer="Body", status="invalid"),
        ]
        source.wait_results[7] = OperationInfo(seq=7, done=False, targets=source.initial_targets[7])
        seq7 = await v.write(
            [("Engine", "demand", 30.0), ("Body", "demand", 99.0)],
            None,
            "reject",
            targets={"Engine": ("e1", 1), "Body": ("b1", 2)},
        )
        assert seq7 == 7
        assert v.kept_inputs_snapshot()["Engine"]["demand"] == {
            "value": 30.0,
            "seq": 7,
            "incarnation": "e1",
            "connection_id": 1,
        }
        assert v.kept_inputs_snapshot()["Body"]["demand"]["value"] == 15.0

        # 4) Out-of-order delayed notification for seq=6 (lower seq) must NOT overwrite seq=7 (30.0).
        v.on_operations(
            [
                OperationInfo(
                    seq=6,
                    done=True,
                    targets=[
                        TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS, late=True, applied_writes=1),
                        TargetInfo(peer="Body", status="applied", applied_at_ns=10 * MS, applied_writes=1),
                    ],
                )
            ]
        )
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 30.0
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["seq"] == 7
        assert 6 not in v._pending_kept

        # 5) late="apply" reaching applied directly from sent commits; intra-batch write_order winner wins.
        source.push_on_write = False
        source.wait_results[8] = OperationInfo(
            seq=8,
            done=True,
            targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=20 * MS, late=True, applied_writes=2)],
        )
        seq8 = await v.write(
            [("Engine", "demand", 41.0), ("Engine", "demand", 42.0)],
            10 * MS,
            "apply",
            targets={"Engine": ("e1", 1)},
        )
        assert seq8 == 8
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 42.0

        # 6) `disconnected` target state also commits.
        source.wait_results[9] = OperationInfo(
            seq=9,
            done=False,
            targets=[TargetInfo(peer="Body", status="disconnected")],
        )
        await v.write([("Body", "demand", 55.0)], None, "reject", targets={"Body": ("b1", 2)})
        assert v.kept_inputs_snapshot()["Body"]["demand"]["value"] == 55.0

        # 7) Unresolved `sent` entry is cleared on _finalize_close() without committing; committed entries survive.
        source.wait_results[10] = SourceError("timeout", "stuck in sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 88.0)], None, "reject", targets={"Engine": ("e1", 1)})
        assert 10 in v._pending_kept
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 42.0
        await v.close()
        assert v._pending_kept == {}
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 42.0

        # 8) Closing-race: target already `queued` in operations[seq] when _closing flips before write() returns.
        src_race = _ScriptedWriteSource()
        v_race = Variables("2", lambda _msgs: None)
        v_race.connect(src_race)
        v_race.on_peers([_schema_peer("Engine", "e1", 1), _schema_peer("Body", "b1", 2)], [])
        v_race.on_synced()
        src_race.push_on_write = True
        src_race.initial_targets[1] = [
            TargetInfo(peer="Engine", status="queued"),
            TargetInfo(peer="Body", status="sent"),
        ]
        src_race.on_before_return_seq = lambda _s: setattr(v_race, "_closing", True)
        seq_race = await v_race.write(
            [("Engine", "demand", 77.0), ("Body", "demand", 66.0)],
            None,
            "reject",
            targets={"Engine": ("e1", 1), "Body": ("b1", 2)},
        )
        assert seq_race == 1
        # Engine was already `queued` before build_closed_write_operation -> committed; Body was `sent` -> dropped.
        assert v_race.kept_inputs_snapshot() == {
            "Engine": {"demand": {"value": 77.0, "seq": 1, "incarnation": "e1", "connection_id": 1}}
        }
        assert v_race._pending_kept == {}

    asyncio.run(main())


def test_kept_inputs_survives_limits_eviction_and_unavailable_recording() -> None:
    """kept_inputs is independent of Limits.operations=256, Recording MAX_OPEN/MAX_WRITES, and available=False."""

    async def main() -> None:
        source = _ScriptedWriteSource()
        v = Variables("3", lambda _msgs: None, limits=Limits(operations=4))
        v.connect(source)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        # Submit GUI write seq=1 stuck in `sent`, then flood open operations so seq=1 is genuinely evicted from v.operations.
        source.wait_results[1] = SourceError("timeout", "still sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 33.0)], None, "reject", targets={"Engine": ("e1", 1)})
        assert 1 in v._pending_kept

        v.on_operations(
            [
                OperationInfo(seq=s, done=False, targets=[TargetInfo(peer="Engine", status="queued")])
                for s in range(2, 12)
            ]
        )
        assert 1 not in v.operations
        assert 1 in v._forgotten_open
        assert v._forgotten_max >= 1

        # Late applied notification for evicted seq=1 STILL commits into kept_inputs.
        v.on_operations(
            [OperationInfo(seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=500 * MS)])]
        )
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 33.0
        assert 1 not in v._pending_kept

        # Recording hitting MAX_OPEN=512 and MAX_WRITES=2000 does not affect kept_inputs on payload.
        rec = Recording()
        for i in range(1, MAX_OPEN + 5):
            rec.wrote(i, [("Engine", "demand", float(i % 100))], None)
        for i in range(1, MAX_WRITES + 5):
            rec._keep(i, (i, i, 0), "Engine", "demand", float(i % 100))
        assert rec.omitted == 4
        payload = build_recording_payload(
            run_id="3",
            file="sim.yaml",
            state="running",
            peers=v.peers,
            recording=rec,
            ended_sim_ms=None,
            kept_inputs=v.kept_inputs_snapshot(),
        )
        RecordingResponse.model_validate(payload)
        assert payload["recording"]["kept_inputs"]["Engine"]["demand"]["value"] == 33.0

        # Recording.available=False (e.g. handed-over scenario) still exposes kept_inputs.
        unavail = Recording(available=False, reason="this run plays a scenario: its writes are the scenario's own")
        payload_unavail = build_recording_payload(
            run_id="3",
            file="sim.yaml",
            state="running",
            peers=v.peers,
            recording=unavail,
            ended_sim_ms=None,
            kept_inputs=v.kept_inputs_snapshot(),
        )
        RecordingResponse.model_validate(payload_unavail)
        assert payload_unavail["recording"]["available"] is False
        assert payload_unavail["recording"]["yaml"] is None
        assert payload_unavail["recording"]["kept_inputs"]["Engine"]["demand"]["value"] == 33.0

        # Handed-over scenario through HTTP API also exposes kept_inputs on GET /api/recording.
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            st, started = await env.client.post(
                "api/run",
                {"file": "simulation.yaml", "scenario": "scenarios/throttle.yaml", "after_scenario": "pause"},
            )
            assert st == 200, started
            run_id, inst = started["run_id"], started["instance"]
            fake_run = env.runtime.runs[-1]
            await fake_run.started.wait()
            fake_run.emit("control_server", address="127.0.0.1:50061", tls=False, credentials=True)
            src = sources[-1]
            assert src.sink is not None
            src.sink.on_peers([_schema_peer("Engine", "e1", 1)], [])
            src.sink.on_time(TimeInfo(100 * MS, True, True, False, holding=False, time_epoch=1))
            src.sink.on_synced()
            _emit_state(
                fake_run,
                rev=1,
                paused=True,
                paused_at_ms=100,
                holding=False,
                time_epoch=1,
                scenario=True,
                handed_over=True,
                write_ok=True,
            )
            code, _ = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"demand": 65.0}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200
            code, rec_http = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec_http)
            assert rec_http["recording"]["available"] is False
            assert rec_http["recording"]["kept_inputs"]["Engine"]["demand"]["value"] == 65.0

    asyncio.run(main())


def test_kept_inputs_peer_stop_restart_and_schema_pruning() -> None:
    """Disconnect/removal preserves kept_inputs; restart schema prunes incompatible entries and keeps compatible ones."""

    async def main() -> None:
        source = _ScriptedWriteSource()
        v = Variables("4", lambda _msgs: None)
        v.connect(source)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        source.wait_results[1] = OperationInfo(
            seq=1,
            done=False,
            targets=[TargetInfo(peer="Engine", status="queued")],
        )
        await v.write(
            [
                ("Engine", "demand", 50.0),
                ("Engine", "gain", 5),
                ("Engine", "mode", "on"),
                ("Engine", "enabled", True),
            ],
            None,
            "reject",
            targets={"Engine": ("e1", 1)},
        )
        assert set(v.kept_inputs_snapshot()["Engine"]) == {"demand", "gain", "mode", "enabled"}

        # Stop / disconnect / placeholder / removal MUST preserve kept_inputs.
        v.on_peers([_schema_peer("Engine", "e1", 1, connected=False, schema_included=False)], [])
        v.on_peers([PeerInfo("Engine", "", False, [], connection_id=0, has_agent=False)], [])
        v.on_peers([], ["Engine"])
        assert set(v.kept_inputs_snapshot()["Engine"]) == {"demand", "gain", "mode", "enabled"}

        # Restart with compatible schema -> all 4 preserved.
        v.on_peers([_schema_peer("Engine", "e2", 2)], [])
        assert set(v.kept_inputs_snapshot()["Engine"]) == {"demand", "gain", "mode", "enabled"}

        # Queue a pending write on e2 (demand=80.0), then restart to e3 with incompatible schema changes:
        # - demand: range tightened to [0, 40] -> 50.0 pruned AND late pending 80.0 rejected!
        # - gain: role changed parameter -> input -> pruned!
        # - mode: enum renumbered ({off: 1, on: 0}) -> pruned!
        # - enabled: kept unchanged -> preserved!
        source.wait_results[2] = SourceError("timeout", "stuck sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 80.0)], None, "reject", targets={"Engine": ("e2", 2)})
        assert 2 in v._pending_kept

        v.on_peers(
            [
                _schema_peer(
                    "Engine",
                    "e3",
                    3,
                    variables=[
                        {"name": "demand", "type": "real", "role": "input", "min": 0.0, "max": 40.0},
                        {"name": "gain", "type": "integer", "role": "input", "min": 0, "max": 10},
                        {"name": "mode", "type": "enum", "role": "input", "enum": [("off", 1), ("on", 0)]},
                        {"name": "enabled", "type": "bool", "role": "input"},
                    ],
                )
            ],
            [],
        )
        assert list(v.kept_inputs_snapshot()["Engine"]) == ["enabled"]

        # Late admission for seq=2 (demand=80.0) must NOT commit because live e3 schema has max=40.0.
        v.on_operations([OperationInfo(seq=2, done=True, targets=[TargetInfo(peer="Engine", status="cancelled")])])
        assert list(v.kept_inputs_snapshot()["Engine"]) == ["enabled"]

        # Same-incarnation schema update changing `enabled` to output prunes it and omits empty peer dict.
        v.on_peers(
            [
                _schema_peer(
                    "Engine",
                    "e3",
                    3,
                    variables=[{"name": "enabled", "type": "bool", "role": "output"}],
                )
            ],
            [],
        )
        assert v.kept_inputs_snapshot() == {}

    asyncio.run(main())


def test_step_and_read_kept_inputs_and_exact_once_unknown_writes(control_env) -> None:
    """step-and-read retains admitted writes on later step failure and counts unknown_writes exactly once post-dispatch."""

    async def main() -> None:
        # 1) step-and-read: write admitted, step command refused -> kept_inputs retains admitted write, unknown_writes == 0.
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=0, holding=True, time_epoch=1
            )
            req_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 45}},
                        "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            _emit_command(
                fake_run,
                command="step",
                cmd_id=fake_run.time_commands[0]["id"],
                accepted=False,
                reason="refused-for-test",
            )
            code, err = await req_task
            assert code == 409, err
            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            assert rec["recording"]["kept_inputs"]["Engine"]["engine.throttle"]["value"] == 45.0
            assert "unrecorded_unknown" not in rec["recording"]

            # 2) step-and-read cancelled mid-WriteBound (by stop_requested) -> unknown_writes incremented ONCE.
            src.write_entered = asyncio.Event()
            src.write_gate = asyncio.Event()
            cancel_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 55}},
                        "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
            )
            await src.write_entered.wait()
            sc, _ = await env.client.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
            assert sc == 200
            code, _ = await cancel_task
            assert code == 409
            src.write_gate.set()
            code, rec2 = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec2)
            assert rec2["recording"]["unrecorded_unknown"] == 1

        # 3) GrpcSource pre-WriteBound vs post-WriteBound error & cancellation boundaries.
        lib = control.load()
        unknown_calls = 0

        def on_unknown() -> None:
            nonlocal unknown_calls
            unknown_calls += 1

        grpc_src = control.GrpcSource(lib, "127.0.0.1:1", None)
        v = Variables("5", lambda _msgs: None)
        v.source = grpc_src
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        # Pre-dispatch Ping timeout/unavailable -> 0 unknown_writes.
        async def ping_timeout(method, request, timeout_s, **kwargs):
            raise SourceError("timeout", "DEADLINE_EXCEEDED: ping timed out")

        grpc_src._unary = ping_timeout  # type: ignore[method-assign]
        with pytest.raises(Rejected) as e_ping_to:
            await v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        assert (e_ping_to.value.status, e_ping_to.value.code) == (504, "write-timeout")
        assert unknown_calls == 0

        async def ping_unavail(method, request, timeout_s, **kwargs):
            raise SourceError("unavailable", "UNAVAILABLE: ping failed")

        grpc_src._unary = ping_unavail  # type: ignore[method-assign]
        with pytest.raises(Rejected) as e_ping_un:
            await v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        assert (e_ping_un.value.status, e_ping_un.value.code) == (502, "write-failed")
        assert unknown_calls == 0

        # Pre-WriteBound cancellation during Ping -> 0 unknown_writes.
        ping_started = asyncio.Event()
        ping_gate = asyncio.Event()

        async def ping_blocking(method, request, timeout_s, **kwargs):
            ping_started.set()
            await ping_gate.wait()
            return SimpleNamespace(features=("bound-write-v1",))

        grpc_src._unary = ping_blocking  # type: ignore[method-assign]
        ping_task = asyncio.create_task(
            v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        )
        await ping_started.wait()
        ping_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await ping_task
        assert unknown_calls == 0

        # Post-dispatch WriteBound timeout -> unknown_writes == 1; refused / unsupported -> +0.
        grpc_src._bound_write_verified = True

        async def write_bound_timeout(method, request, timeout_s, *, on_dispatched=None, **kwargs):
            if on_dispatched is not None:
                on_dispatched()
            raise SourceError("timeout", "DEADLINE_EXCEEDED: WriteBound timed out")

        grpc_src._unary = write_bound_timeout  # type: ignore[method-assign]
        with pytest.raises(Rejected) as e_wb_to:
            await v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        assert (e_wb_to.value.status, e_wb_to.value.code) == (504, "write-timeout")
        assert unknown_calls == 1

        for err_kind, expected_status, expected_code in (
            ("refused", 400, "write-refused"),
            ("unsupported-server", 409, "launcher-unsupported"),
        ):
            async def write_bound_err(method, request, timeout_s, *, on_dispatched=None, _k=err_kind, **kwargs):
                if on_dispatched is not None:
                    on_dispatched()
                raise SourceError(_k, "server refused")

            grpc_src._unary = write_bound_err  # type: ignore[method-assign]
            with pytest.raises(Rejected) as e_ref:
                await v.write(
                    [("Engine", "demand", 10.0)],
                    None,
                    "reject",
                    targets={"Engine": ("e1", 1)},
                    on_unknown_write=on_unknown,
                )
            assert (e_ref.value.status, e_ref.value.code) == (expected_status, expected_code)
            assert unknown_calls == 1

        # Post-dispatch WriteBound cancellation -> unknown_writes == 2 (exact once).
        wb_started = asyncio.Event()
        wb_gate = asyncio.Event()

        async def write_bound_blocking(method, request, timeout_s, *, on_dispatched=None, **kwargs):
            if on_dispatched is not None:
                on_dispatched()
            wb_started.set()
            await wb_gate.wait()

        grpc_src._unary = write_bound_blocking  # type: ignore[method-assign]
        wb_task = asyncio.create_task(
            v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        )
        await wb_started.wait()
        wb_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await wb_task
        assert unknown_calls == 2

        # Closed GrpcSource before dispatch -> 502 write-failed, 0 additional unknown_writes.
        await grpc_src.close()
        v._closed = False
        v.source = grpc_src
        with pytest.raises(Rejected) as e_closed:
            await v.write(
                [("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)}, on_unknown_write=on_unknown
            )
        assert (e_closed.value.status, e_closed.value.code) == (502, "write-failed")
        assert unknown_calls == 2

    asyncio.run(main())


def test_peer_generation_tracking_and_coalesced_transitions(control_env) -> None:
    """Monotonic per-peer generation survives reconnects/placeholders and tracks coalesced restarts."""

    async def main() -> None:
        v = Variables("10", lambda _msgs: None)

        # Initial peers get gen=1.
        v.on_peers([_schema_peer("Engine", "e1", 1), _schema_peer("Body", "b1", 1)], [])
        v.on_synced()
        assert v.peer_generation("Engine", "e1") == 1
        assert v.peer_generation("Body", "b1") == 1

        # Empty-incarnation placeholder, same-incarnation reconnect, simulation_state update, and on_lost -> on_synced
        # must NOT increment peer generation.
        v.on_peers([PeerInfo("Engine", "", False, [], connection_id=0, has_agent=False)], [])
        v.on_peers([_schema_peer("Engine", "e1", 2)], [])
        v.on_peers(
            [
                PeerInfo(
                    "Engine",
                    "e1",
                    True,
                    [],
                    simulation_state="Paused",
                    connection_id=2,
                    has_agent=True,
                    schema_included=False,
                )
            ],
            [],
        )
        v.on_lost("transient disconnect", False)
        v.on_peers([_schema_peer("Engine", "e1", 3), _schema_peer("Body", "b1", 2)], [])
        v.on_synced()
        assert v.peer_generation("Engine", "e1") == 1

        # Direct replacement increments gen_seq.
        v.on_peers([_schema_peer("Engine", "e2", 4)], [])
        assert v.peer_generation("Engine", "e2") == 2

        # Remove then re-add with new incarnation increments gen_seq.
        v.on_peers([], ["Engine"])
        v.on_peers([_schema_peer("Engine", "e3", 5)], [])
        assert v.peer_generation("Engine", "e3") == 3
        await v.close()

        # Coalesced schema_included=False transitions through GrpcSource._follow + _take (A1 -> B2 -> A3).
        lib = control.load()
        pb = lib.pb
        v_coal = Variables("11", lambda _msgs: None)
        sink = _SpySink(v_coal)
        src = _attach_source(lib, sink)
        try:
            src._follow(
                [
                    _peer_update(pb, "Engine", "A", 1),
                    pb.Update(initial_done=True),
                    _peer_update(pb, "Engine", "B", 2),
                    _peer_update(pb, "Engine", "A", 3),
                ],
                _WATCHDOG,
            )
            src._take()
            assert v_coal.peer_generation("Engine", "A") == 3
        finally:
            await v_coal.close()
            src._channel.close()

    asyncio.run(main())


def test_generation_separated_recording_same_ms_and_enum_fidelity() -> None:
    """Writes across peer restarts never collide at identical applied_at_ms and preserve write-time enum metadata."""

    async def main() -> None:
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env,
                sources,
                paused_at_ms=1000,
                holding=False,
                time_epoch=1,
            )
            assert src.sink is not None
            # Equip Engine gen 1 (`e1`) with throttle (real), mode (enum {off: 0, on: 1}), and code (integer).
            gen1_vars = [
                {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
                {"name": "engine.mode", "type": "enum", "role": "input", "enum": [("off", 0), ("on", 1)]},
                {"name": "engine.code", "type": "integer", "role": "input", "min": 0, "max": 10},
                {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
            ]
            src.sink.on_peers([_schema_peer("Engine", "e1", 1, variables=gen1_vars)], [])
            src.samples["Engine"] = ListSample("e1", 1000 * MS, 1, [0.0, 0, 0, 800.0])

            # Gen 1 write via POST /api/write applied at 1010 ms: throttle=24, mode=1 ("on"), code=1 (int).
            code, w1 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 24, "engine.mode": 1, "engine.code": 1}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200 and w1["operation"] == 1
            src.sink.on_operations(
                [
                    OperationInfo(
                        seq=1,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=3)],
                    )
                ]
            )

            # Restart Engine to Gen 2 (`e2`, conn=2): renumber mode ({off: 1, on: 0}) and turn code into enum!
            gen2_vars = [
                {"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0},
                {"name": "engine.mode", "type": "enum", "role": "input", "enum": [("off", 1), ("on", 0)]},
                {"name": "engine.code", "type": "enum", "role": "input", "enum": [("idle", 0), ("active", 1)]},
                {"name": "engine.speed", "type": "real", "role": "output", "availability": "active"},
            ]
            src.sink.on_peers([_schema_peer("Engine", "e2", 2, variables=gen2_vars)], [])
            src.samples["Engine"] = ListSample("e2", 1000 * MS, 1, [0.0, 0, 0, 800.0])

            # Gen 2 write via POST /api/runs/{run_id}/step-and-read applied at the SAME 1010 ms:
            # throttle=35, mode=1 ("off" in gen 2!), code="active".
            step_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 35, "engine.mode": 1, "engine.code": "active"}},
                        "targets": {"Engine": {"incarnation": "e2", "connection_id": 2}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd_id = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="step", cmd_id=cmd_id, accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(1010 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e2", 1010 * MS, 2, [35.0, 1, 1, 1150.0])
            src.operations[2] = OperationInfo(
                seq=2,
                done=True,
                targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=3)],
            )
            src.sink.on_operations([src.operations[2]])
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=1010, holding=False, time_epoch=2)
            step_code, step_body = await step_task
            assert step_code == 200, step_body

            # Drop engine.mode in a Gen 3 schema (without applying any Gen 3 write) to verify old-gen fidelity even
            # after the variable disappears from live peer schemas.
            src.sink.on_peers(
                [
                    _schema_peer(
                        "Engine",
                        "e3",
                        3,
                        variables=[{"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0}],
                    )
                ],
                [],
            )

            # Mark ended_sim_ms so only the last segment receives finalized end_ms.
            assert env.server.runs.current is not None
            env.server.runs.current.session.ended_sim_ms = 2000

            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            summary = rec["recording"]
            assert summary["yaml"] is None
            assert summary["reason"] == (
                "writes were applied across multiple peer launch generations: "
                "save each generation separately from segments"
            )
            assert summary["writes"] == 6
            assert summary["steps"] == 2
            assert summary["omitted"] == 0
            assert summary["end_ms"] == 2000
            segments = summary["segments"]
            assert len(segments) == 2

            seg0, seg1 = segments
            assert seg0["index"] == 0
            assert seg0["peers"] == {"Engine": {"generation": 1, "incarnation": "e1"}}
            assert seg0["end_ms"] is None
            doc0 = yaml.safe_load(seg0["yaml"])
            assert doc0["vehicle_sil_scenario"] == 2
            assert doc0["steps"] == [
                {
                    "at_ms": 1010,
                    "set": {
                        "Engine.engine.throttle": 24.0,
                        "Engine.engine.mode": "on",
                        "Engine.engine.code": 1,
                    },
                }
            ]

            assert seg1["index"] == 1
            assert seg1["peers"] == {"Engine": {"generation": 2, "incarnation": "e2"}}
            assert seg1["end_ms"] == 2000
            doc1 = yaml.safe_load(seg1["yaml"])
            assert doc1["vehicle_sil_scenario"] == 2
            assert doc1["end_ms"] == 2000
            assert doc1["steps"] == [
                {
                    "at_ms": 1010,
                    "set": {
                        "Engine.engine.throttle": 35.0,
                        "Engine.engine.mode": "off",
                        "Engine.engine.code": "active",
                    },
                }
            ]

    asyncio.run(main())


def test_single_generation_with_cancelled_gen2_write_and_legacy_contract() -> None:
    """Cancelled gen-2 write preserves single top-level yaml; legacy Recording omits segments and OmitOnly rejects null."""

    async def main() -> None:
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            run_id, inst, _fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=1000, holding=False, time_epoch=1
            )
            assert src.sink is not None

            # Gen 1 write applied at 1010 ms.
            code, _ = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 40}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200
            src.sink.on_operations(
                [
                    OperationInfo(
                        seq=1,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=1)],
                    )
                ]
            )

            # Restart Engine to Gen 2, queue 50, then cancel before apply -> still only 1 applied generation.
            src.sink.on_peers(
                [
                    _schema_peer(
                        "Engine",
                        "e2",
                        2,
                        variables=[{"name": "engine.throttle", "type": "real", "role": "input", "min": 0.0, "max": 100.0}],
                    )
                ],
                [],
            )
            code, _ = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 50}},
                    "targets": {"Engine": {"incarnation": "e2", "connection_id": 2}},
                },
            )
            assert code == 200
            src.sink.on_operations(
                [OperationInfo(seq=2, done=True, targets=[TargetInfo(peer="Engine", status="cancelled")])]
            )

            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            summary = rec["recording"]
            assert summary["yaml"] is not None
            assert summary["reason"] is None
            assert len(summary["segments"]) == 1
            assert summary["yaml"] == summary["segments"][0]["yaml"]
            assert summary["kept_inputs"]["Engine"]["engine.throttle"] == {
                "value": 50.0,
                "seq": 2,
                "incarnation": "e2",
                "connection_id": 2,
            }

        # Legacy untagged Recording omits `segments`, and OmitOnly rejects explicit None for `kept_inputs` / `segments`.
        legacy = Recording()
        legacy.wrote(
            1,
            [("Engine", "demand", 12.5)],
            {"seq": 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 500}}},
        )
        legacy_resp = {"recording": legacy.to_json("9", "sim.yaml", "ended", {}, end_ms=1000)}
        RecordingResponse.model_validate(legacy_resp)
        assert "segments" not in legacy_resp["recording"]
        assert "kept_inputs" not in legacy_resp["recording"]
        for omit_field in ("kept_inputs", "segments"):
            with pytest.raises(ValidationError):
                RecordingResponse.model_validate({"recording": {**legacy_resp["recording"], omit_field: None}})

    asyncio.run(main())


def test_inflight_closing_and_eviction_races_preserve_kept_inputs_and_recording(control_env) -> None:
    """In-flight Watch updates and WriteReply.operation survive real close() and Limits.operations eviction."""

    async def main() -> None:
        # 1) Real await v.close() while source.write() is suspended after Watch delivered `queued`.
        src_close = _ScriptedWriteSource()
        src_close.next_seq = 100
        src_close.write_entered = asyncio.Event()
        src_close.write_gate = asyncio.Event()
        v_close = Variables("20", lambda _msgs: None)
        v_close.connect(src_close)
        v_close.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v_close.on_synced()

        write_task = asyncio.create_task(
            v_close.write([("Engine", "demand", 55.0)], None, "reject", targets={"Engine": ("e1", 1)})
        )
        await src_close.write_entered.wait()
        v_close.on_operations([OperationInfo(seq=101, done=False, targets=[TargetInfo(peer="Engine", status="queued")])])
        await v_close.close()
        assert v_close.operations[101]["peers"]["Engine"]["state"] == "unknown"
        src_close.write_gate.set()
        assert await write_task == 101
        assert v_close.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 55.0
        assert v_close._pending_kept == {}

        # 2) GrpcSource.write() returning WriteReply(seq=1, operation=applied @ 1010ms) right after close().
        lib = control.load()
        pb = lib.pb
        grpc_src = control.GrpcSource(lib, "127.0.0.1:1", None)
        grpc_src._bound_write_verified = True
        rec_c = Recording()
        v_grpc = Variables("21", lambda _msgs: None)
        v_grpc.source = grpc_src
        grpc_src._sink = v_grpc
        v_grpc.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v_grpc.on_synced()

        wb_entered = asyncio.Event()
        wb_gate = asyncio.Event()

        async def _wb_reply_after_close(method, request, timeout_s, *, on_dispatched=None, **kwargs):
            if on_dispatched is not None:
                on_dispatched()
            wb_entered.set()
            await wb_gate.wait()
            return pb.WriteReply(
                seq=1,
                accepted_at_ns=1000 * MS,
                operation=pb.Operation(
                    seq=1,
                    done=True,
                    targets=[
                        pb.TargetResult(
                            peer="Engine",
                            status=pb.TARGET_STATUS_APPLIED,
                            applied_at_ns=1010 * MS,
                            applied_writes=1,
                        )
                    ],
                ),
            )

        grpc_src._unary = _wb_reply_after_close  # type: ignore[method-assign]
        writes = [("Engine", "demand", 61.0)]
        targets = {"Engine": ("e1", 1)}
        peer_gens, write_enums = v_grpc.capture_write_recording_meta(writes, targets)
        grpc_task = asyncio.create_task(
            v_grpc.write(
                writes,
                None,
                "reject",
                targets=targets,
                on_wrote=lambda s: rec_c.wrote(
                    s,
                    writes,
                    v_grpc.operation_for_write(s),
                    targets=targets,
                    peer_generations=peer_gens,
                    enums=write_enums,
                ),
            )
        )
        await wb_entered.wait()
        await v_grpc.close()
        wb_gate.set()
        assert await grpc_task == 1
        assert v_grpc.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 61.0
        assert [(e[0], e[2], e[3], e[4]) for e in rec_c.entries] == [(1010, "Engine", "demand", 61.0)]
        assert v_grpc._pending_kept == {}

        # 3) Limits(operations=4) eviction while source.write() is suspended -> kept_inputs + Recording + zero leak.
        src_ev = _ScriptedWriteSource()
        src_ev.write_entered = asyncio.Event()
        src_ev.write_gate = asyncio.Event()
        rec_ev = Recording()
        v_ev = Variables("22", lambda _msgs: None, limits=Limits(operations=4))
        v_ev.connect(src_ev)
        v_ev.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v_ev.on_synced()

        ev_writes = [("Engine", "demand", 72.0)]
        ev_targets = {"Engine": ("e1", 1)}
        ev_gens, ev_enums = v_ev.capture_write_recording_meta(ev_writes, ev_targets)
        ev_task = asyncio.create_task(
            v_ev.write(
                ev_writes,
                None,
                "reject",
                targets=ev_targets,
                on_wrote=lambda s: rec_ev.wrote(
                    s,
                    ev_writes,
                    v_ev.operation_for_write(s),
                    targets=ev_targets,
                    peer_generations=ev_gens,
                    enums=ev_enums,
                ),
            )
        )
        await src_ev.write_entered.wait()
        v_ev.on_operations(
            [
                OperationInfo(
                    seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=1)]
                ),
                *[
                    OperationInfo(
                        seq=s, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=(1010 + s) * MS)]
                    )
                    for s in range(2, 12)
                ],
            ]
        )
        assert 1 not in v_ev.operations
        src_ev.write_gate.set()
        assert await ev_task == 1
        assert list(v_ev.operations) == [8, 9, 10, 11]
        assert v_ev.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 72.0
        assert [(e[0], e[2], e[3], e[4]) for e in rec_ev.entries] == [(1010, "Engine", "demand", 72.0)]
        assert rec_ev._open == {}
        assert v_ev._pending_kept == {}
        await v_ev.close()

    asyncio.run(main())


def test_recording_max_writes_saturation_across_generations_and_all_omitted_reason() -> None:
    """MAX_WRITES saturation across 2 and 3 generations preserves exact omitted totals and overflow-only segments."""
    # 1) 2 generations: gen 1 saturates MAX_WRITES=2000, gen 2 overflows 5 writes.
    rec = Recording()
    for i in range(MAX_WRITES):
        rec.wrote(
            i + 1,
            [("Engine", "demand", float(i % 100))],
            {"seq": i + 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": i}}},
            targets={"Engine": ("e1", 1)},
            peer_generations={"Engine": 1},
        )
    for j in range(5):
        seq = MAX_WRITES + j + 1
        rec.wrote(
            seq,
            [("Engine", "demand", float(j))],
            {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": j}}},
            targets={"Engine": ("e2", 2)},
            peer_generations={"Engine": 2},
        )
    assert rec.omitted == 5
    out = rec.to_json("30", "sim.yaml", "ended", {}, end_ms=5000)
    RecordingResponse.model_validate({"recording": out})
    assert out["yaml"] is None
    assert out["omitted"] == 5
    assert out["writes"] == MAX_WRITES
    assert len(out["segments"]) == 2
    assert out["segments"][0]["omitted"] == 0 and out["segments"][0]["yaml"] is not None
    assert out["segments"][1]["omitted"] == 5 and out["segments"][1]["writes"] == 0 and out["segments"][1]["yaml"] is None

    # 2) 3 generations: gen 1 = 1999 kept, gen 2 = 1 kept + 3 omitted, gen 3 = 0 kept + 4 omitted -> total omitted 7.
    rec3 = Recording()
    seq = 0
    for i in range(MAX_WRITES - 1):
        seq += 1
        rec3.wrote(
            seq,
            [("Engine", "demand", float(i % 100))],
            {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": i}}},
            targets={"Engine": ("e1", 1)},
            peer_generations={"Engine": 1},
        )
    for j in range(4):
        seq += 1
        rec3.wrote(
            seq,
            [("Engine", "demand", float(j))],
            {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": j}}},
            targets={"Engine": ("e2", 2)},
            peer_generations={"Engine": 2},
        )
    for k in range(4):
        seq += 1
        rec3.wrote(
            seq,
            [("Engine", "demand", float(k))],
            {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": k}}},
            targets={"Engine": ("e3", 3)},
            peer_generations={"Engine": 3},
        )
    assert rec3.omitted == 7
    out3 = rec3.to_json("31", "sim.yaml", "ended", {}, end_ms=5000)
    RecordingResponse.model_validate({"recording": out3})
    assert out3["omitted"] == 7
    assert [s["omitted"] for s in out3["segments"]] == [0, 3, 4]

    # 3) Multi-generation where ALL segments have yaml=None (dotted peer names) gives accurate reason.
    rec_dot = Recording()
    rec_dot.wrote(
        1,
        [("A.B", "x", 1.0)],
        {"seq": 1, "done": True, "peers": {"A.B": {"state": "applied", "applied_at_ms": 10}}},
        targets={"A.B": ("inc1", 1)},
        peer_generations={"A.B": 1},
    )
    rec_dot.wrote(
        2,
        [("A.B", "x", 2.0)],
        {"seq": 2, "done": True, "peers": {"A.B": {"state": "applied", "applied_at_ms": 20}}},
        targets={"A.B": ("inc2", 2)},
        peer_generations={"A.B": 2},
    )
    out_dot = rec_dot.to_json("32", "sim.yaml", "ended", {}, end_ms=50)
    RecordingResponse.model_validate({"recording": out_dot})
    assert out_dot["yaml"] is None
    assert all(s["yaml"] is None for s in out_dot["segments"])
    assert "save each generation separately" not in (out_dot["reason"] or "")


def test_empty_schema_restart_pruning_and_superseded_incarnation_late_commit() -> None:
    """Empty-schema restart prunes and blocks late ops; superseded incarnation is blocked after removal; normal stop commits."""

    async def main() -> None:
        source = _ScriptedWriteSource()
        v = Variables("40", lambda _msgs: None)
        v.connect(source)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        # 1) Empty-schema restart (`schema_included=True, variables=[]`, has_agent=True) prunes kept_inputs.
        source.wait_results[1] = OperationInfo(seq=1, done=False, targets=[TargetInfo(peer="Engine", status="queued")])
        await v.write([("Engine", "demand", 42.0)], None, "reject", targets={"Engine": ("e1", 1)})
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 42.0

        # Queue another pending write on e1 before empty-schema restart.
        source.wait_results[2] = SourceError("timeout", "stuck sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 43.0)], None, "reject", targets={"Engine": ("e1", 1)})

        v.on_peers([_schema_peer("Engine", "e2", 2, variables=[], schema_included=True)], [])
        assert v.kept_inputs_snapshot() == {}

        # Late op for e1 (seq=2) after empty-schema restart e2 is blocked.
        v.on_operations([OperationInfo(seq=2, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=10 * MS)])])
        assert v.kept_inputs_snapshot() == {}

        # 2) Superseded incarnation late op after incompatible newer incarnation is removed is blocked.
        v.on_peers([_schema_peer("Engine", "e3", 3)], [])
        source.wait_results[3] = SourceError("timeout", "stuck sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 50.0)], None, "reject", targets={"Engine": ("e3", 3)})
        v.on_peers(
            [
                _schema_peer(
                    "Engine",
                    "e4",
                    4,
                    variables=[{"name": "demand", "type": "real", "role": "input", "min": 0.0, "max": 10.0}],
                )
            ],
            [],
        )
        v.on_peers([], ["Engine"])
        v.on_operations([OperationInfo(seq=3, done=True, targets=[TargetInfo(peer="Engine", status="cancelled")])])
        assert v.kept_inputs_snapshot() == {}

        # 3) Control: normal stop/removal of latest incarnation without replacement STILL allows late `cancelled` to commit.
        v.on_peers([_schema_peer("Engine", "e5", 5)], [])
        source.wait_results[4] = SourceError("timeout", "stuck sent")
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 60.0)], None, "reject", targets={"Engine": ("e5", 5)})
        v.on_peers([], ["Engine"])
        v.on_operations([OperationInfo(seq=4, done=True, targets=[TargetInfo(peer="Engine", status="cancelled")])])
        assert v.kept_inputs_snapshot()["Engine"]["demand"]["value"] == 60.0
        await v.close()

    asyncio.run(main())


def test_lossless_on_dropped_pending_kept_refresh_and_reap() -> None:
    """on_dropped() refreshes _pending_kept via read_operation, recovering admitted peers and reaping confirmed None."""

    async def main() -> None:
        source = _ScriptedWriteSource()
        read_op_results: dict[int, OperationInfo | None] = {
            1: OperationInfo(
                seq=1,
                done=False,
                targets=[TargetInfo(peer="Engine", status="queued"), TargetInfo(peer="Body", status="sent")],
            ),
            2: None,
        }
        read_op_called: list[int] = []

        async def _read_op(seq: int, timeout_s: float) -> OperationInfo | None:
            read_op_called.append(seq)
            return read_op_results.get(seq)

        async def _read_peers(timeout_s: float) -> list[PeerInfo]:
            return [_schema_peer("Engine", "e1", 1), _schema_peer("Body", "b1", 2)]

        source.read_peers = _read_peers  # type: ignore[method-assign]
        source.read_operation = _read_op  # type: ignore[method-assign]
        v = Variables("50", lambda _msgs: None, limits=Limits(operations=2))
        v.connect(source)
        v.on_peers([_schema_peer("Engine", "e1", 1), _schema_peer("Body", "b1", 2)], [])
        v.on_synced()

        source.wait_results[1] = SourceError("timeout", "stuck sent")
        source.wait_results[2] = SourceError("timeout", "stuck sent")
        with pytest.raises(Rejected):
            await v.write(
                [("Engine", "demand", 21.0), ("Body", "demand", 22.0)],
                None,
                "reject",
                targets={"Engine": ("e1", 1), "Body": ("b1", 2)},
            )
        with pytest.raises(Rejected):
            await v.write([("Engine", "demand", 23.0)], None, "reject", targets={"Engine": ("e1", 1)})
        # Evict seq=1 and seq=2 from v.operations with newer open ops so they exist ONLY in _pending_kept.
        v.on_operations(
            [
                OperationInfo(seq=3, done=False, targets=[TargetInfo(peer="Engine", status="queued")]),
                OperationInfo(seq=4, done=False, targets=[TargetInfo(peer="Engine", status="queued")]),
            ]
        )
        assert 1 not in v.operations and 2 not in v.operations

        v.on_dropped()
        assert v._reconciling is not None
        await v._reconciling
        assert 1 in read_op_called and 2 in read_op_called
        assert v.kept_inputs_snapshot() == {
            "Engine": {"demand": {"value": 21.0, "seq": 1, "incarnation": "e1", "connection_id": 1}}
        }
        assert "Body" in v._pending_kept[1] and "Engine" not in v._pending_kept[1]
        assert 2 not in v._pending_kept
        await v.close()

    asyncio.run(main())


def test_cross_peer_restart_no_duplication_and_single_gen_yaml() -> None:
    """Another peer restarting with 0 applied writes neither splits Engine's recording nor duplicates same-ms writes."""

    async def main() -> None:
        sources: list[_StepSource] = []
        async with in_process_gui(CONFIGS, source=lambda _a, _t: _append_source(sources)) as env:
            run_id, inst, _fake_run, src = await _setup_paused_run(
                env,
                sources,
                paused_at_ms=1000,
                holding=False,
                time_epoch=1,
                extra_peers=[_schema_peer("Body", "b1", 2)],
            )
            assert src.sink is not None

            # Engine (e1) writes 20 at 1010 ms (applied).
            code, _ = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 20}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200
            src.sink.on_operations(
                [OperationInfo(seq=1, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS)])]
            )

            # Body restarts b1 -> b2 (0 applied writes to Body).
            src.sink.on_peers([_schema_peer("Body", "b2", 3)], [])

            # Engine (still e1) writes 30 at the SAME 1010 ms (applied).
            code, _ = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 30}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200
            src.sink.on_operations(
                [OperationInfo(seq=2, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS)])]
            )

            code, rec = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec)
            summary = rec["recording"]
            assert summary["yaml"] is not None
            assert summary["reason"] is None
            assert len(summary["segments"]) == 1
            assert summary["writes"] == 1
            doc = yaml.safe_load(summary["yaml"])
            assert doc["steps"] == [{"at_ms": 1010, "set": {"Engine.engine.throttle": 30.0}}]

    asyncio.run(main())


class _ReplyOpStepSource(_StepSource):
    """_StepSource extension supporting immediate WriteReply.operation and custom wait_queued hooks."""

    def __init__(self) -> None:
        super().__init__()
        self._last_write_operation: OperationInfo | None = None
        self.reply_op_fn: Any = None
        self.wait_queued_fn: Any = None

    async def write(
        self,
        writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_s: float,
        *,
        targets=None,
    ) -> int:
        self._last_write_operation = None
        self.write_calls.append((list(writes), at_ns, late))
        if self.write_entered is not None:
            self.write_entered.set()
        if self.write_gate is not None:
            await self.write_gate.wait()
        if self.write_error is not None:
            raise self.write_error
        self.next_seq += 1
        seq = self.next_seq
        if self.reply_op_fn is not None:
            op = self.reply_op_fn(seq, writes)
            if op is not None:
                self.operations[seq] = op
                self._last_write_operation = op
                if self.sink is not None:
                    self.sink.on_operations([op])
                return seq
        peers = list(dict.fromkeys(w[0] for w in writes))
        self.operations[seq] = OperationInfo(
            seq=seq,
            done=False,
            targets=[TargetInfo(peer=p, status="queued") for p in peers],
        )
        return seq

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        if self.wait_queued_fn is not None:
            return self.wait_queued_fn(seq)
        return await super().wait_queued(seq, timeout_s)


def test_full_open_operations_preserves_applied_write_recording_and_step_and_read() -> None:
    """When Limits.operations is full of open ops, immediate applied writes preserve open ops, Recording, all_queued, and step-and-read."""

    async def main() -> None:
        sources: list[_ReplyOpStepSource] = []

        def _make_source(_addr: str, _tok: str | None) -> _ReplyOpStepSource:
            s = _ReplyOpStepSource()
            sources.append(s)
            return s

        async with in_process_gui(CONFIGS, source=_make_source) as env:
            run_id, inst, fake_run, src = await _setup_paused_run(
                env, sources, paused_at_ms=1000, holding=False, time_epoch=1
            )
            assert src.sink is not None
            run = env.server.runs.current
            assert run is not None
            v = run.variables
            v.limits = Limits(operations=4)

            # Fill bounded operations table with 4 open (done=False) operations.
            v.on_operations(
                [
                    OperationInfo(seq=s, done=False, targets=[TargetInfo(peer="Engine", status="queued")])
                    for s in (1, 2, 3, 4)
                ]
            )
            assert list(v.operations) == [1, 2, 3, 4]
            src.next_seq = 9

            # 1) WriteReply.operation path returning applied@1010ms.
            src.reply_op_fn = lambda seq, _w: OperationInfo(
                seq=seq,
                done=True,
                targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=1)],
            )
            code, w10 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 41}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200, w10
            assert w10["operation"] == 10
            assert w10["all_queued"] is True
            assert w10["operation_record"]["state"] == "applied"
            assert list(v.operations) == [1, 2, 3, 4]
            assert run.recording._open == {}

            code, rec1 = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec1)
            assert yaml.safe_load(rec1["recording"]["yaml"])["steps"] == [
                {"at_ms": 1010, "set": {"Engine.engine.throttle": 41.0}}
            ]
            assert rec1["recording"]["kept_inputs"]["Engine"]["engine.throttle"]["value"] == 41.0

            # 2) Watch-suspended path delivering applied@1020ms while source.write() is suspended.
            src.reply_op_fn = None
            src.write_entered = asyncio.Event()
            src.write_gate = asyncio.Event()
            write_task = asyncio.create_task(
                env.client.post(
                    "api/write",
                    {
                        "instance": inst,
                        "run_id": run_id,
                        "writes": {"Engine": {"engine.throttle": 42}},
                        "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                    },
                )
            )
            await src.write_entered.wait()
            v.on_operations(
                [
                    OperationInfo(
                        seq=11,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1020 * MS, applied_writes=1)],
                    )
                ]
            )
            assert list(v.operations) == [1, 2, 3, 4]
            src.write_gate.set()
            code, w11 = await write_task
            assert code == 200, w11
            assert w11["operation"] == 11
            assert w11["all_queued"] is True
            assert list(v.operations) == [1, 2, 3, 4]
            assert run.recording._open == {}

            # 3) Adjacent step-and-read path while all 4 open ops remain in v.operations.
            src.write_entered = None
            src.write_gate = None
            src.reply_op_fn = lambda seq, _w: OperationInfo(
                seq=seq,
                done=True,
                targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1030 * MS, applied_writes=1)],
            )
            step_task = asyncio.create_task(
                env.client.post(
                    f"api/runs/{run_id}/step-and-read",
                    {
                        "instance": inst,
                        "step_ms": 10,
                        "writes": {"Engine": {"engine.throttle": 43}},
                        "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                        "read": {"rpm": "Engine.engine.speed"},
                    },
                )
            )
            await _wait_for(lambda: len(fake_run.time_commands) == 1)
            cmd_id = fake_run.time_commands[0]["id"]
            _emit_command(fake_run, command="step", cmd_id=cmd_id, accepted=True, time_epoch=2, ms=10)
            src.time = TimeInfo(1010 * MS, True, True, False, holding=False, time_epoch=2)
            src.samples["Engine"] = ListSample("e1", 1010 * MS, 2, [43.0, 1200.0])
            _emit_state(fake_run, rev=2, paused=True, paused_at_ms=1010, holding=False, time_epoch=2)
            step_code, step_body = await step_task
            assert step_code == 200, step_body
            assert step_body["writes"]["Engine"]["engine.throttle"]["status"] == "applied"
            assert list(v.operations) == [1, 2, 3, 4]
            assert run.recording._open == {}

            # 4) wait_queued returning applied@1040ms after the write was evicted by 4 open ops -> all_queued=True.
            src.reply_op_fn = None

            def _wait_queued_evicting(seq: int) -> OperationInfo:
                v.on_operations(
                    [
                        OperationInfo(seq=s, done=False, targets=[TargetInfo(peer="Engine", status="queued")])
                        for s in (20, 21, 22, 23)
                    ]
                )
                assert seq not in v.operations
                return OperationInfo(
                    seq=seq,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1040 * MS, applied_writes=1)],
                )

            src.wait_queued_fn = _wait_queued_evicting
            code, w13 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 44}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200, w13
            assert w13["operation"] == 13
            assert w13["all_queued"] is True
            assert list(v.operations) == [20, 21, 22, 23]
            assert run.recording._open == {}

            # 5) Next normal queued -> applied write succeeds cleanly.
            src.wait_queued_fn = None
            code, w14 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 45}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200, w14
            assert w14["operation"] == 14
            assert w14["all_queued"] is True
            v.on_operations(
                [
                    OperationInfo(
                        seq=14,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1050 * MS, applied_writes=1)],
                    )
                ]
            )
            assert run.recording._open == {}

            code, rec_final = await env.client.get("api/recording")
            assert code == 200
            RecordingResponse.model_validate(rec_final)
            assert yaml.safe_load(rec_final["recording"]["yaml"])["steps"] == [
                {"at_ms": 1010, "set": {"Engine.engine.throttle": 41.0}},
                {"after_ms": 10, "set": {"Engine.engine.throttle": 42.0}},
                {"after_ms": 10, "set": {"Engine.engine.throttle": 43.0}},
                {"after_ms": 10, "set": {"Engine.engine.throttle": 44.0}},
                {"after_ms": 10, "set": {"Engine.engine.throttle": 45.0}},
            ]
            assert rec_final["recording"]["kept_inputs"]["Engine"]["engine.throttle"]["value"] == 45.0

            # 6) _last_write_op advances monotonically on Watch updates so eviction never rewinds applied -> queued.
            src.reply_op_fn = lambda seq, _w: OperationInfo(
                seq=seq,
                done=False,
                targets=[TargetInfo(peer="Engine", status="queued")],
            )
            code, w15 = await env.client.post(
                "api/write",
                {
                    "instance": inst,
                    "run_id": run_id,
                    "writes": {"Engine": {"engine.throttle": 46}},
                    "targets": {"Engine": {"incarnation": "e1", "connection_id": 1}},
                },
            )
            assert code == 200, w15
            seq15 = w15["operation"]
            v.on_operations(
                [
                    OperationInfo(
                        seq=seq15,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1060 * MS, applied_writes=1)],
                    )
                ]
            )
            # Evict seq15 with newer done operations; operation_for_write(seq15) must stay applied (done=True).
            v.on_operations(
                [
                    OperationInfo(
                        seq=seq15 + offset,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=(1060 + offset) * MS, applied_writes=1)],
                    )
                    for offset in range(1, 6)
                ]
            )
            assert seq15 not in v.operations
            op15 = v.operation_for_write(seq15)
            assert op15 is not None and op15["state"] == "applied" and op15["done"] is True
            assert op15["peers"]["Engine"]["applied_at_ms"] == 1060

    asyncio.run(main())


def test_evicted_older_done_write_keeps_monotonic_operations_order() -> None:
    """Suspended seq=1 applied evicted by newer done ops [6,7,8,9] keeps monotonic v.operations while capturing kept_inputs and Recording."""

    async def main() -> None:
        src = _ScriptedWriteSource()
        src.write_entered = asyncio.Event()
        src.write_gate = asyncio.Event()
        rec = Recording()
        v = Variables("60", lambda _msgs: None, limits=Limits(operations=4))
        v.connect(src)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        writes = [("Engine", "demand", 72.0)]
        targets = {"Engine": ("e1", 1)}
        peer_gens, write_enums = v.capture_write_recording_meta(writes, targets)
        task = asyncio.create_task(
            v.write(
                writes,
                None,
                "reject",
                targets=targets,
                on_wrote=lambda s: rec.wrote(
                    s,
                    writes,
                    v.operation_for_write(s),
                    targets=targets,
                    peer_generations=peer_gens,
                    enums=write_enums,
                ),
            )
        )
        await src.write_entered.wait()
        v.on_operations(
            [
                OperationInfo(
                    seq=1,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * MS, applied_writes=1)],
                ),
                *[
                    OperationInfo(
                        seq=s,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=(1010 + s) * MS)],
                    )
                    for s in (6, 7, 8, 9)
                ],
            ]
        )
        assert list(v.operations) == [6, 7, 8, 9]
        src.write_gate.set()
        assert await task == 1
        assert list(v.operations) == [6, 7, 8, 9]
        assert v.kept_inputs_snapshot()["Engine"]["demand"] == {
            "value": 72.0,
            "seq": 1,
            "incarnation": "e1",
            "connection_id": 1,
        }
        assert [(e[0], e[2], e[3], e[4]) for e in rec.entries] == [(1010, "Engine", "demand", 72.0)]
        assert rec._open == {}
        assert v._pending_kept == {}
        await v.close()

    asyncio.run(main())


def test_unobserved_write_below_forgotten_max_survives_to_wait_queued() -> None:
    """When WriteReply.operation is omitted and _forgotten_max >= seq, wait_queued applied still commits kept_inputs and Recording."""

    async def main() -> None:
        src = _ScriptedWriteSource()
        rec = Recording()

        def _emit(messages: list[dict]) -> None:
            for msg in messages:
                if msg.get("type") == "operation":
                    rec.on_operation(msg)

        v = Variables("61", _emit, limits=Limits(operations=4))
        v.connect(src)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        # Evict seq=10 so _forgotten_max >= 10 before an unobserved seq=5 write is returned.
        v.on_operations(
            [
                OperationInfo(
                    seq=s,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=(1000 + s) * MS)],
                )
                for s in (10, 11, 12, 13, 14)
            ]
        )
        assert v._forgotten_max >= 10

        src.next_seq = 4
        src.wait_results[5] = OperationInfo(
            seq=5,
            done=True,
            targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1050 * MS, applied_writes=1)],
        )
        writes = [("Engine", "demand", 81.0)]
        targets = {"Engine": ("e1", 1)}
        peer_gens, write_enums = v.capture_write_recording_meta(writes, targets)
        seq = await v.write(
            writes,
            None,
            "reject",
            targets=targets,
            on_wrote=lambda s: rec.wrote(
                s,
                writes,
                v.operation_for_write(s),
                targets=targets,
                peer_generations=peer_gens,
                enums=write_enums,
            ),
        )
        assert seq == 5
        assert v.kept_inputs_snapshot()["Engine"]["demand"] == {
            "value": 81.0,
            "seq": 5,
            "incarnation": "e1",
            "connection_id": 1,
        }
        assert [(e[0], e[2], e[3], e[4]) for e in rec.entries] == [(1050, "Engine", "demand", 81.0)]
        assert rec._open == {}
        assert v._pending_kept == {}
        await v.close()

    asyncio.run(main())


def test_bounded_inflight_write_ops_and_recording_gen_omitted() -> None:
    """_inflight_write_ops stays capped during suspended source.write() and _gen_omitted stays <= MAX_OPEN without misattribution."""

    async def main() -> None:
        # 1) Bounded _inflight_write_ops: cap is max(limits.operations, 64) == 64; cleared in finally.
        src = _ScriptedWriteSource()
        src.write_entered = asyncio.Event()
        src.write_gate = asyncio.Event()
        v = Variables("62", lambda _msgs: None, limits=Limits(operations=4))
        v.connect(src)
        v.on_peers([_schema_peer("Engine", "e1", 1)], [])
        v.on_synced()

        src.wait_results[1] = OperationInfo(seq=1, done=False, targets=[TargetInfo(peer="Engine", status="queued")])
        write_task = asyncio.create_task(
            v.write([("Engine", "demand", 10.0)], None, "reject", targets={"Engine": ("e1", 1)})
        )
        await src.write_entered.wait()
        v.on_operations(
            [
                OperationInfo(seq=s, done=True, targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=s * MS)])
                for s in range(100, 200)
            ]
        )
        assert v._inflight_write_ops is not None
        assert len(v._inflight_write_ops) == 64
        assert list(v._inflight_write_ops) == list(range(136, 200))
        src.write_gate.set()
        assert await write_task == 1
        assert v._inflight_write_ops is None
        await v.close()

        # 2) Bounded _gen_omitted across > MAX_OPEN overflow generations: zero misattribution and exact top-level omitted.
        rec = Recording()
        for i in range(MAX_WRITES):
            rec.wrote(
                i + 1,
                [("Engine", "demand", float(i % 100))],
                {"seq": i + 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": i}}},
                targets={"Engine": ("e1", 1)},
                peer_generations={"Engine": 1},
            )
        extra_gens = MAX_OPEN + 10
        for g in range(extra_gens):
            seq = MAX_WRITES + g + 1
            gen_num = g + 2
            rec.wrote(
                seq,
                [("Engine", "demand", float(g % 100))],
                {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": g}}},
                targets={"Engine": (f"e{gen_num}", gen_num)},
                peer_generations={"Engine": gen_num},
            )
        assert len(rec._gen_omitted) == MAX_OPEN
        assert rec.omitted == extra_gens
        assert all(count == 1 for count in rec._gen_omitted.values())

        out = rec.to_json("63", "sim.yaml", "ended", {}, end_ms=5000)
        RecordingResponse.model_validate({"recording": out})
        assert out["omitted"] == rec.omitted
        assert out["writes"] == MAX_WRITES
        assert out["segments"][0]["omitted"] == 0
        assert len(out["segments"]) == MAX_OPEN + 1
        assert all(seg["omitted"] == 1 for seg in out["segments"][1:])

        # 3) Single-segment YAML rendering with unattributed_omitted > 0 reports total rec.omitted in header and top-level.
        rec_single = Recording()
        for i in range(MAX_WRITES):
            rec_single.wrote(
                i + 1,
                [("Engine", "demand", float(i % 100))],
                {"seq": i + 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": i}}},
                targets={"Engine": ("e1", 1)},
                peer_generations={"Engine": 1},
            )
        for j in range(3):
            seq = MAX_WRITES + j + 1
            rec_single.wrote(
                seq,
                [("Engine", "demand", float(j))],
                {"seq": seq, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": j}}},
            )
        assert rec_single.omitted == 3
        assert rec_single._gen_omitted == {}
        out_single = rec_single.to_json("64", "sim.yaml", "ended", {}, end_ms=5000)
        RecordingResponse.model_validate({"recording": out_single})
        assert out_single["omitted"] == 3
        assert out_single["segments"][0]["omitted"] == 0
        assert f"# 3 more applied writes are not here: the record keeps at most {MAX_WRITES}." in (
            out_single["yaml"] or ""
        )

    asyncio.run(main())
