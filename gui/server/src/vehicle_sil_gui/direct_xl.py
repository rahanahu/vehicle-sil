"""Internal lifecycle owner for standalone direct Vector XL diagnostic child processes (`D1`, `D2`, ...).

Server-scoped and independent of SIL Runs/Hub participants: guarantees child reap before slot/channel reuse,
never performs unconditional automatic retries (CAN frames may already have been sent on start failure or before
`vector-xl-ready` is observed), and expects explicit `shutdown()` / `kill_all()` on owner teardown.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from collections.abc import Callable, Coroutine, Iterable, Iterator, Set as AbstractSet
import contextlib
from dataclasses import dataclass, field, replace
import logging
import math
import os
from pathlib import Path
import re
import signal
from typing import Any, Literal, TypeVar

from . import direct_xl_process as delivery, process
from .refusal import Refused
from .xl_channels import (
    BridgeReservation, ChannelKey, DirectXlSelection, DirectXlTarget, _is_strict_int, _require_clean_str,
    build_direct_xl_argv, validate_channel_key,
)

__all__ = [
    "ChannelKey", "DEFAULT_START_TIMEOUT_MS", "DEFAULT_STOP_TIMEOUT_MS", "DiagnosticOutcomeKind",
    "DirectXlAccepted", "DirectXlDiagnosticResult", "DirectXlNotice", "DirectXlOwner", "DirectXlRow",
    "DirectXlSelection", "DirectXlSnapshot", "DirectXlSpawner", "DirectXlState", "DirectXlStopHandle",
    "DirectXlStopResult", "DirectXlTarget", "MAX_SETTLED_HISTORY", "MAX_STDERR_BYTES", "MAX_STDERR_LINE",
    "MAX_STDOUT_LINE", "MONITOR_UNAVAILABLE_CODE", "MONITOR_UNAVAILABLE_PREFIX", "READY_LINE",
    "StopReleaseStatus", "StopRequestStatus", "VIRTUAL_BUS_CROSSTALK_CODE", "VIRTUAL_BUS_CROSSTALK_MESSAGE",
    "build_direct_xl_argv", "validate_channel_key",
]

_LOG = logging.getLogger(__name__)
DirectXlState = Literal["starting", "running", "stopping", "unreleased", "ended", "failed"]
StopRequestStatus = Literal["sent", "not-sent", "already-ending", "failed", "unknown"]
StopReleaseStatus = Literal["released", "remaining", "unknown"]
DiagnosticOutcomeKind = Literal["succeeded", "timed_out", "send_failed"]
_StopDelivery = Literal["none", "spawn-pending", "not-sent", "already-ending", "sent", "failed"]
DirectXlSpawner = Callable[[list[str], str | os.PathLike[str] | None, bool, bool], Coroutine[Any, Any, asyncio.subprocess.Process]]

READY_LINE = "vector-xl-ready"
MONITOR_UNAVAILABLE_PREFIX, MONITOR_UNAVAILABLE_BARE, MONITOR_UNAVAILABLE_CODE = (
    "vector-xl-monitor-unavailable ", "vector-xl-monitor-unavailable", "monitor-unavailable",
)
VIRTUAL_BUS_CROSSTALK_CODE = "virtual-bus-crosstalk"
VIRTUAL_BUS_CROSSTALK_MESSAGE = "multiple direct diagnostic instances on the same Vector Virtual CAN bus may receive the same response"
DEFAULT_START_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS = 30_000, 10_000
MAX_STDOUT_LINE = MAX_STDERR_LINE = process.READ_CHUNK
MAX_STDERR_BYTES, MAX_SETTLED_HISTORY, _MAX_SINGLE_STDERR_LINE = 4096, 256, 1024
_DIAGNOSTIC_RE = re.compile(r"^\[diagnostic\] result=(succeeded|timed_out|send_failed) correlation=0x([0-9A-Fa-f]{2})$")
_TARGET_ID_RE = re.compile(r"^D([1-9][0-9]*)$")


def _require_finite(value: float, field_name: str, *, allow_zero: bool = False) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise Refused(400, "invalid-timeout", f"{field_name} must be a {'non-negative' if allow_zero else 'positive'} finite number")
    try:
        numeric = float(value)
    except OverflowError:
        raise Refused(400, "invalid-timeout", f"{field_name} must be a {'non-negative' if allow_zero else 'positive'} finite number") from None
    if not math.isfinite(numeric) or (numeric < 0 if allow_zero else numeric <= 0):
        raise Refused(400, "invalid-timeout", f"{field_name} must be a {'non-negative' if allow_zero else 'positive'} finite number")
    return numeric


def _opt_timeout(timeout_s: float | None, field_name: str = "timeout_s") -> float | None:
    return None if timeout_s is None else _require_finite(timeout_s, field_name, allow_zero=True)


def _check_stop_args(reason: str, hurry_grace_s: float | None, shutdown_deadline: float | None) -> tuple[str, float | None, float | None]:
    return (_require_clean_str(reason, "reason", code="invalid-reason"),
            _opt_timeout(hurry_grace_s, "hurry_grace_s"), _opt_timeout(shutdown_deadline, "shutdown_deadline"))


def _put_bounded(store: OrderedDict[Any, Any], key: Any, value: Any) -> None:
    store.pop(key, None)
    store[key] = value
    while len(store) > MAX_SETTLED_HISTORY:
        store.popitem(last=False)


def _call_safe(fn: Callable[..., Any] | None, *args: Any) -> None:
    if fn is not None:
        try:
            fn(*args)
        except Exception:
            _LOG.exception("DirectXlOwner subscriber callback raised")


_T = TypeVar("_T")


def _schedule(coro: Coroutine[Any, Any, _T]) -> asyncio.Task[_T]:
    try:
        return asyncio.create_task(coro)
    except BaseException:
        coro.close()
        raise


def _pulse(record: _DirectRecord) -> None:
    old, record.changed = record.changed, asyncio.Event()
    old.set()


async def _wait_until(record: _DirectRecord, predicate: Callable[[], bool], timeout_s: float | None = None) -> None:
    checked = _opt_timeout(timeout_s)
    async with asyncio.timeout(checked):
        while not predicate():
            await record.changed.wait()


async def _until_or_budget(record: _DirectRecord, done: Callable[[], bool], budget: Callable[[], float]) -> None:
    while not done():
        changed = record.changed
        if (left := budget()) <= 0:
            return
        try:
            async with asyncio.timeout(left):
                await changed.wait()
        except TimeoutError:
            return


@dataclass(frozen=True)
class DirectXlRow:
    """Origin-qualified row identity and display peer name."""
    peer: str
    origin: str = "default"
    definition_version: str | None = None

    def __post_init__(self) -> None:
        _require_clean_str(self.peer, "peer", code="invalid-row")
        _require_clean_str(self.origin, "origin", code="invalid-row")
        if self.definition_version is not None:
            _require_clean_str(self.definition_version, "definition_version", code="invalid-row")

    @property
    def row_key(self) -> tuple[str, str]: return (self.origin, self.peer)


@dataclass(frozen=True)
class DirectXlDiagnosticResult:
    outcome: DiagnosticOutcomeKind
    correlation: int
    correlation_hex: str


@dataclass(frozen=True)
class DirectXlNotice:
    code: str
    message: str


@dataclass(frozen=True)
class DirectXlSnapshot:
    instance: str
    target: str
    peer: str
    origin: str
    row_key: tuple[str, str]
    value: str
    selection: DirectXlSelection
    channel_key: ChannelKey
    state: DirectXlState
    ready: bool
    released: bool
    stop_requested: bool
    stop_reason: str | None
    terminal_reason: str | None
    exit_code: int | None
    diagnostic_result: DirectXlDiagnosticResult | None
    monitor_unavailable: str | None
    virtual_bus_crosstalk: bool
    notices: tuple[DirectXlNotice, ...]
    fault_reason: str | None
    error: str | None
    force_kill_attempted: bool
    force_kill_succeeded: bool | None
    allowed_start: bool
    allowed_stop: bool


@dataclass(frozen=True)
class DirectXlStopResult:
    target: str
    matched: bool
    request: StopRequestStatus
    release: StopReleaseStatus
    reason: str | None
    peer: str | None = None
    origin: str | None = None
    value: str | None = None
    exit_code: int | None = None
    diagnostic_result: DirectXlDiagnosticResult | None = None
    monitor_unavailable: str | None = None
    error: str | None = None
    force_kill_attempted: bool = False
    force_kill_succeeded: bool | None = None
    kind: Literal["direct"] = "direct"


class _BoundedStderr:
    """Retains the newest non-notice stderr lines within a fixed byte budget (including joining newlines)."""
    def __init__(self, max_bytes: int = MAX_STDERR_BYTES) -> None:
        self._max_bytes, self._bytes, self._lines = max_bytes, 0, deque[tuple[str, int]]()

    def append(self, line: str) -> None:
        if not (trimmed := line.strip()):
            return
        raw = trimmed[:_MAX_SINGLE_STDERR_LINE].encode("utf-8", "replace")
        if len(raw) > self._max_bytes:
            trimmed = raw[-self._max_bytes :].decode("utf-8", "ignore")
            raw = trimmed.encode("utf-8", "replace")
        else:
            trimmed = trimmed[:_MAX_SINGLE_STDERR_LINE]
        cost = len(raw) + 1
        while self._lines and self._bytes + len(raw) > self._max_bytes:
            self._bytes -= self._lines.popleft()[1]
        self._lines.append((trimmed, cost))
        self._bytes += cost

    def summary(self) -> str | None: return "\n".join(text for text, _ in self._lines) if self._lines else None


@dataclass(eq=False)
class _DirectRecord:
    """Single-spawn authoritative record bound to one issued `D` target identifier."""
    target_id: str
    row: DirectXlRow
    selection: DirectXlSelection
    start_deadline: float
    stop_grace_s: float
    kill_wait_s: float
    output_grace_s: float
    use_stdin_eof_stop: bool
    proc: asyncio.subprocess.Process | None = None
    task: asyncio.Task[None] | None = None
    spawn_started: bool = False
    ready: bool = False
    released: bool = False
    stop_reason: str | None = None
    stop_delivery: _StopDelivery = "none"
    shutdown_deadline: float | None = None
    force_kill_attempted: bool = False
    force_kill_succeeded: bool | None = None
    retryable: bool = False
    retry_task: asyncio.Task[None] | None = None
    retry_handle: DirectXlStopHandle | None = None
    exit_code: int | None = None
    terminal_reason: str | None = None
    error: str | None = None
    diagnostic_result: DirectXlDiagnosticResult | None = None
    monitor_unavailable: str | None = None
    stderr: _BoundedStderr = field(default_factory=_BoundedStderr)
    changed: asyncio.Event = field(default_factory=asyncio.Event)

    def proc_exited(self) -> bool: return self.proc is not None and delivery.has_exited(self.proc)

    def settled(self) -> bool:
        # An unstarted task can be done one turn before its retirement callback runs.
        return self.released or (self.spawn_started and self.task is not None and self.task.done()
                                 and self.retry_task is None)

    def derived_state(self) -> DirectXlState:
        if not self.released:
            if self.retryable and not self.proc_exited():
                return "unreleased"
            return "stopping" if (self.stop_reason is not None or self.proc_exited()) else ("running" if self.ready else "starting")
        return "ended" if self.terminal_reason in ("never-spawned", "stopped", "force-stopped", "exited") else "failed"


class DirectXlAccepted:
    """Handle returned synchronously upon acceptance of a direct diagnostic start."""
    def __init__(self, owner: DirectXlOwner, record: _DirectRecord) -> None:
        self._owner, self._record = owner, record
        self.instance, self.target, self.row, self.selection = owner.instance, record.target_id, record.row, record.selection

    def snapshot(self) -> DirectXlSnapshot:
        self._owner._reap_detached()
        return self._owner._build_snapshot(self._record)

    async def wait_ready(self, timeout_s: float | None = None) -> bool:
        """Waits for `vector-xl-ready` or termination. Returning False does not guarantee zero transmitted CAN frames; do not unconditionally auto-retry."""
        rec, owner = self._record, self._owner
        await _wait_until(rec, lambda: rec.ready or rec.stop_reason is not None or owner.is_closing or rec.released, timeout_s)
        return rec.ready

    async def wait_diagnostic(self, timeout_s: float | None = None) -> DirectXlDiagnosticResult | None:
        self._owner._reap_detached()
        await _wait_until(self._record, lambda: self._record.diagnostic_result is not None or self._record.released, timeout_s)
        return self._record.diagnostic_result

    async def wait_monitor_unavailable(self, timeout_s: float | None = None) -> str | None:
        self._owner._reap_detached()
        await _wait_until(self._record, lambda: self._record.monitor_unavailable is not None or self._record.released, timeout_s)
        return self._record.monitor_unavailable

    async def wait_closed(self, timeout_s: float | None = None) -> DirectXlSnapshot:
        await _wait_until(self._record, self._record.settled, timeout_s)
        return self.snapshot()


class DirectXlStopHandle:
    """Synchronous stop handle bound directly to a target record or an already-settled result."""
    def __init__(self, owner: DirectXlOwner, target: str, *, record: _DirectRecord | None = None,
                 already_ending: bool = False, settled: DirectXlStopResult | None = None) -> None:
        self._owner, self.target, self._record, self._already_ending, self._settled = (
            owner, target, record, already_ending, settled,
        )

    async def wait(self, timeout_s: float | None = None) -> DirectXlStopResult:
        checked = _opt_timeout(timeout_s)
        if self._settled is not None:
            return self._settled
        assert self._record is not None
        record = self._record
        with contextlib.suppress(TimeoutError):
            await _wait_until(record, lambda: self._settled is not None or record.settled() or (
                record.retryable and not record.proc_exited()
                and (self._owner.is_closing or record.force_kill_succeeded is False)
            ), checked)
        self._owner._reap_detached()
        return self._settled or self._owner._snapshot_stop_result(record, already_ending=self._already_ending)


class DirectXlOwner:
    """Internal owner for direct Vector XL diagnostic child processes within one GUI `instance`."""
    def __init__(
        self, *, instance: str, cwd: Path | None = None,
        sil_reserved_channels: Callable[[], AbstractSet[ChannelKey] | Iterable[ChannelKey]] | None = None,
        participant_start_timeout_ms: int = DEFAULT_START_TIMEOUT_MS,
        participant_stop_timeout_ms: int = DEFAULT_STOP_TIMEOUT_MS,
        kill_wait_s: float = process.KILL_WAIT_S, output_grace_s: float = process.OUTPUT_GRACE_S,
        use_stdin_eof_stop: bool | None = None, on_state_changed: Callable[[], None] = lambda: None,
        on_terminal: Callable[[DirectXlSnapshot], None] | None = None,
        spawner: DirectXlSpawner | None = None, clock: Callable[[], float] | None = None,
    ) -> None:
        self._instance = _require_clean_str(instance, "instance", code="invalid-instance")
        if not _is_strict_int(participant_start_timeout_ms) or participant_start_timeout_ms < 1:
            raise Refused(400, "invalid-timeout", "participant_start_timeout_ms must be a positive integer")
        if not _is_strict_int(participant_stop_timeout_ms) or participant_stop_timeout_ms < 1:
            raise Refused(400, "invalid-timeout", "participant_stop_timeout_ms must be a positive integer")
        self._cwd, self._sil_reserved_channels = cwd, sil_reserved_channels
        self._start_timeout_s, self._stop_grace_s = participant_start_timeout_ms / 1000.0, participant_stop_timeout_ms / 1000.0
        self._kill_wait_s = _require_finite(kill_wait_s, "kill_wait_s")
        self._output_grace_s = _require_finite(output_grace_s, "output_grace_s")
        self._use_stdin_eof_stop = process.WINDOWS if use_stdin_eof_stop is None else bool(use_stdin_eof_stop)
        self._on_state_changed, self._on_terminal, self._clock = on_state_changed, on_terminal, clock
        self._spawner: DirectXlSpawner = spawner or (lambda argv, c, s, nw: process.start(argv, c, stdin=s, no_window=nw))
        self._seq = 0
        self._phase = "open"
        self._stop_all_active = False
        self._records_by_target: dict[str, _DirectRecord] = {}
        self._bridges: set[BridgeReservation] = set()
        self._settled_by_row: OrderedDict[tuple[str, str], DirectXlSnapshot] = OrderedDict()
        self._settled_by_target: OrderedDict[str, tuple[DirectXlSnapshot, DirectXlStopResult]] = OrderedDict()
        self._batch: asyncio.Future[Any] | None = None

    @property
    def instance(self) -> str: return self._instance
    @property
    def is_closing(self) -> bool: return self._phase in ("closing", "killed")
    @property
    def _killed_all(self) -> bool: return self._phase == "killed"
    @property
    def is_stop_all_active(self) -> bool: return self._stop_all_active

    def _now(self) -> float: return self._clock() if self._clock is not None else asyncio.get_running_loop().time()
    def _safe_notify_state_changed(self) -> None: _call_safe(self._on_state_changed)

    def _notify_record(self, record: _DirectRecord, *, external: bool = True) -> None:
        _pulse(record)
        if external:
            self._safe_notify_state_changed()

    def _external_sil_channels(self) -> set[ChannelKey]:
        return set() if self._sil_reserved_channels is None else {validate_channel_key(k) for k in self._sil_reserved_channels()}

    def _bridge_channels(self) -> set[ChannelKey]:
        return {key for batch in self._bridges for key in batch.keys}

    def _reap_detached(self) -> None:
        """A child can outlive a cancelled supervisor. Recheck before admission or observation."""
        for record in tuple(self._records_by_target.values()):
            if (record.settled() and record.proc_exited()
                    and self._records_by_target.get(record.target_id) is record):
                self._finish_exited(record)

    def reserved_channels(self) -> frozenset[ChannelKey]:
        self._reap_detached()
        return self._owned_channels()

    def _owned_channels(self) -> frozenset[ChannelKey]:
        return frozenset(rec.selection.channel_key for rec in self._records_by_target.values()) | self._bridge_channels()

    def reserve_bridge(self, selections: Iterable[DirectXlSelection]) -> BridgeReservation:
        """Reserve the entire pinned set before dispatch. No callbacks between the check and insertion."""
        batch = BridgeReservation(tuple(selections))
        if not batch.selections or any(not isinstance(s, DirectXlSelection) for s in batch.selections):
            raise Refused(400, "invalid-selection", "expected a non-empty batch of XL channels")
        keys = batch.keys
        if len(keys) != len(batch.selections):
            raise Refused(409, "channel-in-use", "a Vector XL channel occurs twice in the selection")
        self._reap_detached()
        external = self._external_sil_channels()
        self._check_admission()
        if not keys.isdisjoint(self._owned_channels() | external):
            raise Refused(409, "channel-in-use", "a selected Vector XL channel is already reserved")
        self._bridges.add(batch)
        return batch

    def settle_bridge(self, batch: BridgeReservation, *, unsent: bool = False, children_reaped: bool = False) -> bool:
        """Only the launch owner can attest that dispatch never began or all children were reaped."""
        if (unsent is not True and children_reaped is not True) or batch not in self._bridges:
            return False
        self._bridges.remove(batch)
        return True

    def conflicting_channels(self, keys: Iterable[ChannelKey]) -> tuple[ChannelKey, ...]:
        validated, owned = [validate_channel_key(k) for k in keys], self.reserved_channels()
        return tuple(dict.fromkeys(key for key in validated if key in owned))

    def can_reserve_channels(self, keys: Iterable[ChannelKey]) -> bool: return not self.conflicting_channels(keys)

    def _virtual_bus_counts(self) -> dict[tuple[int, int], int]:
        counts: dict[tuple[int, int], int] = {}
        for rec in self._records_by_target.values():
            if (vbus := rec.selection.virtual_bus_key) is not None:
                counts[vbus] = counts.get(vbus, 0) + 1
        return counts

    def _for_row(self, key: tuple[str, str]) -> _DirectRecord | None:
        return next((r for r in self._records_by_target.values() if r.row.row_key == key), None)

    def _allowed_start_for_row(self, row_key: tuple[str, str]) -> bool:
        return not self.is_closing and not self._stop_all_active and self._for_row(row_key) is None

    def _build_snapshot(self, rec: _DirectRecord, *, virtual_bus_counts: dict[tuple[int, int], int] | None = None) -> DirectXlSnapshot:
        vcounts = virtual_bus_counts if virtual_bus_counts is not None else self._virtual_bus_counts()
        crosstalk = bool(not rec.released and self._records_by_target.get(rec.target_id) is rec
                         and (vbus := rec.selection.virtual_bus_key) is not None and vcounts.get(vbus, 0) >= 2)
        notices = tuple(n for n in (
            DirectXlNotice(VIRTUAL_BUS_CROSSTALK_CODE, VIRTUAL_BUS_CROSSTALK_MESSAGE) if crosstalk else None,
            DirectXlNotice(MONITOR_UNAVAILABLE_CODE, rec.monitor_unavailable) if rec.monitor_unavailable is not None else None,
        ) if n is not None)
        allowed_start = rec.released and self._allowed_start_for_row(rec.row.row_key)
        allowed_stop = (not rec.released) and not self.is_closing and not rec.proc_exited() and (
            rec.retryable or rec.stop_reason is None
        )
        return DirectXlSnapshot(
            instance=self._instance, target=rec.target_id, peer=rec.row.peer, origin=rec.row.origin,
            row_key=rec.row.row_key, value=rec.selection.value, selection=rec.selection,
            channel_key=rec.selection.channel_key, state=rec.derived_state(), ready=rec.ready,
            released=rec.released, stop_requested=rec.stop_reason is not None, stop_reason=rec.stop_reason,
            terminal_reason=rec.terminal_reason, exit_code=rec.exit_code, diagnostic_result=rec.diagnostic_result,
            monitor_unavailable=rec.monitor_unavailable, virtual_bus_crosstalk=crosstalk, notices=notices,
            fault_reason=rec.error if rec.terminal_reason == "runtime-fault" else None, error=rec.error, force_kill_attempted=rec.force_kill_attempted,
            force_kill_succeeded=rec.force_kill_succeeded, allowed_start=allowed_start, allowed_stop=allowed_stop,
        )

    def _refresh_settled(self, snap: DirectXlSnapshot) -> DirectXlSnapshot:
        cur = self._allowed_start_for_row(snap.row_key)
        return snap if snap.allowed_start == cur else replace(snap, allowed_start=cur)

    def targets(self) -> tuple[DirectXlSnapshot, ...]:
        self._reap_detached()
        counts = self._virtual_bus_counts()
        return tuple(self._build_snapshot(rec, virtual_bus_counts=counts) for rec in self._records_by_target.values())

    def snapshot(self, target_id: str) -> DirectXlSnapshot | None:
        self._reap_detached()
        return self._build_snapshot(rec) if (rec := self._records_by_target.get(target_id)) is not None else None

    def last_settled_for_row(self, row_key: tuple[str, str] | DirectXlRow) -> DirectXlSnapshot | None:
        self._reap_detached()
        key = row_key.row_key if isinstance(row_key, DirectXlRow) else row_key
        return self._refresh_settled(snap) if (snap := self._settled_by_row.get(key)) is not None else None

    def last_settled(self, target_id: str) -> DirectXlSnapshot | None:
        self._reap_detached()
        return self._refresh_settled(entry[0]) if (entry := self._settled_by_target.get(target_id)) is not None else None

    def _check_admission(self) -> None:
        if self.is_closing:
            raise Refused(503, "shutting-down", "direct Vector XL owner is shutting down")
        if self._stop_all_active:
            raise Refused(409, "stopping-all", "cannot start an XL connection during stop-all")

    def start(
        self, row: DirectXlRow, executable: Path | str, selection: DirectXlSelection, *,
        cwd: Path | None = None, recheck: Callable[[], Coroutine[Any, Any, None]] | None = None,
        start_timeout_s: float | None = None, stop_grace_s: float | None = None,
        kill_wait_s: float | None = None, output_grace_s: float | None = None, use_stdin_eof_stop: bool | None = None,
    ) -> DirectXlAccepted:
        """Synchronously validates, reserves row + channel before any `await`, issues `D<n>`, and starts supervision.

        Once child spawn begins, CAN frames may already have been sent even if start fails or times out before
        `vector-xl-ready` is observed. Never automatically retries; callers must inspect state before restarting.
        """
        if not isinstance(row, DirectXlRow):
            raise Refused(400, "invalid-row", "row must be a DirectXlRow")
        eff_eof = self._use_stdin_eof_stop if use_stdin_eof_stop is None else bool(use_stdin_eof_stop)
        argv = build_direct_xl_argv(executable, selection, use_stdin_eof_stop=eff_eof)
        eff_start = self._start_timeout_s if start_timeout_s is None else _require_finite(start_timeout_s, "start_timeout_s")
        eff_grace = self._stop_grace_s if stop_grace_s is None else _require_finite(stop_grace_s, "stop_grace_s")
        eff_kill = self._kill_wait_s if kill_wait_s is None else _require_finite(kill_wait_s, "kill_wait_s")
        eff_out = self._output_grace_s if output_grace_s is None else _require_finite(output_grace_s, "output_grace_s")

        deadline = self._now() + eff_start
        self._reap_detached()
        external = self._external_sil_channels()
        self._check_admission()
        if (existing_row := self._for_row(row.row_key)) is not None:
            raise Refused(409, "row-already-active", f"row {row.peer!r} ({row.origin!r}) already owns direct target {existing_row.target_id}",
                          {"target": existing_row.target_id, "peer": row.peer, "origin": row.origin})
        ch_key = selection.channel_key
        if (existing := next((r for r in self._records_by_target.values() if r.selection.channel_key == ch_key), None)) is not None:
            raise Refused(409, "channel-in-use", f"Vector XL channel {selection.value!r} is already owned by direct target {existing.target_id}",
                          {"owner": "direct", "target": existing.target_id, "peer": existing.row.peer})
        if ch_key in external or ch_key in self._bridge_channels():
            raise Refused(409, "channel-in-use", f"Vector XL channel {selection.value!r} is reserved by an active SIL bridge",
                          {"owner": "sil", "channel": ch_key})

        self._seq += 1
        target_id = f"D{self._seq}"
        record = _DirectRecord(
            target_id=target_id, row=row, selection=selection, start_deadline=deadline,
            stop_grace_s=eff_grace, kill_wait_s=eff_kill, output_grace_s=eff_out, use_stdin_eof_stop=eff_eof,
        )
        self._records_by_target[target_id] = record

        def retire_unstarted() -> None:
            # Cancellation before the coroutine's first turn skips its finally block.
            if (not record.spawn_started and not record.released
                    and self._records_by_target.get(target_id) is record):
                record.stop_reason = record.stop_reason or "monitor-unavailable"
                self._retire_never_spawned(record)
                self._finalize_and_release(record)

        try:
            record.task = _schedule(self._supervise(record, argv, cwd or self._cwd, recheck))
        except BaseException:
            retire_unstarted()
            raise

        def monitor_done(_: asyncio.Task[None]) -> None:
            retire_unstarted()
            if not record.released:
                self._reap_detached()
                _pulse(record)

        record.task.add_done_callback(monitor_done)
        self._safe_notify_state_changed()
        return DirectXlAccepted(self, record)

    def _unmatched_stop_result(self, target_id: str) -> DirectXlStopResult:
        if (m := _TARGET_ID_RE.match(target_id)) is not None and 1 <= int(m.group(1)) <= self._seq:
            return DirectXlStopResult(target=target_id, matched=False, request="already-ending", release="released", reason="already-released")
        return DirectXlStopResult(target=target_id, matched=False, request="not-sent", release="released", reason="unknown-target")

    def _deliver_cooperative_stop(self, record: _DirectRecord, proc: asyncio.subprocess.Process) -> None:
        if record.stop_delivery in ("sent", "failed", "already-ending"):
            return
        if delivery.has_exited(proc):
            record.stop_delivery = "already-ending"
            return
        try:
            if record.use_stdin_eof_stop:
                if (ok := proc.stdin is not None):
                    proc.stdin.close()
            else:
                ok = delivery.ask_to_stop(proc)
        except Exception:
            ok = False
        record.stop_delivery = "sent" if ok else ("already-ending" if delivery.has_exited(proc) else "failed")

    def _start_retry(self, record: _DirectRecord) -> DirectXlStopHandle:
        """One explicit request owns one bounded delivery, independently of the exit observer."""
        proc = record.proc
        assert proc is not None and record.retryable and record.retry_task is None
        handle = DirectXlStopHandle(self, record.target_id, record=record)
        # Publish the new attempt before registration, which can reenter the owner.
        record.retryable, record.retry_handle = False, handle
        delivered = False

        async def deliver() -> None:
            nonlocal delivered
            budget = self._kill_budget(record)
            if record.proc is not proc or delivery.has_exited(proc):
                return
            end = asyncio.get_running_loop().time() + budget
            # Cancellation of the subsequent exit wait cannot undo delivery.
            delivered = await delivery.kill_tree_bounded(proc, timeout_s=budget)
            record.force_kill_succeeded = bool(record.force_kill_succeeded or delivered)
            if not delivery.has_exited(proc) and (delivered or delivery.os_process_gone(proc)):
                floor = 0.0 if delivered else 0.2
                await process.wait_bounded(proc, max(floor, end - asyncio.get_running_loop().time()))

        def finish(task: asyncio.Task[None] | None) -> None:
            if task is not None and not task.cancelled():
                task.exception()
            record.retry_task = None
            if not delivery.has_exited(proc):
                record.retryable = True
                if not delivered:
                    # Keep this failure observable even if a subscriber immediately retries.
                    handle._settled = replace(self._snapshot_stop_result(record), request="failed",
                                              release="remaining", reason="force-kill-failed")
            if task is not None:
                self._reap_detached()
                if not record.released:
                    self._notify_record(record)

        try:
            record.retry_task = _schedule(deliver())
        except (Exception, asyncio.CancelledError):
            finish(None)
        else:
            record.retry_task.add_done_callback(finish)
        return handle

    def _initiate_stop_on_record(
        self, record: _DirectRecord, *, reason: str, hurry_grace_s: float | None = None,
        shutdown_deadline: float | None = None, notify: bool = True,
    ) -> DirectXlStopHandle | None:
        timing_updated = False
        if hurry_grace_s is not None and hurry_grace_s < record.stop_grace_s:
            record.stop_grace_s, timing_updated = hurry_grace_s, True
        if shutdown_deadline is not None and (record.shutdown_deadline is None or shutdown_deadline < record.shutdown_deadline):
            record.shutdown_deadline, timing_updated = shutdown_deadline, True
        if record.retryable and not record.released and not record.proc_exited():
            handle = self._start_retry(record)
            self._notify_record(record, external=notify)
            return handle
        if record.stop_reason is not None or record.proc_exited():
            if record.stop_delivery == "none" and record.proc_exited():
                record.stop_delivery = "already-ending"
            if timing_updated:
                _pulse(record)
            return None
        record.stop_reason = reason
        if record.proc is not None:
            self._deliver_cooperative_stop(record, record.proc)
        else:
            record.stop_delivery = "spawn-pending" if record.spawn_started else "not-sent"
            if not record.spawn_started:
                # Supervision checks stop_reason after its last await before spawn.
                record.terminal_reason = "never-spawned"
        self._notify_record(record, external=notify)
        return DirectXlStopHandle(self, record.target_id, record=record)

    def begin_stop(self, target_id: str, *, reason: str = "user-stop",
                   hurry_grace_s: float | None = None, shutdown_deadline: float | None = None) -> DirectXlStopHandle:
        _require_clean_str(target_id, "target_id", code="invalid-target")
        clean_reason, checked_hurry, checked_deadline = _check_stop_args(reason, hurry_grace_s, shutdown_deadline)
        self._reap_detached()
        if (record := self._records_by_target.get(target_id)) is None:
            return DirectXlStopHandle(self, target_id, settled=self._unmatched_stop_result(target_id))
        started = self._initiate_stop_on_record(record, reason=clean_reason, hurry_grace_s=checked_hurry, shutdown_deadline=checked_deadline)
        return started or DirectXlStopHandle(self, target_id, record=record, already_ending=True)

    def begin_stop_all(self, *, reason: str = "stop-all", expected_targets: tuple[str, ...] | None = None,
                       hurry_grace_s: float | None = None, shutdown_deadline: float | None = None) -> tuple[DirectXlStopHandle, ...]:
        clean_reason, checked_hurry, checked_deadline = _check_stop_args(reason, hurry_grace_s, shutdown_deadline)
        self._reap_detached()
        records = list(self._records_by_target.values())
        if expected_targets is not None and (
            len(expected_targets) != len(records) or set(expected_targets) != {r.target_id for r in records}
        ):
            raise Refused(409, "selection-stale", "the direct diagnostic targets changed", {"mutated": False})
        if not records:
            return ()
        handles: list[DirectXlStopHandle] = []
        notified = False
        for rec in records:
            started = self._initiate_stop_on_record(
                rec, reason=clean_reason, hurry_grace_s=checked_hurry, shutdown_deadline=checked_deadline, notify=False,
            )
            notified = notified or started is not None
            handles.append(started or DirectXlStopHandle(self, rec.target_id, record=rec, already_ending=True))
        if notified:
            self._safe_notify_state_changed()
        return tuple(handles)

    def request_stop(self, target_id: str, *, reason: str = "user-stop") -> bool:
        self._reap_detached()
        if not isinstance(target_id, str) or (record := self._records_by_target.get(target_id)) is None:
            return False
        self._initiate_stop_on_record(record, reason=_require_clean_str(reason, "reason", code="invalid-reason"))
        return True

    def _snapshot_stop_result(self, record: _DirectRecord, *, already_ending: bool = False) -> DirectXlStopResult:
        already = already_ending or record.stop_delivery == "already-ending"
        if record.released:
            release: StopReleaseStatus = "released"
            reason = record.terminal_reason
            req: StopRequestStatus = (
                "not-sent" if record.terminal_reason == "never-spawned"
                else "failed" if record.stop_delivery == "failed"
                else "already-ending" if (already or record.stop_delivery == "none")
                else "unknown" if record.stop_delivery == "spawn-pending" else "sent"
            )
        elif record.stop_delivery == "none":
            req, release, reason = (
                ("already-ending", "unknown", "release-timeout") if record.proc_exited()
                else ("unknown", "remaining", "still-running") if record.proc is not None
                else ("unknown", "unknown", "spawn-pending")
            )
        else:
            force_failed = bool(record.retry_task is None and record.force_kill_succeeded is False
                                and record.proc is not None and not record.proc_exited())
            release = "remaining" if force_failed else "unknown"
            if record.retry_task is not None:
                req, reason = ("failed" if record.stop_delivery == "failed" else "unknown"), "release-timeout"
            elif record.stop_delivery in ("spawn-pending", "not-sent"):
                req, reason = "unknown", ("spawn-pending" if record.stop_delivery == "spawn-pending" else "release-timeout")
            elif record.stop_delivery == "failed":
                req, reason = "failed", ("stop-failed" if force_failed else "release-timeout")
            else:
                req, reason = ("already-ending" if already else "sent"), ("force-kill-failed" if force_failed else "release-timeout")
        return DirectXlStopResult(
            target=record.target_id, matched=True, request=req, release=release, reason=reason,
            peer=record.row.peer, origin=record.row.origin, value=record.selection.value,
            exit_code=record.exit_code, diagnostic_result=record.diagnostic_result,
            monitor_unavailable=record.monitor_unavailable, error=record.error,
            force_kill_attempted=record.force_kill_attempted, force_kill_succeeded=record.force_kill_succeeded,
        )

    async def stop(self, target_id: str, *, timeout_s: float | None = None, reason: str = "user-stop") -> DirectXlStopResult:
        checked = _opt_timeout(timeout_s)
        return await self.begin_stop(target_id, reason=reason).wait(checked)

    async def observe(self, target_id: str, *, timeout_s: float | None = None) -> DirectXlStopResult:
        checked = _opt_timeout(timeout_s)
        _require_clean_str(target_id, "target_id", code="invalid-target")
        self._reap_detached()
        if (r := self._records_by_target.get(target_id)) is None:
            entry = self._settled_by_target.get(target_id)
            return entry[1] if entry else self._unmatched_stop_result(target_id)
        if r.retry_handle is not None and not r.proc_exited():
            return await r.retry_handle.wait(checked)
        return await DirectXlStopHandle(self, target_id, record=r).wait(checked)

    @contextlib.contextmanager
    def stop_all_gate(self) -> Iterator[None]:
        if self.is_closing:
            raise Refused(503, "shutting-down", "direct Vector XL owner is shutting down")
        if self._stop_all_active:
            raise Refused(409, "stop-all-active", "a stop-all operation is already in progress")
        self._stop_all_active = True
        try:
            self._safe_notify_state_changed()
            yield
        finally:
            self._stop_all_active = False
            self._safe_notify_state_changed()

    async def stop_all(self, *, timeout_s: float | None = None, reason: str = "stop-all",
                       expected_targets: tuple[str, ...] | None = None) -> tuple[DirectXlStopResult, ...]:
        checked, clean_reason = _opt_timeout(timeout_s), _require_clean_str(reason, "reason", code="invalid-reason")
        gate = self.stop_all_gate()
        with contextlib.ExitStack() as stack:
            stack.enter_context(gate)
            handles = self.begin_stop_all(reason=clean_reason, expected_targets=expected_targets)
            if not handles:
                return ()
            self._batch = asyncio.gather(*(h.wait(checked) for h in handles))
            release = stack.pop_all()

        def finish(fut: asyncio.Future[Any]) -> None:
            self._batch = None
            if not fut.cancelled():
                fut.exception()
            release.close()

        self._batch.add_done_callback(finish)
        return tuple(await asyncio.shield(self._batch))

    def begin_shutdown(self, *, hurry: bool = False) -> None:
        if not self._killed_all:
            self._phase = "closing"
        self.begin_stop_all(reason="shutdown", hurry_grace_s=0.0 if hurry else None)
        self._safe_notify_state_changed()

    def active_pids(self) -> list[int]:
        self._reap_detached()
        return [
            pid
            for rec in self._records_by_target.values()
            if rec.proc is not None and not delivery.has_exited(rec.proc)
            and isinstance((pid := getattr(rec.proc, "pid", None)), int)
        ]

    async def shutdown(self, *, timeout_s: float | None = None) -> tuple[DirectXlStopResult, ...]:
        checked = _opt_timeout(timeout_s)
        if not self._killed_all:
            self._phase = "closing"
        handles = self.begin_stop_all(
            reason="shutdown", hurry_grace_s=None if checked is None else max(0.0, checked * 0.4),
            shutdown_deadline=None if checked is None else self._now() + checked,
        )
        self._safe_notify_state_changed()
        return tuple(await asyncio.gather(*(h.wait(checked) for h in handles))) if handles else ()

    def _apply_kill_all_to_record(self, rec: _DirectRecord) -> None:
        rec.stop_reason = rec.stop_reason or "kill-all"
        rec.stop_grace_s, rec.kill_wait_s, rec.output_grace_s = 0.0, min(rec.kill_wait_s, 0.2), min(rec.output_grace_s, 0.02)
        if rec.proc is not None:
            if not delivery.has_exited(rec.proc):
                rec.force_kill_attempted, killed = True, False
                with contextlib.suppress(Exception):
                    killed = bool(delivery.kill_tree(rec.proc))
                if rec.stop_delivery in ("none", "spawn-pending"):
                    gone = delivery.os_process_gone(rec.proc) if process.WINDOWS else delivery.has_exited(rec.proc)
                    rec.stop_delivery = "sent" if killed else ("already-ending" if gone else "failed")
                rec.force_kill_succeeded = bool(rec.force_kill_succeeded or killed)
                if rec.retryable and not killed and not rec.proc_exited() and not rec.settled():
                    self._start_retry(rec)
            elif rec.stop_delivery in ("none", "spawn-pending"):
                rec.stop_delivery = "already-ending"
        elif not rec.spawn_started:
            rec.stop_delivery = "not-sent"
        _pulse(rec)

    def kill_all(self) -> None:
        self._phase = "killed"
        self._reap_detached()
        for rec in list(self._records_by_target.values()):
            self._apply_kill_all_to_record(rec)
        self._safe_notify_state_changed()

    def _retire_never_spawned(self, record: _DirectRecord) -> None:
        if record.stop_reason is None:
            record.stop_reason = "kill-all" if self._killed_all else "shutdown"
        record.stop_delivery, record.terminal_reason = "not-sent", "never-spawned"

    def _latch_internal_stop(self, record: _DirectRecord, reason: str, *, error: str | None = None) -> None:
        if record.terminal_reason is None:
            record.terminal_reason, record.error = reason, error
        if record.stop_reason is None:
            record.stop_reason = reason
            self._notify_record(record)

    async def _watch_active(self, r: _DirectRecord, proc: asyncio.subprocess.Process, exited: asyncio.Task[int],
                            out: asyncio.Task[None], err: asyncio.Task[None]) -> None:
        while not (r.stop_reason or self.is_closing or exited.done() or delivery.has_exited(proc)):
            for name, task in (("stdout", out), ("stderr", err)):
                if task.done() and not task.cancelled() and (exc := task.exception()) is not None:
                    self._latch_internal_stop(r, "reader-error", error=f"{name} reader failed: {type(exc).__name__}: {exc}")
                    return
            changed = r.changed
            left = None if r.ready else r.start_deadline - self._now()
            if changed.is_set():
                continue
            if left is not None and left <= 0:
                self._latch_internal_stop(r, "startup-timeout")
                return
            with contextlib.suppress(TimeoutError):
                async with asyncio.timeout(left):
                    await changed.wait()

    def _kill_budget(self, record: _DirectRecord) -> float:
        if record.shutdown_deadline is None:
            return record.kill_wait_s
        return min(record.kill_wait_s, max(0.01, (record.shutdown_deadline - self._now()) * 0.75))

    async def _escalate_until_exit(self, record: _DirectRecord, proc: asyncio.subprocess.Process, exit_task: asyncio.Task[int]) -> None:
        if record.stop_delivery != "failed" and not self._killed_all:
            loop = asyncio.get_running_loop()
            started_wait, started_loop = self._now(), loop.time()

            def grace() -> float:
                left = record.stop_grace_s - max(self._now() - started_wait, loop.time() - started_loop)
                return min(left, record.shutdown_deadline - self._now()) if record.shutdown_deadline is not None else left

            await _until_or_budget(record, lambda: exit_task.done() or delivery.has_exited(proc) or self._killed_all, grace)
        def exited() -> bool:
            return exit_task.done() or delivery.has_exited(proc)

        if exited():
            return
        budget = self._kill_budget(record)
        end = self._now() + budget
        if not record.force_kill_succeeded:
            record.force_kill_attempted = True
            delivered = await delivery.kill_tree_bounded(proc, timeout_s=budget)
            record.force_kill_succeeded = bool(record.force_kill_succeeded or delivered)
        if not exited() and not record.force_kill_succeeded:
            await asyncio.sleep(0)
        if not exited() and (record.force_kill_succeeded or delivery.os_process_gone(proc)):
            self._notify_record(record)
            floor = 0.0 if record.force_kill_succeeded else 0.2
            with contextlib.suppress(TimeoutError):
                await _wait_until(record, exited, max(floor, end - self._now()))
        if not exited():
            record.retryable = True
            self._notify_record(record)
            await _wait_until(record, exited)

    async def _read_stdout(self, record: _DirectRecord, proc: asyncio.subprocess.Process) -> None:
        if proc.stdout is None:
            return
        async for line in process.lines(proc.stdout, MAX_STDOUT_LINE, strict_eol=True):
            if line is None:
                continue
            if line == READY_LINE:
                # A clock callback can request a stop. Check the record after it returns.
                if (not record.ready and self._now() < record.start_deadline
                        and self._records_by_target.get(record.target_id) is record and record.proc is proc
                        and not delivery.has_exited(proc) and record.stop_reason is None and not self.is_closing):
                    record.ready = True
                    self._notify_record(record)
                continue
            if record.ready and record.proc is proc and (m := _DIAGNOSTIC_RE.match(line)) is not None:
                outcome: DiagnosticOutcomeKind = m.group(1)  # type: ignore[assignment]
                corr = int(m.group(2), 16)
                record.diagnostic_result = DirectXlDiagnosticResult(outcome, corr, f"0x{corr:02X}")
                self._notify_record(record)

    async def _read_stderr(self, record: _DirectRecord, proc: asyncio.subprocess.Process) -> None:
        if proc.stderr is None:
            return
        async for line in process.lines(proc.stderr, MAX_STDERR_LINE, strict_eol=False):
            if line is None:
                continue
            if line.startswith(MONITOR_UNAVAILABLE_PREFIX) or line == MONITOR_UNAVAILABLE_BARE:
                if record.monitor_unavailable is None and record.proc is proc:
                    reason = line[len(MONITOR_UNAVAILABLE_PREFIX) :].strip() if line.startswith(MONITOR_UNAVAILABLE_PREFIX) else ""
                    record.monitor_unavailable = reason or "monitor unavailable"
                    self._notify_record(record)
                continue
            record.stderr.append(line)
            if record.exit_code is not None and record.force_kill_succeeded:
                self._reconcile_force_kill(record)

    def _classify_terminal(self, record: _DirectRecord) -> None:
        if record.terminal_reason in ("never-spawned", "spawn-failed", "reader-error"):
            return
        summary, code = record.stderr.summary(), record.exit_code
        if record.terminal_reason == "startup-timeout":
            record.terminal_reason = "startup-timeout"
            record.error = summary or "timed out waiting for vector-xl-ready; frames may already have been sent (no automatic retry)"
            return
        default_msg = (
            f"direct diagnostic terminated by signal {-code}"
            if (code is not None and code < 0 and not process.WINDOWS)
            else f"direct diagnostic exited with code {code}"
        )
        pre_ready_msg = f"{default_msg} before ready; frames may already have been sent (no automatic retry)"
        forced = record.force_kill_succeeded and not summary
        polite = not process.WINDOWS and not record.use_stdin_eof_stop and code == -signal.SIGTERM and not summary
        if not forced and not record.ready and code in (3, 4):
            record.terminal_reason = "setup-failed" if code == 3 else "usage-error"
            record.error = summary or pre_ready_msg
        elif record.stop_reason is not None and (forced or polite or code == 0):
            record.terminal_reason = "force-stopped" if record.force_kill_succeeded else "stopped"
        elif not record.ready:
            record.terminal_reason, record.error = "exited-before-ready", (summary or pre_ready_msg)
        elif code == 0:
            record.terminal_reason = "exited"
        else:
            record.terminal_reason, record.error = "runtime-fault", summary or default_msg

    def _reconcile_force_kill(self, record: _DirectRecord) -> None:
        if record.force_kill_attempted:
            code, delivered = record.exit_code, bool(record.force_kill_succeeded)
            record.force_kill_succeeded = (delivered and code == -getattr(signal, "SIGKILL", 9)) if not process.WINDOWS else (
                delivered and code == 1 and record.stderr.summary() is None
            )

    def _finalize_and_release(self, record: _DirectRecord) -> None:
        self._reconcile_force_kill(record)
        if record.stop_delivery == "spawn-pending":
            record.stop_delivery = "already-ending"
        record.proc, record.retryable, record.retry_handle = None, False, None
        self._classify_terminal(record)
        record.released = True
        if self._records_by_target.get(record.target_id) is record:
            self._records_by_target.pop(record.target_id, None)
        settled_snap = self._build_snapshot(record)
        settled_stop = self._snapshot_stop_result(record)
        _put_bounded(self._settled_by_row, record.row.row_key, settled_snap)
        _put_bounded(self._settled_by_target, record.target_id, (settled_snap, settled_stop))
        _pulse(record)
        _call_safe(self._on_terminal, settled_snap)
        self._safe_notify_state_changed()

    async def _supervise(self, record: _DirectRecord, argv: list[str], cwd: Path | None,
                         recheck: Callable[[], Coroutine[Any, Any, None]] | None) -> None:
        proc: asyncio.subprocess.Process | None = None
        stdout_task = stderr_task = exit_task = None
        try:
            if record.stop_reason is not None or self.is_closing:
                self._retire_never_spawned(record)
                return
            # Publish the reservation before discovery. A stop during the final probes must
            # cancel this start even when the channel is still available afterwards.
            if recheck is not None:
                try:
                    async with asyncio.timeout(max(0, record.start_deadline - self._now())):
                        await recheck()
                except (Refused, TimeoutError, OSError):
                    record.terminal_reason = "never-spawned"
                    return
                if record.stop_reason is not None or self.is_closing or self._now() >= record.start_deadline:
                    self._retire_never_spawned(record)
                    return
            record.spawn_started = True
            try:
                proc = await self._spawner(argv, cwd, record.use_stdin_eof_stop, record.use_stdin_eof_stop)
            except Exception as exc:
                if record.stop_reason is not None or self.is_closing:
                    self._retire_never_spawned(record)
                else:
                    err_msg = (exc.strerror or type(exc).__name__) if isinstance(exc, OSError) else type(exc).__name__
                    record.terminal_reason, record.error = "spawn-failed", err_msg
                return

            record.proc = proc
            if self._killed_all:
                self._apply_kill_all_to_record(record)
                self._safe_notify_state_changed()
            else:
                if record.stop_reason is not None or self.is_closing:
                    if record.stop_reason is None:
                        record.stop_reason = "shutdown"
                    self._deliver_cooperative_stop(record, proc)
                _pulse(record)
                if delivery.has_exited(proc) and record.stop_reason is None:
                    self._safe_notify_state_changed()

            try:
                stdout_task = _schedule(self._read_stdout(record, proc))
                stderr_task = _schedule(self._read_stderr(record, proc))
                exit_task = _schedule(process.wait_exit(proc))
            except Exception as exc:
                self._latch_internal_stop(record, "reader-error", error=f"child monitor failed: {exc}")
                self._deliver_cooperative_stop(record, proc)
                return
            for t in (stdout_task, stderr_task, exit_task):
                t.add_done_callback(lambda _t: _pulse(record))

            if not self._killed_all:
                await self._watch_active(record, proc, exit_task, stdout_task, stderr_task)
            if not exit_task.done() and not delivery.has_exited(proc):
                if record.stop_reason is None and self.is_closing:
                    record.stop_reason = "kill-all" if self._killed_all else "shutdown"
                if not self._killed_all:
                    self._deliver_cooperative_stop(record, proc)
                await self._escalate_until_exit(record, proc, exit_task)

            if not delivery.has_exited(proc) and exit_task.done():
                # The observer can fail or be cancelled without the process having exited.
                self._latch_internal_stop(record, "reader-error", error="exit monitor ended before child exit")
                self._deliver_cooperative_stop(record, proc)
                return
            record.exit_code, record.retryable = await exit_task, False
            self._reconcile_force_kill(record)
            _pulse(record)
            if not (stdout_task.done() and stderr_task.done()):
                self._safe_notify_state_changed()
            if not process.WINDOWS:
                delivery.kill_tree(proc)
            loop = asyncio.get_running_loop()
            started_drain, drain_floor, sh_cap, seen_sd = loop.time(), min(record.output_grace_s, 0.02), None, None
            def drain() -> float:
                nonlocal seen_sd, sh_cap
                if record.shutdown_deadline != seen_sd:
                    seen_sd = record.shutdown_deadline
                    assert seen_sd is not None
                    sh_cap = max(started_drain + drain_floor, loop.time() + max(0.0, seen_sd - self._now()) * 0.5)
                end = started_drain + record.output_grace_s
                return (min(end, sh_cap) if sh_cap is not None else end) - loop.time()

            await _until_or_budget(record, lambda: stdout_task.done() and stderr_task.done(), drain)
        finally:
            if pending := [t for t in (stdout_task, stderr_task, exit_task) if t is not None]:
                for task in pending: task.cancel()
                with contextlib.suppress(BaseException):
                    await asyncio.gather(*pending, return_exceptions=True)
            if proc is None:
                self._finalize_and_release(record)
            else:
                if not delivery.has_exited(proc):
                    await self._recover_child(record, proc)
                if delivery.has_exited(proc) and record.retry_task is None:
                    self._finish_exited(record)

    async def _recover_child(self, record: _DirectRecord, proc: asyncio.subprocess.Process) -> None:
        """The supervisor itself observes exit if a monitor has been lost, whatever stopped the child."""
        if record.stop_reason is None:
            self._latch_internal_stop(record, "reader-error", error="child supervisor interrupted")
        self._deliver_cooperative_stop(record, proc)
        if not record.force_kill_attempted and not delivery.has_exited(proc):
            record.force_kill_attempted = True
            try:
                record.force_kill_succeeded = await delivery.kill_tree_bounded(proc, timeout_s=record.kill_wait_s)
            except (Exception, asyncio.CancelledError):
                record.force_kill_succeeded = False
        if delivery.has_exited(proc):
            return
        if record.force_kill_succeeded is None:
            record.force_kill_succeeded = False
        record.retryable = record.retry_task is None
        self._notify_record(record)
        # Owner cancellation must not leave asyncio.run waiting indefinitely on a stuck child.
        task = asyncio.current_task()
        if task is not None and not task.cancelling():
            try:
                await process.wait_exit(proc)
                return
            except asyncio.CancelledError:
                pass
        with contextlib.suppress(asyncio.CancelledError):
            await process.wait_bounded(proc, record.kill_wait_s)

    def _finish_exited(self, record: _DirectRecord) -> None:
        proc = record.proc
        assert proc is not None and delivery.has_exited(proc)
        if record.exit_code is None:
            record.exit_code = proc.returncode
            if not process.WINDOWS:
                delivery.kill_tree(proc)
        process.close_pipes(proc)
        self._finalize_and_release(record)
