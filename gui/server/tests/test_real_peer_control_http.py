"""HTTP, GrpcSource, ServeRuntime, and real-launcher E2E tests for individual peer start/stop."""

from __future__ import annotations

import asyncio
from concurrent import futures
import json
import os
from pathlib import Path
import tempfile
import threading
from typing import Any

import pytest
import yaml

from conftest import Client, is_ended, is_synced, run_stub_gui
from fake_control import load as load_control_stubs
from fake_runtime import FakeLauncher, FakeRun, in_process_gui
from real_configs import examples_dir, usable, write as write_real_configs
from vehicle_sil_gui import contracts as C
from vehicle_sil_gui.control import GrpcSource, Library, PEER_CONTROL_FEATURE
from vehicle_sil_gui.openapi import build_openapi_document
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.runtime import HotDecision, RunSpec, ServeRuntime, _Resident
from vehicle_sil_gui.source import (
    ListSample,
    OperationInfo,
    PeerControlError,
    PeerInfo,
    Sink,
    SnapshotInfo,
    StartCatalogInfo,
    StartCatalogRow,
    StartPeerResult,
    StopPeerResult,
    TargetInfo,
    TimeInfo,
)

NS_PER_MS = 1_000_000


def _engine_vars() -> list[dict[str, Any]]:
    return [
        {
            "name": "ecu.connected",
            "type": "bool",
            "role": "input",
            "unit": "",
            "min": None,
            "max": None,
            "step": None,
            "description": "",
            "enum": [],
            "builtin": True,
            "availability": None,
        },
        {
            "name": "engine.demand",
            "type": "real",
            "role": "input",
            "unit": "%",
            "min": 0.0,
            "max": 100.0,
            "step": None,
            "description": "",
            "enum": [],
            "builtin": False,
            "availability": None,
        },
        {
            "name": "engine.enabled",
            "type": "bool",
            "role": "input",
            "unit": "",
            "min": None,
            "max": None,
            "step": None,
            "description": "",
            "enum": [],
            "builtin": False,
            "availability": None,
        },
        {
            "name": "engine.mode",
            "type": "enum",
            "role": "parameter",
            "unit": "",
            "min": None,
            "max": None,
            "step": None,
            "description": "",
            "enum": [("off", 0), ("on", 1), ("boost", 2)],
            "builtin": False,
            "availability": None,
        },
        {
            "name": "engine.speed",
            "type": "integer",
            "role": "output",
            "unit": "rpm",
            "min": None,
            "max": None,
            "step": None,
            "description": "",
            "enum": [],
            "builtin": False,
            "availability": None,
        },
    ]


class _FakePeerSource:
    """In-process Source stand-in with programmable start_peer / stop_peer and WriteBound."""

    def __init__(self, *, support_peer_control: bool = True) -> None:
        self.sink: Sink | None = None
        self.peers: dict[str, PeerInfo] = {
            "Engine": PeerInfo(
                name="Engine",
                incarnation="inc-1",
                connected=True,
                variables=_engine_vars(),
                virtual_time=True,
                step_ns=10 * NS_PER_MS,
                sample_period_ns=10 * NS_PER_MS,
                connection_id=1,
                has_agent=True,
            ),
        }
        self.time = TimeInfo(now_ns=0, paused=True, running=True, ended=False, holding=True, time_epoch=1)
        self.seq = 0
        self.operations: dict[int, OperationInfo] = {}
        self.write_calls: list[dict[str, Any]] = []
        self.start_calls: list[dict[str, Any]] = []
        self.stop_calls: list[dict[str, Any]] = []
        self.start_handler = None
        self.stop_handler = None
        self.closed = False
        if not support_peer_control:
            # Remove optional peer control methods on this instance.
            self.start_peer = None  # type: ignore[assignment]
            self.stop_peer = None  # type: ignore[assignment]

    def start(self, sink: Sink) -> None:
        self.sink = sink
        sink.on_peers(list(self.peers.values()), [])
        sink.on_time(self.time)
        sink.on_initial_catalog(
            StartCatalogInfo(rows=tuple(StartCatalogRow(p.name, p.connection_id, "") for p in self.peers.values()))
        )
        sink.on_synced()

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return list(self.peers.values())

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        samples = {
            name: ListSample(self.peers[name].incarnation, self.time.now_ns, 1, [True, 0.0, False, 0, 0])
            if name in self.peers
            else None
            for name in peers
        }
        return SnapshotInfo(
            time=self.time,
            samples=samples,
            consistent=self.time.paused and not self.time.ended,
            settled=True,
            peer_settled={name: True for name in peers},
            peer_incarnation={name: self.peers[name].incarnation for name in peers if name in self.peers},
            peer_connected={name: self.peers[name].connected for name in peers if name in self.peers},
            peer_virtual_time={name: self.peers[name].virtual_time for name in peers if name in self.peers},
        )

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        return self.operations.get(seq)

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        return self.operations.get(seq)

    async def write(
        self,
        writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_s: float,
        *,
        targets: dict[str, tuple[str, int]],
    ) -> int:
        self.seq += 1
        seq = self.seq
        self.write_calls.append({"seq": seq, "writes": list(writes), "at_ns": at_ns, "late": late, "targets": dict(targets)})
        target_results = []
        for peer_name, (inc, conn_id) in targets.items():
            live = self.peers.get(peer_name)
            if live is None or not live.connected or live.incarnation != inc or live.connection_id != conn_id:
                target_results.append(
                    TargetInfo(peer=peer_name, status="invalid", reason="connection-mismatch", applied_writes=0)
                )
            else:
                target_results.append(TargetInfo(peer=peer_name, status="queued"))
        done = all(t.status == "invalid" for t in target_results)
        op = OperationInfo(seq=seq, done=done, targets=target_results)
        self.operations[seq] = op
        if self.sink is not None:
            self.sink.on_operations([op])
        return seq

    async def start_peer(
        self,
        peer: str,
        initial_inputs: dict[str, bool | int | float] | None = None,
        timeout_s: float = 60.0,
    ) -> StartPeerResult:
        call = {"peer": peer, "initial_inputs": dict(initial_inputs or {}), "timeout_s": timeout_s}
        self.start_calls.append(call)
        if self.start_handler is not None:
            return await self.start_handler(call)
        return StartPeerResult(peer=peer, connection_id=2, incarnation="inc-2")

    async def stop_peer(
        self,
        peer: str,
        incarnation: str,
        connection_id: int,
        timeout_s: float = 60.0,
    ) -> StopPeerResult:
        call = {"peer": peer, "incarnation": incarnation, "connection_id": connection_id, "timeout_s": timeout_s}
        self.stop_calls.append(call)
        if self.stop_handler is not None:
            return await self.stop_handler(call)
        return StopPeerResult(peer=peer, connection_id=connection_id, incarnation=incarnation, forced=False)

    async def close(self) -> None:
        self.closed = True


def _run_async(coro):
    return asyncio.run(coro)


async def _start_running_session(
    gui,
    *,
    scenario: str | None = None,
    after_scenario: str | None = None,
    launcher_state: dict[str, Any] | None = None,
) -> tuple[str, str, FakeRun]:
    body: dict[str, Any] = {"file": "simulation.yaml", "start_paused": scenario is None}
    if scenario is not None:
        body["scenario"] = scenario
    if after_scenario is not None:
        body["after_scenario"] = after_scenario
    status, started = await gui.client.post("api/run", body)
    assert status == 200, started
    run_id, instance = started["run_id"], started["instance"]
    fake_run = gui.runtime.runs[-1]
    await fake_run.started.wait()
    fake_run.emit("control_server", address="127.0.0.1:50060", tls=False, credentials=True)
    if launcher_state is not None:
        fake_run.emit("state", **launcher_state)
    return run_id, instance, fake_run


# ------------------------------------------------------------ 1. Contracts & OpenAPI


def test_peer_control_request_contracts_and_openapi() -> None:
    # RunRequest: peer + initial_inputs accepted; initial_inputs without peer rejected.
    req = C.RunRequest.model_validate({
        "file": "simple.yaml",
        "peer": "Engine",
        "initial_inputs": {
            "ecu.connected": True,
            "engine.min_i64": -(1 << 63),
            "engine.max_i64": (1 << 63) - 1,
            "engine.demand": 42.5,
        },
    })
    assert req.peer == "Engine"
    assert req.initial_inputs is not None and req.initial_inputs["engine.demand"] == 42.5

    for bad_run in (
        {"file": "simple.yaml", "initial_inputs": {"engine.demand": 1.0}},
        {"file": "simple.yaml", "initial_inputs": {}},
        {"file": "simple.yaml", "peer": None},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": None},
        {"file": "simple.yaml", "peer": ""},
        {"file": "simple.yaml", "peer": "Engine\n"},
        {"file": "simple.yaml", "peer": "a" * 257},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": float("nan")}},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": float("inf")}},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": 1 << 63}},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": -(1 << 63) - 1}},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": 1 << 100}},
        {"file": "simple.yaml", "peer": "Engine", "initial_inputs": {"x": "enum_str"}},
    ):
        with pytest.raises(Exception):
            C.RunRequest.model_validate(bad_run)

    for bad_peer_val in (1 << 63, -(1 << 63) - 1, 1 << 100, float("nan"), float("inf")):
        with pytest.raises(Exception):
            C.PeerStartRequest.model_validate(
                {"instance": "inst-1", "peer": "Engine", "initial_inputs": {"x": bad_peer_val}}
            )

    # CheckFileRequest must reject peer and initial_inputs.
    with pytest.raises(Exception):
        C.CheckFileRequest.model_validate({"file": "simple.yaml", "peer": "Engine"})
    with pytest.raises(Exception):
        C.CheckFileRequest.model_validate({"file": "simple.yaml", "initial_inputs": {"x": 1}})

    # PeerStartRequest overlaps & bounds.
    ok_start = C.PeerStartRequest.model_validate({
        "instance": "inst-1",
        "peer": "Engine",
        "keep_inputs": "all",
        "reset_inputs": ["engine.enabled"],
        "initial_inputs": {"engine.demand": 50.0, "engine.mode": "on"},
        "timeout_ms": 120_000,
    })
    assert ok_start.timeout_ms == 120_000

    for bad_start in (
        {"instance": "inst-1", "peer": "Engine", "reset_inputs": ["a"], "initial_inputs": {"a": 1}},
        {"instance": "inst-1", "peer": "Engine", "keep_inputs": ["a"], "reset_inputs": ["a"]},
        {"instance": "inst-1", "peer": "Engine", "keep_inputs": ["a", "a"]},
        {"instance": "inst-1", "peer": "Engine", "reset_inputs": ["a", "a"]},
        {"instance": "inst-1", "peer": "Engine", "timeout_ms": 0},
        {"instance": "inst-1", "peer": "Engine", "timeout_ms": 120_001},
        {"instance": "inst-1", "peer": "Engine", "keep_inputs": None},
        {"instance": "inst-1", "peer": "Engine", "initial_inputs": {"x": ""}},
        {"instance": "inst-1", "peer": "Engine", "initial_inputs": {"x": float("inf")}},
        {"instance": "inst-1", "peer": "Engine", "initial_inputs": {"x": 1 << 63}},
    ):
        with pytest.raises(Exception):
            C.PeerStartRequest.model_validate(bad_start)

    # PeerStopRequest bounds.
    ok_stop = C.PeerStopRequest.model_validate({
        "instance": "inst-1",
        "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
        "timeout_ms": 5000,
    })
    assert ok_stop.target.connection_id == 1

    for bad_stop in (
        {"instance": "inst-1", "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 0}},
        {"instance": "inst-1", "target": {"peer": "", "incarnation": "inc-1", "connection_id": 1}},
        {"instance": "inst-1", "target": {"peer": "Engine", "incarnation": "", "connection_id": 1}},
        {"instance": "inst-1", "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1}, "timeout_ms": 120_001},
        {"instance": "inst-1", "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1}, "timeout_ms": None},
    ):
        with pytest.raises(Exception):
            C.PeerStopRequest.model_validate(bad_stop)

    # OpenAPI includes both routes cleanly.
    doc = build_openapi_document()
    assert "/api/runs/{run_id}/peers/start" in doc["paths"]
    assert "/api/runs/{run_id}/peers/stop" in doc["paths"]
    assert doc["paths"]["/api/runs/{run_id}/peers/start"]["post"]["operationId"] == "startRunPeer"
    assert doc["paths"]["/api/runs/{run_id}/peers/stop"]["post"]["operationId"] == "stopRunPeer"


# ------------------------------------------------------------ 2. Initial single-peer POST /api/run & ServeRuntime


def test_initial_single_peer_run_forwarding_and_once_refusal(tmp_path: Path) -> None:
    async def run() -> None:
        src = _FakePeerSource()
        async with in_process_gui(source=lambda *_args: src) as gui:
            # initial_inputs without peer -> 400 invalid-field.
            st, err = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "initial_inputs": {"engine.demand": 20.0},
            })
            assert (st, err["error"]["code"]) == (400, "invalid-field")

            # Valid peer + initial_inputs forwarded on RunSpec, kept out of request file and session.intent.
            st, started = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "start_paused": True,
                "peer": "Engine",
                "initial_inputs": {"engine.demand": 25.0, "ecu.connected": True},
            })
            assert st == 200, started
            fake_run = gui.runtime.runs[-1]
            await fake_run.started.wait()
            assert fake_run.spec.peer == "Engine"
            assert fake_run.spec.initial_inputs == {"engine.demand": 25.0, "ecu.connected": True}
            req_doc = yaml.safe_load(fake_run.spec.request.read_text(encoding="utf-8"))
            assert "peer" not in req_doc and "initial_inputs" not in req_doc
            _, sess = await gui.client.get("api/session")
            assert "peer" not in sess["session"]["intent"]
            assert "initial_inputs" not in sess["session"]["intent"]

            # While still running, reset_from_current hits concurrency guard before reset guard.
            st_busy, err_busy = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started["instance"], "run_id": started["run_id"]},
                "reset_from_current": True,
            })
            assert (st_busy, err_busy["error"]["code"]) == (409, "already-running")
            assert len(gui.runtime.runs) == 1

            # After ending, reset_from_current refuses instead of mutating into a bulk launch.
            await fake_run.finish(returncode=0)
            st_rst1, err_rst1 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started["instance"], "run_id": started["run_id"]},
                "reset_from_current": True,
            })
            assert (st_rst1, err_rst1["error"]["code"]) == (409, "reset-parameters-unavailable")
            assert len(gui.runtime.runs) == 1

            # Next valid operation: explicit single-peer start without initial_inputs or start_paused succeeds.
            st2, started2 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started["instance"], "run_id": started["run_id"]},
                "peer": "Engine",
            })
            assert st2 == 200, started2
            fake_run2 = gui.runtime.runs[-1]
            await fake_run2.started.wait()
            assert len(gui.runtime.runs) == 2
            assert fake_run2.spec.peer == "Engine"
            assert fake_run2.spec.initial_inputs is None
            req_doc2 = yaml.safe_load(fake_run2.spec.request.read_text(encoding="utf-8"))
            assert "peer" not in req_doc2 and "initial_inputs" not in req_doc2
            assert not req_doc2.get("start_paused")
            _, sess2 = await gui.client.get("api/session")
            assert "peer" not in sess2["session"]["intent"]
            assert "initial_inputs" not in sess2["session"]["intent"]

            # Ending peer-only run also blocks reset_from_current (no silent bulk launch).
            await fake_run2.finish(returncode=0)
            st_rst2, err_rst2 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started2["instance"], "run_id": started2["run_id"]},
                "reset_from_current": True,
            })
            assert (st_rst2, err_rst2["error"]["code"]) == (409, "reset-parameters-unavailable")
            assert len(gui.runtime.runs) == 2

            # Adjacent path 1: explicit bulk run succeeds and its reset_from_current still succeeds.
            st3, started3 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started2["instance"], "run_id": started2["run_id"]},
            })
            assert st3 == 200, started3
            fake_run3 = gui.runtime.runs[-1]
            await fake_run3.started.wait()
            assert fake_run3.spec.peer is None
            await fake_run3.finish(returncode=0)

            st_rst3, started4 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started3["instance"], "run_id": started3["run_id"]},
                "reset_from_current": True,
            })
            assert st_rst3 == 200, started4
            fake_run4 = gui.runtime.runs[-1]
            await fake_run4.started.wait()
            assert fake_run4.spec.peer is None
            assert len(gui.runtime.runs) == 4
            await fake_run4.finish(returncode=0)

            # Adjacent path 2: Step-0 run reset refusal remains preserved.
            st5, started5 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started4["instance"], "run_id": started4["run_id"]},
                "requires_step0": True,
            })
            assert st5 == 200, started5
            fake_run5 = gui.runtime.runs[-1]
            await fake_run5.started.wait()
            await fake_run5.finish(returncode=0)
            st_rst5, err_rst5 = await gui.client.post("api/run", {
                "file": "simulation.yaml",
                "if_current": {"instance": started5["instance"], "run_id": started5["run_id"]},
                "reset_from_current": True,
            })
            assert (st_rst5, err_rst5["error"]["code"]) == (409, "reset-parameters-unavailable")
            assert len(gui.runtime.runs) == 5

        # ServeRuntime: resident receives peer & initial_inputs on stdin; single-run --once refuses 409 launcher-unsupported.
        rt = ServeRuntime(FakeLauncher(), cwd=tmp_path)
        req_file = tmp_path / "req.yaml"
        req_file.write_text("vehicle_sil_run_request: 1\n", encoding="utf-8")
        creds = tmp_path / "creds.txt"
        creds.write_text("operator vehicle-sil-gui tok\n", encoding="utf-8")

        # 2a. Cold decision -> refused with 409 launcher-unsupported (mutated: False) before spawning --once.
        with pytest.raises(Refused) as exc_cold:
            await rt.start_run(RunSpec(
                config="simple.yaml",
                request=req_file,
                credentials=creds,
                hot_decision=HotDecision(False, "manual-participants", "cold only"),
                peer="Engine",
                initial_inputs={"engine.demand": 10.0},
            ))
        assert (exc_cold.value.status, exc_cold.value.code) == (409, "launcher-unsupported")
        assert isinstance(exc_cold.value.detail, dict) and exc_cold.value.detail["mutated"] is False
        assert rt.resident_starts == 0

        # 2b. Direct _start_once fallback -> refused with 409 launcher-unsupported (mutated: False).
        with pytest.raises(Refused) as exc_once:
            await rt._start_once(RunSpec(
                config="simple.yaml",
                request=req_file,
                credentials=creds,
                peer="Engine",
            ))
        assert (exc_once.value.status, exc_once.value.code) == (409, "launcher-unsupported")
        assert isinstance(exc_once.value.detail, dict) and exc_once.value.detail["mutated"] is False

        # 2c. Persistent resident _start_run_on_resident writes peer & initial_inputs on NDJSON run command.
        written: list[bytes] = []

        class _FakeStdin:
            def is_closing(self) -> bool:
                return False

            def write(self, data: bytes) -> None:
                written.append(data)
                if resident.pending_run is not None:
                    resident.pending_run._run_id = "run-peer-1"
                    resident.pending_run._started_event.set()

        class _FakeProc:
            returncode = None
            pid = 4242
            stdin = _FakeStdin()

        resident = _Resident(config="simple.yaml", proc=_FakeProc(), credentials=None, token="tok", once=False)  # type: ignore[arg-type]
        outcome = await rt._start_run_on_resident(
            resident,
            RunSpec(
                config="simple.yaml",
                request=req_file,
                credentials=creds,
                peer="Engine",
                initial_inputs={"engine.demand": 33.5, "engine.enabled": True},
            ),
        )
        assert outcome.handle is not None
        assert len(written) == 1
        cmd = json.loads(written[0].decode("utf-8"))
        assert cmd["command"] == "run"
        assert cmd["peer"] == "Engine"
        assert cmd["initial_inputs"] == {"engine.demand": 33.5, "engine.enabled": True}

    _run_async(run())


# ------------------------------------------------------------ 3. Loopback gRPC GrpcSource.start_peer / stop_peer


def test_grpc_source_peer_control_rpc_and_error_mapping() -> None:
    grpc_mod, pb, rpc = load_control_stubs()
    library = Library(grpc_mod, pb, rpc)
    secret_token = "super-secret-peer-token-123"
    expected_run_id = "ctrl-run-99"

    class _Servicer(rpc.ControlServiceServicer):
        def __init__(self) -> None:
            self.features: list[str] = ["bound-write-v1", PEER_CONTROL_FEATURE]
            self.ping_calls = 0
            self.start_calls: list[tuple[Any, dict[str, str]]] = []
            self.stop_calls: list[tuple[Any, dict[str, str]]] = []
            self.next_start_error: tuple[Any, str, str | None] | None = None
            self.next_stop_error: tuple[Any, str, str | None] | None = None
            self.block_event: threading.Event | None = None

        def Ping(self, request, context):
            self.ping_calls += 1
            return pb.PingReply(
                text=request.text,
                server_version="vehicle-sil control v1",
                vehicle_sil="0.14.0",
                run=expected_run_id,
                features=self.features,
            )

        def StartPeer(self, request, context):
            md = dict(context.invocation_metadata())
            self.start_calls.append((request, md))
            if self.block_event is not None:
                self.block_event.wait(timeout=5.0)
            if self.next_start_error is not None:
                code, details, reason = self.next_start_error
                self.next_start_error = None
                if reason is not None:
                    context.set_trailing_metadata((("vehicle-sil-reason", reason),))
                context.abort(code, details)
            return pb.StartPeerReply(peer=request.peer, connection_id=7, incarnation="inc-7")

        def StopPeer(self, request, context):
            md = dict(context.invocation_metadata())
            self.stop_calls.append((request, md))
            if self.block_event is not None:
                self.block_event.wait(timeout=5.0)
            if self.next_stop_error is not None:
                code, details, reason = self.next_stop_error
                self.next_stop_error = None
                if reason is not None:
                    context.set_trailing_metadata((("vehicle-sil-reason", reason),))
                context.abort(code, details)
            return pb.StopPeerReply(
                peer=request.target.peer,
                connection_id=request.target.connection_id,
                incarnation=request.target.incarnation,
                forced=True,
            )

    servicer = _Servicer()
    server = grpc_mod.server(futures.ThreadPoolExecutor(max_workers=4))
    rpc.add_ControlServiceServicer_to_server(servicer, server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()

    async def exercise() -> None:
        # 3a. Launcher without peer-control-v1 -> 409 launcher-unsupported (mutated=False, 0 StartPeer RPCs).
        servicer.features = ["bound-write-v1"]
        old_src = GrpcSource(library, f"127.0.0.1:{port}", secret_token, run_id=expected_run_id)
        try:
            with pytest.raises(PeerControlError) as exc_old:
                await old_src.start_peer("Engine", {"engine.demand": 10.0}, timeout_s=5.0)
            assert (exc_old.value.status_code, exc_old.value.code, exc_old.value.mutated) == (
                409, "launcher-unsupported", False,
            )
            assert len(servicer.start_calls) == 0
        finally:
            await old_src.close()

        # 3b. Supported server: happy path + metadata + token redaction + all gRPC status mappings.
        servicer.features = ["bound-write-v1", PEER_CONTROL_FEATURE]
        src = GrpcSource(library, f"127.0.0.1:{port}", secret_token, run_id=expected_run_id)
        try:
            started = await src.start_peer(
                "Engine",
                {"ecu.connected": True, "engine.mode": 1, "engine.demand": 45.5},
                timeout_s=5.0,
            )
            assert started == StartPeerResult(peer="Engine", connection_id=7, incarnation="inc-7")
            req, md = servicer.start_calls[-1]
            assert md["authorization"] == f"Bearer {secret_token}"
            assert md["vehicle-sil-run"] == expected_run_id
            by_name = {inp.name: inp.value for inp in req.initial_inputs}
            assert by_name["ecu.connected"].b is True
            assert by_name["engine.mode"].i == 1
            assert by_name["engine.demand"].d == 45.5

            stopped = await src.stop_peer("Engine", "inc-7", 7, timeout_s=5.0)
            assert stopped == StopPeerResult(peer="Engine", connection_id=7, incarnation="inc-7", forced=True)
            sreq, smd = servicer.stop_calls[-1]
            assert smd["vehicle-sil-run"] == expected_run_id
            assert (sreq.target.peer, sreq.target.incarnation, sreq.target.connection_id) == ("Engine", "inc-7", 7)

            # Error matrix (each issues exactly 1 RPC, 0 retries, token redacted).
            start_cases: list[tuple[Any, str, str | None, int, str, bool]] = [
                (grpc_mod.StatusCode.UNIMPLEMENTED, f"no rpc {secret_token}", None, 409, "launcher-unsupported", False),
                (grpc_mod.StatusCode.INVALID_ARGUMENT, "bad input", None, 400, "invalid-field", False),
                (grpc_mod.StatusCode.PERMISSION_DENIED, "need admin", "admin-required", 403, "admin-required", False),
                (grpc_mod.StatusCode.PERMISSION_DENIED, "denied", None, 403, "permission-denied", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "already active", "already-active", 409, "already-active", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "busy", "peer-op-busy", 409, "peer-op-busy", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "scenario", "scenario-running", 409, "scenario-running", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "unknown", "unknown-participant", 409, "unknown-participant", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "reval", "revalidation-failed", 409, "revalidation-failed", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "handed over", "handed-over", 409, "handed-over", True),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "failed", "peer-start-failed", 409, "peer-start-failed", True),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "reap", "peer-start-reap-unconfirmed", 409, "peer-start-reap-unconfirmed", True),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "generic", None, 409, "peer-op-refused", False),
                (grpc_mod.StatusCode.RESOURCE_EXHAUSTED, "too many", None, 503, "peer-op-busy", False),
                (grpc_mod.StatusCode.DEADLINE_EXCEEDED, "timed out", None, 504, "peer-start-timeout", True),
                (grpc_mod.StatusCode.CANCELLED, "cancelled", None, 409, "peer-start-cancelled", True),
                (grpc_mod.StatusCode.UNAVAILABLE, "broken pipe", None, 502, "peer-start-failed", True),
            ]
            for grpc_code, details, reason, exp_status, exp_code, exp_mutated in start_cases:
                before = len(servicer.start_calls)
                servicer.next_start_error = (grpc_code, details, reason)
                with pytest.raises(PeerControlError) as exc:
                    await src.start_peer("Engine", {}, timeout_s=5.0)
                assert len(servicer.start_calls) == before + 1
                assert (exc.value.status_code, exc.value.code, exc.value.mutated) == (
                    exp_status, exp_code, exp_mutated,
                ), (grpc_code, reason)
                assert secret_token not in str(exc.value)

            # Next valid StartPeer after errors (including handed-over) still succeeds with 1 RPC.
            before_ok_start = len(servicer.start_calls)
            res_ok_start = await src.start_peer("Engine", {"engine.demand": 1.0}, timeout_s=5.0)
            assert len(servicer.start_calls) == before_ok_start + 1
            assert (res_ok_start.peer, res_ok_start.connection_id, res_ok_start.incarnation) == ("Engine", 7, "inc-7")

            stop_cases: list[tuple[Any, str, str | None, int, str, bool]] = [
                (grpc_mod.StatusCode.PERMISSION_DENIED, "need admin", "admin-required", 403, "admin-required", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "busy", "peer-op-busy", 409, "peer-op-busy", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "mismatch", "connection-mismatch", 409, "connection-mismatch", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "unknown", "unknown-participant", 409, "unknown-participant", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "not running", "target-not-running", 409, "target-not-running", False),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "handed over", "handed-over", 409, "handed-over", True),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "stop failed", "peer-stop-failed", 409, "peer-stop-failed", True),
                (grpc_mod.StatusCode.FAILED_PRECONDITION, "stop rejected", "peer-stop-rejected", 409, "peer-stop-rejected", True),
                (grpc_mod.StatusCode.DEADLINE_EXCEEDED, "timed out", None, 504, "peer-stop-timeout", True),
                (grpc_mod.StatusCode.CANCELLED, "cancelled", None, 409, "peer-stop-cancelled", True),
                (grpc_mod.StatusCode.UNAVAILABLE, "transport", None, 502, "peer-stop-failed", True),
            ]
            for grpc_code, details, reason, exp_status, exp_code, exp_mutated in stop_cases:
                before = len(servicer.stop_calls)
                servicer.next_stop_error = (grpc_code, details, reason)
                with pytest.raises(PeerControlError) as exc:
                    await src.stop_peer("Engine", "inc-7", 7, timeout_s=5.0)
                assert len(servicer.stop_calls) == before + 1
                assert (exc.value.status_code, exc.value.code, exc.value.mutated) == (
                    exp_status, exp_code, exp_mutated,
                ), (grpc_code, reason)

            # Next valid StopPeer after errors (including handed-over) still succeeds with 1 RPC.
            before_ok_stop = len(servicer.stop_calls)
            res_ok_stop = await src.stop_peer("Engine", "inc-7", 7, timeout_s=5.0)
            assert len(servicer.stop_calls) == before_ok_stop + 1
            assert (res_ok_stop.peer, res_ok_stop.connection_id, res_ok_stop.incarnation, res_ok_stop.forced) == (
                "Engine", 7, "inc-7", True,
            )
        finally:
            await src.close()

        # 3c. Closed source before dispatch -> 502 with mutated=False and 0 RPCs.
        before_start = len(servicer.start_calls)
        before_stop = len(servicer.stop_calls)
        with pytest.raises(PeerControlError) as exc_closed_start:
            await src.start_peer("Engine", {}, timeout_s=5.0)
        assert (exc_closed_start.value.status_code, exc_closed_start.value.mutated) == (502, False)
        with pytest.raises(PeerControlError) as exc_closed_stop:
            await src.stop_peer("Engine", "inc-7", 7, timeout_s=5.0)
        assert (exc_closed_stop.value.status_code, exc_closed_stop.value.mutated) == (502, False)
        assert len(servicer.start_calls) == before_start and len(servicer.stop_calls) == before_stop

    try:
        _run_async(exercise())
    finally:
        server.stop(grace=0).wait(timeout=5.0)


# ------------------------------------------------------------ 4. HTTP Guards & Scenario Exclusion (+ Global Stop)


def test_http_peer_control_guards_step_exclusion_and_scenario_global_stop(tmp_path: Path) -> None:
    async def run() -> None:
        # 4a. Target guards, step-in-progress, variables-not-ready, launcher-unsupported.
        src = _FakePeerSource()
        async with in_process_gui(source=lambda *_args: src) as gui:
            # No run yet -> 404 not-found.
            st, err = await gui.client.post("api/runs/missing-1/peers/start", {
                "instance": gui.server.instance, "peer": "Engine",
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (404, "not-found", False)

            run_id, instance, fake_run = await _start_running_session(gui)

            # Wrong instance -> 409 session-changed.
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": "wrong-inst", "peer": "Engine",
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "session-changed", False)

            st, err = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                "instance": "wrong-inst",
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "session-changed", False)

            # Active step-and-read -> 409 step-in-progress.
            class _ActiveStepStub:
                pass
            active = _ActiveStepStub()
            active.run_id = run_id  # type: ignore[attr-defined]
            gui.server.runs.step_coord._active_step = active  # type: ignore[assignment]
            try:
                st1, err1 = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                    "instance": instance, "peer": "Engine",
                })
                st2, err2 = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                    "instance": instance,
                    "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
                })
                assert (st1, err1["error"]["code"], err1["error"]["detail"]["mutated"]) == (409, "step-in-progress", False)
                assert (st2, err2["error"]["code"], err2["error"]["detail"]["mutated"]) == (409, "step-in-progress", False)
            finally:
                gui.server.runs.step_coord._active_step = None

            # Ended run -> 409 not-running.
            await fake_run.finish(returncode=0)
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance, "peer": "Engine",
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "not-running", False)
            assert len(src.start_calls) == 0 and len(src.stop_calls) == 0

        # 4b. Source without peer control -> 409 launcher-unsupported.
        old_src = _FakePeerSource(support_peer_control=False)
        async with in_process_gui(source=lambda *_args: old_src) as gui:
            run_id, instance, _ = await _start_running_session(gui)
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance, "peer": "Engine",
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "launcher-unsupported", False)
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "launcher-unsupported", False)

        # 4c. Scenario running prohibits peers/start and peers/stop while global stop-session succeeds;
        # after scenario handover, peers/start and peers/stop are permitted again.
        root = tmp_path / "ws"
        root.mkdir()
        (root / "simulation.yaml").write_text(
            "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
            encoding="utf-8",
        )
        (root / "scenarios").mkdir()
        (root / "scenarios" / "s.yaml").write_text("vehicle_sil_scenario: 2\nsteps: []\n", encoding="utf-8")

        scen_src = _FakePeerSource()
        async with in_process_gui(root=root, source=lambda *_args: scen_src) as gui:
            active_scen_state = {
                "rev": 1, "phase": "running", "paused": False, "paused_at_ms": None, "paused_at_ns": None,
                "holding": False, "time_epoch": 1, "speed": 1, "pacing": "on-time",
                "stop": {"requests": 0, "by": None}, "scenario": True, "handed_over": False,
                "scenario_over_at_ms": None,
                "allowed": {
                    "write": {"ok": False, "reason": "scenario-running", "message": "scenario active", "caution": None},
                },
                "outside": [],
            }
            # Run 1: active scenario refuses peers/start & peers/stop, while global stop-session succeeds.
            run_id1, instance, fake_run1 = await _start_running_session(
                gui,
                scenario="scenarios/s.yaml",
                launcher_state=active_scen_state,
            )
            st1, err1 = await gui.client.post(f"api/runs/{run_id1}/peers/start", {
                "instance": instance, "peer": "Engine",
            })
            st2, err2 = await gui.client.post(f"api/runs/{run_id1}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert (st1, err1["error"]["code"], err1["error"]["detail"]["mutated"]) == (409, "scenario-running", False)
            assert (st2, err2["error"]["code"], err2["error"]["detail"]["mutated"]) == (409, "scenario-running", False)
            assert len(scen_src.start_calls) == 0 and len(scen_src.stop_calls) == 0

            st_stop, stop_body = await gui.client.post("api/stop-session", {
                "instance": instance, "run_id": run_id1, "force": False,
            })
            assert st_stop == 200 and stop_body == {"instance": instance, "run_id": run_id1}
            assert fake_run1.stops == ["graceful"]
            await fake_run1.finish(returncode=0)

            # Run 2: after_scenario="pause" handover lifts scenario-running block.
            run_id2, instance, fake_run2 = await _start_running_session(
                gui,
                scenario="scenarios/s.yaml",
                after_scenario="pause",
                launcher_state=active_scen_state,
            )
            fake_run2.emit(
                "state",
                rev=2, phase="running", paused=True, paused_at_ms=100, paused_at_ns=100 * NS_PER_MS,
                holding=False, time_epoch=2, speed=1, pacing="not-paced",
                stop={"requests": 0, "by": None}, scenario=True, handed_over=True,
                scenario_over_at_ms=100,
                allowed={"write": {"ok": True, "reason": None, "message": None, "caution": None}},
                outside=[],
            )
            st_ok, body_ok = await gui.client.post(f"api/runs/{run_id2}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert st_ok == 200 and body_ok["peer"] == "Engine"

    _run_async(run())


# ------------------------------------------------------------ 5. Input Resolution (Reset / Keep / Explicit / Mixed / Enums)


def test_peer_start_input_resolution_reset_keep_explicit_and_enums() -> None:
    async def run() -> None:
        src = _FakePeerSource()
        async with in_process_gui(source=lambda *_args: src) as gui:
            run_id, instance, _ = await _start_running_session(gui)
            # Populate kept_inputs with GUI-admitted writes (demand=40.0, enabled=True, mode="on").
            st, _ = await gui.client.post("api/write", {
                "run_id": run_id,
                "instance": instance,
                "writes": {"Engine": {"engine.demand": 40.0, "engine.enabled": True, "engine.mode": "on"}},
                "targets": {"Engine": {"incarnation": "inc-1", "connection_id": 1}},
            })
            assert st == 200

            # 5a. Reset (omit keep_inputs) -> sends {}.
            st, body = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance, "peer": "Engine",
            })
            assert st == 200 and body == {
                "instance": instance, "run_id": run_id, "peer": "Engine", "connection_id": 2, "incarnation": "inc-2",
            }
            assert src.start_calls[-1]["initial_inputs"] == {}

            # 5b. keep_inputs="all" -> resolves enum string "on" via live metadata to 1!
            st, _ = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance, "peer": "Engine", "keep_inputs": "all",
            })
            assert st == 200
            assert src.start_calls[-1]["initial_inputs"] == {
                "engine.demand": 40.0, "engine.enabled": True, "engine.mode": 1,
            }

            # 5c. keep_inputs="all" + reset_inputs + explicit override.
            st, _ = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": "all",
                "reset_inputs": ["engine.enabled"],
                "initial_inputs": {"engine.demand": 77.5, "engine.mode": "boost"},
            })
            assert st == 200
            assert src.start_calls[-1]["initial_inputs"] == {"engine.demand": 77.5, "engine.mode": 2}

            # 5d. keep_inputs list (includes present kept keys, silently omits absent kept keys).
            st, _ = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": ["engine.demand", "engine.not_written"],
            })
            assert st == 200
            assert src.start_calls[-1]["initial_inputs"] == {"engine.demand": 40.0}

            # 5e. Unknown enum string -> 400 invalid-field (0 RPCs).
            before = len(src.start_calls)
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "initial_inputs": {"engine.mode": "turbo"},
            })
            assert (st, err["error"]["code"]) == (400, "invalid-field")
            assert len(src.start_calls) == before

            # 5f. Overlapping reset_inputs vs initial_inputs / list keep_inputs -> 400 invalid-field.
            for bad_body in (
                {"instance": instance, "peer": "Engine", "reset_inputs": ["engine.demand"], "initial_inputs": {"engine.demand": 1.0}},
                {"instance": instance, "peer": "Engine", "keep_inputs": ["engine.demand"], "reset_inputs": ["engine.demand"]},
            ):
                st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", bad_body)
                assert (st, err["error"]["code"]) == (400, "invalid-field")
            assert len(src.start_calls) == before

            # 5g. When peer is removed from live variables.peers:
            # - string enum fails closed with 400 invalid-field (no custom schema history fallback!)
            # - numeric/bool scalars pass straight through to C++ StartPeer!
            assert src.sink is not None
            src.sink.on_peers([], ["Engine"])
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": ["engine.mode"],
            })
            assert (st, err["error"]["code"]) == (400, "invalid-field")
            assert len(src.start_calls) == before

            st, _ = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": ["engine.demand"],
                "initial_inputs": {"engine.mode": 2},
            })
            assert st == 200
            assert src.start_calls[-1]["initial_inputs"] == {"engine.demand": 40.0, "engine.mode": 2}

    _run_async(run())


# ------------------------------------------------------------ 6. Canonical 40-applied / 50-queued-cancelled / SDK-60


def test_canonical_40_applied_50_queued_cancelled_sdk_60_restart_keep_all() -> None:
    async def run() -> None:
        src = _FakePeerSource()
        async with in_process_gui(source=lambda *_args: src) as gui:
            run_id, instance, _ = await _start_running_session(gui)
            assert src.sink is not None

            # 1. GUI write 40 -> applied at 1010 ms.
            st, w1 = await gui.client.post("api/write", {
                "run_id": run_id,
                "instance": instance,
                "writes": {"Engine": {"engine.demand": 40.0}},
                "targets": {"Engine": {"incarnation": "inc-1", "connection_id": 1}},
                "at_ms": 1010,
            })
            assert st == 200
            seq1 = w1["operation"]
            src.sink.on_operations([
                OperationInfo(
                    seq=seq1,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1010 * NS_PER_MS, applied_writes=1)],
                )
            ])

            # 2. GUI write 50 queued, then cancelled on individual peer stop.
            st, w2 = await gui.client.post("api/write", {
                "run_id": run_id,
                "instance": instance,
                "writes": {"Engine": {"engine.demand": 50.0}},
                "targets": {"Engine": {"incarnation": "inc-1", "connection_id": 1}},
                "at_ms": 1020,
            })
            assert st == 200
            seq2 = w2["operation"]

            async def _on_stop(call):
                # Stopping the peer cancels the queued write 50 and disconnects Engine.
                src.sink.on_operations([
                    OperationInfo(
                        seq=seq2,
                        done=True,
                        targets=[TargetInfo(peer="Engine", status="cancelled", reason="peer-stopped", applied_writes=0)],
                    )
                ])
                src.peers["Engine"] = PeerInfo(
                    name="Engine",
                    incarnation="inc-1",
                    connected=False,
                    variables=_engine_vars(),
                    virtual_time=True,
                    step_ns=10 * NS_PER_MS,
                    sample_period_ns=10 * NS_PER_MS,
                    connection_id=1,
                    has_agent=True,
                )
                src.sink.on_peers([src.peers["Engine"]], [])
                return StopPeerResult(peer="Engine", connection_id=1, incarnation="inc-1", forced=False)

            src.stop_handler = _on_stop
            st_stop, stop_resp = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert st_stop == 200 and stop_resp["forced"] is False

            # 3. Direct Control Server SDK write 60 (never submitted via GUI) arrives on Watch.
            src.sink.on_operations([
                OperationInfo(
                    seq=99,
                    done=True,
                    targets=[TargetInfo(peer="Engine", status="applied", applied_at_ns=1030 * NS_PER_MS, applied_writes=1)],
                )
            ])

            # 4. Restart with keep_inputs="all" -> sends 50 once, zero speculative writes!
            writes_before_restart = len(src.write_calls)
            st_start, start_resp = await gui.client.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": "all",
            })
            assert st_start == 200 and start_resp["connection_id"] == 2
            assert len(src.start_calls) == 1
            assert src.start_calls[0]["initial_inputs"] == {"engine.demand": 50.0}
            assert len(src.write_calls) == writes_before_restart  # no speculative post-start write

            # 5. Recording YAML replays ONLY 40 at 1010 ms, while kept_inputs still holds 50.
            _, rec_body = await gui.client.get("api/recording")
            rec = rec_body["recording"]
            assert rec["kept_inputs"]["Engine"]["engine.demand"]["value"] == 50.0
            doc = yaml.safe_load(rec["yaml"])
            assert doc["steps"] == [{"at_ms": 1010, "set": {"Engine.engine.demand": 40.0}}]

    _run_async(run())


# ------------------------------------------------------------ 7. Delayed Start Common Admission & Stale Stop


def test_delayed_start_common_admission_order_and_stale_stop() -> None:
    async def run() -> None:
        src = _FakePeerSource()
        state = {"mode": "active"}  # active -> busy -> stopped

        async def _handle_start(call):
            if state["mode"] == "active":
                raise PeerControlError(409, "already-active", "Engine is already active", mutated=False, reason="already-active")
            if state["mode"] == "busy":
                raise PeerControlError(409, "peer-op-busy", "Engine has an operation in flight", mutated=False, reason="peer-op-busy")
            if state["mode"] == "timeout":
                raise PeerControlError(504, "peer-start-timeout", "timed out", mutated=True, reason="peer-start-timeout")
            state["mode"] = "active"
            return StartPeerResult(peer="Engine", connection_id=2, incarnation="inc-2")

        async def _handle_stop(call):
            if call["connection_id"] != 2 or call["incarnation"] != "inc-2":
                raise PeerControlError(409, "connection-mismatch", "stale target", mutated=False, reason="connection-mismatch")
            state["mode"] = "stopped"
            return StopPeerResult(peer="Engine", connection_id=2, incarnation="inc-2", forced=False)

        src.start_handler = _handle_start
        src.stop_handler = _handle_stop

        async with in_process_gui(source=lambda *_args: src) as gui:
            run_id, instance, _ = await _start_running_session(gui)

            # Active -> 409 already-active (mutated=False), no mutation.
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {"instance": instance, "peer": "Engine"})
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "already-active", False)

            # Busy -> 409 peer-op-busy (mutated=False).
            state["mode"] = "busy"
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {"instance": instance, "peer": "Engine"})
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "peer-op-busy", False)

            # Ambiguous timeout -> 504 peer-start-timeout (mutated=True, 1 call, 0 retries).
            state["mode"] = "timeout"
            before = len(src.start_calls)
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/start", {"instance": instance, "peer": "Engine"})
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (504, "peer-start-timeout", True)
            assert len(src.start_calls) == before + 1

            # Stopped -> restart succeeds with new generation.
            state["mode"] = "stopped"
            st, body = await gui.client.post(f"api/runs/{run_id}/peers/start", {"instance": instance, "peer": "Engine"})
            assert st == 200 and (body["incarnation"], body["connection_id"]) == ("inc-2", 2)

            # Stale Stop with old target -> 409 connection-mismatch (mutated=False), active target stays alive.
            st, err = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-1", "connection_id": 1},
            })
            assert (st, err["error"]["code"], err["error"]["detail"]["mutated"]) == (409, "connection-mismatch", False)

            # Next valid operation: Stop with current generation succeeds.
            st, body = await gui.client.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": "inc-2", "connection_id": 2},
            })
            assert st == 200 and (body["incarnation"], body["connection_id"], body["forced"]) == ("inc-2", 2, False)

    _run_async(run())


# ------------------------------------------------------------ 8. Real-Launcher E2E Test

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER)


def _real_skip_reason() -> str | None:
    if not LAUNCHER or not Path(LAUNCHER).is_file():
        return "no real launcher: set VEHICLE_SIL_GUI_LAUNCHER or run scripts/verify-gui.py --launcher <path>"
    if not usable(EXAMPLES):
        return f"no ecu_main example executables in {EXAMPLES}"
    return None


@pytest.mark.skipif(_real_skip_reason() is not None, reason=_real_skip_reason() or "")
def test_real_launcher_peer_control_lifecycle_and_scenario_exclusion(tmp_path: Path) -> None:
    """Real vehicle_sil_launch + real ECUs:
    1) GUI write 40 applied at 1010 ms;
    2) Direct SDK write 60 applied on live ECU (excluded from GUI kept_inputs & Recording);
    3) GUI write 50 queued then cancelled on peers/stop (retained in kept_inputs, excluded from Recording);
    4) Stale peers/stop and stale api/write rejected;
    5) peers/start(keep_inputs='all') applies 50 on step 0 of restarted ECU while Recording keeps 40 at 1010 ms;
    6) Scenario run prohibits peers/start and peers/stop while global stop-session succeeds.
    """
    from vehicle_sil_control import Control, ms

    configs = tmp_path / "configs"
    assert EXAMPLES is not None
    write_real_configs(configs, EXAMPLES)

    with tempfile.TemporaryDirectory(prefix="vsil-peer-e2e-") as temp_dir:
        temp = Path(temp_dir)
        env = {"TMPDIR": str(temp), "TEMP": str(temp), "TMP": str(temp)}

        async def talk(c: Client) -> None:
            ws = await c.ws()
            await ws.until(is_synced)

            # Start paused with Engine and Dashboard.
            before_run = len(ws.received)
            st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
            assert st == 200, started
            run_id, instance = started["run_id"], started["instance"]

            async def _wait_ws(pred) -> None:
                if not any(pred(m) for m in ws.received):
                    await ws.until(pred)

            def _ready_and_holding_t0(_: dict[str, Any] | None = None) -> bool:
                latest_vars = next(
                    (
                        m.get("variables")
                        for m in reversed(ws.received[before_run:])
                        if m.get("type") == "variables" and m.get("run_id") == run_id
                    ),
                    None,
                )
                latest_state = next(
                    (
                        m["event"]
                        for m in reversed(ws.received[before_run:])
                        if m.get("type") == "event"
                        and m.get("run_id") == run_id
                        and isinstance(m.get("event"), dict)
                        and m["event"].get("event") == "state"
                    ),
                    None,
                )
                return (
                    isinstance(latest_vars, dict)
                    and latest_vars.get("state") == "ready"
                    and isinstance(latest_vars.get("peers"), list)
                    and len(latest_vars["peers"]) == 2
                    and all(
                        isinstance(p, dict) and p.get("connected") is True and p.get("variables")
                        for p in latest_vars["peers"]
                    )
                    and isinstance(latest_state, dict)
                    and latest_state.get("paused") is True
                    and latest_state.get("holding") is True
                    and type(latest_state.get("paused_at_ms")) is int
                    and latest_state.get("paused_at_ms") == 0
                )

            await _wait_ws(_ready_and_holding_t0)

            # Discover Control Server address & credentials for direct SDK write.
            ctrl_ev = next(
                (
                    m["event"]
                    for m in ws.received[before_run:]
                    if m.get("type") == "event"
                    and m.get("run_id") == run_id
                    and isinstance(m.get("event"), dict)
                    and m["event"].get("event") == "control_server"
                ),
                None,
            )
            assert ctrl_ev is not None and isinstance(ctrl_ev.get("address"), str)
            ctrl_address = ctrl_ev["address"]
            cred_files = list(temp.glob("vehicle-sil-gui-control-*"))
            assert len(cred_files) == 1
            ctrl_token = cred_files[0].read_text(encoding="utf-8").strip().split()[-1]

            # Step to 1000 ms so GUI write 40 applies at 1010 ms.
            st, step0 = await c.post(f"api/runs/{run_id}/step-and-read", {
                "instance": instance,
                "run_until_ms": 1000,
                "read": {"throttle": "Engine.engine.throttle"},
            })
            assert st == 200 and step0["status"] == "ok", step0

            eng_t1 = await c.targets(["Engine"])
            inc1 = eng_t1["Engine"]["incarnation"]
            conn1 = eng_t1["Engine"]["connection_id"]

            # 1. GUI write 40 at 1010 ms -> applied at 1010 ms.
            st, step1 = await c.post(f"api/runs/{run_id}/step-and-read", {
                "instance": instance,
                "step_ms": 10,
                "writes": {"Engine": {"engine.throttle": 40.0}},
                "targets": eng_t1,
                "at_ms": 1010,
                "read": {"throttle": "Engine.engine.throttle"},
            })
            assert st == 200 and step1["status"] == "ok", step1
            assert step1["writes"]["Engine"]["engine.throttle"]["status"] == "applied"
            assert step1["writes"]["Engine"]["engine.throttle"]["applied_at_ms"] == 1010

            # 2. Direct Control Server SDK write 60 applied on live Engine (not tracked in GUI kept_inputs/Recording).
            def _direct_sdk_write_60() -> None:
                with Control(ctrl_address, token=ctrl_token) as sdk:
                    op = sdk.write(updates={"Engine": {"engine.throttle": 60.0}}, step=ms(10))
                    assert op.target("Engine").status == "applied"

            await asyncio.to_thread(_direct_sdk_write_60)
            await _wait_ws(
                lambda m: m["type"] == "event"
                and m["event"].get("event") == "state"
                and m["event"].get("paused") is True
                and m["event"].get("paused_at_ms") == 1020
            )
            st_snap, snap_after_sdk = await c.get(f"api/runs/{run_id}/snapshot?instance={instance}&peer=Engine")
            assert st_snap == 200 and snap_after_sdk["peers"]["Engine"]["values"]["engine.throttle"] == 60.0

            # 3. Queue GUI write 50 (future virtual time), then stop Engine via peers/stop -> 50 settles cancelled.
            cur_ms = int(snap_after_sdk["sim_ms"])
            st_w50, w50 = await c.post("api/write", {
                "run_id": run_id,
                "instance": instance,
                "writes": {"Engine": {"engine.throttle": 50.0}},
                "targets": eng_t1,
                "at_ms": cur_ms + 20,
            })
            assert st_w50 == 200 and w50["all_queued"] is True, w50
            seq50 = w50["operation"]

            st_stop, stop_body = await c.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": inc1, "connection_id": conn1},
            })
            assert st_stop == 200, stop_body
            assert (stop_body["peer"], stop_body["incarnation"], stop_body["connection_id"]) == ("Engine", inc1, conn1)

            await _wait_ws(lambda m: m["type"] == "operation" and m["seq"] == seq50 and m["done"] is True)
            op50 = next(m for m in reversed(ws.received) if m["type"] == "operation" and m["seq"] == seq50)
            assert op50["peers"]["Engine"]["state"] == "cancelled"

            # 4. Double-stop of an already-stopped ECU is rejected with unknown-participant and mutated=False.
            st_stale_stop, err_stale_stop = await c.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": inc1, "connection_id": conn1},
            })
            assert st_stale_stop == 409
            assert err_stale_stop["error"]["code"] == "unknown-participant"
            assert err_stale_stop["error"]["detail"]["mutated"] is False

            # 5. Restart Engine with keep_inputs="all" -> 50 applied on step 0 of restarted ECU!
            st_restart, restart_body = await c.post(f"api/runs/{run_id}/peers/start", {
                "instance": instance,
                "peer": "Engine",
                "keep_inputs": "all",
            })
            assert st_restart == 200, restart_body
            inc2, conn2 = restart_body["incarnation"], restart_body["connection_id"]
            assert (inc2, conn2) != (inc1, conn1)

            await _wait_ws(
                lambda m: m["type"] == "variables"
                and any(
                    p["name"] == "Engine"
                    and p["connected"]
                    and p.get("connection_id") == conn2
                    for p in m["variables"]["peers"]
                )
            )
            # Stale Stop and stale Write with old (inc1, conn1) against active new generation are rejected.
            st_stale_stop2, err_stale_stop2 = await c.post(f"api/runs/{run_id}/peers/stop", {
                "instance": instance,
                "target": {"peer": "Engine", "incarnation": inc1, "connection_id": conn1},
            })
            assert (st_stale_stop2, err_stale_stop2["error"]["code"], err_stale_stop2["error"]["detail"]["mutated"]) == (
                409, "connection-mismatch", False,
            )

            st_stale_write, w_stale = await c.post("api/write", {
                "run_id": run_id,
                "instance": instance,
                "writes": {"Engine": {"engine.throttle": 15.0}},
                "targets": eng_t1,
            })
            assert st_stale_write == 200
            assert w_stale["all_queued"] is False
            rec_stale = w_stale.get("operation_record")
            if rec_stale is not None:
                assert rec_stale["peers"]["Engine"]["state"] == "invalid"
                assert rec_stale["peers"]["Engine"]["applied_writes"] == 0

            st_step_after, step_after = await c.post(f"api/runs/{run_id}/step-and-read", {
                "instance": instance,
                "step_ms": 10,
                "read": {"throttle": "Engine.engine.throttle"},
            })
            assert st_step_after == 200 and step_after["status"] == "ok", step_after
            assert step_after["readings"]["throttle"]["value"] == 50.0

            # Old Recording YAML still replays 40 at 1010 ms (never 50 or 60), kept_inputs holds 50.
            _, rec_resp = await c.get("api/recording")
            rec = rec_resp["recording"]
            assert rec["kept_inputs"]["Engine"]["engine.throttle"]["value"] == 50.0
            yaml_text = rec["yaml"] or (rec["segments"][0]["yaml"] if rec.get("segments") else None)
            assert yaml_text is not None
            rec_doc = yaml.safe_load(yaml_text)
            assert rec_doc["steps"] == [{"at_ms": 1010, "set": {"Engine.engine.throttle": 40.0}}]

            # Stop the first run cleanly.
            st_end, _ = await c.post("api/stop-session", {"run_id": run_id, "instance": instance})
            assert st_end == 200
            await ws.until(is_ended)

            # 6. Scenario run prohibits peers/start and peers/stop while global stop-session succeeds.
            seen_before_scen = len(ws.received)
            st_scen, scen_started = await c.post("api/run", {
                "file": "forever.yaml",
                "scenario": "scenarios/throttle_step.yaml",
                "speed": 1e-4,
            })
            assert st_scen == 200, scen_started
            scen_run_id = scen_started["run_id"]
            if not any(
                m["type"] == "variables"
                and m.get("run_id") == scen_run_id
                and m["variables"]["state"] == "ready"
                and any(p["name"] == "Engine" and p["connected"] for p in m["variables"]["peers"])
                for m in ws.received[seen_before_scen:]
            ):
                await ws.until(
                    lambda m: m["type"] == "variables"
                    and m.get("run_id") == scen_run_id
                    and m["variables"]["state"] == "ready"
                    and any(p["name"] == "Engine" and p["connected"] for p in m["variables"]["peers"])
                )
            scen_eng = await c.targets(["Engine"])
            st_ps, err_ps = await c.post(f"api/runs/{scen_run_id}/peers/start", {
                "instance": instance, "peer": "Engine",
            })
            st_px, err_px = await c.post(f"api/runs/{scen_run_id}/peers/stop", {
                "instance": instance,
                "target": {
                    "peer": "Engine",
                    "incarnation": scen_eng["Engine"]["incarnation"],
                    "connection_id": scen_eng["Engine"]["connection_id"],
                },
            })
            assert (st_ps, err_ps["error"]["code"]) == (409, "scenario-running")
            assert (st_px, err_px["error"]["code"]) == (409, "scenario-running")

            # Global Stop works during scenario run.
            st_gstop, _ = await c.post("api/stop-session", {"run_id": scen_run_id, "instance": instance})
            assert st_gstop == 200
            await ws.until(lambda m: is_ended(m) and m["session"]["id"] == scen_run_id)
            await ws.close()

        run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER), env=env)


@pytest.mark.parametrize("lost_reply", [False, True])
def test_real_diagnostic_selection_on_running_vehicle(tmp_path: Path, monkeypatch, lost_reply: bool) -> None:
    """Use the real GUI routes, launcher, registry and autonomous CAN test ECUs."""
    from conftest import until_async

    if not LAUNCHER:
        pytest.skip("requires a Control Server launcher")
    ecu = Path(LAUNCHER).resolve().parents[2] / "tests/launch/vehicle_sil_launch_test_ecu"
    if os.name == "nt":
        ecu = ecu.with_suffix(".exe")
    if not ecu.is_file():
        pytest.skip("requires vehicle_sil_launch_test_ecu")
    root = tmp_path / "configs"
    root.mkdir()
    command = json.dumps([str(ecu)])
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN0\n    kind: can\n"
        f"participants:\n  - name: B\n    command: {command}\n", encoding="utf-8",
    )
    (root / "B.behaviour").write_text("pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n", encoding="utf-8")
    (root / "Diag.behaviour").write_text("pid\ntalk Port\nhear-count Port\nstep-variables\n", encoding="utf-8")
    path = root / "peer.yaml"
    path.write_text(f"vehicle_sil_peer: 1\nname: Diag\ncommand: {command}\n", encoding="utf-8")

    async def talk(c: Client) -> None:
        body = b'{"file":"simulation.yaml"}'.ljust(65536)
        assert (await c.post("api/run", raw=body + b" "))[0] == 413
        status, run = await c.post("api/run", raw=body)
        assert status == 200, run
        target = {"instance": run["instance"]}
        prefix = f"api/runs/{run['run_id']}/peers/"

        async def connected(names: set[str]) -> bool:
            _, reply = await c.get("api/session")
            session = reply["session"]
            assert session["id"] == run["run_id"]
            return {p["name"] for p in session["variables"]["peers"] if p["connected"]} == names

        async def post(op, **fields):
            st, result = await c.post(prefix + op, target | fields)
            assert st == 200, (op, result)
            assert result["run_id"] == run["run_id"] and result["instance"] == run["instance"]
            return result

        async def vehicle_stepped() -> bool:
            # The control handshake can precede the test ECU's atomic first-step PID write.
            return (root / "B.pid").is_file() and await connected({"B"})

        assert await until_async(vehicle_stepped)
        original = await c.targets(["B"])
        pid = (root / "B.pid").read_bytes()
        assert int(pid) > 0
        old = None
        for saved in (False, True):
            definition, = (await post("definitions"))["definitions"]
            assert definition["file"] == path.name and definition["saved"] is saved
            selection = await post("prepare", definition_id=definition["definition_id"], sha256=definition["sha256"])
            assert selection["ports"] == {"Port": ["CAN0"]} and selection["peer"] == "Diag"
            assert await connected({"B"})
            attach = {"selection_id": selection["selection_id"], "assignments": {"Port": "CAN0"}}
            if lost_reply and not saved:
                # Drop only the first accepted reply. Recovery must come from the real bound Ping.
                send = GrpcSource._send_peer_start
                sent = []

                async def drop(source, request, deadline):
                    sent.append(await send(source, request, deadline))
                    raise PeerControlError(504, "peer-start-timeout", "lost reply", mutated=True)

                with monkeypatch.context() as patch:
                    patch.setattr(GrpcSource, "_send_peer_start", drop)
                    st, failure = await c.post(prefix + "attach", target | attach)
                    assert st == 504 and failure["error"]["detail"]["mutated"], failure
                    assert len(sent) == 1
                path.unlink()
                recovered, = (await post("definitions"))["definitions"]
                assert recovered["saved"] and recovered["sha256"] == definition["sha256"]
                assert recovered["peer"] == "Diag"
                assert await until_async(lambda: connected({"B", "Diag"}))
                current = {"peer": "Diag", **(await c.targets(["Diag"]))["Diag"]}
            else:
                joined = await post("attach", **attach)
                assert await until_async(lambda: connected({"B", "Diag"}))
                current = {k: joined[k] for k in ("peer", "incarnation", "connection_id")}
            if old:
                assert current["connection_id"] > old["connection_id"] and current["incarnation"] != old["incarnation"]
                assert (await c.post(prefix + "stop", target | {"target": old}))[0] == 409
                assert await connected({"B", "Diag"})
            await post("stop", target=current)
            assert await until_async(lambda: connected({"B"}))
            assert (await c.post(prefix + "attach", target | attach))[0] == 409
            assert await c.targets(["B"]) == original and (root / "B.pid").read_bytes() == pid
            old = current
            if not saved and not lost_reply:
                path.unlink()
        assert (await c.post("api/stop-session", target | {"run_id": run["run_id"]}))[0] == 200

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


def test_real_same_display_name_diagnostics_two_origins_edit_delete_and_stale_ops(tmp_path: Path) -> None:
    """Two distinct peer origins added via the same relative symlink keep both saved versions,
    survive source edit/deletion, reject stale attach/stop, and keep sibling/vehicle CAN + recording live."""
    from conftest import until_async

    if not LAUNCHER:
        pytest.skip("requires a Control Server launcher")
    ecu = Path(LAUNCHER).resolve().parents[2] / "tests/launch/vehicle_sil_launch_test_ecu"
    if os.name == "nt":
        ecu = ecu.with_suffix(".exe")
    if not ecu.is_file():
        pytest.skip("requires vehicle_sil_launch_test_ecu")

    root = tmp_path / "configs"
    origin_a = root / "origin-a"
    origin_b = root / "origin-b"
    origin_a.mkdir(parents=True)
    origin_b.mkdir(parents=True)
    command = json.dumps([str(ecu)])
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN0\n    kind: can\n"
        f"participants:\n  - name: Vehicle\n    command: {command}\n",
        encoding="utf-8",
    )
    (root / "Vehicle.behaviour").write_text(
        "pid\ntalk CAN0\nhear-log CAN0 Vehicle.heard.log\nstep-variables\n", encoding="utf-8"
    )
    (origin_a / "DiagA.behaviour").write_text(
        "pid\ntalk Port\nhear-log Port DiagA.heard.log\nstep-variables\n", encoding="utf-8"
    )
    (origin_b / "DiagB.behaviour").write_text(
        "pid\ntalk Port\nhear-log Port DiagB.heard.log\nstep-variables\n", encoding="utf-8"
    )
    file_a = origin_a / "peer.yaml"
    file_b = origin_b / "peer.yaml"
    file_a.write_text(f"vehicle_sil_peer: 1\nname: DiagA\ncommand: {command}\n", encoding="utf-8")
    file_b.write_text(f"vehicle_sil_peer: 1\nname: DiagB\ncommand: {command}\n", encoding="utf-8")
    alias = root / "current.yaml"

    def point_alias(target_file: Path) -> None:
        alias.unlink(missing_ok=True)
        try:
            alias.symlink_to(target_file)
        except OSError as exc:
            pytest.skip(f"symlinks are unavailable in this environment: {exc}")

    point_alias(file_a)

    async def talk(c: Client) -> None:
        st, run = await c.post("api/run", {"file": "simulation.yaml", "record": ["Vehicle.step_count"]})
        assert st == 200, run
        target = {"instance": run["instance"]}
        prefix = f"api/runs/{run['run_id']}/peers/"

        async def session_data() -> dict[str, Any]:
            _, reply = await c.get("api/session")
            assert reply["session"]["id"] == run["run_id"]
            return reply["session"]

        async def connected(names: set[str]) -> bool:
            sess = await session_data()
            return {p["name"] for p in sess["variables"]["peers"] if p["connected"]} == names

        def heard_count(log_file: Path) -> int:
            if not log_file.is_file():
                return 0
            return len([line for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()])

        async def post(op: str, **fields: Any) -> dict[str, Any]:
            st_op, result = await c.post(prefix + op, target | fields)
            assert st_op == 200, (op, result)
            assert result["run_id"] == run["run_id"] and result["instance"] == run["instance"]
            return result

        async def pid_and_connected(pid_file: Path, names: set[str]) -> bool:
            return pid_file.is_file() and await connected(names)

        async def heard_at_least(log_file: Path, minimum: int) -> bool:
            return heard_count(log_file) >= minimum

        async def both_heard_more(veh_before: int, diag_b_before: int) -> bool:
            return (
                heard_count(root / "Vehicle.heard.log") > veh_before
                and heard_count(origin_b / "DiagB.heard.log") > diag_b_before
            )

        assert await until_async(lambda: pid_and_connected(root / "Vehicle.pid", {"Vehicle"}))
        veh_target = (await c.targets(["Vehicle"]))["Vehicle"]
        veh_pid = (root / "Vehicle.pid").read_bytes()
        assert int(veh_pid) > 0

        # 1. Attach DiagA via current.yaml -> origin-a/peer.yaml.
        defs_1 = (await post("definitions"))["definitions"]
        alias_a = next(d for d in defs_1 if d["file"] == alias.name and not d["saved"])
        prep_a1 = await post("prepare", definition_id=alias_a["definition_id"], sha256=alias_a["sha256"])
        assert prep_a1["peer"] == "DiagA" and prep_a1["ports"] == {"Port": ["CAN0"]}
        join_a1 = await post("attach", selection_id=prep_a1["selection_id"], assignments={"Port": "CAN0"})
        assert await until_async(lambda: pid_and_connected(origin_a / "DiagA.pid", {"Vehicle", "DiagA"}))
        diag_a1 = {k: join_a1[k] for k in ("peer", "incarnation", "connection_id")}

        # 2. Retarget current.yaml -> origin-b/peer.yaml and attach DiagB via the exact same display name.
        point_alias(file_b)
        defs_2 = (await post("definitions"))["definitions"]
        assert any(d["file"] == alias.name and d["saved"] and d["peer"] == "DiagA" for d in defs_2)
        alias_b = next(d for d in defs_2 if d["file"] == alias.name and not d["saved"])
        assert alias_b["sha256"] != alias_a["sha256"]
        prep_b1 = await post("prepare", definition_id=alias_b["definition_id"], sha256=alias_b["sha256"])
        assert prep_b1["peer"] == "DiagB" and prep_b1["ports"] == {"Port": ["CAN0"]}
        join_b1 = await post("attach", selection_id=prep_b1["selection_id"], assignments={"Port": "CAN0"})
        assert await until_async(
            lambda: pid_and_connected(origin_b / "DiagB.pid", {"Vehicle", "DiagA", "DiagB"})
        )
        diag_b1 = {k: join_b1[k] for k in ("peer", "incarnation", "connection_id")}
        diag_b_pid = (origin_b / "DiagB.pid").read_bytes()
        assert int(diag_b_pid) > 0

        # Both saved definitions share identical display path `current.yaml`, distinct ids & peers.
        defs_both = (await post("definitions"))["definitions"]
        assert {(d["file"], d["saved"], d["peer"]) for d in defs_both} == {
            (alias.name, True, "DiagA"),
            (alias.name, True, "DiagB"),
        }
        saved_ids_before = {d["peer"]: (d["definition_id"], d["sha256"]) for d in defs_both}
        assert len({d["definition_id"] for d in defs_both}) == 2

        # 3. Edit origin-a/peer.yaml and delete origin-b/peer.yaml and current.yaml.
        file_a.write_text(f"vehicle_sil_peer: 1\nname: EditedDiagA\ncommand: {command}\n", encoding="utf-8")
        file_b.unlink()
        alias.unlink()

        defs_after_fs = (await post("definitions"))["definitions"]
        assert {(d["file"], d["saved"], d["peer"]) for d in defs_after_fs} == {
            (alias.name, True, "DiagA"),
            (alias.name, True, "DiagB"),
        }
        assert {d["peer"]: (d["definition_id"], d["sha256"]) for d in defs_after_fs} == saved_ids_before
        saved_a = next(d for d in defs_after_fs if d["peer"] == "DiagA")

        # Confirm virtual CAN traffic is flowing before stopping DiagA.
        veh_log = root / "Vehicle.heard.log"
        diag_b_log = origin_b / "DiagB.heard.log"
        assert await until_async(lambda: heard_at_least(veh_log, 2))
        assert await until_async(lambda: heard_at_least(diag_b_log, 2))
        veh_heard_before = heard_count(veh_log)
        diag_b_heard_before = heard_count(diag_b_log)

        # 4. Stop ONLY DiagA; DiagB and Vehicle stay connected and keep communicating.
        await post("stop", target=diag_a1)
        assert await until_async(lambda: connected({"Vehicle", "DiagB"}))
        assert (await c.targets(["Vehicle"]))["Vehicle"] == veh_target
        assert (root / "Vehicle.pid").read_bytes() == veh_pid
        assert (await c.targets(["DiagB"]))["DiagB"] == {
            "incarnation": diag_b1["incarnation"],
            "connection_id": diag_b1["connection_id"],
        }
        assert (origin_b / "DiagB.pid").read_bytes() == diag_b_pid
        assert await until_async(lambda: both_heard_more(veh_heard_before, diag_b_heard_before))

        # 5. Stale selection_id attach is rejected (409 selection-stale) and fresh saved rejoin succeeds.
        prep_stale = await post("prepare", definition_id=saved_a["definition_id"], sha256=saved_a["sha256"])
        prep_fresh = await post("prepare", definition_id=saved_a["definition_id"], sha256=saved_a["sha256"])
        assert prep_fresh["peer"] == "DiagA" and prep_fresh["selection_id"] != prep_stale["selection_id"]
        st_stale_attach, err_stale_attach = await c.post(
            prefix + "attach",
            target | {"selection_id": prep_stale["selection_id"], "assignments": {"Port": "CAN0"}},
        )
        assert st_stale_attach == 409 and err_stale_attach["error"]["code"] == "selection-stale"
        assert err_stale_attach["error"]["detail"]["mutated"] is False

        join_a2 = await post("attach", selection_id=prep_fresh["selection_id"], assignments={"Port": "CAN0"})
        assert await until_async(lambda: connected({"Vehicle", "DiagA", "DiagB"}))
        diag_a2 = {k: join_a2[k] for k in ("peer", "incarnation", "connection_id")}
        assert diag_a2["connection_id"] > diag_a1["connection_id"]
        assert diag_a2["incarnation"] != diag_a1["incarnation"]

        # 6. Stale stop targeting DiagA gen 1 must not affect DiagA gen 2; next valid stop succeeds.
        st_stale_stop, err_stale_stop = await c.post(prefix + "stop", target | {"target": diag_a1})
        assert st_stale_stop == 409 and err_stale_stop["error"]["code"] == "connection-mismatch"
        assert err_stale_stop["error"]["detail"]["mutated"] is False
        assert await connected({"Vehicle", "DiagA", "DiagB"})
        assert (await c.targets(["DiagA"]))["DiagA"] == {
            "incarnation": diag_a2["incarnation"],
            "connection_id": diag_a2["connection_id"],
        }

        veh_heard_mid = heard_count(veh_log)
        await post("stop", target=diag_a2)
        assert await until_async(lambda: connected({"Vehicle", "DiagB"}))
        assert await until_async(lambda: heard_at_least(veh_log, veh_heard_mid + 1))
        assert (origin_b / "DiagB.pid").read_bytes() == diag_b_pid
        assert (root / "Vehicle.pid").read_bytes() == veh_pid

        # 7. Stop run cleanly and verify timeline recording spanned Vehicle, DiagB, and both DiagA generations.
        assert (await c.post("api/stop-session", target | {"run_id": run["run_id"]}))[0] == 200
        assert await until_async(lambda: session_data_ended(c, run["run_id"]))
        st_tl, tl_body = await c.get(f"api/timeline/{run['run_id']}")
        assert st_tl == 200, tl_body
        series = tl_body.get("series") or []
        assert any(
            s.get("variable") == "Vehicle.step_count" and not s.get("gaps") and s.get("points")
            for s in series
        ), series
        gens = tl_body.get("peer_generations") or []
        assert [g["generation"] for g in gens if g.get("participant") == "DiagA"] == [1, 2], gens
        assert [g["generation"] for g in gens if g.get("participant") == "DiagB"] == [1], gens

    async def session_data_ended(c: Client, run_id: str) -> bool:
        _, reply = await c.get("api/session")
        return reply["session"]["id"] == run_id and reply["session"]["state"] == "ended"

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


def test_real_lost_diagnostic_reply_while_busy_reconciles_definitions_and_rejects_prepare_as_busy(
    tmp_path: Path, monkeypatch
) -> None:
    """When a StartPeer reply is lost while the diagnostic is still connecting (peer_op_busy),
    definitions must reconcile both accepted receipts via Ping (not 409 launcher-unsupported),
    and prepare must fail with 409 peer-op-busy until the in-flight start finishes."""
    from conftest import until_async

    if not LAUNCHER:
        pytest.skip("requires a Control Server launcher")
    ecu = Path(LAUNCHER).resolve().parents[2] / "tests/launch/vehicle_sil_launch_test_ecu"
    if os.name == "nt":
        ecu = ecu.with_suffix(".exe")
    if not ecu.is_file():
        pytest.skip("requires vehicle_sil_launch_test_ecu")

    root = tmp_path / "configs"
    root.mkdir()
    command = json.dumps([str(ecu)])
    gate = root / "diagw.go"
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nnetworks:\n  - name: CAN0\n    kind: can\n"
        f"participants:\n  - name: Vehicle\n    command: {command}\n",
        encoding="utf-8",
    )
    (root / "Vehicle.behaviour").write_text("pid\ntalk CAN0\nstep-variables\n", encoding="utf-8")
    (root / "DiagR.behaviour").write_text("pid\ntalk Port\nstep-variables\n", encoding="utf-8")
    (root / "DiagW.behaviour").write_text(
        f"pid\ntalk Port\nstep-variables\nwait-file-before-connect {gate}\n", encoding="utf-8"
    )
    (root / "diagr.yaml").write_text(f"vehicle_sil_peer: 1\nname: DiagR\ncommand: {command}\n", encoding="utf-8")
    (root / "diagw.yaml").write_text(f"vehicle_sil_peer: 1\nname: DiagW\ncommand: {command}\n", encoding="utf-8")

    async def talk(c: Client) -> None:
        st, run = await c.post("api/run", {"file": "simulation.yaml"})
        assert st == 200, run
        target = {"instance": run["instance"]}
        prefix = f"api/runs/{run['run_id']}/peers/"

        async def connected(names: set[str]) -> bool:
            _, reply = await c.get("api/session")
            assert reply["session"]["id"] == run["run_id"]
            return {p["name"] for p in reply["session"]["variables"]["peers"] if p["connected"]} == names

        async def vehicle_ready() -> bool:
            return (root / "Vehicle.pid").is_file() and await connected({"Vehicle"})

        async def post(op: str, **fields: Any) -> dict[str, Any]:
            st_op, result = await c.post(prefix + op, target | fields)
            assert st_op == 200, (op, result)
            return result

        assert await until_async(vehicle_ready)

        # 1. Attach and stop DiagR so 1 saved definition already exists.
        defs0 = (await post("definitions"))["definitions"]
        row_r = next(d for d in defs0 if d["file"] == "diagr.yaml" and not d["saved"])
        prep_r = await post("prepare", definition_id=row_r["definition_id"], sha256=row_r["sha256"])
        join_r = await post("attach", selection_id=prep_r["selection_id"], assignments={"Port": "CAN0"})
        assert await until_async(lambda: connected({"Vehicle", "DiagR"}))
        await post("stop", target={k: join_r[k] for k in ("peer", "incarnation", "connection_id")})
        assert await until_async(lambda: connected({"Vehicle"}))

        # 2. Prepare DiagW and scope a short fault timeout ONLY to this single attach so the RPC
        #    times out while DiagW is still blocked at wait-file-before-connect (peer_op_busy=True).
        defs1 = (await post("definitions"))["definitions"]
        row_w = next(d for d in defs1 if d["file"] == "diagw.yaml" and not d["saved"])
        prep_w = await post("prepare", definition_id=row_w["definition_id"], sha256=row_w["sha256"])
        real_send = GrpcSource._send_peer_start

        async def short_timeout_once(source, request, _deadline):
            request.timeout_ms = 500
            return await real_send(source, request, asyncio.get_running_loop().time() + 0.5)

        try:
            with monkeypatch.context() as patch:
                patch.setattr(GrpcSource, "_send_peer_start", short_timeout_once)
                st_lost, err_lost = await c.post(
                    prefix + "attach",
                    target | {"selection_id": prep_w["selection_id"], "assignments": {"Port": "CAN0"}},
                )
            assert st_lost == 504 and err_lost["error"]["code"] == "peer-start-timeout", err_lost
            assert err_lost["error"]["detail"]["mutated"] is True

            # 3. While DiagW is STILL blocked on `gate` (peer_op_busy=True), definitions must succeed
            #    (NOT 409 launcher-unsupported) and immediately reconcile both DiagR and DiagW receipts.
            st_defs_busy, defs_busy_body = await c.post(prefix + "definitions", target)
            assert st_defs_busy == 200, defs_busy_body
            defs_busy = defs_busy_body["definitions"]
            assert {(d["file"], d["saved"], d["peer"]) for d in defs_busy} == {
                ("diagr.yaml", True, "DiagR"),
                ("diagw.yaml", True, "DiagW"),
            }, defs_busy
            saved_r = next(d for d in defs_busy if d["peer"] == "DiagR")

            # 4. PreparePeer during peer_op_busy must return 409 peer-op-busy (not launcher-unsupported/not-running/empty).
            st_prep_busy, err_prep_busy = await c.post(
                prefix + "prepare",
                target | {"definition_id": saved_r["definition_id"], "sha256": saved_r["sha256"]},
            )
            assert st_prep_busy == 409 and err_prep_busy["error"]["code"] == "peer-op-busy", err_prep_busy
            assert err_prep_busy["error"]["detail"]["mutated"] is False
            assert err_prep_busy["error"]["detail"]["reason"] == "peer-op-busy"
        finally:
            gate.write_text("go\n", encoding="utf-8")

        # 5. Wait for RunWatch to confirm DiagW's start (control_link is emitted strictly after
        #    finish_peer_op clears peer_op_busy); then normal control: DiagR prepare + attach succeed.
        async def diagw_start_confirmed() -> bool:
            _, reply = await c.get("api/session")
            sess = reply["session"]
            assert sess["id"] == run["run_id"]
            live = {p["name"] for p in sess["variables"]["peers"] if p["connected"]}
            launcher_confirmed = any(
                p.get("name") == "DiagW" and (p.get("control_link") or {}).get("state") == "connected"
                for p in sess.get("participants", ())
            )
            return live == {"Vehicle", "DiagW"} and launcher_confirmed

        assert await until_async(diagw_start_confirmed)
        prep_r2 = await post("prepare", definition_id=saved_r["definition_id"], sha256=saved_r["sha256"])
        assert prep_r2["peer"] == "DiagR"
        await post("attach", selection_id=prep_r2["selection_id"], assignments={"Port": "CAN0"})
        assert await until_async(lambda: connected({"Vehicle", "DiagW", "DiagR"}))

        assert (await c.post("api/stop-session", target | {"run_id": run["run_id"]}))[0] == 200

    run_stub_gui(talk, tmp_path, root=root, launcher=Path(LAUNCHER))


def test_peer_control_shared_constants_and_scalar_validation() -> None:
    from types import SimpleNamespace
    from vehicle_sil_control import grpc_helpers
    from vehicle_sil_gui import control as gui_control
    from vehicle_sil_gui.run_manager import RunManager

    assert gui_control.PEER_CONTROL_FEATURE == grpc_helpers.PEER_CONTROL_FEATURE == "peer-control-v1"
    assert gui_control.LOCAL_PEER_START_FEATURE == grpc_helpers.LOCAL_PEER_START_FEATURE == "local-peer-start-v1"
    assert gui_control.LOCAL_PEER_PREPARE_FEATURE == grpc_helpers.LOCAL_PEER_PREPARE_FEATURE == "local-peer-prepare-v1"

    class _IntSub(int):
        def __int__(self) -> int:
            return 999

    class _FloatSub(float):
        def __float__(self) -> float:
            return 0.0

    # GrpcSource._peer_inputs: bool-before-int, INT64 bounds, subclass normalization, and PeerControlError mapping.
    _, pb, _ = load_control_stubs()
    stub_source = GrpcSource.__new__(GrpcSource)
    stub_source._pb = pb
    stub_source._stub = SimpleNamespace(StartPeer=lambda *_a, **_kw: None)

    encoded = stub_source._peer_inputs({
        "flag": True,
        "lo": grpc_helpers.INT64_MIN,
        "hi": grpc_helpers.INT64_MAX,
        "sub_i": _IntSub(7),
        "sub_f": _FloatSub(1.25),
    })
    by_name = {entry.name: entry.value for entry in encoded}
    assert by_name["flag"].WhichOneof("kind") == "b" and by_name["flag"].b is True
    assert by_name["lo"].WhichOneof("kind") == "i" and by_name["lo"].i == grpc_helpers.INT64_MIN
    assert by_name["hi"].WhichOneof("kind") == "i" and by_name["hi"].i == grpc_helpers.INT64_MAX
    assert by_name["sub_i"].WhichOneof("kind") == "i" and by_name["sub_i"].i == 7
    assert by_name["sub_f"].WhichOneof("kind") == "d" and by_name["sub_f"].d == 1.25

    for bad_val in (
        grpc_helpers.INT64_MIN - 1,
        grpc_helpers.INT64_MAX + 1,
        float("nan"),
        float("inf"),
        _FloatSub(float("nan")),
        "enum_str",
        None,
    ):
        with pytest.raises(PeerControlError) as exc_info:
            stub_source._peer_inputs({"x": bad_val})  # type: ignore[dict-item]
        assert (exc_info.value.status_code, exc_info.value.code, exc_info.value.mutated, exc_info.value.reason) == (
            400, "invalid-field", False, "invalid-field",
        )

    # RunManager._resolve_peer_start_inputs: preserves single-pass enum resolution and Refused detail contract.
    live_peer = SimpleNamespace(index={
        "mode": {"type": "enum", "enum": [{"name": "off", "value": 0}, {"name": "on", "value": 1}]},
    })
    fake_run = SimpleNamespace(variables=SimpleNamespace(
        kept_inputs_snapshot=lambda: {"Engine": {
            "flag": {"value": True},
            "sub_i": {"value": _IntSub(12)},
            "sub_f": {"value": _FloatSub(3.5)},
        }},
        peers={"Engine": live_peer},
    ))
    req = C.PeerStartRequest(
        instance="inst-1",
        peer="Engine",
        keep_inputs="all",
        initial_inputs={"mode": "on"},
    )
    resolved = RunManager._resolve_peer_start_inputs(fake_run, req)  # type: ignore[arg-type]
    assert resolved == {"flag": True, "sub_i": 12, "sub_f": 3.5, "mode": 1}
    assert type(resolved["flag"]) is bool
    assert type(resolved["sub_i"]) is int
    assert type(resolved["sub_f"]) is float

    for bad_kept in (
        grpc_helpers.INT64_MIN - 1,
        grpc_helpers.INT64_MAX + 1,
        float("nan"),
        float("-inf"),
        _FloatSub(float("inf")),
        None,
    ):
        bad_run = SimpleNamespace(variables=SimpleNamespace(
            kept_inputs_snapshot=lambda v=bad_kept: {"Engine": {"bad_var": {"value": v}}},
            peers={"Engine": live_peer},
        ))
        bad_req = C.PeerStartRequest(instance="inst-1", peer="Engine", keep_inputs="all")
        with pytest.raises(Refused) as ref_info:
            RunManager._resolve_peer_start_inputs(bad_run, bad_req)  # type: ignore[arg-type]
        assert (ref_info.value.status, ref_info.value.code, ref_info.value.detail) == (
            400, "invalid-field", {"mutated": False, "peer": "Engine", "name": "bad_var"},
        )
