"""Per-request waiter correlation for standalone `POST /api/time` (`wait: true`).

Owns:
- `_waiters`: active one-shot futures keyed by `(run_id, wire_id)`
- `_advancing_wire_ids`: run-scoped set of `wait: true` advancing commands (`step`/`run_until`/`resume`)
  so `run.variables.unsettle()` fires if and only if Runner emits `accepted: true` (including late
  acceptances after HTTP caller timeout or disconnect)

Wire IDs are allocated through `StepCoordinator.allocate_command_id()` so standalone `/api/time`
and `StepCoordinator` share one monotonic server-side namespace and never collide with each other
or with externally supplied IDs.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, Protocol

__all__ = [
    "ADVANCING_TIME_COMMANDS",
    "TimeCommandWaiters",
    "TimeWaiter",
    "build_time_command_decision",
]

ADVANCING_TIME_COMMANDS: frozenset[str] = frozenset({"resume", "step", "run_until"})
WaitOutcomeKind = Literal["command", "run-ended", "shutdown"]
WaitOutcome = tuple[WaitOutcomeKind, dict[str, Any] | None]


class _CommandIdAllocator(Protocol):
    def allocate_command_id(
        self,
        run_id: str,
        *,
        is_in_flight: Callable[[str, int], bool] | None = None,
    ) -> int: ...


@dataclass(eq=False)
class TimeWaiter:
    """One-shot waiter for a single correlated `POST /api/time` request."""

    run_id: str
    wire_id: int
    command: str
    future: asyncio.Future[WaitOutcome]


def build_time_command_decision(ev: dict[str, Any], *, fallback_command: str) -> dict[str, Any]:
    """Projects a Runner `event: "command"` payload into `TimeCommandDecision` shape."""
    accepted = ev.get("accepted") is True
    raw_cmd = ev.get("command")
    out: dict[str, Any] = {
        "accepted": accepted,
        "command": raw_cmd if isinstance(raw_cmd, str) and raw_cmd else fallback_command,
        "id": ev["id"] if type(ev.get("id")) is int and ev["id"] >= 0 else None,
        "seq": ev["seq"] if type(ev.get("seq")) is int and ev["seq"] >= 0 else None,
        "reason": ev.get("reason") if isinstance(ev.get("reason"), str) else None,
        "message": ev.get("message") if isinstance(ev.get("message"), str) else None,
    }
    raw_ms = ev.get("ms")
    if type(raw_ms) is int and raw_ms >= 1:
        out["ms"] = raw_ms
    raw_at_ms = ev.get("at_ms")
    if type(raw_at_ms) is int and raw_at_ms >= 0:
        out["at_ms"] = raw_at_ms
    raw_epoch = ev.get("time_epoch")
    if type(raw_epoch) is int and raw_epoch >= 0:
        out["time_epoch"] = raw_epoch
    return out


class TimeCommandWaiters:
    """Correlates standalone `POST /api/time` (`wait: true`) calls to Runner `command` events."""

    def __init__(self, allocator: _CommandIdAllocator) -> None:
        self._allocator = allocator
        self._waiters: dict[tuple[str, int], TimeWaiter] = {}
        self._advancing_wire_ids: dict[str, set[int]] = {}

    def pending_count(self, run_id: str | None = None) -> int:
        if run_id is None:
            return len(self._waiters)
        return sum(1 for rid, _ in self._waiters if rid == run_id)

    def is_in_flight(self, run_id: str, wire_id: int) -> bool:
        if (run_id, wire_id) in self._waiters:
            return True
        adv = self._advancing_wire_ids.get(run_id)
        return adv is not None and wire_id in adv

    def allocate_id(self, run_id: str) -> int:
        return self._allocator.allocate_command_id(run_id, is_in_flight=self.is_in_flight)

    def register(
        self,
        run_id: str,
        wire_id: int,
        command: str,
        *,
        advancing: bool,
    ) -> TimeWaiter:
        key = (run_id, wire_id)
        if key in self._waiters:
            raise RuntimeError(f"duplicate in-flight time waiter for {key!r}")
        fut: asyncio.Future[WaitOutcome] = asyncio.get_running_loop().create_future()
        waiter = TimeWaiter(run_id=run_id, wire_id=wire_id, command=command, future=fut)
        self._waiters[key] = waiter
        if advancing:
            self._advancing_wire_ids.setdefault(run_id, set()).add(wire_id)
        return waiter

    def cancel_unsent(self, run_id: str, wire_id: int, waiter: TimeWaiter) -> None:
        """Cleans up a waiter when `send_time()` failed before writing anything to launcher stdin."""
        if self._waiters.get((run_id, wire_id)) is not waiter:
            return
        self.discard(run_id, wire_id, waiter)
        adv = self._advancing_wire_ids.get(run_id)
        if adv is not None:
            adv.discard(wire_id)
            if not adv:
                self._advancing_wire_ids.pop(run_id, None)

    def discard(self, run_id: str, wire_id: int, waiter: TimeWaiter) -> None:
        """Idempotently removes `waiter` on completion, timeout, or caller disconnect (never reuses `wire_id`)."""
        key = (run_id, wire_id)
        if self._waiters.get(key) is waiter:
            self._waiters.pop(key, None)

    def on_launcher_event(
        self,
        run_id: str,
        ev: dict[str, Any],
        *,
        on_accept_advancing: Callable[[], None],
    ) -> None:
        kind = ev.get("event")
        if kind == "result" or (kind in ("phase", "state") and ev.get("phase") == "ended"):
            self.on_run_ended(run_id)
            return
        if kind != "command":
            return
        if ev.get("source") != "stdin":
            return
        wire_id = ev.get("id")
        if type(wire_id) is not int:
            return
        ev_cmd = ev.get("command")
        accepted = ev.get("accepted") is True

        adv = self._advancing_wire_ids.get(run_id)
        if adv is not None and wire_id in adv:
            if (accepted and ev_cmd in ADVANCING_TIME_COMMANDS) or (
                not accepted and (ev_cmd is None or ev_cmd in ADVANCING_TIME_COMMANDS)
            ):
                adv.discard(wire_id)
                if not adv:
                    self._advancing_wire_ids.pop(run_id, None)
                if accepted:
                    on_accept_advancing()

        key = (run_id, wire_id)
        waiter = self._waiters.get(key)
        if waiter is None:
            return
        if ev_cmd != waiter.command and not (not accepted and ev_cmd is None):
            return
        self._waiters.pop(key, None)
        if not waiter.future.done():
            waiter.future.set_result(("command", ev))

    def on_run_ended(self, run_id: str) -> None:
        self._advancing_wire_ids.pop(run_id, None)
        keys = [k for k in self._waiters if k[0] == run_id]
        for key in keys:
            waiter = self._waiters.pop(key, None)
            if waiter is not None and not waiter.future.done():
                waiter.future.set_result(("run-ended", None))

    def on_shutdown(self) -> None:
        self._advancing_wire_ids.clear()
        waiters = list(self._waiters.values())
        self._waiters.clear()
        for waiter in waiters:
            if not waiter.future.done():
                waiter.future.set_result(("shutdown", None))
