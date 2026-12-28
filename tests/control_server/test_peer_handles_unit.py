# SPDX-License-Identifier: MIT
"""Unit tests for target-bound peer handles, generation binding, and StartPeer/StopPeer.

Covers lazy exports, offline `python -S` import purity (including `_peer_handles`), preflight
validation and feature gating, same-name restart lifecycles with one-shot `initial_inputs`,
old-handle (`stop`/`write`/`submit_write_receipt`) and cross-run rejection, delayed-response and
concurrent-read non-rollback invariants, stop-watermark positive/negative contrasts, no-auto-resend
on unknown outcomes, and adjacent Control operations sharing `_bound_peers`.
"""
from __future__ import annotations

from concurrent import futures
import dataclasses
import math
import os
import pathlib
import subprocess
import sys
import threading
import unittest
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

import grpc

import vehicle_sil_control
from vehicle_sil_control import (
    Control,
    ControlError,
    Operation,
    PeerHandle,
    Sample,
    SimTime,
    StopPeerResult,
    WriteError,
    ms,
    ns,
)
from vehicle_sil_control._stubs import pb, rpc

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled  # noqa: E402

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1
_UINT64_MAX = (1 << 64) - 1


class _StrSub(str):
    pass


class _FloatSub(float):
    pass


class _DupKeyMapping(Mapping):
    def __init__(self, pairs: Sequence[Tuple[Any, Any]]) -> None:
        self._pairs = tuple(pairs)

    def __getitem__(self, key: Any) -> Any:
        for k, v in self._pairs:
            if k == key:
                return v
        raise KeyError(key)

    def __iter__(self):
        return (k for k, _ in self._pairs)

    def __len__(self) -> int:
        return len(self._pairs)

    def items(self):  # type: ignore[override]
        return list(self._pairs)


@dataclasses.dataclass
class _PeerState:
    participant: str
    connection_id: int
    incarnation: str
    connected: bool = True
    has_agent: bool = True
    virtual_time: bool = True
    step_ns: int = ms(10).ns
    sample_period_ns: int = ms(10).ns
    x: int = 0
    flag: bool = False
    gain: float = 0.0
    v0: int = 0
    sequence: int = 1
    sample_ns: int = ms(10).ns
    first_step_ns: Optional[int] = None
    first_step_origin: int = pb.FIRST_STEP_ORIGIN_ZERO
    delivered_writes: List[Tuple[str, Any]] = dataclasses.field(default_factory=list)


def _schema_for_peer() -> List[Any]:
    return [
        pb.VariableInfo(name="x", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
        pb.VariableInfo(name="flag", type=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_INPUT),
        pb.VariableInfo(name="gain", type=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT),
        pb.VariableInfo(name="v0", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
    ]


def _snapshot_pb(p: _PeerState) -> Any:
    return pb.Snapshot(
        time_ns=p.sample_ns,
        sequence=p.sequence,
        values=[
            pb.Value(i=p.x),
            pb.Value(b=p.flag),
            pb.Value(d=p.gain),
            pb.Value(i=p.v0),
        ],
    )


def _peer_info_pb(p: _PeerState) -> Any:
    kwargs: Dict[str, Any] = {
        "participant": p.participant,
        "incarnation": p.incarnation,
        "connected": p.connected,
        "has_agent": p.has_agent,
        "simulation_state": "Running" if p.connected else "Stopped",
        "virtual_time": p.virtual_time,
        "step_ns": p.step_ns,
        "sample_period_ns": p.sample_period_ns,
        "connection_id": p.connection_id,
        "first_step_origin": p.first_step_origin if p.has_agent else pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
        "schema": _schema_for_peer(),
    }
    if p.has_agent and p.first_step_ns is not None:
        kwargs["first_step_ns"] = p.first_step_ns
    return pb.PeerInfo(**kwargs)


def _peer_values_pb(p: _PeerState, *, include_snapshot: bool = True, settled: bool = True) -> Any:
    kwargs: Dict[str, Any] = {
        "peer": p.participant,
        "incarnation": p.incarnation,
        "connected": p.connected,
        "virtual_time": p.virtual_time,
        "settled": settled,
        "connection_id": p.connection_id,
    }
    if p.connected and include_snapshot:
        kwargs["snapshot"] = _snapshot_pb(p)
    return pb.PeerValues(**kwargs)


def _clone_target_result(tr: Any) -> Any:
    cloned = pb.TargetResult()
    cloned.CopyFrom(tr)
    return cloned


def _proto_value_to_python(val: Any) -> Any:
    kind = val.WhichOneof("kind")
    if kind == "b":
        return bool(val.b)
    if kind == "i":
        return int(val.i)
    if kind == "d":
        return float(val.d)
    raise AssertionError(f"unexpected Value kind: {kind!r}")


class _PeerControlMockServer:
    """Thread-safe in-process gRPC ControlService supporting StartPeer/StopPeer and WriteBound."""

    def __init__(
        self,
        *,
        run_id: str = "run-1",
        features: Optional[List[str]] = None,
        peers: Optional[List[_PeerState]] = None,
        next_conn_id: int = 3,
        initial_time: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._lock = threading.RLock()
        self.run_id = run_id
        self.features = (
            list(features)
            if features is not None
            else ["bound-write-v1", "peer-control-v1"]
        )
        self.peers: Dict[str, _PeerState] = {}
        if peers is None:
            peers = [
                _PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10, v0=10),
                _PeerState(participant="B", connection_id=2, incarnation="inc-b1", x=20, v0=20),
            ]
        for p in peers:
            self.peers[p.participant] = p
        self.next_conn_id = next_conn_id
        self.next_gen_seq = 2
        self.time_box: Dict[str, Any] = {
            "available": True,
            "now_ns": ms(10).ns,
            "paused": True,
            "pause_target_ns": None,
            "running": True,
            "ended": False,
            "holding": False,
            "time_step_ns": ms(10).ns,
            "time_epoch": 1,
        }
        if initial_time:
            self.time_box.update(initial_time)

        self.calls: List[Tuple[str, Any, Dict[str, str]]] = []
        self.next_seq = 1
        self.operations: Dict[int, Tuple[Any, Dict[str, Any], bool]] = {}
        self.default_intake_status = pb.TARGET_STATUS_SENT
        self.require_run_match = True

        # Optional hooks: fn(request, context, server) -> reply or None (use default behavior)
        self.on_ping: Optional[Callable[..., Any]] = None
        self.on_list_peers: Optional[Callable[..., Any]] = None
        self.on_get_values: Optional[Callable[..., Any]] = None
        self.on_get_snapshot: Optional[Callable[..., Any]] = None
        self.on_start_peer: Optional[Callable[..., Any]] = None
        self.on_stop_peer: Optional[Callable[..., Any]] = None
        self.on_write_bound: Optional[Callable[..., Any]] = None
        self.on_wait_operation: Optional[Callable[..., Any]] = None
        self.on_step: Optional[Callable[..., Any]] = None
        self.on_wait_paused: Optional[Callable[..., Any]] = None
        self.on_stop: Optional[Callable[..., Any]] = None

        self._server = grpc.server(futures.ThreadPoolExecutor(max_workers=12))
        rpc.add_ControlServiceServicer_to_server(self._make_servicer(), self._server)
        port = self._server.add_insecure_port("127.0.0.1:0")
        self._server.start()
        self.address = f"127.0.0.1:{port}"

    def stop(self) -> None:
        self._server.stop(0).wait()

    def clear_calls(self) -> None:
        with self._lock:
            self.calls.clear()

    def rpc_names(self) -> List[str]:
        with self._lock:
            return [name for name, _, _ in self.calls]

    def rpc_count(self, name: str) -> int:
        with self._lock:
            return sum(1 for n, _, _ in self.calls if n == name)

    def _time_pb(self, overrides: Optional[Dict[str, Any]] = None) -> Any:
        with self._lock:
            box = dict(self.time_box)
        if overrides:
            box.update(overrides)
        kwargs: Dict[str, Any] = {
            "available": box["available"],
            "now_ns": box["now_ns"],
            "paused": box["paused"],
            "running": box["running"],
            "ended": box["ended"],
            "holding": box["holding"],
            "time_step_ns": box["time_step_ns"],
            "time_epoch": box["time_epoch"],
        }
        if box.get("pause_target_ns") is not None:
            kwargs["pause_target_ns"] = box["pause_target_ns"]
        return pb.TimeState(**kwargs)

    def _check_run(self, context: Any, *, check_run: bool = True) -> Dict[str, str]:
        meta = dict(context.invocation_metadata())
        if check_run and self.require_run_match and self.run_id:
            asked = meta.get("vehicle-sil-run")
            if asked != self.run_id:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-changed"),))
                context.abort(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"call is for run '{asked}', server belongs to '{self.run_id}'",
                )
        return meta

    def _record_call(self, name: str, payload: Any, meta: Dict[str, str]) -> None:
        with self._lock:
            self.calls.append((name, payload, meta))

    def _build_operation_pb(self, seq: int) -> Any:
        with self._lock:
            req_pb, targets_by_peer, done = self.operations[seq]
            return pb.Operation(
                seq=seq,
                request=req_pb,
                done=done,
                targets=[_clone_target_result(t) for t in targets_by_peer.values()],
            )

    def _apply_pending_operations_locked(self, target_now_ns: int) -> None:
        for seq, (req_pb, targets_by_peer, done) in list(self.operations.items()):
            if done:
                continue
            by_peer_writes: Dict[str, List[Any]] = {}
            for w in req_pb.writes:
                by_peer_writes.setdefault(w.peer, []).append(w)
            for peer_name, tr in list(targets_by_peer.items()):
                if tr.status not in (pb.TARGET_STATUS_SENT, pb.TARGET_STATUS_QUEUED):
                    continue
                p = self.peers.get(peer_name)
                if p is None or not p.connected:
                    targets_by_peer[peer_name] = pb.TargetResult(
                        peer=peer_name,
                        status=pb.TARGET_STATUS_DISCONNECTED,
                        reason="peer disconnected",
                    )
                    continue
                applied_ns = target_now_ns
                if req_pb.HasField("at_ns") and p.virtual_time and p.step_ns > 0:
                    start_ns = req_pb.at_ns - 1
                    origin_ns = p.first_step_ns if p.first_step_ns is not None else 0
                    if start_ns < origin_ns:
                        due_ns = origin_ns
                    else:
                        due_ns = origin_ns + (((start_ns - origin_ns) // p.step_ns) + 1) * p.step_ns
                    if due_ns <= target_now_ns:
                        applied_ns = due_ns
                for w in by_peer_writes.get(peer_name, ()):
                    val = _proto_value_to_python(w.value)
                    p.delivered_writes.append((w.name, val))
                    if w.name in ("x", "flag", "gain", "v0"):
                        setattr(p, w.name, val)
                p.sequence += 1
                p.sample_ns = target_now_ns
                targets_by_peer[peer_name] = pb.TargetResult(
                    peer=peer_name,
                    status=pb.TARGET_STATUS_APPLIED,
                    applied_at_ns=applied_ns,
                    applied_writes=len(by_peer_writes.get(peer_name, ())),
                )
            all_final = all(
                t.status not in (pb.TARGET_STATUS_SENT, pb.TARGET_STATUS_QUEUED, pb.TARGET_STATUS_DISCONNECTED)
                for t in targets_by_peer.values()
            )
            self.operations[seq] = (req_pb, targets_by_peer, all_final)

    def _make_servicer(self) -> Any:
        outer = self

        class _Svc(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context, check_run=False)
                outer._record_call("Ping", request.text, meta)
                if outer.on_ping is not None:
                    res = outer.on_ping(request, context, outer)
                    if res is not None:
                        return res
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run=outer.run_id,
                    features=list(outer.features),
                )

            def ListPeers(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("ListPeers", None, meta)
                if outer.on_list_peers is not None:
                    res = outer.on_list_peers(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    infos = [_peer_info_pb(p) for p in outer.peers.values()]
                return pb.ListPeersReply(peers=infos)

            def GetTime(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("GetTime", None, meta)
                return outer._time_pb()

            def GetValues(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("GetValues", request.peer, meta)
                if outer.on_get_values is not None:
                    res = outer.on_get_values(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    p = outer.peers.get(request.peer)
                    if p is None:
                        context.abort(grpc.StatusCode.NOT_FOUND, f"no peer {request.peer}")
                    if not p.connected:
                        return pb.GetValuesReply(has_values=False, incarnation="", connection_id=0)
                    return pb.GetValuesReply(
                        has_values=True,
                        incarnation=p.incarnation,
                        connection_id=p.connection_id,
                        snapshot=_snapshot_pb(p),
                    )

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("GetSnapshot", tuple(request.peers), meta)
                if outer.on_get_snapshot is not None:
                    res = outer.on_get_snapshot(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    names = list(request.peers) if request.peers else sorted(outer.peers.keys())
                    vals = []
                    for n in names:
                        p = outer.peers.get(n)
                        if p is None:
                            vals.append(pb.PeerValues(peer=n, connected=False, settled=True))
                        else:
                            vals.append(_peer_values_pb(p, include_snapshot=p.connected, settled=True))
                return pb.GetSnapshotReply(time=outer._time_pb(), consistent=True, settled=True, values=vals)

            def StartPeer(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                copied = pb.StartPeerRequest()
                copied.CopyFrom(request)
                outer._record_call("StartPeer", copied, meta)
                if outer.on_start_peer is not None:
                    res = outer.on_start_peer(copied, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    conn_id = outer.next_conn_id
                    outer.next_conn_id += 1
                    inc = f"inc-{outer.next_gen_seq}"
                    outer.next_gen_seq += 1
                    now_ns = outer.time_box["now_ns"]
                    state = _PeerState(
                        participant=copied.peer,
                        connection_id=conn_id,
                        incarnation=inc,
                        connected=True,
                        sequence=1,
                        sample_ns=now_ns,
                    )
                    for inp in copied.initial_inputs:
                        val = _proto_value_to_python(inp.value)
                        if inp.name in ("x", "flag", "gain", "v0"):
                            setattr(state, inp.name, val)
                    outer.peers[copied.peer] = state
                return pb.StartPeerReply(peer=copied.peer, connection_id=conn_id, incarnation=inc)

            def StopPeer(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                copied = pb.StopPeerRequest()
                copied.CopyFrom(request)
                outer._record_call("StopPeer", copied, meta)
                if outer.on_stop_peer is not None:
                    res = outer.on_stop_peer(copied, context, outer)
                    if res is not None:
                        return res
                t = copied.target
                with outer._lock:
                    p = outer.peers.get(t.peer)
                    if p is None:
                        context.set_trailing_metadata((("vehicle-sil-reason", "unknown-participant"),))
                        context.abort(grpc.StatusCode.FAILED_PRECONDITION, f"unknown peer {t.peer!r}")
                    if p.connection_id != t.connection_id or p.incarnation != t.incarnation:
                        context.set_trailing_metadata((("vehicle-sil-reason", "connection-mismatch"),))
                        context.abort(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"peer {t.peer!r} target mismatch",
                        )
                    p.connected = False
                    return pb.StopPeerReply(
                        peer=p.participant,
                        connection_id=p.connection_id,
                        incarnation=p.incarnation,
                        forced=False,
                    )

            def WriteBound(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                outer._record_call("WriteBound", copied, meta)
                if outer.on_write_bound is not None:
                    res = outer.on_write_bound(copied, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    seq = outer.next_seq
                    outer.next_seq += 1
                    accepted_ns = outer.time_box["now_ns"]
                    target_specs = {t.peer: t for t in copied.targets}
                    write_peers = list(dict.fromkeys(w.peer for w in copied.writes))
                    results: Dict[str, Any] = {}
                    for pname in write_peers:
                        spec = target_specs.get(pname)
                        p = outer.peers.get(pname)
                        if (
                            spec is None
                            or not spec.incarnation
                            or spec.connection_id == 0
                            or p is None
                            or p.connection_id != spec.connection_id
                            or p.incarnation != spec.incarnation
                        ):
                            results[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_INVALID,
                                reason="connection-mismatch",
                                applied_writes=0,
                            )
                        elif not p.connected:
                            results[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_INVALID,
                                reason=f"peer {pname!r} is disconnected",
                                applied_writes=0,
                            )
                        else:
                            results[pname] = pb.TargetResult(
                                peer=pname,
                                status=outer.default_intake_status,
                            )
                    all_final = all(
                        t.status not in (pb.TARGET_STATUS_SENT, pb.TARGET_STATUS_QUEUED, pb.TARGET_STATUS_DISCONNECTED)
                        for t in results.values()
                    )
                    outer.operations[seq] = (copied, results, all_final)
                    op_pb = pb.Operation(
                        seq=seq,
                        request=copied,
                        done=all_final,
                        targets=[_clone_target_result(t) for t in results.values()],
                    )
                return pb.WriteReply(seq=seq, accepted_at_ns=accepted_ns, operation=op_pb)

            def WaitOperation(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("WaitOperation", (request.seq, request.until), meta)
                if outer.on_wait_operation is not None:
                    res = outer.on_wait_operation(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    req_pb, targets_by_peer, done = outer.operations[request.seq]
                    if request.until == pb.WAIT_FOR_QUEUED:
                        for pname, tr in list(targets_by_peer.items()):
                            if tr.status == pb.TARGET_STATUS_SENT:
                                targets_by_peer[pname] = pb.TargetResult(
                                    peer=pname,
                                    status=pb.TARGET_STATUS_QUEUED,
                                )
                        outer.operations[request.seq] = (req_pb, targets_by_peer, done)
                    elif request.until == pb.WAIT_FOR_DONE and not done:
                        outer._apply_pending_operations_locked(outer.time_box["now_ns"])
                return outer._build_operation_pb(request.seq)

            def Step(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("Step", request.duration_ns, meta)
                if outer.on_step is not None:
                    res = outer.on_step(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    from_ns = 0 if outer.time_box["holding"] else outer.time_box["now_ns"]
                    grid = outer.time_box["time_step_ns"]
                    dur_ms = (request.duration_ns + 999_999) // 1_000_000
                    rounded = ((dur_ms * 1_000_000 + grid - 1) // grid) * grid
                    new_ns = from_ns + rounded
                    outer.time_box["now_ns"] = new_ns
                    outer.time_box["holding"] = False
                    outer.time_box["running"] = True
                    outer.time_box["paused"] = True
                    outer.time_box["pause_target_ns"] = None
                    outer.time_box["time_epoch"] += 1
                    outer._apply_pending_operations_locked(new_ns)
                    for p in outer.peers.values():
                        if p.connected and p.sample_ns < new_ns:
                            p.sample_ns = new_ns
                            p.sequence += 1
                return outer._time_pb()

            def RunUntil(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("RunUntil", request.at_ns, meta)
                with outer._lock:
                    was_holding = outer.time_box["holding"]
                    grid = outer.time_box["time_step_ns"]
                    at_ms = (request.at_ns + 999_999) // 1_000_000
                    rounded = ((at_ms * 1_000_000 + grid - 1) // grid) * grid
                    outer.time_box["now_ns"] = rounded
                    outer.time_box["holding"] = False
                    outer.time_box["running"] = True
                    outer.time_box["paused"] = True
                    outer.time_box["pause_target_ns"] = None
                    outer.time_box["time_epoch"] += 1
                    outer._apply_pending_operations_locked(0 if (was_holding and rounded == 0) else rounded)
                    for p in outer.peers.values():
                        if p.connected and p.sample_ns < rounded:
                            p.sample_ns = rounded
                            p.sequence += 1
                return outer._time_pb()

            def WaitPaused(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("WaitPaused", request.timeout_ms, meta)
                if outer.on_wait_paused is not None:
                    res = outer.on_wait_paused(request, context, outer)
                    if res is not None:
                        return res
                return outer._time_pb()

            def Stop(self, request: Any, context: Any) -> Any:
                meta = outer._check_run(context)
                outer._record_call("Stop", request.reason, meta)
                if outer.on_stop is not None:
                    res = outer.on_stop(request, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    outer.time_box["ended"] = True
                    outer.time_box["running"] = False
                    outer.time_box["paused"] = True
                    outer.time_box["holding"] = False
                return outer._time_pb()

        return _Svc()


class PeerHandlesUnitTest(unittest.TestCase):
    def _start(self, **kwargs: Any) -> _PeerControlMockServer:
        srv = _PeerControlMockServer(**kwargs)
        self.addCleanup(srv.stop)
        return srv

    # ------------------------------------------------------------------
    # Lazy exports, offline python -S purity, and PeerHandle validation
    # ------------------------------------------------------------------

    def test_lazy_exports_and_stdlib_only_imports(self) -> None:
        for name in ("PeerHandle", "StopPeerResult"):
            self.assertIn(name, vehicle_sil_control.__all__)
            self.assertTrue(hasattr(vehicle_sil_control, name))
        self.assertFalse(hasattr(PeerHandle, "submit_write_receipt"))

        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT / "python")
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys, vehicle_sil_control as v, vehicle_sil_control._peer_handles; "
                "assert all(n in v.__all__ for n in ('PeerHandle', 'StopPeerResult')); "
                "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=scaled(20.0),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)

    def test_peer_handle_validation_and_unbound_handle(self) -> None:
        h = PeerHandle(run="run-1", peer="Engine", connection_id=1, incarnation="inc-1")
        self.assertEqual((h.run, h.peer, h.connection_id, h.incarnation), ("run-1", "Engine", 1, "inc-1"))

        with self.assertRaises(ControlError) as stop_ctx:
            h.stop()
        self.assertEqual(stop_ctx.exception.reason, "unbound-handle")
        with self.assertRaises(WriteError) as w_ctx:
            h.write({"x": 1}, step=ms(10))
        self.assertEqual((w_ctx.exception.stage, w_ctx.exception.outcome, w_ctx.exception.reason), ("preflight", "not-sent", "unbound-handle"))
        with self.assertRaises(WriteError) as sw_ctx:
            h.submit_write({"x": 1})
        self.assertEqual((sw_ctx.exception.stage, sw_ctx.exception.outcome, sw_ctx.exception.reason), ("preflight", "not-sent", "unbound-handle"))

        with self.assertRaises(TypeError):
            PeerHandle(run=123, peer="A", connection_id=1, incarnation="inc")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            PeerHandle(run="bad run", peer="A", connection_id=1, incarnation="inc")
        for bad_peer in ("", "A\nB", "A\x00B", "A\x7fB", "あ" * 86, "\ud800"):
            with self.assertRaises(ValueError, msg=repr(bad_peer)):
                PeerHandle(run="run-1", peer=bad_peer, connection_id=1, incarnation="inc")
        with self.assertRaises(TypeError):
            PeerHandle(run="run-1", peer="A", connection_id=True, incarnation="inc")  # type: ignore[arg-type]
        for bad_conn in (0, -1, _UINT64_MAX + 1):
            with self.assertRaises(ValueError, msg=repr(bad_conn)):
                PeerHandle(run="run-1", peer="A", connection_id=bad_conn, incarnation="inc")
        with self.assertRaises(ValueError):
            PeerHandle(run="run-1", peer="A", connection_id=1, incarnation="")

    # ------------------------------------------------------------------
    # Feature gating & preflight validation (0 RPCs on failure)
    # ------------------------------------------------------------------

    def test_feature_gating_and_preflight_validation_send_zero_rpcs(self) -> None:
        srv_no_feat = self._start(features=["bound-write-v1"])
        with Control.for_current_run(srv_no_feat.address) as c:
            h = c.peer_handle("A")
            srv_no_feat.clear_calls()
            with self.assertRaises(ControlError) as start_err:
                c.start_peer("C")
            self.assertEqual(start_err.exception.code, grpc.StatusCode.UNIMPLEMENTED)
            self.assertEqual(start_err.exception.reason, "unsupported-server")
            with self.assertRaises(ControlError) as stop_err:
                c.stop_peer(h)
            self.assertEqual(stop_err.exception.code, grpc.StatusCode.UNIMPLEMENTED)
            self.assertEqual(stop_err.exception.reason, "unsupported-server")
            self.assertEqual(srv_no_feat.rpc_names(), [])

        srv = self._start()
        with Control.for_current_run(srv.address) as c:
            h_b = c.peer_handle("B")
            srv.clear_calls()

            with self.assertRaises(TypeError):
                c.stop_peer("Engine")  # type: ignore[arg-type]

            for bad_peer in ("", "A\nB", "A\x00B", "A\x7fB", "あ" * 86, "\ud800"):
                with self.assertRaises(ValueError, msg=repr(bad_peer)):
                    c.start_peer(bad_peer)
            with self.assertRaises(TypeError):
                c.start_peer("A", initial_inputs="not-a-mapping")  # type: ignore[arg-type]
            for bad_inputs in (
                {"k": "str-value"},
                {"k": None},
                {"k": [1]},
            ):
                with self.assertRaises(TypeError, msg=repr(bad_inputs)):
                    c.start_peer("A", initial_inputs=bad_inputs)  # type: ignore[arg-type]
            for bad_inputs_val in (
                {"k": _INT64_MAX + 1},
                {"k": _INT64_MIN - 1},
                {"k": math.nan},
                {"k": math.inf},
                {"k": -math.inf},
                {"k": _FloatSub(math.nan)},
                {f"k{i}": i for i in range(4097)},
                _DupKeyMapping(((_StrSub("dup"), 1), ("dup", 2))),
                {"\ud800": 1},
                {"bad\nkey": 1},
                {"a" * 257: 1},
            ):
                with self.assertRaises(ValueError, msg=f"{len(bad_inputs_val)} keys"):
                    c.start_peer("A", initial_inputs=bad_inputs_val)

            with self.assertRaises(ValueError):
                c.write(updates={"A": {"x": 1}}, step=ms(10), targets={"A": h_b})
            with self.assertRaises(ValueError):
                c.low.submit_write({"A": {"x": 1}}, targets={"A": h_b})
            with self.assertRaises(ValueError):
                c.low.submit_write_receipt({"A": {"x": 1}}, targets={"A": h_b})

            self.assertEqual(srv.rpc_names(), [])

    # ------------------------------------------------------------------
    # Same-name restart lifecycle & next valid operations
    # ------------------------------------------------------------------

    def test_same_name_restart_old_handle_rejection_and_next_valid_ops(self) -> None:
        srv = self._start(
            peers=[
                _PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10, v0=10),
                _PeerState(participant="B", connection_id=2, incarnation="inc-b1", x=20, v0=20),
            ],
            next_conn_id=3,
        )
        with Control.for_current_run(srv.address) as c:
            # First peer_handle binds via 1 ListPeers; second reuses cached binding (0 RPCs).
            srv.clear_calls()
            h_a1 = c.peer_handle("A")
            self.assertEqual(srv.rpc_names(), ["ListPeers"])
            self.assertEqual((h_a1.run, h_a1.peer, h_a1.connection_id, h_a1.incarnation), ("run-1", "A", 1, "inc-1"))

            srv.clear_calls()
            h_a1_again = c.peer_handle("A")
            self.assertEqual(srv.rpc_names(), [])
            self.assertEqual(h_a1_again, h_a1)

            # Capture Sample from generation 1 (conn=1) for later `wait_until(..., after=...)` check.
            old_sample = c.sample("A", at=ms(10))
            self.assertEqual((old_sample.connection_id, old_sample.incarnation), (1, "inc-1"))

            # Stop A gen 1 -> marks A disconnected, while sibling B keeps working normally.
            srv.clear_calls()
            stopped1 = h_a1.stop()
            self.assertEqual(
                stopped1,
                StopPeerResult(run="run-1", peer="A", connection_id=1, incarnation="inc-1", forced=False),
            )
            self.assertEqual(srv.rpc_names(), ["StopPeer"])

            with self.assertRaises(WriteError) as disc_err:
                c.write(updates={"A": {"x": 5}}, step=ms(10))
            self.assertEqual((disc_err.exception.stage, disc_err.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual(disc_err.exception.reason, "peer-disconnected")

            # Adjacent sibling B and time operations continue working while A is stopped.
            b_vals = c.values("B")
            self.assertIsNotNone(b_vals)
            snap_while_stopped = c.snapshot()
            self.assertFalse(snap_while_stopped.peers["A"].connected)
            self.assertTrue(snap_while_stopped.peers["B"].connected)
            op_b = c.write(updates={"B": {"v0": 22}}, step=ms(10))
            self.assertTrue(op_b.ok)
            t_after_b = c.sim.step(ms(10))
            self.assertEqual(t_after_b.now, ms(30))

            # Restart A -> exact 1 StartPeer RPC (0 ListPeers), returns conn=3, inc="inc-2".
            srv.clear_calls()
            h_a2 = c.start_peer("A", initial_inputs={"x": 42, "flag": True, "gain": 1.5})
            self.assertEqual(srv.rpc_names(), ["StartPeer"])
            self.assertEqual((h_a2.run, h_a2.peer, h_a2.connection_id, h_a2.incarnation), ("run-1", "A", 3, "inc-2"))
            sent_start = srv.calls[0][1]
            self.assertEqual(
                [(i.name, _proto_value_to_python(i.value)) for i in sent_start.initial_inputs],
                [("x", 42), ("flag", True), ("gain", 1.5)],
            )

            # Old handle h_a1 is rejected by server on stop, leaving A (conn=3) alive and bound!
            with self.assertRaises(ControlError) as stale_stop:
                h_a1.stop()
            self.assertEqual(stale_stop.exception.reason, "connection-mismatch")
            self.assertTrue(srv.peers["A"].connected)
            self.assertEqual(srv.peers["A"].connection_id, 3)

            # Restarted peer reflects one-shot initial_inputs before any follow-up write.
            a_init = c.values("A")
            self.assertIsNotNone(a_init)
            assert a_init is not None
            self.assertEqual((a_init.values["x"], a_init.values["flag"], a_init.values["gain"]), (42, True, 1.5))

            # Old handle h_a1 intake receipt settles immediately as invalid (applied_writes=0, done=True).
            stale_rec = c.low.submit_write_receipt({"A": {"x": 98}}, targets={"A": h_a1})
            self.assertIsNotNone(stale_rec.operation)
            assert stale_rec.operation is not None
            self.assertTrue(stale_rec.operation.done)
            self.assertEqual(
                (stale_rec.operation.target("A").status, stale_rec.operation.target("A").applied_writes),
                ("invalid", 0),
            )

            # Old handle h_a1 writes settle as invalid (applied_writes=0, 0 delivery to conn=3).
            with self.assertRaises(WriteError) as stale_w:
                h_a1.write({"x": 99}, step=ms(10))
            self.assertEqual((stale_w.exception.stage, stale_w.exception.outcome), ("queued", "reported"))
            assert stale_w.exception.operation is not None
            t_stale = stale_w.exception.operation.target("A")
            self.assertEqual((t_stale.status, t_stale.applied_writes), ("invalid", 0))

            stale_seq = h_a1.submit_write({"x": 99})
            stale_op = c.low.wait(stale_seq, until="done")
            self.assertEqual((stale_op.target("A").status, stale_op.target("A").applied_writes), ("invalid", 0))
            self.assertEqual(srv.peers["A"].delivered_writes, [])

            # Next valid operations on restarted generation (conn=3) all succeed cleanly.
            op_h2 = h_a2.write({"x": 50}, step=ms(10))
            self.assertTrue(op_h2.ok)
            op_imp = c.write(updates={"A": {"x": 51}}, step=ms(10))
            self.assertTrue(op_imp.ok)
            a_vals = c.values("A")
            self.assertIsNotNone(a_vals)
            assert a_vals is not None
            self.assertEqual(a_vals.values["x"], 51)

            snap_all = c.snapshot()
            snap_a = c.snapshot(["A"])
            self.assertEqual(snap_all.peers["A"].connection_id, 3)
            self.assertEqual(snap_a.peers["A"].connection_id, 3)

            cur_now = c.sim.time().now
            s_a2 = c.sample("A", at=cur_now)
            self.assertEqual((s_a2.connection_id, s_a2.incarnation), (3, "inc-2"))

            step_res = c.step_until(
                lambda sn: sn.values["A"].values["x"] == 51,
                peers=["A"],
                step=ms(10),
                max_duration=ms(30),
            )
            self.assertTrue(step_res.matched)

            w_res = c.wait_until("A", lambda v: v["x"] == 51, timeout=scaled(5.0))
            self.assertEqual(w_res.connection_id, 3)

            # Old Sample from conn=1 is still rejected after restart to conn=3.
            with self.assertRaises(ControlError) as old_sample_err:
                c.wait_until("A", lambda v: True, after=old_sample, timeout=scaled(5.0))
            self.assertEqual(old_sample_err.exception.reason, "connection-changed")

            # Stop restarted generation and global stop succeed cleanly.
            stopped2 = h_a2.stop()
            self.assertEqual(stopped2, StopPeerResult(run="run-1", peer="A", connection_id=3, incarnation="inc-2", forced=False))
            end_state = c.sim.stop()
            self.assertTrue(end_state.ended)

    # ------------------------------------------------------------------
    # Cross-Run isolation & same-incarnation reconnect invalidation
    # ------------------------------------------------------------------

    def test_cross_run_isolation_and_same_incarnation_reconnect(self) -> None:
        srv1 = self._start(run_id="run-1")
        srv2 = self._start(run_id="run-2")

        with Control.for_current_run(srv1.address) as c1:
            h_r1 = c1.peer_handle("A")

            # Cross-Run handles passed to Run 2 fail preflight with 0 RPCs to Run 2.
            with Control.for_current_run(srv2.address) as c2:
                srv2.clear_calls()
                with self.assertRaises(ControlError) as stop_r2:
                    c2.stop_peer(h_r1)
                self.assertEqual(stop_r2.exception.reason, "run-changed")
                self._assert_write_entries_fail_preflight(
                    c2, "A", reason="run-changed", targets={"A": h_r1}, msg="cross-run"
                )
                self.assertEqual(srv2.rpc_names(), [])

                # Run 2's own peer operations remain healthy.
                h_r2 = c2.peer_handle("A")
                op_r2 = h_r2.write({"x": 7}, step=ms(10))
                self.assertTrue(op_r2.ok)

            # Replacing Run 1's server ID with Run 2 makes direct h_r1 calls fail without affecting Run 2.
            srv1.run_id = "run-2"
            with self.assertRaises(ControlError) as direct_stop:
                h_r1.stop()
            self.assertEqual(direct_stop.exception.reason, "run-changed")
            with self.assertRaises(WriteError) as direct_write:
                h_r1.write({"x": 99}, step=ms(10))
            self.assertEqual(direct_write.exception.reason, "run-changed")
            self.assertTrue(srv1.peers["A"].connected)
            self.assertEqual(srv1.peers["A"].delivered_writes, [])

        # Same-incarnation reconnect (conn=3 -> conn=4): old handle rejected and implicit read/write invalidated.
        srv3 = self._start(
            run_id="run-3",
            peers=[_PeerState(participant="A", connection_id=3, incarnation="same-inc", x=1)],
        )
        with Control.for_current_run(srv3.address) as c3:
            h_old = c3.peer_handle("A")
            with srv3._lock:
                srv3.peers["A"].connection_id = 4
            with self.assertRaises(ControlError) as recon_stop:
                h_old.stop()
            self.assertEqual(recon_stop.exception.reason, "connection-mismatch")
            with self.assertRaises(ControlError) as recon_snap:
                c3.snapshot(["A"])
            self.assertEqual(recon_snap.exception.reason, "connection-changed")
            # No silent rebind on subsequent implicit call.
            with self.assertRaises(ControlError) as recon_again:
                c3.values("A")
            self.assertEqual(recon_again.exception.reason, "connection-changed")

    # ------------------------------------------------------------------
    # Delayed responses & concurrent read non-rollback invariants
    # ------------------------------------------------------------------

    def test_delayed_start_stop_and_concurrent_reads_do_not_rollback(self) -> None:
        # 1. Delayed start_peer returning conn=2 after conn=3 is already bound.
        srv1 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1")],
            next_conn_id=3,
        )
        entered_stale_start = threading.Event()
        release_stale_start = threading.Event()
        start_call_count = 0
        start_lock = threading.Lock()

        def _hook_start(req: Any, ctx: Any, s: _PeerControlMockServer) -> Any:
            nonlocal start_call_count
            with start_lock:
                start_call_count += 1
                idx = start_call_count
            if idx == 1:
                entered_stale_start.set()
                assert release_stale_start.wait(timeout=scaled(10.0))
                return pb.StartPeerReply(peer="A", connection_id=2, incarnation="inc-stale")
            return None

        srv1.on_start_peer = _hook_start
        with Control.for_current_run(srv1.address) as c:
            c.peer_handle("A")
            t, outcome = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered_stale_start.wait(timeout=scaled(10.0)))
            h3 = c.start_peer("A")
            self.assertEqual(h3.connection_id, 3)
            release_stale_start.set()
            t.join(timeout=scaled(10.0))
            self.assertIsInstance(outcome.get("exc"), ControlError)
            self.assertEqual(outcome["exc"].reason, "invalid-peer")
            # Next op on conn=3 still succeeds (no rollback to conn=2).
            self.assertTrue(h3.write({"x": 33}, step=ms(10)).ok)
            self.assertEqual(c.peer_handle("A").connection_id, 3)

        # 2. Delayed stop_peer(h_a1) returning OK for conn=1 after start_peer bound conn=2.
        srv2 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1")],
            next_conn_id=2,
        )
        entered_stale_stop = threading.Event()
        release_stale_stop = threading.Event()

        def _hook_stop(req: Any, ctx: Any, s: _PeerControlMockServer) -> Any:
            if req.target.connection_id == 1:
                entered_stale_stop.set()
                assert release_stale_stop.wait(timeout=scaled(10.0))
                return pb.StopPeerReply(peer="A", connection_id=1, incarnation="inc-1", forced=False)
            return None

        srv2.on_stop_peer = _hook_stop
        with Control.for_current_run(srv2.address) as c:
            h1 = c.peer_handle("A")
            t, stop_outcome = self._spawn_call(h1.stop)
            self.assertTrue(entered_stale_stop.wait(timeout=scaled(10.0)))
            h2 = c.start_peer("A")
            self.assertEqual(h2.connection_id, 2)
            release_stale_stop.set()
            t.join(timeout=scaled(10.0))
            self.assertNotIn("exc", stop_outcome)
            self.assertIsInstance(stop_outcome.get("value"), StopPeerResult)
            # conn=2 MUST remain connected and usable!
            self.assertEqual(c.peer_handle("A").connection_id, 2)
            self.assertTrue(c.write(updates={"A": {"x": 12}}, step=ms(10)).ok)

        # 3. Concurrent stale ListPeers returning conn=1 while _PendingPeerGeneration(conn=2) is bound.
        srv3 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1")],
            next_conn_id=2,
        )
        entered_stale_list = threading.Event()
        release_stale_list = threading.Event()
        list_count = 0
        list_lock = threading.Lock()

        def _hook_list(req: Any, ctx: Any, s: _PeerControlMockServer) -> Any:
            nonlocal list_count
            with list_lock:
                list_count += 1
                idx = list_count
            if idx == 1:
                entered_stale_list.set()
                assert release_stale_list.wait(timeout=scaled(10.0))
                stale = _PeerState(participant="A", connection_id=1, incarnation="inc-1")
                return pb.ListPeersReply(peers=[_peer_info_pb(stale)])
            return None

        srv3.on_list_peers = _hook_list
        with Control.for_current_run(srv3.address) as c:
            t, list_outcome = self._spawn_call(lambda: c.values("A"))
            self.assertTrue(entered_stale_list.wait(timeout=scaled(10.0)))
            h2 = c.start_peer("A")
            self.assertEqual(h2.connection_id, 2)
            release_stale_list.set()
            t.join(timeout=scaled(10.0))
            self.assertIsInstance(list_outcome.get("exc"), ControlError)
            self.assertEqual(list_outcome["exc"].reason, "connection-changed")
            # conn=2 stays healthy and promotes cleanly on next observation!
            self.assertEqual(c.peer_handle("A").connection_id, 2)
            self.assertEqual(c.snapshot(["A"]).peers["A"].connection_id, 2)

        # 4. Concurrent GetSnapshot started against Bound(conn=1) completing after start_peer -> conn=2.
        srv4 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1")],
            next_conn_id=2,
        )
        entered_snap = threading.Event()
        release_snap = threading.Event()
        snap_once = True

        def _hook_snap(req: Any, ctx: Any, s: _PeerControlMockServer) -> Any:
            nonlocal snap_once
            if snap_once:
                snap_once = False
                entered_snap.set()
                assert release_snap.wait(timeout=scaled(10.0))
                new_p = _PeerState(participant="A", connection_id=2, incarnation="inc-2", sample_ns=ms(10).ns)
                return pb.GetSnapshotReply(
                    time=s._time_pb(),
                    consistent=True,
                    settled=True,
                    values=[_peer_values_pb(new_p)],
                )
            return None

        srv4.on_get_snapshot = _hook_snap
        with Control.for_current_run(srv4.address) as c:
            c.peer_handle("A")
            t, snap_outcome = self._spawn_call(lambda: c.snapshot(["A"]))
            self.assertTrue(entered_snap.wait(timeout=scaled(10.0)))
            h2 = c.start_peer("A")
            self.assertEqual(h2.connection_id, 2)
            release_snap.set()
            t.join(timeout=scaled(10.0))
            self.assertIsInstance(snap_outcome.get("exc"), ControlError)
            self.assertEqual(snap_outcome["exc"].reason, "connection-changed")
            # conn=2 was NOT poisoned by stale GetSnapshot!
            self.assertEqual(c.peer_handle("A").connection_id, 2)
            self.assertEqual(c.snapshot(["A"]).peers["A"].connection_id, 2)

        # 5. Race where GetSnapshot observes conn=2 BEFORE start_peer returns conn=2:
        #    start_peer recovers _bound_peers["A"] cleanly to conn=2.
        srv5 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1")],
            next_conn_id=2,
        )
        entered_start_reply = threading.Event()
        release_start_reply = threading.Event()

        def _hook_start_race(req: Any, ctx: Any, s: _PeerControlMockServer) -> Any:
            with s._lock:
                p = _PeerState(participant="A", connection_id=2, incarnation="inc-2", sample_ns=ms(10).ns)
                s.peers["A"] = p
            entered_start_reply.set()
            assert release_start_reply.wait(timeout=scaled(10.0))
            return pb.StartPeerReply(peer="A", connection_id=2, incarnation="inc-2")

        srv5.on_start_peer = _hook_start_race
        with Control.for_current_run(srv5.address) as c:
            c.peer_handle("A")
            t, race_outcome = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered_start_reply.wait(timeout=scaled(10.0)))
            # Observe conn=2 before StartPeer reply returns -> invalidates old conn=1 with observed_connection_id=2.
            with self.assertRaises(ControlError) as early_obs:
                c.snapshot(["A"])
            self.assertEqual(early_obs.exception.reason, "connection-changed")
            release_start_reply.set()
            t.join(timeout=scaled(10.0))
            self.assertNotIn("exc", race_outcome)
            h2 = race_outcome["value"]
            self.assertEqual((h2.connection_id, h2.incarnation), (2, "inc-2"))
            self.assertEqual(c.snapshot(["A"]).peers["A"].connection_id, 2)

    # ------------------------------------------------------------------
    # Unknown outcomes, no auto-resend, and StartPeer error guidance
    # ------------------------------------------------------------------

    def test_unknown_outcomes_never_auto_resend_and_start_peer_guidance(self) -> None:
        srv = self._start()
        with Control.for_current_run(srv.address) as c:
            h_a = c.peer_handle("A")

            for code in (grpc.StatusCode.DEADLINE_EXCEEDED, grpc.StatusCode.UNAVAILABLE):
                def _abort_with(req: Any, ctx: Any, s: _PeerControlMockServer, st: grpc.StatusCode = code) -> Any:
                    ctx.abort(st, "transport failure")

                srv.on_start_peer = _abort_with
                srv.clear_calls()
                with self.assertRaises(ControlError) as sp_err:
                    c.start_peer("C", timeout=scaled(5.0))
                self.assertEqual(sp_err.exception.code, code)
                self.assertEqual(srv.rpc_count("StartPeer"), 1)
                msg = str(sp_err.exception).lower()
                self.assertIn("never retried automatically", msg)
                self.assertIn("already have transmitted externally", msg)
                self.assertIn("cannot be undone", msg)
                self.assertIn("run-1", msg)
                self.assertIn("cleanup", msg)
                self.assertIn("external bus", msg)

                srv.on_stop_peer = _abort_with
                srv.clear_calls()
                with self.assertRaises(ControlError) as st_err:
                    c.stop_peer(h_a, timeout=scaled(5.0))
                self.assertEqual(st_err.exception.code, code)
                self.assertEqual(srv.rpc_count("StopPeer"), 1)

                srv.on_write_bound = _abort_with
                for label, fn in (
                    ("submit_write", lambda: c.low.submit_write({"A": {"x": 1}}, targets={"A": h_a})),
                    ("submit_write_receipt", lambda: c.low.submit_write_receipt({"A": {"x": 1}}, targets={"A": h_a})),
                    ("write", lambda: c.write(updates={"A": {"x": 1}}, step=ms(10), targets={"A": h_a})),
                ):
                    srv.clear_calls()
                    with self.assertRaises(WriteError, msg=label) as w_err:
                        fn()
                    self.assertEqual((w_err.exception.stage, w_err.exception.outcome), ("submit", "unknown"), msg=label)
                    self.assertEqual(srv.rpc_count("WriteBound"), 1, msg=label)

            srv.on_start_peer = None
            srv.on_stop_peer = None
            srv.on_write_bound = None

            # Explicit waits and global stop remain usable after failures.
            paused = c.low.wait_paused(timeout=scaled(5.0))
            self.assertTrue(paused.paused)
            stopped = c.sim.stop()
            self.assertTrue(stopped.ended)

    def test_values_stale_reply_and_delayed_start_peer_non_rollback(self) -> None:
        """Stale GetValues replies must not poison newer bindings, and higher-conn GetValues must
        prevent delayed start_peer rollback."""
        srv = self._start(peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-2", x=20)])

        with Control.for_current_run(srv.address) as c:
            vals_ok = c.values("A")
            assert vals_ok is not None
            self.assertEqual(vals_ok.values["x"], 20)

            # Trace A: stale GetValuesReply (conn=1, old incarnation="inc-1") fails only this caller
            # with stale-connection and leaves Bound(conn=2) healthy.
            def _stale_values(_req: Any, _ctx: Any, _s: _PeerControlMockServer) -> Any:
                return pb.GetValuesReply(
                    has_values=True,
                    incarnation="inc-1",
                    connection_id=1,
                    snapshot=pb.Snapshot(
                        time_ns=ms(10).ns,
                        sequence=1,
                        values=[pb.Value(i=10), pb.Value(b=False), pb.Value(d=0.0), pb.Value(i=0)],
                    ),
                )

            srv.on_get_values = _stale_values
            with self.assertRaises(ControlError) as stale_err:
                c.values("A")
            self.assertEqual(stale_err.exception.reason, "stale-connection")

            srv.on_get_values = None
            vals_after = c.values("A")
            assert vals_after is not None
            self.assertEqual(vals_after.values["x"], 20)

            # Trace B: GetValues observes (conn=4, inc="inc-4") -> records observed_connection_id=4;
            # a delayed StartPeerReply returning conn=3 must NOT roll back past observed conn=4.
            def _higher_values(_req: Any, _ctx: Any, _s: _PeerControlMockServer) -> Any:
                return pb.GetValuesReply(
                    has_values=True,
                    incarnation="inc-4",
                    connection_id=4,
                    snapshot=pb.Snapshot(
                        time_ns=ms(20).ns,
                        sequence=4,
                        values=[pb.Value(i=40), pb.Value(b=False), pb.Value(d=0.0), pb.Value(i=0)],
                    ),
                )

            srv.on_get_values = _higher_values
            with self.assertRaises(ControlError) as adv_err:
                c.values("A")
            self.assertEqual(adv_err.exception.reason, "connection-changed")
            srv.on_get_values = None

            def _delayed_start(req: Any, _ctx: Any, _s: _PeerControlMockServer) -> Any:
                return pb.StartPeerReply(peer=req.peer, connection_id=3, incarnation="inc-3")

            srv.on_start_peer = _delayed_start
            with self.assertRaises(ControlError) as rollback_err:
                c.start_peer("A")
            self.assertEqual(rollback_err.exception.reason, "invalid-peer")
            srv.on_start_peer = None

    def _assert_write_entries_fail_preflight(
        self,
        c: Control,
        peer: str,
        *,
        reason: str,
        targets: Optional[Dict[str, Any]] = None,
        value: int = 1,
        msg: Optional[str] = None,
    ) -> None:
        """Assert all 3 write entry points fail in preflight (`not-sent`) with the exact `reason`."""
        entries = (
            ("write", lambda: c.write(updates={peer: {"x": value}}, step=ms(10), targets=targets)),
            ("submit_write", lambda: c.low.submit_write({peer: {"x": value}}, targets=targets)),
            ("submit_write_receipt", lambda: c.low.submit_write_receipt({peer: {"x": value}}, targets=targets)),
        )
        for label, fn in entries:
            ctx = f"{msg}:{label}" if msg else label
            with self.assertRaises(WriteError, msg=ctx) as err:
                fn()
            self.assertEqual(
                (err.exception.stage, err.exception.outcome, err.exception.reason),
                ("preflight", "not-sent", reason),
                msg=ctx,
            )

    def _spawn_call(self, fn: Callable[[], Any]) -> Tuple[threading.Thread, Dict[str, Any]]:
        box: Dict[str, Any] = {}

        def _worker() -> None:
            try:
                box["value"] = fn()
            except BaseException as exc:
                box["exc"] = exc

        thread = threading.Thread(target=_worker, daemon=True)
        thread.start()
        return thread, box

    def _install_gated_start(
        self,
        srv: _PeerControlMockServer,
        *,
        peer: str = "A",
        connection_id: int = 2,
        incarnation: str = "inc-2",
        reply_incarnation: Optional[str] = None,
        x: int = 25,
        connected: bool = True,
    ) -> Tuple[threading.Event, threading.Event]:
        entered = threading.Event()
        release = threading.Event()
        rep_inc = incarnation if reply_incarnation is None else reply_incarnation

        def _hook(req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
            with s._lock:
                s.peers[req.peer] = _PeerState(
                    participant=req.peer,
                    connection_id=connection_id,
                    incarnation=incarnation,
                    connected=connected,
                    x=x,
                    sample_ns=ms(10).ns,
                )
            entered.set()
            assert release.wait(timeout=scaled(10.0))
            return pb.StartPeerReply(peer=req.peer, connection_id=connection_id, incarnation=rep_inc)

        srv.on_start_peer = _hook
        return entered, release

    def _install_dual_gated_start(
        self,
        srv: _PeerControlMockServer,
        *,
        connection_id: int = 2,
        incarnation: str = "inc-2",
        x: int = 31,
    ) -> Tuple[threading.Event, threading.Event, threading.Event, threading.Event]:
        in1, in2 = threading.Event(), threading.Event()
        go1, go2 = threading.Event(), threading.Event()
        call_idx = [0]
        call_lock = threading.Lock()

        def _hook(req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
            with call_lock:
                call_idx[0] += 1
                idx = call_idx[0]
            if idx == 1:
                with s._lock:
                    s.peers[req.peer] = _PeerState(
                        participant=req.peer,
                        connection_id=connection_id,
                        incarnation=incarnation,
                        x=x,
                        sample_ns=ms(10).ns,
                    )
                in1.set()
                assert go1.wait(timeout=scaled(10.0))
            else:
                in2.set()
                assert go2.wait(timeout=scaled(10.0))
            return pb.StartPeerReply(peer=req.peer, connection_id=connection_id, incarnation=incarnation)

        srv.on_start_peer = _hook
        return in1, in2, go1, go2

    def test_unbound_concurrent_first_bind_and_disconnect_non_rollback(self) -> None:
        """Unbound start_peer() racing with concurrent reader first-bind succeeds in place
        (0 extra ListPeers) and preserves concurrent stop_peer() disconnect."""
        # 1. Unbound -> reader first-binds (2, "inc-2") -> start_peer resumes and claims in place.
        srv1 = self._start(peers=[], next_conn_id=2)
        entered1, release1 = self._install_gated_start(srv1, connection_id=2, incarnation="inc-2", x=25)
        with Control.for_current_run(srv1.address) as c:
            t1, out1 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered1.wait(timeout=scaled(10.0)))
            h_reader = c.peer_handle("A")
            self.assertEqual((h_reader.connection_id, h_reader.incarnation), (2, "inc-2"))
            list_count_before = srv1.rpc_count("ListPeers")

            release1.set()
            t1.join(timeout=scaled(10.0))
            self.assertNotIn("exc", out1)
            h_started = out1["value"]
            self.assertEqual((h_started.connection_id, h_started.incarnation), (2, "inc-2"))
            vals = c.values("A")
            assert vals is not None
            self.assertEqual(vals.values["x"], 25)
            self.assertEqual(srv1.rpc_count("ListPeers"), list_count_before)
            self.assertTrue(h_started.write({"x": 26}, step=ms(10)).ok)
            self.assertEqual(h_started.stop().connection_id, 2)

        # 2. Unbound -> reader first-binds (2, "inc-2") -> stop_peer -> start_peer resumes:
        #    must NOT roll back connected=False.
        srv2 = self._start(peers=[], next_conn_id=2)
        entered2, release2 = self._install_gated_start(srv2, connection_id=2, incarnation="inc-2", x=20)
        with Control.for_current_run(srv2.address) as c:
            t2, out2 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered2.wait(timeout=scaled(10.0)))
            self.assertEqual(c.peer_handle("A").stop().connection_id, 2)
            release2.set()
            t2.join(timeout=scaled(10.0))
            self.assertNotIn("exc", out2)
            with self.assertRaises(ControlError) as disc_err:
                c.peer_handle("A")
            self.assertEqual(disc_err.exception.reason, "peer-disconnected")

        # 3. Unbound -> concurrent stop_peer(PeerHandle(run, "A", 2, "inc-2")) WITHOUT prior reader
        #    -> start_peer resumes -> connected=False preserved (and stale conn=2 behind stopped conn=3 rejected).
        srv3 = self._start(peers=[], next_conn_id=2)
        entered3, release3 = self._install_gated_start(srv3, connection_id=2, incarnation="inc-2", x=20)
        with Control.for_current_run(srv3.address) as c:
            t3, out3 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered3.wait(timeout=scaled(10.0)))
            assert c.run is not None
            ext_h2 = PeerHandle(run=c.run, peer="A", connection_id=2, incarnation="inc-2")
            self.assertEqual(c.stop_peer(ext_h2).connection_id, 2)
            release3.set()
            t3.join(timeout=scaled(10.0))
            self.assertNotIn("exc", out3)
            with self.assertRaises(ControlError) as disc_err3:
                c.peer_handle("A")
            self.assertEqual(disc_err3.exception.reason, "peer-disconnected")
            with self.assertRaises(WriteError) as w_disc:
                c.write(updates={"A": {"x": 21}}, step=ms(10))
            self.assertEqual(w_disc.exception.reason, "peer-disconnected")

        # 4. Pre-bound conn=1 -> start_peer paused -> server disconnects conn=2 -> snapshot observes
        #    (2, "inc-2", connected=False) -> start_peer resumes -> connected=False preserved.
        srv4 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
            next_conn_id=2,
        )
        entered4, release4 = self._install_gated_start(
            srv4, connection_id=2, incarnation="inc-2", connected=False, x=20
        )
        with Control.for_current_run(srv4.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            t4, out4 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(entered4.wait(timeout=scaled(10.0)))
            with self.assertRaises(ControlError) as inv_disc:
                c.snapshot(["A"])
            self.assertEqual(inv_disc.exception.reason, "connection-changed")
            release4.set()
            t4.join(timeout=scaled(10.0))
            self.assertNotIn("exc", out4)
            with self.assertRaises(ControlError) as disc_err4:
                c.peer_handle("A")
            self.assertEqual(disc_err4.exception.reason, "peer-disconnected")

    def test_duplicate_concurrent_start_peer_and_prebound_rejection(self) -> None:
        """Duplicate concurrent start_peer() replies for the same connection_id are rejected across
        Pending promotion, reader first-bind, and ListPeers disconnect; pre-bound same/older rejected."""
        # 1. Pending(2) -> reader promotes -> duplicate T2 rejected.
        srv1 = self._start(peers=[], next_conn_id=2)
        in1, in2, go1, go2 = self._install_dual_gated_start(srv1, connection_id=2, incarnation="inc-2", x=31)
        with Control.for_current_run(srv1.address) as c:
            th1, box1 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in1.wait(timeout=scaled(10.0)))
            th2, box2 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in2.wait(timeout=scaled(10.0)))

            go1.set()
            th1.join(timeout=scaled(10.0))
            self.assertNotIn("exc", box1)
            v1 = c.values("A")
            assert v1 is not None
            self.assertEqual(v1.values["x"], 31)
            list_count = srv1.rpc_count("ListPeers")

            go2.set()
            th2.join(timeout=scaled(10.0))
            self.assertIsInstance(box2.get("exc"), ControlError)
            self.assertEqual(box2["exc"].reason, "invalid-peer")
            self.assertEqual(srv1.rpc_count("ListPeers"), list_count)
            self.assertTrue(box1["value"].write({"x": 32}, step=ms(10)).ok)

        # 2. Reader first-binds -> T1 claims -> duplicate T2 rejected.
        srv2 = self._start(peers=[], next_conn_id=2)
        in1, in2, go1, go2 = self._install_dual_gated_start(srv2, connection_id=2, incarnation="inc-2", x=33)
        with Control.for_current_run(srv2.address) as c:
            th1, box1 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in1.wait(timeout=scaled(10.0)))
            th2, box2 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in2.wait(timeout=scaled(10.0)))
            self.assertEqual(c.peer_handle("A").connection_id, 2)

            go1.set()
            th1.join(timeout=scaled(10.0))
            self.assertNotIn("exc", box1)
            go2.set()
            th2.join(timeout=scaled(10.0))
            self.assertIsInstance(box2.get("exc"), ControlError)
            self.assertEqual(box2["exc"].reason, "invalid-peer")
            self.assertTrue(box1["value"].write({"x": 34}, step=ms(10)).ok)

        # 3. Promoted -> unscoped ListPeers observes disconnect -> claimed_by_start preserved -> T2 rejected.
        srv3 = self._start(
            peers=[_PeerState(participant="B", connection_id=1, incarnation="inc-b1")],
            next_conn_id=2,
        )
        in1, in2, go1, go2 = self._install_dual_gated_start(srv3, connection_id=2, incarnation="inc-2", x=35)
        with Control.for_current_run(srv3.address) as c:
            th1, box1 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in1.wait(timeout=scaled(10.0)))
            th2, box2 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(in2.wait(timeout=scaled(10.0)))

            go1.set()
            th1.join(timeout=scaled(10.0))
            self.assertNotIn("exc", box1)
            assert c.values("A") is not None
            with srv3._lock:
                srv3.peers["A"].connected = False
            snap_c = c.snapshot()
            self.assertFalse(snap_c.peers["A"].connected)
            self.assertTrue(snap_c.peers["B"].connected)

            go2.set()
            th2.join(timeout=scaled(10.0))
            self.assertIsInstance(box2.get("exc"), ControlError)
            self.assertEqual(box2["exc"].reason, "invalid-peer")
            with self.assertRaises(ControlError) as still_disc:
                c.peer_handle("A")
            self.assertEqual(still_disc.exception.reason, "peer-disconnected")

        # 4. Pre-bound (2, "inc-2") BEFORE start_peer() -> same conn=2 and stale conn=1 both rejected.
        srv4 = self._start(
            peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-2", x=40)],
            next_conn_id=3,
        )
        with Control.for_current_run(srv4.address) as c:
            h_pre = c.peer_handle("A")
            for bad_conn, bad_inc in ((2, "inc-2"), (1, "inc-1")):
                srv4.on_start_peer = lambda req, _ctx, _s, bc=bad_conn, bi=bad_inc: pb.StartPeerReply(
                    peer=req.peer, connection_id=bc, incarnation=bi
                )
                with self.assertRaises(ControlError) as pre_err:
                    c.start_peer("A")
                self.assertEqual(pre_err.exception.reason, "invalid-peer")
            srv4.on_start_peer = None
            v4 = c.values("A")
            assert v4 is not None
            self.assertEqual(v4.values["x"], 40)
            self.assertTrue(h_pre.write({"x": 41}, step=ms(10)).ok)

    def test_invalidation_watermark_and_unrelated_peer_isolation(self) -> None:
        """Order-controlled tests for:
        1. Conflicting incarnation on concurrent first-bind AND on mid-RPC connection-changed(obs=2).
        2. Monotonic _InvalidatedPeer watermark advancement on newer observations (conn=3 > obs=2)
           preventing delayed StartPeerReply(conn=2) rollback.
        3. Pre-existing connection-changed(obs=2) rejecting conn=2 while accepting conn=3.
        4. Unrelated invalidated peer B must NOT poison values("A") or snapshot(["A"]) after start_peer("A").
        """
        # 1a. Concurrent first-bind (2, "inc-2") vs conflicting StartPeerReply(2, "inc-bogus").
        srv1a = self._start(peers=[], next_conn_id=2)
        e1a, g1a = self._install_gated_start(
            srv1a, connection_id=2, incarnation="inc-2", reply_incarnation="inc-bogus", x=50
        )
        with Control.for_current_run(srv1a.address) as c:
            th, box = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(e1a.wait(timeout=scaled(10.0)))
            self.assertEqual(c.peer_handle("A").incarnation, "inc-2")
            g1a.set()
            th.join(timeout=scaled(10.0))
            self.assertIsInstance(box.get("exc"), ControlError)
            self.assertEqual(box["exc"].reason, "invalid-peer")
            v = c.values("A")
            assert v is not None
            self.assertEqual(v.values["x"], 50)

        # 1b. Bound(1) -> start_peer paused -> values observes (2, "inc-2") -> StartPeerReply(2, "inc-bogus") rejected.
        srv1b = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
            next_conn_id=2,
        )
        e1b, g1b = self._install_gated_start(
            srv1b, connection_id=2, incarnation="inc-2", reply_incarnation="inc-bogus", x=20
        )
        with Control.for_current_run(srv1b.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            th, box = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(e1b.wait(timeout=scaled(10.0)))
            with self.assertRaises(ControlError) as drift_err:
                c.values("A")
            self.assertEqual(drift_err.exception.reason, "connection-changed")
            g1b.set()
            th.join(timeout=scaled(10.0))
            self.assertIsInstance(box.get("exc"), ControlError)
            self.assertEqual(box["exc"].reason, "invalid-peer")
            # Original connection-changed invalidation remains intact (not replaced by poisoned Pending).
            with self.assertRaises(ControlError) as still_inv:
                c.values("A")
            self.assertEqual(still_inv.exception.reason, "connection-changed")

        # 2. Two in-flight readers capture Bound(1): R1 observes conn=2, R2 observes conn=3;
        #    delayed StartPeerReply(conn=2) MUST be rejected (no rollback behind conn=3).
        srv2 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
            next_conn_id=2,
        )
        e2_start, g2_start = self._install_gated_start(srv2, connection_id=2, incarnation="inc-2", x=20)
        r2_in = threading.Event()
        r2_go = threading.Event()
        snap_calls = [0]
        snap_lock = threading.Lock()
        r2_served_gen: List[Tuple[int, str]] = []

        def _hook_snap_2(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
            with snap_lock:
                snap_calls[0] += 1
                idx = snap_calls[0]
            if idx == 1:
                r2_in.set()
                assert r2_go.wait(timeout=scaled(10.0))
                with s._lock:
                    p = s.peers["A"]
                    r2_served_gen.append((p.connection_id, p.incarnation))
            return None

        srv2.on_get_snapshot = _hook_snap_2
        with Control.for_current_run(srv2.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            # Launch R2 first so it captures Bound(1) before invalidation and waits mid-GetSnapshot.
            th_r2, box_r2 = self._spawn_call(lambda: c.snapshot(["A"]))
            self.assertTrue(r2_in.wait(timeout=scaled(10.0)))

            # Start T1 (pre_max_conn=1), pauses before returning (2, "inc-2").
            th_start, box_start = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(e2_start.wait(timeout=scaled(10.0)))

            # R1 observes conn=2 -> sets _InvalidatedPeer(connection-changed, obs=2).
            with self.assertRaises(ControlError) as r1_err:
                c.snapshot(["A"])
            self.assertEqual(r1_err.exception.reason, "connection-changed")

            # Advance server to conn=3 and release R2 -> watermark MUST advance to obs=3!
            with srv2._lock:
                srv2.peers["A"] = _PeerState(
                    participant="A", connection_id=3, incarnation="inc-3", x=30, sample_ns=ms(10).ns
                )
            r2_go.set()
            th_r2.join(timeout=scaled(10.0))
            self.assertEqual(r2_served_gen, [(3, "inc-3")])
            self.assertIsInstance(box_r2.get("exc"), ControlError)
            self.assertEqual(box_r2["exc"].reason, "connection-changed")

            # Release delayed StartPeerReply(2, "inc-2") -> MUST be rejected (cannot roll back behind 3).
            g2_start.set()
            th_start.join(timeout=scaled(10.0))
            self.assertIsInstance(box_start.get("exc"), ControlError)
            self.assertEqual(box_start["exc"].reason, "invalid-peer")
            self.assertIn("already observed 3", str(box_start["exc"]))

        # 3. Pre-existing connection-changed(obs=2) BEFORE start_peer(): conn=2 rejected, conn=3 accepted.
        srv3 = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
            next_conn_id=3,
        )
        with Control.for_current_run(srv3.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            with srv3._lock:
                srv3.peers["A"] = _PeerState(
                    participant="A", connection_id=2, incarnation="inc-2", x=20, sample_ns=ms(10).ns
                )
            with self.assertRaises(ControlError) as drift_err3:
                c.values("A")
            self.assertEqual(drift_err3.exception.reason, "connection-changed")

            srv3.on_start_peer = lambda req, _ctx, _s: pb.StartPeerReply(
                peer=req.peer, connection_id=2, incarnation="inc-2"
            )
            with self.assertRaises(ControlError) as same_inv:
                c.start_peer("A")
            self.assertEqual(same_inv.exception.reason, "invalid-peer")

            def _hook_start_3_ok(req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                with s._lock:
                    s.peers[req.peer] = _PeerState(
                        participant=req.peer, connection_id=3, incarnation="inc-3", x=60, sample_ns=ms(10).ns
                    )
                return pb.StartPeerReply(peer=req.peer, connection_id=3, incarnation="inc-3")

            srv3.on_start_peer = _hook_start_3_ok
            h3 = c.start_peer("A")
            self.assertEqual((h3.connection_id, h3.incarnation), (3, "inc-3"))
            v3 = c.values("A")
            assert v3 is not None
            self.assertEqual(v3.values["x"], 60)
            self.assertTrue(h3.write({"x": 61}, step=ms(10)).ok)

        # 4. Unrelated invalidated peer B must NOT poison values("A") or snapshot(["A"]) after start_peer("A").
        srv4 = self._start(
            peers=[
                _PeerState(participant="A", connection_id=1, incarnation="inc-a1", x=10),
                _PeerState(participant="B", connection_id=2, incarnation="inc-b1", x=20),
            ],
            next_conn_id=4,
        )
        with Control.for_current_run(srv4.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            self.assertEqual(c.peer_handle("B").connection_id, 2)
            # Invalidate unrelated peer B.
            with srv4._lock:
                srv4.peers["B"] = _PeerState(
                    participant="B", connection_id=3, incarnation="inc-b2", x=99, sample_ns=ms(10).ns
                )
            with self.assertRaises(ControlError) as b_inv:
                c.values("B")
            self.assertEqual(b_inv.exception.reason, "connection-changed")

            # Restart A explicitly via start_peer("A") -> values("A") and snapshot(["A"]) MUST succeed!
            h_a2 = c.start_peer("A", initial_inputs={"x": 77})
            self.assertEqual(h_a2.connection_id, 4)
            v_a = c.values("A")
            assert v_a is not None
            self.assertEqual(v_a.values["x"], 77)
            snap_a = c.snapshot(["A"])
            self.assertEqual(snap_a.peers["A"].connection_id, 4)
            self.assertTrue(h_a2.write({"x": 78}, step=ms(10)).ok)
            # B itself remains persistently invalidated (0 extra RPCs).
            with self.assertRaises(ControlError) as b_still:
                c.values("B")
            self.assertEqual(b_still.exception.reason, "connection-changed")

    def test_stop_watermark_negative_and_positive_contrasts(self) -> None:
        """Unbound stop_peer(2, inc-2) rejects stale/conflicting observations at <=2 and clamps
        resurrected conn=2 to disconnected, while allowing genuine first observation at conn=3."""
        # Negative contrast: unbound peer stopped via stop_peer(2, "inc-2") -> stale ListPeers MUST NOT
        # roll back to conn=1, bind conflicting inc, or resurrect connected=True on conn=2.
        srv5 = self._start(
            peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-2", x=20)],
            next_conn_id=3,
        )
        with Control.for_current_run(srv5.address) as c:
            assert c.run is not None
            h_ext = PeerHandle(run=c.run, peer="A", connection_id=2, incarnation="inc-2")
            self.assertEqual(c.stop_peer(h_ext).connection_id, 2)

            # Stale ListPeers returning conn=1 (older than stopped conn=2) -> rejected, not bound.
            srv5.on_list_peers = lambda _req, _ctx, _s: pb.ListPeersReply(
                peers=[_peer_info_pb(_PeerState(participant="A", connection_id=1, incarnation="inc-1"))]
            )
            with self.assertRaises(ControlError) as stale_lp:
                c.peer_handle("A")
            self.assertEqual(stale_lp.exception.reason, "connection-changed")

            # Conflicting incarnation at stopped conn=2 -> rejected, not bound.
            srv5.on_list_peers = lambda _req, _ctx, _s: pb.ListPeersReply(
                peers=[_peer_info_pb(_PeerState(participant="A", connection_id=2, incarnation="inc-bogus"))]
            )
            with self.assertRaises(ControlError) as bad_inc_lp:
                c.peer_handle("A")
            self.assertEqual(bad_inc_lp.exception.reason, "incarnation-changed")

            # Stale ListPeers returning (2, "inc-2", connected=True) -> clamped to connected=False!
            srv5.on_list_peers = lambda _req, _ctx, _s: pb.ListPeersReply(
                peers=[_peer_info_pb(_PeerState(participant="A", connection_id=2, incarnation="inc-2", connected=True))]
            )
            with self.assertRaises(ControlError) as clamped_disc:
                c.peer_handle("A")
            self.assertEqual(clamped_disc.exception.reason, "peer-disconnected")
            with self.assertRaises(WriteError) as clamped_write:
                c.write(updates={"A": {"x": 22}}, step=ms(10))
            self.assertEqual(clamped_write.exception.reason, "peer-disconnected")
            srv5.on_list_peers = None

        # 5b. Positive contrast to stop-watermark guard: unbound peer stopped via stop_peer(2, "inc-2") -> first
        #     observation is genuine next generation (3, "inc-3") without re-observing conn=2 ->
        #     initial bind, values(), write(), and stop_peer() all succeed targeting generation 3.
        srv5b = self._start(
            peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-2", x=20)],
            next_conn_id=3,
        )
        with Control.for_current_run(srv5b.address) as c:
            assert c.run is not None
            h_ext2 = PeerHandle(run=c.run, peer="A", connection_id=2, incarnation="inc-2")
            self.assertEqual(c.stop_peer(h_ext2).connection_id, 2)

            with srv5b._lock:
                srv5b.peers["A"] = _PeerState(
                    participant="A",
                    connection_id=3,
                    incarnation="inc-3",
                    connected=True,
                    x=33,
                    sample_ns=ms(10).ns,
                )
            h_a3 = c.peer_handle("A")
            self.assertEqual((h_a3.connection_id, h_a3.incarnation), (3, "inc-3"))
            vals_a3 = c.values("A")
            self.assertIsNotNone(vals_a3)
            assert vals_a3 is not None
            self.assertEqual(vals_a3.values["x"], 33)
            srv5b.clear_calls()
            op_a3 = h_a3.write({"x": 34}, step=ms(10))
            self.assertTrue(op_a3.ok)
            wb_req = next(payload for name, payload, _ in srv5b.calls if name == "WriteBound")
            self.assertEqual([(t.peer, t.connection_id, t.incarnation) for t in wb_req.targets], [("A", 3, "inc-3")])
            stopped_a3 = h_a3.stop()
            self.assertEqual((stopped_a3.connection_id, stopped_a3.incarnation), (3, "inc-3"))

    def test_stop_peer_newer_generation_and_incarnation_recovery(self) -> None:
        """Explicit start_peer() recovery from incarnation-changed, plus stop_peer() confirming a newer
        generation or same-conn incarnation mismatch invalidating Bound(1) and Pending(1) with 0 RPCs."""
        # 6. incarnation-changed(obs=1) -> in-flight start_peer("A") returning (2, "inc-2")
        #    while unrelated ListPeers observes A at (2, "inc-2") -> start_peer MUST succeed!
        srv6 = self._start(
            peers=[
                _PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10),
                _PeerState(participant="B", connection_id=10, incarnation="inc-b1", x=5),
            ],
            next_conn_id=2,
        )
        e6, g6 = self._install_gated_start(srv6, connection_id=2, incarnation="inc-2", x=88)
        with Control.for_current_run(srv6.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            # Trigger incarnation-changed at obs=1.
            with srv6._lock:
                srv6.peers["A"].incarnation = "inc-1-corrupt"
            with self.assertRaises(ControlError) as inc_err6:
                c.values("A")
            self.assertEqual(inc_err6.exception.reason, "incarnation-changed")

            # Start explicit recovery via start_peer("A") (pre_max_conn=1); server now has (2, "inc-2").
            th6, box6 = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(e6.wait(timeout=scaled(10.0)))
            # Unrelated c.values("B") runs ListPeers and advances A's invalidation watermark to obs=2.
            v_b6 = c.values("B")
            assert v_b6 is not None
            self.assertEqual(v_b6.values["x"], 5)

            g6.set()
            th6.join(timeout=scaled(10.0))
            self.assertNotIn("exc", box6)
            h_a6 = box6["value"]
            self.assertEqual((h_a6.connection_id, h_a6.incarnation), (2, "inc-2"))
            v_a6 = c.values("A")
            assert v_a6 is not None
            self.assertEqual(v_a6.values["x"], 88)
            self.assertTrue(h_a6.write({"x": 89}, step=ms(10)).ok)

        # 7. stop_peer() confirming a newer generation (or same-conn incarnation mismatch) on a
        #    Control that holds Bound(1) or Pending(1) must invalidate the stale binding immediately
        #    (0 RPCs on subsequent peer_handle / values / implicit writes) while allowing start_peer(3).
        for mode in ("bound", "pending"):
            srv7 = self._start(
                peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)]
                if mode == "bound"
                else [],
                next_conn_id=1 if mode == "pending" else 2,
            )
            with Control.for_current_run(srv7.address) as c:
                if mode == "bound":
                    self.assertEqual(c.peer_handle("A").connection_id, 1)
                else:
                    srv7.next_gen_seq = 1
                    h_p1 = c.start_peer("A")
                    self.assertEqual((h_p1.connection_id, h_p1.incarnation), (1, "inc-1"))

                # External actor restarts A to (2, "inc-2"); caller stops gen 2 via this Control.
                with srv7._lock:
                    srv7.peers["A"] = _PeerState(
                        participant="A",
                        connection_id=2,
                        incarnation="inc-2",
                        connected=True,
                        x=20,
                        sample_ns=ms(10).ns,
                    )
                    srv7.next_conn_id = 3
                    srv7.next_gen_seq = 3
                assert c.run is not None
                h_ext2 = PeerHandle(run=c.run, peer="A", connection_id=2, incarnation="inc-2")
                self.assertEqual(c.stop_peer(h_ext2).connection_id, 2)

                srv7.clear_calls()
                with self.assertRaises(ControlError, msg=mode) as ph_err:
                    c.peer_handle("A")
                self.assertEqual(ph_err.exception.reason, "connection-changed", msg=mode)
                with self.assertRaises(ControlError, msg=mode) as val_err:
                    c.values("A")
                self.assertEqual(val_err.exception.reason, "connection-changed", msg=mode)
                self._assert_write_entries_fail_preflight(
                    c, "A", reason="connection-changed", value=21, msg=mode
                )
                self.assertEqual(srv7.rpc_names(), [], msg=mode)

                # Explicit recovery via start_peer("A") -> conn=3 succeeds cleanly.
                h_a3 = c.start_peer("A", initial_inputs={"x": 35})
                self.assertEqual(h_a3.connection_id, 3)
                v_a3 = c.values("A")
                assert v_a3 is not None
                self.assertEqual(v_a3.values["x"], 35)
                self.assertTrue(h_a3.write({"x": 36}, step=ms(10)).ok)

        # Same-connection incarnation mismatch observed via stop_peer() also invalidates Bound(1).
        srv7b = self._start(
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
            next_conn_id=2,
        )
        with Control.for_current_run(srv7b.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            with srv7b._lock:
                srv7b.peers["A"].incarnation = "inc-other"
            assert c.run is not None
            h_other = PeerHandle(run=c.run, peer="A", connection_id=1, incarnation="inc-other")
            self.assertEqual(c.stop_peer(h_other).incarnation, "inc-other")

            srv7b.clear_calls()
            with self.assertRaises(ControlError) as inc_ph:
                c.peer_handle("A")
            self.assertEqual(inc_ph.exception.reason, "incarnation-changed")
            self._assert_write_entries_fail_preflight(
                c, "A", reason="incarnation-changed", value=12, msg="same-conn-inc"
            )
            self.assertEqual(srv7b.rpc_names(), [])

    def test_dynamic_targets_mapping_single_pass_across_write_entries(self) -> None:
        """All 3 write entry points must read `targets.items()` once, keep validated peer/run
        coupled to transmitted `(incarnation, connection_id)`, reject normalized duplicate keys
        across mixed `PeerHandle`/tuple specs with 0 RPCs, and keep subsequent operations healthy."""

        class _FlippingTargetsMapping(Mapping):
            def __init__(self, first: Sequence[Tuple[Any, Any]], second: Sequence[Tuple[Any, Any]]) -> None:
                self._first = tuple(first)
                self._second = tuple(second)
                self.items_calls = 0

            def __getitem__(self, key: Any) -> Any:
                for k, v in self._first:
                    if k == key:
                        return v
                raise KeyError(key)

            def __iter__(self):
                return (k for k, _ in self._first)

            def __len__(self) -> int:
                return len(self._first)

            def items(self):  # type: ignore[override]
                self.items_calls += 1
                return list(self._first if self.items_calls == 1 else self._second)

        srv1 = self._start(
            run_id="run-1",
            peers=[
                _PeerState(participant="A", connection_id=2, incarnation="inc-a2", x=10),
                _PeerState(participant="B", connection_id=3, incarnation="inc-b3", x=20),
            ],
            next_conn_id=4,
        )
        h_r2_a = PeerHandle(run="run-2", peer="A", connection_id=9, incarnation="inc-r2-a")
        h_r2_b = PeerHandle(run="run-2", peer="B", connection_id=8, incarnation="inc-r2-b")

        with Control.for_current_run(srv1.address) as c1:
            h_r1_a = c1.peer_handle("A")
            h_r1_b = c1.peer_handle("B")

            # 1. Pass 1 valid R1/A handle, pass 2 foreign R2/B handle -> 1 pass, transmits R1/A only.
            for label, expected_x, invoke in (
                ("write", 31, lambda t: c1.write(updates={"A": {"x": 31}}, step=ms(10), targets=t)),
                ("submit_write", 32, lambda t: c1.low.wait(c1.low.submit_write({"A": {"x": 32}}, targets=t), until="done")),
                ("submit_write_receipt", 33, lambda t: c1.low.wait(c1.low.submit_write_receipt({"A": {"x": 33}}, targets=t).seq, until="done")),
            ):
                flip_ok = _FlippingTargetsMapping([(_StrSub("A"), h_r1_a)], [("A", h_r2_b)])
                srv1.clear_calls()
                op = invoke(flip_ok)
                self.assertEqual(flip_ok.items_calls, 1, msg=label)
                self.assertTrue(op.ok, msg=label)
                wb_reqs = [payload for name, payload, _ in srv1.calls if name == "WriteBound"]
                self.assertEqual(len(wb_reqs), 1, msg=label)
                self.assertEqual(
                    [(t.peer, t.connection_id, t.incarnation) for t in wb_reqs[0].targets],
                    [("A", 2, "inc-a2")],
                    msg=label,
                )
                vals_step = c1.values("A")
                self.assertIsNotNone(vals_step, msg=label)
                assert vals_step is not None
                self.assertEqual(vals_step.values["x"], expected_x, msg=label)

            # 2. Pass 1 cross-run R2/A handle, pass 2 valid R1/A handle -> 1 pass, run-changed, 0 RPCs.
            for label, invoke in (
                ("write", lambda t: c1.write(updates={"A": {"x": 40}}, step=ms(10), targets=t)),
                ("submit_write", lambda t: c1.low.submit_write({"A": {"x": 40}}, targets=t)),
                ("submit_write_receipt", lambda t: c1.low.submit_write_receipt({"A": {"x": 40}}, targets=t)),
            ):
                flip_run = _FlippingTargetsMapping([("A", h_r2_a)], [("A", h_r1_a)])
                srv1.clear_calls()
                with self.assertRaises(WriteError, msg=label) as run_err:
                    invoke(flip_run)
                self.assertEqual(flip_run.items_calls, 1, msg=label)
                self.assertEqual(
                    (run_err.exception.stage, run_err.exception.outcome, run_err.exception.reason),
                    ("preflight", "not-sent", "run-changed"),
                    msg=label,
                )
                self.assertEqual(srv1.rpc_names(), [], msg=label)

            # 3. Pass 1 mismatched peer R1/B under key "A", pass 2 valid R1/A -> 1 pass, ValueError, 0 RPCs.
            for label, invoke in (
                ("write", lambda t: c1.write(updates={"A": {"x": 41}}, step=ms(10), targets=t)),
                ("submit_write", lambda t: c1.low.submit_write({"A": {"x": 41}}, targets=t)),
                ("submit_write_receipt", lambda t: c1.low.submit_write_receipt({"A": {"x": 41}}, targets=t)),
            ):
                flip_peer = _FlippingTargetsMapping([("A", h_r1_b)], [("A", h_r1_a)])
                srv1.clear_calls()
                with self.assertRaises(ValueError, msg=label):
                    invoke(flip_peer)
                self.assertEqual(flip_peer.items_calls, 1, msg=label)
                self.assertEqual(srv1.rpc_names(), [], msg=label)

            # 4. Normalized duplicate keys across mixed PeerHandle + tuple specs (both orders) -> ValueError, 0 RPCs.
            for order_label, pairs in (
                ("handle-then-tuple", [(_StrSub("A"), h_r1_a), ("A", ("inc-a2", 2))]),
                ("tuple-then-handle", [("A", ("inc-a2", 2)), (_StrSub("A"), h_r1_a)]),
            ):
                dup = _DupKeyMapping(pairs)
                for label, invoke in (
                    ("write", lambda t: c1.write(updates={"A": {"x": 42}}, step=ms(10), targets=t)),
                    ("submit_write", lambda t: c1.low.submit_write({"A": {"x": 42}}, targets=t)),
                    ("submit_write_receipt", lambda t: c1.low.submit_write_receipt({"A": {"x": 42}}, targets=t)),
                ):
                    srv1.clear_calls()
                    with self.assertRaises(ValueError, msg=f"{order_label}:{label}") as dup_err:
                        invoke(dup)
                    self.assertIn("duplicate target peer", str(dup_err.exception))
                    self.assertEqual(srv1.rpc_names(), [], msg=f"{order_label}:{label}")

            # 5. Unpinned Control (post-Ping run check) still rejects cross-run flipping mapping with 0 WriteBound.
            with Control(srv1.address) as c_unpinned:
                flip_unpinned = _FlippingTargetsMapping([("A", h_r2_a)], [("A", h_r1_a)])
                srv1.clear_calls()
                with self.assertRaises(WriteError) as unp_err:
                    c_unpinned.low.submit_write_receipt({"A": {"x": 43}}, targets=flip_unpinned)
                self.assertEqual(flip_unpinned.items_calls, 1)
                self.assertEqual(
                    (unp_err.exception.stage, unp_err.exception.outcome, unp_err.exception.reason),
                    ("preflight", "not-sent", "run-changed"),
                )
                self.assertEqual(srv1.rpc_count("WriteBound"), 0)

            # 6. Next valid operations on c1 succeed cleanly after all rejections.
            self.assertTrue(h_r1_a.write({"x": 45}, step=ms(10)).ok)
            vals_after = c1.values("A")
            self.assertIsNotNone(vals_after)
            assert vals_after is not None
            self.assertEqual(vals_after.values["x"], 45)
            self.assertTrue(c1.sim.stop().ended)

    def test_forward_generation_invalidation_no_rollback_on_pending_and_bound(self) -> None:
        """Late-arriving snapshot/values observing a forward generation, same-conn disconnect, or
        incarnation conflict must monotonically invalidate/disconnect concurrent Pending(2)/Bound(2)
        without letting delayed start_peer(3) roll back behind observed conn=4 or letting stale
        obs_conn < existing.connection_id poison a healthy generation."""
        for read_path in ("snapshot", "values"):
            for target_state in ("pending", "bound"):
                srv = self._start(
                    peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
                    next_conn_id=2,
                )
                r1_entered = threading.Event()
                r1_release = threading.Event()

                def _gated_read(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                    r1_entered.set()
                    self.assertTrue(r1_release.wait(timeout=scaled(10.0)))
                    with s._lock:
                        st = s.peers["A"]
                        if read_path == "snapshot":
                            return pb.GetSnapshotReply(
                                time=s._time_pb(),
                                consistent=True,
                                settled=True,
                                values=[_peer_values_pb(st)],
                            )
                        return pb.GetValuesReply(
                            has_values=True,
                            incarnation=st.incarnation,
                            connection_id=st.connection_id,
                            snapshot=_snapshot_pb(st),
                        )

                with Control.for_current_run(srv.address) as c:
                    self.assertEqual(c.peer_handle("A").connection_id, 1)
                    if read_path == "snapshot":
                        srv.on_get_snapshot = _gated_read
                    else:
                        srv.on_get_values = _gated_read

                    th_r1, box_r1 = self._spawn_call(
                        (lambda: c.snapshot(["A"])) if read_path == "snapshot" else (lambda: c.values("A"))
                    )
                    self.assertTrue(r1_entered.wait(timeout=scaled(10.0)))
                    srv.on_get_snapshot = None
                    srv.on_get_values = None

                    # T1 advances A to Pending(2) (and optionally promotes to Bound(2)).
                    srv.next_gen_seq = 2
                    h_a2 = c.start_peer("A", initial_inputs={"x": 20})
                    self.assertEqual((h_a2.connection_id, h_a2.incarnation), (2, "inc-2"))
                    if target_state == "bound":
                        v2 = c.values("A")
                        assert v2 is not None
                        self.assertEqual(v2.values["x"], 20)

                    # T2 starts A -> conn=3 but pauses before returning to Control.
                    t2_entered, t2_release = self._install_gated_start(
                        srv, connection_id=3, incarnation="inc-3", x=30
                    )
                    th_t2, box_t2 = self._spawn_call(lambda: c.start_peer("A"))
                    self.assertTrue(t2_entered.wait(timeout=scaled(10.0)))

                    # Server advances A further to conn=4 before R1 observes it.
                    with srv._lock:
                        srv.peers["A"] = _PeerState(
                            participant="A",
                            connection_id=4,
                            incarnation="inc-4",
                            connected=True,
                            x=40,
                            sample_ns=ms(10).ns,
                        )
                        srv.next_conn_id = 5
                        srv.next_gen_seq = 5

                    r1_release.set()
                    th_r1.join(timeout=scaled(10.0))
                    self.assertIn("exc", box_r1, msg=f"{read_path}:{target_state}")
                    self.assertEqual(box_r1["exc"].reason, "connection-changed", msg=f"{read_path}:{target_state}")

                    # Immediate peer_handle / implicit write fail with 0 RPCs (no stale conn=2!).
                    srv.clear_calls()
                    with self.assertRaises(ControlError, msg=f"{read_path}:{target_state}") as ph_err:
                        c.peer_handle("A")
                    self.assertEqual(ph_err.exception.reason, "connection-changed")
                    self._assert_write_entries_fail_preflight(
                        c, "A", reason="connection-changed", value=41, msg=f"{read_path}:{target_state}"
                    )
                    self.assertEqual(srv.rpc_names(), [], msg=f"{read_path}:{target_state}")

                    # Delayed T2(conn=3) MUST be rejected rather than rolling back behind conn=4.
                    t2_release.set()
                    th_t2.join(timeout=scaled(10.0))
                    self.assertIn("exc", box_t2, msg=f"{read_path}:{target_state}")
                    self.assertEqual(box_t2["exc"].reason, "invalid-peer", msg=f"{read_path}:{target_state}")

                    # Fresh start_peer("A") advancing to conn=5 recovers cleanly.
                    srv.on_start_peer = None
                    h_a5 = c.start_peer("A", initial_inputs={"x": 55})
                    self.assertEqual(h_a5.connection_id, 5)
                    self.assertTrue(h_a5.write({"x": 56}, step=ms(10)).ok)

        # Same-conn disconnect and incarnation conflict observed by late snapshot on Pending(2)/Bound(2),
        # plus stale obs_conn=1 < 2 leaving healthy Pending(2)/Bound(2) unpoisoned.
        for target_state in ("pending", "bound"):
            # (a) Same-conn disconnect (conn=2, "inc-2", connected=False) -> peer-disconnected (0 RPCs).
            srv_disc = self._start(
                peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
                next_conn_id=2,
            )
            e_d = threading.Event()
            g_d = threading.Event()

            def _disc_snap(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                e_d.set()
                self.assertTrue(g_d.wait(timeout=scaled(10.0)))
                return pb.GetSnapshotReply(
                    time=s._time_pb(),
                    consistent=True,
                    settled=True,
                    values=[
                        _peer_values_pb(
                            _PeerState(
                                participant="A",
                                connection_id=2,
                                incarnation="inc-2",
                                connected=False,
                            ),
                            include_snapshot=False,
                        )
                    ],
                )

            with Control.for_current_run(srv_disc.address) as c:
                self.assertEqual(c.peer_handle("A").connection_id, 1)
                srv_disc.on_get_snapshot = _disc_snap
                th_d, box_d = self._spawn_call(lambda: c.snapshot(["A"]))
                self.assertTrue(e_d.wait(timeout=scaled(10.0)))
                srv_disc.on_get_snapshot = None

                srv_disc.next_gen_seq = 2
                h2 = c.start_peer("A", initial_inputs={"x": 20})
                self.assertEqual(h2.connection_id, 2)
                if target_state == "bound":
                    self.assertIsNotNone(c.values("A"))

                g_d.set()
                th_d.join(timeout=scaled(10.0))
                self.assertIn("exc", box_d)
                self.assertEqual(box_d["exc"].reason, "connection-changed")

                srv_disc.clear_calls()
                with self.assertRaises(ControlError, msg=target_state) as pd_err:
                    c.peer_handle("A")
                self.assertEqual(pd_err.exception.reason, "peer-disconnected")
                self._assert_write_entries_fail_preflight(
                    c, "A", reason="peer-disconnected", value=22, msg=target_state
                )
                self.assertEqual(srv_disc.rpc_names(), [], msg=target_state)

                h3 = c.start_peer("A", initial_inputs={"x": 33})
                self.assertEqual(h3.connection_id, 3)
                self.assertTrue(h3.write({"x": 34}, step=ms(10)).ok)

            # (b) Same-conn incarnation conflict (conn=2, "inc-2-corrupt") -> incarnation-changed (0 RPCs).
            srv_inc = self._start(
                peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
                next_conn_id=2,
            )
            e_i = threading.Event()
            g_i = threading.Event()

            def _inc_snap(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                e_i.set()
                self.assertTrue(g_i.wait(timeout=scaled(10.0)))
                return pb.GetSnapshotReply(
                    time=s._time_pb(),
                    consistent=True,
                    settled=True,
                    values=[
                        _peer_values_pb(
                            _PeerState(
                                participant="A",
                                connection_id=2,
                                incarnation="inc-2-corrupt",
                                connected=True,
                                x=99,
                            )
                        )
                    ],
                )

            with Control.for_current_run(srv_inc.address) as c:
                self.assertEqual(c.peer_handle("A").connection_id, 1)
                srv_inc.on_get_snapshot = _inc_snap
                th_i, box_i = self._spawn_call(lambda: c.snapshot(["A"]))
                self.assertTrue(e_i.wait(timeout=scaled(10.0)))
                srv_inc.on_get_snapshot = None

                srv_inc.next_gen_seq = 2
                c.start_peer("A", initial_inputs={"x": 20})
                if target_state == "bound":
                    self.assertIsNotNone(c.values("A"))

                g_i.set()
                th_i.join(timeout=scaled(10.0))
                self.assertIn("exc", box_i)
                self.assertEqual(box_i["exc"].reason, "incarnation-changed")

                srv_inc.clear_calls()
                with self.assertRaises(ControlError, msg=target_state) as ic_err:
                    c.peer_handle("A")
                self.assertEqual(ic_err.exception.reason, "incarnation-changed")
                self.assertEqual(srv_inc.rpc_names(), [], msg=target_state)

            # (c) Older stale observation (obs_conn=1, incarnation conflict on gen 1) MUST NOT poison gen 2.
            srv_stale = self._start(
                peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10)],
                next_conn_id=2,
            )
            e_s = threading.Event()
            g_s = threading.Event()

            def _stale_snap(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                e_s.set()
                self.assertTrue(g_s.wait(timeout=scaled(10.0)))
                return pb.GetSnapshotReply(
                    time=s._time_pb(),
                    consistent=True,
                    settled=True,
                    values=[
                        _peer_values_pb(
                            _PeerState(
                                participant="A",
                                connection_id=1,
                                incarnation="inc-1-corrupt",
                                connected=True,
                                x=11,
                            )
                        )
                    ],
                )

            with Control.for_current_run(srv_stale.address) as c:
                self.assertEqual(c.peer_handle("A").connection_id, 1)
                srv_stale.on_get_snapshot = _stale_snap
                th_s, box_s = self._spawn_call(lambda: c.snapshot(["A"]))
                self.assertTrue(e_s.wait(timeout=scaled(10.0)))
                srv_stale.on_get_snapshot = None

                srv_stale.next_gen_seq = 2
                h2_ok = c.start_peer("A", initial_inputs={"x": 25})
                if target_state == "bound":
                    self.assertIsNotNone(c.values("A"))

                g_s.set()
                th_s.join(timeout=scaled(10.0))
                self.assertIn("exc", box_s)
                self.assertEqual(box_s["exc"].reason, "incarnation-changed")

                # Healthy gen 2 remains completely unpoisoned!
                self.assertEqual(c.peer_handle("A"), h2_ok)
                self.assertTrue(c.write(updates={"A": {"x": 26}}, step=ms(10)).ok)

    def test_invalidated_observations_no_rollback_monotonic_and_non_monotonic(self) -> None:
        """D1-twin regression: `_publish_bound_definitions` `invalidated_observations` loop must
        apply forward observations against concurrent `Pending(2)`/`Bound(2)` in both real Hub
        monotonic reply order and abnormal non-monotonic reply order, while sibling B succeeds."""
        # 1. Real Hub monotonic order: A invalidated at conn=1 -> start_peer("A") gets conn=2
        #    (held before commit) -> server monotonically advances A to conn=3 -> B's ListPeers
        #    captures A(conn=3) in invalidated_observations and pauses before _publish_bound_definitions
        #    -> start_peer("A") commits Pending(2) -> B resumes _publish_bound_definitions ->
        #    A is invalidated at conn=3 (not left as stale Pending(2)) AND B succeeds cleanly.
        srv_mono = self._start(
            peers=[
                _PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10),
                _PeerState(participant="B", connection_id=10, incarnation="inc-b1", x=5),
            ],
            next_conn_id=2,
        )
        start_a_entered, start_a_release = self._install_gated_start(
            srv_mono, connection_id=2, incarnation="inc-2", x=20
        )
        with Control.for_current_run(srv_mono.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            # Invalidate A at conn=1 via incarnation conflict.
            with srv_mono._lock:
                srv_mono.peers["A"].incarnation = "inc-1-corrupt"
            with self.assertRaises(ControlError) as inv_err:
                c.values("A")
            self.assertEqual(inv_err.exception.reason, "incarnation-changed")

            # Launch start_peer("A") -> receives conn=2 on server, pauses before committing Pending(2).
            th_start, box_start = self._spawn_call(lambda: c.start_peer("A"))
            self.assertTrue(start_a_entered.wait(timeout=scaled(10.0)))

            # Server monotonically advances A to conn=3 while start_peer("A") reply is in flight.
            with srv_mono._lock:
                srv_mono.peers["A"] = _PeerState(
                    participant="A",
                    connection_id=3,
                    incarnation="inc-3",
                    connected=True,
                    x=30,
                    sample_ns=ms(10).ns,
                )
                srv_mono.next_conn_id = 4
                srv_mono.next_gen_seq = 4

            # Gate B's _publish_bound_definitions right after ListPeers captures A(conn=3) in invalidated_observations.
            b_pub_entered = threading.Event()
            b_pub_release = threading.Event()
            orig_publish = c._publish_bound_definitions

            def _gated_publish(*args: Any, **kwargs: Any) -> Any:
                if "A" in kwargs.get("invalidated_observations", {}):
                    b_pub_entered.set()
                    self.assertTrue(b_pub_release.wait(timeout=scaled(10.0)))
                return orig_publish(*args, **kwargs)

            c._publish_bound_definitions = _gated_publish  # type: ignore[method-assign]
            try:
                th_b, box_b = self._spawn_call(lambda: c.values("B"))
                self.assertTrue(b_pub_entered.wait(timeout=scaled(10.0)))

                # Now release start_peer("A") so _bound_peers["A"] becomes Pending(2).
                start_a_release.set()
                th_start.join(timeout=scaled(10.0))
                self.assertNotIn("exc", box_start)
                self.assertEqual(box_start["value"].connection_id, 2)

                # Release B's _publish_bound_definitions with invalidated_observations={"A": (3, "inc-3", False)}.
                b_pub_release.set()
                th_b.join(timeout=scaled(10.0))
            finally:
                c._publish_bound_definitions = orig_publish  # type: ignore[method-assign]

            # B's operation MUST succeed cleanly.
            self.assertNotIn("exc", box_b)
            self.assertIsNotNone(box_b["value"])
            self.assertEqual(box_b["value"].values["x"], 5)

            # A MUST NOT remain stale Pending(2): invalidated to conn=3 with 0 RPCs on peer_handle/write.
            srv_mono.clear_calls()
            with self.assertRaises(ControlError) as ph_mono:
                c.peer_handle("A")
            self.assertEqual(ph_mono.exception.reason, "connection-changed")
            self._assert_write_entries_fail_preflight(
                c, "A", reason="connection-changed", value=31, msg="d1-twin-monotonic"
            )
            self.assertEqual(srv_mono.rpc_names(), [])

            # Next valid start_peer("A") -> conn=4 recovers cleanly.
            srv_mono.on_start_peer = None
            h_a4 = c.start_peer("A", initial_inputs={"x": 44})
            self.assertEqual(h_a4.connection_id, 4)
            self.assertTrue(h_a4.write({"x": 45}, step=ms(10)).ok)

        # 2. Abnormal/non-monotonic reply order contrast: Pending(2) + held T2(conn=3) while
        #    B's invalidated_observations carries conn=4 -> advances watermark to 4 so delayed
        #    T2(conn=3) is rejected instead of rolling back behind 4, while B still succeeds.
        srv_abn = self._start(
            peers=[
                _PeerState(participant="A", connection_id=1, incarnation="inc-1", x=10),
                _PeerState(participant="B", connection_id=10, incarnation="inc-b1", x=5),
            ],
            next_conn_id=2,
        )
        with Control.for_current_run(srv_abn.address) as c:
            self.assertEqual(c.peer_handle("A").connection_id, 1)
            with srv_abn._lock:
                srv_abn.peers["A"].incarnation = "inc-1-corrupt"
            with self.assertRaises(ControlError):
                c.values("A")

            # Advance server to conn=4 so B captures A(conn=4) in invalidated_observations while A is Invalidated(1).
            with srv_abn._lock:
                srv_abn.peers["A"] = _PeerState(
                    participant="A",
                    connection_id=4,
                    incarnation="inc-4",
                    connected=True,
                    x=40,
                    sample_ns=ms(10).ns,
                )

            b_pub_entered2 = threading.Event()
            b_pub_release2 = threading.Event()
            orig_publish2 = c._publish_bound_definitions

            def _gated_publish2(*args: Any, **kwargs: Any) -> Any:
                if "A" in kwargs.get("invalidated_observations", {}):
                    b_pub_entered2.set()
                    self.assertTrue(b_pub_release2.wait(timeout=scaled(10.0)))
                return orig_publish2(*args, **kwargs)

            c._publish_bound_definitions = _gated_publish2  # type: ignore[method-assign]
            try:
                th_b2, box_b2 = self._spawn_call(lambda: c.values("B"))
                self.assertTrue(b_pub_entered2.wait(timeout=scaled(10.0)))

                # While B is paused before publish, start_peer("A") commits Pending(2), then a
                # second start_peer("A") (T2) gets conn=3 and pauses before commit.
                e_s2, g_s2 = self._install_gated_start(srv_abn, connection_id=2, incarnation="inc-2", x=20)
                g_s2.set()
                self.assertEqual(c.start_peer("A").connection_id, 2)

                e_t2, g_t2 = self._install_gated_start(srv_abn, connection_id=3, incarnation="inc-3", x=30)
                th_t2, box_t2 = self._spawn_call(lambda: c.start_peer("A"))
                self.assertTrue(e_t2.wait(timeout=scaled(10.0)))

                # Release B's publish with invalidated_observations={"A": (4, "inc-4", False)}.
                b_pub_release2.set()
                th_b2.join(timeout=scaled(10.0))
            finally:
                c._publish_bound_definitions = orig_publish2  # type: ignore[method-assign]

            self.assertNotIn("exc", box_b2)
            self.assertEqual(box_b2["value"].values["x"], 5)

            # Delayed T2(conn=3) MUST fail rather than rolling back behind observed conn=4.
            g_t2.set()
            th_t2.join(timeout=scaled(10.0))
            self.assertIn("exc", box_t2)
            self.assertEqual(box_t2["exc"].reason, "invalid-peer")

    def test_unpinned_cross_run_evil_subclasses_malformed_replies_and_closed_control(self) -> None:
        """Cover unpinned Control cross-run rejection across stop_peer + all write entries,
        malicious str/int subclasses, mid-iteration targets.items() exceptions (0 side effects),
        malformed StartPeerReply/StopPeerReply rejection, and post-close rejections."""

        class _EvilStr(str):
            def __str__(self) -> str:
                return "EVIL"

            def __eq__(self, other: object) -> bool:
                return False

            def __hash__(self) -> int:
                return 0

        class _EvilInt(int):
            def __int__(self) -> int:
                return 999999

        class _ExplodingTargetsMapping(Mapping):
            def __getitem__(self, key: Any) -> Any:
                raise KeyError(key)

            def __iter__(self):
                return iter(())

            def __len__(self) -> int:
                return 2

            def items(self):  # type: ignore[override]
                yield ("A", ("inc-a1", 1))
                raise RuntimeError("boom mid-iteration")

        # 1. Malicious str/int subclasses normalize to exact built-in str/int values.
        h_evil = PeerHandle(
            run=_EvilStr("run-1"),
            peer=_EvilStr("A"),
            connection_id=_EvilInt(7),
            incarnation=_EvilStr("inc-7"),
        )
        self.assertIs(type(h_evil.run), str)
        self.assertIs(type(h_evil.peer), str)
        self.assertIs(type(h_evil.connection_id), int)
        self.assertIs(type(h_evil.incarnation), str)
        self.assertEqual((h_evil.run, h_evil.peer, h_evil.connection_id, h_evil.incarnation), ("run-1", "A", 7, "inc-7"))

        srv = self._start(
            run_id="run-1",
            peers=[_PeerState(participant="A", connection_id=1, incarnation="inc-a1", x=10)],
            next_conn_id=2,
        )
        h_foreign = PeerHandle(run="run-2", peer="A", connection_id=1, incarnation="inc-a1")

        # 2. Unpinned Control rejects cross-run handles on stop_peer AND all 3 write entries with 0 mutating RPCs.
        for label, call in (
            ("stop_peer", lambda c: c.stop_peer(h_foreign)),
            ("write", lambda c: c.write(updates={"A": {"x": 11}}, step=ms(10), targets={"A": h_foreign})),
            ("submit_write", lambda c: c.low.submit_write({"A": {"x": 11}}, targets={"A": h_foreign})),
            ("submit_write_receipt", lambda c: c.low.submit_write_receipt({"A": {"x": 11}}, targets={"A": h_foreign})),
        ):
            srv.clear_calls()
            with Control(srv.address) as c_unp:
                expected_exc = ControlError if label == "stop_peer" else WriteError
                with self.assertRaises(expected_exc, msg=label) as err_ctx:
                    call(c_unp)
                self.assertEqual(err_ctx.exception.reason, "run-changed", msg=label)
                if label != "stop_peer":
                    self.assertEqual(
                        (err_ctx.exception.stage, err_ctx.exception.outcome),
                        ("preflight", "not-sent"),
                        msg=label,
                    )
            self.assertEqual(srv.rpc_count("StopPeer"), 0, msg=label)
            self.assertEqual(srv.rpc_count("WriteBound"), 0, msg=label)

        with Control.for_current_run(srv.address) as c:
            h_a1 = c.peer_handle("A")

            # 3. _EvilStr duplicate target key collapses to exact str and rejects with 0 RPCs.
            dup_evil = _DupKeyMapping([(_EvilStr("A"), h_a1), ("A", ("inc-a1", 1))])
            srv.clear_calls()
            with self.assertRaises(ValueError) as dup_e:
                c.write(updates={"A": {"x": 12}}, step=ms(10), targets=dup_evil)
            self.assertIn("duplicate target peer", str(dup_e.exception))
            self.assertEqual(srv.rpc_names(), [])

            # 4. Mid-iteration targets.items() exception causes 0 RPCs and 0 state mutation.
            exploding = _ExplodingTargetsMapping()
            for label, invoke in (
                ("write", lambda: c.write(updates={"A": {"x": 13}}, step=ms(10), targets=exploding)),
                ("submit_write", lambda: c.low.submit_write({"A": {"x": 13}}, targets=exploding)),
                ("submit_write_receipt", lambda: c.low.submit_write_receipt({"A": {"x": 13}}, targets=exploding)),
            ):
                srv.clear_calls()
                with self.assertRaisesRegex(RuntimeError, "boom mid-iteration", msg=label):
                    invoke()
                self.assertEqual(srv.rpc_names(), [], msg=label)
            self.assertTrue(h_a1.write({"x": 14}, step=ms(10)).ok)

            # 5. Malformed StartPeerReply / StopPeerReply rejected cleanly.
            bad_starts = (
                pb.StartPeerReply(peer="", connection_id=2, incarnation="inc-2"),
                pb.StartPeerReply(peer="B", connection_id=2, incarnation="inc-2"),
                pb.StartPeerReply(peer="A", connection_id=0, incarnation="inc-2"),
                pb.StartPeerReply(peer="A", connection_id=2, incarnation=""),
            )
            for idx, bad_reply in enumerate(bad_starts):
                srv.on_start_peer = lambda _req, _ctx, _s, r=bad_reply: r
                with self.assertRaises(ControlError, msg=f"bad-start-{idx}") as bs_err:
                    c.start_peer("A")
                self.assertEqual(bs_err.exception.reason, "invalid-peer", msg=f"bad-start-{idx}")
            srv.on_start_peer = None

            bad_stops = (
                pb.StopPeerReply(peer="", connection_id=1, incarnation="inc-a1", forced=False),
                pb.StopPeerReply(peer="B", connection_id=1, incarnation="inc-a1", forced=False),
                pb.StopPeerReply(peer="A", connection_id=0, incarnation="inc-a1", forced=False),
                pb.StopPeerReply(peer="A", connection_id=9, incarnation="inc-a1", forced=False),
                pb.StopPeerReply(peer="A", connection_id=1, incarnation="", forced=False),
                pb.StopPeerReply(peer="A", connection_id=1, incarnation="inc-wrong", forced=False),
            )
            for idx, bad_reply in enumerate(bad_stops):
                srv.on_stop_peer = lambda _req, _ctx, _s, r=bad_reply: r
                with self.assertRaises(ControlError, msg=f"bad-stop-{idx}") as bsp_err:
                    c.stop_peer(h_a1)
                self.assertEqual(bsp_err.exception.reason, "invalid-peer", msg=f"bad-stop-{idx}")
            srv.on_stop_peer = None

            # Healthy operations still work after malformed replies.
            self.assertEqual(c.peer_handle("A"), h_a1)
            self.assertTrue(h_a1.write({"x": 15}, step=ms(10)).ok)

        # 6. Operations after Control.close() are rejected with 0 RPCs.
        srv.clear_calls()
        for label, invoke in (
            ("peer_handle", lambda: c.peer_handle("A")),
            ("start_peer", lambda: c.start_peer("A")),
            ("stop_peer", lambda: c.stop_peer(h_a1)),
            ("handle.stop", lambda: h_a1.stop()),
            ("write", lambda: c.write(updates={"A": {"x": 16}}, step=ms(10))),
            ("handle.write", lambda: h_a1.write({"x": 16}, step=ms(10))),
            ("submit_write", lambda: c.low.submit_write({"A": {"x": 16}})),
            ("handle.submit_write", lambda: h_a1.submit_write({"x": 16})),
            ("submit_write_receipt", lambda: c.low.submit_write_receipt({"A": {"x": 16}})),
        ):
            with self.assertRaises(ControlError, msg=label) as cl_err:
                invoke()
            self.assertEqual(cl_err.exception.code, grpc.StatusCode.CANCELLED, msg=label)
        self.assertEqual(srv.rpc_names(), [])

    # ------------------------------------------------------------------
    # PeerInfo.first_step_ns / first_step_origin composite-write planning
    # ------------------------------------------------------------------

    def test_first_step_wire_parsing_origins_and_offline_purity(self) -> None:
        """Verify Peer.first_step / first_step_origin decoding (0 vs unobserved ZERO vs UNKNOWN vs
        UNSPECIFIED, negative wire rejection, unknown enum -> safe 'unspecified') and python -S purity."""
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT / "python")
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys, vehicle_sil_control._time_plan as tp; "
                "from vehicle_sil_control import ms; "
                "s = tp.PeerScheduleInfo(step=ms(10), first_step=ms(805), first_step_origin='unknown'); "
                "assert s.first_step == ms(805); "
                "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=scaled(20.0),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)

        srv = self._start(
            peers=[
                _PeerState(
                    participant="ObsZero",
                    connection_id=1,
                    incarnation="inc-1",
                    first_step_ns=0,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                ),
                _PeerState(
                    participant="Obs805",
                    connection_id=2,
                    incarnation="inc-2",
                    first_step_ns=ms(805).ns,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                ),
                _PeerState(
                    participant="UnobsZero",
                    connection_id=3,
                    incarnation="inc-3",
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                ),
                _PeerState(
                    participant="UnobsUnknown",
                    connection_id=4,
                    incarnation="inc-4",
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                ),
                _PeerState(
                    participant="LegacyUnspec",
                    connection_id=5,
                    incarnation="inc-5",
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
                ),
            ],
        )
        with Control.for_current_run(srv.address) as c:
            by_name = {p.participant: p for p in c.peers()}
            self.assertEqual((by_name["ObsZero"].first_step, by_name["ObsZero"].first_step_origin), (ms(0), "zero"))
            self.assertEqual((by_name["Obs805"].first_step, by_name["Obs805"].first_step_origin), (ms(805), "unknown"))
            self.assertEqual((by_name["UnobsZero"].first_step, by_name["UnobsZero"].first_step_origin), (None, "zero"))
            self.assertEqual((by_name["UnobsUnknown"].first_step, by_name["UnobsUnknown"].first_step_origin), (None, "unknown"))
            self.assertEqual((by_name["LegacyUnspec"].first_step, by_name["LegacyUnspec"].first_step_origin), (None, "unspecified"))

            # Negative first_step_ns is rejected as wire anomaly.
            srv.on_list_peers = lambda _req, _ctx, _s: pb.ListPeersReply(
                peers=[
                    pb.PeerInfo(
                        participant="BadNeg",
                        incarnation="inc-neg",
                        connected=True,
                        has_agent=True,
                        virtual_time=True,
                        step_ns=ms(10).ns,
                        connection_id=6,
                        first_step_ns=-1,
                        first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    )
                ]
            )
            with self.assertRaises(ControlError) as neg_err:
                c.peers()
            self.assertEqual(neg_err.exception.reason, "invalid-peer")

            # Unknown enum value maps safely to "unspecified" (never guessed as "zero").
            srv.on_list_peers = lambda _req, _ctx, _s: pb.ListPeersReply(
                peers=[
                    pb.PeerInfo(
                        participant="FutureOrigin",
                        incarnation="inc-fut",
                        connected=True,
                        has_agent=True,
                        virtual_time=True,
                        step_ns=ms(10).ns,
                        connection_id=7,
                        first_step_origin=99,  # type: ignore[arg-type]
                    )
                ]
            )
            fut = c.peers()[0]
            self.assertIsNone(fut.first_step)
            self.assertEqual(fut.first_step_origin, "unspecified")
            srv.on_list_peers = None

    def test_first_step_805ms_composite_write_batch_rpc_budget_and_three_paths(self) -> None:
        """Verify 805ms/10ms/P809 -> 810ms preflight rejection vs 815ms apply, batch unknown-peer
        preflight rejection, 0 vs max-1 ListPeers budgeting, and free-running/low-level 3-path contract."""
        srv = self._start(
            peers=[
                _PeerState(
                    participant="Late",
                    connection_id=1,
                    incarnation="late-1",
                    step_ns=ms(10).ns,
                    first_step_ns=ms(805).ns,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=10,
                ),
                _PeerState(
                    participant="ObsZero",
                    connection_id=2,
                    incarnation="zero-1",
                    step_ns=ms(10).ns,
                    first_step_ns=0,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                    x=20,
                ),
                _PeerState(
                    participant="UnobsZero",
                    connection_id=3,
                    incarnation="uzero-1",
                    step_ns=ms(10).ns,
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                    x=30,
                ),
                _PeerState(
                    participant="UnobsUnknown",
                    connection_id=4,
                    incarnation="unk-1",
                    step_ns=ms(10).ns,
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=40,
                ),
                _PeerState(
                    participant="LegacyUnspec",
                    connection_id=5,
                    incarnation="leg-1",
                    step_ns=ms(10).ns,
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
                    x=50,
                ),
            ],
            initial_time={
                "available": True,
                "now_ns": ms(809).ns,
                "paused": True,
                "running": True,
                "ended": False,
                "holding": False,
                "time_step_ns": ms(1).ns,
                "time_epoch": 5,
            },
        )
        with Control.for_current_run(srv.address) as c:
            # Bind Late, ObsZero, UnobsZero up front.
            c.peer_handle("Late")
            c.peer_handle("ObsZero")
            c.peer_handle("UnobsZero")

            # 1. Late (first_step=805ms, step=10ms) at P=809ms:
            #    until=810ms -> preflight unreachable-step, 0 ListPeers, 0 WriteBound, 0 RunUntil!
            srv.clear_calls()
            with self.assertRaises(WriteError) as unreach:
                c.write(updates={"Late": {"x": 11}}, until=ms(810))
            self.assertEqual(
                (unreach.exception.stage, unreach.exception.outcome, unreach.exception.reason),
                ("preflight", "not-sent", "unreachable-step"),
            )
            self.assertEqual(srv.rpc_names(), ["GetTime"])
            self.assertEqual(srv.time_box["now_ns"], ms(809).ns)

            #    until=815ms -> 0 ListPeers (steady-state 6 RPCs), applies at exact 815ms!
            srv.clear_calls()
            op_815 = c.write(updates={"Late": {"x": 12}}, until=ms(815))
            self.assertTrue(op_815.ok)
            self.assertEqual(op_815.target("Late").applied_at, ms(815))
            self.assertEqual(
                srv.rpc_names(),
                ["GetTime", "WriteBound", "WaitOperation", "RunUntil", "WaitPaused", "WaitOperation"],
            )

            # Reset time to P=809ms for origin & batch checks.
            with srv._lock:
                srv.time_box["now_ns"] = ms(809).ns

            # 2. Observed 0 and unobserved ZERO both allow until=810ms with 0 ListPeers (steady-state).
            srv.clear_calls()
            op_zeros = c.write(updates={"ObsZero": {"x": 21}, "UnobsZero": {"x": 31}}, until=ms(810))
            self.assertTrue(op_zeros.ok)
            self.assertEqual(op_zeros.target("ObsZero").applied_at, ms(810))
            self.assertEqual(op_zeros.target("UnobsZero").applied_at, ms(810))
            self.assertEqual(srv.rpc_count("ListPeers"), 0)
            # UnobsZero remains unobserved (never silently promoted to SimTime(0)).
            self.assertIsNone(c._bound_peers["UnobsZero"].first_step)  # type: ignore[union-attr]

            # 3. Batch containing 1 unknown (or legacy unspecified) peer alongside a known peer:
            #    at most 1 batched ListPeers, then entire batch rejected preflight (0 WriteBound, 0 RunUntil).
            for unk_name in ("UnobsUnknown", "LegacyUnspec"):
                with srv._lock:
                    srv.time_box["now_ns"] = ms(809).ns
                srv.clear_calls()
                with self.assertRaises(WriteError, msg=unk_name) as batch_err:
                    c.write(updates={"Late": {"x": 99}, unk_name: {"x": 99}}, until=ms(820))
                self.assertEqual(
                    (batch_err.exception.stage, batch_err.exception.outcome, batch_err.exception.reason),
                    ("preflight", "not-sent", "first-step-unknown"),
                    msg=unk_name,
                )
                self.assertEqual(batch_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION, msg=unk_name)
                self.assertEqual(srv.rpc_count("ListPeers"), 1, msg=unk_name)
                self.assertEqual(srv.rpc_count("WriteBound"), 0, msg=unk_name)
                self.assertEqual(srv.rpc_count("RunUntil"), 0, msg=unk_name)
                self.assertEqual(srv.time_box["now_ns"], ms(809).ns, msg=unk_name)

            # 4. Multi-peer batch where BOTH UnobsUnknown and LegacyUnspec need refresh: MAX 1 ListPeers!
            srv.clear_calls()
            with self.assertRaises(WriteError) as two_unk:
                c.write(updates={"UnobsUnknown": {"x": 1}, "LegacyUnspec": {"x": 2}}, until=ms(820))
            self.assertEqual(two_unk.exception.reason, "first-step-unknown")
            self.assertEqual(srv.rpc_count("ListPeers"), 1)
            self.assertEqual(srv.rpc_count("WriteBound"), 0)

            # 5. Low-level submit_write / submit_write_receipt AND free-running write() do NOT require
            #    first_step and make 0 extra ListPeers for already-bound UnobsUnknown!
            srv.clear_calls()
            rec = c.low.submit_write_receipt({"UnobsUnknown": {"x": 41}})
            self.assertEqual(srv.rpc_count("ListPeers"), 0)
            self.assertIsNotNone(rec.operation)

            srv.clear_calls()
            seq = c.low.submit_write({"UnobsUnknown": {"x": 42}})
            self.assertGreater(seq, 0)
            self.assertEqual(srv.rpc_count("ListPeers"), 0)

            with srv._lock:
                srv.time_box["paused"] = False
            srv.clear_calls()
            op_free = c.write(updates={"UnobsUnknown": {"x": 43}})
            self.assertTrue(op_free.ok)
            self.assertEqual(srv.rpc_count("ListPeers"), 0)
            self.assertEqual(srv.rpc_names(), ["GetTime", "WriteBound", "WaitOperation"])

    def test_first_step_explicit_targets_unbound_old_handle_and_monotonic_latch(self) -> None:
        """Requirement ④ + non-rollback: unbound explicit PeerHandle/tuple cannot bypass first_step
        checks (max 1 ListPeers, _bound_peers unpolluted); stale/disconnected old handles keep atomic
        server INVALID rejection without misapplying newer generation's first_step; late ListPeers
        cannot roll back latched first_step or cancel disconnect."""
        srv = self._start(
            peers=[
                _PeerState(
                    participant="Late",
                    connection_id=2,
                    incarnation="late-2",
                    step_ns=ms(10).ns,
                    first_step_ns=ms(805).ns,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=10,
                ),
                _PeerState(
                    participant="Unobs",
                    connection_id=3,
                    incarnation="unobs-3",
                    step_ns=ms(10).ns,
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=20,
                ),
                _PeerState(
                    participant="DiscOld",
                    connection_id=4,
                    incarnation="disc-4",
                    connected=False,
                    step_ns=ms(10).ns,
                    first_step_ns=None,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=30,
                ),
            ],
            next_conn_id=5,
            initial_time={
                "available": True,
                "now_ns": ms(809).ns,
                "paused": True,
                "running": True,
                "ended": False,
                "holding": False,
                "time_step_ns": ms(1).ns,
                "time_epoch": 5,
            },
        )
        # Obtain handles from another Control in the same run so c_fresh has empty _bound_peers.
        with Control.for_current_run(srv.address) as c_src:
            h_late2 = c_src.peer_handle("Late")
            h_unobs3 = c_src.peer_handle("Unobs")
            assert c_src.run is not None
            h_late_old1 = PeerHandle(run=c_src.run, peer="Late", connection_id=1, incarnation="late-1")
            h_unobs_old1 = PeerHandle(run=c_src.run, peer="Unobs", connection_id=1, incarnation="unobs-1")
            h_disc4 = PeerHandle(run=c_src.run, peer="DiscOld", connection_id=4, incarnation="disc-4")

        with Control.for_current_run(srv.address) as c_fresh:
            # 1. Locally unbound explicit PeerHandle AND raw tuple CANNOT bypass 805ms / unknown checks.
            for label, target_spec in (
                ("handle", {"Late": h_late2}),
                ("tuple", {"Late": ("late-2", 2)}),
            ):
                srv.clear_calls()
                with self.assertRaises(WriteError, msg=label) as unreach:
                    c_fresh.write(updates={"Late": {"x": 11}}, until=ms(810), targets=target_spec)
                self.assertEqual(
                    (unreach.exception.stage, unreach.exception.outcome, unreach.exception.reason),
                    ("preflight", "not-sent", "unreachable-step"),
                    msg=label,
                )
                self.assertEqual(srv.rpc_count("ListPeers"), 1, msg=label)
                self.assertEqual(srv.rpc_count("WriteBound"), 0, msg=label)
                self.assertEqual(c_fresh._bound_peers, {}, msg=label)

            srv.clear_calls()
            with self.assertRaises(WriteError) as unk_exp:
                c_fresh.write(updates={"Unobs": {"x": 21}}, until=ms(820), targets={"Unobs": h_unobs3})
            self.assertEqual(
                (unk_exp.exception.stage, unk_exp.exception.outcome, unk_exp.exception.reason),
                ("preflight", "not-sent", "first-step-unknown"),
            )
            self.assertEqual(srv.rpc_count("ListPeers"), 1)
            self.assertEqual(srv.rpc_count("WriteBound"), 0)

            # 2. Stale old handles (gen 1 when live server is gen 2/3 with 805ms or UNKNOWN) and
            #    disconnected old handles keep existing INVALID rejection (0 advance, new gen unaffected).
            for label, peer_name, old_h, target_until in (
                ("stale-against-805ms", "Late", h_late_old1, ms(810)),
                ("stale-against-unknown", "Unobs", h_unobs_old1, ms(810)),
                ("disconnected-unknown", "DiscOld", h_disc4, ms(810)),
            ):
                srv.clear_calls()
                with self.assertRaises(WriteError, msg=label) as stale_err:
                    c_fresh.write(updates={peer_name: {"x": 77}}, until=target_until, targets={peer_name: old_h})
                self.assertEqual(
                    (stale_err.exception.stage, stale_err.exception.outcome),
                    ("queued", "reported"),
                    msg=label,
                )
                assert stale_err.exception.operation is not None
                tr = stale_err.exception.operation.target(peer_name)
                self.assertEqual((tr.status, tr.applied_writes), ("invalid", 0), msg=label)
                self.assertEqual(srv.rpc_count("RunUntil"), 0, msg=label)
                self.assertEqual(srv.time_box["now_ns"], ms(809).ns, msg=label)
                self.assertEqual(srv.peers[peer_name].delivered_writes, [], msg=label)

            # Reachable until=815ms via unbound explicit handle succeeds and applies at 815ms.
            op_ok = c_fresh.write(updates={"Late": {"x": 15}}, until=ms(815), targets={"Late": h_late2})
            self.assertTrue(op_ok.ok)
            self.assertEqual(op_ok.target("Late").applied_at, ms(815))
            self.assertEqual(c_fresh._bound_peers, {})

        # 3. Same-name restart via start_peer() -> Pending -> first-step-unknown before latch ->
        #    1 ListPeers latches 805ms -> 0 ListPeers on subsequent writes -> late ListPeers cannot
        #    roll back 805ms or cancel disconnect; same-incarnation reconnect invalidates implicit path.
        with srv._lock:
            srv.time_box["now_ns"] = ms(809).ns
            srv.next_gen_seq = 10
        with Control.for_current_run(srv.address) as c:
            def _start_unknown(req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                with s._lock:
                    cid = s.next_conn_id
                    s.next_conn_id += 1
                    inc = f"inc-{s.next_gen_seq}"
                    s.next_gen_seq += 1
                    s.peers[req.peer] = _PeerState(
                        participant=req.peer,
                        connection_id=cid,
                        incarnation=inc,
                        connected=True,
                        step_ns=ms(10).ns,
                        first_step_ns=None,
                        first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                        x=50,
                        sample_ns=ms(809).ns,
                    )
                return pb.StartPeerReply(peer=req.peer, connection_id=cid, incarnation=inc)

            srv.on_start_peer = _start_unknown
            h_dyn = c.start_peer("Dyn")
            srv.on_start_peer = None

            # Before first step latched: 1 ListPeers promotes Pending -> Bound(first_step=None, unknown),
            # fails preflight first-step-unknown with 0 WriteBound / 0 RunUntil.
            srv.clear_calls()
            with self.assertRaises(WriteError) as pre_latch:
                h_dyn.write({"x": 51}, until=ms(815))
            self.assertEqual(pre_latch.exception.reason, "first-step-unknown")
            self.assertEqual(srv.rpc_count("ListPeers"), 1)
            self.assertEqual(srv.rpc_count("WriteBound"), 0)

            # Server latches first_step=805ms on same (conn, inc): 1 ListPeers latches 805ms, rejects 810ms.
            with srv._lock:
                srv.peers["Dyn"].first_step_ns = ms(805).ns
            srv.clear_calls()
            with self.assertRaises(WriteError) as post_latch_unreach:
                h_dyn.write({"x": 52}, until=ms(810))
            self.assertEqual(post_latch_unreach.exception.reason, "unreachable-step")
            self.assertEqual(srv.rpc_count("ListPeers"), 1)
            self.assertEqual(srv.rpc_count("WriteBound"), 0)

            # Now first_step=805ms is latched locally -> 0 ListPeers, steady-state 6 RPCs, applies at 815ms!
            srv.clear_calls()
            op_dyn = h_dyn.write({"x": 53}, until=ms(815))
            self.assertTrue(op_dyn.ok)
            self.assertEqual(op_dyn.target("Dyn").applied_at, ms(815))
            self.assertEqual(srv.rpc_count("ListPeers"), 0)

            # Late-arriving ListPeers with first_step=None & connected=True after stop_peer() MUST NOT
            # roll back first_step=805ms or cancel connected=False!
            self.assertEqual(h_dyn.stop().connection_id, h_dyn.connection_id)
            stale_lp = pb.ListPeersReply(
                peers=[
                    pb.PeerInfo(
                        participant="Dyn",
                        incarnation=h_dyn.incarnation,
                        connected=True,
                        has_agent=True,
                        virtual_time=True,
                        step_ns=ms(10).ns,
                        sample_period_ns=ms(10).ns,
                        connection_id=h_dyn.connection_id,
                        first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                        schema=_schema_for_peer(),
                    ),
                    _peer_info_pb(srv.peers["Late"]),
                ]
            )
            srv.on_list_peers = lambda _req, _ctx, _s: stale_lp
            # values("Late") calls _resolve_and_bind_peers(..., scope_to_targets=False), so stale_lp's
            # "Dyn" candidate actually flows through _publish_bound_definitions's monotonic merge.
            self.assertIsNotNone(c.values("Late"))
            srv.on_list_peers = None
            bound_dyn = c._bound_peers["Dyn"]
            self.assertFalse(bound_dyn.peer.connected)  # type: ignore[union-attr]
            self.assertEqual(bound_dyn.first_step, ms(805))  # type: ignore[union-attr]

            # Same-incarnation reconnect (new connection_id, preserved first_step=805ms) invalidates
            # implicit Control binding without silent rebind.
            with srv._lock:
                srv.peers["Late"] = _PeerState(
                    participant="Late",
                    connection_id=99,
                    incarnation="late-2",
                    connected=True,
                    step_ns=ms(10).ns,
                    first_step_ns=ms(805).ns,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=16,
                )
            with self.assertRaises(ControlError) as recon_err:
                c.values("Late")
            self.assertEqual(recon_err.exception.reason, "connection-changed")

        # 4. Permanent regressions from independent verification:
        #    (a) Observed first_step==0 takes precedence over unknown/unspecified origin.
        #    (b) Server misreporting applied_at=810ms on 805ms+10ms until=815ms is rejected.
        #    (c) Explicit targets (Peer, PeerSnapshot, dict) & stale local bound conn=1 vs new
        #        explicit conn=2 (805ms) never fall back to 0ms or rebind, and _InvalidatedPeer
        #        stays invalidated after explicit handle write.
        #    (d) _defs_lock is never held across implicit or explicit ListPeers RPCs.
        with srv._lock:
            srv.time_box["now_ns"] = ms(809).ns
            srv.peers = {
                "ZeroOverUnknown": _PeerState(
                    participant="ZeroOverUnknown",
                    connection_id=10,
                    incarnation="zu-1",
                    connected=True,
                    step_ns=ms(10).ns,
                    first_step_ns=0,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=1,
                    sample_ns=ms(800).ns,
                ),
                "ZeroOverUnspec": _PeerState(
                    participant="ZeroOverUnspec",
                    connection_id=11,
                    incarnation="zns-1",
                    connected=True,
                    step_ns=ms(10).ns,
                    first_step_ns=0,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
                    x=2,
                    sample_ns=ms(800).ns,
                ),
                "Shift": _PeerState(
                    participant="Shift",
                    connection_id=12,
                    incarnation="sh-1",
                    connected=True,
                    step_ns=ms(10).ns,
                    first_step_ns=0,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                    x=3,
                    sample_ns=ms(800).ns,
                ),
            }

        with Control.for_current_run(srv.address) as c_reg:
            lock_held_during_list_peers: List[bool] = []

            def _check_unlocked(_req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                acquired = c_reg._defs_lock.acquire(blocking=False)
                if acquired:
                    c_reg._defs_lock.release()
                lock_held_during_list_peers.append(not acquired)
                with s._lock:
                    return pb.ListPeersReply(peers=[_peer_info_pb(p) for p in s.peers.values()])

            srv.on_list_peers = _check_unlocked
            # (a) Observed 0 overrides unknown/unspecified -> 809->810ms succeeds on 0 + k*10ms grid.
            op_z = c_reg.write(
                updates={"ZeroOverUnknown": {"x": 4}, "ZeroOverUnspec": {"x": 5}},
                until=ms(810),
            )
            self.assertTrue(op_z.ok)
            self.assertEqual(op_z.target("ZeroOverUnknown").applied_at, ms(810))
            self.assertEqual(op_z.target("ZeroOverUnspec").applied_at, ms(810))
            self.assertTrue(lock_held_during_list_peers)
            self.assertFalse(any(lock_held_during_list_peers))

            # Bind local Shift to conn=12 (first_step=0), then advance server Shift to conn=13 (805ms).
            self.assertIsNotNone(c_reg.values("Shift"))
            with srv._lock:
                srv.time_box["now_ns"] = ms(809).ns
                srv.peers["Shift"] = _PeerState(
                    participant="Shift",
                    connection_id=13,
                    incarnation="sh-2",
                    connected=True,
                    step_ns=ms(10).ns,
                    first_step_ns=ms(805).ns,
                    first_step_origin=pb.FIRST_STEP_ORIGIN_UNKNOWN,
                    x=30,
                    sample_ns=ms(805).ns,
                )
            h_shift2 = PeerHandle(
                run=srv.run_id,
                peer="Shift",
                connection_id=13,
                incarnation="sh-2",
                _control=c_reg,
            )
            lock_held_during_list_peers.clear()
            # (c) Explicit handle conn=13 against stale local conn=12 (0ms) rejects 810ms and does not rebind.
            with self.assertRaises(WriteError) as exp_unreach:
                h_shift2.write({"x": 31}, until=ms(810))
            self.assertEqual(
                (exp_unreach.exception.stage, exp_unreach.exception.outcome, exp_unreach.exception.reason),
                ("preflight", "not-sent", "unreachable-step"),
            )
            self.assertTrue(lock_held_during_list_peers)
            self.assertFalse(any(lock_held_during_list_peers))
            self.assertEqual(c_reg._bound_peers["Shift"].connection_id, 12)  # type: ignore[union-attr]

            # Explicit targets as Peer, PeerSnapshot, and dict also enforce 805ms grid.
            with Control.for_current_run(srv.address) as c_obs:
                live_peer = c_obs.peer("Shift")
                live_snap = c_obs.snapshot(["Shift"]).peers["Shift"]
            for fmt_label, target_spec in (
                ("Peer", live_peer),
                ("PeerSnapshot", live_snap),
                ("dict", {"connection_id": 13, "incarnation": "sh-2"}),
            ):
                with self.assertRaises(WriteError, msg=fmt_label) as fmt_err:
                    c_reg.write(updates={"Shift": {"x": 32}}, until=ms(810), targets={"Shift": target_spec})
                self.assertEqual(fmt_err.exception.reason, "unreachable-step", msg=fmt_label)

            # Invalidate Shift on c_reg, then verify explicit h_shift2 does not clear _InvalidatedPeer.
            with self.assertRaises(ControlError):
                c_reg.values("Shift")
            self.assertEqual(type(c_reg._bound_peers["Shift"]).__name__, "_InvalidatedPeer")
            op_exp_ok = h_shift2.write({"x": 33}, until=ms(815))
            self.assertTrue(op_exp_ok.ok)
            self.assertEqual(op_exp_ok.target("Shift").applied_at, ms(815))
            self.assertEqual(type(c_reg._bound_peers["Shift"]).__name__, "_InvalidatedPeer")

            # (b) Misreported applied_at=810ms on until=815ms (expected 815ms) fails verification.
            with srv._lock:
                srv.time_box["now_ns"] = ms(809).ns
            orig_wait_op = srv.on_wait_operation

            def _bad_applied_at(req: Any, _ctx: Any, s: _PeerControlMockServer) -> Any:
                if req.until != pb.WAIT_FOR_DONE:
                    return None
                with s._lock:
                    _, _, done = s.operations[req.seq]
                    if not done:
                        s._apply_pending_operations_locked(s.time_box["now_ns"])
                bad = s._build_operation_pb(req.seq)
                for t in bad.targets:
                    if t.peer == "Shift" and t.status == pb.TARGET_STATUS_APPLIED:
                        t.applied_at_ns = ms(810).ns
                return bad

            srv.on_wait_operation = _bad_applied_at
            try:
                with self.assertRaises(WriteError) as bad_app:
                    h_shift2.write({"x": 34}, until=ms(815))
                self.assertEqual(
                    (bad_app.exception.stage, bad_app.exception.outcome, bad_app.exception.reason),
                    ("done", "unknown", "inconsistent-operation"),
                )
            finally:
                srv.on_wait_operation = orig_wait_op
                srv.on_list_peers = None


if __name__ == "__main__":
    unittest.main()
