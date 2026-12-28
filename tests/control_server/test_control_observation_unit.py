# SPDX-License-Identifier: MIT
"""Unit and fake-gRPC tests for v0.14.0 A4: Control connection/definition binding,
strict Snapshot/Values observation & validation, concurrency/close safety, and CLI snapshot parity.

Runs completely offline (no C++ launcher binary required) over a real in-process `grpc.server`.
"""
from __future__ import annotations

from concurrent import futures
import contextlib
import io
import json
import math
import pathlib
import sys
import threading
import time
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple
import unittest
from unittest import mock

import grpc

import vehicle_sil_control
from vehicle_sil_control import (
    Control,
    ControlError,
    PeerSnapshot,
    Serve,
    SimTime,
    Snapshot,
    Variable,
    ms,
)
import vehicle_sil_control.client as client_mod
from vehicle_sil_control.__main__ import main as cli_main
from vehicle_sil_control._stubs import pb, rpc

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled  # noqa: E402

from test_startup_preparation_unit import (  # noqa: E402
    _FakeProcess,
    _make_catalog,
    _make_serve_handler,
    _make_time,
    _wait_cancelled,
)


def _var(
    name: str,
    *,
    vtype: int = pb.VALUE_TYPE_REAL,
    causality: int = pb.CAUSALITY_INPUT,
    unit: str = "",
    items: Sequence[Tuple[str, int]] = (),
    builtin: bool = False,
    availability: int = pb.AVAILABILITY_UNSPECIFIED,
) -> Any:
    return pb.VariableInfo(
        name=name,
        type=vtype,
        causality=causality,
        unit=unit,
        items=[pb.EnumItem(name=k, value=v) for k, v in items],
        builtin=builtin,
        availability=availability,
    )


def _peer_info(
    participant: str,
    *,
    incarnation: str = "inc-1",
    connected: bool = True,
    has_agent: bool = True,
    connection_id: int = 1,
    virtual_time: bool = True,
    step_ns: int = 10_000_000,
    sample_period_ns: int = 10_000_000,
    simulation_state: str = "Running",
    schema: Optional[Sequence[Any]] = None,
) -> Any:
    if schema is None:
        schema = [
            _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
            _var("engine.throttle", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT, unit="%"),
            _var(
                "engine.mode",
                vtype=pb.VALUE_TYPE_ENUM,
                causality=pb.CAUSALITY_INPUT,
                items=[("off", 0), ("drive", 1)],
            ),
        ]
    return pb.PeerInfo(
        participant=participant,
        incarnation=incarnation,
        connected=connected,
        schema=list(schema),
        has_agent=has_agent,
        simulation_state=simulation_state,
        virtual_time=virtual_time,
        step_ns=step_ns,
        sample_period_ns=sample_period_ns,
        connection_id=connection_id,
        first_step_origin=pb.FIRST_STEP_ORIGIN_ZERO if has_agent else pb.FIRST_STEP_ORIGIN_UNSPECIFIED,
    )


class _ProgrammableControlServer:
    """In-process gRPC ControlService recording exact RPC order, counts, deadlines, and requests."""

    def __init__(
        self,
        *,
        run_id: str = "R1",
        require_run_match: bool = True,
        list_peers_handler: Optional[Callable[[Any, Any], Any]] = None,
        snapshot_handler: Optional[Callable[[Any, Any], Any]] = None,
        values_handler: Optional[Callable[[Any, Any], Any]] = None,
        watch_handler: Optional[Callable[[Any, Any, int], Iterator[Any]]] = None,
        write_handler: Optional[Callable[[Any, Any], Any]] = None,
        ping_handler: Optional[Callable[[Any, Any], Any]] = None,
        forget_peer_handler: Optional[Callable[[Any, Any], Any]] = None,
    ) -> None:
        self.run_id = run_id
        self.require_run_match = require_run_match
        self.list_peers_handler = list_peers_handler
        self.snapshot_handler = snapshot_handler
        self.values_handler = values_handler
        self.watch_handler = watch_handler
        self.write_handler = write_handler
        self.ping_handler = ping_handler
        self.forget_peer_handler = forget_peer_handler

        self._lock = threading.Lock()
        self.rpc_log: List[str] = []
        self.ping_deadlines: List[float] = []
        self.list_peers_deadlines: List[float] = []
        self.snapshot_requests: List[Tuple[List[str], int, float]] = []
        self.write_requests: List[Any] = []
        self._watch_idx = 0

        outer = self

        def _check_run_metadata(context: Any) -> None:
            if not outer.require_run_match:
                return
            md = dict(context.invocation_metadata())
            asked = md.get("vehicle-sil-run")
            if asked is not None and asked != outer.run_id:
                context.set_trailing_metadata((("vehicle-sil-reason", "run-changed"),))
                context.abort(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"call is for run {asked!r}, server belongs to {outer.run_id!r}",
                )

        class _Service(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.rpc_log.append("Ping")
                    outer.ping_deadlines.append(context.time_remaining())
                if outer.ping_handler is not None:
                    return outer.ping_handler(request, context)
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run=outer.run_id,
                    features=["bound-write-v1"],
                )

            def ListPeers(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("ListPeers")
                    outer.list_peers_deadlines.append(context.time_remaining())
                if outer.list_peers_handler is not None:
                    return outer.list_peers_handler(request, context)
                return pb.ListPeersReply()

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("GetSnapshot")
                    outer.snapshot_requests.append(
                        (list(request.peers), int(request.settle_timeout_ms), context.time_remaining())
                    )
                if outer.snapshot_handler is not None:
                    return outer.snapshot_handler(request, context)
                return pb.GetSnapshotReply(time=_make_time(), consistent=True, settled=True)

            def GetValues(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("GetValues")
                if outer.values_handler is not None:
                    return outer.values_handler(request, context)
                return pb.GetValuesReply(has_values=False)

            def Write(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("Write")
                    outer.write_requests.append(request)
                if outer.write_handler is not None:
                    return outer.write_handler(request, context)
                return pb.WriteReply(seq=len(outer.write_requests))

            def WriteBound(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("WriteBound")
                    outer.write_requests.append(request)
                if outer.write_handler is not None:
                    return outer.write_handler(request, context)
                return pb.WriteReply(seq=len(outer.write_requests))

            def ForgetPeer(self, request: Any, context: Any) -> Any:
                _check_run_metadata(context)
                with outer._lock:
                    outer.rpc_log.append("ForgetPeer")
                if outer.forget_peer_handler is not None:
                    return outer.forget_peer_handler(request, context)
                return pb.ForgetPeerReply()

            def Watch(self, request: Any, context: Any) -> Iterator[Any]:
                _check_run_metadata(context)
                with outer._lock:
                    idx = outer._watch_idx
                    outer._watch_idx += 1
                    outer.rpc_log.append("Watch")
                assert outer.watch_handler is not None
                yield from outer.watch_handler(request, context, idx)

        self._server = grpc.server(futures.ThreadPoolExecutor(max_workers=8))
        rpc.add_ControlServiceServicer_to_server(_Service(), self._server)
        port = self._server.add_insecure_port("127.0.0.1:0")
        self._server.start()
        self.address = f"127.0.0.1:{port}"

    def count(self, name: str) -> int:
        with self._lock:
            return sum(1 for entry in self.rpc_log if entry == name)

    def clear_log(self) -> None:
        with self._lock:
            self.rpc_log.clear()
            self.snapshot_requests.clear()
            self.ping_deadlines.clear()
            self.list_peers_deadlines.clear()

    def stop(self) -> None:
        self._server.stop(0).wait()


class ControlObservationUnitTest(unittest.TestCase):
    """Comprehensive offline verification of all 14 mandatory A4 observation cases."""

    def _start(self, **kwargs: Any) -> _ProgrammableControlServer:
        srv = _ProgrammableControlServer(**kwargs)
        self.addCleanup(srv.stop)
        return srv

    # ------------------------------------------------------------------
    # Cases 1 & 2: A3 prepared definitions inheritance + steady-state RPC counts
    # ------------------------------------------------------------------

    def test_01_02_prepared_definitions_and_steady_state_zero_list_peers(self) -> None:
        eng_peer = _peer_info("Engine", incarnation="e-1", connection_id=10)
        dash_peer = _peer_info(
            "Dashboard",
            incarnation="d-1",
            connection_id=11,
            schema=[_var("dash.rpm", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        def watch_handler(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 10, ""), ("Dashboard", 11, "")]))
            yield pb.Update(peer=eng_peer)
            yield pb.Update(peer=dash_peer)
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(time=_make_time(running=True, paused=True, now_ns=10_000_000, time_epoch=1))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        seq_counter = [0]

        def snapshot_handler(req: Any, ctx: Any) -> Any:
            seq_counter[0] += 1
            n = seq_counter[0]
            all_rows = {
                "Engine": pb.PeerValues(
                    peer="Engine",
                    incarnation="e-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(
                        time_ns=10_000_000,
                        sequence=n,
                        values=[pb.Value(b=True), pb.Value(d=25.0 + n), pb.Value(i=1)],
                    ),
                ),
                "Dashboard": pb.PeerValues(
                    peer="Dashboard",
                    incarnation="d-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=10_000_000, sequence=n, values=[pb.Value(i=1000 + n)]),
                ),
            }
            names = list(req.peers) if req.peers else ["Engine", "Dashboard"]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000, time_epoch=1),
                consistent=True,
                settled=True,
                values=[all_rows[p] for p in names],
            )

        def values_handler(req: Any, ctx: Any) -> Any:
            return pb.GetValuesReply(
                has_values=True,
                incarnation="e-1",
                snapshot=pb.Snapshot(
                    time_ns=10_000_000,
                    sequence=99,
                    values=[pb.Value(b=True), pb.Value(d=77.5), pb.Value(i=1)],
                ),
            )

        srv = self._start(
            run_id="R-prep",
            watch_handler=watch_handler,
            snapshot_handler=snapshot_handler,
            values_handler=values_handler,
        )
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="R-prep")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c:
                        # Consolidated store: legacy split caches are gone.
                        self.assertFalse(hasattr(c, "_schemas"))
                        self.assertFalse(hasattr(c, "_enum_maps"))
                        self.assertEqual(srv.rpc_log, ["Ping", "Watch"])
                        srv.clear_log()

                        # Case 1: First read inherits prepared definitions with 0 ListPeers, 1 GetSnapshot.
                        snap1 = c.snapshot(["Engine"])
                        self.assertEqual(srv.rpc_log, ["GetSnapshot"])
                        self.assertEqual(snap1.run, "R-prep")
                        self.assertEqual(snap1.values["Engine"].values["engine.throttle"], 26.0)
                        self.assertEqual(snap1.values["Engine"].text("engine.mode"), "drive")
                        self.assertEqual(snap1.peers["Engine"].connection_id, 10)
                        self.assertEqual(
                            snap1.peers["Engine"].availability,
                            {"ecu.connected": "active", "engine.throttle": "active", "engine.mode": "active"},
                        )

                        # Case 2: Steady-state consecutive reads (explicit and peers=()) issue 0 ListPeers.
                        srv.clear_log()
                        for i in range(5):
                            s_all = c.snapshot()
                            self.assertEqual(set(s_all.values), {"Engine", "Dashboard"})
                            self.assertEqual(s_all.peers["Dashboard"].connection_id, 11)
                        self.assertEqual(srv.rpc_log, ["GetSnapshot"] * 5)
                        self.assertEqual(srv.count("ListPeers"), 0)

                        # values() also reuses the consolidated bound store with 0 ListPeers.
                        srv.clear_log()
                        vals = c.values("Engine", builtin=False)
                        self.assertEqual(srv.rpc_log, ["GetValues"])
                        self.assertIsNotNone(vals)
                        assert vals is not None
                        self.assertEqual(vals.values, {"engine.throttle": 77.5, "engine.mode": 1})
                        self.assertEqual(vals.text("engine.mode"), "drive")

    # ------------------------------------------------------------------
    # Case 3: Unresolved optional ECU first read (ListPeers before GetSnapshot), 2nd+ 0 ListPeers,
    #         and unexpected unbound peer on peers=() discard-and-reread (never post-hoc decode).
    # ------------------------------------------------------------------

    def test_03_optional_ecu_first_read_and_unexpected_peer_discard_reread(self) -> None:
        eng_peer = _peer_info("Engine", incarnation="e-1", connection_id=10)
        opt_peer = _peer_info(
            "Optional",
            incarnation="o-1",
            connection_id=22,
            schema=[_var("opt.temp", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT)],
        )
        late_opt_peer = _peer_info(
            "LateOpt",
            incarnation="lo-1",
            connection_id=33,
            schema=[_var("late.flag", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT)],
        )
        include_late = [False]
        snap_seq = [0]

        def watch_handler(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 10, "")]))
            yield pb.Update(peer=eng_peer)
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(time=_make_time(running=True, paused=True, now_ns=20_000_000, time_epoch=2))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        def list_peers_handler(req: Any, ctx: Any) -> Any:
            peers = [eng_peer, opt_peer]
            if include_late[0]:
                peers.append(late_opt_peer)
            return pb.ListPeersReply(peers=peers)

        def snapshot_handler(req: Any, ctx: Any) -> Any:
            snap_seq[0] += 1
            n = snap_seq[0]
            rows = {
                "Engine": pb.PeerValues(
                    peer="Engine",
                    incarnation="e-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(
                        time_ns=20_000_000,
                        sequence=n,
                        values=[pb.Value(b=True), pb.Value(d=10.0), pb.Value(i=0)],
                    ),
                ),
                "Optional": pb.PeerValues(
                    peer="Optional",
                    incarnation="o-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=20_000_000, sequence=n, values=[pb.Value(d=55.5)]),
                ),
                "LateOpt": pb.PeerValues(
                    peer="LateOpt",
                    incarnation="lo-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    # First GetSnapshot returns False (seq n); fresh GetSnapshot after binding returns True (seq n+1).
                    snapshot=pb.Snapshot(time_ns=20_000_000, sequence=n, values=[pb.Value(b=(n % 2 == 0))]),
                ),
            }
            if req.peers:
                names = list(req.peers)
            else:
                names = ["Engine", "Optional"] + (["LateOpt"] if include_late[0] else [])
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=20_000_000, time_epoch=2),
                consistent=True,
                settled=True,
                values=[rows[p] for p in names],
            )

        srv = self._start(
            run_id="R-opt",
            watch_handler=watch_handler,
            list_peers_handler=list_peers_handler,
            snapshot_handler=snapshot_handler,
        )
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="R-opt")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c:
                        srv.clear_log()
                        # First observation of unresolved Optional ECU: ListPeers strictly BEFORE GetSnapshot.
                        snap_opt1 = c.snapshot(["Optional"])
                        self.assertEqual(srv.rpc_log, ["ListPeers", "GetSnapshot"])
                        self.assertEqual(snap_opt1.values["Optional"].values["opt.temp"], 55.5)
                        self.assertEqual(snap_opt1.peers["Optional"].connection_id, 22)

                        # 2nd and 3rd reads of Optional issue 0 ListPeers.
                        srv.clear_log()
                        c.snapshot(["Optional"])
                        c.snapshot(["Optional"])
                        self.assertEqual(srv.rpc_log, ["GetSnapshot", "GetSnapshot"])

                        # Unexpected LateOpt appears when calling peers=(): must discard pre-fetched GetSnapshot,
                        # bind via ListPeers, and issue a FRESH GetSnapshot (returning the fresh sequence!).
                        include_late[0] = True
                        snap_seq[0] = 0  # 1st GetSnapshot -> seq=1 (False), 2nd fresh GetSnapshot -> seq=2 (True)
                        srv.clear_log()
                        snap_late = c.snapshot()
                        self.assertEqual(srv.rpc_log, ["GetSnapshot", "ListPeers", "GetSnapshot"])
                        self.assertEqual(snap_late.values["LateOpt"].sequence, 2)
                        self.assertIs(snap_late.values["LateOpt"].values["late.flag"], True)
                        self.assertEqual(snap_late.peers["LateOpt"].connection_id, 33)

                        # Subsequent peers=() call issues 0 ListPeers.
                        srv.clear_log()
                        c.snapshot()
                        self.assertEqual(srv.rpc_log, ["GetSnapshot"])

    # ------------------------------------------------------------------
    # Case 4: Concurrent first reads (same gen succeeds, conflicting gen rejected, no RPC under lock)
    # ------------------------------------------------------------------

    def test_04_concurrent_first_reads_same_vs_conflicting_generation_and_no_lock_during_rpc(self) -> None:
        # 4a. Same generation concurrent first reads succeed without holding _defs_lock during RPCs.
        # Probe only while both readers are in the same RPC. Otherwise the other
        # reader can legitimately hold the lock while preparing its request.
        def check_unlocked() -> None:
            self.assertFalse(same_control._defs_lock.locked())

        both_in_list = threading.Barrier(2, action=check_unlocked, timeout=scaled(5.0))
        both_in_snapshot = threading.Barrier(2, action=check_unlocked, timeout=scaled(5.0))

        def list_same(req: Any, ctx: Any) -> Any:
            both_in_list.wait()
            return pb.ListPeersReply(
                peers=[
                    _peer_info(
                        "Optional",
                        incarnation="o-1",
                        connection_id=50,
                        schema=[_var("v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
                    )
                ]
            )

        def snap_same(req: Any, ctx: Any) -> Any:
            both_in_snapshot.wait()
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Optional",
                        incarnation="o-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=42)]),
                    )
                ],
            )

        srv_same = self._start(run_id="R-c1", list_peers_handler=list_same, snapshot_handler=snap_same)
        # Fresh Control (not yet Pinged!) with concurrent first reads exercises both _check_lock and _defs_lock.
        with Control(srv_same.address, run="R-c1") as same_control:
            with futures.ThreadPoolExecutor(max_workers=2) as pool:
                f1 = pool.submit(same_control.snapshot, ["Optional"])
                f2 = pool.submit(same_control.snapshot, ["Optional"])
                s1, s2 = f1.result(timeout=scaled(5.0)), f2.result(timeout=scaled(5.0))
            self.assertEqual(srv_same.count("Ping"), 1)
            self.assertEqual(srv_same.count("ListPeers"), 2)
            self.assertEqual(srv_same.count("GetSnapshot"), 2)
            self.assertEqual(s1.values["Optional"].values["v"], 42)
            self.assertEqual(s2.values["Optional"].values["v"], 42)
            self.assertEqual(s1.peers["Optional"].connection_id, 50)
            self.assertEqual(s2.peers["Optional"].connection_id, 50)

        # 4b. Both ListPeers calls must be in flight before either reply. Assign
        # generations at the barrier, independently of client submission order.
        conflict_barrier = threading.Barrier(2, timeout=scaled(5.0))
        first_read_done = threading.Event()

        def list_conflict(req: Any, ctx: Any) -> Any:
            if conflict_barrier.wait() == 0:
                return pb.ListPeersReply(
                    peers=[
                        _peer_info(
                            "Optional",
                            incarnation="o-1",
                            connection_id=50,
                            schema=[_var("v1", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
                        )
                    ]
                )
            self.assertTrue(first_read_done.wait(scaled(5.0)), "read of connection 50 did not finish")
            return pb.ListPeersReply(
                peers=[
                    _peer_info(
                        "Optional",
                        incarnation="o-1",
                        connection_id=51,
                        schema=[_var("v2", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT)],
                    )
                ]
            )

        def snap_conflict(req: Any, ctx: Any) -> Any:
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Optional",
                        incarnation="o-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=7)]),
                    )
                ],
            )

        srv_conf = self._start(run_id="R-c2", list_peers_handler=list_conflict, snapshot_handler=snap_conflict)
        with Control(srv_conf.address, run="R-c2") as c:
            c.ping()

            with futures.ThreadPoolExecutor(max_workers=2) as pool:
                reads = [pool.submit(c.snapshot, ["Optional"]) for _ in range(2)]
                completed = futures.as_completed(reads, timeout=scaled(5.0))
                # Either caller can receive 50. Release 51 only after that read finishes.
                try:
                    first = next(completed).result()
                finally:
                    first_read_done.set()
                with self.assertRaises(ControlError) as changed:
                    next(completed).result()

            self.assertEqual(srv_conf.count("ListPeers"), 2)
            self.assertEqual(srv_conf.count("GetSnapshot"), 1)
            self.assertEqual(first.peers["Optional"].connection_id, 50)
            self.assertEqual(first.values["Optional"].values, {"v1": 7})
            self.assertEqual(changed.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(changed.exception.reason, "connection-changed")
            # Forward replacement 50 -> 51 persistently invalidated "Optional" (never mixed v2 into v1).
            self.assertIsInstance(c._bound_peers["Optional"], client_mod._InvalidatedPeer)
            srv_conf.clear_log()
            with self.assertRaises(ControlError) as after_err:
                c.snapshot(["Optional"])
            self.assertEqual(after_err.exception.reason, "connection-changed")
            self.assertEqual(srv_conf.rpc_log, [])

    # ------------------------------------------------------------------
    # Case 5: close() race during concurrent reads and subsequent calls
    # ------------------------------------------------------------------

    def test_05_close_race_during_concurrent_reads_and_subsequent_calls(self) -> None:
        in_snapshot = threading.Event()
        release_server = threading.Event()
        self.addCleanup(release_server.set)

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[_peer_info("Engine", incarnation="e-1", connection_id=1)])

        def slow_snapshot(req: Any, ctx: Any) -> Any:
            in_snapshot.set()
            done = threading.Event()
            ctx.add_callback(done.set)
            while not done.is_set() and not release_server.is_set():
                done.wait(0.05)
            return pb.GetSnapshotReply(time=_make_time(), consistent=True, settled=True)

        srv = self._start(run_id="R-close", list_peers_handler=list_peers, snapshot_handler=slow_snapshot)
        c = Control(srv.address, run="R-close", timeout=scaled(5.0))
        self.addCleanup(c.close)

        # Complete release check + binding first, then block inside GetSnapshot and race close().
        c.ping()
        c._resolve_and_bind_peers(["Engine"], deadline=None, label="setup")
        reader_exc: List[BaseException] = []

        def _reader() -> None:
            try:
                c.snapshot(["Engine"], timeout=scaled(5.0))
            except BaseException as exc:
                reader_exc.append(exc)

        t = threading.Thread(target=_reader, daemon=True)
        t.start()
        self.assertTrue(in_snapshot.wait(scaled(5.0)), "reader did not enter GetSnapshot")

        # Concurrent idempotent close() calls must not deadlock or raise.
        with futures.ThreadPoolExecutor(max_workers=3) as pool:
            futs = [pool.submit(c.close) for _ in range(3)]
            for f in futs:
                f.result(timeout=scaled(5.0))

        t.join(scaled(5.0))
        self.assertFalse(t.is_alive(), "reader deadlocked after close()")
        self.assertEqual(len(reader_exc), 1)
        self.assertIsInstance(reader_exc[0], ControlError)
        self.assertNotIsInstance(reader_exc[0], ValueError)
        assert isinstance(reader_exc[0], ControlError)
        self.assertEqual(reader_exc[0].code, grpc.StatusCode.CANCELLED)
        self.assertEqual(reader_exc[0].reason, "closed")

        # Also verify close() while another thread is blocked inside _check_release Ping never deadlocks.
        in_ping = threading.Event()
        release_ping = threading.Event()
        self.addCleanup(release_ping.set)

        def slow_ping(req: Any, ctx: Any) -> Any:
            in_ping.set()
            done = threading.Event()
            ctx.add_callback(done.set)
            while not done.is_set() and not release_ping.is_set():
                done.wait(0.05)
            return pb.PingReply(
                text=req.text,
                server_version="vehicle-sil control v1",
                vehicle_sil=vehicle_sil_control.__version__,
                run="R-close-ping",
            )

        srv_ping = self._start(run_id="R-close-ping", ping_handler=slow_ping)
        c_ping = Control(srv_ping.address, run="R-close-ping", timeout=scaled(5.0))
        self.addCleanup(c_ping.close)
        ping_exc: List[BaseException] = []

        def _ping_reader() -> None:
            try:
                c_ping.snapshot(["Engine"], timeout=scaled(5.0))
            except BaseException as exc:
                ping_exc.append(exc)

        tp = threading.Thread(target=_ping_reader, daemon=True)
        tp.start()
        self.assertTrue(in_ping.wait(scaled(5.0)), "reader did not enter Ping")
        c_ping.close()
        tp.join(scaled(5.0))
        self.assertFalse(tp.is_alive(), "reader deadlocked in Ping after close()")
        self.assertEqual(len(ping_exc), 1)
        self.assertIsInstance(ping_exc[0], ControlError)
        assert isinstance(ping_exc[0], ControlError)
        self.assertEqual(ping_exc[0].code, grpc.StatusCode.CANCELLED)
        self.assertEqual(ping_exc[0].reason, "closed")

        # Subsequent calls fail cleanly with ControlError (never raw ValueError) and issue 0 RPCs.
        srv.clear_log()
        for call in (
            lambda: c.snapshot(["Engine"]),
            lambda: c.values("Engine"),
            lambda: c.peers(),
            lambda: c.ping(),
            lambda: c.sim.time(),
            lambda: list(c.watch(timeout=1.0)),
        ):
            with self.assertRaises(ControlError) as ctx_err:
                call()
            self.assertEqual(ctx_err.exception.code, grpc.StatusCode.CANCELLED)
            self.assertEqual(ctx_err.exception.reason, "closed")
        self.assertEqual(srv.rpc_log, [])

    # ------------------------------------------------------------------
    # Case 6: Same-address successor Run rejection (run-changed)
    # ------------------------------------------------------------------

    def test_06_same_address_successor_run_rejected(self) -> None:
        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[_peer_info("Engine", incarnation="e-1", connection_id=1)])

        def snapshot(req: Any, ctx: Any) -> Any:
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="e-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(
                            time_ns=10_000_000,
                            sequence=1,
                            values=[pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=0)],
                        ),
                    )
                ],
            )

        srv = self._start(run_id="R-1", list_peers_handler=list_peers, snapshot_handler=snapshot)
        with Control(srv.address, run="R-1") as c:
            snap = c.snapshot(["Engine"])
            self.assertEqual(snap.run, "R-1")

            # Same address now serves successor Run "R-2".
            srv.run_id = "R-2"
            with self.assertRaises(ControlError) as snap_err:
                c.snapshot(["Engine"])
            self.assertEqual(snap_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(snap_err.exception.reason, "run-changed")

            with self.assertRaises(ControlError) as vals_err:
                c.values("Engine")
            self.assertEqual(vals_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(vals_err.exception.reason, "run-changed")

        # Fresh Control bound to old run R-1 is rejected at Ping before ListPeers/GetSnapshot.
        srv.clear_log()
        with Control(srv.address, run="R-1") as stale:
            with self.assertRaises(ControlError) as ping_err:
                stale.snapshot(["Engine"])
            self.assertEqual(ping_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(ping_err.exception.reason, "run-changed")
        self.assertEqual(srv.rpc_log, ["Ping"])

    # ------------------------------------------------------------------
    # Case 7: incarnation mismatch & connection_id mismatch rejection (no silent rebind)
    # ------------------------------------------------------------------

    def test_07_incarnation_and_connection_id_mismatch_no_silent_rebind(self) -> None:
        engine_conn = [10]
        snap_inc = ["e-1"]
        val_inc = ["e-1"]

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(
                peers=[
                    _peer_info("Engine", incarnation="e-1", connection_id=engine_conn[0]),
                    _peer_info(
                        "Optional",
                        incarnation="o-1",
                        connection_id=20,
                        schema=[_var("opt.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
                    ),
                ]
            )

        def snapshot(req: Any, ctx: Any) -> Any:
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation=snap_inc[0],
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(
                            time_ns=10_000_000,
                            sequence=1,
                            values=[pb.Value(b=True), pb.Value(d=10.0), pb.Value(i=0)],
                        ),
                    )
                ],
            )

        def get_values(req: Any, ctx: Any) -> Any:
            return pb.GetValuesReply(
                has_values=True,
                incarnation=val_inc[0],
                snapshot=pb.Snapshot(
                    time_ns=10_000_000,
                    sequence=1,
                    values=[pb.Value(b=True), pb.Value(d=10.0), pb.Value(i=0)],
                ),
            )

        srv = self._start(
            run_id="R-gen",
            list_peers_handler=list_peers,
            snapshot_handler=snapshot,
            values_handler=get_values,
        )
        # 7a. Incarnation mismatch in GetSnapshot -> raises incarnation-changed (0 ListPeers) and persists invalidation.
        with Control(srv.address, run="R-gen") as c:
            snap = c.snapshot(["Engine"])
            self.assertEqual(snap.peers["Engine"].connection_id, 10)

            srv.clear_log()
            snap_inc[0] = "e-2"
            with self.assertRaises(ControlError) as inc_err:
                c.snapshot(["Engine"])
            self.assertEqual(inc_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(inc_err.exception.reason, "incarnation-changed")
            self.assertEqual(srv.rpc_log, ["GetSnapshot"])
            self.assertIsInstance(c._bound_peers["Engine"], client_mod._InvalidatedPeer)

            # Subsequent read fails immediately with 0 RPCs (no silent rebind).
            srv.clear_log()
            snap_inc[0] = "e-1"
            with self.assertRaises(ControlError) as after_7a:
                c.snapshot(["Engine"])
            self.assertEqual(after_7a.exception.reason, "incarnation-changed")
            self.assertEqual(srv.rpc_log, [])

        # 7b. Incarnation mismatch in GetValues -> raises incarnation-changed (no 3-retry silent rebind) and persists invalidation.
        snap_inc[0] = "e-1"
        with Control(srv.address, run="R-gen") as c:
            c.snapshot(["Engine"])
            srv.clear_log()
            val_inc[0] = "e-2"
            with self.assertRaises(ControlError) as vinc_err:
                c.values("Engine")
            self.assertEqual(vinc_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(vinc_err.exception.reason, "incarnation-changed")
            self.assertEqual(srv.rpc_log, ["GetValues"])
            self.assertIsInstance(c._bound_peers["Engine"], client_mod._InvalidatedPeer)

            srv.clear_log()
            val_inc[0] = "e-1"
            with self.assertRaises(ControlError) as after_7b:
                c.values("Engine")
            self.assertEqual(after_7b.exception.reason, "incarnation-changed")
            self.assertEqual(srv.rpc_log, [])

        # 7c. Same-incarnation connection_id change detected on ListPeers -> raises connection-changed,
        #     persistently invalidates Engine, and never silently rebinds!
        snap_inc[0] = "e-1"
        val_inc[0] = "e-1"
        engine_conn[0] = 10
        with Control(srv.address, run="R-gen") as c:
            c.snapshot(["Engine"])
            engine_conn[0] = 11
            with self.assertRaises(ControlError) as conn_err:
                c.snapshot(["Optional"])
            self.assertEqual(conn_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(conn_err.exception.reason, "connection-changed")
            self.assertIsInstance(c._bound_peers["Engine"], client_mod._InvalidatedPeer)
            self.assertNotIn("Optional", c._bound_peers)

            # Follow-up reads on Engine fail closed with 0 RPCs (never returning stale conn=10).
            srv.clear_log()
            with self.assertRaises(ControlError) as after_7c_snap:
                c.snapshot(["Engine"])
            self.assertEqual(after_7c_snap.exception.reason, "connection-changed")
            with self.assertRaises(ControlError) as after_7c_val:
                c.values("Engine")
            self.assertEqual(after_7c_val.exception.reason, "connection-changed")
            self.assertEqual(srv.rpc_log, [])

    # ------------------------------------------------------------------
    # Cases 8 & 9: Wrong value type/unset/non-finite/length mismatch/target mismatch,
    #              including corrupt values hidden by builtin=False or CLI --var!
    # ------------------------------------------------------------------

    def test_08_09_strict_value_validation_including_hidden_builtin_and_cli_var(self) -> None:
        schema = [
            _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
            _var("peer.speed", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
            _var("engine.rpm", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, builtin=False),
            _var("engine.throttle", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT, builtin=False),
            _var(
                "engine.mode",
                vtype=pb.VALUE_TYPE_ENUM,
                causality=pb.CAUSALITY_INPUT,
                items=[("off", 0), ("drive", 1)],
                builtin=False,
            ),
        ]
        good_vals = [pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]
        current_vals: List[Any] = [list(good_vals)]
        current_reply_override: List[Optional[Callable[[Any], Any]]] = [None]

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(
                peers=[_peer_info("Engine", incarnation="e-1", connection_id=5, schema=schema)]
            )

        def snapshot(req: Any, ctx: Any) -> Any:
            if current_reply_override[0] is not None:
                return current_reply_override[0](req)
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="e-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=current_vals[0]),
                    )
                ],
            )

        def get_values(req: Any, ctx: Any) -> Any:
            return pb.GetValuesReply(
                has_values=True,
                incarnation="e-1",
                snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=current_vals[0]),
            )

        srv = self._start(
            run_id="R-val",
            list_peers_handler=list_peers,
            snapshot_handler=snapshot,
            values_handler=get_values,
        )

        bad_cases = [
            ("length_too_short", good_vals[:-1]),
            ("length_too_long", good_vals + [pb.Value(i=0)]),
            ("unset_bool_builtin", [pb.Value(), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]),
            ("wrong_oneof_bool_builtin", [pb.Value(i=1), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]),
            ("wrong_oneof_real_builtin", [pb.Value(b=True), pb.Value(i=1), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]),
            ("nan_real_builtin", [pb.Value(b=True), pb.Value(d=math.nan), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]),
            ("inf_real_app", [pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=math.inf), pb.Value(i=1)]),
            ("wrong_oneof_int_app", [pb.Value(b=True), pb.Value(d=1.0), pb.Value(d=1200.0), pb.Value(d=50.0), pb.Value(i=1)]),
            ("wrong_oneof_enum_app", [pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(b=True)]),
            ("unset_enum_app", [pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value()]),
        ]

        with Control(srv.address, run="R-val") as c:
            # Good baseline succeeds.
            self.assertEqual(c.snapshot(["Engine"], builtin=False).values["Engine"].values["engine.rpm"], 1200)

            for label, bad_seq in bad_cases:
                with self.subTest(case=label):
                    current_vals[0] = bad_seq
                    # Rejected even with builtin=False!
                    with self.assertRaises(ControlError) as s_err:
                        c.snapshot(["Engine"], builtin=False)
                    self.assertEqual(s_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(s_err.exception.reason, "invalid-snapshot")

                    with self.assertRaises(ControlError) as v_err:
                        c.values("Engine", builtin=False)
                    self.assertEqual(v_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(v_err.exception.reason, "invalid-snapshot")

            # Case 9: Corrupt hidden builtin value AND corrupt unselected app value still fail CLI `--var`!
            for label, bad_seq in (
                ("hidden_builtin", [pb.Value(i=999), pb.Value(d=1.0), pb.Value(i=1200), pb.Value(d=50.0), pb.Value(i=1)]),
                ("unselected_app", [pb.Value(b=True), pb.Value(d=1.0), pb.Value(b=False), pb.Value(d=50.0), pb.Value(i=1)]),
            ):
                with self.subTest(cli_hidden=label):
                    current_vals[0] = bad_seq
                    out_buf, err_buf = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                        rc = cli_main([
                            "--server", srv.address, "--run", "R-val",
                            "snapshot", "Engine", "--no-builtin", "--var", "engine.throttle", "--json",
                        ])
                    self.assertEqual(rc, 1)
                    self.assertEqual(out_buf.getvalue(), "")
                    self.assertIn("FAILED_PRECONDITION", err_buf.getvalue())

            # Target peer anomalies: empty name, duplicate peer, missing peer, unexpected extra peer.
            current_vals[0] = list(good_vals)
            for label, rows in (
                ("empty_peer_name", [pb.PeerValues(peer="", connected=False)]),
                (
                    "duplicate_peer",
                    [
                        pb.PeerValues(peer="Engine", incarnation="e-1", connected=True, virtual_time=True),
                        pb.PeerValues(peer="Engine", incarnation="e-1", connected=True, virtual_time=True),
                    ],
                ),
                ("missing_requested_peer", []),
                (
                    "unexpected_extra_peer",
                    [
                        pb.PeerValues(peer="Engine", incarnation="e-1", connected=True, virtual_time=True),
                        pb.PeerValues(peer="Extra", incarnation="", connected=False, virtual_time=False),
                    ],
                ),
            ):
                with self.subTest(target_case=label):
                    current_reply_override[0] = lambda req, r=rows: pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=10_000_000),
                        consistent=True,
                        settled=True,
                        values=r,
                    )
                    with self.assertRaises(ControlError) as t_err:
                        c.snapshot(["Engine"])
                    self.assertEqual(t_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(t_err.exception.reason, "invalid-snapshot")

    # ------------------------------------------------------------------
    # Case 10: Availability contract (undeclared -> active, explicit inactive doesn't block writes,
    #          missing/wrong-length/invalid enum error, disconnected -> {})
    # ------------------------------------------------------------------

    def test_10_availability_contract_and_writes_allowed_when_inactive(self) -> None:
        undeclared_peer = _peer_info(
            "Plain",
            incarnation="p-1",
            connection_id=1,
            schema=[
                _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
                _var("plain.x", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_INPUT),
            ],
        )
        declared_peer = _peer_info(
            "Aux",
            incarnation="a-1",
            connection_id=2,
            schema=[
                _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
                _var(
                    "aux.valve",
                    vtype=pb.VALUE_TYPE_REAL,
                    causality=pb.CAUSALITY_INPUT,
                    availability=pb.AVAILABILITY_UNKNOWN,
                ),
                _var(
                    "aux.temp",
                    vtype=pb.VALUE_TYPE_REAL,
                    causality=pb.CAUSALITY_OUTPUT,
                    availability=pb.AVAILABILITY_INACTIVE,
                ),
            ],
        )
        disc_peer = _peer_info(
            "Disc",
            incarnation="d-1",
            connection_id=3,
            connected=False,
            schema=[_var("disc.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        aux_avail = [pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_INACTIVE, pb.AVAILABILITY_UNKNOWN]
        plain_avail: List[int] = []
        disc_connected = [False]
        disc_include_snap = [False]
        disc_avail: List[int] = []

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[undeclared_peer, declared_peer, disc_peer])

        def snapshot(req: Any, ctx: Any) -> Any:
            rows = {
                "Plain": pb.PeerValues(
                    peer="Plain",
                    incarnation="p-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    availability=list(plain_avail),
                    snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(b=True), pb.Value(i=5)]),
                ),
                "Aux": pb.PeerValues(
                    peer="Aux",
                    incarnation="a-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    availability=list(aux_avail),
                    snapshot=pb.Snapshot(
                        time_ns=10_000_000,
                        sequence=1,
                        values=[pb.Value(b=True), pb.Value(d=12.5), pb.Value(d=80.0)],
                    ),
                ),
                "Disc": pb.PeerValues(
                    peer="Disc",
                    incarnation="d-1",
                    connected=disc_connected[0],
                    virtual_time=True,
                    settled=True,
                    availability=list(disc_avail),
                    **(
                        {"snapshot": pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=1)])}
                        if disc_include_snap[0]
                        else {}
                    ),
                ),
            }
            names = list(req.peers) if req.peers else ["Plain", "Aux", "Disc"]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[rows[n] for n in names],
            )

        srv = self._start(run_id="R-av", list_peers_handler=list_peers, snapshot_handler=snapshot)
        with Control(srv.address, run="R-av") as c:
            # Variable.availability parsed on peers().
            peers_by_name = {p.participant: p for p in c.peers()}
            self.assertEqual([v.availability for v in peers_by_name["Plain"].schema], [None, None])
            self.assertEqual([v.availability for v in peers_by_name["Aux"].schema], [None, "unknown", "inactive"])

            # Undeclared -> all active; explicit inactive/unknown preserved; disconnected -> {}.
            snap = c.snapshot(["Plain", "Aux", "Disc"])
            self.assertEqual(snap.peers["Plain"].availability, {"ecu.connected": "active", "plain.x": "active"})
            self.assertEqual(
                snap.peers["Aux"].availability,
                {"ecu.connected": "active", "aux.valve": "inactive", "aux.temp": "unknown"},
            )
            self.assertEqual(snap.peers["Disc"].availability, {})
            self.assertIsNone(snap.peers["Disc"].values)
            self.assertNotIn("Disc", snap.values)

            # builtin=False filters availability consistently after full validation.
            snap_nb = c.snapshot(["Plain", "Aux"], builtin=False)
            self.assertEqual(snap_nb.peers["Plain"].availability, {"plain.x": "active"})
            self.assertEqual(snap_nb.peers["Aux"].availability, {"aux.valve": "inactive", "aux.temp": "unknown"})

            # Inactive variable NEVER blocks writes!
            seq = c.low.submit_write({"Aux": {"aux.valve": 99.0}})
            self.assertEqual(seq, 1)
            self.assertEqual(len(srv.write_requests), 1)

            # Declared availability with missing (empty) wire array -> diagnostic ControlError!
            aux_avail[:] = []
            with self.assertRaises(ControlError) as miss_err:
                c.snapshot(["Aux"])
            self.assertEqual(miss_err.exception.reason, "invalid-snapshot")

            # Declared availability with wrong length -> diagnostic ControlError!
            aux_avail[:] = [pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_INACTIVE]
            with self.assertRaises(ControlError) as len_err:
                c.snapshot(["Aux"])
            self.assertEqual(len_err.exception.reason, "invalid-snapshot")

            # Invalid availability enum inside hidden builtin=True slot -> STILL rejected with builtin=False!
            aux_avail[:] = [pb.AVAILABILITY_UNSPECIFIED, pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_ACTIVE]
            with self.assertRaises(ControlError) as enum_err:
                c.snapshot(["Aux"], builtin=False)
            self.assertEqual(enum_err.exception.reason, "invalid-snapshot")

            # Non-ACTIVE state on non-reporting variable (ecu.connected has availability=None) -> STILL rejected!
            for bad_non_rep in (pb.AVAILABILITY_INACTIVE, pb.AVAILABILITY_UNKNOWN):
                aux_avail[:] = [bad_non_rep, pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_ACTIVE]
                with self.assertRaises(ControlError) as nr_err:
                    c.snapshot(["Aux"], builtin=False)
                self.assertEqual(nr_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(nr_err.exception.reason, "invalid-snapshot")
            aux_avail[:] = [pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_INACTIVE, pb.AVAILABILITY_UNKNOWN]

            # Undeclared peer with non-empty wire availability (wrong-length OR equal-length) -> diagnostic ControlError!
            for bad_plain in (
                [pb.AVAILABILITY_ACTIVE],
                [pb.AVAILABILITY_INACTIVE, pb.AVAILABILITY_UNKNOWN],
                [pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_ACTIVE],
            ):
                plain_avail[:] = bad_plain
                with self.assertRaises(ControlError) as plen_err:
                    c.snapshot(["Plain"])
                self.assertEqual(plen_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(plen_err.exception.reason, "invalid-snapshot")
            plain_avail[:] = []

            # Disconnected peer carrying snapshot or availability -> rejected!
            disc_include_snap[0] = True
            with self.assertRaises(ControlError) as ds_err:
                c.snapshot(["Disc"])
            self.assertEqual(ds_err.exception.reason, "invalid-snapshot")
            disc_include_snap[0] = False

            disc_avail[:] = [pb.AVAILABILITY_ACTIVE]
            with self.assertRaises(ControlError) as da_err:
                c.snapshot(["Disc"])
            self.assertEqual(da_err.exception.reason, "invalid-snapshot")
            disc_avail[:] = []

        # Invalid VariableInfo.availability enum in ListPeers is rejected during binding.
        bad_schema_peer = _peer_info(
            "BadAvail",
            incarnation="ba-1",
            connection_id=9,
            schema=[_var("bad.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, availability=99)],
        )
        srv_bad_av = self._start(
            run_id="R-bad-av",
            list_peers_handler=lambda req, ctx: pb.ListPeersReply(peers=[bad_schema_peer]),
        )
        with Control(srv_bad_av.address, run="R-bad-av") as c_bad:
            with self.assertRaises(ControlError) as bad_av_err:
                c_bad.snapshot(["BadAvail"])
            self.assertEqual(bad_av_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(bad_av_err.exception.reason, "invalid-peer")

    # ------------------------------------------------------------------
    # Case 11: Zero samples vs zero declared variables (schema == ()) vs unbound definition
    # ------------------------------------------------------------------

    def test_11_zero_samples_vs_zero_declared_variables_vs_unbound(self) -> None:
        unsampled_peer = _peer_info(
            "Unsampled",
            incarnation="u-1",
            connection_id=1,
            schema=[_var("u.sig", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        zero_vars_peer = _peer_info("ZeroVars", incarnation="z-1", connection_id=2, schema=[])
        zero_vars_sampled = [False]
        zero_vars_corrupt = [False]
        ghost_mode = [False]

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[unsampled_peer, zero_vars_peer])

        def snapshot(req: Any, ctx: Any) -> Any:
            if ghost_mode[0]:
                return pb.GetSnapshotReply(
                    time=_make_time(running=True, paused=True, now_ns=10_000_000),
                    consistent=True,
                    settled=True,
                    values=[
                        pb.PeerValues(
                            peer="Ghost",
                            incarnation="g-1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[]),
                        )
                    ],
                )
            rows = {
                "Unsampled": pb.PeerValues(
                    peer="Unsampled",
                    incarnation="u-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                ),
                "ZeroVars": pb.PeerValues(
                    peer="ZeroVars",
                    incarnation="z-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    **(
                        {
                            "snapshot": pb.Snapshot(
                                time_ns=10_000_000,
                                sequence=1,
                                values=[pb.Value(i=0)] if zero_vars_corrupt[0] else [],
                            )
                        }
                        if zero_vars_sampled[0]
                        else {}
                    ),
                ),
            }
            names = list(req.peers) if req.peers else ["Unsampled", "ZeroVars"]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[rows[n] for n in names],
            )

        srv = self._start(run_id="R-zero", list_peers_handler=list_peers, snapshot_handler=snapshot)
        with Control(srv.address, run="R-zero") as c:
            # 11a. Zero samples: never fabricates 0; omitted from values, present in peers with availability.
            snap = c.snapshot(["Unsampled", "ZeroVars"])
            self.assertNotIn("Unsampled", snap.values)
            self.assertIsNone(snap.peers["Unsampled"].values)
            self.assertTrue(snap.peers["Unsampled"].connected)
            self.assertEqual(snap.peers["Unsampled"].connection_id, 1)
            self.assertEqual(snap.peers["Unsampled"].availability, {"u.sig": "active"})

            # 11b. Zero declared variables (schema == ()): unsampled vs sampled empty dict vs corrupt non-empty.
            self.assertNotIn("ZeroVars", snap.values)
            self.assertEqual(snap.peers["ZeroVars"].availability, {})
            self.assertEqual(snap.peers["ZeroVars"].connection_id, 2)

            zero_vars_sampled[0] = True
            snap_z = c.snapshot(["ZeroVars"])
            self.assertIn("ZeroVars", snap_z.values)
            self.assertEqual(snap_z.values["ZeroVars"].values, {})
            self.assertEqual(snap_z.values["ZeroVars"].sequence, 1)
            self.assertEqual(snap_z.peers["ZeroVars"].availability, {})

            zero_vars_corrupt[0] = True
            with self.assertRaises(ControlError) as z_err:
                c.snapshot(["ZeroVars"])
            self.assertEqual(z_err.exception.reason, "invalid-snapshot")
            zero_vars_corrupt[0] = False

            # 11c. Unbound definition (agent evidence in GetSnapshot, missing from ListPeers) -> unbound-peer!
            ghost_mode[0] = True
            with self.assertRaises(ControlError) as g_err:
                c.snapshot(["Ghost"])
            self.assertEqual(g_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(g_err.exception.reason, "unbound-peer")

    # ------------------------------------------------------------------
    # Cases 12, 13, 14: 30ms paused / 20ms ECU sample / settled=True,
    #                   immediate vs settle=True + single monotonic deadline,
    #                   and SDK <-> CLI --json snapshot parity (0 extra ListPeers!)
    # ------------------------------------------------------------------

    def test_12_13_14_time_contract_deadline_and_sdk_cli_parity(self) -> None:
        hyd_peer = _peer_info(
            "Hyd",
            incarnation="s1",
            connection_id=18,
            step_ns=20_000_000,
            sample_period_ns=20_000_000,
            schema=[
                _var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
                _var("pressure", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT),
                _var(
                    "valve",
                    vtype=pb.VALUE_TYPE_ENUM,
                    causality=pb.CAUSALITY_INPUT,
                    items=[("closed", 0), ("open", 1)],
                    availability=pb.AVAILABILITY_ACTIVE,
                ),
            ],
        )
        idle_peer = _peer_info(
            "Idle",
            incarnation="i1",
            connection_id=19,
            schema=[_var("idle.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        disc_peer = _peer_info(
            "Offline",
            incarnation="off1",
            connection_id=20,
            connected=False,
            schema=[_var("off.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        clock_now = [1000.0]
        ping_advance = [0.0]
        list_advance = [0.0]

        class _FakeClock:
            @staticmethod
            def monotonic() -> float:
                return clock_now[0]

        def ping_h(req: Any, ctx: Any) -> Any:
            clock_now[0] += ping_advance[0]
            return pb.PingReply(
                text=req.text,
                server_version="vehicle-sil control v1",
                vehicle_sil=vehicle_sil_control.__version__,
                run="R17",
            )

        def list_peers(req: Any, ctx: Any) -> Any:
            clock_now[0] += list_advance[0]
            return pb.ListPeersReply(peers=[hyd_peer, idle_peer, disc_peer])

        def snapshot(req: Any, ctx: Any) -> Any:
            rows = {
                "Hyd": pb.PeerValues(
                    peer="Hyd",
                    incarnation="s1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    availability=[pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_ACTIVE, pb.AVAILABILITY_INACTIVE],
                    snapshot=pb.Snapshot(
                        time_ns=20_000_000,
                        sequence=3,
                        values=[pb.Value(b=True), pb.Value(i=100), pb.Value(i=1)],
                    ),
                ),
                "Idle": pb.PeerValues(
                    peer="Idle",
                    incarnation="i1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                ),
                "Offline": pb.PeerValues(
                    peer="Offline",
                    incarnation="off1",
                    connected=False,
                    virtual_time=True,
                    settled=True,
                ),
            }
            names = list(req.peers) if req.peers else ["Hyd", "Idle", "Offline"]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=30_000_000, time_epoch=8),
                consistent=True,
                settled=True,
                values=[rows[n] for n in names],
            )

        srv = self._start(
            run_id="R17",
            ping_handler=ping_h,
            list_peers_handler=list_peers,
            snapshot_handler=snapshot,
        )

        # Case 12 & 13: SDK immediate vs settle=True + 30ms paused / 20ms sample fidelity + zero-sleep fake clock.
        with mock.patch.object(client_mod, "_time_mod", _FakeClock()):
            with Control(srv.address, run="R17") as c:
                snap_imm = c.snapshot(["Hyd", "Idle", "Offline"])
                self.assertEqual(srv.snapshot_requests[-1][1], 0)
                self.assertEqual(snap_imm.run, "R17")
                self.assertEqual(snap_imm.time.now, ms(30))
                self.assertEqual(snap_imm.time.time_epoch, 8)
                self.assertTrue(snap_imm.consistent and snap_imm.settled)
                # Sample timestamp stays 20 ms — NEVER conflated with paused time 30 ms!
                self.assertEqual(snap_imm.values["Hyd"].time, ms(20))
                self.assertEqual(snap_imm.values["Hyd"].sequence, 3)
                self.assertEqual(snap_imm.values["Hyd"].values["pressure"], 100)
                self.assertEqual(snap_imm.values["Hyd"].text("valve"), "open")
                self.assertEqual(snap_imm.peers["Hyd"].connection_id, 18)
                self.assertEqual(
                    snap_imm.peers["Hyd"].availability,
                    {"ecu.connected": "active", "pressure": "active", "valve": "inactive"},
                )
                self.assertNotIn("Idle", snap_imm.values)
                self.assertIsNone(snap_imm.peers["Idle"].values)
                self.assertEqual(snap_imm.peers["Idle"].availability, {"idle.v": "active"})
                self.assertNotIn("Offline", snap_imm.values)
                self.assertEqual(snap_imm.peers["Offline"].availability, {})

                # settle=True sends exact settle_timeout_ms and NO +5.0 gRPC timeout inflation!
                srv.clear_log()
                seen_timeouts_1: List[Optional[float]] = []
                orig_snap_1 = c._stub.GetSnapshot
                c._stub.GetSnapshot = lambda req, **kw: (seen_timeouts_1.append(kw.get("timeout")), orig_snap_1(req, **kw))[1]
                try:
                    c.snapshot(["Hyd"], settle=True, timeout=12.0)
                finally:
                    c._stub.GetSnapshot = orig_snap_1
                _, settle_ms, grpc_rem = srv.snapshot_requests[-1]
                self.assertEqual(settle_ms, 12000)
                self.assertEqual(seen_timeouts_1, [12.0])
                # Allow gRPC HTTP/2 timeout header rounding (~100 ms) while still rejecting +5 s inflation.
                self.assertLess(grpc_rem, 13.5)

            # Case 13 (deadline propagation): Ping (+3.0 s) + ListPeers (+3.0 s) reduce remaining budget for GetSnapshot.
            ping_advance[0] = 3.0
            list_advance[0] = 3.0
            srv.clear_log()
            with Control(srv.address, run="R17") as c_budget:
                seen_timeouts_2: List[Optional[float]] = []
                orig_snap_2 = c_budget._stub.GetSnapshot
                c_budget._stub.GetSnapshot = lambda req, **kw: (
                    seen_timeouts_2.append(kw.get("timeout")),
                    orig_snap_2(req, **kw),
                )[1]
                try:
                    c_budget.snapshot(["Hyd"], settle=True, timeout=10.0)
                finally:
                    c_budget._stub.GetSnapshot = orig_snap_2
                _, settle_ms, grpc_rem = srv.snapshot_requests[-1]
                # Exactly 6.0 s elapsed on fake monotonic clock -> 4.0 s left (not fresh 10.0 s or 15.0 s).
                self.assertEqual(settle_ms, 4000)
                self.assertEqual(seen_timeouts_2, [4.0])
                self.assertLess(grpc_rem, 5.5)

            # Exhausted deadline in Ping + ListPeers raises DEADLINE_EXCEEDED without calling GetSnapshot.
            srv.clear_log()
            with Control(srv.address, run="R17") as c_expired:
                with self.assertRaises(ControlError) as exp_err:
                    c_expired.snapshot(["Hyd"], settle=True, timeout=5.0)
                self.assertEqual(exp_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            self.assertEqual(srv.count("GetSnapshot"), 0)

            ping_advance[0] = 0.0
            list_advance[0] = 0.0

        # Case 14: CLI --json snapshot parity with SDK + --var validation with 0 extra ListPeers!
        srv.clear_log()
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            rc = cli_main([
                "--server", srv.address, "--run", "R17", "--json",
                "snapshot", "Hyd", "Idle", "Offline", "--var", "pressure", "--var", "valve",
            ])
        self.assertEqual(rc, 0, err_buf.getvalue())
        # Exactly 1 Ping + 1 ListPeers (pre-binding) + 1 GetSnapshot — ZERO post-snapshot c.peers() RPC!
        self.assertEqual(srv.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])
        self.assertEqual(srv.snapshot_requests[-1][1], 0)  # immediate by default

        doc = json.loads(out_buf.getvalue())
        self.assertEqual(doc["run"], "R17")
        self.assertEqual(doc["time"]["now_ns"], 30_000_000)
        self.assertEqual(doc["time"]["time_epoch"], 8)
        self.assertTrue(doc["time"]["paused"])
        self.assertTrue(doc["consistent"])
        self.assertTrue(doc["settled"])
        self.assertEqual(
            doc["values"]["Hyd"],
            {
                "peer": "Hyd",
                "incarnation": "s1",
                "time_ns": 20_000_000,
                "time_ms": 20.0,
                "sequence": 3,
                "values": {"pressure": 100, "valve": 1},
                "text": {"valve": "open"},
            },
        )
        self.assertNotIn("Idle", doc["values"])
        self.assertNotIn("Offline", doc["values"])
        self.assertEqual(
            doc["peers"]["Hyd"],
            {
                "connected": True,
                "incarnation": "s1",
                "connection_id": 18,
                "virtual_time": True,
                "settled": True,
                "sample_ns": 20_000_000,
                "sequence": 3,
                "availability": {"pressure": "active", "valve": "inactive"},
            },
        )
        self.assertEqual(
            doc["peers"]["Idle"],
            {
                "connected": True,
                "incarnation": "i1",
                "connection_id": 19,
                "virtual_time": True,
                "settled": True,
                "sample_ns": None,
                "sequence": None,
                "availability": {},
            },
        )
        self.assertEqual(
            doc["peers"]["Offline"],
            {
                "connected": False,
                "incarnation": "off1",
                "connection_id": 20,
                "virtual_time": True,
                "settled": True,
                "sample_ns": None,
                "sequence": None,
                "availability": {},
            },
        )

        # CLI --settle sends settle_timeout_ms > 0.
        srv.clear_log()
        out_s, err_s = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_s), contextlib.redirect_stderr(err_s):
            rc_s = cli_main(["--server", srv.address, "--run", "R17", "snapshot", "Hyd", "--settle", "--json"])
        self.assertEqual(rc_s, 0, err_s.getvalue())
        self.assertEqual(srv.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])
        self.assertGreater(srv.snapshot_requests[-1][1], 0)

        # CLI --var validation for disconnected/unsampled/builtin vars uses zero extra ListPeers and rejects unknown vars.
        srv.clear_log()
        out_u, err_u = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_u), contextlib.redirect_stderr(err_u):
            rc_u = cli_main([
                "--server", srv.address, "--run", "R17",
                "snapshot", "Hyd", "--no-builtin", "--var", "ecu.connected", "--json",
            ])
        self.assertEqual(rc_u, 0, err_u.getvalue())
        self.assertEqual(srv.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])
        self.assertEqual(json.loads(out_u.getvalue())["values"]["Hyd"]["values"], {})

        srv.clear_log()
        out_bad, err_bad = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_bad), contextlib.redirect_stderr(err_bad):
            rc_bad = cli_main(["--server", srv.address, "--run", "R17", "snapshot", "Hyd", "--var", "no.such"])
        self.assertEqual(rc_bad, 2)
        self.assertIn("unknown variable", err_bad.getvalue())
        self.assertEqual(srv.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])

        # Owner Decision ④ (A5): Control(address) without --run pins PingReply.run on the single
        # initial Ping and attaches vehicle-sil-run on ListPeers/GetSnapshot, so snap.run == "R17"
        # (pre-A5 behavior returned "run": null without pinning).
        srv.clear_log()
        out_ub, err_ub = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_ub), contextlib.redirect_stderr(err_ub):
            rc_ub = cli_main(["--server", srv.address, "--json", "snapshot", "Hyd"])
        self.assertEqual(rc_ub, 0, err_ub.getvalue())
        self.assertEqual(json.loads(out_ub.getvalue())["run"], "R17")

    # ------------------------------------------------------------------
    # Case 15 (Owner Decision ④): Control(address) without explicit run
    #          pins PingReply.run on its single initial Ping, reports Snapshot.run == pinned run,
    #          and rejects subsequent same-address run switches with run-changed (no re-selection).
    #          (Pre-A5 behavior left Control unbound with Snapshot.run is None across run switches.)
    # ------------------------------------------------------------------

    def test_15_auto_pinned_control_pins_run_and_rejects_run_switch(self) -> None:
        eng_r1 = _peer_info("Engine", incarnation="e-r1", connection_id=1)
        eng_r2 = _peer_info("Engine", incarnation="e-r2", connection_id=1)
        active_peer = [eng_r1]

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[active_peer[0]])

        def snapshot(req: Any, ctx: Any) -> Any:
            p = active_peer[0]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation=p.incarnation,
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(
                            time_ns=10_000_000,
                            sequence=1,
                            values=[pb.Value(b=True), pb.Value(d=5.0), pb.Value(i=0)],
                        ),
                    )
                ],
            )

        srv = self._start(
            run_id="R-1",
            require_run_match=True,
            list_peers_handler=list_peers,
            snapshot_handler=snapshot,
        )

        # Control(address) pins R-1 on first call; after server switches to R-2, it keeps sending R-1
        # and is refused with run-changed instead of re-selecting R-2.
        with Control(srv.address) as c:
            self.assertIsNone(c.run)
            snap1 = c.snapshot(["Engine"])
            self.assertEqual(c.run, "R-1")
            self.assertEqual(snap1.run, "R-1")
            self.assertEqual(snap1.values["Engine"].incarnation, "e-r1")

            srv.run_id = "R-2"
            active_peer[0] = eng_r2
            with self.assertRaises(ControlError) as switched:
                c.snapshot(["Engine"])
            self.assertEqual(switched.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(switched.exception.reason, "run-changed")
            self.assertEqual(c.run, "R-1")
            self.assertEqual(c.current_run(), "R-2")

        # A fresh Control(address) pins R-2 cleanly.
        with Control(srv.address) as c2:
            snap2 = c2.snapshot(["Engine"])
            self.assertEqual(c2.run, "R-2")
            self.assertEqual(snap2.run, "R-2")
            self.assertEqual(snap2.values["Engine"].incarnation, "e-r2")

    # ------------------------------------------------------------------
    # Case 16: Staggered late-joining optional ECUs (explicit & peers=() modes),
    #          _checked_no_agent eviction, and deduplicated wire peers
    # ------------------------------------------------------------------

    def test_16_staggered_late_joining_optional_ecus_and_deduplicated_peers(self) -> None:
        eng_peer = _peer_info("Engine", incarnation="e-1", connection_id=10)
        opt_peer = _peer_info(
            "Opt",
            incarnation="o-1",
            connection_id=20,
            schema=[_var("opt.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        opt1_peer = _peer_info(
            "Opt1",
            incarnation="o1-1",
            connection_id=21,
            schema=[_var("opt1.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        opt2_peer = _peer_info(
            "Opt2",
            incarnation="o2-1",
            connection_id=22,
            schema=[_var("opt2.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        # (a) Explicit snapshot(["Opt"]) before-join -> negative cached -> after-join recovery + deduplicated wire peers.
        opt_joined = [False]
        seq_a = [0]

        def list_a(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[opt_peer] if opt_joined[0] else [])

        def snap_a(req: Any, ctx: Any) -> Any:
            seq_a[0] += 1
            if opt_joined[0]:
                row = pb.PeerValues(
                    peer="Opt",
                    incarnation="o-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=10_000_000, sequence=seq_a[0], values=[pb.Value(i=42)]),
                )
            else:
                row = pb.PeerValues(peer="Opt", connected=False, settled=True)
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[row],
            )

        srv_a = self._start(run_id="R-opt-a", list_peers_handler=list_a, snapshot_handler=snap_a)
        with Control(srv_a.address, run="R-opt-a") as c_a:
            # First read while absent: ListPeers caches "Opt" in _checked_no_agent.
            s0 = c_a.snapshot(["Opt", "Opt"])
            self.assertEqual(srv_a.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])
            self.assertEqual(srv_a.snapshot_requests[-1][0], ["Opt"])  # deduplicated on wire!
            self.assertNotIn("Opt", s0.values)
            self.assertFalse(s0.peers["Opt"].connected)

            # Second read while absent: 0 ListPeers due to _checked_no_agent.
            srv_a.clear_log()
            c_a.snapshot(["Opt"])
            self.assertEqual(srv_a.rpc_log, ["GetSnapshot"])

            # Opt joins: attempt 0 sees connected agent -> discards reply -> ListPeers binds + evicts _checked_no_agent -> fresh GetSnapshot.
            opt_joined[0] = True
            seq_a[0] = 0
            srv_a.clear_log()
            s1 = c_a.snapshot(["Opt"])
            self.assertEqual(srv_a.rpc_log, ["GetSnapshot", "ListPeers", "GetSnapshot"])
            self.assertEqual(s1.values["Opt"].sequence, 2)
            self.assertEqual(s1.values["Opt"].values["opt.v"], 42)
            self.assertEqual(s1.peers["Opt"].connection_id, 20)

            # Steady-state read: 0 ListPeers.
            srv_a.clear_log()
            c_a.snapshot(["Opt"])
            self.assertEqual(srv_a.rpc_log, ["GetSnapshot"])

        # (b) Staggered ["Opt1", "Opt2"] join in peers=() mode on a prepared Control.
        opt1_joined_b = [False]
        opt2_joined_b = [False]

        def watch_b(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 10, "")]))
            yield pb.Update(peer=eng_peer)
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(time=_make_time(running=True, paused=True, now_ns=10_000_000, time_epoch=1))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        def list_b(req: Any, ctx: Any) -> Any:
            # Opt2 joins right before ListPeers runs!
            opt2_joined_b[0] = True
            return pb.ListPeersReply(peers=[eng_peer, opt1_peer, opt2_peer])

        def snap_b(req: Any, ctx: Any) -> Any:
            rows = [
                pb.PeerValues(
                    peer="Engine",
                    incarnation="e-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(
                        time_ns=10_000_000,
                        sequence=1,
                        values=[pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=0)],
                    ),
                )
            ]
            if opt1_joined_b[0]:
                rows.append(
                    pb.PeerValues(
                        peer="Opt1",
                        incarnation="o1-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=11)]),
                    )
                )
            if opt2_joined_b[0]:
                rows.append(
                    pb.PeerValues(
                        peer="Opt2",
                        incarnation="o2-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=22)]),
                    )
                )
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000, time_epoch=1),
                consistent=True,
                settled=True,
                values=rows,
            )

        srv_b = self._start(
            run_id="R-stag-all",
            watch_handler=watch_b,
            list_peers_handler=list_b,
            snapshot_handler=snap_b,
        )
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_b.address, run_id="R-stag-all")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c_b:
                        opt1_joined_b[0] = True
                        srv_b.clear_log()
                        snap = c_b.snapshot()
                        # Attempt 0 saw Opt1, ListPeers bound BOTH Opt1 and Opt2, Attempt 1 succeeded!
                        self.assertEqual(srv_b.rpc_log, ["GetSnapshot", "ListPeers", "GetSnapshot"])
                        self.assertEqual(snap.values["Opt1"].values["opt1.v"], 11)
                        self.assertEqual(snap.values["Opt2"].values["opt2.v"], 22)
                        self.assertEqual(snap.peers["Opt1"].connection_id, 21)
                        self.assertEqual(snap.peers["Opt2"].connection_id, 22)

                        srv_b.clear_log()
                        c_b.snapshot()
                        self.assertEqual(srv_b.rpc_log, ["GetSnapshot"])

        # (c) Staggered ["Opt1", "Opt2"] join in explicit peers=["Opt1", "Opt2"] mode after negative caching.
        opt1_joined_c = [False]
        opt2_joined_c = [False]
        list_calls_c = [0]

        def list_c(req: Any, ctx: Any) -> Any:
            list_calls_c[0] += 1
            if list_calls_c[0] == 1:
                return pb.ListPeersReply(peers=[])
            # On retry ListPeers, Opt2 has also joined!
            opt2_joined_c[0] = True
            return pb.ListPeersReply(peers=[opt1_peer, opt2_peer])

        def snap_c(req: Any, ctx: Any) -> Any:
            rows = []
            for name in req.peers:
                if name == "Opt1" and opt1_joined_c[0]:
                    rows.append(
                        pb.PeerValues(
                            peer="Opt1",
                            incarnation="o1-1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=101)]),
                        )
                    )
                elif name == "Opt2" and opt2_joined_c[0]:
                    rows.append(
                        pb.PeerValues(
                            peer="Opt2",
                            incarnation="o2-1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=202)]),
                        )
                    )
                else:
                    rows.append(pb.PeerValues(peer=name, connected=False, settled=True))
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=rows,
            )

        srv_c = self._start(run_id="R-stag-exp", list_peers_handler=list_c, snapshot_handler=snap_c)
        with Control(srv_c.address, run="R-stag-exp") as c_c:
            # Initial read caches both Opt1 and Opt2 in _checked_no_agent.
            s0 = c_c.snapshot(["Opt1", "Opt2"])
            self.assertEqual(srv_c.rpc_log, ["Ping", "ListPeers", "GetSnapshot"])
            self.assertEqual(s0.values, {})

            # Opt1 joins before attempt 0; Opt2 joins before retry ListPeers -> both bound together!
            opt1_joined_c[0] = True
            srv_c.clear_log()
            s1 = c_c.snapshot(["Opt1", "Opt2"])
            self.assertEqual(srv_c.rpc_log, ["GetSnapshot", "ListPeers", "GetSnapshot"])
            self.assertEqual(s1.values["Opt1"].values["opt1.v"], 101)
            self.assertEqual(s1.values["Opt2"].values["opt2.v"], 202)

            srv_c.clear_log()
            c_c.snapshot(["Opt1", "Opt2"])
            self.assertEqual(srv_c.rpc_log, ["GetSnapshot"])

    # ------------------------------------------------------------------
    # Case 17: consistent=True / settled=True time invariants & real-time exemption
    # ------------------------------------------------------------------

    def test_17_consistent_and_settled_time_invariants(self) -> None:
        vt_peer = _peer_info("VT", incarnation="vt-1", connection_id=1, virtual_time=True)
        rt_peer = _peer_info(
            "RT",
            incarnation="rt-1",
            connection_id=2,
            virtual_time=False,
            schema=[_var("rt.val", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        reply_factory: List[Callable[[], Any]] = []

        def list_peers(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[vt_peer, rt_peer])

        def snapshot(req: Any, ctx: Any) -> Any:
            return reply_factory[0]()

        srv = self._start(run_id="R-inv", list_peers_handler=list_peers, snapshot_handler=snapshot)
        with Control(srv.address, run="R-inv") as c:
            # 1. Valid consistent=True snapshot with real-time peer sample_ns > now_ns (exempt!).
            reply_factory[:] = [
                lambda: pb.GetSnapshotReply(
                    time=_make_time(running=True, paused=True, now_ns=20_000_000),
                    consistent=True,
                    settled=True,
                    values=[
                        pb.PeerValues(
                            peer="VT",
                            incarnation="vt-1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(
                                time_ns=20_000_000,
                                sequence=1,
                                values=[pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=0)],
                            ),
                        ),
                        pb.PeerValues(
                            peer="RT",
                            incarnation="rt-1",
                            connected=True,
                            virtual_time=False,
                            settled=True,
                            snapshot=pb.Snapshot(time_ns=50_000_000, sequence=1, values=[pb.Value(i=7)]),
                        ),
                    ],
                )
            ]
            ok_snap = c.snapshot(["VT", "RT"])
            self.assertTrue(ok_snap.consistent and ok_snap.settled)
            self.assertEqual(ok_snap.values["RT"].time, ms(50))

            # 2. Invalid cases must all fail closed with ControlError(FAILED_PRECONDITION, reason="invalid-snapshot").
            bad_cases: List[Tuple[str, Any]] = [
                (
                    "future virtual-time sample under consistent=True",
                    pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=20_000_000),
                        consistent=True,
                        settled=True,
                        values=[
                            pb.PeerValues(
                                peer="VT",
                                incarnation="vt-1",
                                connected=True,
                                virtual_time=True,
                                settled=True,
                                snapshot=pb.Snapshot(
                                    time_ns=30_000_000,
                                    sequence=2,
                                    values=[pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=0)],
                                ),
                            )
                        ],
                    ),
                ),
                (
                    "consistent=True while paused=False",
                    pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=False, now_ns=20_000_000),
                        consistent=True,
                        settled=False,
                        values=[pb.PeerValues(peer="VT", incarnation="vt-1", connected=True, virtual_time=True)],
                    ),
                ),
                (
                    "consistent=True while ended=True",
                    pb.GetSnapshotReply(
                        time=_make_time(running=False, paused=True, ended=True, now_ns=20_000_000),
                        consistent=True,
                        settled=False,
                        values=[pb.PeerValues(peer="VT", incarnation="vt-1", connected=True, virtual_time=True)],
                    ),
                ),
                (
                    "consistent=True while available=False",
                    pb.GetSnapshotReply(
                        time=pb.TimeState(available=False, paused=True, now_ns=20_000_000),
                        consistent=True,
                        settled=False,
                        values=[pb.PeerValues(peer="VT", incarnation="vt-1", connected=True, virtual_time=True)],
                    ),
                ),
                (
                    "settled=True while consistent=False",
                    pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=False, now_ns=20_000_000),
                        consistent=False,
                        settled=True,
                        values=[pb.PeerValues(peer="VT", incarnation="vt-1", connected=True, virtual_time=True, settled=True)],
                    ),
                ),
                (
                    "settled=True while connected peer row has settled=False",
                    pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=20_000_000),
                        consistent=True,
                        settled=True,
                        values=[
                            pb.PeerValues(
                                peer="VT",
                                incarnation="vt-1",
                                connected=True,
                                virtual_time=True,
                                settled=False,
                                snapshot=pb.Snapshot(
                                    time_ns=20_000_000,
                                    sequence=1,
                                    values=[pb.Value(b=True), pb.Value(d=1.0), pb.Value(i=0)],
                                ),
                            )
                        ],
                    ),
                ),
                (
                    "settled=True while disconnected peer row has settled=False",
                    pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=20_000_000),
                        consistent=True,
                        settled=True,
                        values=[
                            pb.PeerValues(
                                peer="VT",
                                incarnation="vt-1",
                                connected=False,
                                virtual_time=True,
                                settled=False,
                            )
                        ],
                    ),
                ),
            ]
            for label, bad_reply in bad_cases:
                with self.subTest(case=label):
                    reply_factory[:] = [lambda r=bad_reply: r]
                    with self.assertRaises(ControlError) as err:
                        c.snapshot(["VT"])
                    self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(err.exception.reason, "invalid-snapshot")

    # ------------------------------------------------------------------
    # Case 18: _prepare_startup() concurrent close() & values() wire hygiene
    # ------------------------------------------------------------------

    def test_18_prepare_startup_close_and_values_wire_hygiene(self) -> None:
        # 18a. Concurrent close() during _prepare_startup() Watch raises reason="closed".
        in_watch = threading.Event()

        def watch_block(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            in_watch.set()
            _wait_cancelled(ctx)
            if False:  # pragma: no cover - generator marker
                yield pb.Update()

        srv_w = self._start(run_id="R-prep-close", watch_handler=watch_block)
        c_prep = Control(srv_w.address, run="R-prep-close")
        prep_exc: List[BaseException] = []

        def _run_prep() -> None:
            try:
                c_prep._prepare_startup(
                    deadline=time.monotonic() + scaled(5.0),
                    timeout_label=5.0,
                    require_initial_hold=False,
                )
            except BaseException as exc:
                prep_exc.append(exc)

        t = threading.Thread(target=_run_prep)
        t.start()
        self.assertTrue(in_watch.wait(timeout=scaled(3.0)))
        c_prep.close()
        t.join(timeout=scaled(3.0))
        self.assertFalse(t.is_alive())
        self.assertEqual(len(prep_exc), 1)
        self.assertIsInstance(prep_exc[0], ControlError)
        assert isinstance(prep_exc[0], ControlError)
        self.assertEqual(prep_exc[0].code, grpc.StatusCode.CANCELLED)
        self.assertEqual(prep_exc[0].reason, "closed")

        # 18b. values() wire hygiene: has_values=True without snapshot -> invalid-snapshot;
        #      has_values=False with non-empty mismatched incarnation -> incarnation-changed;
        #      has_values=False with empty or matching incarnation -> None.
        eng = _peer_info("Engine", incarnation="e-1", connection_id=5)
        val_reply: List[Any] = []

        srv_v = self._start(
            run_id="R-vals",
            list_peers_handler=lambda req, ctx: pb.ListPeersReply(peers=[eng]),
            values_handler=lambda req, ctx: val_reply[0],
        )
        with Control(srv_v.address, run="R-vals") as c_v:
            # Empty incarnation on has_values=False -> None.
            val_reply[:] = [pb.GetValuesReply(has_values=False)]
            self.assertIsNone(c_v.values("Engine"))

            # Matching incarnation on has_values=False -> None.
            val_reply[:] = [pb.GetValuesReply(has_values=False, incarnation="e-1")]
            self.assertIsNone(c_v.values("Engine"))

            # has_values=True without snapshot field -> invalid-snapshot!
            val_reply[:] = [pb.GetValuesReply(has_values=True, incarnation="e-1")]
            with self.assertRaises(ControlError) as nosnap_err:
                c_v.values("Engine")
            self.assertEqual(nosnap_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(nosnap_err.exception.reason, "invalid-snapshot")

            # Mismatched non-empty incarnation on has_values=False -> incarnation-changed and persists invalidation!
            val_reply[:] = [pb.GetValuesReply(has_values=False, incarnation="e-2")]
            with self.assertRaises(ControlError) as inc_err:
                c_v.values("Engine")
            self.assertEqual(inc_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(inc_err.exception.reason, "incarnation-changed")

            srv_v.clear_log()
            val_reply[:] = [pb.GetValuesReply(has_values=False, incarnation="e-1")]
            with self.assertRaises(ControlError) as after_inc_err:
                c_v.values("Engine")
            self.assertEqual(after_inc_err.exception.reason, "incarnation-changed")
            self.assertEqual(srv_v.rpc_log, [])

    # ------------------------------------------------------------------
    # Case 19 (A4-01): Final commit-gate deadline & close() enforcement
    #                  (exact boundaries, has_values=False, 10 ECU x 300 vars)
    # ------------------------------------------------------------------

    def test_19_a401_final_commit_gate_deadline_close_and_10x300_scale(self) -> None:
        eng = _peer_info("Engine", incarnation="e-1", connection_id=10)
        val_reply: List[Any] = [
            pb.GetValuesReply(
                has_values=True,
                incarnation="e-1",
                snapshot=pb.Snapshot(
                    time_ns=10_000_000,
                    sequence=1,
                    values=[pb.Value(b=True), pb.Value(d=12.5), pb.Value(i=1)],
                ),
            )
        ]

        srv = self._start(
            run_id="R-a401",
            list_peers_handler=lambda req, ctx: pb.ListPeersReply(peers=[eng]),
            snapshot_handler=lambda req, ctx: pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="e-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(
                            time_ns=10_000_000,
                            sequence=1,
                            values=[pb.Value(b=True), pb.Value(d=12.5), pb.Value(i=1)],
                        ),
                    )
                ],
            ),
            values_handler=lambda req, ctx: val_reply[0],
        )

        # 19a. gRPC uses a real deadline even when the SDK clock is fake.
        # Give the transport a normal budget and drive the SDK clock to 1 ms
        # before, exactly at, and 1 ms after the deadline during decode.
        budget = scaled(2.0)
        boundaries = ((budget - 0.001, True), (budget, False), (budget + 0.001, False))
        with Control(srv.address, run="R-a401", timeout=budget) as c:
            c.snapshot(["Engine"])  # warm up binding
            orig_decode = client_mod._decode_bound_values
            for delta_s, expect_ok in boundaries:
                with self.subTest(mode="decode_boundary", delta_ms=int(delta_s * 1000)):
                    now_t = [100.0]
                    fake_time = mock.Mock()
                    fake_time.monotonic = lambda: now_t[0]

                    def _advance_in_decode(*args: Any, **kwargs: Any) -> Any:
                        res = orig_decode(*args, **kwargs)
                        now_t[0] += delta_s
                        return res

                    with (
                        mock.patch.object(client_mod, "_time_mod", fake_time),
                        mock.patch.object(client_mod, "_decode_bound_values", side_effect=_advance_in_decode),
                    ):
                        if expect_ok:
                            snap = c.snapshot(["Engine"], timeout=budget)
                            self.assertEqual(snap.values["Engine"].values["engine.throttle"], 12.5)
                            now_t[0] = 200.0
                            vals = c.values("Engine")
                            assert vals is not None
                            self.assertEqual(vals.values["engine.throttle"], 12.5)
                        else:
                            with self.assertRaises(ControlError) as s_err:
                                c.snapshot(["Engine"], timeout=budget)
                            self.assertEqual(now_t[0], 100.0 + delta_s)
                            self.assertEqual(s_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                            now_t[0] = 200.0
                            with self.assertRaises(ControlError) as v_err:
                                c.values("Engine")
                            self.assertEqual(now_t[0], 200.0 + delta_s)
                            self.assertEqual(v_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

            # 19b. values() early return (has_values=False) also enforces exact deadline boundary!
            for delta_s, expect_ok in boundaries:
                with self.subTest(mode="values_none_boundary", delta_ms=int(delta_s * 1000)):
                    now_t = [300.0]
                    fake_time = mock.Mock()
                    fake_time.monotonic = lambda: now_t[0]

                    def _none_values_handler(req: Any, ctx: Any) -> Any:
                        now_t[0] += delta_s
                        return pb.GetValuesReply(has_values=False, incarnation="e-1")

                    srv.values_handler = _none_values_handler
                    with mock.patch.object(client_mod, "_time_mod", fake_time):
                        if expect_ok:
                            self.assertIsNone(c.values("Engine"))
                        else:
                            with self.assertRaises(ControlError) as vn_err:
                                c.values("Engine")
                            self.assertEqual(now_t[0], 300.0 + delta_s)
                            self.assertEqual(vn_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
            srv.values_handler = lambda req, ctx: val_reply[0]

        # 19c. Concurrent close() synchronized inside _decode_bound_values (snapshot & values)
        #      and during GetValues on has_values=False path -> CANCELLED (reason="closed").
        for mode in ("snapshot", "values", "values_none"):
            with self.subTest(close_mode=mode):
                c_cls = Control(srv.address, run="R-a401")
                self.addCleanup(c_cls.close)
                c_cls.snapshot(["Engine"])
                entered = threading.Event()
                closed_ev = threading.Event()
                orig_decode = client_mod._decode_bound_values
                outcome: List[Any] = []

                if mode == "values_none":
                    def _sync_none_values(req: Any, ctx: Any) -> Any:
                        entered.set()
                        closed_ev.wait(timeout=scaled(3.0))
                        return pb.GetValuesReply(has_values=False, incarnation="e-1")

                    srv.values_handler = _sync_none_values

                    def _reader_none() -> None:
                        try:
                            outcome.append(("ok", c_cls.values("Engine")))
                        except BaseException as exc:
                            outcome.append(("err", exc))

                    t = threading.Thread(target=_reader_none)
                else:
                    def _sync_decode(*args: Any, **kwargs: Any) -> Any:
                        entered.set()
                        closed_ev.wait(timeout=scaled(3.0))
                        return orig_decode(*args, **kwargs)

                    def _reader_decode() -> None:
                        try:
                            with mock.patch.object(client_mod, "_decode_bound_values", side_effect=_sync_decode):
                                res = c_cls.snapshot(["Engine"]) if mode == "snapshot" else c_cls.values("Engine")
                                outcome.append(("ok", res))
                        except BaseException as exc:
                            outcome.append(("err", exc))

                    t = threading.Thread(target=_reader_decode)

                t.start()
                self.assertTrue(entered.wait(timeout=scaled(3.0)))
                c_cls.close()
                closed_ev.set()
                t.join(timeout=scaled(3.0))
                self.assertFalse(t.is_alive())
                self.assertEqual(len(outcome), 1)
                self.assertEqual(outcome[0][0], "err")
                self.assertIsInstance(outcome[0][1], ControlError)
                self.assertEqual(outcome[0][1].code, grpc.StatusCode.CANCELLED)
                self.assertEqual(outcome[0][1].reason, "closed")
                srv.values_handler = lambda req, ctx: val_reply[0]

        # 19d. _check_release() enforces lock_deadline AFTER recording verified release evidence.
        now_rel = [400.0]
        fake_time_rel = mock.Mock()
        fake_time_rel.monotonic = lambda: now_rel[0]

        def _slow_ping(req: Any, ctx: Any) -> Any:
            now_rel[0] += budget  # exact deadline reached during Ping
            return pb.PingReply(
                text=req.text,
                server_version="vehicle-sil control v1",
                vehicle_sil=vehicle_sil_control.__version__,
                run="R-a401",
            )

        srv_rel = self._start(run_id="R-a401", ping_handler=_slow_ping)
        with Control(srv_rel.address, run="R-a401", timeout=budget) as c_rel:
            with mock.patch.object(client_mod, "_time_mod", fake_time_rel):
                with self.assertRaises(ControlError) as rel_err:
                    c_rel._check_release(timeout=budget)
                self.assertEqual(rel_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                # Verified release evidence was recorded before failing on expired deadline.
                self.assertTrue(c_rel._checked)

        # 19e. 10 ECU x 300 variables (3,000 values) over real in-process gRPC:
        #      succeeds within budget (0 steady-state ListPeers, _defs_lock NOT held during decode),
        #      and fails with DEADLINE_EXCEEDED when monotonic clock crosses the deadline during final ECU decode.
        num_ecus = 10
        vars_per_ecu = 300
        big_peers = [
            _peer_info(
                f"ECU_{i:02d}",
                incarnation=f"inc-{i}",
                connection_id=100 + i,
                schema=[
                    _var(f"v_{j:03d}", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_OUTPUT)
                    for j in range(vars_per_ecu)
                ],
            )
            for i in range(num_ecus)
        ]
        big_rows = [
            pb.PeerValues(
                peer=f"ECU_{i:02d}",
                incarnation=f"inc-{i}",
                connected=True,
                virtual_time=True,
                settled=True,
                snapshot=pb.Snapshot(
                    time_ns=20_000_000,
                    sequence=7,
                    values=[pb.Value(d=float(i * 1000 + j)) for j in range(vars_per_ecu)],
                ),
            )
            for i in range(num_ecus)
        ]
        srv_big = self._start(
            run_id="R-10x300",
            list_peers_handler=lambda req, ctx: pb.ListPeersReply(peers=big_peers),
            snapshot_handler=lambda req, ctx: pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=20_000_000),
                consistent=True,
                settled=True,
                values=big_rows,
            ),
        )
        with Control(srv_big.address, run="R-10x300", timeout=scaled(5.0)) as c_big:
            s_init = c_big.snapshot()
            self.assertEqual(len(s_init.values), num_ecus)
            self.assertEqual(sum(len(v.values) for v in s_init.values.values()), num_ecus * vars_per_ecu)

            # Steady-state read: 0 ListPeers and _defs_lock NOT held during decode!
            srv_big.clear_log()
            lock_free_flags: List[bool] = []
            orig_decode = client_mod._decode_bound_values

            def _check_lock_decode(*args: Any, **kwargs: Any) -> Any:
                acquired = c_big._defs_lock.acquire(blocking=False)
                if acquired:
                    c_big._defs_lock.release()
                lock_free_flags.append(acquired)
                return orig_decode(*args, **kwargs)

            with mock.patch.object(client_mod, "_decode_bound_values", side_effect=_check_lock_decode):
                s_steady = c_big.snapshot()
            self.assertEqual(srv_big.rpc_log, ["GetSnapshot"])
            self.assertEqual(len(lock_free_flags), num_ecus)
            self.assertTrue(all(lock_free_flags))
            self.assertEqual(s_steady.values["ECU_09"].values["v_299"], 9299.0)

            # Crossing the deadline while decoding the 10th ECU raises DEADLINE_EXCEEDED!
            now_big = [500.0]
            fake_time_big = mock.Mock()
            fake_time_big.monotonic = lambda: now_big[0]
            decode_idx = [0]

            def _cross_budget_on_last(*args: Any, **kwargs: Any) -> Any:
                decode_idx[0] += 1
                res = orig_decode(*args, **kwargs)
                if decode_idx[0] == num_ecus:
                    now_big[0] += budget + 0.001
                return res

            with (
                mock.patch.object(client_mod, "_time_mod", fake_time_big),
                mock.patch.object(client_mod, "_decode_bound_values", side_effect=_cross_budget_on_last),
            ):
                with self.assertRaises(ControlError) as big_err:
                    c_big.snapshot(timeout=budget)
                self.assertEqual(decode_idx[0], num_ecus)
                self.assertEqual(big_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

    # ------------------------------------------------------------------
    # Case 20 (A4-02): Concurrent snapshot() uses pre-send bound baseline
    #                  and reuses peer's concurrent binding with 0 extra ListPeers
    # ------------------------------------------------------------------

    def test_20_a402_pre_send_bound_baseline_discards_pre_bind_reply(self) -> None:
        peer_a = _peer_info(
            "A",
            incarnation="a-1",
            connection_id=20,
            schema=[_var("a.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        # 20a. Exact 4-step scenario in peers=() mode:
        #      Empty snapshot() -> A joins -> Thread 1 holds GetSnapshot() seq=1 while A unbound ->
        #      Thread 2 completes snapshot(["A"]) seq=2 -> Thread 1 resumes, discards seq=1,
        #      reuses Thread 2's binding with 0 extra ListPeers, and returns fresh seq=3!
        a_joined = [False]
        t1_hold = threading.Event()
        t1_release = threading.Event()
        snap_seq = [0]
        seq_lock = threading.Lock()

        def lp_a(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[peer_a] if a_joined[0] else [])

        def sn_a(req: Any, ctx: Any) -> Any:
            if not a_joined[0]:
                return pb.GetSnapshotReply(
                    time=_make_time(running=True, paused=True, now_ns=10_000_000),
                    consistent=True,
                    settled=True,
                    values=[],
                )
            with seq_lock:
                snap_seq[0] += 1
                my_seq = snap_seq[0]
            reply = pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="A",
                        incarnation="a-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=my_seq, values=[pb.Value(i=my_seq * 10)]),
                    )
                ],
            )
            if not req.peers and my_seq == 1:
                t1_hold.set()
                t1_release.wait(timeout=scaled(5.0))
            return reply

        srv_a = self._start(run_id="R-a402a", list_peers_handler=lp_a, snapshot_handler=sn_a)
        with Control(srv_a.address, run="R-a402a") as c_a:
            s0 = c_a.snapshot()
            self.assertEqual(s0.values, {})

            srv_a.clear_log()
            a_joined[0] = True
            t1_box: List[Any] = []
            t1 = threading.Thread(target=lambda: t1_box.append(c_a.snapshot()))
            t1.start()
            self.assertTrue(t1_hold.wait(timeout=scaled(3.0)))

            s2 = c_a.snapshot(["A"])
            self.assertEqual(s2.values["A"].sequence, 2)
            self.assertEqual(s2.values["A"].values["a.v"], 20)

            t1_release.set()
            t1.join(timeout=scaled(3.0))
            self.assertFalse(t1.is_alive())
            self.assertEqual(len(t1_box), 1)
            s1 = t1_box[0]
            self.assertEqual(s1.values["A"].sequence, 3)
            self.assertEqual(s1.values["A"].values["a.v"], 30)
            # Only Thread 2 issued ListPeers (1 total; Thread 1 reused it with 0 extra ListPeers!).
            self.assertEqual(srv_a.count("ListPeers"), 1)
            self.assertEqual(srv_a.count("GetSnapshot"), 3)

        # 20b. Same concurrent interleaving for explicit snapshot(["A"]) after _checked_no_agent.
        a_joined_b = [False]
        t1_hold_b = threading.Event()
        t1_release_b = threading.Event()
        snap_seq_b = [0]
        seq_lock_b = threading.Lock()

        def lp_b(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(peers=[peer_a] if a_joined_b[0] else [])

        def sn_b(req: Any, ctx: Any) -> Any:
            if not a_joined_b[0]:
                return pb.GetSnapshotReply(
                    time=_make_time(running=True, paused=True, now_ns=10_000_000),
                    consistent=True,
                    settled=True,
                    values=[pb.PeerValues(peer="A", connected=False, settled=True)],
                )
            with seq_lock_b:
                snap_seq_b[0] += 1
                my_seq = snap_seq_b[0]
            reply = pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="A",
                        incarnation="a-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=my_seq, values=[pb.Value(i=my_seq * 100)]),
                    )
                ],
            )
            if my_seq == 1:
                t1_hold_b.set()
                t1_release_b.wait(timeout=scaled(5.0))
            return reply

        srv_b = self._start(run_id="R-a402b", list_peers_handler=lp_b, snapshot_handler=sn_b)
        with Control(srv_b.address, run="R-a402b") as c_b:
            # Caches "A" in _checked_no_agent.
            s0_b = c_b.snapshot(["A"])
            self.assertEqual(s0_b.values, {})

            srv_b.clear_log()
            a_joined_b[0] = True
            t1_box_b: List[Any] = []
            t1_b = threading.Thread(target=lambda: t1_box_b.append(c_b.snapshot(["A"])))
            t1_b.start()
            self.assertTrue(t1_hold_b.wait(timeout=scaled(3.0)))

            # Thread 2 resolves A via snapshot() (or snapshot(["A"])) and binds A.
            s2_b = c_b.snapshot(["A"])
            self.assertEqual(s2_b.values["A"].sequence, 3)  # attempt 0 seq=2 discarded, ListPeers, attempt 1 seq=3!

            t1_release_b.set()
            t1_b.join(timeout=scaled(3.0))
            self.assertFalse(t1_b.is_alive())
            s1_b = t1_box_b[0]
            self.assertEqual(s1_b.values["A"].sequence, 4)
            self.assertEqual(s1_b.values["A"].values["a.v"], 400)
            self.assertEqual(srv_b.count("ListPeers"), 1)

    # ------------------------------------------------------------------
    # Case 21 (A4-03): Persistent per-peer invalidation, unrelated healthy peers,
    #                  in-flight racing read, and stale late ListPeers contrast
    # ------------------------------------------------------------------

    def test_21_a403_persistent_invalidation_and_stale_late_list_peers_contrast(self) -> None:
        engine_conn = [10]
        dash_peer = _peer_info(
            "Dashboard",
            incarnation="d-1",
            connection_id=30,
            schema=[_var("dash.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        opt_peer = _peer_info(
            "Optional",
            incarnation="o-1",
            connection_id=20,
            schema=[_var("opt.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        def lp_main(req: Any, ctx: Any) -> Any:
            return pb.ListPeersReply(
                peers=[
                    _peer_info("Engine", incarnation="e-1", connection_id=engine_conn[0]),
                    dash_peer,
                    opt_peer,
                ]
            )

        def sn_main(req: Any, ctx: Any) -> Any:
            all_rows = {
                "Engine": pb.PeerValues(
                    peer="Engine",
                    incarnation="e-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(
                        time_ns=10_000_000,
                        sequence=2,
                        values=[pb.Value(b=True), pb.Value(d=99.0), pb.Value(i=1)],
                    ),
                ),
                "Dashboard": pb.PeerValues(
                    peer="Dashboard",
                    incarnation="d-1",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                    snapshot=pb.Snapshot(time_ns=10_000_000, sequence=2, values=[pb.Value(i=77)]),
                ),
            }
            names = list(req.peers) if req.peers else ["Engine", "Dashboard"]
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[all_rows[n] for n in names],
            )

        def gv_main(req: Any, ctx: Any) -> Any:
            if req.peer == "Dashboard":
                return pb.GetValuesReply(
                    has_values=True,
                    incarnation="d-1",
                    snapshot=pb.Snapshot(time_ns=10_000_000, sequence=2, values=[pb.Value(i=77)]),
                )
            return pb.GetValuesReply(
                has_values=True,
                incarnation="e-1",
                snapshot=pb.Snapshot(
                    time_ns=10_000_000,
                    sequence=2,
                    values=[pb.Value(b=True), pb.Value(d=99.0), pb.Value(i=1)],
                ),
            )

        srv = self._start(
            run_id="R-a403",
            list_peers_handler=lp_main,
            snapshot_handler=sn_main,
            values_handler=gv_main,
        )

        # 21a. Exact 7c follow-up: Engine 10 -> 11 detected via snapshot(["Optional"]),
        #      then snapshot(["Engine"]), values("Engine"), and snapshot() ALL fail with 0 RPCs,
        #      while already-bound healthy Dashboard continues to succeed!
        with Control(srv.address, run="R-a403") as c:
            s_init = c.snapshot(["Engine", "Dashboard"])
            self.assertEqual(s_init.peers["Engine"].connection_id, 10)
            self.assertEqual(s_init.peers["Dashboard"].connection_id, 30)

            engine_conn[0] = 11
            with self.assertRaises(ControlError) as err_7c:
                c.snapshot(["Optional"])
            self.assertEqual(err_7c.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(err_7c.exception.reason, "connection-changed")

            srv.clear_log()
            for call in (
                lambda: c.snapshot(["Engine"]),
                lambda: c.values("Engine"),
                lambda: c.snapshot(),
            ):
                with self.assertRaises(ControlError) as follow_err:
                    call()
                self.assertEqual(follow_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(follow_err.exception.reason, "connection-changed")
            self.assertEqual(srv.rpc_log, [])

            # Unrelated already-bound healthy Dashboard succeeds with 0 ListPeers!
            s_dash = c.snapshot(["Dashboard"])
            self.assertEqual(s_dash.values["Dashboard"].values["dash.v"], 77)
            self.assertEqual(s_dash.peers["Dashboard"].connection_id, 30)
            self.assertEqual(srv.rpc_log, ["GetSnapshot"])

            srv.clear_log()
            v_dash = c.values("Dashboard")
            assert v_dash is not None
            self.assertEqual(v_dash.values["dash.v"], 77)
            self.assertEqual(srv.rpc_log, ["GetValues"])

        # 21b. In-flight snapshot(["Engine"]) and values("Engine") racing with ListPeers detecting 10 -> 11
        #      both fail closed at final commit gate (never returning stale conn=10).
        for mode in ("snapshot", "values"):
            with self.subTest(inflight_mode=mode):
                engine_conn[0] = 10
                with Control(srv.address, run="R-a403") as c_race:
                    c_race.snapshot(["Engine"])
                    in_decode = threading.Event()
                    invalidated_ev = threading.Event()
                    orig_decode = client_mod._decode_bound_values

                    def _hold_in_decode(*args: Any, **kwargs: Any) -> Any:
                        in_decode.set()
                        invalidated_ev.wait(timeout=scaled(3.0))
                        return orig_decode(*args, **kwargs)

                    res_box: List[Any] = []

                    def _inflight() -> None:
                        try:
                            with mock.patch.object(client_mod, "_decode_bound_values", side_effect=_hold_in_decode):
                                r = c_race.snapshot(["Engine"]) if mode == "snapshot" else c_race.values("Engine")
                                res_box.append(("ok", r))
                        except BaseException as exc:
                            res_box.append(("err", exc))

                    t = threading.Thread(target=_inflight)
                    t.start()
                    self.assertTrue(in_decode.wait(timeout=scaled(3.0)))

                    engine_conn[0] = 11
                    with self.assertRaises(ControlError) as det_err:
                        c_race.snapshot(["Optional"])
                    self.assertEqual(det_err.exception.reason, "connection-changed")
                    invalidated_ev.set()
                    t.join(timeout=scaled(3.0))
                    self.assertFalse(t.is_alive())
                    self.assertEqual(res_box[0][0], "err")
                    self.assertIsInstance(res_box[0][1], ControlError)
                    self.assertEqual(res_box[0][1].reason, "connection-changed")

        # 21c. Contrast: stale late-arriving ListPeers on concurrent first reads
        #      (conn=10 < 11 AND has_agent=False/conn=0) fails ONLY the stale caller
        #      and leaves newer conn=11 healthy for subsequent reads (0 ListPeers)!
        for stale_kind in ("older_conn", "no_agent_zero"):
            with self.subTest(stale_kind=stale_kind):
                t1_in_list = threading.Event()
                t2_done = threading.Event()
                list_idx = [0]
                list_lock = threading.Lock()

                def lp_stale(req: Any, ctx: Any) -> Any:
                    with list_lock:
                        list_idx[0] += 1
                        idx = list_idx[0]
                    if idx == 1:
                        t1_in_list.set()
                        t2_done.wait(timeout=scaled(3.0))
                        if stale_kind == "older_conn":
                            return pb.ListPeersReply(
                                peers=[_peer_info("Engine", incarnation="e-1", connection_id=10)]
                            )
                        return pb.ListPeersReply(
                            peers=[
                                _peer_info(
                                    "Engine",
                                    incarnation="",
                                    connected=False,
                                    has_agent=False,
                                    connection_id=0,
                                    schema=[],
                                )
                            ]
                        )
                    return pb.ListPeersReply(
                        peers=[_peer_info("Engine", incarnation="e-1", connection_id=11)]
                    )

                srv_stale = self._start(
                    run_id="R-stale",
                    list_peers_handler=lp_stale,
                    snapshot_handler=sn_main,
                    values_handler=gv_main,
                )
                with Control(srv_stale.address, run="R-stale") as c_stale:
                    c_stale.ping()
                    t1_err: List[Any] = []

                    def _stale_reader() -> None:
                        try:
                            c_stale.snapshot(["Engine"])
                        except BaseException as exc:
                            t1_err.append(exc)

                    t1 = threading.Thread(target=_stale_reader)
                    t1.start()
                    self.assertTrue(t1_in_list.wait(timeout=scaled(3.0)))

                    # Thread 2 binds newer conn=11 first and succeeds!
                    s_new = c_stale.snapshot(["Engine"])
                    self.assertEqual(s_new.peers["Engine"].connection_id, 11)
                    t2_done.set()
                    t1.join(timeout=scaled(3.0))
                    self.assertFalse(t1.is_alive())

                    # Thread 1 failed with connection-changed, WITHOUT poisoning conn=11!
                    self.assertEqual(len(t1_err), 1)
                    self.assertIsInstance(t1_err[0], ControlError)
                    self.assertEqual(t1_err[0].code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(t1_err[0].reason, "connection-changed")

                    # Subsequent reads stay completely healthy on conn=11 with 0 ListPeers!
                    srv_stale.clear_log()
                    s_after = c_stale.snapshot(["Engine"])
                    self.assertEqual(s_after.peers["Engine"].connection_id, 11)
                    v_after = c_stale.values("Engine")
                    assert v_after is not None
                    self.assertEqual(v_after.values["engine.throttle"], 99.0)
                    self.assertEqual(srv_stale.rpc_log, ["GetSnapshot", "GetValues"])

    # ------------------------------------------------------------------
    # Case 22: ForgetPeer / absent disconnected row (connected=False, incarnation="")
    #          must not poison _bound_peers while real mismatches still invalidate
    # ------------------------------------------------------------------

    def test_22_forget_peer_absent_row_does_not_poison_and_contrasts(self) -> None:
        dash_peer = _peer_info(
            "Dashboard",
            incarnation="d-1",
            connection_id=30,
            schema=[_var("dash.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )
        opt_peer = _peer_info(
            "Optional",
            incarnation="o-1",
            connection_id=20,
            schema=[_var("opt.v", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT)],
        )

        # 22a. Hub::latest_of contract after ForgetPeer("Engine"):
        #      snapshot(["Engine", "Dashboard"]) -> forget_peer("Engine") -> snapshot() ->
        #      snapshot(["Engine"]) returns empty absent PeerSnapshot(connection_id=0) without
        #      poisoning _bound_peers["Engine"] -> snapshot() STILL succeeds on healthy Dashboard
        #      (0 ListPeers) -> later rejoin as inc="e-2" OR conn=11 is STILL caught & invalidated!
        for rejoin_mode in ("incarnation", "connection_id"):
            with self.subTest(rejoin_mode=rejoin_mode):
                present_peers: Dict[str, Any] = {
                    "Engine": _peer_info("Engine", incarnation="e-1", connection_id=10),
                    "Dashboard": dash_peer,
                }
                engine_row: List[Optional[Any]] = [
                    pb.PeerValues(
                        peer="Engine",
                        incarnation="e-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(
                            time_ns=10_000_000,
                            sequence=1,
                            values=[pb.Value(b=True), pb.Value(d=42.0), pb.Value(i=1)],
                        ),
                    )
                ]

                def lp_forget(req: Any, ctx: Any) -> Any:
                    return pb.ListPeersReply(peers=list(present_peers.values()))

                def fp_forget(req: Any, ctx: Any) -> Any:
                    present_peers.pop(req.peer, None)
                    if req.peer == "Engine":
                        engine_row[0] = None
                    return pb.ForgetPeerReply()

                def sn_forget(req: Any, ctx: Any) -> Any:
                    dash_row = pb.PeerValues(
                        peer="Dashboard",
                        incarnation="d-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                        snapshot=pb.Snapshot(time_ns=10_000_000, sequence=1, values=[pb.Value(i=77)]),
                    )
                    rows: List[Any] = []
                    if not req.peers:
                        if engine_row[0] is not None:
                            rows.append(engine_row[0])
                        rows.append(dash_row)
                    else:
                        for name in req.peers:
                            if name == "Dashboard":
                                rows.append(dash_row)
                            elif name == "Engine":
                                if engine_row[0] is not None:
                                    rows.append(engine_row[0])
                                else:
                                    # Exact C++ Hub::latest_of output for an absent/forgotten peer.
                                    rows.append(
                                        pb.PeerValues(
                                            peer="Engine",
                                            incarnation="",
                                            connected=False,
                                            virtual_time=False,
                                            settled=True,
                                        )
                                    )
                            elif name == "Optional":
                                rows.append(
                                    pb.PeerValues(
                                        peer="Optional",
                                        incarnation="o-1",
                                        connected=True,
                                        virtual_time=True,
                                        settled=True,
                                        snapshot=pb.Snapshot(
                                            time_ns=10_000_000, sequence=1, values=[pb.Value(i=5)]
                                        ),
                                    )
                                )
                    return pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=10_000_000),
                        consistent=True,
                        settled=True,
                        values=rows,
                    )

                srv = self._start(
                    run_id="R-forget",
                    list_peers_handler=lp_forget,
                    snapshot_handler=sn_forget,
                    forget_peer_handler=fp_forget,
                )
                with Control(srv.address, run="R-forget") as c:
                    s0 = c.snapshot(["Engine", "Dashboard"])
                    self.assertEqual(s0.peers["Engine"].connection_id, 10)
                    self.assertEqual(s0.peers["Dashboard"].connection_id, 30)

                    # Normal disconnected row with matching incarnation retains connection_id & schema_names.
                    engine_row[0] = pb.PeerValues(
                        peer="Engine",
                        incarnation="e-1",
                        connected=False,
                        virtual_time=True,
                        settled=True,
                    )
                    s_disc = c.snapshot(["Engine"])
                    self.assertFalse(s_disc.peers["Engine"].connected)
                    self.assertEqual(s_disc.peers["Engine"].incarnation, "e-1")
                    self.assertEqual(s_disc.peers["Engine"].connection_id, 10)
                    self.assertEqual(
                        s_disc.peers["Engine"]._schema_names,
                        frozenset({"ecu.connected", "engine.throttle", "engine.mode"}),
                    )

                    # Forget Engine -> server erases it.
                    c.forget_peer("Engine")
                    s_all_before = c.snapshot()
                    self.assertEqual(list(s_all_before.peers.keys()), ["Dashboard"])

                    # Named snapshot(["Engine"]) returns empty absent row with connection_id=0 and no schema_names,
                    # and does NOT poison _bound_peers["Engine"].
                    srv.clear_log()
                    s_eng_absent = c.snapshot(["Engine"])
                    self.assertEqual(srv.rpc_log, ["GetSnapshot"])
                    eng_ps = s_eng_absent.peers["Engine"]
                    self.assertEqual(eng_ps.peer, "Engine")
                    self.assertFalse(eng_ps.connected)
                    self.assertEqual(eng_ps.incarnation, "")
                    self.assertEqual(eng_ps.connection_id, 0)
                    self.assertIsNone(eng_ps.values)
                    self.assertEqual(eng_ps.availability, {})
                    self.assertEqual(eng_ps._schema_names, frozenset())
                    self.assertIsInstance(c._bound_peers["Engine"], client_mod._BoundPeerDefinition)

                    # Subsequent all-peers snapshot() STILL succeeds on healthy Dashboard with 0 ListPeers!
                    srv.clear_log()
                    s_all_after = c.snapshot()
                    self.assertEqual(srv.rpc_log, ["GetSnapshot"])
                    self.assertEqual(list(s_all_after.peers.keys()), ["Dashboard"])
                    self.assertEqual(s_all_after.values["Dashboard"].values["dash.v"], 77)

                    # If Engine later rejoins in the same Run with a new incarnation or connection_id,
                    # the retained bound definition STILL catches and persistently invalidates it!
                    if rejoin_mode == "incarnation":
                        engine_row[0] = pb.PeerValues(
                            peer="Engine",
                            incarnation="e-2",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(
                                time_ns=10_000_000,
                                sequence=2,
                                values=[pb.Value(b=True), pb.Value(d=99.0), pb.Value(i=1)],
                            ),
                        )
                        with self.assertRaises(ControlError) as rejo_err:
                            c.snapshot(["Engine"])
                        self.assertEqual(rejo_err.exception.reason, "incarnation-changed")
                    else:
                        present_peers["Engine"] = _peer_info("Engine", incarnation="e-1", connection_id=11)
                        present_peers["Optional"] = opt_peer
                        with self.assertRaises(ControlError) as rejo_err:
                            c.snapshot(["Optional"])
                        self.assertEqual(rejo_err.exception.reason, "connection-changed")

                    self.assertIsInstance(c._bound_peers["Engine"], client_mod._InvalidatedPeer)
                    srv.clear_log()
                    with self.assertRaises(ControlError) as poisoned_err:
                        c.snapshot(["Engine"])
                    self.assertEqual(poisoned_err.exception.reason, rejo_err.exception.reason)
                    self.assertEqual(srv.rpc_log, [])

                    # Unrelated healthy Dashboard remains usable.
                    s_dash = c.snapshot(["Dashboard"])
                    self.assertEqual(s_dash.values["Dashboard"].values["dash.v"], 77)
                    self.assertEqual(srv.rpc_log, ["GetSnapshot"])

        # 22b. Contrasts: connected=False with non-empty mismatched incarnation ("e-2") AND
        #      connected=True with empty incarnation ("") MUST still fail and persistently invalidate!
        for case_name, bad_row in (
            (
                "disconnected_mismatched_incarnation",
                pb.PeerValues(
                    peer="Engine",
                    incarnation="e-2",
                    connected=False,
                    virtual_time=True,
                    settled=True,
                ),
            ),
            (
                "connected_empty_incarnation",
                pb.PeerValues(
                    peer="Engine",
                    incarnation="",
                    connected=True,
                    virtual_time=True,
                    settled=True,
                ),
            ),
        ):
            with self.subTest(contrast=case_name):
                phase = ["good"]

                def sn_contrast(req: Any, ctx: Any, ph: List[str] = phase, row: Any = bad_row) -> Any:
                    if ph[0] == "good":
                        cur = pb.PeerValues(
                            peer="Engine",
                            incarnation="e-1",
                            connected=True,
                            virtual_time=True,
                            settled=True,
                            snapshot=pb.Snapshot(
                                time_ns=10_000_000,
                                sequence=1,
                                values=[pb.Value(b=True), pb.Value(d=10.0), pb.Value(i=0)],
                            ),
                        )
                    else:
                        cur = row
                    return pb.GetSnapshotReply(
                        time=_make_time(running=True, paused=True, now_ns=10_000_000),
                        consistent=True,
                        settled=True,
                        values=[cur],
                    )

                srv_c = self._start(
                    run_id="R-contrast",
                    list_peers_handler=lambda req, ctx: pb.ListPeersReply(
                        peers=[_peer_info("Engine", incarnation="e-1", connection_id=10)]
                    ),
                    snapshot_handler=sn_contrast,
                )
                with Control(srv_c.address, run="R-contrast") as c_c:
                    c_c.snapshot(["Engine"])
                    phase[0] = "bad"
                    srv_c.clear_log()
                    with self.assertRaises(ControlError) as bad_err:
                        c_c.snapshot(["Engine"])
                    self.assertEqual(bad_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(bad_err.exception.reason, "incarnation-changed")
                    self.assertEqual(srv_c.rpc_log, ["GetSnapshot"])
                    self.assertIsInstance(c_c._bound_peers["Engine"], client_mod._InvalidatedPeer)

                    # Persistently invalidated -> 0 RPCs on subsequent read even if server recovers.
                    phase[0] = "good"
                    srv_c.clear_log()
                    with self.assertRaises(ControlError) as after_err:
                        c_c.snapshot(["Engine"])
                    self.assertEqual(after_err.exception.reason, "incarnation-changed")
                    self.assertEqual(srv_c.rpc_log, [])

    # ------------------------------------------------------------------
    # Case 23: Close & deadline precedence on NOT_FOUND, still_unbound, and clean EOF
    # ------------------------------------------------------------------

    def test_23_close_and_deadline_precedence_on_not_found_unbound_and_clean_eof(self) -> None:
        # 23a. values("Unknown") after ListPeers omits "Unknown":
        #      deadline expiry -> DEADLINE_EXCEEDED; close() -> CANCELLED (reason="closed");
        #      open & within deadline -> NOT_FOUND.
        # Advance only the SDK clock. Leave gRPC's transport clock untouched.
        budget = scaled(2.0)
        clock_now = [1000.0]
        lp_advance = [0.0]

        def lp_missing(req: Any, ctx: Any) -> Any:
            clock_now[0] += lp_advance[0]
            return pb.ListPeersReply(peers=[])

        srv_v = self._start(run_id="R-p2-val", list_peers_handler=lp_missing)
        with mock.patch.object(client_mod, "_time_mod", mock.Mock(monotonic=lambda: clock_now[0])):
            with Control(srv_v.address, run="R-p2-val", timeout=budget) as c_v:
                c_v.ping()
                lp_advance[0] = budget / 5
                with self.assertRaises(ControlError) as nf_err:
                    c_v.values("Unknown")
                self.assertEqual(nf_err.exception.code, grpc.StatusCode.NOT_FOUND)

                lp_advance[0] = budget
                before = clock_now[0]
                with self.assertRaises(ControlError) as dl_err:
                    c_v.values("Unknown")
                self.assertEqual(clock_now[0], before + budget)
                self.assertEqual(dl_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

            # Simultaneous close() + expired deadline after _resolve_and_bind_peers -> closed wins!
            with Control(srv_v.address, run="R-p2-val", timeout=budget) as c_v2:
                c_v2.ping()
                lp_advance[0] = budget
                orig_resolve = c_v2._resolve_and_bind_peers

                def _resolve_then_close(*args: Any, **kwargs: Any) -> Any:
                    res = orig_resolve(*args, **kwargs)
                    c_v2.close()
                    return res

                with mock.patch.object(c_v2, "_resolve_and_bind_peers", side_effect=_resolve_then_close):
                    with self.assertRaises(ControlError) as cl_err:
                        c_v2.values("Unknown")
                    self.assertEqual(cl_err.exception.code, grpc.StatusCode.CANCELLED)
                    self.assertEqual(cl_err.exception.reason, "closed")

        # 23b. snapshot(["Ghost"]) when ListPeers omits Ghost (still_unbound):
        #      deadline expiry -> DEADLINE_EXCEEDED; close() -> CANCELLED (reason="closed");
        #      open & within deadline -> unbound-peer.
        clock_snap = [2000.0]
        snap_lp_advance = [0.0]
        lp_calls = [0]

        def lp_ghost(req: Any, ctx: Any) -> Any:
            lp_calls[0] += 1
            if lp_calls[0] >= 2:
                clock_snap[0] += snap_lp_advance[0]
            return pb.ListPeersReply(peers=[])

        def sn_ghost(req: Any, ctx: Any) -> Any:
            return pb.GetSnapshotReply(
                time=_make_time(running=True, paused=True, now_ns=10_000_000),
                consistent=True,
                settled=True,
                values=[
                    pb.PeerValues(
                        peer="Ghost",
                        incarnation="g-1",
                        connected=True,
                        virtual_time=True,
                        settled=True,
                    )
                ],
            )

        srv_s = self._start(
            run_id="R-p2-snap",
            list_peers_handler=lp_ghost,
            snapshot_handler=sn_ghost,
        )
        with mock.patch.object(client_mod, "_time_mod", mock.Mock(monotonic=lambda: clock_snap[0])):
            lp_calls[0] = 0
            snap_lp_advance[0] = budget / 5
            with Control(srv_s.address, run="R-p2-snap", timeout=budget) as c_s:
                c_s.ping()
                with self.assertRaises(ControlError) as ub_err:
                    c_s.snapshot(["Ghost"])
                self.assertEqual(ub_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(ub_err.exception.reason, "unbound-peer")

            lp_calls[0] = 0
            snap_lp_advance[0] = budget
            with Control(srv_s.address, run="R-p2-snap", timeout=budget) as c_s2:
                c_s2.ping()
                with self.assertRaises(ControlError) as s_dl_err:
                    c_s2.snapshot(["Ghost"])
                self.assertEqual(lp_calls[0], 2)
                self.assertEqual(s_dl_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)

        # 23c. _prepare_startup() clean EOF after close() -> CANCELLED (reason="closed"), not stream-ended.
        class _CleanEofStream:
            def __init__(self, ctrl: Control) -> None:
                self._ctrl = ctrl

            def __iter__(self) -> Iterator[Any]:
                self._ctrl.close()
                return iter(())

            def cancel(self) -> None:
                pass

        srv_eof = self._start(run_id="R-p2-eof")
        c_eof = Control(srv_eof.address, run="R-p2-eof")
        c_eof.ping()
        with mock.patch.object(c_eof, "_invoke", return_value=_CleanEofStream(c_eof)):
            with self.assertRaises(ControlError) as eof_cl_err:
                c_eof._prepare_startup(
                    deadline=time.monotonic() + scaled(5.0),
                    timeout_label=5.0,
                    require_initial_hold=False,
                )
            self.assertEqual(eof_cl_err.exception.code, grpc.StatusCode.CANCELLED)
            self.assertEqual(eof_cl_err.exception.reason, "closed")


if __name__ == "__main__":
    unittest.main()
