"""Standalone passive external SIL Kit CAN monitor manager (`vehicle_sil_launch monitor`).

Manages the lifecycle of one standalone `vehicle_sil_launch monitor` child process independent of
simulation runs: validates loopback-only `registry_uri`, enforces mutual exclusion with active
simulation runs, ingests Events v4 NDJSON (`hello`, `can_status`, `can_batch`, `can_dropped`) into
a bounded `CanTraceStore`, captures bounded stderr (~4 KiB) for clear failure reporting, and stops
gracefully via stdin `{"command":"stop"}` + EOF with process-group termination fallback.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from . import process
from .can_trace import CAN_LIMITS, CanLimits, CanTraceStore
from .contracts import (
    CanMonitorStartRequest,
    CanMonitorState,
    normalize_loopback_registry_uri,
    parse_strict_json,
    validate_launcher_event,
)
from .hub import Hub
from .launcher import Launcher, external_registry_uri_error, monitor_command
from .refusal import Refused
from .run_sink import MAX_LINE

CAN_MONITOR_FEATURE = "can-monitor"
MAX_STDERR_BYTES = 4096
STDIN_DRAIN_S = 2.0
STOP_GRACE_S = 3.0
ESCALATE_WAIT_S = 2.0
TASK_JOIN_S = 3.0

log = logging.getLogger("vehicle_sil_gui")


def _noop() -> None:
    return None


def _has_control_char(value: str) -> bool:
    return any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)


def _validate_start_request(req: CanMonitorStartRequest) -> str:
    normalized_uri = normalize_loopback_registry_uri(req.registry_uri)
    uri_err = external_registry_uri_error(normalized_uri)
    if uri_err is not None:
        raw_err = external_registry_uri_error(req.registry_uri)
        msg = raw_err if raw_err is not None else uri_err
        if msg.startswith("--external-registry"):
            msg = "registry_uri" + msg[len("--external-registry") :]
        raise Refused(400, "invalid-field", msg)
    if not (1 <= len(req.networks) <= 32):
        raise Refused(400, "invalid-field", "networks must contain between 1 and 32 network names")
    seen: set[str] = set()
    for net in req.networks:
        if not net or not net.strip() or _has_control_char(net):
            raise Refused(
                400,
                "invalid-field",
                "networks entries must be non-empty strings without control characters",
            )
        if net.lstrip().startswith("-"):
            raise Refused(400, "invalid-field", "networks entries must not start with '-'")
        if net in seen:
            raise Refused(400, "invalid-field", f"networks names '{net}' twice")
        seen.add(net)
    if req.participant_name is not None:
        if not req.participant_name.strip() or _has_control_char(req.participant_name):
            raise Refused(
                400,
                "invalid-field",
                "participant_name must be a non-empty string without control characters",
            )
        if req.participant_name.lstrip().startswith("-"):
            raise Refused(400, "invalid-field", "participant_name must not start with '-'")
    return normalized_uri


class CanMonitorSession:
    """State and bounded trace store for one standalone external CAN monitor attachment."""

    def __init__(
        self,
        *,
        monitor_id: str,
        registry_uri: str,
        networks: list[str],
        participant_name: str | None,
        started_order: int,
        limits: CanLimits,
        proc: asyncio.subprocess.Process,
    ) -> None:
        self.id = monitor_id
        self.registry_uri = registry_uri
        self.networks = list(networks)
        self.participant_name = participant_name
        self.started_order = started_order
        self.state: CanMonitorState = "connecting"
        self.error: str | None = None
        self.store = CanTraceStore(limits=limits, record_can=True, supported=True)
        self.proc: asyncio.subprocess.Process | None = proc
        self.task: asyncio.Task[None] | None = None
        self.stop_requested = False
        self.saw_hello = False
        self.stderr_buf = bytearray()

    @property
    def is_active(self) -> bool:
        return self.state in ("connecting", "recording") or (
            self.task is not None and not self.task.done()
        )

    def meta(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "registry_uri": self.registry_uri,
            "networks": list(self.networks),
            "participant_name": self.participant_name,
            "state": self.state,
            "error": self.error,
        }

    def summary(self) -> dict[str, Any]:
        return {
            **self.meta(),
            "can": self.store.summary(),
        }


class CanMonitorManager:
    """Owns standalone `vehicle_sil_launch monitor` lifecycle, mutual exclusion, and WS notifications."""

    def __init__(
        self,
        *,
        instance: str,
        launcher: Launcher,
        cwd: Path,
        can_limits: CanLimits | None = None,
        not_closing: Callable[[], None],
        ensure_usable: Callable[[], Awaitable[None]],
        is_run_active: Callable[[], bool],
        next_source_order: Callable[[], int],
        on_state_changed: Callable[[], None] = _noop,
        stop_grace_s: float = STOP_GRACE_S,
        escalate_wait_s: float = ESCALATE_WAIT_S,
    ) -> None:
        self._instance = instance
        self._launcher = launcher
        self._cwd = cwd
        self._can_limits = can_limits or CAN_LIMITS
        self._not_closing = not_closing
        self._ensure_usable = ensure_usable
        self._is_run_active = is_run_active
        self._next_source_order = next_source_order
        self._on_state_changed = on_state_changed
        self._stop_grace_s = stop_grace_s
        self._escalate_wait_s = escalate_wait_s
        self._hub: Hub | None = None
        self._on_can_activity: Callable[[], None] = _noop
        self._monitor_seq = 0
        self._starting = False
        self._cancel_starting = False
        self._start_done: asyncio.Event | None = None
        self._starting_proc: asyncio.subprocess.Process | None = None
        self._current: CanMonitorSession | None = None

    def bind_hub(self, hub: Hub, on_can_activity: Callable[[], None] = _noop) -> None:
        self._hub = hub
        self._on_can_activity = on_can_activity

    @property
    def current(self) -> CanMonitorSession | None:
        return self._current

    def is_active(self) -> bool:
        return self._starting or (self._current is not None and self._current.is_active)

    def summary(self) -> dict[str, Any] | None:
        return self._current.summary() if self._current is not None else None

    def response_payload(self) -> dict[str, Any]:
        return {
            "instance": self._instance,
            "monitor": self.summary(),
        }

    async def start(self, req: CanMonitorStartRequest) -> dict[str, Any]:
        self._not_closing()
        normalized_uri = _validate_start_request(req)
        if self.is_active():
            raise Refused(
                409,
                "already-running",
                "an external CAN monitor is already active: disconnect it before starting another",
            )
        if self._is_run_active():
            raise Refused(
                409,
                "already-running",
                "a simulation run is active: stop the run before attaching an external CAN monitor",
            )

        self._starting = True
        self._cancel_starting = False
        self._start_done = asyncio.Event()
        self._on_state_changed()
        started_monitor: CanMonitorSession | None = None
        try:
            await self._ensure_usable()
            self._not_closing()
            if self._is_run_active():
                raise Refused(
                    409,
                    "already-running",
                    "a simulation run is active: stop the run before attaching an external CAN monitor",
                )
            if self._cancel_starting:
                self._not_closing()
                raise Refused(
                    409,
                    "already-running",
                    "CAN monitor start was stopped before it finished",
                )
            if CAN_MONITOR_FEATURE not in self._launcher.features:
                raise Refused(
                    400,
                    "unsupported",
                    f"{self._launcher.path} does not support '{CAN_MONITOR_FEATURE}': "
                    "use a vehicle_sil_launch build that supports standalone CAN monitoring",
                )
            argv = monitor_command(
                self._launcher,
                normalized_uri,
                req.networks,
                participant_name=req.participant_name,
            )
            try:
                proc = await process.start(argv, cwd=self._cwd, stdin=True)
            except OSError as exc:
                raise Refused(
                    502,
                    "launcher-start",
                    f"failed to start vehicle_sil_launch monitor: {exc}",
                ) from None

            self._starting_proc = proc
            proc_handed_off = False
            try:
                self._not_closing()
                if self._is_run_active():
                    raise Refused(
                        409,
                        "already-running",
                        "a simulation run is active: stop the run before attaching an external CAN monitor",
                    )
                if self._cancel_starting:
                    await self._send_stdin_stop(proc)
                    if not await process.wait_bounded(proc, self._stop_grace_s):
                        process.kill_tree(proc)
                        await process.wait_bounded(proc, process.KILL_WAIT_S)
                    process.close_pipes(proc)
                    self._starting_proc = None
                    proc_handed_off = True
                    self._not_closing()
                    raise Refused(
                        409,
                        "already-running",
                        "CAN monitor start was stopped before it finished",
                    )

                self._monitor_seq += 1
                mon = CanMonitorSession(
                    monitor_id=f"can-monitor-{self._monitor_seq}",
                    registry_uri=normalized_uri,
                    networks=list(req.networks),
                    participant_name=req.participant_name,
                    started_order=self._next_source_order(),
                    limits=self._can_limits,
                    proc=proc,
                )
                self._current = mon
                self._starting_proc = None
                proc_handed_off = True
                started_monitor = mon
                mon.task = asyncio.create_task(self._supervise(mon))
                self._broadcast_status(mon)
                self._on_can_activity()
                return self.response_payload()
            except BaseException:
                if not proc_handed_off:
                    if proc.returncode is None:
                        process.kill_tree(proc)
                    process.close_pipes(proc)
                raise
            finally:
                self._starting_proc = None
        finally:
            self._starting = False
            start_done = self._start_done
            self._start_done = None
            if start_done is not None:
                start_done.set()
            if started_monitor is None:
                self._on_state_changed()

    async def _wait_in_flight_start(self, *, cancel: bool) -> None:
        while self._starting and self._start_done is not None:
            if cancel:
                self._cancel_starting = True
            done = self._start_done
            await asyncio.shield(done.wait())

    async def stop(self) -> dict[str, Any]:
        await self._wait_in_flight_start(cancel=True)
        mon = self._current
        if mon is None:
            return self.response_payload()
        await self._stop_session(mon)
        return self.response_payload()

    async def shutdown(self) -> None:
        await self._wait_in_flight_start(cancel=True)
        mon = self._current
        if mon is not None:
            await self._stop_session(mon)

    def kill_all(self) -> None:
        starting_proc = self._starting_proc
        if starting_proc is not None:
            process.kill_tree(starting_proc)
        mon = self._current
        if mon is not None and mon.proc is not None:
            process.kill_tree(mon.proc)

    async def _stop_session(self, mon: CanMonitorSession) -> None:
        proc = mon.proc
        task = mon.task
        if not mon.is_active and (task is None or task.done()):
            return
        mon.stop_requested = True
        if proc is not None and proc.returncode is None:
            await self._send_stdin_stop(proc)
            if not await process.wait_bounded(proc, self._stop_grace_s):
                process.ask_to_stop(proc)
                if not await process.wait_bounded(proc, self._escalate_wait_s):
                    process.kill_tree(proc)
                    await process.wait_bounded(proc, process.KILL_WAIT_S)
        if task is not None and not task.done():
            try:
                async with asyncio.timeout(TASK_JOIN_S):
                    await asyncio.shield(task)
            except TimeoutError:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task

    @staticmethod
    async def _send_stdin_stop(proc: asyncio.subprocess.Process) -> None:
        stdin = proc.stdin
        if stdin is None:
            return
        try:
            stdin.write(b'{"command":"stop"}\n')
            async with asyncio.timeout(STDIN_DRAIN_S):
                await stdin.drain()
        except (OSError, ValueError, TimeoutError):
            pass
        finally:
            try:
                stdin.close()
            except (OSError, ValueError):
                pass

    def _broadcast_status(self, mon: CanMonitorSession) -> None:
        if self._hub is None or self._current is not mon:
            return
        self._hub.broadcast([{
            "type": "can_status",
            "run_id": mon.id,
            "can": mon.store.summary(),
            "monitor": mon.meta(),
        }])

    async def _supervise(self, mon: CanMonitorSession) -> None:
        proc = mon.proc
        assert proc is not None
        stdout_task = asyncio.create_task(self._read_stdout(mon, proc))
        stderr_task = asyncio.create_task(self._read_stderr(mon, proc))
        returncode: int | None = None
        try:
            returncode = await process.wait_exit(proc)
            try:
                async with asyncio.timeout(process.OUTPUT_GRACE_S):
                    await asyncio.gather(stdout_task, stderr_task)
            except TimeoutError:
                pass
        except asyncio.CancelledError:
            process.kill_tree(proc)
            raise
        finally:
            for reader in (stdout_task, stderr_task):
                if not reader.done():
                    reader.cancel()
            await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
            process.kill_tree(proc)
            process.close_pipes(proc)
            mon.proc = None

            mon.store.end()
            stderr_text = mon.stderr_buf.decode("utf-8", "replace").strip()
            if mon.stop_requested:
                if mon.state in ("connecting", "recording"):
                    mon.state = "ended"
            elif returncode is not None and returncode != 0:
                mon.state = "failed"
                mon.error = stderr_text or f"vehicle_sil_launch monitor exited with code {returncode}"
            elif not mon.saw_hello:
                mon.state = "failed"
                mon.error = stderr_text or "vehicle_sil_launch monitor exited before starting event stream"
            else:
                if mon.state in ("connecting", "recording"):
                    mon.state = "ended"

            # Clear mon.task before notifying listeners so is_active() is False when push_allowed() runs.
            mon.task = None
            self._broadcast_status(mon)
            self._on_can_activity()
            self._on_state_changed()

    async def _read_stderr(self, mon: CanMonitorSession, proc: asyncio.subprocess.Process) -> None:
        stream = proc.stderr
        if stream is None:
            return
        try:
            while chunk := await stream.read(process.READ_CHUNK):
                mon.stderr_buf += chunk
                if len(mon.stderr_buf) > MAX_STDERR_BYTES:
                    del mon.stderr_buf[: len(mon.stderr_buf) - MAX_STDERR_BYTES]
        except (OSError, ValueError):
            pass

    async def _read_stdout(self, mon: CanMonitorSession, proc: asyncio.subprocess.Process) -> None:
        stream = proc.stdout
        if stream is None:
            return
        try:
            async for line in process.lines(stream, MAX_LINE):
                if line is None:
                    log.warning("can-monitor %s: skipped stdout line exceeding %d bytes", mon.id, MAX_LINE)
                    continue
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    ev = parse_strict_json(stripped)
                except ValueError:
                    log.debug("can-monitor %s: ignored non-JSON stdout line", mon.id)
                    continue
                if not isinstance(ev, dict) or not isinstance(ev.get("event"), str):
                    continue
                self._handle_event(mon, ev)
        except (OSError, ValueError):
            pass

    def _handle_event(self, mon: CanMonitorSession, ev: dict[str, Any]) -> None:
        if self._current is not mon:
            return
        kind = ev["event"]
        if kind == "hello":
            mon.saw_hello = True
            return
        if kind == "can_status":
            if validate_launcher_event(ev) is not None:
                return
            state = ev["state"]
            networks = ev["networks"]
            if state == "ended":
                # Keep mon.state active until _supervise() finishes reaping the child process.
                # Standalone external passive monitor has no C++ CanRingLog (ring_log_backed=False).
                mon.store.on_status(state, networks, max_bytes=None)
                return
            changed = mon.store.on_status(state, networks, max_bytes=None)
            if state == "recording" and mon.state == "connecting":
                mon.state = "recording"
                changed = True
            if changed:
                self._broadcast_status(mon)
                self._on_can_activity()
        elif kind == "can_batch":
            if validate_launcher_event(ev) is not None:
                return
            state_changed = mon.store.add_batch(
                ev["networks"],
                ev["frames"],
                seqs=ev.get("seqs"),
            )
            if mon.state == "connecting":
                mon.state = "recording"
                state_changed = True
            if state_changed:
                self._broadcast_status(mon)
            self._on_can_activity()
        elif kind == "can_dropped":
            if validate_launcher_event(ev) is not None:
                return
            mon.store.add_dropped(
                ev.get("queue", {}),
                ev.get("stream", {}),
                ev.get("untimed", {}),
            )
            self._on_can_activity()
