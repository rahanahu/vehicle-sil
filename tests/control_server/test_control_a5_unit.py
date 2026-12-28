# SPDX-License-Identifier: MIT
"""Permanent unit regression tests for vehicle-sil v0.14.0 A5 Python SDK Core.

Covers Owner Decisions ①-④, shared pure `grpc_helpers.build_write_request`, pure time-plan &
real-stop verification, pure response & applied-time verification, single absolute deadline,
structured `WriteError` evidence preservation, recovery, and typing/stdlib-only safety.
"""
from __future__ import annotations

import ast
from collections.abc import Mapping as AbcMapping
from concurrent import futures
import math
import pathlib
import subprocess
import sys
import threading
import unittest
from typing import Any, Callable, Dict, List, Optional, Tuple
from unittest import mock

import grpc

import vehicle_sil_control
from vehicle_sil_control import (
    Control,
    ControlError,
    Operation,
    SimTime,
    Target,
    TimeState,
    WriteError,
    client as client_mod,
    grpc_helpers,
    ms,
    ns,
)
from vehicle_sil_control._stubs import pb, rpc
from vehicle_sil_control._time_plan import (
    PeerScheduleInfo,
    TimePlanError,
    plan_pause,
    plan_run_until,
    plan_running_write,
    plan_step,
    verify_passive_paused,
    verify_stop,
)
from vehicle_sil_control.protocol import STEP_MS_MAX

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


class _FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def monotonic(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _A5MockServer:
    """In-process programmable gRPC ControlService for deterministic A5 unit tests."""

    def __init__(
        self,
        *,
        run_id: str = "run-a5-1",
        token: Optional[str] = None,
        peers: Optional[List[Tuple[str, bool, int]]] = None,
        initial_time: Optional[Dict[str, Any]] = None,
    ) -> None:
        self.run_id = run_id
        self.token = token
        self.peers_spec = peers if peers is not None else [
            ("Engine", True, ms(10).ns),
            ("Dash", True, ms(5).ns),
        ]
        self.time_box: Dict[str, Any] = {
            "available": True,
            "now_ns": ms(100).ns,
            "paused": True,
            "pause_target_ns": None,
            "running": True,
            "ended": False,
            "holding": False,
            "time_step_ns": ms(10).ns,
            "time_epoch": 5,
        }
        if initial_time:
            self.time_box.update(initial_time)

        self.calls: List[Tuple[str, Any, Dict[str, str]]] = []
        self.sent_requests: Dict[int, Any] = {}
        self.next_seq = 1
        self.require_run_match = True
        self.features: List[str] = ["bound-write-v1"]
        self.write_bound_unimplemented = False
        self.side_effects: List[Tuple[str, str, Any]] = []

        # Optional per-RPC hooks: hook(request, context, server) -> reply or None (use default)
        self.on_ping: Optional[Callable[..., Any]] = None
        self.on_list_peers: Optional[Callable[..., Any]] = None
        self.on_get_time: Optional[Callable[..., Any]] = None
        self.on_write: Optional[Callable[..., Any]] = None
        self.on_wait_operation: Optional[Callable[..., Any]] = None
        self.on_get_operation: Optional[Callable[..., Any]] = None
        self.on_step: Optional[Callable[..., Any]] = None
        self.on_run_until: Optional[Callable[..., Any]] = None
        self.on_pause: Optional[Callable[..., Any]] = None
        self.on_wait_paused: Optional[Callable[..., Any]] = None
        self.on_resume: Optional[Callable[..., Any]] = None
        self.on_can_summary: Optional[Callable[..., Any]] = None
        self.on_get_snapshot: Optional[Callable[..., Any]] = None

        self._server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
        rpc.add_ControlServiceServicer_to_server(self._make_servicer(), self._server)
        port = self._server.add_insecure_port("127.0.0.1:0")
        self._server.start()
        self.address = f"127.0.0.1:{port}"

    def stop(self) -> None:
        self._server.stop(0).wait()

    def clear_calls(self) -> None:
        self.calls.clear()

    def rpc_names(self) -> List[str]:
        return [name for name, _, _ in self.calls]

    def _time_pb(self, overrides: Optional[Dict[str, Any]] = None) -> Any:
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

    def _check_auth_and_run(self, context: Any, *, check_run: bool = True) -> Dict[str, str]:
        meta = dict(context.invocation_metadata())
        if self.token is not None:
            if meta.get("authorization") != f"Bearer {self.token}":
                context.abort(grpc.StatusCode.UNAUTHENTICATED, "missing or invalid token")
        if check_run and self.require_run_match and self.run_id:
            asked = meta.get("vehicle-sil-run")
            if asked is None:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-required"),))
                context.abort(grpc.StatusCode.FAILED_PRECONDITION, "run required")
            if asked != self.run_id:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-changed"),))
                context.abort(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"call is for run '{asked}', server belongs to '{self.run_id}'",
                )
        return meta

    def _peer_period_ns(self, peer: str) -> Optional[int]:
        for name, vt, step_ns in self.peers_spec:
            if name == peer and vt and step_ns > 0:
                return step_ns
        return None

    def _make_servicer(self) -> Any:
        outer = self

        class _Svc(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context, check_run=False)
                outer.calls.append(("Ping", request.text, meta))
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
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("ListPeers", None, meta))
                if outer.on_list_peers is not None:
                    res = outer.on_list_peers(request, context, outer)
                    if res is not None:
                        return res
                infos = [
                    pb.PeerInfo(
                        participant=name,
                        incarnation=f"{name}-inc1",
                        connected=True,
                        has_agent=True,
                        simulation_state="Running",
                        virtual_time=vt,
                        step_ns=step_ns,
                        sample_period_ns=step_ns,
                        connection_id=idx + 1,
                        first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                        schema=[
                            pb.VariableInfo(
                                name="v0",
                                type=pb.VALUE_TYPE_INTEGER,
                                causality=pb.CAUSALITY_INPUT,
                            ),
                            pb.VariableInfo(
                                name="v1",
                                type=pb.VALUE_TYPE_INTEGER,
                                causality=pb.CAUSALITY_INPUT,
                            ),
                        ],
                    )
                    for idx, (name, vt, step_ns) in enumerate(outer.peers_spec)
                ]
                return pb.ListPeersReply(peers=infos)

            def GetTime(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("GetTime", None, meta))
                if outer.on_get_time is not None:
                    res = outer.on_get_time(request, context, outer)
                    if res is not None:
                        return res
                return outer._time_pb()

            def Write(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                outer.calls.append(("Write", copied, meta))
                if outer.on_write is not None:
                    res = outer.on_write(request, context, outer)
                    if res is not None:
                        return res
                seq = outer.next_seq
                outer.next_seq += 1
                outer.sent_requests[seq] = copied
                for w in copied.writes:
                    outer.side_effects.append((outer.run_id, w.peer, w.name))
                return pb.WriteReply(seq=seq)

            def WriteBound(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                copied = pb.WriteRequest()
                copied.CopyFrom(request)
                outer.calls.append(("WriteBound", copied, meta))
                if outer.write_bound_unimplemented:
                    context.abort(grpc.StatusCode.UNIMPLEMENTED, "Method not implemented!")
                if outer.on_write is not None:
                    res = outer.on_write(request, context, outer)
                    if res is not None:
                        return res
                seq = outer.next_seq
                outer.next_seq += 1
                outer.sent_requests[seq] = copied
                for w in copied.writes:
                    outer.side_effects.append((outer.run_id, w.peer, w.name))
                return pb.WriteReply(seq=seq)

            def WaitOperation(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("WaitOperation", (request.seq, request.until, request.timeout_ms), meta))
                if outer.on_wait_operation is not None:
                    res = outer.on_wait_operation(request, context, outer)
                    if res is not None:
                        return res
                req_pb = outer.sent_requests[request.seq]
                peer_counts: Dict[str, int] = {}
                for w in req_pb.writes:
                    peer_counts[w.peer] = peer_counts.get(w.peer, 0) + 1
                if request.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=request.seq,
                        request=req_pb,
                        done=False,
                        targets=[
                            pb.TargetResult(peer=p, status=pb.TARGET_STATUS_QUEUED)
                            for p in peer_counts
                        ],
                    )
                targets = []
                for p, cnt in peer_counts.items():
                    period = outer._peer_period_ns(p)
                    if not req_pb.HasField("at_ns"):
                        applied_ns = 0 if outer.time_box["now_ns"] == 0 else outer.time_box["now_ns"]
                    elif period is not None:
                        # First multiple of period >= req_pb.at_ns
                        applied_ns = ((req_pb.at_ns + period - 1) // period) * period
                    else:
                        applied_ns = outer.time_box["now_ns"]
                    targets.append(
                        pb.TargetResult(
                            peer=p,
                            status=pb.TARGET_STATUS_APPLIED,
                            applied_at_ns=applied_ns,
                            applied_writes=cnt,
                        )
                    )
                return pb.Operation(seq=request.seq, request=req_pb, done=True, targets=targets)

            def GetOperation(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("GetOperation", request.seq, meta))
                if outer.on_get_operation is not None:
                    res = outer.on_get_operation(request, context, outer)
                    if res is not None:
                        return res
                req_pb = outer.sent_requests[request.seq]
                peer_counts: Dict[str, int] = {}
                for w in req_pb.writes:
                    peer_counts[w.peer] = peer_counts.get(w.peer, 0) + 1
                return pb.Operation(
                    seq=request.seq,
                    request=req_pb,
                    done=False,
                    targets=[pb.TargetResult(peer=p, status=pb.TARGET_STATUS_QUEUED) for p in peer_counts],
                )

            def Step(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("Step", request.duration_ns, meta))
                if outer.on_step is not None:
                    res = outer.on_step(request, context, outer)
                    if res is not None:
                        return res
                from_ns = 0 if outer.time_box["holding"] else outer.time_box["now_ns"]
                grid = outer.time_box["time_step_ns"]
                dur_ms = (request.duration_ns + 999_999) // 1_000_000
                rounded = ((dur_ms * 1_000_000 + grid - 1) // grid) * grid
                outer.time_box["now_ns"] = from_ns + rounded
                outer.time_box["holding"] = False
                outer.time_box["running"] = True
                outer.time_box["paused"] = True
                outer.time_box["pause_target_ns"] = None
                outer.time_box["time_epoch"] += 1
                return outer._time_pb()

            def RunUntil(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("RunUntil", request.at_ns, meta))
                if outer.on_run_until is not None:
                    res = outer.on_run_until(request, context, outer)
                    if res is not None:
                        return res
                at_ms = (request.at_ns + 999_999) // 1_000_000
                grid = outer.time_box["time_step_ns"]
                rounded = ((at_ms * 1_000_000 + grid - 1) // grid) * grid
                if not outer.time_box["holding"] and outer.time_box["paused"] and rounded <= outer.time_box["now_ns"]:
                    outer.time_box["time_epoch"] += 1
                    return outer._time_pb()
                outer.time_box["now_ns"] = rounded
                outer.time_box["holding"] = False
                outer.time_box["running"] = True
                outer.time_box["paused"] = True
                outer.time_box["pause_target_ns"] = None
                outer.time_box["time_epoch"] += 1
                return outer._time_pb()

            def Pause(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                at_val = request.at_ns if request.HasField("at_ns") else None
                outer.calls.append(("Pause", at_val, meta))
                if outer.on_pause is not None:
                    res = outer.on_pause(request, context, outer)
                    if res is not None:
                        return res
                outer.time_box["time_epoch"] += 1
                if at_val is not None:
                    outer.time_box["pause_target_ns"] = at_val
                else:
                    outer.time_box["paused"] = True
                    pt = outer.time_box.get("pause_target_ns")
                    if pt is not None and pt > outer.time_box["now_ns"]:
                        outer.time_box["pause_target_ns"] = None
                return outer._time_pb()

            def WaitPaused(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("WaitPaused", request.timeout_ms, meta))
                if outer.on_wait_paused is not None:
                    res = outer.on_wait_paused(request, context, outer)
                    if res is not None:
                        return res
                return outer._time_pb()

            def Resume(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("Resume", context.time_remaining(), meta))
                if outer.on_resume is not None:
                    res = outer.on_resume(request, context, outer)
                    if res is not None:
                        return res
                outer.time_box["paused"] = False
                return outer._time_pb()

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("GetSnapshot", tuple(request.peers), meta))
                if outer.on_get_snapshot is not None:
                    res = outer.on_get_snapshot(request, context, outer)
                    if res is not None:
                        return res
                return pb.GetSnapshotReply(time=outer._time_pb(), consistent=True, settled=True, values=[])

            def GetCanSummary(self, request: Any, context: Any) -> Any:
                meta = outer._check_auth_and_run(context)
                outer.calls.append(("GetCanSummary", context.time_remaining(), meta))
                if outer.on_can_summary is not None:
                    res = outer.on_can_summary(request, context, outer)
                    if res is not None:
                        return res
                return pb.GetCanSummaryReply()

        return _Svc()


class GrpcHelpersWriteRequestTest(unittest.TestCase):
    """Shared pure `build_write_request` and `flatten_write_updates` contract tests."""

    def test_order_duplicates_at_zero_vs_none_and_late_policies(self) -> None:
        entries = [
            ("Engine", "v0", 10),
            ("Dash", "flag", True),
            ("Engine", "v0", 20),  # duplicate (peer, name) MUST be preserved in order
            ("Engine", "mode", "DRIVE"),
            ("Dash", "gain", 2.5),
            ("Engine", "min_i64", -(1 << 63)),
            ("Engine", "max_i64", (1 << 63) - 1),
        ]
        req0 = grpc_helpers.build_write_request(entries, pb, at_ns=0, late="apply")
        self.assertTrue(req0.HasField("at_ns"))
        self.assertEqual(req0.at_ns, 0)
        self.assertEqual(req0.late, pb.LATE_POLICY_APPLY_NEXT)
        self.assertEqual(len(req0.writes), 7)
        self.assertEqual([(w.peer, w.name) for w in req0.writes], [(p, n) for p, n, _ in entries])
        self.assertEqual(req0.writes[0].value.i, 10)
        self.assertEqual(req0.writes[2].value.i, 20)
        self.assertTrue(req0.writes[1].value.b)
        self.assertEqual(req0.writes[3].item, "DRIVE")
        self.assertEqual(req0.writes[4].value.d, 2.5)
        self.assertEqual(req0.writes[5].value.i, -(1 << 63))
        self.assertEqual(req0.writes[6].value.i, (1 << 63) - 1)

        req_none = grpc_helpers.build_write_request(entries, pb, at_ns=None, late="reject", allow_gui_late=False)
        self.assertFalse(req_none.HasField("at_ns"))
        self.assertEqual(req_none.late, pb.LATE_POLICY_REJECT)

        with self.assertRaises(ValueError) as gui_late_err:
            grpc_helpers.build_write_request(entries, pb, late="apply", allow_gui_late=False)
        self.assertIn("apply_next", str(gui_late_err.exception))

    def test_validation_rejects_empty_overflow_nonfinite_and_bad_types(self) -> None:
        with self.assertRaises(ValueError):
            grpc_helpers.build_write_request([], pb)
        with self.assertRaises(ValueError):
            grpc_helpers.flatten_write_updates({})
        with self.assertRaises(ValueError):
            grpc_helpers.flatten_write_updates({"Engine": {}})
        with self.assertRaises(ValueError):
            grpc_helpers.flatten_write_updates({"": {"v0": 1}})
        with self.assertRaises(ValueError):
            grpc_helpers.flatten_write_updates({"Engine": {"": 1}})
        with self.assertRaises(ValueError):
            grpc_helpers.flatten_write_updates({"Engine": {"mode": ""}})
        for bad_int in (-(1 << 63) - 1, 1 << 63):
            with self.assertRaises(ValueError):
                grpc_helpers.build_write_request([("Engine", "v0", bad_int)], pb)
        for bad_float in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                grpc_helpers.build_write_request([("Engine", "v0", bad_float)], pb)
        for bad_val in (None, [1], {"a": 1}, ms(10)):
            with self.assertRaises(TypeError):
                grpc_helpers.build_write_request([("Engine", "v0", bad_val)], pb)
        with self.assertRaises(TypeError):
            grpc_helpers.build_write_request([("Engine", "v0", 1)], pb, at_ns=True)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            grpc_helpers.build_write_request([("Engine", "v0", 1)], pb, at_ns=1 << 63)


class OwnerDecisionsUnitTest(unittest.TestCase):
    """Comprehensive tests for Owner Decisions ①, ②, ③, ④, error stages, deadlines, and recovery."""

    def _start(self, **kwargs: Any) -> _A5MockServer:
        srv = _A5MockServer(**kwargs)
        self.addCleanup(srv.stop)
        return srv

    # ------------------------------------------------------------------
    # Owner Decision ①: Omitted advance (c.write(updates=...))
    # ------------------------------------------------------------------

    def test_decision1_omitted_advance_running_vs_paused_hold_ended_unavailable(self) -> None:
        srv = self._start(
            initial_time={
                "available": True,
                "now_ns": ms(100).ns,
                "paused": False,
                "running": True,
                "ended": False,
                "holding": False,
                "pause_target_ns": ms(500).ns,  # future reservation while running is allowed
            }
        )
        with Control.for_current_run(srv.address) as c:
            srv.clear_calls()
            op = c.write(updates={"Engine": {"v0": 42}})
            self.assertTrue(op.ok)
            # First write on an unprepared Control binds peer targets once via ListPeers, then GetTime/Write/WaitOperation.
            self.assertEqual(srv.rpc_names(), ["ListPeers", "GetTime", "WriteBound", "WaitOperation"])
            write_req = srv.calls[2][1]
            self.assertFalse(write_req.HasField("at_ns"))
            self.assertEqual(write_req.late, pb.LATE_POLICY_APPLY_NEXT)
            self.assertEqual(len(write_req.targets), 1)
            self.assertEqual((write_req.targets[0].peer, write_req.targets[0].connection_id), ("Engine", 1))
            self.assertEqual(srv.calls[3][1][1], pb.WAIT_FOR_DONE)

            # Steady-state second write on bound peer issues exact 3 RPCs (0 ListPeers).
            srv.clear_calls()
            op2 = c.write(updates={"Engine": {"v0": 43}})
            self.assertTrue(op2.ok)
            self.assertEqual(srv.rpc_names(), ["GetTime", "WriteBound", "WaitOperation"])

            # Paused, initial hold, ended, unavailable, contradictory hold -> Write 0 (preflight/not-sent).
            bad_states = [
                ("paused", {"paused": True, "running": True, "holding": False, "ended": False, "available": True}),
                ("holding", {"paused": True, "running": False, "holding": True, "ended": False, "available": True, "now_ns": 0}),
                ("ended", {"paused": False, "running": False, "holding": False, "ended": True, "available": True}),
                ("unavailable", {"paused": False, "running": True, "holding": False, "ended": False, "available": False}),
                ("contradictory-hold", {"paused": False, "running": True, "holding": True, "ended": False, "available": True, "now_ns": ms(100).ns}),
            ]
            for label, state_override in bad_states:
                srv.time_box.update(state_override)
                srv.clear_calls()
                with self.assertRaises(WriteError, msg=label) as ctx:
                    c.write(updates={"Engine": {"v0": 99}})
                err = ctx.exception
                self.assertEqual((err.stage, err.outcome, err.seq, err.operation), ("preflight", "not-sent", None, None), msg=label)
                self.assertEqual(srv.rpc_names(), ["GetTime"], msg=label)

    # ------------------------------------------------------------------
    # Owner Decision ②: Passive low.wait_paused vs active sim.* real-stop
    # ------------------------------------------------------------------

    def test_decision2_passive_wait_paused_and_sim_real_stop_verification(self) -> None:
        srv = self._start(
            initial_time={
                "available": True,
                "now_ns": 0,
                "paused": True,
                "running": False,
                "ended": False,
                "holding": True,
                "time_step_ns": ms(10).ns,
                "time_epoch": 0,
            }
        )
        with Control.for_current_run(srv.address) as c:
            # Passive wait_paused returns immediately on initial hold with 1 WaitPaused, 0 mutations.
            srv.clear_calls()
            st_hold = c.low.wait_paused(timeout=5.0)
            self.assertTrue(st_hold.holding and st_hold.paused and st_hold.now == ms(0))
            self.assertEqual(srv.rpc_names(), ["WaitPaused"])

            # Passive wait_paused returns on already-paused state too.
            srv.time_box.update({"holding": False, "running": True, "paused": True, "now_ns": ms(100).ns, "time_epoch": 3})
            srv.clear_calls()
            st_p = c.low.wait_paused(timeout=5.0)
            self.assertEqual(st_p.now, ms(100))
            self.assertEqual(srv.rpc_names(), ["WaitPaused"])

            # Passive wait_paused rejects ended / unavailable / non-paused.
            for label, override in (
                ("ended", {"ended": True, "paused": True, "running": False}),
                ("unavailable", {"available": False, "ended": False, "paused": True}),
                ("not-paused", {"available": True, "ended": False, "paused": False, "running": True}),
            ):
                srv.time_box.update(override)
                with self.assertRaises(ControlError, msg=label):
                    c.low.wait_paused(timeout=2.0)

            # Restore paused at 100 ms, epoch 8, grid 10 ms.
            srv.time_box.update({
                "available": True, "ended": False, "holding": False,
                "running": True, "paused": True, "now_ns": ms(100).ns,
                "pause_target_ns": None, "time_step_ns": ms(10).ns, "time_epoch": 8,
            })

            # 99 ms is past (rejected before RunUntil with INVALID_ARGUMENT); 99 ms + 1 ns rounds to 100 ms (stay_paused).
            srv.clear_calls()
            with self.assertRaises(ControlError) as past_ctx:
                c.sim.run_until(ms(99))
            self.assertEqual(past_ctx.exception.code, grpc.StatusCode.INVALID_ARGUMENT)
            self.assertEqual(past_ctx.exception.reason, "out-of-range")
            self.assertEqual(srv.rpc_names(), ["GetTime"])

            # Post-start composite write(..., until=0) and past until also raise INVALID_ARGUMENT (not FAILED_PRECONDITION).
            for bad_until in (ms(0), ms(99), ms(100)):
                srv.clear_calls()
                with self.assertRaises(WriteError) as w_past:
                    c.write(updates={"Engine": {"v0": 1}}, until=bad_until)
                self.assertEqual(w_past.exception.code, grpc.StatusCode.INVALID_ARGUMENT)
                self.assertEqual(w_past.exception.reason, "out-of-range")
                self.assertEqual((w_past.exception.stage, w_past.exception.outcome), ("preflight", "not-sent"))
                self.assertNotIn("Write", srv.rpc_names())
                self.assertNotIn("WriteBound", srv.rpc_names())

            # Standalone run_until(P) with reservation 1000 ms succeeds when reservation stays 1000 ms.
            srv.time_box["pause_target_ns"] = ms(1000).ns
            srv.clear_calls()
            st_stay = c.sim.run_until(ms(99) + ns(1))
            self.assertEqual(st_stay.now, ms(100))
            self.assertEqual(st_stay.pause_target, ms(1000))
            self.assertEqual(st_stay.time_epoch, 9)

            # Relative sim.step is refused while future reservation 1000 ms exists (0 Step RPCs, reservation untouched).
            srv.clear_calls()
            with self.assertRaises(ControlError) as res_ctx:
                c.sim.step(ms(10))
            self.assertEqual(res_ctx.exception.reason, "future-pause")
            self.assertEqual(srv.rpc_names(), ["GetTime"])
            self.assertEqual(srv.time_box["pause_target_ns"], ms(1000).ns)

            # Immediate sim.pause() clears future reservation and verifies stop.
            st_clr = c.sim.pause()
            self.assertIsNone(st_clr.pause_target)
            self.assertEqual(st_clr.time_epoch, 10)

            # Early stop (500 ms instead of 1000 ms) and same-time wrong epoch (10->12) are rejected.
            srv.on_wait_paused = lambda req, ctx, s: s._time_pb({"now_ns": ms(500).ns, "time_epoch": 11})
            with self.assertRaises(ControlError) as early_ctx:
                c.sim.run_until(ms(1000))
            self.assertEqual(early_ctx.exception.reason, "stop-unverified")

            srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 10})
            srv.on_wait_paused = lambda req, ctx, s: s._time_pb({"now_ns": ms(1000).ns, "time_epoch": 12})
            with self.assertRaises(ControlError) as epoch_ctx:
                c.sim.run_until(ms(1000))
            self.assertEqual(epoch_ctx.exception.reason, "stop-unverified")

            # Residual pause_target == target after advance is rejected!
            srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 10})
            srv.on_wait_paused = lambda req, ctx, s: s._time_pb({"now_ns": ms(110).ns, "pause_target_ns": ms(110).ns, "time_epoch": 11})
            with self.assertRaises(ControlError) as resid_ctx:
                c.sim.step(ms(10))
            self.assertEqual(resid_ctx.exception.reason, "stop-unverified")
            srv.on_wait_paused = None

    def test_pure_time_plan_running_run_until_and_pause_edge_cases(self) -> None:
        # Running run_until edge cases from challenge_time/verdict.md:
        start_run = TimeState(True, ms(100), False, None, 1.0, True, False, ms(10), False, 7)
        plan = plan_run_until(start_run, ms(110), composite=False)
        self.assertEqual(plan.mode, "running_run_until")

        # Accepted at 100 (< 110), stopped at 140 -> REJECT (moving-overshoot).
        acc_before = TimeState(True, ms(100), False, ms(110), 1.0, True, False, ms(10), False, 8)
        stop_140 = TimeState(True, ms(140), True, None, 1.0, True, False, ms(10), False, 8)
        self.assertIsNotNone(verify_stop(plan, acc_before, stop_140))

        # Accepted already paused at 110, stopped at 140 -> REJECT (moving-already-stopped).
        acc_paused_110 = TimeState(True, ms(110), True, None, 1.0, True, False, ms(10), False, 8)
        self.assertIsNotNone(verify_stop(plan, acc_paused_110, stop_140))

        # Accepted still running at 130, stopped at 140 (within 1 grid step) -> PASS (moving-late-accept).
        acc_run_130 = TimeState(True, ms(130), False, ms(110), 1.0, True, False, ms(10), False, 8)
        self.assertIsNone(verify_stop(plan, acc_run_130, stop_140))

        # Accepted still running at 130, stopped at 200 -> REJECT (moving-late-wrong-target).
        stop_200 = TimeState(True, ms(200), True, None, 1.0, True, False, ms(10), False, 8)
        self.assertIsNotNone(verify_stop(plan, acc_run_130, stop_200))

        # Stay-paused run_until(100) with reservation 1000: disappearance or change rejected.
        start_stay = TimeState(True, ms(100), True, ms(1000), 1.0, True, False, ms(10), False, 7)
        plan_stay = plan_run_until(start_stay, ms(100), composite=False)
        self.assertEqual(plan_stay.mode, "stay_paused")
        self.assertIsNone(verify_stop(plan_stay, start_stay, TimeState(True, ms(100), True, ms(1000), 1.0, True, False, ms(10), False, 8)))
        self.assertIsNotNone(verify_stop(plan_stay, start_stay, TimeState(True, ms(100), True, None, 1.0, True, False, ms(10), False, 8)))
        self.assertIsNotNone(verify_stop(plan_stay, start_stay, TimeState(True, ms(100), True, ms(1200), 1.0, True, False, ms(10), False, 8)))

        # Immediate pause from initial hold stays in initial hold with epoch+1; epoch 0->0 fails.
        hold0 = TimeState(True, ms(0), True, None, 1.0, False, False, ms(10), True, 0)
        p_hold = plan_pause(hold0)
        self.assertIsNone(verify_stop(p_hold, hold0, TimeState(True, ms(0), True, None, 1.0, False, False, ms(10), True, 1)))
        self.assertIsNotNone(verify_stop(p_hold, hold0, TimeState(True, ms(0), True, None, 1.0, False, False, ms(10), True, 0)))

    def test_pure_time_plan_first_step_and_origin_rules(self) -> None:
        paused_809 = TimeState(True, ms(809), True, None, 1.0, True, False, ms(1), False, 5)

        # Observed 805 ms + 10 ms period at P=809 ms: until=810 ms rejected, until=815 ms -> expected 815 ms.
        sched_805 = {"Late": PeerScheduleInfo(step=ms(10), first_step=ms(805), first_step_origin="unknown")}
        with self.assertRaises(TimePlanError) as unreach:
            plan_run_until(paused_809, ms(810), composite=True, peer_schedules=sched_805)
        self.assertEqual(unreach.exception.reason, "unreachable-step")
        ok_815 = plan_run_until(paused_809, ms(815), composite=True, peer_schedules=sched_805)
        assert ok_815.applied_window is not None
        self.assertEqual(ok_815.applied_window.expected_peer_at_ns["Late"], ms(815).ns)

        # start_ns < first_step (800 < 805) -> first due is 805 ms (k=0).
        paused_800 = TimeState(True, ms(800), True, None, 1.0, True, False, ms(1), False, 4)
        ok_805 = plan_run_until(paused_800, ms(805), composite=True, peer_schedules=sched_805)
        assert ok_805.applied_window is not None
        self.assertEqual(ok_805.applied_window.expected_peer_at_ns["Late"], ms(805).ns)

        # Observed 0 ms vs unobserved origin="zero": both yield 810 ms at P=809 ms.
        for label, sched in (
            ("obs-0", PeerScheduleInfo(step=ms(10), first_step=ms(0), first_step_origin="zero")),
            ("unobs-zero", PeerScheduleInfo(step=ms(10), first_step=None, first_step_origin="zero")),
        ):
            p = plan_run_until(paused_809, ms(810), composite=True, peer_schedules={"E": sched})
            assert p.applied_window is not None
            self.assertEqual(p.applied_window.expected_peer_at_ns["E"], ms(810).ns, msg=label)

        # Unobserved origin="unknown" or "unspecified" (legacy server): never guessed as 0 -> first-step-unknown.
        for origin in ("unknown", "unspecified"):
            with self.assertRaises(TimePlanError, msg=origin) as unk:
                plan_run_until(
                    paused_809,
                    ms(820),
                    composite=True,
                    peer_schedules={"E": PeerScheduleInfo(step=ms(10), first_step=None, first_step_origin=origin)},  # type: ignore[arg-type]
                )
            self.assertEqual(unk.exception.reason, "first-step-unknown", msg=origin)

        # Initial hold stays at expected 0 ms regardless of unobserved first_step.
        hold0 = TimeState(True, ms(0), True, None, 1.0, False, False, ms(10), True, 0)
        p_hold = plan_step(
            hold0,
            ms(10),
            composite=True,
            peer_schedules={"E": PeerScheduleInfo(step=ms(10), first_step=None, first_step_origin="zero")},
        )
        assert p_hold.applied_window is not None
        self.assertTrue(p_hold.applied_window.initial_hold)
        self.assertEqual(p_hold.applied_window.expected_peer_at_ns["E"], 0)

    # ------------------------------------------------------------------
    # Owner Decision ③: Normal write while paused (initial hold vs P+1 ns)
    # ------------------------------------------------------------------

    def test_decision3_hold_vs_post_start_p_plus_1ns_and_mixed_periods(self) -> None:
        srv = self._start(
            peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)],
            initial_time={
                "available": True, "now_ns": 0, "paused": True, "running": False,
                "ended": False, "holding": True, "time_step_ns": ms(10).ns, "time_epoch": 0,
            },
        )
        with Control.for_current_run(srv.address) as c:
            # Bind peers once (simulating prepared Control) so steady-state ListPeers == 0.
            c.peers()
            c._resolve_and_bind_peers(["Engine", "Dash"], deadline=None, label="prep")

            # Initial hold + until=ms(0): omits at, apply_next, applies at 0 ms, 6 steady-state RPCs.
            srv.clear_calls()
            op0 = c.write(updates={"Engine": {"v0": 1}, "Dash": {"v0": 2}}, until=ms(0))
            self.assertTrue(op0.ok)
            self.assertEqual(srv.rpc_names(), ["GetTime", "WriteBound", "WaitOperation", "RunUntil", "WaitPaused", "WaitOperation"])
            w0 = srv.calls[1][1]
            self.assertFalse(w0.HasField("at_ns"))
            self.assertEqual(w0.late, pb.LATE_POLICY_APPLY_NEXT)
            self.assertEqual(op0.target("Engine").applied_at, ms(0))
            self.assertEqual(op0.target("Dash").applied_at, ms(0))

            # Post-start paused at P == 0: composite until=ms(0) rejected preflight (0 Write);
            # step=ms(10) sends at_ns == 1, late == REJECT!
            srv.clear_calls()
            with self.assertRaises(WriteError) as post0:
                c.write(updates={"Engine": {"v0": 3}}, until=ms(0))
            self.assertEqual((post0.exception.stage, post0.exception.outcome), ("preflight", "not-sent"))
            self.assertEqual(srv.rpc_names(), ["GetTime"])

            srv.clear_calls()
            op1 = c.write(updates={"Engine": {"v0": 3}, "Dash": {"v0": 4}}, step=ms(10))
            self.assertTrue(op1.ok)
            w1 = srv.calls[1][1]
            self.assertTrue(w1.HasField("at_ns"))
            self.assertEqual(w1.at_ns, 1)
            self.assertEqual(w1.late, pb.LATE_POLICY_REJECT)
            self.assertEqual(op1.target("Dash").applied_at, ms(5))
            self.assertEqual(op1.target("Engine").applied_at, ms(10))

            # Paused at 100 ms: step=10 ms and until=110 ms both send at_ns=100_000_001 + REJECT;
            # Dash applies at 105 ms, Engine applies at 110 ms (even when target report order is reversed!).
            srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})

            def _reversed_done(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                req_pb = s.sent_requests[req.seq]
                if req.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=req.seq, request=req_pb, done=False,
                        targets=[
                            pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_QUEUED),
                            pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED),
                        ],
                    )
                return pb.Operation(
                    seq=req.seq, request=req_pb, done=True,
                    targets=[
                        pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1),
                        pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(105).ns, applied_writes=1),
                    ],
                )

            srv.on_wait_operation = _reversed_done
            srv.clear_calls()
            op_step = c.write(updates={"Engine": {"v0": 32}, "Dash": {"v0": 23}}, step=ms(10))
            self.assertEqual(op_step.target("Engine").applied_at, ms(110))
            self.assertEqual(op_step.target("Dash").applied_at, ms(105))
            self.assertEqual(srv.calls[1][1].at_ns, ms(100).ns + 1)
            self.assertEqual(srv.calls[1][1].late, pb.LATE_POLICY_REJECT)

            # Reject x == P (100 ms), skipped cycle (110 ms for 5 ms Dash), x > T (120 ms), late=True,
            # and terminal result mutation between queued and done!
            bad_done_cases = [
                ("x == P", ms(100).ns, ms(105).ns, False),
                ("skipped cycle", ms(110).ns, ms(110).ns, False),
                ("x > T", ms(120).ns, ms(105).ns, False),
                ("late=True", ms(110).ns, ms(105).ns, True),
            ]
            for label, eng_ns, dash_ns, is_late in bad_done_cases:
                srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})

                def _bad_done(req: Any, ctx: Any, s: _A5MockServer, en: int = eng_ns, dn: int = dash_ns, lt: bool = is_late) -> Any:
                    req_pb = s.sent_requests[req.seq]
                    if req.until == pb.WAIT_FOR_QUEUED:
                        return pb.Operation(
                            seq=req.seq, request=req_pb, done=False,
                            targets=[
                                pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED),
                                pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_QUEUED),
                            ],
                        )
                    return pb.Operation(
                        seq=req.seq, request=req_pb, done=True,
                        targets=[
                            pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=en, late=lt, applied_writes=1),
                            pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=dn, late=False, applied_writes=1),
                        ],
                    )

                srv.on_wait_operation = _bad_done
                with self.assertRaises(WriteError, msg=label) as bad_ctx:
                    c.write(updates={"Engine": {"v0": 1}, "Dash": {"v0": 2}}, step=ms(10))
                self.assertEqual((bad_ctx.exception.stage, bad_ctx.exception.outcome), ("done", "unknown"), msg=label)
                self.assertIsNotNone(bad_ctx.exception.seq, msg=label)
                self.assertIsNotNone(bad_ctx.exception.operation, msg=label)

            # Terminal immutability: Dash applied at 105 at queued, mutated to 110 at done -> done/unknown.
            srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})

            def _mutated_terminal(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                req_pb = s.sent_requests[req.seq]
                if req.until == pb.WAIT_FOR_QUEUED:
                    return pb.Operation(
                        seq=req.seq, request=req_pb, done=False,
                        targets=[
                            pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED),
                            pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(105).ns, applied_writes=1),
                        ],
                    )
                return pb.Operation(
                    seq=req.seq, request=req_pb, done=True,
                    targets=[
                        pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1),
                        pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1),
                    ],
                )

            srv.on_wait_operation = _mutated_terminal
            with self.assertRaises(WriteError) as mut_ctx:
                c.write(updates={"Engine": {"v0": 1}, "Dash": {"v0": 2}}, step=ms(10))
            self.assertEqual((mut_ctx.exception.stage, mut_ctx.exception.outcome), ("done", "unknown"))

    def test_decision3_mixed_unreachable_period_rejected_preflight(self) -> None:
        # 100 ms paused, controller grid 10 ms, peers 7 ms and 20 ms:
        # step=1 ms -> T=110 ms, next cycles 105 and 120 -> Write 0 (unreachable-step).
        # step=11 ms -> T=120 ms, both reachable -> succeeds at 105 and 120 ms.
        srv = self._start(
            peers=[("Fast7", True, ms(7).ns), ("Slow20", True, ms(20).ns)],
            initial_time={"now_ns": ms(100).ns, "time_step_ns": ms(10).ns, "time_epoch": 2},
        )
        with Control.for_current_run(srv.address) as c:
            c._resolve_and_bind_peers(["Fast7", "Slow20"], deadline=None, label="prep")
            srv.clear_calls()
            with self.assertRaises(WriteError) as unreach:
                c.write(updates={"Fast7": {"v0": 1}, "Slow20": {"v0": 2}}, step=ms(1))
            self.assertEqual((unreach.exception.stage, unreach.exception.outcome, unreach.exception.reason), ("preflight", "not-sent", "unreachable-step"))
            self.assertEqual(srv.rpc_names(), ["GetTime"])

            srv.clear_calls()
            op = c.write(updates={"Fast7": {"v0": 1}, "Slow20": {"v0": 2}}, step=ms(11))
            self.assertTrue(op.ok)
            self.assertEqual(op.target("Fast7").applied_at, ms(105))
            self.assertEqual(op.target("Slow20").applied_at, ms(120))

    # ------------------------------------------------------------------
    # Owner Decision ④: Single Ping, Run pinning, auth, concurrency, swap
    # ------------------------------------------------------------------

    def test_decision4_single_ping_pinning_concurrent_first_call_and_swap(self) -> None:
        ping_entered = threading.Event()
        release_ping = threading.Event()
        ping_count = [0]

        def _slow_ping(req: Any, ctx: Any, s: _A5MockServer) -> Any:
            ping_count[0] += 1
            ping_entered.set()
            release_ping.wait(timeout=5.0)
            return None

        srv = self._start(run_id="run-A", token="secret-tok")
        srv.on_ping = _slow_ping

        # Concurrent first callers on Control(address) share ONE Ping and pin run-A with auth preserved.
        with Control(srv.address, token="secret-tok") as c:
            results: List[Any] = []
            errors: List[BaseException] = []

            def _worker() -> None:
                try:
                    results.append(c.sim.time())
                except BaseException as exc:
                    errors.append(exc)

            t1 = threading.Thread(target=_worker)
            t2 = threading.Thread(target=_worker)
            t1.start()
            self.assertTrue(ping_entered.wait(timeout=5.0))
            t2.start()
            release_ping.set()
            t1.join(timeout=5.0)
            t2.join(timeout=5.0)
            self.assertEqual(errors, [])
            self.assertEqual(len(results), 2)
            self.assertEqual(ping_count[0], 1)
            self.assertEqual(c.run, "run-A")

            # Low-level mutations carry both auth and pinned vehicle-sil-run, binding target once via ListPeers.
            srv.clear_calls()
            seq = c.low.submit_write({"Engine": {"v0": 7}})
            self.assertEqual(seq, 1)
            self.assertEqual(srv.rpc_names(), ["ListPeers", "WriteBound"])
            self.assertEqual(srv.calls[1][2].get("vehicle-sil-run"), "run-A")
            self.assertEqual(srv.calls[1][2].get("authorization"), "Bearer secret-tok")

            # Server swaps run-A -> run-B: old Control keeps sending run-A, gets run-changed, 0 side effects on run-B!
            srv.run_id = "run-B"
            srv.side_effects.clear()
            with self.assertRaises(WriteError) as swap_err:
                c.low.submit_write({"Engine": {"v0": 8}})
            self.assertEqual((swap_err.exception.stage, swap_err.exception.outcome, swap_err.exception.reason), ("submit", "refused", "run-changed"))
            self.assertEqual(srv.side_effects, [])
            self.assertEqual(c.run, "run-A")

        # New Control pins run-B cleanly.
        srv.on_ping = None
        with Control.for_current_run(srv.address, token="secret-tok") as c2:
            self.assertEqual(c2.run, "run-B")
            self.assertEqual(c2.low.submit_write({"Engine": {"v0": 9}}), 2)
            self.assertEqual(srv.side_effects, [("run-B", "Engine", "v0")])

    def test_decision4_empty_ping_run_rejects_before_any_mutation(self) -> None:
        srv = self._start(run_id="")
        srv.require_run_match = False
        with Control(srv.address) as c:
            with self.assertRaises(WriteError) as w_err:
                c.low.submit_write({"Engine": {"v0": 1}})
            self.assertEqual((w_err.exception.stage, w_err.exception.outcome), ("preflight", "not-sent"))
            with self.assertRaises(WriteError) as hi_err:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((hi_err.exception.stage, hi_err.exception.outcome), ("preflight", "not-sent"))
        self.assertEqual([n for n in srv.rpc_names() if n != "Ping"], [])
        self.assertEqual(srv.side_effects, [])

    # ------------------------------------------------------------------
    # Error stages, evidence preservation, deadlines, close, and recovery
    # ------------------------------------------------------------------

    def test_error_stages_evidence_preservation_foreign_reply_and_recovery(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)])
        with Control.for_current_run(srv.address) as c:
            c._resolve_and_bind_peers(["Engine", "Dash"], deadline=None, label="prep")

            # 1. submit/refused (FAILED_PRECONDITION from server) vs submit/unknown (UNAVAILABLE / seq=0).
            def _refuse_write(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.set_trailing_metadata((("vehicle-sil-reason", "scenario-running"),))
                ctx.abort(grpc.StatusCode.FAILED_PRECONDITION, "scenario playing")

            srv.on_write = _refuse_write
            with self.assertRaises(WriteError) as ref_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((ref_ctx.exception.stage, ref_ctx.exception.outcome, ref_ctx.exception.seq, ref_ctx.exception.reason), ("submit", "refused", None, "scenario-running"))
            self.assertEqual(str(ref_ctx.exception), "FAILED_PRECONDITION: scenario playing")
            self.assertNotIn("FAILED_PRECONDITION: FAILED_PRECONDITION: ", str(ref_ctx.exception))

            srv.on_write = lambda req, ctx, s: pb.WriteReply(seq=0)
            with self.assertRaises(WriteError) as zero_seq:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((zero_seq.exception.stage, zero_seq.exception.outcome, zero_seq.exception.seq), ("submit", "unknown", None))
            srv.on_write = None

            # 2. queued/reported: 1 peer invalid + 1 peer queued -> 0 advance RPCs!
            def _one_invalid_queued(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                req_pb = s.sent_requests[req.seq]
                return pb.Operation(
                    seq=req.seq, request=req_pb, done=False,
                    targets=[
                        pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED),
                        pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_INVALID, applied_writes=0, failed_write=0, reason="bad"),
                    ],
                )

            srv.on_wait_operation = _one_invalid_queued
            srv.clear_calls()
            with self.assertRaises(WriteError) as q_rep:
                c.write(updates={"Engine": {"v0": 1}, "Dash": {"v0": 2}}, step=ms(10))
            self.assertEqual((q_rep.exception.stage, q_rep.exception.outcome), ("queued", "reported"))
            self.assertIsNotNone(q_rep.exception.seq)
            self.assertIsNotNone(q_rep.exception.operation)
            self.assertEqual([t.peer for t in q_rep.exception.failed], ["Dash"])
            self.assertNotIn("Step", srv.rpc_names())

            # 3. queued/unknown with foreign seq / foreign request -> MUST NOT overwrite operation!
            def _foreign_seq(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                req_pb = s.sent_requests[req.seq]
                return pb.Operation(
                    seq=req.seq + 999, request=req_pb, done=False,
                    targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                )

            srv.on_wait_operation = _foreign_seq
            with self.assertRaises(WriteError) as f_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((f_ctx.exception.stage, f_ctx.exception.outcome, f_ctx.exception.operation), ("queued", "unknown", None))
            self.assertIsNotNone(f_ctx.exception.seq)

            # 4. advance/refused preserves seq and queued operation.
            srv.on_wait_operation = None

            def _refuse_step(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.set_trailing_metadata((("vehicle-sil-reason", "future-pause"),))
                ctx.abort(grpc.StatusCode.FAILED_PRECONDITION, "reservation intervened")

            srv.on_step = _refuse_step
            with self.assertRaises(WriteError) as adv_ref:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((adv_ref.exception.stage, adv_ref.exception.outcome, adv_ref.exception.reason), ("advance", "refused", "future-pause"))
            self.assertEqual(str(adv_ref.exception), "FAILED_PRECONDITION: reservation intervened")
            self.assertIsNotNone(adv_ref.exception.seq)
            self.assertIsNotNone(adv_ref.exception.operation)
            srv.on_step = None

            # 5. stop/unknown preserves seq & queued operation and sends 0 WaitOperation(done).
            srv.on_wait_paused = lambda req, ctx, s: s._time_pb({"now_ns": ms(500).ns})
            srv.clear_calls()
            with self.assertRaises(WriteError) as stop_err:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((stop_err.exception.stage, stop_err.exception.outcome), ("stop", "unknown"))
            self.assertIsNotNone(stop_err.exception.seq)
            self.assertIsNotNone(stop_err.exception.operation)
            wait_untils = [arg[1] for name, arg, _ in srv.calls if name == "WaitOperation"]
            self.assertEqual(wait_untils, [pb.WAIT_FOR_QUEUED])
            srv.on_wait_paused = None

            # 6. done/reported: 2nd setter throws (applied_writes=1, failed_write=1) and
            #    Cancelled preserves applied_writes None vs 0 vs 1 distinctly!
            for label, status_pb, aw, fw in (
                ("setter-throw", pb.TARGET_STATUS_REJECTED, 1, 1),
                ("cancel-unknown", pb.TARGET_STATUS_CANCELLED, None, None),
                ("cancel-zero", pb.TARGET_STATUS_CANCELLED, 0, None),
                ("cancel-prefix", pb.TARGET_STATUS_CANCELLED, 1, None),
            ):
                srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})

                def _done_fail(req: Any, ctx: Any, s: _A5MockServer, sp: int = status_pb, a: Optional[int] = aw, f: Optional[int] = fw) -> Any:
                    req_pb = s.sent_requests[req.seq]
                    if req.until == pb.WAIT_FOR_QUEUED:
                        return pb.Operation(
                            seq=req.seq, request=req_pb, done=False,
                            targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                        )
                    kwargs: Dict[str, Any] = {"peer": "Engine", "status": sp, "reason": label}
                    if a is not None:
                        kwargs["applied_writes"] = a
                    if f is not None:
                        kwargs["failed_write"] = f
                    return pb.Operation(seq=req.seq, request=req_pb, done=True, targets=[pb.TargetResult(**kwargs)])

                srv.on_wait_operation = _done_fail
                with self.assertRaises(WriteError, msg=label) as d_rep:
                    c.write(updates={"Engine": {"v0": 1, "v1": 2}}, step=ms(10))
                self.assertEqual((d_rep.exception.stage, d_rep.exception.outcome), ("done", "reported"), msg=label)
                tgt = d_rep.exception.failed[0]
                self.assertEqual(tgt.applied_writes, aw, msg=label)
                self.assertEqual(tgt.failed_write, fw, msg=label)

            # 7. Recovery: same Control is NOT locked out — low.operation(seq) and next normal write succeed!
            srv.on_wait_operation = None
            srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})
            queried = c.low.operation(adv_ref.exception.seq)  # type: ignore[arg-type]
            self.assertEqual(queried.seq, adv_ref.exception.seq)
            op_ok = c.write(updates={"Engine": {"v0": 55}}, step=ms(10))
            self.assertTrue(op_ok.ok)

    def test_single_absolute_deadline_late_success_evidence_and_no_padding(self) -> None:
        clock = _FakeClock(start=1000.0)
        srv = self._start(peers=[("Engine", True, ms(10).ns)])

        with mock.patch.object(client_mod, "_time_mod", clock):
            with Control.for_current_run(srv.address) as c:
                c._resolve_and_bind_peers(["Engine"], deadline=None, label="prep")

                # Wait timeout exceeding uint32 ms is rejected before any RPC (no wraparound).
                with self.assertRaises(ValueError):
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10), timeout=5_000_000.0)
                with self.assertRaises(ValueError):
                    c.low.wait_paused(timeout=5_000_000.0)

                # Late full-applied reply received AFTER deadline -> done/unknown WITH full-applied Operation preserved!
                seen_done_timeout_ms: List[int] = []

                def _expire_on_done(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                    req_pb = s.sent_requests[req.seq]
                    if req.until == pb.WAIT_FOR_QUEUED:
                        clock.advance(0.5)  # exact in IEEE-754 binary float: 0.5 s remaining
                        return pb.Operation(
                            seq=req.seq, request=req_pb, done=False,
                            targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                        )
                    seen_done_timeout_ms.append(req.timeout_ms)
                    clock.advance(1.0)  # now past 1.0 s deadline!
                    return pb.Operation(
                        seq=req.seq, request=req_pb, done=True,
                        targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1)],
                    )

                srv.on_wait_operation = _expire_on_done
                with self.assertRaises(WriteError) as late_ok:
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10), timeout=1.0)
                self.assertEqual(seen_done_timeout_ms, [500])  # exact remaining ms, zero +5 s padding!
                self.assertEqual((late_ok.exception.stage, late_ok.exception.outcome), ("done", "unknown"))
                self.assertEqual(late_ok.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertTrue(str(late_ok.exception).startswith("DEADLINE_EXCEEDED: "))
                self.assertNotIn("DEADLINE_EXCEEDED: DEADLINE_EXCEEDED: ", str(late_ok.exception))
                self.assertIsNotNone(late_ok.exception.operation)
                self.assertTrue(late_ok.exception.operation.ok)  # type: ignore[union-attr]

                # Positive seq received after deadline -> submit/unknown WITH seq preserved and 0 WaitOperation!
                srv.on_wait_operation = None

                def _expire_on_write(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                    clock.advance(2.0)
                    return None  # default returns positive seq

                srv.on_write = _expire_on_write
                srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})
                srv.clear_calls()
                with self.assertRaises(WriteError) as late_seq:
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10), timeout=1.0)
                self.assertEqual((late_seq.exception.stage, late_seq.exception.outcome), ("submit", "unknown"))
                self.assertIsNotNone(late_seq.exception.seq)
                self.assertNotIn("WaitOperation", srv.rpc_names())

                # No 1 ms deadline resurrection when clock already expired before WaitOperation!
                srv.on_write = None
                clock.advance(0.0)
                srv.time_box.update({"now_ns": ms(100).ns, "time_epoch": 5})
                srv.on_get_time = lambda req, ctx, s: (clock.advance(1.5), s._time_pb())[1]
                srv.clear_calls()
                with self.assertRaises(WriteError) as pre_exp:
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10), timeout=1.0)
                self.assertEqual((pre_exp.exception.stage, pre_exp.exception.outcome), ("preflight", "not-sent"))
                self.assertEqual(pre_exp.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertTrue(str(pre_exp.exception).startswith("DEADLINE_EXCEEDED: "))
                self.assertNotIn("DEADLINE_EXCEEDED: DEADLINE_EXCEEDED: ", str(pre_exp.exception))
                self.assertEqual(srv.rpc_names(), ["GetTime"])
                srv.on_get_time = None

    def test_close_pre_send_vs_post_send_and_invalidated_peer_refused_preflight(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns)])

        # Pre-send close -> preflight/not-sent, 0 Write RPCs.
        c_closed = Control.for_current_run(srv.address)
        c_closed.close()
        srv.clear_calls()
        with self.assertRaises(WriteError) as pre_close:
            c_closed.write(updates={"Engine": {"v0": 1}}, step=ms(10))
        self.assertEqual((pre_close.exception.stage, pre_close.exception.outcome, pre_close.exception.reason), ("preflight", "not-sent", "closed"))
        self.assertEqual(srv.rpc_names(), [])

        # Post-send close during Write RPC -> submit/unknown.
        write_entered = threading.Event()
        release_write = threading.Event()

        def _hold_write(req: Any, ctx: Any, s: _A5MockServer) -> Any:
            write_entered.set()
            release_write.wait(timeout=5.0)
            return None

        srv.on_write = _hold_write
        c_race = Control.for_current_run(srv.address)
        c_race._resolve_and_bind_peers(["Engine"], deadline=None, label="prep")
        self.addCleanup(c_race.close)
        err_box: List[BaseException] = []

        def _do_write() -> None:
            try:
                c_race.low.submit_write({"Engine": {"v0": 1}})
            except BaseException as exc:
                err_box.append(exc)

        th = threading.Thread(target=_do_write)
        th.start()
        self.assertTrue(write_entered.wait(timeout=5.0))
        c_race.close()
        release_write.set()
        th.join(timeout=5.0)
        self.assertEqual(len(err_box), 1)
        self.assertIsInstance(err_box[0], WriteError)
        w_err = err_box[0]
        assert isinstance(w_err, WriteError)
        self.assertEqual((w_err.stage, w_err.outcome, w_err.reason), ("submit", "unknown", "closed"))
        srv.on_write = None

        # Invalidated peer in A4 _bound_peers is refused at preflight (0 Write RPCs).
        with Control.for_current_run(srv.address) as c_inv:
            c_inv._resolve_and_bind_peers(["Engine"], deadline=None, label="prep")
            bound = c_inv._bound_peers["Engine"]
            assert isinstance(bound, client_mod._BoundPeerDefinition)
            c_inv._invalidate_peer_if_bound("Engine", bound, reason="connection-changed", message="reconnected")
            srv.clear_calls()
            with self.assertRaises(WriteError) as inv_err:
                c_inv.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            self.assertEqual((inv_err.exception.stage, inv_err.exception.outcome, inv_err.exception.reason), ("preflight", "not-sent", "connection-changed"))
            self.assertEqual(srv.rpc_names(), [])

    def test_low_wait_and_operation_name_seq_on_error_and_reject_foreign_seq(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns)])
        with Control.for_current_run(srv.address) as c:
            seq = c.low.submit_write({"Engine": {"v0": 1}})

            # Foreign seq reply rejected without returning wrong op.
            srv.on_get_operation = lambda req, ctx, s: pb.Operation(
                seq=seq + 42,
                request=s.sent_requests[seq],
                done=False,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
            )
            with self.assertRaises(ControlError) as bad_op:
                c.low.operation(seq)
            self.assertIn(str(seq), str(bad_op.exception))

            # Transport error on low.wait explicitly mentions seq.
            def _fail_wait(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.abort(grpc.StatusCode.UNAVAILABLE, "link dropped")

            srv.on_wait_operation = _fail_wait
            with self.assertRaises(ControlError) as wait_err:
                c.low.wait(seq, until="done", timeout=2.0)
            self.assertIn(str(seq), str(wait_err.exception))

    def test_unrecognized_wire_target_status_rejected_across_sdk(self) -> None:
        from vehicle_sil_control.grpc_helpers import proto_target_fields

        # proto_target_fields: SDK (unspecified_as_unknown=False) marks unrecognized enum values invalid(...),
        # while GUI (unspecified_as_unknown=True) preserves "unknown".
        for bad_raw in (99, -1):
            t_msg = pb.TargetResult(peer="Engine", status=bad_raw)
            self.assertEqual(proto_target_fields(t_msg, pb, unspecified_as_unknown=False)[1], f"invalid({bad_raw})")
            self.assertEqual(proto_target_fields(t_msg, pb, unspecified_as_unknown=True)[1], "unknown")
        self.assertEqual(
            proto_target_fields(pb.TargetResult(peer="Engine", status=0), pb, unspecified_as_unknown=False)[1],
            "unspecified",
        )
        self.assertEqual(
            proto_target_fields(pb.TargetResult(peer="Engine", status=0), pb, unspecified_as_unknown=True)[1],
            "unknown",
        )

        srv = self._start(peers=[("Engine", True, ms(10).ns)])
        with Control.for_current_run(srv.address) as c:
            c._resolve_and_bind_peers(["Engine"], deadline=None, label="prep")
            for bad_raw in (99, -1, 0):
                seq = c.low.submit_write({"Engine": {"v0": 1}})
                corrupt_op = pb.Operation(
                    seq=seq,
                    request=srv.sent_requests[seq],
                    done=True,
                    targets=[pb.TargetResult(peer="Engine", status=bad_raw)],
                )
                srv.on_get_operation = lambda req, ctx, s, op=corrupt_op: op
                srv.on_wait_operation = lambda req, ctx, s, op=corrupt_op: op

                with self.assertRaises(ControlError, msg=f"low.operation status={bad_raw}") as op_err:
                    c.low.operation(seq)
                self.assertEqual(op_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(op_err.exception.reason, "inconsistent-operation")

                for until in ("done", "queued"):
                    with self.assertRaises(ControlError, msg=f"low.wait({until}) status={bad_raw}") as w_err:
                        c.low.wait(seq, until=until, timeout=2.0)  # type: ignore[arg-type]
                    self.assertEqual(w_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(w_err.exception.reason, "inconsistent-operation")

                # c.write() must classify corrupt wire enum as outcome="unknown", reason="inconsistent-operation"
                # (NEVER outcome="reported"), whether encountered at queued or done stage.
                def _corrupt_write_wait(req: Any, ctx: Any, s: _A5MockServer, raw_st: int = bad_raw) -> Any:
                    return pb.Operation(
                        seq=req.seq,
                        request=s.sent_requests[req.seq],
                        done=True,
                        targets=[pb.TargetResult(peer="Engine", status=raw_st)],
                    )

                srv.on_wait_operation = _corrupt_write_wait
                with self.assertRaises(WriteError, msg=f"c.write queued status={bad_raw}") as we_q:
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
                self.assertEqual((we_q.exception.outcome, we_q.exception.reason), ("unknown", "inconsistent-operation"))

                def _corrupt_write_done_only(req: Any, ctx: Any, s: _A5MockServer, raw_st: int = bad_raw) -> Any:
                    if req.until == pb.WAIT_FOR_QUEUED:
                        return pb.Operation(
                            seq=req.seq,
                            request=s.sent_requests[req.seq],
                            done=False,
                            targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED)],
                        )
                    return pb.Operation(
                        seq=req.seq,
                        request=s.sent_requests[req.seq],
                        done=True,
                        targets=[pb.TargetResult(peer="Engine", status=raw_st)],
                    )

                srv.on_wait_operation = _corrupt_write_done_only
                with self.assertRaises(WriteError, msg=f"c.write done status={bad_raw}") as we_d:
                    c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
                self.assertEqual((we_d.exception.stage, we_d.exception.outcome, we_d.exception.reason), ("done", "unknown", "inconsistent-operation"))

    def test_call_single_deadline_across_ping_and_followup_rpc(self) -> None:
        clock = _FakeClock(start=2000.0)
        srv = self._start(peers=[("Engine", True, ms(10).ns)])

        with mock.patch.object(client_mod, "_time_mod", clock):
            # 2.3a: Slow Ping exceeding caller timeout -> DEADLINE_EXCEEDED with 0 follow-up RPCs.
            def _slow_ping(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                clock.advance(0.12)
                return None

            srv.on_ping = _slow_ping
            with Control(srv.address, timeout=10.0) as c_a:
                srv.clear_calls()
                with self.assertRaises(ControlError) as err_a:
                    c_a.can_summary(timeout=0.05)
                self.assertEqual(err_a.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertEqual(srv.rpc_names(), ["Ping"])

                # Next valid operation with sufficient timeout succeeds cleanly on the same Control.
                srv.on_ping = None
                srv.clear_calls()
                summary = c_a.can_summary(timeout=1.0)
                self.assertIn("retention", summary)
                self.assertEqual(srv.rpc_names(), ["GetCanSummary"])

            # 2.3b: Ping consumes part of single deadline -> follow-up RPC receives only remaining budget (not 2x).
            def _part_ping(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                clock.advance(0.10)
                return None

            srv.on_ping = _part_ping
            with Control(srv.address, timeout=0.14) as c_b:
                seen_timeouts: List[Optional[float]] = []
                orig_invoke = c_b._invoke

                def _spy_invoke(method: Any, request: Any, timeout: Optional[float] = None) -> Any:
                    seen_timeouts.append(timeout)
                    return orig_invoke(method, request, timeout=timeout)

                srv.clear_calls()
                with mock.patch.object(c_b, "_invoke", side_effect=_spy_invoke):
                    c_b.sim.resume()
                self.assertEqual(srv.rpc_names(), ["Ping", "Resume"])
                self.assertEqual(len(seen_timeouts), 2)
                self.assertAlmostEqual(seen_timeouts[0], 0.14, places=6)  # type: ignore[arg-type]
                self.assertAlmostEqual(seen_timeouts[1], 0.04, places=6)  # type: ignore[arg-type]
                # Server-side gRPC remaining deadline also bounded by remaining budget.
                resume_server_rem = srv.calls[1][1]
                self.assertLessEqual(resume_server_rem, 0.045)

            # Post-reply expiry inside _call fails with DEADLINE_EXCEEDED rather than returning stale success.
            srv.on_ping = None
            srv.on_resume = lambda req, ctx, s: (clock.advance(0.20), s._time_pb())[1]
            with Control.for_current_run(srv.address, timeout=0.10) as c_post:
                with self.assertRaises(ControlError) as post_err:
                    c_post.sim.resume()
                self.assertEqual(post_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

    def test_invalid_ping_run_id_rejected_before_followup_rpc(self) -> None:
        for bad_run in ("bad run\nid", "has space", "x" * 129, "bad\x7frun", "bad\trun"):
            srv = self._start(run_id=bad_run, peers=[("Engine", True, ms(10).ns)])
            with self.assertRaises(ControlError, msg=f"for_current_run {bad_run!r}") as err_fc:
                Control.for_current_run(srv.address)
            self.assertEqual(err_fc.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(err_fc.exception.reason, "invalid-run")

            srv.clear_calls()
            with Control(srv.address) as c:
                with self.assertRaises(ControlError, msg=f"sim.time {bad_run!r}") as err_t:
                    c.sim.time()
                self.assertEqual(err_t.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(err_t.exception.reason, "invalid-run")
                self.assertEqual(srv.rpc_names(), ["Ping"])
                self.assertFalse(c._checked)
                self.assertIsNone(c.run)

                # Diagnostic current_run() returns raw PingReply.run without pinning invalid ID.
                self.assertEqual(c.current_run(), bad_run)
                self.assertFalse(c._checked)
                self.assertIsNone(c.run)

    def test_low_wait_and_operation_post_reply_close_names_seq(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns)])
        for method_name in ("wait", "operation"):
            with Control.for_current_run(srv.address) as c:
                seq = c.low.submit_write({"Engine": {"v0": 1}})
                orig_invoke = c._invoke

                def _close_after_invoke(method: Any, request: Any, timeout: Optional[float] = None) -> Any:
                    res = orig_invoke(method, request, timeout=timeout)
                    c.close()
                    return res

                with mock.patch.object(c, "_invoke", side_effect=_close_after_invoke):
                    with self.assertRaises(ControlError, msg=method_name) as ctx:
                        if method_name == "wait":
                            c.low.wait(seq, until="done", timeout=2.0)
                        else:
                            c.low.operation(seq)
                self.assertEqual(ctx.exception.code, grpc.StatusCode.CANCELLED)
                self.assertEqual(ctx.exception.reason, "closed")
                self.assertIn(f"seq {seq}", str(ctx.exception))

    def test_verify_low_operation_reply_rejects_malformed_request_writes(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns)])
        with Control.for_current_run(srv.address) as c:
            seq = c.low.submit_write({"Engine": {"v0": 1}})
            bad_writes = [
                ("neither-value-nor-item", pb.PeerWrite(peer="Engine", name="v0")),
                ("both-value-and-item", pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(i=1), item="drive")),
                ("empty-item", pb.PeerWrite(peer="Engine", name="v0", item="")),
                ("unset-value-kind", pb.PeerWrite(peer="Engine", name="v0", value=pb.Value())),
                ("nan-float", pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(d=float("nan")))),
                ("inf-float", pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(d=float("inf")))),
            ]
            for label, bad_w in bad_writes:
                bad_op = pb.Operation(
                    seq=seq,
                    request=pb.WriteRequest(writes=[bad_w]),
                    done=True,
                    targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1)],
                )
                srv.on_get_operation = lambda req, ctx, s, op=bad_op: op
                srv.on_wait_operation = lambda req, ctx, s, op=bad_op: op
                with self.assertRaises(ControlError, msg=f"operation:{label}") as op_ctx:
                    c.low.operation(seq)
                self.assertEqual(op_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(op_ctx.exception.reason, "inconsistent-operation")
                with self.assertRaises(ControlError, msg=f"wait:{label}") as wait_ctx:
                    c.low.wait(seq, until="done", timeout=2.0)
                self.assertEqual(wait_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(wait_ctx.exception.reason, "inconsistent-operation")

            # Valid item write passes verification cleanly.
            good_op = pb.Operation(
                seq=seq,
                request=pb.WriteRequest(writes=[pb.PeerWrite(peer="Engine", name="gear", item="drive")]),
                done=True,
                targets=[pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_APPLIED, applied_at_ns=ms(110).ns, applied_writes=1)],
            )
            srv.on_get_operation = lambda req, ctx, s, op=good_op: op
            op_ok = c.low.operation(seq)
            self.assertTrue(op_ok.ok)

    def test_known_disconnected_peer_rejected_preflight_and_monotone_tracking(self) -> None:
        def _peer_pb(
            name: str,
            step_ns: int,
            *,
            conn_id: int,
            connected: bool = True,
            incarnation: Optional[str] = None,
            with_availability: bool = False,
        ) -> Any:
            v0 = pb.VariableInfo(
                name="v0",
                type=pb.VALUE_TYPE_INTEGER,
                causality=pb.CAUSALITY_INPUT,
                **({"availability": pb.AVAILABILITY_ACTIVE} if with_availability else {}),
            )
            return pb.PeerInfo(
                participant=name,
                incarnation=incarnation or f"{name}-inc1",
                connected=connected,
                has_agent=True,
                simulation_state="Running",
                virtual_time=True,
                step_ns=step_ns,
                sample_period_ns=step_ns,
                connection_id=conn_id,
                first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                schema=[v0],
            )

        # Case 1: Initial ListPeers has Engine(connected=True, 10ms) and Dash(connected=False, 5ms).
        srv = self._start(peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)])
        srv.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
            _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
            _peer_pb("Dash", ms(5).ns, conn_id=2, connected=False),
        ])
        srv.on_get_snapshot = lambda req, ctx, s: pb.GetSnapshotReply(
            time=s._time_pb(),
            consistent=True,
            settled=True,
            values=[
                v
                for v in (
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="Engine-inc1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                    ),
                    pb.PeerValues(
                        peer="Dash",
                        incarnation="Dash-inc1",
                        connected=False,
                        virtual_time=True,
                        settled=True,
                    ),
                )
                if not req.peers or v.peer in req.peers
            ],
        )

        with Control(srv.address) as c:
            with self.assertRaises(WriteError) as ctx1:
                c.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
            self.assertEqual(
                (ctx1.exception.stage, ctx1.exception.outcome, ctx1.exception.code, ctx1.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
            )
            self.assertEqual(srv.rpc_names(), ["Ping", "ListPeers"])
            self.assertEqual(srv.side_effects, [])

            # Stepping to 110 ms still applies 0 writes on Engine.
            c.sim.step(ms(10))
            self.assertEqual(srv.side_effects, [])

            # low.submit_write & free-running write targeting Dash also reject preflight with 0 ListPeers & 0 Write.
            srv.clear_calls()
            with self.assertRaises(WriteError) as ctx_low:
                c.low.submit_write({"Engine": {"v0": 42}, "Dash": {"v0": 11}})
            self.assertEqual(
                (ctx_low.exception.stage, ctx_low.exception.outcome, ctx_low.exception.code, ctx_low.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
            )
            self.assertEqual(srv.rpc_names(), [])

            srv.time_box["paused"] = False
            with self.assertRaises(WriteError) as ctx_run:
                c.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}})
            self.assertEqual(
                (ctx_run.exception.stage, ctx_run.exception.outcome, ctx_run.exception.code, ctx_run.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
            )
            self.assertEqual(srv.rpc_names(), [])
            srv.time_box["paused"] = True

            # snapshot(["Dash"]) and snapshot() still succeed (Dash is NOT invalidated).
            snap_dash = c.snapshot(["Dash"])
            self.assertFalse(snap_dash.peers["Dash"].connected)
            snap_all = c.snapshot()
            self.assertEqual(snap_all.values["Engine"].values["v0"], 0)
            self.assertFalse(snap_all.peers["Dash"].connected)

            # Subsequent write targeting ONLY healthy Engine succeeds in exact 6 RPCs (0 ListPeers).
            srv.clear_calls()
            op_eng = c.write(updates={"Engine": {"v0": 99}}, step=ms(10))
            self.assertTrue(op_eng.ok)
            self.assertEqual(
                srv.rpc_names(),
                ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
            )

        # Case 2: Initially connected -> snapshot() observes disconnect -> write fails preflight,
        # snapshot still works, later reconnect still caught (no silent rebind), and inactive availability is allowed.
        srv2 = self._start(peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)])
        dash_state = {"connected": True, "inc": "Dash-inc1", "conn_id": 2}
        eng_avail = {"state": pb.AVAILABILITY_ACTIVE}
        srv2.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
            _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True, with_availability=True),
            _peer_pb("Dash", ms(5).ns, conn_id=dash_state["conn_id"], connected=dash_state["connected"], incarnation=dash_state["inc"]),
        ])

        def _snap2(req: Any, ctx: Any, s: _A5MockServer) -> Any:
            rows = [
                pb.PeerValues(
                    peer="Engine",
                    incarnation="Engine-inc1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=1)]),
                    availability=[eng_avail["state"]],
                ),
            ]
            if dash_state["connected"]:
                rows.append(
                    pb.PeerValues(
                        peer="Dash",
                        incarnation=dash_state["inc"],
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=2)]),
                    )
                )
            else:
                rows.append(
                    pb.PeerValues(
                        peer="Dash",
                        incarnation=dash_state["inc"],
                        connected=False,
                        virtual_time=True,
                        settled=True,
                    )
                )
            return pb.GetSnapshotReply(
                time=s._time_pb(),
                consistent=True,
                settled=True,
                values=[r for r in rows if not req.peers or r.peer in req.peers],
            )

        srv2.on_get_snapshot = _snap2

        with Control(srv2.address) as c2:
            # Initial snapshot binds both peers as connected=True.
            s_init = c2.snapshot()
            self.assertTrue(s_init.peers["Dash"].connected)

            # Diagnostic c.peers() showing connected=False MUST NOT mutate _bound_peers.
            dash_state["connected"] = False
            diag = c2.peers()
            self.assertFalse(next(p for p in diag if p.participant == "Dash").connected)
            self.assertTrue(c2._bound_peers["Dash"].peer.connected)  # type: ignore[union-attr]

            # Absent/forgotten row (incarnation="") in snapshot() MUST NOT mutate _bound_peers.
            dash_state["inc"] = ""
            s_abs = c2.snapshot(["Dash"])
            self.assertFalse(s_abs.peers["Dash"].connected)
            self.assertTrue(c2._bound_peers["Dash"].peer.connected)  # type: ignore[union-attr]

            # Real disconnect row (matching non-empty incarnation) monotonically marks Dash disconnected.
            dash_state["inc"] = "Dash-inc1"
            eng_avail["state"] = pb.AVAILABILITY_INACTIVE
            s_disc = c2.snapshot()
            self.assertFalse(s_disc.peers["Dash"].connected)
            self.assertEqual(s_disc.peers["Engine"].availability["v0"], "inactive")

            # Batch write including Dash is rejected preflight (0 ListPeers, 0 Write, 0 Step).
            srv2.clear_calls()
            with self.assertRaises(WriteError) as ctx2:
                c2.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
            self.assertEqual(
                (ctx2.exception.stage, ctx2.exception.outcome, ctx2.exception.code, ctx2.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
            )
            self.assertEqual(srv2.rpc_names(), [])

            # availability="inactive" on connected=True Engine MUST NOT be rejected.
            srv2.clear_calls()
            op_inact = c2.write(updates={"Engine": {"v0": 5}}, step=ms(10))
            self.assertTrue(op_inact.ok)
            self.assertEqual(
                srv2.rpc_names(),
                ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
            )

            # Later reconnect of Dash (new incarnation) is STILL caught (no silent rebind).
            dash_state["connected"] = True
            dash_state["inc"] = "Dash-inc2"
            with self.assertRaises(ControlError) as inc_err:
                c2.snapshot(["Dash"])
            self.assertEqual(inc_err.exception.reason, "incarnation-changed")

        # Case 3: Subsequent ListPeers (_publish_bound_definitions) monotone True -> False, never False -> True,
        # and later connection_id increment still yields connection-changed.
        srv3 = self._start(
            peers=[
                ("Engine", True, ms(10).ns),
                ("Dash", True, ms(5).ns),
                ("Body", True, ms(10).ns),
                ("Chassis", True, ms(10).ns),
            ]
        )
        list_dash = {"connected": True, "conn_id": 2}
        srv3.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
            _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
            _peer_pb("Dash", ms(5).ns, conn_id=list_dash["conn_id"], connected=list_dash["connected"]),
            _peer_pb("Body", ms(10).ns, conn_id=3, connected=True),
            _peer_pb("Chassis", ms(10).ns, conn_id=4, connected=True),
        ])

        with Control.for_current_run(srv3.address) as c3:
            c3._resolve_and_bind_peers(["Engine", "Dash"], deadline=None, label="prep")
            # Resolving unbound Body via ListPeers sees Dash(conn=2, connected=False) -> monotone True -> False.
            list_dash["connected"] = False
            op_body = c3.write(updates={"Body": {"v0": 1}}, step=ms(10))
            self.assertTrue(op_body.ok)

            # Subsequent ListPeers (for Chassis) reporting stale connected=True for same conn_id=2 MUST NOT revert.
            list_dash["connected"] = True
            op_ch = c3.write(updates={"Chassis": {"v0": 2}}, step=ms(10))
            self.assertTrue(op_ch.ok)

            srv3.clear_calls()
            with self.assertRaises(WriteError) as ctx_mono:
                c3.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
            self.assertEqual(
                (ctx_mono.exception.stage, ctx_mono.exception.outcome, ctx_mono.exception.reason),
                ("preflight", "not-sent", "peer-disconnected"),
            )
            self.assertEqual(srv3.rpc_names(), [])

            # Later reconnect with higher connection_id on ListPeers still catches connection-changed.
            list_dash["conn_id"] = 9
            with self.assertRaises(ControlError) as conn_err:
                c3._resolve_and_bind_peers(["Dash"], deadline=None, label="check")
            self.assertEqual(conn_err.exception.reason, "connection-changed")

        # Case 4: Mid-flight disconnect AFTER Write was sent preserves partial-receipt evidence (no peer-disconnected abort).
        srv4 = self._start(peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)])
        srv4.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
            _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
            _peer_pb("Dash", ms(5).ns, conn_id=2, connected=True),
        ])
        srv4.on_get_snapshot = lambda req, ctx, s: pb.GetSnapshotReply(
            time=s._time_pb(),
            consistent=True,
            settled=True,
            values=[
                pb.PeerValues(
                    peer="Dash",
                    incarnation="Dash-inc1",
                    connected=False,
                    virtual_time=True,
                    settled=True,
                ),
            ],
        )

        with Control.for_current_run(srv4.address) as c4:
            c4._resolve_and_bind_peers(["Engine", "Dash"], deadline=None, label="prep")

            def _midflight_write(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                # Simulate a concurrent snapshot observing Dash disconnect AFTER Write reached the server.
                c4.snapshot(["Dash"])
                return None

            def _partial_queued(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                req_pb = s.sent_requests[req.seq]
                return pb.Operation(
                    seq=req.seq,
                    request=req_pb,
                    done=False,
                    targets=[
                        pb.TargetResult(peer="Engine", status=pb.TARGET_STATUS_QUEUED),
                        pb.TargetResult(peer="Dash", status=pb.TARGET_STATUS_INVALID, reason="peer disconnected"),
                    ],
                )

            srv4.on_write = _midflight_write
            srv4.on_wait_operation = _partial_queued
            with self.assertRaises(WriteError) as ctx_mid:
                c4.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
            self.assertEqual((ctx_mid.exception.stage, ctx_mid.exception.outcome), ("queued", "reported"))
            self.assertIsNotNone(ctx_mid.exception.seq)
            self.assertIsNotNone(ctx_mid.exception.operation)
            self.assertEqual([t.peer for t in ctx_mid.exception.failed], ["Dash"])

    def test_mixed_fault_disconnect_and_generation_change_persists_disconnect(self) -> None:
        def _peer_pb(
            name: str,
            step_ns: int,
            *,
            conn_id: int,
            connected: bool = True,
            incarnation: Optional[str] = None,
        ) -> Any:
            return pb.PeerInfo(
                participant=name,
                incarnation=incarnation or f"{name}-inc1",
                connected=connected,
                has_agent=True,
                simulation_state="Running",
                virtual_time=True,
                step_ns=step_ns,
                sample_period_ns=step_ns,
                connection_id=conn_id,
                first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                schema=[pb.VariableInfo(name="v0", type=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT)],
            )

        # 1. ListPeers path (_publish_bound_definitions) in both peer orderings.
        for order in (("Dash", "Aux"), ("Aux", "Dash")):
            with self.subTest(path="ListPeers", order=order):
                srv = self._start(
                    peers=[
                        ("Engine", True, ms(10).ns),
                        ("Dash", True, ms(5).ns),
                        ("Aux", True, ms(10).ns),
                        ("Extra", True, ms(10).ns),
                    ]
                )
                state = {"dash_connected": True, "aux_conn_id": 3, "aux_inc": "Aux-inc1"}

                def _on_list_peers(
                    req: Any,
                    ctx: Any,
                    s: _A5MockServer,
                    _order: Tuple[str, str] = order,
                    _state: Dict[str, Any] = state,
                ) -> Any:
                    rows = {
                        "Engine": _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
                        "Dash": _peer_pb("Dash", ms(5).ns, conn_id=2, connected=_state["dash_connected"]),
                        "Aux": _peer_pb(
                            "Aux",
                            ms(10).ns,
                            conn_id=_state["aux_conn_id"],
                            connected=True,
                            incarnation=_state["aux_inc"],
                        ),
                        "Extra": _peer_pb("Extra", ms(10).ns, conn_id=5, connected=True),
                    }
                    return pb.ListPeersReply(peers=[rows["Engine"], rows[_order[0]], rows[_order[1]], rows["Extra"]])

                srv.on_list_peers = _on_list_peers

                with Control.for_current_run(srv.address) as c:
                    c._resolve_and_bind_peers(["Engine", "Dash", "Aux"], deadline=None, label="init")
                    state["dash_connected"] = False
                    state["aux_conn_id"] = 4
                    state["aux_inc"] = "Aux-inc2"

                    # Trigger ListPeers resolution for unbound Extra: fails on Aux connection-changed,
                    # must NOT publish Extra, MUST invalidate Aux AND persist Dash connected=False.
                    with self.assertRaises(WriteError) as trig:
                        c.write(updates={"Extra": {"v0": 1}}, step=ms(10))
                    self.assertEqual(
                        (trig.exception.stage, trig.exception.outcome, trig.exception.reason),
                        ("preflight", "not-sent", "connection-changed"),
                    )
                    self.assertNotIn("Extra", c._bound_peers)
                    self.assertFalse(c._all_peers_discovered)

                    # Aux stays persistently invalidated (0 RPCs).
                    srv.clear_calls()
                    with self.assertRaises(ControlError) as aux_err:
                        c.snapshot(["Aux"])
                    self.assertEqual(aux_err.exception.reason, "connection-changed")
                    self.assertEqual(srv.rpc_names(), [])

                    # Batch write targeting Engine + disconnected Dash fails preflight (0 Write/Step RPCs, 0 Engine effects).
                    srv.clear_calls()
                    srv.side_effects.clear()
                    with self.assertRaises(WriteError) as batch_err:
                        c.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
                    self.assertEqual(
                        (batch_err.exception.stage, batch_err.exception.outcome, batch_err.exception.code, batch_err.exception.reason),
                        ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
                    )
                    self.assertEqual(srv.rpc_names(), [])
                    c.sim.step(ms(10))
                    self.assertEqual(srv.side_effects, [])

                    # Solo Engine write succeeds in exact 6 RPCs (0 ListPeers).
                    srv.clear_calls()
                    op_eng = c.write(updates={"Engine": {"v0": 42}}, step=ms(10))
                    self.assertTrue(op_eng.ok)
                    self.assertEqual(
                        srv.rpc_names(),
                        ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
                    )

        # 2. GetSnapshot path (snapshot()) in both peer orderings.
        for order in (("Dash", "Aux"), ("Aux", "Dash")):
            with self.subTest(path="GetSnapshot", order=order):
                srv = self._start(
                    peers=[
                        ("Engine", True, ms(10).ns),
                        ("Dash", True, ms(5).ns),
                        ("Aux", True, ms(10).ns),
                    ]
                )
                state = {"dash_connected": True, "aux_inc": "Aux-inc1", "aux_extra_val": False}
                srv.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
                    _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
                    _peer_pb("Dash", ms(5).ns, conn_id=2, connected=True),
                    _peer_pb("Aux", ms(10).ns, conn_id=3, connected=True),
                ])

                def _on_get_snapshot(
                    req: Any,
                    ctx: Any,
                    s: _A5MockServer,
                    _order: Tuple[str, str] = order,
                    _state: Dict[str, Any] = state,
                ) -> Any:
                    aux_vals = [pb.Value(i=0), pb.Value(i=9)] if _state["aux_extra_val"] else [pb.Value(i=0)]
                    rows = {
                        "Engine": pb.PeerValues(
                            peer="Engine",
                            incarnation="Engine-inc1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                        ),
                        "Dash": pb.PeerValues(
                            peer="Dash",
                            incarnation="Dash-inc1",
                            connected=_state["dash_connected"],
                            virtual_time=True,
                            settled=True,
                            **(
                                {"snapshot": pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)])}
                                if _state["dash_connected"]
                                else {}
                            ),
                        ),
                        "Aux": pb.PeerValues(
                            peer="Aux",
                            incarnation=_state["aux_inc"],
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=aux_vals),
                        ),
                    }
                    ordered = [rows["Engine"], rows[_order[0]], rows[_order[1]]]
                    return pb.GetSnapshotReply(
                        time=s._time_pb(),
                        consistent=True,
                        settled=True,
                        values=[r for r in ordered if not req.peers or r.peer in req.peers],
                    )

                srv.on_get_snapshot = _on_get_snapshot

                with Control(srv.address) as c:
                    init_snap = c.snapshot()
                    self.assertTrue(init_snap.peers["Dash"].connected)

                    # Dash disconnects (same incarnation) while Aux reconnects with new incarnation & altered schema values.
                    state["dash_connected"] = False
                    state["aux_inc"] = "Aux-inc2"
                    state["aux_extra_val"] = True

                    with self.assertRaises(ControlError) as snap_err:
                        c.snapshot()
                    self.assertEqual(snap_err.exception.reason, "incarnation-changed")

                    # Aux stays persistently invalidated (0 RPCs).
                    srv.clear_calls()
                    with self.assertRaises(ControlError) as aux_err:
                        c.snapshot(["Aux"])
                    self.assertEqual(aux_err.exception.reason, "incarnation-changed")
                    self.assertEqual(srv.rpc_names(), [])

                    # Batch write targeting Engine + disconnected Dash fails preflight (0 Write/Step RPCs, 0 Engine effects).
                    srv.clear_calls()
                    srv.side_effects.clear()
                    with self.assertRaises(WriteError) as batch_err:
                        c.write(updates={"Engine": {"v0": 42}, "Dash": {"v0": 11}}, step=ms(10))
                    self.assertEqual(
                        (batch_err.exception.stage, batch_err.exception.outcome, batch_err.exception.code, batch_err.exception.reason),
                        ("preflight", "not-sent", grpc.StatusCode.FAILED_PRECONDITION, "peer-disconnected"),
                    )
                    self.assertEqual(srv.rpc_names(), [])
                    c.sim.step(ms(10))
                    self.assertEqual(srv.side_effects, [])

                    # Explicit snapshot excluding Aux still observes Engine connected and Dash disconnected.
                    snap_ok = c.snapshot(["Engine", "Dash"])
                    self.assertTrue(snap_ok.peers["Engine"].connected)
                    self.assertFalse(snap_ok.peers["Dash"].connected)

                    # Solo Engine write succeeds in exact 6 RPCs (0 ListPeers).
                    srv.clear_calls()
                    op_eng = c.write(updates={"Engine": {"v0": 42}}, step=ms(10))
                    self.assertTrue(op_eng.ok)
                    self.assertEqual(
                        srv.rpc_names(),
                        ["GetTime", "WriteBound", "WaitOperation", "Step", "WaitPaused", "WaitOperation"],
                    )

        # 3. Malformed GetSnapshot (invalid-snapshot) MUST NOT mutate _bound_peers (neither disconnect Dash nor invalidate Aux).
        for order in (("Dash", "Aux"), ("Aux", "Dash")):
            with self.subTest(path="GetSnapshot-malformed", order=order):
                srv = self._start(
                    peers=[
                        ("Engine", True, ms(10).ns),
                        ("Dash", True, ms(5).ns),
                        ("Aux", True, ms(10).ns),
                    ]
                )
                malformed = {"active": False}
                srv.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
                    _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
                    _peer_pb("Dash", ms(5).ns, conn_id=2, connected=True),
                    _peer_pb("Aux", ms(10).ns, conn_id=3, connected=True),
                ])

                def _on_malformed_snapshot(
                    req: Any,
                    ctx: Any,
                    s: _A5MockServer,
                    _order: Tuple[str, str] = order,
                    _malformed: Dict[str, bool] = malformed,
                ) -> Any:
                    if not _malformed["active"]:
                        rows = {
                            "Engine": pb.PeerValues(
                                peer="Engine",
                                incarnation="Engine-inc1",
                                connected=True,
                                virtual_time=True,
                                settled=True,
                                snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                            ),
                            "Dash": pb.PeerValues(
                                peer="Dash",
                                incarnation="Dash-inc1",
                                connected=True,
                                virtual_time=True,
                                settled=True,
                                snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                            ),
                            "Aux": pb.PeerValues(
                                peer="Aux",
                                incarnation="Aux-inc1",
                                connected=True,
                                virtual_time=True,
                                settled=True,
                                snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                            ),
                        }
                    else:
                        # Put Dash & Aux BEFORE malformed Engine (settled=False while reply.settled=True)
                        # to verify loop collects both before raising invalid-snapshot without mutating _bound_peers.
                        rows = {
                            "Dash": pb.PeerValues(
                                peer="Dash",
                                incarnation="Dash-inc1",
                                connected=False,
                                virtual_time=True,
                                settled=True,
                            ),
                            "Aux": pb.PeerValues(
                                peer="Aux",
                                incarnation="Aux-inc2",
                                connected=True,
                                virtual_time=True,
                                settled=True,
                                snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                            ),
                            "Engine": pb.PeerValues(
                                peer="Engine",
                                incarnation="Engine-inc1",
                                connected=True,
                                virtual_time=True,
                                settled=False,
                                snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                            ),
                        }
                    ordered = [rows[_order[0]], rows[_order[1]], rows["Engine"]]
                    return pb.GetSnapshotReply(
                        time=s._time_pb(),
                        consistent=True,
                        settled=True,
                        values=[r for r in ordered if not req.peers or r.peer in req.peers],
                    )

                srv.on_get_snapshot = _on_malformed_snapshot

                with Control(srv.address) as c:
                    c.snapshot()
                    malformed["active"] = True
                    with self.assertRaises(ControlError) as bad_err:
                        c.snapshot()
                    self.assertEqual(bad_err.exception.reason, "invalid-snapshot")

                    # Neither Dash nor Aux was mutated by the malformed reply.
                    self.assertIsInstance(c._bound_peers["Dash"], client_mod._BoundPeerDefinition)
                    self.assertTrue(c._bound_peers["Dash"].peer.connected)  # type: ignore[union-attr]
                    self.assertIsInstance(c._bound_peers["Aux"], client_mod._BoundPeerDefinition)
                    self.assertTrue(c._bound_peers["Aux"].peer.connected)  # type: ignore[union-attr]

        # 4. Close race right before commit in snapshot() (mixed and solo) and values() raises CANCELLED(closed)
        # with zero _bound_peers mutation.
        for mode in ("snapshot-mixed", "snapshot-solo", "values"):
            with self.subTest(path="close-before-commit", mode=mode):
                srv = self._start(
                    peers=[
                        ("Engine", True, ms(10).ns),
                        ("Dash", True, ms(5).ns),
                        ("Aux", True, ms(10).ns),
                    ]
                )
                state = {"dash_connected": True, "aux_inc": "Aux-inc1"}
                srv.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
                    _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
                    _peer_pb("Dash", ms(5).ns, conn_id=2, connected=True),
                    _peer_pb("Aux", ms(10).ns, conn_id=3, connected=True),
                ])

                def _on_close_snap(
                    req: Any,
                    ctx: Any,
                    s: _A5MockServer,
                    _state: Dict[str, Any] = state,
                ) -> Any:
                    rows = [
                        pb.PeerValues(
                            peer="Engine",
                            incarnation="Engine-inc1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                        ),
                        pb.PeerValues(
                            peer="Dash",
                            incarnation="Dash-inc1",
                            connected=_state["dash_connected"],
                            virtual_time=True,
                            settled=True,
                            **(
                                {"snapshot": pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)])}
                                if _state["dash_connected"]
                                else {}
                            ),
                        ),
                        pb.PeerValues(
                            peer="Aux",
                            incarnation=_state["aux_inc"],
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                        ),
                    ]
                    return pb.GetSnapshotReply(
                        time=s._time_pb(),
                        consistent=True,
                        settled=True,
                        values=[r for r in rows if not req.peers or r.peer in req.peers],
                    )

                srv.on_get_snapshot = _on_close_snap

                c = Control(srv.address)
                try:
                    c.snapshot()
                    state["dash_connected"] = False
                    state["aux_inc"] = "Aux-inc2"

                    # Close Control immediately after the post-RPC _ensure_open() check returns
                    # (simulating concurrent close() right before _defs_lock commit).
                    orig_invoke = c._invoke
                    orig_ensure_open = c._ensure_open
                    rpc_returned = {"done": False, "closed": False}

                    def _wrap_invoke(*args: Any, **kwargs: Any) -> Any:
                        res = orig_invoke(*args, **kwargs)
                        rpc_returned["done"] = True
                        return res

                    def _wrap_ensure_open() -> None:
                        orig_ensure_open()
                        if rpc_returned["done"] and not rpc_returned["closed"]:
                            rpc_returned["closed"] = True
                            c.close()

                    with (
                        mock.patch.object(c, "_invoke", side_effect=_wrap_invoke),
                        mock.patch.object(c, "_ensure_open", side_effect=_wrap_ensure_open),
                    ):
                        with self.assertRaises(ControlError) as close_err:
                            if mode == "snapshot-mixed":
                                c.snapshot()
                            elif mode == "snapshot-solo":
                                c.snapshot(["Aux"])
                            else:
                                with mock.patch.object(
                                    c._stub,
                                    "GetValues",
                                    return_value=pb.GetValuesReply(
                                        incarnation="Aux-inc2",
                                        has_values=True,
                                        snapshot=pb.Snapshot(time_ns=100_000_000, sequence=2, values=[pb.Value(i=0)]),
                                    ),
                                ):
                                    c.values("Aux")
                    self.assertEqual(
                        (close_err.exception.code, close_err.exception.reason),
                        (grpc.StatusCode.CANCELLED, "closed"),
                    )
                    self.assertIsInstance(c._bound_peers["Aux"], client_mod._BoundPeerDefinition)
                    self.assertIsInstance(c._bound_peers["Dash"], client_mod._BoundPeerDefinition)
                    self.assertTrue(c._bound_peers["Dash"].peer.connected)  # type: ignore[union-attr]
                finally:
                    c.close()

        # 5. Atomic visibility in snapshot(): _defs_lock stays held across Aux invalidation and Dash disconnect,
        # so a concurrent submit_write cannot observe Aux invalidated while Dash is still connected.
        srv_atom = self._start(
            peers=[
                ("Engine", True, ms(10).ns),
                ("Dash", True, ms(5).ns),
                ("Aux", True, ms(10).ns),
            ]
        )
        atom_state = {"dash_connected": True, "aux_inc": "Aux-inc1"}
        srv_atom.on_list_peers = lambda req, ctx, s: pb.ListPeersReply(peers=[
            _peer_pb("Engine", ms(10).ns, conn_id=1, connected=True),
            _peer_pb("Dash", ms(5).ns, conn_id=2, connected=True),
            _peer_pb("Aux", ms(10).ns, conn_id=3, connected=True),
        ])
        srv_atom.on_get_snapshot = lambda req, ctx, s: pb.GetSnapshotReply(
            time=s._time_pb(),
            consistent=True,
            settled=True,
            values=[
                pb.PeerValues(
                    peer="Engine",
                    incarnation="Engine-inc1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                ),
                pb.PeerValues(
                    peer="Aux",
                    incarnation=atom_state["aux_inc"],
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)]),
                ),
                pb.PeerValues(
                    peer="Dash",
                    incarnation="Dash-inc1",
                    connected=atom_state["dash_connected"],
                    virtual_time=True,
                    settled=True,
                    **(
                        {"snapshot": pb.Snapshot(time_ns=s.time_box["now_ns"], sequence=1, values=[pb.Value(i=0)])}
                        if atom_state["dash_connected"]
                        else {}
                    ),
                ),
            ],
        )

        with Control(srv_atom.address) as c_atom:
            c_atom.snapshot()
            atom_state["dash_connected"] = False
            atom_state["aux_inc"] = "Aux-inc2"
            srv_atom.clear_calls()

            lock_held_between = {"held": False}
            writer_started = threading.Event()
            writer_result: List[Any] = []

            def _concurrent_writer() -> None:
                writer_started.set()
                try:
                    writer_result.append(c_atom.low.submit_write({"Engine": {"v0": 42}, "Dash": {"v0": 11}}))
                except Exception as exc:  # noqa: BLE001
                    writer_result.append(exc)

            writer_thread = threading.Thread(target=_concurrent_writer)
            orig_inv_locked = c_atom._invalidate_peer_if_bound_locked

            def _hook_inv_locked(*args: Any, **kwargs: Any) -> ControlError:
                err = orig_inv_locked(*args, **kwargs)
                lock_held_between["held"] = c_atom._defs_lock.locked()
                writer_thread.start()
                self.assertTrue(writer_started.wait(timeout=5.0))
                return err

            with mock.patch.object(c_atom, "_invalidate_peer_if_bound_locked", side_effect=_hook_inv_locked):
                with self.assertRaises(ControlError) as snap_atom_err:
                    c_atom.snapshot()
            writer_thread.join(timeout=5.0)
            self.assertFalse(writer_thread.is_alive())
            self.assertEqual(snap_atom_err.exception.reason, "incarnation-changed")
            self.assertTrue(lock_held_between["held"])
            self.assertEqual(len(writer_result), 1)
            self.assertIsInstance(writer_result[0], WriteError)
            self.assertEqual(
                (writer_result[0].stage, writer_result[0].outcome, writer_result[0].reason),
                ("preflight", "not-sent", "peer-disconnected"),
            )
            self.assertEqual(srv_atom.rpc_names(), ["GetSnapshot"])

    def test_write_and_submit_write_deadline_includes_input_conversion(self) -> None:
        class _ClockAdvancingMapping(AbcMapping):  # type: ignore[type-arg]
            def __init__(
                self,
                data: Dict[str, Any],
                clock: _FakeClock,
                *,
                on_iter: float = 0.0,
                on_getitem: float = 0.0,
            ) -> None:
                self._data = data
                self._clock = clock
                self._on_iter = on_iter
                self._on_getitem = on_getitem

            def __iter__(self) -> Any:
                if self._on_iter:
                    self._clock.advance(self._on_iter)
                return iter(self._data)

            def __len__(self) -> int:
                return len(self._data)

            def __getitem__(self, key: str) -> Any:
                if self._on_getitem:
                    self._clock.advance(self._on_getitem)
                return self._data[key]

        clock = _FakeClock(start=500.0)
        srv = self._start(peers=[("Engine", True, ms(10).ns)])

        with mock.patch.object(client_mod, "_time_mod", clock):
            with Control(srv.address) as c:
                # 1. c.write: outer Mapping.__iter__ consumes more than explicit timeout -> 0 RPCs!
                slow_outer = _ClockAdvancingMapping({"Engine": {"v0": 1}}, clock, on_iter=2.0)
                with self.assertRaises(WriteError) as w_iter:
                    c.write(updates=slow_outer, step=ms(10), timeout=1.0)
                self.assertEqual(
                    (w_iter.exception.stage, w_iter.exception.outcome, w_iter.exception.code),
                    ("preflight", "not-sent", grpc.StatusCode.DEADLINE_EXCEEDED),
                )
                self.assertEqual(srv.rpc_names(), [])

                # 2. c.write: inner Mapping.__getitem__ consumes more than explicit timeout -> 0 RPCs!
                slow_inner = {"Engine": _ClockAdvancingMapping({"v0": 1}, clock, on_getitem=1.5)}
                with self.assertRaises(WriteError) as w_get:
                    c.write(updates=slow_inner, step=ms(10), timeout=1.0)
                self.assertEqual(
                    (w_get.exception.stage, w_get.exception.outcome, w_get.exception.code),
                    ("preflight", "not-sent", grpc.StatusCode.DEADLINE_EXCEEDED),
                )
                self.assertEqual(srv.rpc_names(), [])

                # 3. c.write with timeout=None (default 30s) expires after 31s conversion -> 0 RPCs!
                slow_default = _ClockAdvancingMapping({"Engine": {"v0": 1}}, clock, on_iter=31.0)
                with self.assertRaises(WriteError) as w_def:
                    c.write(updates=slow_default, step=ms(10))
                self.assertEqual(
                    (w_def.exception.stage, w_def.exception.outcome, w_def.exception.code),
                    ("preflight", "not-sent", grpc.StatusCode.DEADLINE_EXCEEDED),
                )
                self.assertEqual(srv.rpc_names(), [])

                # 4. c.low.submit_write with explicit timeout expiring during conversion -> 0 RPCs!
                slow_low = _ClockAdvancingMapping({"Engine": {"v0": 2}}, clock, on_iter=2.0)
                with self.assertRaises(WriteError) as lw_err:
                    c.low.submit_write(slow_low, timeout=1.0)
                self.assertEqual(
                    (lw_err.exception.stage, lw_err.exception.outcome, lw_err.exception.code),
                    ("preflight", "not-sent", grpc.StatusCode.DEADLINE_EXCEEDED),
                )
                self.assertEqual(srv.rpc_names(), [])

                # 5. Argument validation errors still win (TypeError/ValueError, 0 RPCs) even if clock expires!
                with self.assertRaises(ValueError):
                    c.write(updates=_ClockAdvancingMapping({"Engine": {}}, clock, on_iter=2.0), step=ms(10), timeout=1.0)
                with self.assertRaises(ValueError):
                    c.write(updates=_ClockAdvancingMapping({"Engine": {"v0": 1}}, clock, on_iter=2.0), step=ms(0), timeout=1.0)
                with self.assertRaises(ValueError):
                    c.low.submit_write(_ClockAdvancingMapping({"Engine": {"v0": 1}}, clock, on_iter=2.0), late="bogus", timeout=1.0)  # type: ignore[arg-type]
                self.assertEqual(srv.rpc_names(), [])

                # 6. Immediate subsequent normal operations on the same Control succeed!
                op_ok = c.write(updates={"Engine": {"v0": 10}}, step=ms(10), timeout=1.0)
                self.assertTrue(op_ok.ok)
                seq_ok = c.low.submit_write({"Engine": {"v0": 11}}, timeout=1.0)
                self.assertGreater(seq_ok, 0)

            # 7. Control(..., timeout=None) + low.submit_write(..., timeout=None) preserves no-deadline behavior.
            srv.clear_calls()
            with Control(srv.address, timeout=None) as c_no_to:
                slow_no_to = _ClockAdvancingMapping({"Engine": {"v0": 3}}, clock, on_iter=100.0)
                seq_no_to = c_no_to.low.submit_write(slow_no_to)
                self.assertGreater(seq_no_to, 0)
                self.assertEqual(srv.rpc_names(), ["Ping", "ListPeers", "WriteBound"])

    def test_write_error_wraps_control_error_without_duplicate_status_prefix(self) -> None:
        srv = self._start(peers=[("Engine", True, ms(10).ns)])
        with Control.for_current_run(srv.address) as c:
            c._resolve_and_bind_peers(["Engine"], deadline=None, label="prep")

            # 1. FAILED_PRECONDITION with colons and status-code text inside body (not over-stripped).
            body_with_colons = "peer Engine: FAILED_PRECONDITION: state=paused: step=0"

            def _refuse_with_colons(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.set_trailing_metadata((("vehicle-sil-reason", "scenario-running"),))
                ctx.abort(grpc.StatusCode.FAILED_PRECONDITION, body_with_colons)

            srv.on_write = _refuse_with_colons
            with self.assertRaises(WriteError) as fp_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            fp_err = fp_ctx.exception
            self.assertEqual(str(fp_err), f"FAILED_PRECONDITION: {body_with_colons}")
            self.assertFalse(str(fp_err).startswith("FAILED_PRECONDITION: FAILED_PRECONDITION: "))
            self.assertEqual(fp_err.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(fp_err.reason, "scenario-running")
            self.assertEqual((fp_err.stage, fp_err.outcome, fp_err.seq, fp_err.operation, fp_err.failed), ("submit", "refused", None, None, []))
            self.assertIsInstance(fp_err.__cause__, ControlError)
            self.assertEqual(str(fp_err.__cause__), f"FAILED_PRECONDITION: {body_with_colons}")

            # 2. INVALID_ARGUMENT whose body itself begins with "INVALID_ARGUMENT: " strips only one leading prefix.
            nested_body = "INVALID_ARGUMENT: field: v0: out of range"

            def _invalid_arg(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.abort(grpc.StatusCode.INVALID_ARGUMENT, nested_body)

            srv.on_write = _invalid_arg
            with self.assertRaises(WriteError) as ia_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            ia_err = ia_ctx.exception
            self.assertEqual(str(ia_err), f"INVALID_ARGUMENT: {nested_body}")
            self.assertEqual(ia_err.code, grpc.StatusCode.INVALID_ARGUMENT)
            self.assertEqual(ia_err.reason, "")
            self.assertEqual((ia_err.stage, ia_err.outcome, ia_err.seq, ia_err.operation, ia_err.failed), ("submit", "refused", None, None, []))
            self.assertIsInstance(ia_err.__cause__, ControlError)
            srv.on_write = None

            # 3. UNAVAILABLE during WaitOperation(queued): single prefix, seq & cause preserved.
            def _unavail_wait(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.abort(grpc.StatusCode.UNAVAILABLE, "link dropped: peer=Engine")

            srv.on_wait_operation = _unavail_wait
            with self.assertRaises(WriteError) as unavail_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            unavail_err = unavail_ctx.exception
            self.assertTrue(str(unavail_err).startswith("UNAVAILABLE: link dropped: peer=Engine"))
            self.assertFalse(str(unavail_err).startswith("UNAVAILABLE: UNAVAILABLE: "))
            self.assertEqual(unavail_err.code, grpc.StatusCode.UNAVAILABLE)
            self.assertEqual(unavail_err.reason, "")
            self.assertEqual((unavail_err.stage, unavail_err.outcome, unavail_err.operation, unavail_err.failed), ("queued", "unknown", None, []))
            self.assertIsNotNone(unavail_err.seq)
            self.assertIsInstance(unavail_err.__cause__, ControlError)
            srv.on_wait_operation = None

            # 4. DEADLINE_EXCEEDED during WaitPaused(stop): single prefix, seq & queued operation preserved.
            def _deadline_stop(req: Any, ctx: Any, s: _A5MockServer) -> Any:
                ctx.abort(grpc.StatusCode.DEADLINE_EXCEEDED, "wait_paused timed out: target=110ms")

            srv.on_wait_paused = _deadline_stop
            with self.assertRaises(WriteError) as stop_ctx:
                c.write(updates={"Engine": {"v0": 1}}, step=ms(10))
            stop_err = stop_ctx.exception
            self.assertEqual(str(stop_err), "DEADLINE_EXCEEDED: wait_paused timed out: target=110ms")
            self.assertFalse(str(stop_err).startswith("DEADLINE_EXCEEDED: DEADLINE_EXCEEDED: "))
            self.assertEqual(stop_err.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertEqual(stop_err.reason, "")
            self.assertEqual((stop_err.stage, stop_err.outcome, stop_err.failed), ("stop", "unknown", []))
            self.assertIsNotNone(stop_err.seq)
            self.assertIsNotNone(stop_err.operation)
            self.assertIsInstance(stop_err.__cause__, ControlError)
            srv.on_wait_paused = None

        # 5. Pre-send _PreSendControlError path (deadline expires during Ping before Write is sent).
        clock = _FakeClock(start=700.0)
        srv_pre = self._start(peers=[("Engine", True, ms(10).ns)])
        srv_pre.on_ping = lambda req, ctx, s: (clock.advance(2.0), None)[1]
        with mock.patch.object(client_mod, "_time_mod", clock):
            with Control(srv_pre.address, timeout=1.0) as c_pre:
                with self.assertRaises(WriteError) as pre_ctx:
                    c_pre.low.submit_write({"Engine": {"v0": 1}})
                pre_err = pre_ctx.exception
                self.assertTrue(str(pre_err).startswith("DEADLINE_EXCEEDED: "))
                self.assertNotIn("DEADLINE_EXCEEDED: DEADLINE_EXCEEDED: ", str(pre_err))
                self.assertEqual(pre_err.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertEqual((pre_err.stage, pre_err.outcome, pre_err.seq, pre_err.operation, pre_err.failed), ("preflight", "not-sent", None, None, []))
                self.assertIsInstance(pre_err.__cause__, ControlError)
                self.assertEqual(srv_pre.rpc_names(), ["Ping"])

    def test_write_target_binding_restart_reconnect_and_zero_fallback(self) -> None:
        """Explicit write targets enforce (incarnation, connection_id) across restart, reconnect,
        target-less raw RPCs, and unknown pre-seq responses without auto-resending."""
        srv = self._start(peers=[("Engine", True, ms(10).ns), ("Dash", True, ms(5).ns)])
        live: Dict[str, Tuple[str, int]] = {
            "Engine": ("inc-eng-1", 1),
            "Dash": ("inc-dash-1", 2),
        }
        deliveries: List[Tuple[int, str, str, int]] = []
        ops_by_seq: Dict[int, Any] = {}
        write_attempts = 0
        fail_write_with: List[Optional[Tuple[Any, str]]] = [None]

        def _list_peers(_req: Any, _ctx: Any, _s: _A5MockServer) -> Any:
            return pb.ListPeersReply(
                peers=[
                    pb.PeerInfo(
                        participant=name,
                        incarnation=inc,
                        connected=True,
                        has_agent=True,
                        virtual_time=True,
                        step_ns=ms(10).ns if name == "Engine" else ms(5).ns,
                        connection_id=cid,
                        first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO,
                    )
                    for name, (inc, cid) in live.items()
                ]
            )

        def _write(req: Any, ctx: Any, s: _A5MockServer) -> Any:
            nonlocal write_attempts
            write_attempts += 1
            if fail_write_with[0] is not None:
                code, msg = fail_write_with[0]
                ctx.abort(code, msg)
            seq = s.next_seq
            s.next_seq += 1
            s.sent_requests[seq] = req
            expected = {t.peer: (t.incarnation, int(t.connection_id)) for t in req.targets}
            peers_ordered = list(dict.fromkeys(w.peer for w in req.writes))
            t_results = []
            for p in peers_ordered:
                cur = live.get(p)
                exp = expected.get(p)
                if cur is None or exp is None or exp[0] == "" or exp[1] == 0 or exp != cur:
                    t_results.append(
                        pb.TargetResult(
                            peer=p,
                            status=pb.TARGET_STATUS_INVALID,
                            reason=f"target mismatch for {p}",
                            applied_writes=0,
                        )
                    )
                else:
                    deliveries.append((seq, p, cur[0], cur[1]))
                    t_results.append(
                        pb.TargetResult(
                            peer=p,
                            status=pb.TARGET_STATUS_APPLIED,
                            applied_at_ns=s.time_box["now_ns"],
                            applied_writes=sum(1 for w in req.writes if w.peer == p),
                        )
                    )
            op = pb.Operation(seq=seq, request=req, targets=t_results, done=True)
            ops_by_seq[seq] = op
            return pb.WriteReply(seq=seq, accepted_at_ns=s.time_box["now_ns"], operation=op)

        def _wait_op(req: Any, _ctx: Any, _s: _A5MockServer) -> Any:
            return ops_by_seq[req.seq]

        srv.on_list_peers = _list_peers
        srv.on_write = _write
        srv.on_wait_operation = _wait_op

        with Control(srv.address, run=srv.run_id, timeout=5.0) as c:
            peers_before = {p.participant: p for p in c.peers()}
            captured_before = {
                name: (peers_before[name].incarnation, peers_before[name].connection_id)
                for name in ("Engine", "Dash")
            }

            # 1. Restart Dash (new incarnation + new connection_id): stale batch {Engine, old_Dash}
            #    delivers to Engine only; old_Dash settles invalid with applied_writes=0 and 0 delivery.
            live["Dash"] = ("inc-dash-2", 3)
            seq_partial = c.low.submit_write(
                {"Engine": {"v0": 1}, "Dash": {"v0": 2}},
                targets=captured_before,
            )
            op_partial = c.low.wait(seq_partial)
            by_peer = {t.peer: t for t in op_partial.targets}
            self.assertEqual(by_peer["Engine"].status, "applied")
            self.assertEqual(by_peer["Dash"].status, "invalid")
            self.assertEqual(by_peer["Dash"].applied_writes, 0)
            self.assertEqual(deliveries, [(seq_partial, "Engine", "inc-eng-1", 1)])

            # New target for restarted Dash succeeds.
            seq_new_dash = c.low.submit_write(
                {"Dash": {"v0": 3}},
                targets={"Dash": ("inc-dash-2", 3)},
            )
            op_new_dash = c.low.wait(seq_new_dash)
            self.assertEqual(op_new_dash.targets[0].status, "applied")
            self.assertEqual(deliveries[-1], (seq_new_dash, "Dash", "inc-dash-2", 3))

            # 2. Same-process reconnect of Dash (same incarnation, higher connection_id):
            #    old connection_id=3 is rejected; new connection_id=4 succeeds.
            live["Dash"] = ("inc-dash-2", 4)
            seq_stale_conn = c.low.submit_write(
                {"Dash": {"v0": 4}},
                targets={"Dash": ("inc-dash-2", 3)},
            )
            op_stale_conn = c.low.wait(seq_stale_conn)
            self.assertEqual(op_stale_conn.targets[0].status, "invalid")
            self.assertEqual(op_stale_conn.targets[0].applied_writes, 0)
            self.assertFalse(any(d[3] == 4 for d in deliveries))

            seq_reconn = c.low.submit_write(
                {"Dash": {"v0": 5}},
                targets={"Dash": ("inc-dash-2", 4)},
            )
            op_reconn = c.low.wait(seq_reconn)
            self.assertEqual(op_reconn.targets[0].status, "applied")
            self.assertEqual(deliveries[-1], (seq_reconn, "Dash", "inc-dash-2", 4))

            # 3. Raw target-less WriteRequest has zero fallback by peer name.
            raw_reply = c._stub.Write(
                pb.WriteRequest(writes=[pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(i=99))]),
                metadata=(("vehicle-sil-run", srv.run_id),),
                timeout=5.0,
            )
            self.assertEqual(raw_reply.operation.targets[0].status, pb.TARGET_STATUS_INVALID)
            self.assertEqual(raw_reply.operation.targets[0].applied_writes, 0)
            self.assertFalse(any(d[0] == raw_reply.seq for d in deliveries))

            # 4. Unknown response (DEADLINE_EXCEEDED / UNAVAILABLE) never auto-resends.
            for status_code, detail in (
                (grpc.StatusCode.DEADLINE_EXCEEDED, "write deadline exceeded"),
                (grpc.StatusCode.UNAVAILABLE, "transport dropped"),
            ):
                fail_write_with[0] = (status_code, detail)
                before_attempts = write_attempts
                with self.assertRaises(WriteError) as err_ctx:
                    c.low.submit_write({"Engine": {"v0": 10}}, targets={"Engine": ("inc-eng-1", 1)})
                self.assertEqual(err_ctx.exception.stage, "submit")
                self.assertEqual(err_ctx.exception.outcome, "unknown")
                self.assertIsNone(err_ctx.exception.seq)
                self.assertEqual(write_attempts - before_attempts, 1)
            fail_write_with[0] = None

    def test_old_server_without_bound_write_refuses_before_send_and_never_falls_back(self) -> None:
        """Old 0.14.0/v1 servers (matching version, features=[], WriteBound UNIMPLEMENTED, legacy
        Write name-only) must refuse Control.write() and Control.low.submit_write() in preflight
        with 0 Write and 0 WriteBound RPCs, and a lying server returning UNIMPLEMENTED on WriteBound
        must also fail as preflight/not-sent unsupported-server with 0 fallback to legacy Write."""
        ecu_value = [20.0]

        def legacy_or_bound_write(req: Any, _ctx: Any, _srv: Any) -> Any:
            ecu_value[0] = req.writes[0].value.d
            return pb.WriteReply(seq=1)

        # 1. Old 0.14.0/v1 server: features=[], WriteBound UNIMPLEMENTED, legacy Write mutates by name.
        old_srv = self._start(peers=[("Engine", True, ms(10).ns)])
        old_srv.features = []
        old_srv.write_bound_unimplemented = True
        old_srv.on_write = legacy_or_bound_write

        with Control(old_srv.address) as c:
            with self.assertRaises(WriteError) as w_ctx:
                c.write(updates={"Engine": {"v0": 66.0}}, step=ms(10))
            self.assertEqual(
                (w_ctx.exception.stage, w_ctx.exception.outcome, w_ctx.exception.code, w_ctx.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.UNIMPLEMENTED, "unsupported-server"),
            )
            with self.assertRaises(WriteError) as low_ctx:
                c.low.submit_write({"Engine": {"v0": 66.0}}, targets={"Engine": ("Engine-inc1", 1)})
            self.assertEqual(
                (low_ctx.exception.stage, low_ctx.exception.outcome, low_ctx.exception.code, low_ctx.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.UNIMPLEMENTED, "unsupported-server"),
            )
            self.assertEqual(old_srv.rpc_names().count("Write"), 0)
            self.assertEqual(old_srv.rpc_names().count("WriteBound"), 0)
            self.assertEqual(ecu_value[0], 20.0)

            # Raw stub.WriteBound fails loudly with UNIMPLEMENTED (0 legacy Write calls, value stays 20.0).
            with self.assertRaises(grpc.RpcError) as raw_ctx:
                c._stub.WriteBound(
                    pb.WriteRequest(writes=[pb.PeerWrite(peer="Engine", name="v0", value=pb.Value(d=66.0))]),
                    metadata=(("vehicle-sil-run", old_srv.run_id),),
                    timeout=5.0,
                )
            self.assertEqual(raw_ctx.exception.code(), grpc.StatusCode.UNIMPLEMENTED)
            self.assertEqual(old_srv.rpc_names().count("Write"), 0)
            self.assertEqual(ecu_value[0], 20.0)

        # 2. Lying server: advertises bound-write-v1 in Ping, but WriteBound raises UNIMPLEMENTED.
        lying_srv = self._start(peers=[("Engine", True, ms(10).ns)])
        lying_srv.features = ["bound-write-v1"]
        lying_srv.write_bound_unimplemented = True
        lying_srv.on_write = legacy_or_bound_write

        with Control.for_current_run(lying_srv.address) as c2:
            lying_srv.clear_calls()
            with self.assertRaises(WriteError) as lie_ctx:
                c2.low.submit_write({"Engine": {"v0": 66.0}}, targets={"Engine": ("Engine-inc1", 1)})
            self.assertEqual(
                (lie_ctx.exception.stage, lie_ctx.exception.outcome, lie_ctx.exception.code, lie_ctx.exception.reason),
                ("preflight", "not-sent", grpc.StatusCode.UNIMPLEMENTED, "unsupported-server"),
            )
            self.assertEqual(lying_srv.rpc_names().count("Write"), 0)
            self.assertEqual(lying_srv.rpc_names().count("WriteBound"), 1)
            self.assertEqual(ecu_value[0], 20.0)

        # 3. Nonexistent peer via low.submit_write omits targets entry and reaches WriteBound (preserving
        #    server-side PERMISSION_DENIED for viewer and Invalid target settlement for operator).
        new_srv = self._start(peers=[("Engine", True, ms(10).ns)])
        with Control.for_current_run(new_srv.address) as c3:
            new_srv.clear_calls()
            seq_x = c3.low.submit_write({"X": {"y": 1}})
            self.assertGreater(seq_x, 0)
            self.assertEqual(new_srv.rpc_names(), ["ListPeers", "WriteBound"])
            self.assertEqual(len(new_srv.sent_requests[seq_x].targets), 0)


class StaticTypingAndPublicExportTest(unittest.TestCase):
    """Verify package exports, TYPE_CHECKING re-exports, py.typed, and stdlib-only offline safety."""

    def test_init_type_checking_covers_all_exports_and_stdlib_only(self) -> None:
        pkg_dir = REPO_ROOT / "python" / "vehicle_sil_control"
        self.assertTrue((pkg_dir / "py.typed").is_file())

        init_src = (pkg_dir / "__init__.py").read_text(encoding="utf-8")
        tree = ast.parse(init_src)
        tc_names: set[str] = set()
        for node in tree.body:
            if isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING":
                for stmt in node.body:
                    if isinstance(stmt, ast.ImportFrom):
                        for alias in stmt.names:
                            tc_names.add(alias.asname or alias.name)
        missing_in_tc = set(vehicle_sil_control.__all__) - tc_names
        self.assertEqual(missing_in_tc, set(), f"Missing TYPE_CHECKING re-exports: {missing_in_tc}")

        # Stdlib-only offline check with python -S.
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "import sys; sys.path.insert(0, %r); "
                    "import vehicle_sil_control; "
                    "from vehicle_sil_control import grpc_helpers, _time_plan, _write_verify; "
                    "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules"
                ) % str(REPO_ROOT / "python"),
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
