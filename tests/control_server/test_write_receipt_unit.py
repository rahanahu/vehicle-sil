# SPDX-License-Identifier: MIT
"""Standalone unit tests for `WriteReceipt`, `Control.low.submit_write_receipt()`, and intake verification.

Covers lazy exports and `python -S` stdlib-only offline purity, existing `WriteTargetSpec` target
bindings (`Peer`, `PeerSnapshot`, tuple, dict), `accepted_at_ns` `0` vs omitted vs positive vs
negative, immediate `WriteReply.operation` verification vs later `low.wait(..., until="done")`
application, malformed operation rejection, legacy `low.submit_write() -> int` compatibility,
preflight/post-reply errors, and zero auto-resend on unknown outcomes.
"""
from __future__ import annotations

from concurrent import futures
import dataclasses
import os
import pathlib
import subprocess
import sys
import threading
import unittest
from typing import Any, Callable, Dict, List, Optional, Tuple

import grpc

import vehicle_sil_control
from vehicle_sil_control import (
    Control,
    ControlError,
    Operation,
    Peer,
    SimTime,
    WriteError,
    WriteReceipt,
    ms,
)
from vehicle_sil_control._stubs import pb, rpc

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_TEST_TIMEOUT_SCALE = max(
    1.0,
    float(os.environ.get("VEHICLE_SIL_TEST_TIMEOUT_SCALE") or os.environ.get("VEHICLE_SIL_TEST_TIMEOUT_SCALE_DEFAULT") or "1"),
)


def scaled(seconds: float) -> float:
    return seconds * _TEST_TIMEOUT_SCALE


@dataclasses.dataclass
class _PeerState:
    participant: str
    connection_id: int
    incarnation: str
    connected: bool = True
    x: int = 10
    sample_ns: int = ms(10).ns
    sequence: int = 1


def _clone_target_result(tr: Any) -> Any:
    cloned = pb.TargetResult()
    cloned.CopyFrom(tr)
    return cloned


def _peer_info_pb(p: _PeerState) -> Any:
    return pb.PeerInfo(
        participant=p.participant,
        incarnation=p.incarnation,
        has_agent=True,
        connected=p.connected,
        virtual_time=True,
        step_ns=ms(10).ns,
        sample_period_ns=ms(10).ns,
        connection_id=p.connection_id,
        first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
        schema=[
            pb.VariableInfo(name="x", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
        ],
    )


def _peer_values_pb(p: _PeerState) -> Any:
    snap = pb.Snapshot(time_ns=p.sample_ns, sequence=p.sequence, values=[pb.Value(i=p.x)]) if p.connected else None
    return pb.PeerValues(
        peer=p.participant,
        incarnation=p.incarnation,
        connected=p.connected,
        virtual_time=True,
        settled=True,
        connection_id=p.connection_id,
        **({"snapshot": snap} if snap is not None else {}),
    )


class _WriteReceiptMockServer:
    """Minimal in-process gRPC ControlService server for `WriteReceipt` unit tests."""

    def __init__(
        self,
        *,
        run_id: str = "run-wr-1",
        peers: Optional[List[_PeerState]] = None,
        features: Tuple[str, ...] = ("bound-write-v1",),
    ) -> None:
        self.run_id = run_id
        self.features = tuple(features)
        self._lock = threading.Lock()
        self.peers: Dict[str, _PeerState] = {p.participant: p for p in (peers or [])}
        self.calls: List[Tuple[str, Any]] = []
        self.next_seq = 1
        self.time_box: Dict[str, Any] = {
            "available": True,
            "paused": True,
            "holding": False,
            "running": True,
            "ended": False,
            "now_ns": ms(10).ns,
            "time_step_ns": ms(10).ns,
            "time_epoch": 2,
        }
        self.operations: Dict[int, Tuple[Any, Dict[str, Any], bool]] = {}
        self.on_write_bound: Optional[Callable[[Any, Any, "_WriteReceiptMockServer"], Any]] = None
        self.server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
        rpc.add_ControlServiceServicer_to_server(self._make_servicer(), self.server)
        port = self.server.add_insecure_port("127.0.0.1:0")
        self.address = f"127.0.0.1:{port}"

    def start(self) -> None:
        self.server.start()

    def stop(self) -> None:
        self.server.stop(0).wait(timeout=scaled(5.0))

    def rpc_count(self, name: str) -> int:
        with self._lock:
            return sum(1 for n, _ in self.calls if n == name)

    def clear_calls(self) -> None:
        with self._lock:
            self.calls.clear()

    def _time_pb(self) -> Any:
        with self._lock:
            b = dict(self.time_box)
        return pb.TimeState(
            available=b["available"],
            paused=b["paused"],
            holding=b["holding"],
            running=b["running"],
            ended=b["ended"],
            now_ns=b["now_ns"],
            time_step_ns=b["time_step_ns"],
            time_epoch=b["time_epoch"],
            speed=1.0,
        )

    def _build_operation_pb(self, seq: int) -> Any:
        with self._lock:
            req_pb, targets_by_peer, done = self.operations[seq]
            return pb.Operation(
                seq=seq,
                request=req_pb,
                done=done,
                targets=[_clone_target_result(t) for t in targets_by_peer.values()],
            )

    def _make_servicer(self) -> Any:
        outer = self

        class _Svc(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("Ping", request.text))
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run=outer.run_id,
                    features=list(outer.features),
                )

            def ListPeers(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("ListPeers", None))
                    infos = [_peer_info_pb(p) for p in outer.peers.values()]
                return pb.ListPeersReply(peers=infos)

            def GetTime(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("GetTime", None))
                return outer._time_pb()

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("GetSnapshot", tuple(request.peers)))
                    names = list(request.peers) if request.peers else sorted(outer.peers.keys())
                    vals = [_peer_values_pb(outer.peers[n]) for n in names if n in outer.peers]
                return pb.GetSnapshotReply(time=outer._time_pb(), consistent=True, settled=True, values=vals)

            def WriteBound(self, request: Any, context: Any) -> Any:
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                with outer._lock:
                    outer.calls.append(("WriteBound", copied))
                if outer.on_write_bound is not None:
                    res = outer.on_write_bound(copied, context, outer)
                    if res is not None:
                        return res
                with outer._lock:
                    seq = outer.next_seq
                    outer.next_seq += 1
                    explicit_by_peer = {t.peer: t for t in copied.targets}
                    ordered_peers = list(dict.fromkeys(w.peer for w in copied.writes))
                    targets_by_peer: Dict[str, Any] = {}
                    for pname in ordered_peers:
                        p = outer.peers.get(pname)
                        wt = explicit_by_peer.get(pname)
                        if p is None:
                            targets_by_peer[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_INVALID,
                                applied_writes=0,
                                reason=f"unknown peer '{pname}'",
                            )
                        elif wt is not None and (
                            (wt.connection_id and wt.connection_id != p.connection_id)
                            or (wt.incarnation and wt.incarnation != p.incarnation)
                        ):
                            targets_by_peer[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_INVALID,
                                applied_writes=0,
                                reason="target binding mismatch",
                            )
                        elif not p.connected:
                            targets_by_peer[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_INVALID,
                                applied_writes=0,
                                reason=f"peer '{pname}' is disconnected",
                            )
                        else:
                            targets_by_peer[pname] = pb.TargetResult(
                                peer=pname,
                                status=pb.TARGET_STATUS_QUEUED,
                            )
                    done = all(
                        t.status not in (
                            pb.TARGET_STATUS_SENT,
                            pb.TARGET_STATUS_QUEUED,
                            pb.TARGET_STATUS_DISCONNECTED,
                        )
                        for t in targets_by_peer.values()
                    )
                    outer.operations[seq] = (copied, targets_by_peer, done)
                    accepted_ns = outer.time_box["now_ns"]
                    op_pb = pb.Operation(
                        seq=seq,
                        request=copied,
                        done=done,
                        targets=[_clone_target_result(t) for t in targets_by_peer.values()],
                    )
                return pb.WriteReply(seq=seq, accepted_at_ns=accepted_ns, operation=op_pb)

            def GetOperation(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("GetOperation", request.seq))
                    if request.seq not in outer.operations:
                        context.abort(grpc.StatusCode.NOT_FOUND, f"no operation {request.seq}")
                return outer._build_operation_pb(request.seq)

            def WaitOperation(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("WaitOperation", (request.seq, request.until)))
                    req_pb, targets_by_peer, done = outer.operations[request.seq]
                    if request.until == pb.WAIT_FOR_DONE and not done:
                        by_peer = {}
                        for w in req_pb.writes:
                            by_peer[w.peer] = by_peer.get(w.peer, 0) + 1
                        for pname, tr in list(targets_by_peer.items()):
                            if tr.status in (
                                pb.TARGET_STATUS_SENT,
                                pb.TARGET_STATUS_QUEUED,
                                pb.TARGET_STATUS_DISCONNECTED,
                            ):
                                targets_by_peer[pname] = pb.TargetResult(
                                    peer=pname,
                                    status=pb.TARGET_STATUS_APPLIED,
                                    applied_at_ns=outer.time_box["now_ns"],
                                    applied_writes=by_peer.get(pname, 0),
                                )
                        outer.operations[request.seq] = (req_pb, targets_by_peer, True)
                return outer._build_operation_pb(request.seq)

            def Stop(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.calls.append(("Stop", request.reason))
                    outer.time_box["ended"] = True
                    outer.time_box["running"] = False
                return outer._time_pb()

        return _Svc()


class WriteReceiptUnitTest(unittest.TestCase):
    def setUp(self) -> None:
        self._servers: List[_WriteReceiptMockServer] = []

    def tearDown(self) -> None:
        for srv in reversed(self._servers):
            srv.stop()

    def _start(self, **kwargs: Any) -> _WriteReceiptMockServer:
        srv = _WriteReceiptMockServer(**kwargs)
        srv.start()
        self._servers.append(srv)
        return srv

    def test_lazy_export_and_stdlib_only_imports(self) -> None:
        self.assertIn("WriteReceipt", vehicle_sil_control.__all__)
        self.assertIs(vehicle_sil_control.WriteReceipt, WriteReceipt)

        env = os.environ.copy()
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        script = (
            "import sys, vehicle_sil_control as vsc, vehicle_sil_control._write_verify; "
            "assert 'WriteReceipt' in vsc.__all__; "
            "assert 'grpc' not in sys.modules; "
            "assert 'vehicle_sil_control.client' not in sys.modules; "
            "print('ok')"
        )
        proc = subprocess.run(
            [sys.executable, "-S", "-c", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=scaled(20.0),
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"stdout={proc.stdout!r} stderr={proc.stderr!r}")
        self.assertEqual(proc.stdout.strip(), "ok")

    def test_submit_write_receipt_intake_vs_applied_existing_targets_and_legacy_seq(self) -> None:
        srv = self._start(
            peers=[
                _PeerState(participant="A", connection_id=3, incarnation="inc-a2"),
                _PeerState(participant="B", connection_id=2, incarnation="inc-b1"),
            ]
        )

        with Control.for_current_run(srv.address) as c:
            peers_by_name = {p.participant: p for p in c.peers()}
            snap = c.snapshot(["A", "B"])

            # Mixed per-target intake: A matches (queued), B has stale connection_id (invalid).
            receipt = c.low.submit_write_receipt(
                {"A": {"x": 11}, "B": {"x": 22}},
                targets={
                    "A": peers_by_name["A"],
                    "B": ("inc-b1", 1),
                },
            )
            self.assertIsInstance(receipt, WriteReceipt)
            self.assertEqual(receipt.seq, 1)
            self.assertEqual(receipt.accepted_at, ms(10))
            self.assertIsNotNone(receipt.operation)
            assert receipt.operation is not None
            self.assertFalse(receipt.operation.done)
            self.assertEqual(receipt.operation.target("A").status, "queued")
            self.assertIsNone(receipt.operation.target("A").applied_writes)
            self.assertEqual(receipt.operation.target("B").status, "invalid")
            self.assertEqual(receipt.operation.target("B").applied_writes, 0)

            # Explicit completion separates application from intake receipt.
            done_op = c.low.wait(receipt.seq, until="done")
            self.assertTrue(done_op.done)
            self.assertEqual(done_op.target("A").status, "applied")
            self.assertEqual(done_op.target("A").applied_writes, 1)
            self.assertEqual(done_op.target("B").status, "invalid")

            # Existing WriteTargetSpec forms: PeerSnapshot and dict target bindings.
            r_snap = c.low.submit_write_receipt(
                {"A": {"x": 12}, "B": {"x": 23}},
                targets={
                    "A": snap.peers["A"],
                    "B": {"incarnation": "inc-b1", "connection_id": 2},
                },
            )
            self.assertIsNotNone(r_snap.operation)
            assert r_snap.operation is not None
            self.assertEqual(r_snap.operation.target("A").status, "queued")
            self.assertEqual(r_snap.operation.target("B").status, "queued")

            # Legacy low.submit_write() still returns plain int seq (backward compatible).
            legacy_seq = c.low.submit_write({"A": {"x": 13}}, targets={"A": ("inc-a2", 3)})
            self.assertIs(type(legacy_seq), int)
            self.assertEqual(legacy_seq, r_snap.seq + 1)

    def test_pre_intake_disconnected_vs_post_queue_disconnected_and_already_applied(self) -> None:
        srv = self._start(
            peers=[
                _PeerState(participant="A", connection_id=3, incarnation="inc-a2", connected=True),
                _PeerState(participant="B", connection_id=2, incarnation="inc-b1", connected=False),
            ]
        )

        with Control.for_current_run(srv.address) as c:
            # 1. Peer already disconnected BEFORE intake settles immediately as terminal Invalid.
            srv.clear_calls()
            r_pre_disc = c.low.submit_write_receipt(
                {"B": {"x": 1}},
                targets={"B": ("inc-b1", 2)},
            )
            self.assertEqual(srv.rpc_count("WriteBound"), 1)
            self.assertIsNotNone(r_pre_disc.operation)
            assert r_pre_disc.operation is not None
            self.assertTrue(r_pre_disc.operation.done)
            self.assertEqual(r_pre_disc.operation.target("B").status, "invalid")
            self.assertEqual(r_pre_disc.operation.target("B").applied_writes, 0)
            self.assertIn("disconnected", r_pre_disc.operation.target("B").reason)

            # Mixed write: live A queues while pre-disconnected B settles immediately as invalid.
            r_mixed = c.low.submit_write_receipt(
                {"A": {"x": 2}, "B": {"x": 3}},
                targets={"A": ("inc-a2", 3), "B": ("inc-b1", 2)},
            )
            self.assertIsNotNone(r_mixed.operation)
            assert r_mixed.operation is not None
            self.assertFalse(r_mixed.operation.done)
            self.assertEqual(r_mixed.operation.target("A").status, "queued")
            self.assertIsNone(r_mixed.operation.target("A").applied_writes)
            self.assertEqual(r_mixed.operation.target("B").status, "invalid")
            self.assertEqual(r_mixed.operation.target("B").applied_writes, 0)
            done_mixed = c.low.wait(r_mixed.seq, until="done")
            self.assertTrue(done_mixed.done)
            self.assertEqual(done_mixed.target("A").status, "applied")
            self.assertEqual(done_mixed.target("A").applied_writes, 1)
            self.assertEqual(done_mixed.target("B").status, "invalid")

            # 2. Link drop AFTER queued -> uncertain Disconnected (done=False); wait on same seq, 0 resend.
            def _post_queue_disconnect(req: Any, _ctx: Any, s: _WriteReceiptMockServer) -> Any:
                with s._lock:
                    seq = s.next_seq
                    s.next_seq += 1
                    tr = pb.TargetResult(
                        peer="A",
                        status=pb.TARGET_STATUS_DISCONNECTED,
                        reason="the link was lost; the agent may still report the result",
                    )
                    s.operations[seq] = (req, {"A": tr}, False)
                    op_pb = pb.Operation(seq=seq, request=req, done=False, targets=[_clone_target_result(tr)])
                    accepted_ns = s.time_box["now_ns"]
                return pb.WriteReply(seq=seq, accepted_at_ns=accepted_ns, operation=op_pb)

            srv.clear_calls()
            srv.on_write_bound = _post_queue_disconnect
            r_disc = c.low.submit_write_receipt({"A": {"x": 4}})
            self.assertEqual(srv.rpc_count("WriteBound"), 1)
            self.assertIsNotNone(r_disc.operation)
            assert r_disc.operation is not None
            self.assertFalse(r_disc.operation.done)
            self.assertEqual(r_disc.operation.target("A").status, "disconnected")
            self.assertIsNone(r_disc.operation.target("A").applied_writes)

            # Querying and waiting on the SAME seq observes later settlement without re-sending WriteBound.
            polled = c.low.operation(r_disc.seq)
            self.assertFalse(polled.done)
            self.assertEqual(polled.target("A").status, "disconnected")
            self.assertIsNone(polled.target("A").applied_writes)
            settled = c.low.wait(r_disc.seq, until="done")
            self.assertTrue(settled.done)
            self.assertEqual(settled.target("A").status, "applied")
            self.assertEqual(settled.target("A").applied_writes, 1)
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

            # 3. Target already applied by the time WriteReply is built (flush_admitted -> operation).
            def _already_applied(req: Any, _ctx: Any, s: _WriteReceiptMockServer) -> Any:
                with s._lock:
                    seq = s.next_seq
                    s.next_seq += 1
                    now_ns = s.time_box["now_ns"]
                    tr = pb.TargetResult(
                        peer="A",
                        status=pb.TARGET_STATUS_APPLIED,
                        applied_at_ns=now_ns,
                        applied_writes=1,
                    )
                    s.operations[seq] = (req, {"A": tr}, True)
                    op_pb = pb.Operation(seq=seq, request=req, done=True, targets=[_clone_target_result(tr)])
                return pb.WriteReply(seq=seq, accepted_at_ns=now_ns, operation=op_pb)

            srv.clear_calls()
            srv.on_write_bound = _already_applied
            r_applied = c.low.submit_write_receipt({"A": {"x": 5}})
            self.assertEqual(srv.rpc_count("WriteBound"), 1)
            self.assertEqual(srv.rpc_count("WaitOperation"), 0)
            self.assertEqual(r_applied.accepted_at, ms(10))
            self.assertIsNotNone(r_applied.operation)
            assert r_applied.operation is not None
            self.assertTrue(r_applied.operation.done)
            self.assertEqual(r_applied.operation.target("A").status, "applied")
            self.assertEqual(r_applied.operation.target("A").applied_at, ms(10))
            self.assertEqual(r_applied.operation.target("A").applied_writes, 1)

            # 4. Normal next operations and legacy submit_write() int seq remain intact.
            srv.on_write_bound = None
            r_next = c.low.submit_write_receipt({"A": {"x": 6}})
            self.assertTrue(c.low.wait(r_next.seq, until="done").ok)
            legacy_seq = c.low.submit_write({"A": {"x": 7}})
            self.assertIs(type(legacy_seq), int)
            self.assertEqual(legacy_seq, r_next.seq + 1)
            self.assertTrue(c.low.wait(legacy_seq, until="done").ok)
            self.assertTrue(c.sim.stop().ended)

    def test_accepted_at_zero_vs_omitted_vs_positive_vs_negative(self) -> None:
        srv = self._start(peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-a1")])

        with Control.for_current_run(srv.address) as c:
            # 1. Explicit accepted_at_ns == 0 -> SimTime(0) (NOT None!).
            srv.on_write_bound = lambda req, _ctx, s: pb.WriteReply(seq=1, accepted_at_ns=0)
            r_zero = c.low.submit_write_receipt({"A": {"x": 1}})
            self.assertEqual(r_zero.seq, 1)
            self.assertIsNotNone(r_zero.accepted_at)
            self.assertEqual(r_zero.accepted_at, SimTime(0))
            self.assertIsNone(r_zero.operation)

            # 2. Omitted accepted_at_ns -> None (distinct from SimTime(0)).
            srv.on_write_bound = lambda req, _ctx, s: pb.WriteReply(seq=2)
            r_absent = c.low.submit_write_receipt({"A": {"x": 2}})
            self.assertEqual(r_absent.seq, 2)
            self.assertIsNone(r_absent.accepted_at)
            self.assertIsNone(r_absent.operation)

            # 3. Positive accepted_at_ns -> matching SimTime.
            srv.on_write_bound = lambda req, _ctx, s: pb.WriteReply(seq=3, accepted_at_ns=ms(25).ns)
            r_pos = c.low.submit_write_receipt({"A": {"x": 3}})
            self.assertEqual(r_pos.accepted_at, ms(25))

            # 4. Negative accepted_at_ns -> rejected as inconsistent-operation with 0 auto-resend.
            srv.clear_calls()
            srv.on_write_bound = lambda req, _ctx, s: pb.WriteReply(seq=4, accepted_at_ns=-1)
            with self.assertRaises(WriteError) as neg_err:
                c.low.submit_write_receipt({"A": {"x": 4}})
            self.assertEqual((neg_err.exception.stage, neg_err.exception.outcome), ("submit", "unknown"))
            self.assertEqual(neg_err.exception.reason, "inconsistent-operation")
            self.assertEqual(neg_err.exception.seq, 4)
            self.assertIsNone(neg_err.exception.operation)
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

            # Legacy submit_write() also rejects negative accepted_at_ns without resending.
            srv.clear_calls()
            with self.assertRaises(WriteError) as leg_neg:
                c.low.submit_write({"A": {"x": 4}})
            self.assertEqual(leg_neg.exception.reason, "inconsistent-operation")
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

    def test_malformed_operation_rejected_without_auto_resend(self) -> None:
        srv = self._start(peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-a1")])

        with Control.for_current_run(srv.address) as c:
            def _bad_cases(req: Any) -> List[Tuple[str, Any]]:
                wrong_req = pb.WriteRequest()
                wrong_req.CopyFrom(req)
                wrong_req.writes[0].value.i = 9999
                return [
                    (
                        "seq-mismatch",
                        pb.WriteReply(
                            seq=10,
                            operation=pb.Operation(
                                seq=11,
                                request=req,
                                done=False,
                                targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                            ),
                        ),
                    ),
                    (
                        "missing-request",
                        pb.WriteReply(
                            seq=12,
                            operation=pb.Operation(
                                seq=12,
                                done=False,
                                targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                            ),
                        ),
                    ),
                    (
                        "request-mismatch",
                        pb.WriteReply(
                            seq=13,
                            operation=pb.Operation(
                                seq=13,
                                request=wrong_req,
                                done=False,
                                targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                            ),
                        ),
                    ),
                    (
                        "unknown-status",
                        pb.WriteReply(
                            seq=14,
                            operation=pb.Operation(
                                seq=14,
                                request=req,
                                done=False,
                                targets=[pb.TargetResult(peer="A", status=99)],
                            ),
                        ),
                    ),
                    (
                        "missing-target",
                        pb.WriteReply(
                            seq=15,
                            operation=pb.Operation(seq=15, request=req, done=True, targets=[]),
                        ),
                    ),
                    (
                        "duplicate-target",
                        pb.WriteReply(
                            seq=16,
                            operation=pb.Operation(
                                seq=16,
                                request=req,
                                done=False,
                                targets=[
                                    pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED),
                                    pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED),
                                ],
                            ),
                        ),
                    ),
                    (
                        "applied-on-queued",
                        pb.WriteReply(
                            seq=17,
                            operation=pb.Operation(
                                seq=17,
                                request=req,
                                done=False,
                                targets=[
                                    pb.TargetResult(
                                        peer="A",
                                        status=pb.TARGET_STATUS_QUEUED,
                                        applied_writes=1,
                                    )
                                ],
                            ),
                        ),
                    ),
                    (
                        "done-true-while-queued",
                        pb.WriteReply(
                            seq=18,
                            operation=pb.Operation(
                                seq=18,
                                request=req,
                                done=True,
                                targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                            ),
                        ),
                    ),
                    (
                        "unspecified-status",
                        pb.WriteReply(
                            seq=19,
                            operation=pb.Operation(
                                seq=19,
                                request=req,
                                done=False,
                                targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_UNSPECIFIED)],
                            ),
                        ),
                    ),
                    (
                        "done-false-while-final",
                        pb.WriteReply(
                            seq=20,
                            operation=pb.Operation(
                                seq=20,
                                request=req,
                                done=False,
                                targets=[
                                    pb.TargetResult(
                                        peer="A",
                                        status=pb.TARGET_STATUS_INVALID,
                                        applied_writes=0,
                                        reason="bad",
                                    )
                                ],
                            ),
                        ),
                    ),
                ]

            sample_req = pb.WriteRequest(
                writes=[pb.PeerWrite(peer="A", name="x", value=pb.Value(i=5))],
                targets=[pb.WriteTarget(peer="A", incarnation="inc-a1", connection_id=2)],
            )
            for label, _ in _bad_cases(sample_req):
                srv.clear_calls()

                def _hook(req: Any, _ctx: Any, _s: _WriteReceiptMockServer, lbl: str = label) -> Any:
                    for name, rep in _bad_cases(req):
                        if name == lbl:
                            return rep
                    raise AssertionError(lbl)

                srv.on_write_bound = _hook
                with self.assertRaises(WriteError, msg=label) as err:
                    c.low.submit_write_receipt({"A": {"x": 5}})
                self.assertEqual((err.exception.stage, err.exception.outcome), ("submit", "unknown"), msg=label)
                self.assertEqual(err.exception.reason, "inconsistent-operation", msg=label)
                self.assertIsNone(err.exception.operation, msg=label)
                self.assertEqual(srv.rpc_count("WriteBound"), 1, msg=label)

            # Legacy low.submit_write() and Control.write() also reject malformed WriteReply.operation (0 resend).
            srv.on_write_bound = lambda req, _ctx, _s: pb.WriteReply(
                seq=21,
                operation=pb.Operation(
                    seq=22,
                    request=req,
                    done=False,
                    targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                ),
            )
            srv.clear_calls()
            with self.assertRaises(WriteError) as leg_bad:
                c.low.submit_write({"A": {"x": 5}})
            self.assertEqual((leg_bad.exception.stage, leg_bad.exception.outcome), ("submit", "unknown"))
            self.assertEqual(leg_bad.exception.reason, "inconsistent-operation")
            self.assertIsNone(leg_bad.exception.operation)
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

            srv.clear_calls()
            with self.assertRaises(WriteError) as high_bad:
                c.write(updates={"A": {"x": 5}}, step=ms(10))
            self.assertEqual((high_bad.exception.stage, high_bad.exception.outcome), ("submit", "unknown"))
            self.assertEqual(high_bad.exception.reason, "inconsistent-operation")
            self.assertIsNone(high_bad.exception.operation)
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

            # Next legitimate write still succeeds after rejections.
            srv.on_write_bound = None
            ok_receipt = c.low.submit_write_receipt({"A": {"x": 6}})
            self.assertIsNotNone(ok_receipt.operation)
            assert ok_receipt.operation is not None
            self.assertEqual(ok_receipt.operation.target("A").status, "queued")

    def test_unknown_outcomes_preflight_and_next_valid_ops(self) -> None:
        srv_no_feat = self._start(
            peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-a1")],
            features=(),
        )
        with Control.for_current_run(srv_no_feat.address) as c_old:
            with self.assertRaises(WriteError) as feat_err:
                c_old.low.submit_write_receipt({"A": {"x": 1}})
            self.assertEqual((feat_err.exception.stage, feat_err.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual(feat_err.exception.reason, "unsupported-server")
            self.assertEqual(srv_no_feat.rpc_count("WriteBound"), 0)

        srv = self._start(peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-a1")])
        with Control.for_current_run(srv.address) as c:
            for code in (grpc.StatusCode.DEADLINE_EXCEEDED, grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.INTERNAL):
                srv.clear_calls()
                srv.on_write_bound = lambda _req, ctx, _s, st=code: ctx.abort(st, "transport unknown")
                with self.assertRaises(WriteError) as err:
                    c.low.submit_write_receipt({"A": {"x": 9}})
                self.assertEqual((err.exception.stage, err.exception.outcome), ("submit", "unknown"))
                self.assertEqual(srv.rpc_count("WriteBound"), 1)

            srv.clear_calls()
            srv.on_write_bound = lambda _req, _ctx, _s: pb.WriteReply(seq=0)
            with self.assertRaises(WriteError) as seq0_err:
                c.low.submit_write_receipt({"A": {"x": 9}})
            self.assertEqual((seq0_err.exception.stage, seq0_err.exception.outcome), ("submit", "unknown"))
            self.assertEqual(seq0_err.exception.reason, "invalid-seq")
            self.assertEqual(srv.rpc_count("WriteBound"), 1)

            # Next valid write, wait, and global stop succeed cleanly.
            srv.on_write_bound = None
            rec = c.low.submit_write_receipt({"A": {"x": 10}})
            done = c.low.wait(rec.seq, until="done")
            self.assertTrue(done.ok)
            stopped = c.sim.stop()
            self.assertTrue(stopped.ended)

    def test_preflight_validation_post_reply_invalidation_and_closed_control(self) -> None:
        srv = self._start(peers=[_PeerState(participant="A", connection_id=2, incarnation="inc-a1")])
        with Control.for_current_run(srv.address) as c:
            with self.assertRaises(ValueError):
                c.low.submit_write_receipt({})
            with self.assertRaises(ValueError):
                c.low.submit_write_receipt({"A": {"x": 1}}, late="invalid")  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                c.low.submit_write_receipt({"A": {"x": 1}}, at="10ms")  # type: ignore[arg-type]
            self.assertEqual(srv.rpc_count("WriteBound"), 0)

            # Bind A first, then trigger peer invalidation while WriteBound is in flight (channel stays open):
            # post-reply check raises submit/unknown while preserving seq and verified intake operation.
            self.assertIsNotNone(c.snapshot(["A"]).peers["A"])
            drift_reasons: List[Optional[str]] = []

            def _invalidate_mid_rpc(req: Any, _ctx: Any, s: _WriteReceiptMockServer) -> Any:
                with s._lock:
                    s.peers["A"] = _PeerState(participant="A", connection_id=9, incarnation="inc-a9")
                try:
                    c.snapshot(["A"])
                except ControlError as drift:
                    drift_reasons.append(drift.reason)
                op_pb = pb.Operation(
                    seq=77,
                    request=req,
                    done=False,
                    targets=[pb.TargetResult(peer="A", status=pb.TARGET_STATUS_QUEUED)],
                )
                return pb.WriteReply(seq=77, accepted_at_ns=0, operation=op_pb)

            srv.on_write_bound = _invalidate_mid_rpc
            with self.assertRaises(WriteError) as post_inv:
                c.low.submit_write_receipt({"A": {"x": 1}})
            self.assertEqual(drift_reasons, ["connection-changed"])
            self.assertEqual((post_inv.exception.stage, post_inv.exception.outcome), ("submit", "unknown"))
            self.assertEqual(post_inv.exception.reason, "connection-changed")
            self.assertEqual(post_inv.exception.seq, 77)
            self.assertIsNotNone(post_inv.exception.operation)
            assert post_inv.exception.operation is not None
            self.assertEqual(post_inv.exception.operation.target("A").status, "queued")

            # Already-closed Control fails preflight with 0 RPCs.
            c.close()
            srv.clear_calls()
            with self.assertRaises(WriteError) as closed_pre:
                c.low.submit_write_receipt({"A": {"x": 1}})
            self.assertEqual((closed_pre.exception.stage, closed_pre.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual(closed_pre.exception.reason, "closed")
            self.assertEqual(srv.rpc_count("WriteBound"), 0)


if __name__ == "__main__":
    unittest.main()
