# SPDX-License-Identifier: MIT
"""Unit and fake-gRPC tests for A3 startup readiness preparation (`RunHandle.control()`, `Control._prepare_startup()`).

Runs completely offline (no C++ launcher binary required) using a real in-process `grpc.server`
paired with fake `Serve` NDJSON streams, plus direct `Control` protocol/run verification checks.
"""
from __future__ import annotations

from concurrent import futures
import json
import pathlib
import queue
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


def _make_serve_handler(
    address: str,
    run_id: str = "run-1",
    *,
    control_server_delay: float = 0.0,
    on_run_started: Optional[Callable[[_FakeProcess], None]] = None,
) -> Callable[[_FakeProcess, dict], None]:
    def handler(proc: _FakeProcess, cmd: dict) -> None:
        if cmd["command"] == "run":
            proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": run_id, "id": cmd["id"]})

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
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="r-hold")),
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
                        cmd, _make_serve_handler(srv.address, run_id=f"r-rel-{label}")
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
                        cmd, _make_serve_handler(srv_ns.address, run_id=f"r-ns-{ns_label}")
                    ),
                ):
                    with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                        with runner.start(start_paused=True) as run:
                            with self.assertRaises(ControlError) as err:
                                run.control(timeout=scaled(5.0))
                            self.assertEqual(err.exception.reason, "initial-hold-released")
                            self.assertFalse(run._initial_prep_done)

    def test_start_paused_detected_from_request_file_and_intent_dict(self) -> None:
        # Both request JSON and intent dict with start_paused=True must enforce initial hold.
        def watch_released(req: Any, ctx: Any, idx: int) -> Iterator[Any]:
            yield pb.Update(initial=_make_catalog([]))
            yield pb.Update(time=_make_time(available=True, now_ns=0, paused=False, running=True, holding=False, time_epoch=1))
            yield pb.Update(initial_done=True)
            _wait_cancelled(ctx)

        srv = self._start_server(run_id="r-req-sp", watch_handler=watch_released)
        with tempfile.TemporaryDirectory() as td:
            req_file = pathlib.Path(td) / "req.json"
            req_file.write_text(json.dumps({"vehicle_sil_run_request": 1, "start_paused": True}), encoding="utf-8")
            req_bom_file = pathlib.Path(td) / "req_bom.json"
            req_bom_file.write_bytes(
                b"\xef\xbb\xbf" + json.dumps({"vehicle_sil_run_request": 1, "start_paused": True}).encode("utf-8")
            )
            with mock.patch(
                "vehicle_sil_control.serve.subprocess.Popen",
                side_effect=lambda cmd, **kw: _FakeProcess(cmd, _make_serve_handler(srv.address, run_id="r-req-sp")),
            ):
                with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                    with runner.start(request=req_file) as r1:
                        with self.assertRaises(ControlError) as e1:
                            r1.control(timeout=scaled(5.0))
                        self.assertEqual(e1.exception.reason, "initial-hold-released")
                    with runner.start(request=req_bom_file) as r1b:
                        with self.assertRaises(ControlError) as e1b:
                            r1b.control(timeout=scaled(5.0))
                        self.assertEqual(e1b.exception.reason, "initial-hold-released")
                    with runner.start(intent={"start_paused": True}) as r2:
                        with self.assertRaises(ControlError) as e2:
                            r2.control(timeout=scaled(5.0))
                        self.assertEqual(e2.exception.reason, "initial-hold-released")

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

                srv_rem = self._start_server(run_id=f"r-{label}", watch_handler=_wh_rem)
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
                        cmd, _make_serve_handler(srv.address, run_id=f"r-tail-{label}")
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


if __name__ == "__main__":
    unittest.main()
