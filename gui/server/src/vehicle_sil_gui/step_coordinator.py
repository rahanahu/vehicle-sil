"""Single-slot coordinated write -> time-advance -> pause -> snapshot -> operation reconciliation.

Owns `_active_step` via a single Run-scoped owner task (`asyncio.shield`), non-queued mutual
exclusion with normal writes and time commands, `if_time_epoch` CAS sequencing, observed future
pause reservation checks, Stage 1-8 interruption/disconnect handling, and bounded shutdown drain.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Coroutine
import contextlib
import logging
from dataclasses import dataclass
from typing import Any, Literal, NoReturn, Protocol, TypeVar

from .contracts import MAX_ID, StepAndReadRequest, StepCoordinatorPhase
from .refusal import Refused
from .run_sink import Run
from .run_state import launcher_refusal
from .source import SourceError
from .step_coordinator_payload import (
    BaselineMap,
    build_readings,
    build_step_and_read_response,
    build_step_window,
    build_write_outcomes,
    capture_baseline_from_snapshot,
    fail_step as _fail,
    parse_read_refs,
    step_error_detail,
    validate_pre_step_snapshot,
    validate_stage7_snapshot,
)
from .variables import NS_PER_MS, READY, Rejected
from .variables_state import MergedSnapshot, SnapshotProjectionError

__all__ = ["MAX_SAFE_WIRE_ID", "STEP_STDIN_DRAIN_S", "StepCoordinator", "step_error_detail"]

log = logging.getLogger("vehicle_sil_gui")

STEP_STDIN_DRAIN_S = 2.0
_COMMAND_ID_BASE = 1_000_000_000
MAX_SAFE_WIRE_ID = min(MAX_ID, (1 << 53) - 1)  # JS Number.MAX_SAFE_INTEGER (MAX_ID is 2**53)
_PRE_REGISTRATION_REFUSAL_CODES = frozenset({
    "write-busy",
    "variables-not-ready",
    "write-refused",
    "launcher-unsupported",
})
_SHUTDOWN_DRAIN_S = 1.0
_T = TypeVar("_T")


def _set_future(fut: asyncio.Future[dict[str, Any]] | None, value: dict[str, Any]) -> None:
    if fut is not None and not fut.done():
        fut.set_result(value)


def _op_copy(run: Run, seq: int | None) -> dict[str, Any] | None:
    if seq is None:
        return None
    entry = run.variables.operation_for_write(seq)
    return dict(entry) if entry is not None else None


def _consume_done_exception(task: asyncio.Task[Any]) -> None:
    if task.done() and not task.cancelled():
        with contextlib.suppress(BaseException):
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


async def _race_bounded(
    coro: Coroutine[Any, Any, _T],
    *,
    timeout_s: float,
    events: tuple[asyncio.Event, ...],
) -> tuple[Literal["done", "timeout", "interrupted"], _T | None]:
    """Runs `coro` bounded by `timeout_s`, waking immediately when any event in `events` sets."""
    work = asyncio.create_task(coro)
    waiters = tuple(asyncio.create_task(ev.wait()) for ev in events)
    try:
        done, _ = await asyncio.wait({work, *waiters}, timeout=timeout_s, return_when=asyncio.FIRST_COMPLETED)
    except asyncio.CancelledError:
        await _cancel_and_await(*waiters, work)
        raise
    if not done:
        await _cancel_and_await(*waiters, work)
        return "timeout", None
    if work not in done:
        await _cancel_and_await(work, *waiters)
        return "interrupted", None
    try:
        await _cancel_and_await(*waiters)
    except asyncio.CancelledError:
        _consume_done_exception(work)
        raise
    return "done", work.result()


@dataclass
class _ActiveStep:
    run_id: str
    stage: StepCoordinatorPhase
    start_epoch: int
    expected_epoch: int | None = None
    expected_epoch_authoritative: bool = False
    command_id: int | None = None
    command_name: Literal["step", "run_until"] | None = None
    target_ns: int | None = None
    stage6_holding: bool = False
    confirmed_window: dict[str, Any] | None = None
    mutated: bool = False
    operation_seq: int | None = None
    orphan: bool = False
    caller_cancelled: bool = False
    pause_requested: bool = False
    stop_requested: bool = False
    stop_reason: str | None = None
    stage7_diverged_reason: str | None = None
    run_ended: bool = False
    command_event: asyncio.Future[dict[str, Any]] | None = None
    pause_event: asyncio.Future[dict[str, Any]] | None = None
    stop_event: asyncio.Event | None = None
    shutdown_event: asyncio.Event | None = None
    caller_gone_event: asyncio.Event | None = None
    is_disconnected: Callable[[], bool] | None = None
    deadline: float = 0.0
    owner_task: asyncio.Task[Any] | None = None
    caller_task: asyncio.Task[Any] | None = None

    def is_caller_gone(self) -> bool:
        if self.caller_cancelled or self.orphan:
            return True
        if self.caller_task is not None and (self.caller_task.cancelling() > 0 or self.caller_task.cancelled()):
            self.caller_cancelled = True
            self.orphan = True
            if self.caller_gone_event is not None:
                self.caller_gone_event.set()
            return True
        if self.is_disconnected is not None and self.is_disconnected():
            self.orphan = True
            return True
        return False


class _StepHost(Protocol):
    """Narrow RunManager surface consumed by `StepCoordinator`."""

    instance: str
    current: Run | None
    _starting: bool

    @property
    def closing(self) -> bool: ...

    def _find_run_by_id(self, run_id: str) -> Run | None: ...

    def normal_writes_in_flight(self, run_id: str) -> int: ...


class StepCoordinator:
    """Non-queued single-slot coordinator for `POST /api/runs/{run_id}/step-and-read`."""

    def __init__(self, host: _StepHost) -> None:
        self._host = host
        self._active_step: _ActiveStep | None = None
        self._command_seq = _COMMAND_ID_BASE
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._future_pause_at_ns: dict[str, int] = {}
        self._handed_over_runs: set[str] = set()
        self._external_command_ids: dict[str, set[int]] = {}
        self._external_in_flight: Callable[[str, int], bool] | None = None

    def bind_in_flight_check(self, predicate: Callable[[str, int], bool]) -> None:
        """Connects external in-flight wire-id lookup (e.g. `TimeCommandWaiters.is_in_flight`)."""
        self._external_in_flight = predicate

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
                409, "step-in-progress", f"cannot run {action} while a step-and-read operation is in progress",
                mutated=False, phase="validate", instance=self._host.instance, run_id=run_id,
            )

    def is_command_id_in_flight(self, run_id: str, cmd_id: int) -> bool:
        """Returns True if `cmd_id` is currently used by an active step-and-read on `run_id`."""
        step = self._active_step
        return step is not None and step.run_id == run_id and step.command_id == cmd_id

    def note_external_command_id(self, run_id: str, cmd_id: int) -> None:
        """Records an external `POST /api/time` command id so `StepCoordinator` never collides with it."""
        if self._command_seq < cmd_id <= MAX_SAFE_WIRE_ID:
            self._external_command_ids.setdefault(run_id, set()).add(cmd_id)

    def allocate_command_id(
        self,
        run_id: str,
        *,
        is_in_flight: Callable[[str, int], bool] | None = None,
    ) -> int:
        """Allocates the next server-owned command id, skipping external and in-flight ids."""
        reserved = self._external_command_ids.get(run_id)
        while True:
            self._command_seq += 1
            if self._command_seq > MAX_SAFE_WIRE_ID:
                self._command_seq = _COMMAND_ID_BASE + 1
            candidate = self._command_seq
            if reserved is not None and candidate in reserved:
                reserved.discard(candidate)
                continue
            if self.is_command_id_in_flight(run_id, candidate):
                continue
            if self._external_in_flight is not None and self._external_in_flight(run_id, candidate):
                continue
            if (
                is_in_flight is not None
                and is_in_flight is not self._external_in_flight
                and is_in_flight(run_id, candidate)
            ):
                continue
            return candidate

    def _next_command_id(self, run_id: str) -> int:
        return self.allocate_command_id(run_id)

    def _release(self, run: Run, step: _ActiveStep) -> None:
        if self._active_step is step:
            self._active_step = None
        if step.owner_task is not None and run.step_task is step.owner_task:
            run.step_task = None

    def _fail_op(
        self,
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
            mutated=mutated,
            reason=reason,
            operation=_op_copy(run, step.operation_seq),
            phase=phase,
            instance=self._host.instance,
            run_id=run.session.id,
            time_epoch=step.expected_epoch if step.confirmed_window is not None else None,
            time=step.confirmed_window,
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
        """Synchronously wakes any step waiting on a run that exited or finished and clears run-scoped state."""
        self._future_pause_at_ns.pop(run_id, None)
        self._handed_over_runs.discard(run_id)
        self._external_command_ids.pop(run_id, None)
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

    def _update_future_pause_tracking(self, run_id: str, ev: dict[str, Any]) -> None:
        """Tracks accepted future pause reservations from launcher `command` and `state` events."""
        kind = ev.get("event")
        if kind == "command" and ev.get("accepted") is True:
            cmd = ev.get("command")
            at_ms = ev.get("at_ms")
            if cmd == "pause":
                if type(at_ms) is int and at_ms >= 0:
                    self._future_pause_at_ns[run_id] = at_ms * NS_PER_MS
                else:
                    self._future_pause_at_ns.pop(run_id, None)
            elif cmd in ("resume", "step"):
                self._future_pause_at_ns.pop(run_id, None)
            elif cmd == "run_until":
                target_ns = at_ms * NS_PER_MS if (type(at_ms) is int and at_ms >= 0) else None
                run = self._host._find_run_by_id(run_id)
                ls = run.session.launcher_state if run is not None else None
                if isinstance(ls, dict) and ls.get("paused") is True:
                    paused_ns = self._event_paused_ns(ls)
                    if target_ns is None or paused_ns is None or target_ns <= paused_ns:
                        return
                    self._future_pause_at_ns[run_id] = target_ns
                elif target_ns is not None:
                    self._future_pause_at_ns[run_id] = target_ns
                else:
                    self._future_pause_at_ns.pop(run_id, None)
        elif kind == "state":
            if ev.get("handed_over") is True and ev.get("paused") is True and run_id not in self._handed_over_runs:
                self._handed_over_runs.add(run_id)
                self._future_pause_at_ns.pop(run_id, None)
                return
            reserved = self._future_pause_at_ns.get(run_id)
            if reserved is not None and ev.get("paused") is True:
                paused_ns = self._event_paused_ns(ev)
                if paused_ns is not None and paused_ns >= reserved:
                    self._future_pause_at_ns.pop(run_id, None)

    def _evaluate_state_event(self, step: _ActiveStep, ev: dict[str, Any]) -> None:
        """Evaluates one launcher `state` event against `step`'s expected epoch and target stop point."""
        if step.expected_epoch is None:
            return
        ev_epoch = ev.get("time_epoch") if type(ev.get("time_epoch")) is int else None
        if ev_epoch is None or ev_epoch < step.expected_epoch:
            return
        if ev_epoch > step.expected_epoch:
            reason = "pause-interrupted" if step.pause_requested else "epoch-mismatch"
            if step.stage == "operation":
                return
            if step.stage == "snapshot" or (step.pause_event is not None and step.pause_event.done()):
                if step.stage7_diverged_reason is None:
                    step.stage7_diverged_reason = reason
                if step.stop_event is not None:
                    step.stop_event.set()
                return
            _set_future(step.pause_event, {"kind": "epoch-diverged", "event": ev, "reason": reason})
            return
        if ev.get("paused") is not True:
            return  # Same epoch while moving (paused=False, paused_at_ns=None, including speed updates): keep waiting.
        paused_at_ns = self._event_paused_ns(ev)
        if paused_at_ns is None or step.target_ns is None:
            return
        if ev.get("holding") is True:
            _set_future(step.pause_event, {"kind": "holding-not-cleared", "event": ev, "reason": "holding-not-cleared"})
            return
        if paused_at_ns == step.target_ns:
            _set_future(step.pause_event, {"kind": "paused", "event": ev, "to_ns": paused_at_ns})
        elif paused_at_ns < step.target_ns:
            reason = "pause-interrupted" if step.pause_requested else "early-pause"
            _set_future(step.pause_event, {"kind": "early-pause", "event": ev, "reason": reason})
        else:
            _set_future(step.pause_event, {"kind": "overshoot", "event": ev, "reason": "overshoot"})

    def on_launcher_event(self, run_id: str, ev: dict[str, Any]) -> None:
        """Synchronously delivers launcher `command`, `state`, `phase`, and `result` events."""
        kind = ev.get("event")
        if (kind == "phase" and ev.get("phase") in ("stopping", "ended")) or kind == "result":
            self.on_run_ended(run_id)
            return
        if kind == "command":
            if type(ev.get("id")) is int:
                self.note_external_command_id(run_id, ev["id"])
            self._update_future_pause_tracking(run_id, ev)
        elif kind == "state":
            if ev.get("phase") in ("stopping", "ended"):
                self.on_run_ended(run_id)
                return
            self._update_future_pause_tracking(run_id, ev)

        step = self._active_step
        if step is None or step.run_id != run_id:
            return
        if kind == "command":
            if step.command_id is None or ev.get("id") != step.command_id:
                return
            if step.command_name is not None and ev.get("command") != step.command_name:
                return
            if ev.get("source") not in (None, "stdin"):
                return
            if ev.get("accepted") is True:
                ev_epoch = ev.get("time_epoch")
                expected_next = step.start_epoch + 1
                if type(ev_epoch) is int:
                    if ev_epoch != expected_next:
                        _set_future(step.command_event, {"kind": "epoch-mismatch", "event": ev, "reason": "epoch-mismatch"})
                        return
                    step.expected_epoch = ev_epoch
                    step.expected_epoch_authoritative = True
                else:
                    step.expected_epoch = expected_next
                ev_at_ms = ev.get("at_ms")
                if type(ev_at_ms) is int and ev_at_ms >= 0:
                    step.target_ns = ev_at_ms * NS_PER_MS
            _set_future(step.command_event, {"kind": "command", "event": ev})
            return
        if kind == "state":
            self._evaluate_state_event(step, ev)

    def on_shutdown(self) -> None:
        """Synchronously wakes active waiters during server shutdown; owner tasks drain in `aclose()`."""
        self._future_pause_at_ns.clear()
        self._handed_over_runs.clear()
        self._external_command_ids.clear()
        step = self._active_step
        if step is not None:
            if step.shutdown_event is not None:
                step.shutdown_event.set()
            self._signal_terminal(step, {"kind": "shutdown", "reason": "shutting-down"})

    async def aclose(self) -> None:
        """Awaits and collects all Run-owned step tasks during server shutdown."""
        self.on_shutdown()
        tasks = list(self._bg_tasks)
        if not tasks:
            self._active_step = None
            return
        done, pending = await asyncio.wait(tasks, timeout=_SHUTDOWN_DRAIN_S)
        for task in done:
            _consume_done_exception(task)
        if pending:
            await _cancel_and_await(*pending)
        self._active_step = None

    def _track_owner_task(self, task: asyncio.Task[Any]) -> None:
        self._bg_tasks.add(task)

        def _done(t: asyncio.Task[Any]) -> None:
            self._bg_tasks.discard(t)
            if not t.cancelled():
                exc = t.exception()
                if isinstance(exc, Exception) and not isinstance(exc, Refused):
                    log.exception("step-and-read owner task failed", exc_info=exc)

        task.add_done_callback(_done)

    # ------------------------------------------------------------ Stage 1-8 execution

    def _validate_stage1(self, run_id: str, req: StepAndReadRequest) -> tuple[Run, int, int, bool]:
        inst = self._host.instance
        if self._host.closing:
            _fail(503, "shutting-down", "the GUI server is stopping: start it again to go on",
                  mutated=False, phase="validate", instance=inst)
        if req.instance != inst:
            _fail(409, "session-changed",
                  f"instance {req.instance!r} does not match this server instance ({inst!r})",
                  mutated=False, phase="validate", instance=inst, run_id=run_id or None)
        run = self._host._find_run_by_id(run_id) if run_id else None
        if run is None:
            _fail(404, "not-found", f"no run named {run_id!r} is available",
                  mutated=False, phase="validate", instance=inst)
        if (
            self._host._starting
            or self._host.current is not run
            or run.session.state != "running"
            or not run.session.launcher_running
            or not run.handle.can_send()
            or self._is_stopping_or_ended(run)
        ):
            _fail(409, "not-running", f"run {run_id!r} is not running",
                  mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        cmd_name = "step" if req.step_ms is not None else "run_until"
        said = launcher_refusal(run.session.launcher_state, cmd_name)
        if said is not None and said[0] == "not-running":
            _fail(409, "not-running", said[1], mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        if self._active_step is not None:
            _fail(409, "step-in-progress", "another step-and-read operation is already in progress",
                  mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        if self._host.normal_writes_in_flight(run.session.id) > 0:
            _fail(409, "write-in-progress", "a variable write is currently being admitted on this run",
                  mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        start_point = self._capture_start_point(run)
        if start_point is None:
            _fail(409, "not-paused",
                  f"run {run_id!r} does not have a confirmed pause point: pause it before step-and-read",
                  mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        start_epoch, from_ns, initial_hold = start_point
        if said is not None:
            _fail(409, said[0], said[1], mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        if req.step_ms is not None:
            reserved_ns = self._future_pause_at_ns.get(run.session.id)
            if reserved_ns is not None and reserved_ns > from_ns:
                _fail(409, "future-pause",
                      f"a future pause is scheduled at {reserved_ns // NS_PER_MS} ms: relative step refused",
                      mutated=False, reason="future-pause", phase="validate", instance=inst, run_id=run.session.id)
        needs_variables = bool(req.writes) or bool(req.read) or (req.staged_operation_seq is not None)
        if needs_variables and run.variables.state != READY:
            _fail(409, "variables-not-ready",
                  f"variables for run {run_id!r} are not ready (state: {run.variables.state})",
                  mutated=False, phase="validate", instance=inst, run_id=run.session.id)
        return run, start_epoch, from_ns, initial_hold

    async def step_and_read(
        self,
        run_id: str,
        req: StepAndReadRequest,
        *,
        is_disconnected: Callable[[], bool] | None = None,
    ) -> dict[str, Any]:
        """Executes Stages 1-8 via a single Run-owned task shielded from HTTP waiter cancellation."""
        run, start_epoch, from_ns, initial_hold = self._validate_stage1(run_id, req)
        from_ms = from_ns // NS_PER_MS
        parsed_writes: list[tuple[str, str, object]] = []
        parsed_targets: dict[str, tuple[str, int]] = {}
        write_peer_generations: dict[str, int] = {}
        write_enums: dict[tuple[str, str], list[dict] | None] = {}
        at_ns: int | None = None
        late: str = req.late
        if req.writes:
            self._validate_write_allowed(run, run.session.launcher_state)
            raw_targets = (
                {
                    peer: {"incarnation": target.incarnation, "connection_id": target.connection_id}
                    for peer, target in req.targets.items()
                }
                if req.targets is not None
                else None
            )
            try:
                parsed_writes, parsed_targets, at_ns, late = run.variables.check_write(
                    {"writes": req.writes, "targets": raw_targets, "at_ms": req.at_ms, "late": req.late}
                )
            except Rejected as exc:
                _fail(exc.status, exc.code, str(exc),
                      mutated=False, phase="validate", instance=self._host.instance, run_id=run.session.id)
            write_peer_generations, write_enums = run.variables.capture_write_recording_meta(
                parsed_writes, parsed_targets
            )
        parsed_reads = parse_read_refs(req.read)
        target_ns = (
            from_ns + req.step_ms * NS_PER_MS
            if req.step_ms is not None
            else req.run_until_ms * NS_PER_MS  # type: ignore[operator]
        )
        if req.run_until_ms is not None and target_ns < from_ns:
            _fail(400, "invalid-field",
                  f"run_until_ms ({req.run_until_ms}) must be >= current paused time ({from_ms} ms)",
                  mutated=False, phase="validate", instance=self._host.instance, run_id=run.session.id)
        if is_disconnected is not None and is_disconnected():
            _fail(409, "interrupted", "client disconnected before starting step-and-read",
                  mutated=False, reason="client-disconnected", phase="validate",
                  instance=self._host.instance, run_id=run.session.id)

        loop = asyncio.get_running_loop()
        step = _ActiveStep(
            run_id=run.session.id,
            stage="validate",
            start_epoch=start_epoch,
            target_ns=target_ns,
            stop_event=asyncio.Event(),
            shutdown_event=asyncio.Event(),
            caller_gone_event=asyncio.Event(),
            is_disconnected=is_disconnected,
            deadline=loop.time() + (req.timeout_ms / 1000.0),
            caller_task=asyncio.current_task(),
        )
        self._active_step = step
        owner_task = asyncio.create_task(
            self._execute_step(
                run, step, req,
                parsed_writes=parsed_writes, parsed_targets=parsed_targets, at_ns=at_ns, late=late,
                write_peer_generations=write_peer_generations, write_enums=write_enums,
                parsed_reads=parsed_reads, from_ms=from_ms, from_ns=from_ns, initial_hold=initial_hold,
            ),
            name=f"step-coordinator:{run.session.id}",
        )
        step.owner_task = owner_task
        run.step_task = owner_task
        self._track_owner_task(owner_task)
        try:
            return await asyncio.shield(owner_task)
        except asyncio.CancelledError:
            step.caller_cancelled = True
            step.orphan = True
            if step.caller_gone_event is not None:
                step.caller_gone_event.set()
            raise

    async def _execute_step(
        self,
        run: Run,
        step: _ActiveStep,
        req: StepAndReadRequest,
        *,
        parsed_writes: list[tuple[str, str, object]],
        parsed_targets: dict[str, tuple[str, int]],
        at_ns: int | None,
        late: str,
        write_peer_generations: dict[str, int],
        write_enums: dict[tuple[str, str], list[dict] | None],
        parsed_reads: dict[str, tuple[str, str]],
        from_ms: int,
        from_ns: int,
        initial_hold: bool,
    ) -> dict[str, Any]:
        """Single Run-owned execution for Stages 2-8; owns slot release exclusively in its `finally`."""
        try:
            baselines: BaselineMap = {}
            if parsed_reads:
                readable_peers = list(
                    dict.fromkeys(
                        p
                        for p, v in parsed_reads.values()
                        if p in run.variables.peers and v in run.variables.peers[p].index
                    )
                )
                if readable_peers:
                    baselines = await self._run_stage_preread(
                        run, step, readable_peers=readable_peers, from_ns=from_ns,
                        initial_hold=initial_hold, has_writes=bool(parsed_writes), timeout_ms=req.timeout_ms,
                    )
            self._check_pre_step_interrupt(run, step, phase="validate")

            wrote_any = bool(parsed_writes)
            if wrote_any:
                await self._run_stage_write(
                    run,
                    step,
                    parsed_writes,
                    parsed_targets,
                    at_ns,
                    late,
                    req.timeout_ms,
                    write_peer_generations=write_peer_generations,
                    write_enums=write_enums,
                )
                self._check_pre_step_interrupt(run, step, phase="write")
            else:
                self._check_pre_step_interrupt(run, step, phase="validate")

            to_ns = await self._run_stage_step_and_wait(
                run, step, req, wrote_any=wrote_any, from_ms=from_ms, from_ns=from_ns, initial_hold=initial_hold,
            )
            if step.is_caller_gone():
                self._fail_op(run, step, 409, "interrupted",
                              "client disconnected after virtual time advance; skipping post-step read",
                              phase="wait-pause", reason="client-disconnected")

            readings = await self._run_stage_snapshot(run, step, parsed_reads, baselines, to_ns, req.timeout_ms)
            if step.is_caller_gone():
                self._fail_op(run, step, 409, "interrupted",
                              "client disconnected before reconciling write outcomes",
                              phase="snapshot", reason="client-disconnected")

            return await self._run_stage_operations(
                run, step, req, parsed_writes, readings,
                from_ms=from_ms, from_ns=from_ns, to_ns=to_ns, initial_hold=initial_hold,
            )
        finally:
            self._release(run, step)

    async def _run_stage_preread(
        self,
        run: Run,
        step: _ActiveStep,
        *,
        readable_peers: list[str],
        from_ns: int,
        initial_hold: bool,
        has_writes: bool,
        timeout_ms: int,
    ) -> BaselineMap:
        """Captures this request's pre-step baseline via `read_snapshot_for_api(settle=False)`."""
        rem = step.deadline - asyncio.get_running_loop().time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms before baseline snapshot read",
                          phase="validate", mutated=False)
        pre_conn_epochs = {p: run.variables.peers[p].connection_epoch for p in readable_peers if p in run.variables.peers}
        pre_conn_gen = run.variables.connection_gen
        assert step.stop_event is not None and step.shutdown_event is not None and step.caller_gone_event is not None
        try:
            outcome, pre_merged = await _race_bounded(
                run.variables.read_snapshot_for_api(
                    readable_peers, settle=False, timeout_s=rem, deadline=step.deadline
                ),
                timeout_s=rem,
                events=(step.stop_event, step.shutdown_event, step.caller_gone_event),
            )
        except TimeoutError:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms during baseline snapshot read",
                          phase="validate", mutated=False)
        except SourceError as exc:
            self._check_pre_step_interrupt(run, step, phase="validate")
            detail_msg = run.variables._clean(str(exc))
            if exc.kind == "timeout":
                self._fail_op(run, step, 504, "snapshot-timeout",
                              f"the control server did not answer the baseline snapshot read in time: {detail_msg}",
                              phase="validate", mutated=False, reason="snapshot-timeout")
            self._fail_op(run, step, 502, "snapshot-failed",
                          f"the control server could not read the baseline snapshot: {detail_msg}",
                          phase="validate", mutated=False, reason="snapshot-failed")
        if outcome == "timeout":
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms during baseline snapshot read",
                          phase="validate", mutated=False)
        if outcome == "interrupted":
            self._check_pre_step_interrupt(run, step, phase="validate")
            self._fail_op(run, step, 409, "interrupted", "step-and-read baseline read interrupted",
                          phase="validate", mutated=False,
                          reason="client-disconnected" if step.is_caller_gone() else "interrupted")

        if step.deadline - asyncio.get_running_loop().time() <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms during baseline snapshot read",
                          phase="validate", mutated=False)

        self._check_pre_step_interrupt(run, step, phase="validate")
        if (
            self._host.current is not run
            or run.session.state != "running"
            or not run.session.launcher_running
            or not run.handle.can_send()
            or self._is_stopping_or_ended(run)
        ):
            self._fail_op(run, step, 409, "not-running", f"run {run.session.id!r} is no longer running",
                          phase="validate", mutated=False)
        if self._capture_start_point(run) != (step.start_epoch, from_ns, initial_hold):
            self._fail_op(run, step, 409, "snapshot-inconsistent",
                          "simulation start point changed while reading baseline snapshot",
                          phase="validate", mutated=False, reason="snapshot-inconsistent")
        if has_writes:
            self._validate_write_allowed(run, run.session.launcher_state)
        if pre_merged is None:
            self._fail_op(run, step, 502, "snapshot-failed", "the control server returned no baseline snapshot",
                          phase="validate", mutated=False, reason="snapshot-failed")
        pre_err = validate_pre_step_snapshot(
            pre_merged, from_ns=from_ns, start_epoch=step.start_epoch, initial_hold=initial_hold,
        )
        if pre_err is not None:
            code, msg, status = pre_err
            self._fail_op(run, step, status, code, msg, phase="validate", mutated=False,
                          reason="run-ended" if code == "interrupted" else code)
        try:
            return capture_baseline_from_snapshot(
                run.variables.peers, readable_peers, pre_merged,
                pre_conn_epochs=pre_conn_epochs, pre_connection_gen=pre_conn_gen,
            )
        except SnapshotProjectionError as exc:
            self._fail_op(run, step, exc.http_status, exc.code, str(exc),
                          phase="validate", mutated=False, reason=exc.code)

    async def _run_stage_write(
        self,
        run: Run,
        step: _ActiveStep,
        parsed_writes: list[tuple[str, str, object]],
        parsed_targets: dict[str, tuple[str, int]],
        at_ns: int | None,
        late: str,
        timeout_ms: int,
        *,
        write_peer_generations: dict[str, int] | None = None,
        write_enums: dict[tuple[str, str], list[dict] | None] | None = None,
    ) -> None:
        loop = asyncio.get_running_loop()
        rem = step.deadline - loop.time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms before submitting writes",
                          phase="write", mutated=False)
        step.stage = "write"
        if write_peer_generations is None or write_enums is None:
            write_peer_generations, write_enums = run.variables.capture_write_recording_meta(
                parsed_writes, parsed_targets
            )

        def _before_dispatch() -> None:
            self._check_pre_step_interrupt(run, step, phase="write")
            if (
                self._host.current is not run
                or run.session.state != "running"
                or not run.session.launcher_running
                or not run.handle.can_send()
                or self._is_stopping_or_ended(run)
            ):
                self._fail_op(run, step, 409, "not-running", f"run {run.session.id!r} is no longer running",
                              phase="write", mutated=False)
            if step.deadline - loop.time() <= 0:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms before submitting writes",
                              phase="write", mutated=False)
            step.mutated = True

        def _on_wrote(seq: int) -> None:
            step.operation_seq = seq
            run.recording.wrote(
                seq,
                parsed_writes,
                run.variables.operation_for_write(seq),
                requested_at_ms=None if at_ns is None else at_ns // NS_PER_MS,
                targets=parsed_targets,
                peer_generations=write_peer_generations,
                enums=write_enums,
            )

        assert step.stop_event is not None and step.shutdown_event is not None
        try:
            outcome, seq = await _race_bounded(
                run.variables.write(
                    parsed_writes,
                    at_ns,
                    late,
                    targets=parsed_targets,
                    on_wrote=_on_wrote,
                    on_unknown_write=run.recording.record_unknown_write,
                    before_dispatch=_before_dispatch,
                    timeout_s=timeout_ms / 1000.0,
                    deadline=step.deadline,
                ),
                timeout_s=rem,
                events=(step.stop_event, step.shutdown_event),
            )
        except Rejected as exc:
            if not step.mutated and exc.code in ("write-busy", "write-timeout", "variables-not-ready"):
                self._check_pre_step_interrupt(run, step, phase="write")
                if exc.code in ("write-busy", "write-timeout") and step.deadline - loop.time() <= 0:
                    self._fail_op(run, step, 504, "step-timeout",
                                  f"step-and-read timed out after {timeout_ms} ms before submitting writes",
                                  phase="write", mutated=False)
            mutated = (step.operation_seq is not None) or (exc.code not in _PRE_REGISTRATION_REFUSAL_CODES)
            step.mutated = mutated
            self._fail_op(run, step, exc.status, exc.code, str(exc), phase="write", mutated=mutated)
        if outcome == "timeout":
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while waiting for writes to queue",
                          phase="write", mutated=step.mutated)
        if outcome == "interrupted":
            self._check_pre_step_interrupt(run, step, phase="write")
            self._fail_op(run, step, 503 if self._host.closing else 409,
                          "shutting-down" if self._host.closing else "interrupted",
                          "step-and-read interrupted while submitting writes", phase="write", mutated=step.mutated)
        step.operation_seq = seq

    async def _run_stage_step_and_wait(
        self,
        run: Run,
        step: _ActiveStep,
        req: StepAndReadRequest,
        *,
        wrote_any: bool,
        from_ms: int,
        from_ns: int,
        initial_hold: bool,
    ) -> int:
        loop = asyncio.get_running_loop()
        self._check_pre_step_interrupt(run, step, phase="write" if wrote_any else "validate")
        if (
            self._host.current is not run
            or run.session.state != "running"
            or not run.session.launcher_running
            or not run.handle.can_send()
            or self._is_stopping_or_ended(run)
        ):
            self._fail_op(run, step, 409, "not-running", f"run {run.session.id!r} is no longer running",
                          phase="step", mutated=step.mutated)
        rem = step.deadline - loop.time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {req.timeout_ms} ms before sending the step command",
                          phase="step", mutated=step.mutated)

        step.stage = "step"
        cmd_id = self._next_command_id(run.session.id)
        step.command_id = cmd_id
        step.command_name = "step" if req.step_ms is not None else "run_until"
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
        if not await run.handle.drain(min(STEP_STDIN_DRAIN_S, rem)):
            self._fail_op(run, step, 409, "not-running",
                          "the launcher's input closed while sending the step command", phase="step")

        # Stage 5: await command acceptance (never bypassed by an early state event)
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
        if cmd_res["kind"] == "epoch-mismatch":
            self._fail_op(run, step, 409, "interrupted",
                          "launcher accepted step command with an unexpected time_epoch",
                          phase="wait-command", mutated=True, reason="epoch-mismatch")
        ev = cmd_res["event"]
        if ev.get("accepted") is not True:
            reason = ev.get("reason") or "command-refused"
            msg = ev.get("message") or f"launcher refused step command ({reason})"
            self._fail_op(run, step, 409, "interrupted", msg,
                          phase="wait-command", mutated=wrote_any, reason=reason)
        if step.expected_epoch is None:
            ev_epoch = ev.get("time_epoch")
            expected_next = step.start_epoch + 1
            if type(ev_epoch) is int:
                if ev_epoch != expected_next:
                    self._fail_op(run, step, 409, "interrupted",
                                  f"launcher accepted step command at unexpected time_epoch ({ev_epoch} != {expected_next})",
                                  phase="wait-command", mutated=True, reason="epoch-mismatch")
                step.expected_epoch = ev_epoch
                step.expected_epoch_authoritative = True
            else:
                step.expected_epoch = expected_next

        # Reconcile same-batch state that arrived before command acceptance without skipping Stage 5.
        if not step.pause_event.done() and isinstance(run.session.launcher_state, dict):
            self._evaluate_state_event(step, run.session.launcher_state)

        # Stage 6: await exact target pause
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
            step.stage6_holding = pause_ev.get("holding") is True
            if type(pause_ev.get("time_epoch")) is int:
                step.expected_epoch_authoritative = True
        to_ns = int(pause_res["to_ns"])
        step.confirmed_window = build_step_window(
            from_ms=from_ms, from_ns=from_ns, to_ns=to_ns, initial_hold=initial_hold,
        )
        return to_ns

    async def _run_stage_snapshot(
        self,
        run: Run,
        step: _ActiveStep,
        parsed_reads: dict[str, tuple[str, str]],
        baselines: BaselineMap,
        to_ns: int,
        timeout_ms: int,
    ) -> dict[str, dict[str, Any]]:
        step.stage = "snapshot"
        self._check_post_pause_alive(run, step, phase="snapshot", check_epoch_divergence=False)
        if run.variables.closed or run.variables.state == "ended":
            self._fail_op(run, step, 409, "interrupted", "run ended before snapshot could be read",
                          phase="snapshot", reason="run-ended")
        if not parsed_reads:
            return {}
        merged: MergedSnapshot | None = None
        readable_peers = list(
            dict.fromkeys(
                p
                for p, v in parsed_reads.values()
                if p in run.variables.peers and v in run.variables.peers[p].index
            )
        )
        if readable_peers:
            self._check_post_pause_alive(run, step, phase="snapshot")
            rem = step.deadline - asyncio.get_running_loop().time()
            if rem <= 0:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms before reading snapshot", phase="snapshot")
            assert step.stop_event is not None and step.shutdown_event is not None and step.caller_gone_event is not None
            try:
                outcome, merged = await _race_bounded(
                    run.variables.read_snapshot_for_api(
                        readable_peers, settle=True, timeout_s=rem, deadline=step.deadline
                    ),
                    timeout_s=rem,
                    events=(step.stop_event, step.shutdown_event, step.caller_gone_event),
                )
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
                    self._fail_op(run, step, 504, "snapshot-timeout",
                                  f"the control server did not answer the snapshot read in time: {detail_msg}",
                                  phase="snapshot", reason="snapshot-timeout")
                self._fail_op(run, step, 502, "snapshot-failed",
                              f"the control server could not read the snapshot: {detail_msg}",
                              phase="snapshot", reason="snapshot-failed")
            if outcome == "timeout":
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reading snapshot", phase="snapshot")
            if outcome == "interrupted":
                self._check_post_pause_alive(run, step, phase="snapshot")
                self._fail_op(run, step, 409, "interrupted", "step-and-read interrupted while reading snapshot",
                              phase="snapshot", reason="client-disconnected" if step.is_caller_gone() else "interrupted")
            if step.deadline - asyncio.get_running_loop().time() <= 0:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reading snapshot", phase="snapshot")
            self._check_post_pause_alive(run, step, phase="snapshot")
            if run.variables.closed or run.variables.state == "ended":
                self._fail_op(run, step, 409, "interrupted", "run ended before snapshot could be read",
                              phase="snapshot", reason="run-ended")
            if merged is None:
                self._fail_op(run, step, 502, "snapshot-failed", "the control server returned no snapshot",
                              phase="snapshot", reason="snapshot-failed")
            mismatch = validate_stage7_snapshot(
                merged,
                to_ns=to_ns,
                stage6_holding=step.stage6_holding,
                expected_epoch=step.expected_epoch,
                expected_epoch_authoritative=step.expected_epoch_authoritative,
            )
            if mismatch is not None:
                self._fail_op(run, step, 409, "interrupted", mismatch[1], phase="snapshot", reason=mismatch[0])
        elif step.deadline - asyncio.get_running_loop().time() <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reading snapshot", phase="snapshot")
        try:
            return build_readings(
                peers=run.variables.peers,
                parsed_reads=parsed_reads,
                baselines=baselines,
                merged=merged,
                post_connection_gen=run.variables.connection_gen,
            )
        except SnapshotProjectionError as exc:
            self._fail_op(run, step, exc.http_status, exc.code, str(exc), phase="snapshot", reason=exc.code)

    async def _run_stage_operations(
        self,
        run: Run,
        step: _ActiveStep,
        req: StepAndReadRequest,
        parsed_writes: list[tuple[str, str, object]],
        readings: dict[str, dict[str, Any]],
        *,
        from_ms: int,
        from_ns: int,
        to_ns: int,
        initial_hold: bool,
    ) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        step.stage = "operation"
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down",
                          "the GUI server is stopping while reconciling write outcomes", phase="operation")
        if step.deadline - loop.time() <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {req.timeout_ms} ms", phase="operation")

        op_record: dict[str, Any] | None = None
        writes_out: dict[str, dict[str, dict[str, Any]]] = {}
        if step.operation_seq is not None:
            op_record = await self._reconcile_operation(run, step, step.operation_seq, timeout_ms=req.timeout_ms)
            writes_out = build_write_outcomes(step.operation_seq, parsed_writes, op_record)

        staged_out: dict[str, dict[str, dict[str, Any]]] | None = None
        if req.staged_operation_seq is not None:
            staged_record = await self._reconcile_operation(
                run, step, req.staged_operation_seq, timeout_ms=req.timeout_ms
            )
            staged_items = run.variables.operation_writes(req.staged_operation_seq)
            staged_out = build_write_outcomes(req.staged_operation_seq, staged_items, staged_record)

        if step.deadline - loop.time() <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {req.timeout_ms} ms", phase="operation")

        final_epoch = step.expected_epoch if step.expected_epoch is not None else step.start_epoch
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
        loop = asyncio.get_running_loop()
        rem = step.deadline - loop.time()
        if rem <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        assert step.shutdown_event is not None and step.caller_gone_event is not None
        try:
            outcome, record = await _race_bounded(
                run.variables.wait_operation_done(seq, timeout_s=rem, deadline=step.deadline),
                timeout_s=rem,
                events=(step.shutdown_event, step.caller_gone_event),
            )
        except TimeoutError:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        except SourceError as exc:
            if (step.deadline - loop.time()) <= 0:
                self._fail_op(run, step, 504, "step-timeout",
                              f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                              phase="operation")
            existing = _op_copy(run, seq)
            return existing if (existing is not None and existing.get("done") is True) else None
        if outcome == "timeout":
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        if outcome == "interrupted":
            if self._host.closing or step.shutdown_event.is_set():
                self._fail_op(run, step, 503, "shutting-down",
                              "the GUI server is stopping while reconciling write outcomes", phase="operation")
            self._fail_op(run, step, 409, "interrupted",
                          "client disconnected while reconciling write outcomes",
                          phase="operation", reason="client-disconnected")
        if (step.deadline - loop.time()) <= 0:
            self._fail_op(run, step, 504, "step-timeout",
                          f"step-and-read timed out after {timeout_ms} ms while reconciling operation {seq}",
                          phase="operation")
        return record

    def _check_pre_step_interrupt(self, run: Run, step: _ActiveStep, *, phase: StepCoordinatorPhase) -> None:
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down", "the GUI server is stopping",
                          phase=phase, mutated=step.mutated)
        if step.stop_requested or step.run_ended or run.session.state != "running" or self._is_stopping_or_ended(run):
            reason = step.stop_reason or ("stop-requested" if step.stop_requested else "run-ended")
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted ({reason}) before advancing virtual time",
                          phase=phase, mutated=step.mutated, reason=reason)
        if step.pause_requested:
            self._fail_op(run, step, 409, "interrupted",
                          "step-and-read was interrupted by pause before advancing virtual time",
                          phase=phase, mutated=step.mutated, reason="pause-interrupted")
        if step.is_caller_gone():
            self._fail_op(run, step, 409, "interrupted", "client disconnected before advancing virtual time",
                          phase=phase, mutated=step.mutated, reason="client-disconnected")

    def _check_post_pause_alive(
        self,
        run: Run,
        step: _ActiveStep,
        *,
        phase: StepCoordinatorPhase,
        check_epoch_divergence: bool = True,
    ) -> None:
        if self._host.closing:
            self._fail_op(run, step, 503, "shutting-down", "the GUI server is stopping", phase=phase)
        if step.stop_requested or step.run_ended or run.session.state != "running" or self._is_stopping_or_ended(run):
            reason = step.stop_reason or ("stop-requested" if step.stop_requested else "run-ended")
            self._fail_op(run, step, 409, "interrupted",
                          f"step-and-read was interrupted ({reason}) after advancing virtual time",
                          phase=phase, reason=reason)
        if check_epoch_divergence:
            if step.stage7_diverged_reason is not None:
                self._fail_op(run, step, 409, "interrupted",
                              f"step-and-read was interrupted ({step.stage7_diverged_reason}) before snapshot settled",
                              phase=phase, reason=step.stage7_diverged_reason)
            ls = run.session.launcher_state
            if step.expected_epoch is not None and isinstance(ls, dict):
                cur_epoch = ls.get("time_epoch")
                if type(cur_epoch) is int and cur_epoch != step.expected_epoch:
                    reason = "pause-interrupted" if step.pause_requested else "epoch-mismatch"
                    self._fail_op(run, step, 409, "interrupted",
                                  f"step-and-read was interrupted ({reason}) before snapshot settled",
                                  phase=phase, reason=reason)

    @staticmethod
    def _is_stopping_or_ended(run: Run) -> bool:
        if run.session.stop != "none" or run.session.phase in ("stopping", "ended") or run.session.result is not None:
            return True
        ls = run.session.launcher_state
        if not isinstance(ls, dict):
            return False
        if ls.get("phase") in ("stopping", "ended"):
            return True
        stop = ls.get("stop")
        return isinstance(stop, dict) and type(stop.get("requests")) is int and stop["requests"] > 0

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
        if said is not None:
            _fail(409, said[0], said[1], mutated=False, phase="validate")

    @staticmethod
    def _event_paused_ns(ev: dict[str, Any]) -> int | None:
        if "paused_at_ns" in ev:
            raw_ns = ev.get("paused_at_ns")
            return raw_ns if type(raw_ns) is int and raw_ns >= 0 else None
        raw_ms = ev.get("paused_at_ms")
        return raw_ms * NS_PER_MS if type(raw_ms) is int and raw_ms >= 0 else None

    @classmethod
    def _capture_start_point(cls, run: Run) -> tuple[int, int, bool] | None:
        """Captures authoritative `(time_epoch, paused_at_ns, holding)` strictly from `launcher_state`.

        Returns `None` if not paused, if `paused_at_ns` is null/missing, if `time_epoch` is missing,
        or if pre-start pause suppression (`phase == 'starting'` without `holding`) is active.
        Never fills missing fields from Watch `variables.time` or `0`.
        """
        ls = run.session.launcher_state
        if not isinstance(ls, dict) or ls.get("paused") is not True:
            return None
        raw_holding = ls.get("holding")
        if raw_holding is not None and not isinstance(raw_holding, bool):
            return None
        holding = bool(raw_holding)
        if ls.get("phase") == "starting" and not holding:
            return None
        paused_ns = cls._event_paused_ns(ls)
        if paused_ns is None:
            return None
        raw_epoch = ls.get("time_epoch")
        if type(raw_epoch) is not int or raw_epoch < 0:
            return None
        return raw_epoch, paused_ns, holding
