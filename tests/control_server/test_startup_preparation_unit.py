# SPDX-License-Identifier: MIT
"""Unit and fake-gRPC tests for A3 startup readiness preparation (`RunHandle.control()`, `Control._prepare_startup()`).

Runs completely offline (no C++ launcher binary required) using a real in-process `grpc.server`
paired with fake `Serve` NDJSON streams, plus direct `Control` protocol/run verification checks.
"""
from __future__ import annotations

from concurrent import futures
import json
import os
import pathlib
import queue
import re
import sys
import tempfile
import threading
import time
from types import MappingProxyType
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple
import unittest
from unittest import mock

import grpc

import vehicle_sil_control
from vehicle_sil_control import Control, ControlError, Launch, Peer, Serve, ServeError, SimTime, ms
from vehicle_sil_control._stubs import pb, rpc

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled  # noqa: E402


# ---------------------------------------------------------------------------
# Minimal fake Serve child process (Events v4 NDJSON)
# ---------------------------------------------------------------------------


class _FakeStdout:
    def __init__(self) -> None:
        self._q: queue.Queue[Optional[bytes]] = queue.Queue()
        self.closed = False

    def push_event(self, event: dict) -> None:
        self._q.put((json.dumps(event, separators=(",", ":")) + "\n").encode("utf-8"))

    def finish(self) -> None:
        self._q.put(None)

    def __iter__(self) -> Iterator[bytes]:
        while True:
            item = self._q.get()
            if item is None:
                return
            yield item

    def close(self) -> None:
        self.closed = True
        self.finish()


class _FakeStdin:
    def __init__(self, proc: "_FakeProcess") -> None:
        self._proc = proc
        self.closed = False
        self.commands: List[dict] = []

    def write(self, data: bytes) -> int:
        if self.closed:
            raise ValueError("I/O operation on closed file")
        for raw in data.splitlines():
            if raw.strip():
                cmd = json.loads(raw.decode("utf-8"))
                self.commands.append(cmd)
                self._proc._on_command(cmd)
        return len(data)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self._proc._on_stdin_eof()


class _FakeProcess:
    def __init__(self, argv: Sequence[str], on_command: Callable[["_FakeProcess", dict], None]) -> None:
        self.argv = list(argv)
        self.pid = 77777
        self.stdout = _FakeStdout()
        self.stdin = _FakeStdin(self)
        self.stderr = None
        self._handler = on_command
        self._done = threading.Event()
        self._rc: Optional[int] = None
        self.stdout.push_event({"event": "hello", "seq": 1, "t_ms": 0, "vehicle_sil_events": 4, "launcher": "fake-l"})
        self.stdout.push_event({"event": "status", "seq": 2, "t_ms": 0, "launcher_state": "ready"})

    def _on_command(self, cmd: dict) -> None:
        self._handler(self, cmd)

    def _on_stdin_eof(self) -> None:
        self._finish(0)

    def _finish(self, rc: int) -> None:
        if self._rc is None:
            self._rc = rc
            self.stdout.finish()
            self._done.set()

    def poll(self) -> Optional[int]:
        return self._rc

    def wait(self, timeout: Optional[float] = None) -> int:
        if not self._done.wait(timeout):
            import subprocess

            raise subprocess.TimeoutExpired(self.argv, timeout or 0.0)
        assert self._rc is not None
        return self._rc

    def kill(self) -> None:
        self._finish(-9)


# ---------------------------------------------------------------------------
# Helpers to build protobuf messages and fake gRPC ControlService
# ---------------------------------------------------------------------------


def _make_var(
    name: str,
    *,
    vtype: int = pb.VALUE_TYPE_REAL,
    causality: int = pb.CAUSALITY_INPUT,
    unit: str = "",
    items: Sequence[Tuple[str, int]] = (),
    builtin: bool = False,
) -> Any:
    return pb.VariableInfo(
        name=name,
        type=vtype,
        causality=causality,
        unit=unit,
        items=[pb.EnumItem(name=k, value=v) for k, v in items],
        builtin=builtin,
    )


def _make_peer_info(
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
            _make_var("ecu.connected", vtype=pb.VALUE_TYPE_BOOL, causality=pb.CAUSALITY_OUTPUT, builtin=True),
            _make_var("engine.throttle", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT, unit="%"),
            _make_var(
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


def _make_catalog(rows: Sequence[Tuple[str, int, str]]) -> Any:
    return pb.StartCatalog(
        rows=[pb.StartCatalog.Row(peer=p, connection=c, reason=r) for p, c, r in rows]
    )


def _make_time(
    *,
    available: bool = True,
    now_ns: int = 0,
    paused: bool = True,
    running: bool = False,
    ended: bool = False,
    holding: bool = False,
    time_epoch: int = 0,
    time_step_ns: int = 10_000_000,
) -> Any:
    return pb.TimeState(
        available=available,
        now_ns=now_ns,
        paused=paused,
        running=running,
        ended=ended,
        holding=holding,
        time_epoch=time_epoch,
        time_step_ns=time_step_ns,
    )


class _FakeControlServer:
    """In-process gRPC ControlService with programmable Ping/Watch/GetSnapshot/ListPeers."""

    def __init__(
        self,
        *,
        run_id: str = "run-1",
        server_version: str = "vehicle-sil control v1",
        vehicle_sil: Optional[str] = None,
        ping_delay: float = 0.0,
        watch_handler: Optional[Callable[[Any, Any, int], Iterator[Any]]] = None,
        snapshot_handler: Optional[Callable[[Any, Any], Any]] = None,
    ) -> None:
        self.run_id = run_id
        self.server_version = server_version
        self.vehicle_sil = vehicle_sil_control.__version__ if vehicle_sil is None else vehicle_sil
        self.ping_delay = ping_delay
        self.watch_handler = watch_handler
        self.snapshot_handler = snapshot_handler

        self.ping_calls: List[Dict[str, str]] = []
        self.watch_requests: List[Any] = []
        self.watch_deadlines: List[float] = []
        self.list_peers_calls = 0
        self.watch_exited = threading.Event()
        self.watch_exit_count = 0
        self._lock = threading.Lock()
        self._watch_index = 0

        outer = self

        class _Service(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                if outer.ping_delay > 0:
                    deadline = time.monotonic() + outer.ping_delay
                    while time.monotonic() < deadline and context.is_active():
                        time.sleep(0.01)
                with outer._lock:
                    outer.ping_calls.append(dict(context.invocation_metadata()))
                return pb.PingReply(
                    text=request.text,
                    server_version=outer.server_version,
                    vehicle_sil=outer.vehicle_sil,
                    run=outer.run_id,
                )

            def Watch(self, request: Any, context: Any) -> Iterator[Any]:
                with outer._lock:
                    idx = outer._watch_index
                    outer._watch_index += 1
                    outer.watch_requests.append(request)
                    outer.watch_deadlines.append(context.time_remaining())
                try:
                    assert outer.watch_handler is not None
                    yield from outer.watch_handler(request, context, idx)
                finally:
                    with outer._lock:
                        outer.watch_exit_count += 1
                        outer.watch_exited.set()

            def ListPeers(self, request: Any, context: Any) -> Any:
                with outer._lock:
                    outer.list_peers_calls += 1
                return pb.ListPeersReply()

            def GetSnapshot(self, request: Any, context: Any) -> Any:
                if outer.snapshot_handler is not None:
                    return outer.snapshot_handler(request, context)
                return pb.GetSnapshotReply(time=_make_time(), consistent=True, settled=True)

        self._server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
        rpc.add_ControlServiceServicer_to_server(_Service(), self._server)
        port = self._server.add_insecure_port("127.0.0.1:0")
        self._server.start()
        self.address = f"127.0.0.1:{port}"

    def stop(self) -> None:
        self._server.stop(0).wait()


def _wait_cancelled(context: Any, max_s: float = 10.0) -> None:
    """Keep a Watch stream open until the client cancels or deadline expires (event-driven)."""
    done = threading.Event()
    context.add_callback(done.set)
    done.wait(scaled(max_s))


_OMIT_START_PAUSED = object()


def _parse_cpp_like_request_start_paused(req_path: str) -> bool:
    """Mimic C++ `read_request_file` (UTF-8 BOM + trailing commas accepted) for fake-Launcher tests."""
    text = pathlib.Path(req_path).read_text(encoding="utf-8-sig")
    cleaned = re.sub(r",(\s*[}\]])", r"\1", text)
    data = json.loads(cleaned)
    return bool(isinstance(data, dict) and data.get("start_paused") is True)


def _make_serve_handler(
    address: str,
    run_id: str = "run-1",
    *,
    control_server_delay: float = 0.0,
    on_run_started: Optional[Callable[[_FakeProcess], None]] = None,
    start_paused: Any = False,
    on_run_cmd: Optional[Callable[[dict], None]] = None,
) -> Callable[[_FakeProcess, dict], None]:
    def handler(proc: _FakeProcess, cmd: dict) -> None:
        if cmd["command"] == "run":
            if on_run_cmd is not None:
                on_run_cmd(cmd)
            sp_val = start_paused(cmd) if callable(start_paused) else start_paused
            ev: Dict[str, Any] = {"event": "run_start", "seq": 10, "t_ms": 1, "run": run_id, "id": cmd["id"]}
            if sp_val is not _OMIT_START_PAUSED:
                ev["start_paused"] = sp_val
            proc.stdout.push_event(ev)

            def _emit_ctrl() -> None:
                if control_server_delay > 0:
                    time.sleep(control_server_delay)
                proc.stdout.push_event({
                    "event": "control_server",
                    "seq": 11,
                    "t_ms": 2,
                    "run": run_id,
                    "address": address,
                })
                if on_run_started is not None:
                    on_run_started(proc)

            if control_server_delay > 0:
                threading.Thread(target=_emit_ctrl, daemon=True).start()
            else:
                _emit_ctrl()
        elif cmd["command"] == "stop":
            proc.stdout.push_event({
                "event": "result",
                "seq": 20,
                "t_ms": 10,
                "run": cmd["run"],
                "launcher_ends": False,
                "status": {"launcher_state": "ready"},
                "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
            })

    return handler


class StartupPreparationTest(unittest.TestCase):
    """Comprehensive tests for A3 startup readiness preparation over real in-process gRPC."""

    def _start_server(self, **kwargs: Any) -> _FakeControlServer:
        srv = _FakeControlServer(**kwargs)
        self.addCleanup(srv.stop)
        return srv

    def test_multi_ecu_delayed_second_ecu_after_initial_done_and_immutable_handoff(self) -> None:
        second_gate = threading.Event()
        eng_peer = _make_peer_info("Engine", incarnation="e-1", connection_id=10, step_ns=10_000_000, sample_period_ns=10_000_000)
        dash_peer = _make_peer_info(
            "Dashboard",
            incarnation="d-1",
            connection_id=11,
            step_ns=5_000_000,
            sample_period_ns=0,
            schema=[_make_var("dashboard.rpm", vtype=pb.VALUE_TYPE_INTEGER, causality=pb.CAUSALITY_OUTPUT, unit="rpm")],
        )

        def watch_handler(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(peer=eng_peer)
            yield pb.Update(initial=_make_catalog([("Engine", 10, ""), ("Dashboard", 11, "")]))
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(time=_make_time(running=True, paused=False, now_ns=0))
            yield pb.Update(initial_done=True)
            # 2nd ECU arrives AFTER initial_done.
            second_gate.wait(scaled(5.0))
            yield pb.Update(peer=dash_peer)
            _wait_cancelled(ctx)

        def snapshot_handler(req: Any, ctx: Any) -> Any:
            return pb.GetSnapshotReply(
                time=_make_time(running=False, paused=True, now_ns=10_000_000),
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
                            values=[pb.Value(b=True), pb.Value(d=42.5), pb.Value(i=1)],
                        ),
                    )
                ],
            )

        srv = self._start_server(run_id="r-multi", watch_handler=watch_handler, snapshot_handler=snapshot_handler)

        def _release_second() -> None:
            # Wait until Watch has started on the server before delivering 2nd ECU.
            deadline = time.monotonic() + scaled(5.0)
            while not srv.watch_requests and time.monotonic() < deadline:
                time.sleep(0.01)
            second_gate.set()

        t = threading.Thread(target=_release_second, daemon=True)
        t.start()
        try:
            with mock.patch(
                "vehicle_sil_control.serve.subprocess.Popen",
                side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="r-multi")),
            ):
                with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                    with runner.start() as run:
                        with run.control(timeout=scaled(10.0)) as c:
                            # Exact RPC count & Watch flags verified.
                            self.assertEqual(len(srv.ping_calls), 1)
                            self.assertEqual(len(srv.watch_requests), 1)
                            wreq = srv.watch_requests[0]
                            self.assertEqual(list(wreq.peers), [])
                            self.assertFalse(wreq.values)
                            self.assertFalse(wreq.events)
                            self.assertFalse(wreq.operations)
                            self.assertFalse(wreq.availability)
                            self.assertTrue(wreq.time)
                            self.assertTrue(wreq.simulation)
                            self.assertTrue(wreq.start_catalog)
                            self.assertTrue(srv.watch_exited.wait(scaled(5.0)), "short-lived Watch must be cancelled on success")

                            # Complete immutable definitions handoff for A4.
                            self.assertIsInstance(c.prepared_peers, MappingProxyType)
                            self.assertEqual(list(c.prepared_peers.keys()), ["Engine", "Dashboard"])
                            self.assertEqual(c.prepared_peers["Engine"].connection_id, 10)
                            self.assertEqual(c.prepared_peers["Engine"].incarnation, "e-1")
                            self.assertEqual(c.prepared_peers["Engine"].step, ms(10))
                            self.assertEqual(c.prepared_peers["Engine"].sample_period, ms(10))
                            self.assertEqual(c.prepared_peers["Dashboard"].connection_id, 11)
                            self.assertEqual(c.prepared_peers["Dashboard"].step, ms(5))
                            self.assertEqual(c.prepared_peers["Dashboard"].sample_period, SimTime(0))
                            self.assertIsInstance(c.prepared_peers["Engine"].schema, tuple)
                            with self.assertRaises(TypeError):
                                c.prepared_peers["X"] = eng_peer  # type: ignore[index]
                            mode_var = next(v for v in c.prepared_peers["Engine"].schema if v.name == "engine.mode")
                            self.assertIsInstance(mode_var.items, MappingProxyType)
                            with self.assertRaises(TypeError):
                                mode_var.items["bad"] = 99  # type: ignore[index]

                            # Subsequent snapshot uses pre-populated schemas/enums with 0 extra Ping or ListPeers!
                            snap = c.snapshot(["Engine"])
                            self.assertEqual(snap.values["Engine"].values["engine.throttle"], 42.5)
                            self.assertEqual(snap.values["Engine"].text("engine.mode"), "drive")
                            self.assertEqual(len(srv.ping_calls), 1)
                            self.assertEqual(srv.list_peers_calls, 0)
        finally:
            second_gate.set()
            t.join(scaled(2.0))

    def test_missing_start_catalog_vs_confirmed_empty_start_catalog(self) -> None:
        # 1. Confirmed empty StartCatalog(rows=[]) succeeds once initial_done arrives.
        def watch_empty_ok(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([]))
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(time=_make_time(running=True, paused=False))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv_empty = self._start_server(run_id="r-empty", watch_handler=watch_empty_ok)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_empty.address, run_id="r-empty")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c:
                        self.assertEqual(dict(c.prepared_peers), {})
                        self.assertEqual(dict(c._start_catalog or {}), {})

        # 2. Missing StartCatalog (initial_done without Update.initial, then stream waits) -> times out and cleans up!
        def watch_missing_hang(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv_hang = self._start_server(run_id="r-miss-hang", watch_handler=watch_missing_hang)
        closed_channels: List[bool] = []
        orig_close = Control.close

        def _spy_close(self_c: Control) -> None:
            closed_channels.append(True)
            orig_close(self_c)

        with mock.patch.object(Control, "close", _spy_close), mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_hang.address, run_id="r-miss-hang")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with self.assertRaises(ControlError) as ctx_err:
                        run.control(timeout=0.25)
                    self.assertEqual(ctx_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
        self.assertTrue(srv_hang.watch_exited.wait(scaled(5.0)), "Watch subscription must be cancelled on timeout")
        self.assertEqual(len(closed_channels), 1, "Control channel must be closed on timeout")

        # 3. Missing StartCatalog followed by stream EOF -> fails immediately (stream-ended).
        def watch_missing_eof(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
            yield pb.Update(initial_done=True)

        srv_eof = self._start_server(run_id="r-miss-eof", watch_handler=watch_missing_eof)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_eof.address, run_id="r-miss-eof")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with self.assertRaises(ControlError) as eof_err:
                        run.control(timeout=scaled(5.0))
                    self.assertEqual(eof_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(eof_err.exception.reason, "stream-ended")

    def test_initial_holding_lifecycle_reacquisition_and_failed_first_attempt(self) -> None:
        hold_gate = threading.Event()
        hold_released = [False]

        def watch_handler(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 1, "")]))
            yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
            yield pb.Update(simulation=pb.SimulationState(available=True))
            if not hold_released[0]:
                # Before holding starts: paused=True, holding=False, time_epoch=0
                yield pb.Update(time=_make_time(available=True, now_ns=0, paused=True, running=False, holding=False, time_epoch=0))
                yield pb.Update(initial_done=True)
                hold_gate.wait(scaled(5.0))
                yield pb.Update(time=_make_time(available=True, now_ns=0, paused=True, running=False, holding=True, time_epoch=0))
            else:
                # Hold has been released and simulation is running past t=0!
                yield pb.Update(time=_make_time(available=True, now_ns=20_000_000, paused=False, running=True, holding=False, time_epoch=1))
                yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv = self._start_server(run_id="r-hold", watch_handler=watch_handler)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(
                cmd, _make_serve_handler(srv.address, run_id="r-hold", start_paused=True)
            ),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start(start_paused=True) as run:
                    # 1st attempt times out BEFORE holding arrives -> must NOT mark _initial_prep_done!
                    with self.assertRaises(ControlError) as to_err:
                        run.control(timeout=0.2)
                    self.assertEqual(to_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                    self.assertFalse(run._initial_prep_done)

                    # Now deliver holding -> 1st successful control() completes and marks _initial_prep_done = True.
                    hold_gate.set()
                    with run.control(timeout=scaled(5.0)) as c1:
                        self.assertTrue(run._initial_prep_done)
                        self.assertEqual(c1.prepared_peers["Engine"].connection_id, 1)

                    # Simulate hold release -> 2nd control() succeeds WITHOUT re-waiting for holding!
                    hold_released[0] = True
                    with run.control(timeout=scaled(5.0)) as c2:
                        self.assertEqual(c2.prepared_peers["Engine"].connection_id, 1)
                    # Fresh Ping + Watch executed for the 2nd control()
                    self.assertEqual(len(srv.ping_calls), 3)
                    self.assertEqual(len(srv.watch_requests), 3)

    def test_already_released_initial_hold_rejected_and_failed_first_does_not_bypass(self) -> None:
        cases = [
            ("running", _make_time(available=True, now_ns=0, paused=False, running=True, holding=False, time_epoch=0)),
            ("now_gt_0", _make_time(available=True, now_ns=10_000_000, paused=True, running=False, holding=False, time_epoch=0)),
            ("epoch_gt_0", _make_time(available=True, now_ns=0, paused=True, running=False, holding=False, time_epoch=1)),
        ]
        for label, bad_time in cases:
            with self.subTest(label=label):
                def watch_handler(req: Any, ctx: Any, idx: int, bt: Any = bad_time) -> Iterator[Any]:
                    yield pb.Update(initial=_make_catalog([("Engine", 1, "")]))
                    yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
                    yield pb.Update(simulation=pb.SimulationState(available=True))
                    yield pb.Update(time=bt)
                    yield pb.Update(initial_done=True)
                    _wait_cancelled(ctx)

                srv = self._start_server(run_id=f"r-rel-{label}", watch_handler=watch_handler)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd, _make_serve_handler(srv.address, run_id=f"r-rel-{label}", start_paused=True)
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start(start_paused=True) as run:
                            with self.assertRaises(ControlError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                            self.assertEqual(err.exception.reason, "initial-hold-released")
                            self.assertFalse(run._initial_prep_done)

        # Also test non-sticky holding: holding=True arrives, then released BEFORE initial_done (both running=True
        # and mid-sync holding=False at time_epoch=0) -> fails immediately!
        for ns_label, drop_time in (
            ("running_epoch1", _make_time(available=True, now_ns=0, paused=False, running=True, holding=False, time_epoch=1)),
            ("dropped_epoch0", _make_time(available=True, now_ns=0, paused=True, running=False, holding=False, time_epoch=0)),
        ):
            with self.subTest(label=ns_label):
                def watch_non_sticky(req: Any, ctx: Any, idx: int, dt: Any = drop_time) -> Iterator[Any]:
                    yield pb.Update(initial=_make_catalog([("Engine", 1, "")]))
                    yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
                    yield pb.Update(time=_make_time(available=True, now_ns=0, paused=True, running=False, holding=True, time_epoch=0))
                    yield pb.Update(time=dt)
                    yield pb.Update(initial_done=True)
                    _wait_cancelled(ctx)

                srv_ns = self._start_server(run_id=f"r-ns-{ns_label}", watch_handler=watch_non_sticky)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd, _make_serve_handler(srv_ns.address, run_id=f"r-ns-{ns_label}", start_paused=True)
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start(start_paused=True) as run:
                            with self.assertRaises(ControlError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.reason, "initial-hold-released")
                            self.assertFalse(run._initial_prep_done)

    def test_a3_01_authoritative_run_start_paused_trailing_comma_toctou_and_unknown_rejection(self) -> None:
        """A3-01 regression: single authoritative `run_start.start_paused` eliminates double-read drift."""
        def watch_released(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 1, "")]))
            yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
            yield pb.Update(
                time=_make_time(available=True, now_ns=10_000_000, paused=False, running=True, holding=False, time_epoch=1)
            )
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        def _effective_sp_from_cmd(cmd: dict) -> bool:
            if "request" in cmd:
                return _parse_cpp_like_request_start_paused(cmd["request"])
            intent = cmd.get("intent")
            return bool(isinstance(intent, dict) and intent.get("start_paused") is True)

        srv = self._start_server(run_id="r-a301", watch_handler=watch_released)
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            req_strict = td_path / "req_strict.json"
            req_strict.write_text('{"vehicle_sil_run_request":1,"start_paused":true}', encoding="utf-8")
            req_bom = td_path / "req_bom.json"
            req_bom.write_bytes(b'\xef\xbb\xbf{"vehicle_sil_run_request":1,"start_paused":true}')
            req_trailing_comma = td_path / "req_trailing_comma.json"
            req_trailing_comma.write_text('{"vehicle_sil_run_request":1,"start_paused":true,}', encoding="utf-8")
            req_false = td_path / "req_false.json"
            req_false.write_text('{"vehicle_sil_run_request":1,"start_paused":false}', encoding="utf-8")

            # TOCTOU files swapped atomically upon receiving `run` before C++ reader reads them!
            swap_f_to_t = td_path / "swap_f_to_t.json"
            swap_f_to_t.write_text('{"vehicle_sil_run_request":1,"start_paused":false}', encoding="utf-8")
            swap_t_to_f = td_path / "swap_t_to_f.json"
            swap_t_to_f.write_text('{"vehicle_sil_run_request":1,"start_paused":true}', encoding="utf-8")

            def _swap_before_cpp_reads(cmd: dict) -> None:
                req = cmd.get("request")
                if req == str(swap_f_to_t):
                    tmp = td_path / "swap_f_to_t.tmp"
                    tmp.write_text('{"vehicle_sil_run_request":1,"start_paused":true}', encoding="utf-8")
                    os.replace(tmp, swap_f_to_t)
                elif req == str(swap_t_to_f):
                    tmp = td_path / "swap_t_to_f.tmp"
                    tmp.write_text('{"vehicle_sil_run_request":1,"start_paused":false}', encoding="utf-8")
                    os.replace(tmp, swap_t_to_f)

            handler = _make_serve_handler(
                srv.address,
                run_id="r-a301",
                start_paused=_effective_sp_from_cmd,
                on_run_cmd=_swap_before_cpp_reads,
            )
            with mock.patch(
                "vehicle_sil_control.serve.subprocess.Popen",
                side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler),
            ):
                # 1. Serve.start across strict JSON, BOM JSON, trailing-comma JSON, kwarg, intent, and TOCTOU both ways.
                with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                    for label, kwargs in (
                        ("strict_json_true", {"request": req_strict}),
                        ("bom_json_true", {"request": req_bom}),
                        ("trailing_comma_json_true", {"request": req_trailing_comma}),
                        ("kwarg_true", {"start_paused": True}),
                        ("intent_true", {"intent": {"start_paused": True}}),
                        ("toctou_false_to_true", {"request": swap_f_to_t}),
                    ):
                        with self.subTest(serve_case=label):
                            with runner.start(**kwargs) as run:
                                with self.assertRaises(ControlError) as err:
                                    run.control(timeout=scaled(5.0))
                                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                                self.assertEqual(err.exception.reason, "initial-hold-released")
                                self.assertFalse(run._initial_prep_done)

                    # Effective start_paused=False (strict false, kwarg false, intent false, TOCTOU true->false):
                    # must NOT wait for initial hold and succeeds even when running=True, holding=False, now=10ms!
                    for label, kwargs in (
                        ("strict_json_false", {"request": req_false}),
                        ("kwarg_false", {"start_paused": False}),
                        ("intent_false", {"intent": {"start_paused": False}}),
                        ("toctou_true_to_false", {"request": swap_t_to_f}),
                    ):
                        with self.subTest(serve_false_case=label):
                            with runner.start(**kwargs) as run:
                                with run.control(timeout=scaled(5.0)) as c:
                                    self.assertEqual(c.prepared_peers["Engine"].connection_id, 1)
                                    self.assertTrue(run._initial_prep_done)

                # 2. Launch mirrors Serve.start for trailing-comma JSON, BOM, intent, kwarg, and effective false.
                for label, kwargs, expect_reject in (
                    ("launch_trailing_comma_true", {"request": req_trailing_comma}, True),
                    ("launch_bom_true", {"request": req_bom}, True),
                    ("launch_kwarg_true", {"start_paused": True}, True),
                    ("launch_intent_true", {"intent": {"start_paused": True}}, True),
                    ("launch_kwarg_false", {"start_paused": False}, False),
                    ("launch_request_false", {"request": req_false}, False),
                ):
                    with self.subTest(launch_case=label):
                        with Launch("/fake/launch", "sim.yaml", **kwargs) as launch:
                            if expect_reject:
                                with self.assertRaises(ControlError) as err:
                                    launch.control(timeout=scaled(5.0))
                                self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                                self.assertEqual(err.exception.reason, "initial-hold-released")
                            else:
                                with launch.control(timeout=scaled(5.0)) as c:
                                    self.assertEqual(c.prepared_peers["Engine"].connection_id, 1)

        # 3. Missing / non-bool `start_paused` on `run_start` MUST fail with `unknown-start-paused` before gRPC!
        srv_unused = self._start_server(run_id="r-a301-bad", watch_handler=watch_released)
        for bad_label, bad_val in (
            ("omitted", _OMIT_START_PAUSED),
            ("none", None),
            ("str_true", "true"),
            ("int_one", 1),
        ):
            with self.subTest(unknown_start_paused=bad_label):
                bad_handler = _make_serve_handler(srv_unused.address, run_id="r-a301-bad", start_paused=bad_val)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(cmd, bad_handler),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start() as run:
                            with self.assertRaises(ServeError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.reason, "unknown-start-paused")
                            self.assertFalse(run._initial_prep_done)
        self.assertEqual(srv_unused.ping_calls, [])
        self.assertEqual(srv_unused.watch_requests, [])

    def test_arrival_order_inversion_placeholder_older_conn_and_empty_schema(self) -> None:
        # PeerInfo arrives BEFORE StartCatalog; includes placeholder (conn=0), older conn=1 + disconnect at 1,
        # then matching conn=2 with 0 declared variables (valid empty schema!).
        def watch_peer_before_catalog(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=False, connected=False, connection_id=0, incarnation="", schema=[]))
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=True, connection_id=1, incarnation="old", schema=[]))
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=False, connection_id=1, incarnation="old", schema=[]))
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=True, connection_id=2, incarnation="new", schema=[]))
            yield pb.Update(initial=_make_catalog([("Engine", 2, "")]))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv1 = self._start_server(run_id="r-ord1", watch_handler=watch_peer_before_catalog)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv1.address, run_id="r-ord1")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c:
                        self.assertEqual(c.prepared_peers["Engine"].connection_id, 2)
                        self.assertEqual(c.prepared_peers["Engine"].incarnation, "new")
                        self.assertEqual(c.prepared_peers["Engine"].schema, ())

        # StartCatalog BEFORE PeerInfo (placeholder then older conn then matching conn).
        def watch_catalog_before_peer(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 3, "")]))
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=False, connected=False, connection_id=0, incarnation="", schema=[]))
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=True, connection_id=2, incarnation="old2"))
            yield pb.Update(initial_done=True)
            yield pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=True, connection_id=3, incarnation="cur3"))
            _wait_cancelled(ctx)

        srv2 = self._start_server(run_id="r-ord2", watch_handler=watch_catalog_before_peer)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv2.address, run_id="r-ord2")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with run.control(timeout=scaled(5.0)) as c:
                        self.assertEqual(c.prepared_peers["Engine"].connection_id, 3)
                        self.assertEqual(c.prepared_peers["Engine"].incarnation, "cur3")

        # Older connection removed_peer is arrival-order independent across all 3 orderings with StartCatalog(conn=2),
        # and removed_peer without a prior PeerInfo still succeeds when a live PeerInfo(has_agent=True, conn>0) arrives
        # before initial_done (R2b).
        removed_orders = [
            (
                "peer1_rem_peer2_cat2",
                2,
                "new2",
                [
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, connected=False)),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=2, incarnation="new2")),
                    pb.Update(initial=_make_catalog([("Engine", 2, "")])),
                    pb.Update(initial_done=True),
                ],
            ),
            (
                "peer1_rem_cat2_peer2",
                2,
                "new2",
                [
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, connected=False)),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial=_make_catalog([("Engine", 2, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=2, incarnation="new2")),
                    pb.Update(initial_done=True),
                ],
            ),
            (
                "cat2_peer1_rem_peer2",
                2,
                "new2",
                [
                    pb.Update(initial=_make_catalog([("Engine", 2, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, connected=False)),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=2, incarnation="new2")),
                    pb.Update(initial_done=True),
                ],
            ),
            (
                "rem_without_peer_peer1_cat1",
                1,
                "live1",
                [
                    pb.Update(removed_peer="Engine"),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, incarnation="live1")),
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(initial_done=True),
                ],
            ),
            (
                "rem_without_peer_cat1_peer1",
                1,
                "live1",
                [
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, incarnation="live1")),
                    pb.Update(initial_done=True),
                ],
            ),
        ]
        for label, expected_conn, expected_inc, seq in removed_orders:
            with self.subTest(removed_order=label):
                def _wh_rem(req: Any, ctx: Any, idx: int, updates: Sequence[Any] = seq) -> Iterator[Any]:
                    for u in updates:
                        yield u
                    _wait_cancelled(ctx)

                def _snap_rem(req: Any, ctx: Any, inc: str = expected_inc) -> Any:
                    return pb.GetSnapshotReply(
                        time=_make_time(),
                        consistent=True,
                        settled=True,
                        values=[
                            pb.PeerValues(
                                peer="Engine",
                                incarnation=inc,
                                connected=True,
                                virtual_time=True,
                                settled=True,
                            )
                        ],
                    )

                srv_rem = self._start_server(run_id=f"r-{label}", watch_handler=_wh_rem, snapshot_handler=_snap_rem)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd, _make_serve_handler(srv_rem.address, run_id=f"r-{label}")
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start() as run:
                            with run.control(timeout=scaled(5.0)) as c:
                                self.assertEqual(c.prepared_peers["Engine"].connection_id, expected_conn)
                                self.assertEqual(c.prepared_peers["Engine"].incarnation, expected_inc)
                                # Next valid operation after preparation succeeds with pre-populated schemas.
                                c.snapshot(["Engine"])
                                self.assertEqual(srv_rem.list_peers_calls, 0)

    def test_invalid_catalog_peer_definitions_and_lifecycle_conflicts_fail(self) -> None:
        scenarios: List[Tuple[str, Sequence[Any], str]] = [
            (
                "empty_catalog_peer",
                [pb.Update(initial=_make_catalog([("", 1, "")])), pb.Update(initial_done=True)],
                "invalid-start-catalog",
            ),
            (
                "duplicate_catalog_peer",
                [pb.Update(initial=_make_catalog([("Engine", 1, ""), ("Engine", 2, "")])), pb.Update(initial_done=True)],
                "invalid-start-catalog",
            ),
            (
                "catalog_row_reason",
                [pb.Update(initial=_make_catalog([("Engine", 0, "participant-start-timeout")])), pb.Update(initial_done=True)],
                "participant-start-timeout",
            ),
            (
                "catalog_zero_connection",
                [pb.Update(initial=_make_catalog([("Engine", 0, "")])), pb.Update(initial_done=True)],
                "invalid-start-catalog",
            ),
            (
                "conflicting_second_catalog",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(initial=_make_catalog([("Engine", 2, "")])),
                    pb.Update(initial_done=True),
                ],
                "conflicting-start-catalog",
            ),
            (
                "newer_connection_id",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=2)),
                    pb.Update(initial_done=True),
                ],
                "connection-changed",
            ),
            (
                "disconnect_at_expected_connection",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, connected=True)),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, connected=False)),
                    pb.Update(initial_done=True),
                ],
                "peer-disconnected",
            ),
            (
                "removed_peer_after_catalog",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1)),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial_done=True),
                ],
                "peer-removed",
            ),
            (
                "removed_peer_before_catalog",
                [
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1)),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(initial_done=True),
                ],
                "peer-removed",
            ),
            (
                "removed_peer_after_catalog_without_peer",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial_done=True),
                ],
                "peer-removed",
            ),
            (
                "removed_peer_after_catalog_without_peer_before_initial_done",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(removed_peer="Engine"),
                ],
                "peer-removed",
            ),
            (
                "removed_peer_before_catalog_without_peer",
                [
                    pb.Update(removed_peer="Engine"),
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(initial_done=True),
                ],
                "peer-removed",
            ),
            (
                "removed_peer_without_peer_placeholder_does_not_clear",
                [
                    pb.Update(removed_peer="Engine"),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            has_agent=False,
                            connected=False,
                            connection_id=0,
                            incarnation="",
                            schema=[],
                        )
                    ),
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(initial_done=True),
                ],
                "peer-removed",
            ),
            (
                "connection_without_agent",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", has_agent=False, connected=True, connection_id=1)),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "agent_with_zero_connection_id",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", has_agent=True, connected=True, connection_id=0)),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "duplicate_enum_item_name",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[
                                _make_var(
                                    "engine.mode",
                                    vtype=pb.VALUE_TYPE_ENUM,
                                    items=[("off", 0), ("off", 1)],
                                )
                            ],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "empty_enum_item_name",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[
                                _make_var(
                                    "engine.mode",
                                    vtype=pb.VALUE_TYPE_ENUM,
                                    items=[("", 0)],
                                )
                            ],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "empty_enum_items_list",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[_make_var("engine.mode", vtype=pb.VALUE_TYPE_ENUM, items=[])],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "empty_incarnation",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", incarnation="", connection_id=1)),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "duplicate_variable_name",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[_make_var("dup"), _make_var("dup")],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "unspecified_value_type",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[_make_var("bad.type", vtype=pb.VALUE_TYPE_UNSPECIFIED)],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "unspecified_causality",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(
                        peer=_make_peer_info(
                            "Engine",
                            connection_id=1,
                            schema=[_make_var("bad.caus", causality=pb.CAUSALITY_UNSPECIFIED)],
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
            (
                "empty_variable_name",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1, schema=[_make_var("")])),
                    pb.Update(initial_done=True),
                ],
                "invalid-peer",
            ),
        ]

        for label, updates, expected_reason in scenarios:
            with self.subTest(label=label):
                def _wh(req: Any, ctx: Any, idx: int, seq: Sequence[Any] = updates) -> Iterator[Any]:
                    for u in seq:
                        yield u
                    _wait_cancelled(ctx)

                srv = self._start_server(run_id=f"r-bad-{label}", watch_handler=_wh)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd, _make_serve_handler(srv.address, run_id=f"r-bad-{label}")
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start() as run:
                            with self.assertRaises(ControlError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                            self.assertEqual(err.exception.reason, expected_reason)

    def test_ping_run_id_and_protocol_version_mismatch_reject_before_watch(self) -> None:
        def watch_never(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial_done=True)

        # 1. Old/other Run ID returned by Ping -> FAILED_PRECONDITION reason="run-changed", Watch never opened!
        srv_run = self._start_server(run_id="other-run", watch_handler=watch_never)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_run.address, run_id="expected-run")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with self.assertRaises(ControlError) as err:
                        run.control(timeout=scaled(5.0))
                    self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(err.exception.reason, "run-changed")
                    self.assertEqual(srv_run.watch_requests, [])

        # 2. Protocol server_version mismatch -> FAILED_PRECONDITION, Watch never opened!
        srv_ver = self._start_server(run_id="r-ver", server_version="vehicle-sil control v99", watch_handler=watch_never)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv_ver.address, run_id="r-ver")),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    with self.assertRaises(ControlError) as err:
                        run.control(timeout=scaled(5.0))
                    self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertIn("protocol version", str(err.exception))
                    self.assertEqual(srv_ver.watch_requests, [])

    def test_termination_and_failure_at_sync_tail_never_succeeds(self) -> None:
        # Terminal updates arriving BEFORE, ALONGSIDE, or RIGHT AFTER matching peer/catalog before initial_done!
        tail_cases = [
            (
                "sim_ended_after_match_before_initial_done",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1)),
                    pb.Update(time=_make_time(available=True, now_ns=0, paused=True, running=False, holding=True)),
                    pb.Update(simulation=pb.SimulationState(available=True, ended=True)),
                    pb.Update(initial_done=True),
                ],
                "not-running",
            ),
            (
                "sim_failed_participant_after_match_before_initial_done",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1)),
                    pb.Update(
                        simulation=pb.SimulationState(
                            available=True,
                            failed_participant="Engine",
                            failed_state="Stopped",
                            failure_reason="exited unexpectedly",
                        )
                    ),
                    pb.Update(initial_done=True),
                ],
                "participant-failed",
            ),
            (
                "time_ended_after_match_before_initial_done",
                [
                    pb.Update(initial=_make_catalog([("Engine", 1, "")])),
                    pb.Update(peer=_make_peer_info("Engine", connection_id=1)),
                    pb.Update(time=_make_time(available=True, now_ns=0, paused=False, running=False, ended=True)),
                    pb.Update(initial_done=True),
                ],
                "not-running",
            ),
        ]

        for label, updates, expected_reason in tail_cases:
            with self.subTest(label=label):
                def _wh(req: Any, ctx: Any, idx: int, seq: Sequence[Any] = updates) -> Iterator[Any]:
                    for u in seq:
                        yield u
                    _wait_cancelled(ctx)

                srv = self._start_server(run_id=f"r-tail-{label}", watch_handler=_wh)
                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd, _make_serve_handler(srv.address, run_id=f"r-tail-{label}", start_paused=True)
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start(start_paused=True) as run:
                            with self.assertRaises(ControlError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                            self.assertEqual(err.exception.reason, expected_reason)
                            self.assertFalse(run._initial_prep_done)

        # RunHandle settled result arriving while Watch is blocked wakes & fails promptly (no full timeout wait!).
        watch_started = threading.Event()
        proc_box: List[_FakeProcess] = []

        def watch_hang(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            watch_started.set()
            _wait_cancelled(ctx)
            return
            yield  # pragma: no cover

        srv_settle = self._start_server(run_id="r-settle", watch_handler=watch_hang)

        def _make_proc(cmd: Sequence[str], **kw: Any) -> _FakeProcess:
            p = _FakeProcess(cmd, _make_serve_handler(srv_settle.address, run_id="r-settle"))
            proc_box.append(p)
            return p

        def _push_result_once_watching() -> None:
            if watch_started.wait(scaled(5.0)):
                proc_box[0].stdout.push_event({
                    "event": "result",
                    "seq": 25,
                    "t_ms": 5,
                    "run": "r-settle",
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "failed", "simulation": "failed", "end": "failed", "participants": []},
                })

        t = threading.Thread(target=_push_result_once_watching, daemon=True)
        t.start()
        try:
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=_make_proc):
                with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                    with runner.start() as run:
                        t0 = time.monotonic()
                        with self.assertRaises(ControlError) as err:
                            run.control(timeout=scaled(30.0))
                        elapsed = time.monotonic() - t0
                        self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                        self.assertEqual(err.exception.reason, "not-running")
                        self.assertLess(elapsed, scaled(5.0))
        finally:
            t.join(scaled(2.0))

    def test_single_monotonic_deadline_carries_budget_across_event_ping_and_watch(self) -> None:
        def watch_hang(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            _wait_cancelled(ctx)
            return
            yield  # pragma: no cover

        ev_delay = 0.12
        ping_delay = 0.12
        total_budget = ev_delay + ping_delay + scaled(0.35)
        srv = self._start_server(run_id="r-budget", ping_delay=ping_delay, watch_handler=watch_hang)

        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(
                cmd, _make_serve_handler(srv.address, run_id="r-budget", control_server_delay=ev_delay)
            ),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as run:
                    t0 = time.monotonic()
                    with self.assertRaises(ControlError) as err:
                        run.control(timeout=total_budget)
                    elapsed = time.monotonic() - t0
                    self.assertEqual(err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                    self.assertLess(elapsed, total_budget + scaled(2.0))
                    self.assertEqual(len(srv.watch_deadlines), 1)
                    # Watch got only the remaining budget after control_server wait + Ping delay!
                    self.assertLess(srv.watch_deadlines[0], total_budget - 0.15)
        self.assertTrue(srv.watch_exited.wait(scaled(5.0)))

    def test_unlisted_optional_ecu_and_no_values_do_not_block_startup(self) -> None:
        def watch_optional(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([("Engine", 1, "")]))
            yield pb.Update(peer=_make_peer_info("OptionalEcu", has_agent=False, connected=False, connection_id=0, incarnation="", schema=[]))
            yield pb.Update(peer=_make_peer_info("OptionalEcu", has_agent=True, connected=False, connection_id=9, incarnation="opt-1"))
            yield pb.Update(removed_peer="OptionalEcu")
            yield pb.Update(peer=_make_peer_info("Engine", connection_id=1))
            yield pb.Update(simulation=pb.SimulationState(available=True))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv = self._start_server(run_id="r-opt", watch_handler=watch_optional)
        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="r-opt")),
        ):
            with Launch("/fake/launch", "sim.yaml") as launch:
                with launch.control(timeout=scaled(5.0)) as c:
                    self.assertEqual(list(c.prepared_peers.keys()), ["Engine"])
                    self.assertNotIn("OptionalEcu", c.prepared_peers)
                    self.assertFalse(srv.watch_requests[0].values)

    def test_a3_02_deadline_rechecked_after_watch_freeze_and_before_commit(self) -> None:
        """A3-02 regression (deterministic monotonic clock, 10 ECUs x 300 vars):
        shared deadline is re-checked after definition freezing in client._prepare_startup()
        and before committing `_initial_prep_done = True` in RunHandle.control()."""
        import vehicle_sil_control.client as client_mod

        ecu_names = [f"Ecu{i}" for i in range(1, 11)]
        large_peers = [
            _make_peer_info(
                name,
                incarnation=f"inc-{idx}",
                connection_id=idx,
                schema=[
                    _make_var(f"var_{j}", vtype=pb.VALUE_TYPE_REAL, causality=pb.CAUSALITY_INPUT)
                    if j % 10 != 0
                    else _make_var(
                        f"enum_{j}",
                        vtype=pb.VALUE_TYPE_ENUM,
                        causality=pb.CAUSALITY_INPUT,
                        items=[("off", 0), ("on", 1)],
                    )
                    for j in range(300)
                ],
            )
            for idx, name in enumerate(ecu_names, start=1)
        ]
        large_catalog = _make_catalog([(name, idx, "") for idx, name in enumerate(ecu_names, start=1)])

        real_monotonic = time.monotonic
        caller_tid = threading.get_ident()
        budget_s = scaled(5.0)
        base_t = 1000.0
        deadline_t = base_t + budget_s

        def _make_clock(box: List[float]) -> Callable[[], float]:
            def _clock() -> float:
                if threading.get_ident() == caller_tid:
                    return box[0]
                return real_monotonic()

            return _clock

        # Helper: run one scenario with controlled clock & configurable hold release on retry.
        def _build_watch_handler(hold_released: List[bool]) -> Callable[[Any, Any, int], Iterator[Any]]:
            def _wh(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
                if not hold_released[0]:
                    yield pb.Update(
                        time=_make_time(available=True, now_ns=0, paused=True, running=False, holding=True, time_epoch=0)
                    )
                else:
                    yield pb.Update(
                        time=_make_time(
                            available=True, now_ns=10_000_000, paused=False, running=True, holding=False, time_epoch=1
                        )
                    )
                yield pb.Update(simulation=pb.SimulationState(available=True))
                yield pb.Update(initial_done=True)
                for p in large_peers:
                    yield pb.Update(peer=p)
                # Final notification: StartCatalog arrives just before deadline.
                yield pb.Update(initial=large_catalog)
                _wait_cancelled(ctx)

            return _wh

        # Case 1: Clock stays < deadline through freeze and commit -> normal control succeeds,
        #         _initial_prep_done=True, and 2nd control() succeeds after hold release.
        hold_rel_ok = [False]
        srv_ok = self._start_server(run_id="r-a302-ok", watch_handler=_build_watch_handler(hold_rel_ok))
        fake_now_ok = [base_t]
        orig_freeze = client_mod._freeze_peer

        def _freeze_within_budget(peer: Peer) -> Peer:
            fake_now_ok[0] = deadline_t - 0.002  # 2 ms before deadline
            return orig_freeze(peer)

        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(
                cmd, _make_serve_handler(srv_ok.address, run_id="r-a302-ok", start_paused=True)
            ),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start(start_paused=True) as run:
                    _ = run.address
                    with mock.patch("time.monotonic", side_effect=_make_clock(fake_now_ok)), \
                         mock.patch.object(client_mod, "_freeze_peer", side_effect=_freeze_within_budget):
                        with run.control(timeout=budget_s) as c1:
                            self.assertTrue(run._initial_prep_done)
                            self.assertEqual(len(c1.prepared_peers), 10)
                            self.assertEqual(len(c1.prepared_peers["Ecu1"].schema), 300)
                    hold_rel_ok[0] = True
                    with run.control(timeout=scaled(5.0)) as c2:
                        self.assertEqual(len(c2.prepared_peers), 10)

        # Case 2: Final Watch notification arrives before deadline, clock crosses deadline during
        #         definition freeze (inside _prepare_startup, before return) -> DEADLINE_EXCEEDED,
        #         Watch cancelled, channel closed, _initial_prep_done stays False, immediate retry
        #         after hold release fails with initial-hold-released!
        hold_rel_freeze = [False]
        srv_freeze = self._start_server(run_id="r-a302-freeze", watch_handler=_build_watch_handler(hold_rel_freeze))
        fake_now_freeze = [base_t]
        closed_count_freeze = [0]
        orig_close = Control.close
        created_ctrls_freeze: List[Control] = []
        orig_init = Control.__init__

        def _spy_init_freeze(self_c: Control, *args: Any, **kwargs: Any) -> None:
            orig_init(self_c, *args, **kwargs)
            created_ctrls_freeze.append(self_c)

        def _spy_close_freeze(self_c: Control) -> None:
            closed_count_freeze[0] += 1
            orig_close(self_c)

        def _freeze_crossing_deadline(peer: Peer) -> Peer:
            if peer.participant == "Ecu10":
                fake_now_freeze[0] = deadline_t + 0.010  # cross deadline during final freeze!
            return orig_freeze(peer)

        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(
                cmd, _make_serve_handler(srv_freeze.address, run_id="r-a302-freeze", start_paused=True)
            ),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start(start_paused=True) as run:
                    _ = run.address
                    with mock.patch("time.monotonic", side_effect=_make_clock(fake_now_freeze)), \
                         mock.patch.object(client_mod, "_freeze_peer", side_effect=_freeze_crossing_deadline), \
                         mock.patch.object(Control, "__init__", _spy_init_freeze), \
                         mock.patch.object(Control, "close", _spy_close_freeze):
                        with self.assertRaises(ControlError) as err:
                            run.control(timeout=budget_s)
                        self.assertEqual(err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                    self.assertTrue(srv_freeze.watch_exited.wait(scaled(5.0)))
                    self.assertEqual(closed_count_freeze[0], 1)
                    self.assertEqual(dict(created_ctrls_freeze[-1].prepared_peers), {})
                    self.assertFalse(run._initial_prep_done)

                    # Immediate retry after external hold release MUST still be rejected!
                    hold_rel_freeze[0] = True
                    with self.assertRaises(ControlError) as retry_err:
                        run.control(timeout=scaled(5.0))
                    self.assertEqual(retry_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(retry_err.exception.reason, "initial-hold-released")
                    self.assertFalse(run._initial_prep_done)

        # Case 3: Watch + _prepare_startup finish before deadline, clock crosses deadline AFTER
        #         _prepare_startup returns and BEFORE `with self._serve._changed:` commit in serve.py ->
        #         DEADLINE_EXCEEDED, Watch cancelled, channel closed, _initial_prep_done stays False,
        #         immediate retry after hold release fails with initial-hold-released!
        hold_rel_commit = [False]
        srv_commit = self._start_server(run_id="r-a302-commit", watch_handler=_build_watch_handler(hold_rel_commit))
        fake_now_commit = [base_t]
        closed_count_commit = [0]
        orig_prepare = Control._prepare_startup

        def _prepare_then_expire(self_c: Control, *args: Any, **kwargs: Any) -> None:
            orig_prepare(self_c, *args, **kwargs)
            # _prepare_startup completed while clock was still < deadline; now advance past deadline
            # before RunHandle.control() re-acquires `with self._serve._changed:`.
            fake_now_commit[0] = deadline_t + 0.005

        def _spy_close_commit(self_c: Control) -> None:
            closed_count_commit[0] += 1
            orig_close(self_c)

        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(
                cmd, _make_serve_handler(srv_commit.address, run_id="r-a302-commit", start_paused=True)
            ),
        ):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start(start_paused=True) as run:
                    _ = run.address
                    with mock.patch("time.monotonic", side_effect=_make_clock(fake_now_commit)), \
                         mock.patch.object(Control, "_prepare_startup", _prepare_then_expire), \
                         mock.patch.object(Control, "close", _spy_close_commit):
                        with self.assertRaises(ControlError) as err:
                            run.control(timeout=budget_s)
                        self.assertEqual(err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                    self.assertTrue(srv_commit.watch_exited.wait(scaled(5.0)))
                    self.assertEqual(closed_count_commit[0], 1)
                    self.assertFalse(run._initial_prep_done)

                    # Immediate retry after external hold release MUST still be rejected!
                    hold_rel_commit[0] = True
                    with self.assertRaises(ControlError) as retry_err:
                        run.control(timeout=scaled(5.0))
                    self.assertEqual(retry_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(retry_err.exception.reason, "initial-hold-released")
                    self.assertFalse(run._initial_prep_done)

        # Case 4 (prior success preservation): after 1st control() succeeds (_initial_prep_done=True),
        #         a 2nd control() expiring after Watch (both freeze expiry AND commit expiry) raises
        #         DEADLINE_EXCEEDED, closes its channel, and MUST NOT erase _initial_prep_done;
        #         a 3rd control() after hold release still succeeds without re-waiting for holding!
        for sub_label, expiry_mode in (("freeze_expiry", "freeze"), ("commit_expiry", "commit")):
            with self.subTest(prior_success=sub_label):
                hold_rel_prev = [False]
                srv_prev = self._start_server(
                    run_id=f"r-a302-prev-{sub_label}", watch_handler=_build_watch_handler(hold_rel_prev)
                )
                fake_now_prev = [base_t]
                closed_prev = [0]

                def _spy_close_prev(self_c: Control) -> None:
                    closed_prev[0] += 1
                    orig_close(self_c)

                def _freeze_expire_prev(peer: Peer) -> Peer:
                    if peer.participant == "Ecu10":
                        fake_now_prev[0] = deadline_t + 0.010
                    return orig_freeze(peer)

                def _prepare_expire_prev(self_c: Control, *args: Any, **kwargs: Any) -> None:
                    orig_prepare(self_c, *args, **kwargs)
                    fake_now_prev[0] = deadline_t + 0.010

                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda cmd, **kw: _FakeProcess(
                        cmd,
                        _make_serve_handler(srv_prev.address, run_id=f"r-a302-prev-{sub_label}", start_paused=True),
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start(start_paused=True) as run:
                            # 1st control() succeeds -> _initial_prep_done = True.
                            with run.control(timeout=scaled(5.0)) as c1:
                                self.assertTrue(run._initial_prep_done)
                                self.assertEqual(len(c1.prepared_peers), 10)

                            # Release initial hold externally.
                            hold_rel_prev[0] = True
                            srv_prev.watch_exited.clear()

                            # 2nd control() expires after Watch -> DEADLINE_EXCEEDED, channel closed,
                            # _initial_prep_done remains True!
                            patch_target = (
                                mock.patch.object(client_mod, "_freeze_peer", side_effect=_freeze_expire_prev)
                                if expiry_mode == "freeze"
                                else mock.patch.object(Control, "_prepare_startup", _prepare_expire_prev)
                            )
                            with mock.patch("time.monotonic", side_effect=_make_clock(fake_now_prev)), \
                                 patch_target, \
                                 mock.patch.object(Control, "close", _spy_close_prev):
                                with self.assertRaises(ControlError) as err2:
                                    run.control(timeout=budget_s)
                                self.assertEqual(err2.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                            self.assertTrue(srv_prev.watch_exited.wait(scaled(5.0)))
                            self.assertEqual(closed_prev[0], 1)
                            self.assertTrue(run._initial_prep_done)

                            # 3rd control() still succeeds without re-waiting for initial hold!
                            with run.control(timeout=scaled(5.0)) as c3:
                                self.assertEqual(len(c3.prepared_peers), 10)
                                self.assertTrue(run._initial_prep_done)


if __name__ == "__main__":
    unittest.main()
