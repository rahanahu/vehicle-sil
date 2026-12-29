"""Runtime protocols, resident process state, multiplexed run handle, and resident stdout demuxing."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from vehicle_sil_control.protocol import EVENTS_FORMAT

from . import process
from .launcher import command_line, stop_command_line
from .runtime_protocol import (
    ConfigInspection,
    HotDecision,
    RunSpec,
    accept_execution_status,
    decode_stdout_event,
    events_format_problem,
    extract_startup_error,
    next_run_state,
    track_event_seq,
)


class RunSink(Protocol):
    """Normalized run lifecycle callbacks delivered by a runtime to the GUI server."""

    def on_stdout_line(self, line: str | None) -> None: ...

    def on_stdout_event(self, event: dict, size: int) -> None: ...

    def on_stderr_line(self, line: str) -> None: ...

    def on_problem(self, code: str, message: str, detail: object = None) -> None: ...

    def on_process_exited(self, returncode: int | None) -> None: ...

    async def on_run_finished(self, *, output_cut: bool = False, launcher_alive: bool = False) -> None: ...

    async def on_run_cleanup(self) -> None: ...


class RunHandle(Protocol):
    """Control handle for one started run."""

    waits_for_check: bool

    @property
    def pid(self) -> int | None: ...

    @property
    def run_id(self) -> str | None: ...

    @property
    def mode(self) -> str: ...

    @property
    def control_token(self) -> str | None: ...

    def start(self, sink: RunSink) -> None: ...

    def can_send(self) -> bool: ...

    def send_stop(self, *, force: bool = False) -> bool: ...

    def send_time(self, command: dict) -> bool: ...

    async def drain(self, timeout_s: float) -> bool: ...


class LauncherRuntime(Protocol):
    """Runtime boundary supervising run processes on behalf of GuiServer."""

    async def start_run(self, spec: RunSpec) -> RunHandle: ...

    def begin_shutdown(self, *, hurry: bool = False) -> None: ...

    async def shutdown(self, hurry: asyncio.Event, stop_timeout_s: float | None) -> None: ...

    def kill_all(self) -> None: ...

    def active_pids(self) -> list[int]: ...

    def sync_launcher(self) -> None: ...

    def status(self) -> dict: ...

    def execution_status(self) -> dict | None: ...

    def has_reusable_resident(self, config: str) -> bool: ...

    async def prepare(self, config: str, *, variant: str | None = None, disable: tuple[str, ...] = (),
                      enable: tuple[str, ...] = (), manual: tuple[str, ...] = (),
                      cached_hot_decision: Callable[[], Awaitable[HotDecision | None]] | None = None) -> dict: ...

    async def inspect_config(self, config: str, *, variant: str | None = None, disable: tuple[str, ...] = (),
                             enable: tuple[str, ...] = (), manual: tuple[str, ...] = (),
                             need_metadata: bool = True,
                             allow_prepare_on_resident: bool = True) -> ConfigInspection: ...

    async def release_config(self, config: str) -> None: ...


class ServeRunHandle:
    """RunHandle multiplexed onto a `vehicle_sil_launch serve` or `serve --once` process."""

    waits_for_check: bool = True

    def __init__(self, resident: _Resident, *, command_id: int,
                 on_finished: Callable[[ServeRunHandle], None]):
        self._resident = resident
        self._command_id = command_id
        self._on_finished = on_finished
        self._run_id: str | None = None
        self._started_event = asyncio.Event()
        self._startup_refused: bool = False
        self._startup_refusal_reason: str | None = None
        self._startup_refusal_message: str | None = None
        self._queue: asyncio.Queue[tuple] = asyncio.Queue()
        self._sink: RunSink | None = None
        self._task: asyncio.Task | None = None
        self._drain_done = asyncio.Event()
        self._ended = False

    @property
    def pid(self) -> int | None:
        return self._resident.proc.pid

    @property
    def run_id(self) -> str | None:
        return self._run_id

    @property
    def mode(self) -> str:
        return "cold" if self._resident.once else "hot"

    @property
    def control_token(self) -> str | None:
        return None if self._resident.once else self._resident.token

    def supports_feature(self, name: str) -> bool:
        return name in _serve_features(self._resident)

    def start(self, sink: RunSink) -> None:
        self._sink = sink
        self._task = asyncio.create_task(self._drain(sink))

    def can_send(self) -> bool:
        proc = self._resident.proc
        return (
            not self._ended
            and self._resident.current_run is self
            and self._run_id is not None
            and proc.returncode is None
            and proc.stdin is not None
            and not proc.stdin.is_closing()
        )

    def send_stop(self, *, force: bool = False) -> bool:
        if not self.can_send():
            return False
        assert self._resident.proc.stdin is not None and self._run_id is not None
        line = stop_command_line(self._run_id, force=force)
        try:
            self._resident.proc.stdin.write(line)
        except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError):
            return False
        return True

    def send_time(self, command: dict) -> bool:
        if not self.can_send():
            return False
        assert self._resident.proc.stdin is not None and self._run_id is not None
        try:
            self._resident.proc.stdin.write(command_line(command, run_id=self._run_id))
        except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError):
            return False
        return True

    def abort(self) -> None:
        self._resident.ending = True
        process.kill_tree(self._resident.proc)

    async def drain(self, timeout_s: float) -> bool:
        stdin = self._resident.proc.stdin
        if stdin is None:
            return False
        try:
            async with asyncio.timeout(timeout_s):
                await stdin.drain()
        except TimeoutError:
            return True
        except (BrokenPipeError, ConnectionResetError, RuntimeError, OSError):
            return False
        return True

    def enqueue(self, item: tuple) -> None:
        self._queue.put_nowait(item)

    async def _drain(self, sink: RunSink) -> None:
        try:
            while True:
                item = await self._queue.get()
                kind = item[0]
                if kind == "event":
                    sink.on_stdout_event(item[1], item[2])
                elif kind == "stdout":
                    sink.on_stdout_line(item[1])
                elif kind == "stderr":
                    sink.on_stderr_line(item[1])
                elif kind == "problem":
                    sink.on_problem(item[1], item[2], item[3])
                elif kind == "exit":
                    sink.on_process_exited(item[1])
                elif kind == "finish":
                    self._ended = True
                    alive_now = bool(item[2]) and not self._resident.exited and self._resident.proc.returncode is None
                    await sink.on_run_finished(output_cut=item[1], launcher_alive=alive_now)
                    break
        finally:
            self._ended = True
            await sink.on_run_cleanup()
            self._on_finished(self)
            self._drain_done.set()


@dataclass(eq=False)
class _Resident:
    config: str
    proc: asyncio.subprocess.Process
    credentials: Path | None
    token: str | None
    once: bool = False
    # The launcher file (mtime, size) this process was started from: a launcher replaced since is not reused.
    launcher_stamp: tuple | None = None
    hello: dict | None = None
    ready_or_ended: asyncio.Event = field(default_factory=asyncio.Event)
    startup_error: str | None = None
    exited: bool = False
    ending: bool = False
    exit_code: int | None = None
    pending_run: ServeRunHandle | None = None
    pending_prepare: tuple[int | None, asyncio.Future[dict]] | None = None
    execution_status: dict | None = None
    status_rev: int = -1
    current_run: ServeRunHandle | None = None
    last_seq: int | None = None
    command_seq: int = 0
    follow_task: asyncio.Task | None = None

    def next_command_id(self) -> int:
        self.command_seq += 1
        return self.command_seq

    def is_alive(self) -> bool:
        return not self.exited and self.proc.returncode is None

    def is_visible_for_status(self) -> bool:
        return self.is_alive() and (not self.ending or self.current_run is not None)

    def is_reusable(self, config: str, launcher_stamp: tuple | None = None) -> bool:
        return (
            self.is_alive()
            and not self.ending
            and self.config == config
            and (launcher_stamp is None or self.launcher_stamp == launcher_stamp)
            and self.current_run is None
            and self.pending_run is None
        )

    def has_active_run(self) -> bool:
        return self.is_alive() and (self.current_run is not None or self.pending_run is not None)

    def can_accept_command(self) -> bool:
        stdin = self.proc.stdin
        return (
            stdin is not None
            and not stdin.is_closing()
            and self.proc.returncode is None
            and not self.ending
        )


def _serve_features(resident: _Resident) -> tuple[str, ...]:
    """Use only this child's first hello and its accepted execution status."""
    hello = resident.hello
    status = resident.execution_status
    if not hello or not status or resident.status_rev < 0 or hello.get("run") is not None:
        return ()
    version = hello.get("vehicle_sil_events")
    launcher = hello.get("launcher")
    features = hello.get("features")
    if (type(version) is not int or version != EVENTS_FORMAT
            or not isinstance(launcher, str) or not launcher or launcher != status.get("instance")
            or not isinstance(features, list) or not all(isinstance(name, str) and name for name in features)):
        return ()
    return tuple(features)


@dataclass(frozen=True)
class StdoutOutcome:
    """Side effects requested from ServeRuntime after handling one resident stdout line."""

    sync_status: bool = False
    run_completed: bool = False


_NO_OUTCOME = StdoutOutcome()


def apply_resident_execution_status(resident: _Resident, raw: dict, *, settled: bool = False) -> bool:
    """Validates and applies an incoming C++ ExecutionStatus snapshot to a resident."""
    current = resident.current_run
    accepted = accept_execution_status(
        raw,
        expected_instance=(resident.hello or {}).get("launcher"),
        current_rev=resident.status_rev,
        active_run_id=current.run_id if current is not None else None,
        settled=settled,
    )
    if accepted is None:
        return False
    resident.status_rev, resident.execution_status = accepted
    return True


def _track_seq(resident: _Resident, current: ServeRunHandle | None, ev: dict) -> None:
    resident.last_seq, problem = track_event_seq(
        resident.last_seq, ev, has_current_run=current is not None,
    )
    if problem is not None and current is not None:
        current.enqueue(problem)


def _is_matching_cmd_id(ev_id: object, expected: int) -> bool:
    return type(ev_id) is int and ev_id == expected


def _on_run_start(resident: _Resident, ev: dict, size: int) -> StdoutOutcome:
    run_id = ev.get("run")
    pending = resident.pending_run
    ev_id = ev.get("id")
    if (
        pending is None
        or not isinstance(run_id, str)
        or not run_id
        or (ev_id is not None and not _is_matching_cmd_id(ev_id, pending._command_id))
    ):
        return _NO_OUTCOME
    resident.pending_run = None
    resident.current_run = pending
    pending._run_id = run_id
    if (problem := events_format_problem(resident.hello)) is not None:
        pending.enqueue(problem)
    pending.enqueue(("event", ev, size))
    pending._started_event.set()
    return StdoutOutcome(sync_status=True)


def _on_prepare(resident: _Resident, ev: dict) -> StdoutOutcome:
    sync_status = False
    if isinstance(ev.get("status"), dict):
        if not apply_resident_execution_status(resident, ev["status"]):
            return _NO_OUTCOME
        resident.ready_or_ended.set()
        sync_status = True
    if (prep := resident.pending_prepare) is not None:
        req_id, fut = prep
        if req_id is None or _is_matching_cmd_id(ev.get("id"), req_id):
            resident.pending_prepare = None
            if not fut.done():
                fut.set_result(ev)
    return StdoutOutcome(sync_status=sync_status)


def _on_status_event(resident: _Resident, ev: dict) -> StdoutOutcome:
    if not apply_resident_execution_status(resident, ev):
        return _NO_OUTCOME
    resident.ready_or_ended.set()
    return StdoutOutcome(sync_status=True)


def _on_run_event(resident: _Resident, current: ServeRunHandle, ev: dict, size: int) -> StdoutOutcome:
    kind = ev["event"]
    if kind == "state":
        updated = next_run_state(resident.execution_status, ev)
        if updated is not None and isinstance(resident.execution_status, dict):
            resident.execution_status["run_state"] = updated
    current.enqueue(("event", ev, size))
    if kind != "result":
        return _NO_OUTCOME
    launcher_ends = ev.get("launcher_ends") is True
    if launcher_ends:
        resident.ending = True
    if not resident.once:
        resident.current_run = None
    if isinstance(ev.get("status"), dict):
        apply_resident_execution_status(resident, ev["status"], settled=True)
    if not resident.once:
        current.enqueue(("finish", False, not launcher_ends))
    return StdoutOutcome(sync_status=True, run_completed=True)


def _on_unscoped_command(
    resident: _Resident, current: ServeRunHandle | None, ev: dict, size: int,
) -> None:
    if current is not None and ev.get("asked_run") == current.run_id:
        current.enqueue(("event", ev, size))
    elif (
        (pending := resident.pending_run) is not None
        and _is_matching_cmd_id(ev.get("id"), pending._command_id)
        and ev.get("command") == "run"
        and ev.get("asked_run") is None
        and ev.get("accepted") is False
    ):
        resident.pending_run = None
        pending._startup_refused = True
        pending._startup_refusal_reason = ev.get("reason") if isinstance(ev.get("reason"), str) else None
        pending._startup_refusal_message = ev.get("message") if isinstance(ev.get("message"), str) else None
        pending._started_event.set()


def _on_startup_result(resident: _Resident, ev: dict) -> None:
    resident.startup_error = extract_startup_error(ev)
    resident.ending = True
    resident.ready_or_ended.set()
    if (pending := resident.pending_run) is not None:
        resident.pending_run = None
        pending._started_event.set()
    if (prep := resident.pending_prepare) is not None:
        resident.pending_prepare = None
        _, fut = prep
        if not fut.done():
            fut.set_exception(RuntimeError(resident.startup_error))


def handle_resident_stdout_line(resident: _Resident, line: str | None) -> StdoutOutcome:
    """Demuxes one stdout line from a `serve` resident into resident state and run-handle queues."""
    current = resident.current_run
    if line is None:
        if current is not None:
            current.enqueue(("stdout", None))
        return _NO_OUTCOME
    if not line.strip():
        return _NO_OUTCOME
    decoded = decode_stdout_event(line)
    if decoded is None:
        if current is not None:
            current.enqueue(("stdout", line))
        return _NO_OUTCOME
    ev, size = decoded

    _track_seq(resident, current, ev)
    kind = ev["event"]
    ev_run = ev.get("run")
    if kind == "hello" and resident.hello is None:
        resident.hello = ev
    elif kind == "run_start":
        return _on_run_start(resident, ev, size)
    elif kind == "prepare" and ev_run is None:
        return _on_prepare(resident, ev)
    elif kind == "status" and ev_run is None:
        return _on_status_event(resident, ev)
    elif current is not None and ev_run == current.run_id:
        return _on_run_event(resident, current, ev, size)
    elif kind == "command" and ev_run is None:
        _on_unscoped_command(resident, current, ev, size)
    elif kind == "result" and ev_run is None:
        _on_startup_result(resident, ev)
    return _NO_OUTCOME
