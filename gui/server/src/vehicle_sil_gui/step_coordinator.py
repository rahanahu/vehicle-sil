"""Single-slot coordinated write -> time-advance -> pause -> snapshot -> operation reconciliation.

Owns `_active_step`, non-queued mutual exclusion, `if_time_epoch` CAS sequencing, Stage 1-8
interruption handling, orphan (`orphan=True`) 0ms release monitoring, and shutdown cancellation.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass
from typing import Any, NoReturn, Protocol

from . import control
from .contracts import StepAndReadRequest, StepCoordinatorPhase
from .run_sink import Run
from .run_state import launcher_refusal
from .source import Sample, SourceError
from .step_coordinator_payload import (
    PrevSampleMap,
    build_readings,
    build_step_and_read_response,
    build_write_outcomes,
    capture_prev_samples,
    fail_step as _fail,
    parse_read_refs,
    step_error_detail,
    validate_stage7_snapshot,
)
from .variables import NS_PER_MS, READY, Rejected
from .variables_state import MergedSnapshot

__all__ = ["STEP_STDIN_DRAIN_S", "StepCoordinator", "step_error_detail"]

log = logging.getLogger("vehicle_sil_gui")

STEP_STDIN_DRAIN_S = 2.0
_COMMAND_ID_BASE = 1_000_000_000
_PRE_REGISTRATION_REFUSAL_CODES = frozenset({"write-busy", "variables-not-ready", "write-refused"})


def _set_future(fut: asyncio.Future[dict[str, Any]] | None, value: dict[str, Any]) -> None:
    if fut is not None and not fut.done():
        fut.set_result(value)


def _op_copy(run: Run, seq: int | None) -> dict[str, Any] | None:
    if seq is None:
        return None
    entry = run.variables.operations.get(seq)
    return dict(entry) if entry is not None else None


def _consume_done_exception(task: asyncio.Task[Any]) -> None:
    if task.done() and not task.cancelled():
        with contextlib.suppress(Exception):
            task.exception()


async def _cancel_and_await(*tasks: asyncio.Task[Any]) -> None:
    """Cancels child tasks and drains them without ever swallowing outer task cancellation."""
    for task in tasks:
        if not task.done():
            task.cancel()
    current = asyncio.current_task()
    outer_cancelled = False
    for task in tasks:
        if task.done():
            _consume_done_exception(task)
            continue
        while not task.done():
            try:
                await task
            except asyncio.CancelledError:
                if current is not None and current.cancelling() > 0:
                    outer_cancelled = True
                    if not task.done():
                        task.cancel()
                else:
                    break
            except Exception:
                break
        _consume_done_exception(task)
    if outer_cancelled or (current is not None and current.cancelling() > 0):
        raise asyncio.CancelledError


@dataclass
class _ActiveStep:
    run_id: str
    stage: StepCoordinatorPhase
    start_epoch: int
    expected_epoch: int | None = None
    expected_epoch_authoritative: bool = False
    command_id: int | None = None
    target_ns: int | None = None
    to_ns_exact: bool = False
    stage6_holding: bool = False
    mutated: bool = False
    operation_seq: int | None = None
    orphan: bool = False
    pause_requested: bool = False
    stop_requested: bool = False
    stop_reason: str | None = None
    run_ended: bool = False
    command_event: asyncio.Future[dict[str, Any]] | None = None
    pause_event: asyncio.Future[dict[str, Any]] | None = None
    stop_event: asyncio.Event | None = None
    shutdown_event: asyncio.Event | None = None
    deadline: float = 0.0
    orphan_task: asyncio.Task[None] | None = None


class _StepHost(Protocol):
    """Narrow RunManager surface consumed by `StepCoordinator`."""

    instance: str
    current: Run | None
    _starting: bool

    @property
    def closing(self) -> bool: ...

    def _find_run_by_id(self, run_id: str) -> Run | None: ...


class StepCoordinator:
    """Non-queued single-slot coordinator for `POST /api/runs/{run_id}/step-and-read`."""

    def __init__(self, host: _StepHost) -> None:
        self._host = host
        self._active_step: _ActiveStep | None = None
        self._command_seq = _COMMAND_ID_BASE
        self._bg_tasks: set[asyncio.Task[None]] = set()
        self._last_observed_run_id: str | None = None
        self._last_observed_samples: dict[str, tuple[Sample, dict[str, object]]] = {}

    @property
    def active_step(self) -> _ActiveStep | None:
        return self._active_step

    def is_active_for(self, run_id: str | None = None) -> bool:
        step = self._active_step
        return step is not None and (run_id is None or step.run_id == run_id)

    def reject_if_active(self, action: str, *, run_id: str | None = None) -> None:
        """Immediately rejects a conflicting write or time command while a step is active (0ms, no queue)."""
        if self.is_active_for(run_id):
            _fail(
                409, "step-in-progress",
                f"cannot run {action} while a step-and-read operation is in progress",
                mutated=False, phase="validate",
            )

    def _next_command_id(self) -> int:
        self._command_seq += 1
        return self._command_seq

    def _release(self, step: _ActiveStep) -> None:
        if self._active_step is step:
            self._active_step = None

    @staticmethod
    def _fail_op(
        run: Run,
        step: _ActiveStep,
        status: int,
        code: str,
        message: str,
        *,
        phase: StepCoordinatorPhase,
        mutated: bool = True,
        reason: str | None = None,
    ) -> NoReturn:
        _fail(
            status, code, message,
            mutated=mutated, reason=reason, operation=_op_copy(run, step.operation_seq), phase=phase,
        )

    # ------------------------------------------------------------ synchronous external hooks

    def on_pause_requested(self, run_id: str) -> None:
        """Synchronously notes an incoming `POST /api/time` `pause` without blocking."""
        step = self._active_step
        if step is not None and step.run_id == run_id:
            step.pause_requested = True

    def on_stop_requested(self, run_id: str, *, force: bool = False) -> None:
        """Synchronously interrupts any waiting step on `POST /api/stop-session` (`stop`/`forceStop`)."""
        step = self._active_step
        if step is None or step.run_id != run_id:
            return
        step.stop_requested = True
        if step.stop_reason is None:
            step.stop_reason = "stop-requested"
        self._signal_terminal(step, {"kind": "stop", "reason": "stop-requested", "force": force})

    def on_run_ended(self, run_id: str) -> None:
        """Synchronously releases any step waiting on a run that exited or finished."""
        if self._last_observed_run_id == run_id:
            self._last_observed_run_id = None
            self._last_observed_samples.clear()
        step = self._active_step
        if step is None or step.run_id != run_id:
            return
        step.run_ended = True
        if step.stop_reason is None:
            step.stop_reason = "run-ended"
        self._signal_terminal(step, {"kind": "run-ended", "reason": "run-ended"})

    def _signal_terminal(self, step: _ActiveStep, payload: dict[str, Any]) -> None:
        _set_future(step.command_event, payload)
        _set_future(step.pause_event, payload)
        if step.stop_event is not None:
            step.stop_event.set()
        if step.orphan and step.stage in ("write", "step", "wait-command", "wait-pause"):
            self._release(step)

    def on_launcher_event(self, run_id: str, ev: dict[str, Any]) -> None:
        """Synchronously delivers launcher `command`, `state`, `phase`, and `result` events."""
        step = self._active_step
        if step is None or step.run_id != run_id:
            return
        kind = ev.get("event")
        if (kind == "phase" and ev.get("phase") in ("stopping", "ended")) or kind == "result":
            self.on_run_ended(run_id)
            return
        if kind == "command":
            if step.command_id is not None and ev.get("id") == step.command_id:
                accepted = ev.get("accepted") is True
                if accepted:
                    ev_epoch = ev.get("time_epoch")
                    if type(ev_epoch) is int:
                        step.expected_epoch = ev_epoch
                        step.expected_epoch_authoritative = True
                    else:
                        step.expected_epoch = step.start_epoch + 1
                _set_future(step.command_event, {"kind": "command", "event": ev})
                if not accepted and step.orphan:
                    self._release(step)
            return
        if kind != "state" or step.expected_epoch is None:
            return
        ev_epoch = ev.get("time_epoch") if type(ev.get("time_epoch")) is int else None
        if ev_epoch is not None and ev_epoch < step.expected_epoch:
            return
        if ev_epoch is not None and ev_epoch > step.expected_epoch:
            reason = "pause-interrupted" if step.pause_requested else "epoch-mismatch"
            _set_future(step.pause_event, {"kind": "epoch-diverged", "event": ev, "reason": reason})
            if step.orphan:
                self._release(step)
            return
        if ev.get("paused") is True:
            paused_at_ns = self._event_paused_ns(ev)
            if paused_at_ns is None or step.target_ns is None:
                return
            if paused_at_ns >= step.target_ns:
                _set_future(step.pause_event, {"kind": "paused", "event": ev, "to_ns": paused_at_ns})
            else:
                reason = "pause-interrupted" if step.pause_requested else "early-pause"
                _set_future(step.pause_event, {"kind": "early-pause", "event": ev, "reason": reason})
            if step.orphan:
                self._release(step)

    def on_shutdown(self) -> None:
        """Synchronously wakes active waiters and cancels orphan monitor tasks during server shutdown."""
        self._last_observed_run_id = None
        self._last_observed_samples.clear()
        step = self._active_step
        self._active_step = None
        if step is not None:
            if step.shutdown_event is not None:
                step.shutdown_event.set()
            self._signal_terminal(step, {"kind": "shutdown", "reason": "shutting-down"})
            if step.orphan_task is not None and not step.orphan_task.done():
                step.orphan_task.cancel()
        for task in list(self._bg_tasks):
            if not task.done():
                task.cancel()

    # ------------------------------------------------------------ orphan background monitoring

    def _track_bg_task(self, task: asyncio.Task[None]) -> None:
        self._bg_tasks.add(task)

        def _done(t: asyncio.Task[None]) -> None:
            self._bg_tasks.discard(t)
            if not t.cancelled():
                exc = t.exception()
                if isinstance(exc, Exception):
                    log.exception("orphan step-and-read monitor failed", exc_info=exc)

        task.add_done_callback(_done)

    def _detach_orphan_write(self, step: _ActiveStep, write_task: asyncio.Task[int]) -> None:
        """Keeps slot occupied until an in-flight Stage 3 write finishes, stops, or expires, never firing Stage 4."""
        step.orphan = True
        if write_task.done():
            _consume_done_exception(write_task)
            self._release(step)
            return
        if step.stop_requested or step.run_ended or self._host.closing:
            write_task.cancel()
            self._release(step)

            async def _drain_write() -> None:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await write_task

            drain_task = asyncio.create_task(_drain_write())
            step.orphan_task = drain_task
            self._track_bg_task(drain_task)
            return

        loop = asyncio.get_running_loop()

        async def _wait_write() -> None:
            stop_waiter: asyncio.Task[bool] | None = None
            sh_waiter: asyncio.Task[bool] | None = None
            try:
                remaining = max(0.0, step.deadline - loop.time())
                if (
                    remaining > 0
                    and not write_task.done()
                    and not (step.stop_requested or step.run_ended or self._host.closing)
                ):
                    waiters: set[asyncio.Task[Any]] = {write_task}
                    if step.stop_event is not None:
                        stop_waiter = asyncio.create_task(step.stop_event.wait())
                        waiters.add(stop_waiter)
                    if step.shutdown_event is not None:
                        sh_waiter = asyncio.create_task(step.shutdown_event.wait())
                        waiters.add(sh_waiter)
                    with contextlib.suppress(Exception):
                        await asyncio.wait(waiters, timeout=remaining, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for waiter in (stop_waiter, sh_waiter):
                    if waiter is not None:
                        if not waiter.done():
                            waiter.cancel()
                            with contextlib.suppress(asyncio.CancelledError, Exception):
                                await waiter
                        else:
                            _consume_done_exception(waiter)
                if not write_task.done():
                    write_task.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await write_task
                else:
                    _consume_done_exception(write_task)
                self._release(step)

        task = asyncio.create_task(_wait_write())
        step.orphan_task = task
        self._track_bg_task(task)

    def _detach_orphan_step(self, step: _ActiveStep) -> None:
        """Monitors Stage 4-6 completion/interruption/timeout after client disconnect for 0ms slot release."""
        step.orphan = True
        if step.stop_requested or step.run_ended or self._host.closing:
            self._release(step)
            return
        if step.pause_event is not None and step.pause_event.done():
            self._release(step)
            return
        if step.command_event is not None and step.command_event.done():
            res = step.command_event.result()
            if res.get("kind") != "command" or res["event"].get("accepted") is not True:
                self._release(step)
                return

        loop = asyncio.get_running_loop()

        async def _monitor() -> None:
            try:
                if step.command_event is not None and not step.command_event.done():
                    rem = max(0.0, step.deadline - loop.time())
                    if rem <= 0:
                        return
                    try:
                        async with asyncio.timeout(rem):
                            cmd_res = await asyncio.shield(step.command_event)
                    except TimeoutError:
                        return
                    if cmd_res.get("kind") != "command" or cmd_res["event"].get("accepted") is not True:
                        return
                if step.pause_event is not None and not step.pause_event.done():
                    rem = max(0.0, step.deadline - loop.time())
                    if rem <= 0:
                        return
                    with contextlib.suppress(TimeoutError):
                        async with asyncio.timeout(rem):
                            await asyncio.shield(step.pause_event)
            finally:
                self._release(step)

        task = asyncio.create_task(_monitor())
        step.orphan_task = task
        self._track_bg_task(task)

    # ------------------------------------------------------------ Stage 1-8 execution

    def _validate_stage1(self, run_id: str, req: StepAndReadRequest) -> Run:
        if self._host.closing:
            _fail(503, "shutting-down", "the GUI server is stopping: start it again to go on",
                  mutated=False, phase="validate")
        if req.instance != self._host.instance:
            _fail(409, "session-changed",
                  f"instance {req.instance!r} does not match this server instance ({self._host.instance!r})",
                  mutated=False, phase="validate")
        run = self._host._find_run_by_id(run_id) if run_id else None
        if run is None:
            _fail(404, "not-found", f"no run named {run_id!r} is available", mutated=False, phase="validate")
        if (
            self._host._starting
            or self._host.current is not run
            or run.session.state != "running"
            or not run.session.launcher_running
            or not run.handle.can_send()
        ):
            _fail(409, "not-running", f"run {run_id!r} is not running", mutated=False, phase="validate")
        cmd_name = "step" if req.step_ms is not None else "run_until"
        said = launcher_refusal(run.session.launcher_state, cmd_name)
        if said is not None and said[0] == "not-running":
            _fail(409, "not-running", said[1], mutated=False, phase="validate")
        if self._active_step is not None:
            _fail(409, "step-in-progress", "another step-and-read operation is already in progress",
                  mutated=False, phase="validate")
        if not self._is_paused(run):
            _fail(409, "not-paused", f"run {run_id!r} is running: pause it before step-and-read",
                  mutated=False, phase="validate")
        if said is not None:
            _fail(409, said[0], said[1], mutated=False, phase="validate")
        needs_variables = bool(req.writes) or bool(req.read) or (req.staged_operation_seq is not None)
        if needs_variables and run.variables.state != READY:
            _fail(409, "variables-not-ready",
                  f"variables for run {run_id!r} are not ready (state: {run.variables.state})",
                  mutated=False, phase="validate")
        return run

    async def step_and_read(self, run_id: str, req: StepAndReadRequest) -> dict[str, Any]:
        """Executes Stages 1-8 for `POST /api/runs/{run_id}/step-and-read`."""
        run = self._validate_stage1(run_id, req)
        loop = asyncio.get_running_loop()
        step = _ActiveStep(
            run_id=run.session.id,
            stage="validate",
            start_epoch=self._current_time_epoch(run),
            stop_event=asyncio.Event(),
            shutdown_event=asyncio.Event(),
            deadline=loop.time() + (req.timeout_ms / 1000.0),
        )
        self._active_step = step
        handed_off_orphan = False
        try:
            # Stage 2: write/read validation & baseline capture
            parsed_writes: list[tuple[str, str, object]] = []
            at_ns: int | None = None
            late: str = req.late
            if req.writes:
                self._validate_write_allowed(run, run.session.launcher_state)
                try:
                    parsed_writes, at_ns, late = run.variables.check_write(
                        {"writes": req.writes, "at_ms": req.at_ms, "late": req.late}
                    )
                except Rejected as exc:
                    _fail(exc.status, exc.code, str(exc), mutated=False, phase="validate")

            parsed_reads = parse_read_refs(req.read)
            from_ns = self._current_paused_ns(run)
            from_ms = from_ns // NS_PER_MS
            initial_hold = self._current_holding(run)
            step.target_ns = (
                from_ns + req.step_ms * NS_PER_MS
                if req.step_ms is not None
                else req.run_until_ms * NS_PER_MS  # type: ignore[operator]
            )
            if req.run_until_ms is not None and step.target_ns < from_ns:
                _fail(400, "invalid-field",
                      f"run_until_ms ({req.run_until_ms}) must be >= current paused time ({from_ms} ms)",
                      mutated=False, phase="validate")
            if self._last_observed_run_id != run.session.id:
                self._last_observed_run_id = run.session.id
                self._last_observed_samples.clear()
            prev_samples = capture_prev_samples(
                run.variables.peers,
                parsed_reads,
                last_observed=self._last_observed_samples,
            )
            self._check_pre_step_interrupt(run, step, phase="validate")

            # Stage 3: write submission (when writes non-empty)
            wrote_any = bool(parsed_writes)
            if wrote_any:
                try:
                    await self._run_stage_write(run, step, parsed_writes, at_ns, late, req.timeout_ms)
                except asyncio.CancelledError:
                    handed_off_orphan = step.orphan
                    raise
                self._check_pre_step_interrupt(run, step, phase="write")
            else:
                self._check_pre_step_interrupt(run, step, phase="validate")

            # Stages 4-6: send CAS step command, await command acceptance, await target pause
            try:
                to_ns = await self._run_stage_step_and_wait(run, step, req, wrote_any=wrote_any)
            except asyncio.CancelledError:
                handed_off_orphan = step.orphan
                raise

            # Stage 7: settle snapshot & compute readings
            merged, readings = await self._run_stage_snapshot(run, step, parsed_reads, prev_samples, to_ns, req.timeout_ms)

            # Stage 8: operation reconciliation & HTTP 200 response
            return await self._run_stage_operations(
                run, step, req, parsed_writes, merged, readings,
                from_ms=from_ms, from_ns=from_ns, to_ns=to_ns, initial_hold=initial_hold,
            )
        finally:
            if not handed_off_orphan:
                self._release(step)

    async def _run_stage_write(
        self,
        run: Run,
        step: _ActiveStep,
        parsed_writes: list[tuple[str, str, object]],
        at_ns: int | None,
        late: str,
        timeout_ms: int,
    ) -> None:
        loop = asyncio.get_running_loop()
        step.stage = "write"
        step.mutated = True

        def _on_wrote(seq: int) -> None:
            step.operation_seq = seq
            run.recording.wrote(seq, parsed_writes, run.variables.operations.get(seq))

        write_task = asyncio.create_task(run.variables.write(parsed_writes, at_ns, late, on_wrote=_on_wrote))
        rem = step.deadline - loop.time()
        if rem <= 0:
            await _cancel_and_await(write_task)
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while submitting writes", phase="write")

        assert step.stop_event is not None
        stop_waiter = asyncio.create_task(step.stop_event.wait())
        try:
            done, _ = await asyncio.wait({write_task, stop_waiter}, timeout=rem, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            self._detach_orphan_write(step, write_task)
            await _cancel_and_await(stop_waiter)
            raise
        if not done:
            await _cancel_and_await(stop_waiter, write_task)
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while waiting for writes to queue",
                          phase="write")
        if stop_waiter in done and write_task not in done:
            await _cancel_and_await(write_task)
            self._check_pre_step_interrupt(run, step, phase="write")
        try:
            await _cancel_and_await(stop_waiter)
        except asyncio.CancelledError:
            _consume_done_exception(write_task)
            raise
        try:
            step.operation_seq = write_task.result()
        except Rejected as exc:
            mutated = (step.operation_seq is not None) or (exc.code not in _PRE_REGISTRATION_REFUSAL_CODES)
            step.mutated = mutated
            self._fail_op(run, step, exc.status, exc.code, str(exc), phase="write", mutated=mutated)

    async def _run_stage_step_and_wait(
        self,
        run: Run,
        step: _ActiveStep,
        req: StepAndReadRequest,
        *,
        wrote_any: bool,
    ) -> int:
        loop = asyncio.get_running_loop()
        step.stage = "step"
        cmd_id = self._next_command_id()
        step.command_id = cmd_id
        step.command_event = loop.create_future()
        step.pause_event = loop.create_future()
        cmd: dict[str, Any] = (
            {"command": "step", "ms": req.step_ms, "id": cmd_id, "if_time_epoch": step.start_epoch}
            if req.step_ms is not None
            else {"command": "run_until", "at_ms": req.run_until_ms, "id": cmd_id, "if_time_epoch": step.start_epoch}
        )
        if not run.handle.send_time(cmd):
            self._fail_op(run, step, 409, "not-running",
                          "the launcher's input is closed (it is ending): the step command was not sent",
                          phase="step", mutated=step.mutated)
        step.mutated = True
        run.variables.unsettle()
        rem = step.deadline - loop.time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {req.timeout_ms} ms while flushing the step command",
                          phase="step")
        try:
            drain_ok = await run.handle.drain(min(STEP_STDIN_DRAIN_S, rem))
        except asyncio.CancelledError:
            self._detach_orphan_step(step)
            raise
        if not drain_ok:
            self._fail_op(run, step, 409, "not-running",
                          "the launcher's input closed while sending the step command", phase="step")

        # Stage 5: await command acceptance
        step.stage = "wait-command"
        cmd_res = await self._await_step_future(
            run, step, step.command_event, timeout_ms=req.timeout_ms, phase="wait-command"
        )
        if cmd_res["kind"] == "shutdown":
            self._fail_op(run, step, 503, "shutting-down",
                          "the GUI server is stopping while waiting for step command acceptance", phase="wait-command")
        if cmd_res["kind"] in ("stop", "run-ended"):
            reason = cmd_res.get("reason") or "run-ended"
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted ({reason}) before command acceptance",
                          phase="wait-command", reason=reason)
        ev = cmd_res["event"]
        if ev.get("accepted") is not True:
            reason = ev.get("reason") or "command-refused"
            msg = ev.get("message") or f"launcher refused step command ({reason})"
            self._fail_op(run, step, 409, "interrupted", msg, phase="wait-command", mutated=wrote_any, reason=reason)
        if step.expected_epoch is None:
            ev_epoch = ev.get("time_epoch")
            if type(ev_epoch) is int:
                step.expected_epoch = ev_epoch
                step.expected_epoch_authoritative = True
            else:
                step.expected_epoch = step.start_epoch + 1

        # Stage 6: await target pause
        step.stage = "wait-pause"
        pause_res = await self._await_step_future(
            run, step, step.pause_event, timeout_ms=req.timeout_ms, phase="wait-pause"
        )
        pkind = pause_res["kind"]
        if pkind == "shutdown":
            self._fail_op(run, step, 503, "shutting-down",
                          "the GUI server is stopping while waiting for the simulation to pause", phase="wait-pause")
        if pkind != "paused":
            reason = pause_res.get("reason") or pkind
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted while advancing virtual time ({reason})",
                          phase="wait-pause", reason=reason)
        pause_ev = pause_res.get("event")
        if isinstance(pause_ev, dict):
            step.to_ns_exact = type(pause_ev.get("paused_at_ns")) is int
            step.stage6_holding = pause_ev.get("holding") is True
            if type(pause_ev.get("time_epoch")) is int:
                step.expected_epoch_authoritative = True
        return int(pause_res["to_ns"])

    async def _run_stage_snapshot(
        self,
        run: Run,
        step: _ActiveStep,
        parsed_reads: dict[str, tuple[str, str]],
        prev_samples: PrevSampleMap,
        to_ns: int,
        timeout_ms: int,
    ) -> tuple[MergedSnapshot | None, dict[str, dict[str, Any]]]:
        loop = asyncio.get_running_loop()
        step.stage = "snapshot"
        self._check_post_pause_alive(run, step, phase="snapshot")
        if run.variables.closed or run.variables.state == "ended":
            self._fail_op(
                run, step, 409, "interrupted", "run ended before snapshot could be read",
                phase="snapshot", reason="run-ended",
            )
        if run.variables.state == "off" or not parsed_reads:
            return None, {}
        merged: MergedSnapshot | None = None
        readable_peers = list(
            dict.fromkeys(p for p, _ in parsed_reads.values() if p in run.variables.peers)
        )
        if readable_peers:
            rem = step.deadline - loop.time()
            if rem <= 0:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms before reading snapshot", phase="snapshot")
            assert step.stop_event is not None
            snap_task = asyncio.create_task(
                run.variables.read_snapshot_for_api(readable_peers, settle=True, timeout_s=rem)
            )
            stop_waiter = asyncio.create_task(step.stop_event.wait())
            try:
                done, _ = await asyncio.wait(
                    {snap_task, stop_waiter}, timeout=rem, return_when=asyncio.FIRST_COMPLETED
                )
            except asyncio.CancelledError:
                await _cancel_and_await(stop_waiter, snap_task)
                raise
            if not done:
                await _cancel_and_await(stop_waiter, snap_task)
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reading snapshot", phase="snapshot")
            if stop_waiter in done and snap_task not in done:
                await _cancel_and_await(snap_task)
                self._check_post_pause_alive(run, step, phase="snapshot")
            try:
                await _cancel_and_await(stop_waiter)
            except asyncio.CancelledError:
                _consume_done_exception(snap_task)
                raise
            try:
                merged = snap_task.result()
            except TimeoutError:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reading snapshot", phase="snapshot")
            except SourceError as exc:
                self._check_post_pause_alive(run, step, phase="snapshot")
                if run.variables.closed or run.variables.state == "ended":
                    self._fail_op(run, step, 409, "interrupted", "run ended before snapshot could be read",
                                  phase="snapshot", reason="run-ended")
                detail_msg = run.variables._clean(str(exc))
                if exc.kind == "timeout":
                    self._fail_op(
                        run, step, 504, "snapshot-timeout",
                        f"the control server did not answer the snapshot read in time: {detail_msg}",
                        phase="snapshot", reason="snapshot-timeout",
                    )
                self._fail_op(
                    run, step, 502, "snapshot-failed",
                    f"the control server could not read the snapshot: {detail_msg}",
                    phase="snapshot", reason="snapshot-failed",
                )
            self._check_post_pause_alive(run, step, phase="snapshot")
            if run.variables.closed or run.variables.state == "ended":
                self._fail_op(run, step, 409, "interrupted", "run ended before snapshot could be read",
                              phase="snapshot", reason="run-ended")
            if merged is None:
                self._fail_op(run, step, 502, "snapshot-failed",
                              "the control server returned no snapshot",
                              phase="snapshot", reason="snapshot-failed")
            mismatch = validate_stage7_snapshot(
                merged,
                to_ns=to_ns,
                to_ns_exact=step.to_ns_exact,
                stage6_holding=step.stage6_holding,
                expected_epoch=step.expected_epoch,
                expected_epoch_authoritative=step.expected_epoch_authoritative,
                pause_requested=step.pause_requested,
            )
            if mismatch is not None:
                self._fail_op(run, step, 409, "interrupted", mismatch[1], phase="snapshot", reason=mismatch[0])
        observed_out: dict[str, tuple[Sample, dict[str, object]] | None] = {}
        readings = build_readings(
            peers=run.variables.peers,
            parsed_reads=parsed_reads,
            prev_samples=prev_samples,
            merged=merged,
            observed_out=observed_out,
        )
        if self._last_observed_run_id == run.session.id:
            for peer_name, obs in observed_out.items():
                if obs is None:
                    self._last_observed_samples.pop(peer_name, None)
                else:
                    self._last_observed_samples[peer_name] = obs
        return merged, readings

    async def _run_stage_operations(
        self,
        run: Run,
        step: _ActiveStep,
        req: StepAndReadRequest,
        parsed_writes: list[tuple[str, str, object]],
        merged: MergedSnapshot | None,
        readings: dict[str, dict[str, Any]],
        *,
        from_ms: int,
        from_ns: int,
        to_ns: int,
        initial_hold: bool,
    ) -> dict[str, Any]:
        step.stage = "operation"
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down",
                          "the GUI server is stopping while reconciling write outcomes", phase="operation")

        op_record: dict[str, Any] | None = None
        writes_out: dict[str, dict[str, Any]] = {}
        if step.operation_seq is not None:
            op_record = await self._reconcile_operation(run, step, step.operation_seq, timeout_ms=req.timeout_ms)
            writes_out = build_write_outcomes(step.operation_seq, parsed_writes, op_record)

        staged_out: dict[str, dict[str, Any]] | None = None
        if req.staged_operation_seq is not None:
            staged_record = await self._reconcile_operation(
                run, step, req.staged_operation_seq, timeout_ms=req.timeout_ms
            )
            staged_items = run.variables.operation_writes(req.staged_operation_seq)
            staged_out = build_write_outcomes(req.staged_operation_seq, staged_items, staged_record)

        final_epoch = step.expected_epoch if step.expected_epoch is not None else step.start_epoch
        if merged is not None and merged.time.time_epoch > final_epoch:
            final_epoch = merged.time.time_epoch

        return build_step_and_read_response(
            instance=self._host.instance,
            run_id=run.session.id,
            final_epoch=final_epoch,
            from_ms=from_ms,
            from_ns=from_ns,
            to_ns=to_ns,
            initial_hold=initial_hold,
            writes_out=writes_out,
            staged_out=staged_out,
            readings=readings,
            op_record=op_record,
        )

    # ------------------------------------------------------------ internal helpers

    async def _await_step_future(
        self,
        run: Run,
        step: _ActiveStep,
        fut: asyncio.Future[dict[str, Any]],
        *,
        timeout_ms: int,
        phase: StepCoordinatorPhase,
    ) -> dict[str, Any]:
        rem = step.deadline - asyncio.get_running_loop().time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms ({phase})", phase=phase)
        try:
            async with asyncio.timeout(rem):
                return await asyncio.shield(fut)
        except asyncio.CancelledError:
            self._detach_orphan_step(step)
            raise
        except TimeoutError:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms ({phase})", phase=phase)

    async def _reconcile_operation(
        self,
        run: Run,
        step: _ActiveStep,
        seq: int,
        *,
        timeout_ms: int,
    ) -> dict[str, Any] | None:
        rem = step.deadline - asyncio.get_running_loop().time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        assert step.shutdown_event is not None
        op_task = asyncio.create_task(run.variables.wait_operation_done(seq, timeout_s=rem))
        sh_waiter = asyncio.create_task(step.shutdown_event.wait())
        try:
            done, _ = await asyncio.wait(
                {op_task, sh_waiter}, timeout=rem, return_when=asyncio.FIRST_COMPLETED
            )
        except asyncio.CancelledError:
            await _cancel_and_await(sh_waiter, op_task)
            raise
        if not done:
            await _cancel_and_await(sh_waiter, op_task)
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        if sh_waiter in done and op_task not in done:
            await _cancel_and_await(op_task)
            self._fail_op(run, step, 503, "shutting-down",
                          "the GUI server is stopping while reconciling write outcomes", phase="operation")
        try:
            await _cancel_and_await(sh_waiter)
        except asyncio.CancelledError:
            _consume_done_exception(op_task)
            raise
        try:
            return op_task.result()
        except TimeoutError:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        except SourceError as exc:
            if exc.kind == "timeout":
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                              phase="operation")
            return _op_copy(run, seq)

    def _check_pre_step_interrupt(self, run: Run, step: _ActiveStep, *, phase: StepCoordinatorPhase) -> None:
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down", "the GUI server is stopping",
                          phase=phase, mutated=step.mutated)
        if step.stop_requested or step.run_ended or run.session.state != "running":
            reason = step.stop_reason or ("stop-requested" if step.stop_requested else "run-ended")
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted ({reason}) before advancing virtual time",
                          phase=phase, mutated=step.mutated, reason=reason)
        if step.pause_requested:
            self._fail_op(run, step, 409, "interrupted",
                          "step-and-read was interrupted by pause before advancing virtual time",
                          phase=phase, mutated=step.mutated, reason="pause-interrupted")

    def _check_post_pause_alive(self, run: Run, step: _ActiveStep, *, phase: StepCoordinatorPhase) -> None:
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down", "the GUI server is stopping", phase=phase)
        if step.stop_requested or step.run_ended or run.session.state != "running":
            reason = step.stop_reason or ("stop-requested" if step.stop_requested else "run-ended")
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted ({reason}) after advancing virtual time",
                          phase=phase, reason=reason)

    @staticmethod
    def _validate_write_allowed(run: Run, ls: dict[str, Any] | None) -> None:
        said = launcher_refusal(ls, "write")
        if said is not None and said[0] == "scenario-running" and run.session.scenario_handed_over:
            said = None
        if said is None and ls is None and run.session.scenario is not None and not run.session.scenario_handed_over:
            said = (
                "scenario-running",
                f"the run {run.session.id} plays the scenario {run.session.scenario}: "
                "variables cannot be written while it runs",
            )
        if said is not None and said[0] != "no-control-server":
            _fail(409, said[0], said[1], mutated=False, phase="validate")
        if control.FEATURE not in run.features:
            _fail(400, "unsupported",
                  "the launcher of this run was built without a control server: its ECUs' variables cannot be written",
                  mutated=False, phase="validate")

    @staticmethod
    def _is_paused(run: Run) -> bool:
        ls = run.session.launcher_state
        if isinstance(ls, dict) and isinstance(ls.get("paused"), bool):
            return ls["paused"]
        t = run.variables.time
        return bool(t is not None and t.paused and not t.ended)

    @staticmethod
    def _event_paused_ns(ev: dict[str, Any]) -> int | None:
        raw_ns = ev.get("paused_at_ns")
        if type(raw_ns) is int:
            return raw_ns
        raw_ms = ev.get("paused_at_ms")
        return raw_ms * NS_PER_MS if type(raw_ms) is int else None

    @classmethod
    def _current_paused_ns(cls, run: Run) -> int:
        ls = run.session.launcher_state
        if isinstance(ls, dict) and (ev_ns := cls._event_paused_ns(ls)) is not None:
            return ev_ns
        t = run.variables.time
        return t.now_ns if t is not None else 0

    @staticmethod
    def _current_holding(run: Run) -> bool:
        ls = run.session.launcher_state
        if isinstance(ls, dict) and isinstance(ls.get("holding"), bool):
            return ls["holding"]
        t = run.variables.time
        return bool(t is not None and (t.holding or (t.paused and not t.running and not t.ended)))

    @staticmethod
    def _current_time_epoch(run: Run) -> int:
        ls = run.session.launcher_state
        if isinstance(ls, dict) and type(ls.get("time_epoch")) is int and ls["time_epoch"] >= 0:
            return ls["time_epoch"]
        t = run.variables.time
        return t.time_epoch if (t is not None and t.time_epoch >= 0) else 0
