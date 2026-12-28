# SPDX-License-Identifier: MIT
"""Pure virtual-time planning and real-stop verification helpers (`python -S` safe, zero gRPC imports)."""
from __future__ import annotations

import dataclasses
from types import MappingProxyType
from typing import Literal, Mapping, Optional, Protocol

from .protocol import STEP_MS_MAX
from .sim_time import NS_PER_MS, SimTime, _INT64_MAX as INT64_MAX

TimePlanMode = Literal[
    "running_write",
    "advance",
    "stay_paused",
    "running_run_until",
    "pause",
    "reserve_pause",
    "hold_pause",
]
TimeCommandKind = Literal["none", "step", "run_until", "pause"]
WriteLateName = Literal["reject", "apply_next"]
FirstStepOriginName = Literal["unspecified", "zero", "unknown"]


@dataclasses.dataclass(frozen=True, slots=True)
class PeerScheduleInfo:
    """Virtual-time scheduling metadata for one composite-write target."""

    step: Optional[SimTime] = None
    first_step: Optional[SimTime] = None
    first_step_origin: FirstStepOriginName = "unspecified"


class TimeStateLike(Protocol):
    """Structural protocol matching `TimeState` without importing `client.py`."""

    @property
    def available(self) -> bool: ...
    @property
    def now(self) -> SimTime: ...
    @property
    def paused(self) -> bool: ...
    @property
    def pause_target(self) -> Optional[SimTime]: ...
    @property
    def running(self) -> bool: ...
    @property
    def ended(self) -> bool: ...
    @property
    def time_step(self) -> Optional[SimTime]: ...
    @property
    def holding(self) -> bool: ...
    @property
    def time_epoch(self) -> int: ...


class TimePlanError(Exception):
    """Pure preflight failure produced by time planning (mapped by callers to `ControlError` / `WriteError`)."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message


@dataclasses.dataclass(frozen=True, slots=True)
class AppliedTimeWindow:
    """Expected application-time bounds for a composite write."""

    initial_hold: bool
    start_ns: int
    target_ns: int
    expected_peer_at_ns: Mapping[str, int] = dataclasses.field(default_factory=lambda: MappingProxyType({}))


@dataclasses.dataclass(frozen=True, slots=True)
class TimePlan:
    """Immutable plan derived from starting `TimeState` and user command."""

    mode: TimePlanMode
    command: TimeCommandKind
    start: TimeStateLike
    target_ns: Optional[int]
    grid_ns: Optional[int]
    write_at_ns: Optional[int] = None
    write_late: WriteLateName = "apply_next"
    applied_window: Optional[AppliedTimeWindow] = None

    @property
    def needs_advance(self) -> bool:
        return self.command in ("step", "run_until")


def ceil_ms(value_ns: int) -> int:
    """Round non-negative nanoseconds up to whole milliseconds (matching C++ `ceil_ms`)."""
    if value_ns < 0:
        raise ValueError(f"ceil_ms requires non-negative nanoseconds, got {value_ns}")
    return (value_ns + NS_PER_MS - 1) // NS_PER_MS


def ceil_to_grid(value_ns: int, grid_ns: int) -> int:
    """Round non-negative `value_ns` up to a whole multiple of positive `grid_ns`."""
    if value_ns < 0:
        raise ValueError(f"ceil_to_grid requires non-negative value_ns, got {value_ns}")
    if grid_ns <= 0:
        raise ValueError(f"ceil_to_grid requires positive grid_ns, got {grid_ns}")
    return ((value_ns + grid_ns - 1) // grid_ns) * grid_ns


def is_initial_hold(state: TimeStateLike) -> bool:
    """True only for the authoritative pre-step-0 hold (`available`, `holding`, `paused`, not `running`, not `ended`, `now == 0`)."""
    return (
        state.available
        and state.holding
        and state.paused
        and not state.running
        and not state.ended
        and state.now.ns == 0
    )


def is_settled_paused(state: TimeStateLike) -> bool:
    """True for a post-start live pause (`available`, `running`, not `ended`, not `holding`, `paused`)."""
    return (
        state.available
        and not state.ended
        and state.running
        and not state.holding
        and state.paused
    )


def is_free_running(state: TimeStateLike) -> bool:
    """True for a live running simulation (`available`, `running`, not `ended`, not `holding`, not `paused`)."""
    return (
        state.available
        and not state.ended
        and state.running
        and not state.holding
        and not state.paused
    )


def has_future_pause_target(state: TimeStateLike) -> bool:
    """True when `state` carries a scheduled `pause_target` strictly after `state.now`."""
    return state.pause_target is not None and state.pause_target.ns > state.now.ns


def validate_step_duration(duration: SimTime) -> int:
    """Validate relative `step` duration bounds (`0 < duration` and `ceil_ms(duration) <= STEP_MS_MAX`)."""
    if duration.ns <= 0:
        raise ValueError(f"step must be positive, got {duration}")
    dur_ms = ceil_ms(duration.ns)
    if dur_ms > STEP_MS_MAX:
        raise ValueError(f"step must be at most {STEP_MS_MAX} ms, got {duration}")
    return dur_ms


def validate_until_target(at: SimTime) -> int:
    """Validate absolute `until` / `run_until` bounds (`0 <= at` and `ceil_ms(at) <= STEP_MS_MAX`)."""
    if at.ns < 0:
        raise ValueError(f"until must be non-negative, got {at}")
    at_ms = ceil_ms(at.ns)
    if at_ms > STEP_MS_MAX:
        raise ValueError(f"until must be at most {STEP_MS_MAX} ms, got {at}")
    return at_ms


def _check_base_time_state(state: TimeStateLike, *, op_label: str) -> None:
    if not state.available:
        raise TimePlanError(
            "not-available",
            f"{op_label} requires time control, which this server does not provide",
        )
    if state.ended:
        raise TimePlanError(
            "not-running",
            f"{op_label} cannot proceed because the simulation has ended",
        )
    if state.holding and not is_initial_hold(state):
        raise TimePlanError(
            "invalid-time-state",
            f"{op_label} observed contradictory initial-hold TimeState "
            f"(holding={state.holding}, paused={state.paused}, running={state.running}, now={state.now})",
        )
    if state.now.ns < 0:
        raise TimePlanError(
            "invalid-time-state",
            f"{op_label} observed negative simulation time {state.now}",
        )


def _require_grid_ns(state: TimeStateLike, *, op_label: str) -> int:
    grid = state.time_step
    if grid is None or grid.ns <= 0:
        raise TimePlanError(
            "no-time-step",
            f"{op_label} requires a positive controller TimeState.time_step from the server",
        )
    return grid.ns


def _compute_composite_window(
    *,
    holding: bool,
    start_ns: int,
    target_ns: int,
    peer_steps: Mapping[str, Optional[SimTime]] = MappingProxyType({}),
    peer_schedules: Optional[Mapping[str, PeerScheduleInfo]] = None,
) -> tuple[Optional[int], WriteLateName, AppliedTimeWindow]:
    """Compute Owner Decision ③ write timestamp/policy and verify per-peer known-period reachability."""
    schedules: Mapping[str, PeerScheduleInfo]
    if peer_schedules is not None:
        schedules = peer_schedules
    else:
        schedules = {
            peer: PeerScheduleInfo(step=period, first_step=None, first_step_origin="zero")
            for peer, period in peer_steps.items()
        }

    expected_peer_at: dict[str, int] = {}
    if holding:
        for peer, sched in schedules.items():
            period = sched.step
            if period is not None and period.ns > 0:
                expected_peer_at[peer] = 0
        return (
            None,
            "apply_next",
            AppliedTimeWindow(
                initial_hold=True,
                start_ns=0,
                target_ns=target_ns,
                expected_peer_at_ns=MappingProxyType(expected_peer_at),
            ),
        )

    if start_ns >= INT64_MAX:
        raise TimePlanError(
            "out-of-range",
            f"cannot compute P + 1 ns from paused time {SimTime(start_ns)} without overflowing int64",
        )
    write_at_ns = start_ns + 1
    for peer, sched in schedules.items():
        period = sched.step
        if period is None or period.ns <= 0:
            continue
        if sched.first_step is not None:
            first_ns = sched.first_step.ns
            if first_ns < 0:
                raise TimePlanError(
                    "invalid-time-state",
                    f"peer {peer!r} has negative observed first_step {sched.first_step}",
                )
            if start_ns < first_ns:
                first_due_ns = first_ns
            else:
                first_due_ns = first_ns + (((start_ns - first_ns) // period.ns) + 1) * period.ns
        elif sched.first_step_origin == "zero":
            first_due_ns = ((start_ns // period.ns) + 1) * period.ns
        else:
            raise TimePlanError(
                "first-step-unknown",
                f"peer {peer!r} (step {period}) has unobserved first_step with origin "
                f"{sched.first_step_origin!r}; cannot plan or verify reachable step for composite write",
            )
        if first_due_ns > target_ns:
            raise TimePlanError(
                "unreachable-step",
                f"peer {peer!r} (step {period}) cannot apply after paused time {SimTime(start_ns)} "
                f"by target pause time {SimTime(target_ns)} (next due step is {SimTime(first_due_ns)})",
            )
        expected_peer_at[peer] = first_due_ns
    return (
        write_at_ns,
        "reject",
        AppliedTimeWindow(
            initial_hold=False,
            start_ns=start_ns,
            target_ns=target_ns,
            expected_peer_at_ns=MappingProxyType(expected_peer_at),
        ),
    )


def plan_running_write(start: TimeStateLike) -> TimePlan:
    """Plan an omitted-advance `c.write(updates=...)` (Owner Decision ①: must be actively free-running)."""
    _check_base_time_state(start, op_label="write()")
    if start.holding:
        raise TimePlanError(
            "not-running",
            "write() without step/until cannot run during initial hold; pass step=... or until=...",
        )
    if start.paused:
        raise TimePlanError(
            "paused",
            "write() without step/until requires a running simulation; pass step=... or until=... while paused",
        )
    if not start.running:
        raise TimePlanError(
            "not-running",
            "write() without step/until requires a running simulation",
        )
    return TimePlan(
        mode="running_write",
        command="none",
        start=start,
        target_ns=None,
        grid_ns=start.time_step.ns if start.time_step is not None and start.time_step.ns > 0 else None,
        write_at_ns=None,
        write_late="apply_next",
        applied_window=None,
    )


def plan_step(
    start: TimeStateLike,
    duration: SimTime,
    *,
    composite: bool = False,
    peer_steps: Mapping[str, Optional[SimTime]] = MappingProxyType({}),
    peer_schedules: Optional[Mapping[str, PeerScheduleInfo]] = None,
) -> TimePlan:
    """Plan a relative `step(duration)` (standalone or composite write)."""
    op_label = "write(..., step=...)" if composite else "sim.step(...)"
    dur_ms = validate_step_duration(duration)
    _check_base_time_state(start, op_label=op_label)
    holding = is_initial_hold(start)
    if not holding and not is_settled_paused(start):
        reason = "not-paused" if start.running else "not-running"
        raise TimePlanError(
            reason,
            f"{op_label} requires a paused simulation or initial hold",
        )
    if has_future_pause_target(start):
        raise TimePlanError(
            "future-pause",
            f"{op_label} refused: a future pause target is already scheduled at {start.pause_target}; "
            "clear it explicitly with pause or use run_until/until",
        )
    grid_ns = _require_grid_ns(start, op_label=op_label)
    rounded_dur_ns = ceil_to_grid(dur_ms * NS_PER_MS, grid_ns)
    from_ns = 0 if holding else start.now.ns
    raw_target_ns = from_ns + rounded_dur_ns
    if composite:
        if rounded_dur_ns > INT64_MAX or raw_target_ns > INT64_MAX:
            raise TimePlanError(
                "out-of-range",
                f"{op_label} target time overflows signed 64-bit nanoseconds",
            )
        target_ns = raw_target_ns
        write_at_ns, write_late, window = _compute_composite_window(
            holding=holding,
            start_ns=from_ns,
            target_ns=target_ns,
            peer_steps=peer_steps,
            peer_schedules=peer_schedules,
        )
    else:
        if rounded_dur_ns > INT64_MAX:
            raise TimePlanError(
                "out-of-range",
                f"{op_label} rounded step overflows signed 64-bit nanoseconds",
            )
        target_ns = min(INT64_MAX, raw_target_ns)
        write_at_ns = None
        write_late = "apply_next"
        window = None

    return TimePlan(
        mode="advance",
        command="step",
        start=start,
        target_ns=target_ns,
        grid_ns=grid_ns,
        write_at_ns=write_at_ns,
        write_late=write_late,
        applied_window=window,
    )


def plan_run_until(
    start: TimeStateLike,
    at: SimTime,
    *,
    composite: bool = False,
    peer_steps: Mapping[str, Optional[SimTime]] = MappingProxyType({}),
    peer_schedules: Optional[Mapping[str, PeerScheduleInfo]] = None,
) -> TimePlan:
    """Plan an absolute `run_until(at)` (standalone or composite write)."""
    op_label = "write(..., until=...)" if composite else "sim.run_until(...)"
    at_ms = validate_until_target(at)
    _check_base_time_state(start, op_label=op_label)
    holding = is_initial_hold(start)
    if not holding and not start.running:
        raise TimePlanError(
            "not-running",
            f"{op_label} requires a started simulation or initial hold",
        )
    if composite and not holding and not start.paused:
        raise TimePlanError(
            "not-paused",
            "write(..., until=...) requires a paused simulation or initial hold "
            "(omit step/until while running, or pause first)",
        )
    grid_ns = _require_grid_ns(start, op_label=op_label)

    # Past-time check while paused/holding matches C++ control_rules.cpp:
    # convert request to ceil_ms BEFORE grid rounding, compare against standing_ms = now // NS_PER_MS.
    if holding or start.paused:
        standing_ms = start.now.ns // NS_PER_MS
        if at_ms < standing_ms or at_ms * NS_PER_MS < start.now.ns:
            raise TimePlanError(
                "out-of-range",
                f"{op_label} target {at} ({at_ms} ms) is before current paused time {start.now}",
            )

    rounded_ns = ceil_to_grid(at_ms * NS_PER_MS, grid_ns)
    if rounded_ns > INT64_MAX:
        raise TimePlanError(
            "out-of-range",
            f"{op_label} rounded target overflows signed 64-bit nanoseconds",
        )

    if holding:
        if composite:
            write_at_ns, write_late, window = _compute_composite_window(
                holding=True,
                start_ns=0,
                target_ns=rounded_ns,
                peer_steps=peer_steps,
                peer_schedules=peer_schedules,
            )
        else:
            write_at_ns, write_late, window = None, "apply_next", None
        return TimePlan(
            mode="advance",
            command="run_until",
            start=start,
            target_ns=rounded_ns,
            grid_ns=grid_ns,
            write_at_ns=write_at_ns,
            write_late=write_late,
            applied_window=window,
        )

    if start.paused:
        if rounded_ns <= start.now.ns:
            if composite:
                raise TimePlanError(
                    "out-of-range",
                    f"write(..., until={at}) does not advance past current paused time {start.now} "
                    f"(rounded target {SimTime(rounded_ns)}); pass a later until or use step=...",
                )
            return TimePlan(
                mode="stay_paused",
                command="run_until",
                start=start,
                target_ns=start.now.ns,
                grid_ns=grid_ns,
            )
        if composite:
            write_at_ns, write_late, window = _compute_composite_window(
                holding=False,
                start_ns=start.now.ns,
                target_ns=rounded_ns,
                peer_steps=peer_steps,
                peer_schedules=peer_schedules,
            )
        else:
            write_at_ns, write_late, window = None, "apply_next", None
        return TimePlan(
            mode="advance",
            command="run_until",
            start=start,
            target_ns=rounded_ns,
            grid_ns=grid_ns,
            write_at_ns=write_at_ns,
            write_late=write_late,
            applied_window=window,
        )

    # Free-running standalone run_until:
    return TimePlan(
        mode="running_run_until",
        command="run_until",
        start=start,
        target_ns=rounded_ns,
        grid_ns=grid_ns,
    )


def plan_pause(start: TimeStateLike) -> TimePlan:
    """Plan an immediate `sim.pause()` (standalone; does not predict the stop timestamp)."""
    _check_base_time_state(start, op_label="sim.pause()")
    holding = is_initial_hold(start)
    if not holding and not start.running:
        raise TimePlanError(
            "not-running",
            "sim.pause() requires a started simulation or initial hold",
        )
    grid_ns = start.time_step.ns if start.time_step is not None and start.time_step.ns > 0 else None
    return TimePlan(
        mode="pause",
        command="pause",
        start=start,
        target_ns=None,
        grid_ns=grid_ns,
    )


def plan_pause_at(start: TimeStateLike, at: SimTime) -> TimePlan:
    """Plan CLI `pause --at-ms T --wait` (confirms reservation while paused without auto-resuming)."""
    at_ms = validate_until_target(at)
    _check_base_time_state(start, op_label="pause")
    holding = is_initial_hold(start)
    if not holding and not start.running:
        raise TimePlanError(
            "not-running",
            "pause requires a started simulation or initial hold",
        )
    grid_ns = _require_grid_ns(start, op_label="pause --at-ms --wait")
    if holding or start.paused:
        standing_ms = start.now.ns // NS_PER_MS
        if at_ms < standing_ms or at_ms * NS_PER_MS < start.now.ns:
            raise TimePlanError(
                "out-of-range",
                f"pause target {at} ({at_ms} ms) is before current paused time {start.now}",
            )
    target_ns = ceil_to_grid(at_ms * NS_PER_MS, grid_ns)
    if target_ns > INT64_MAX:
        raise TimePlanError(
            "out-of-range",
            "pause rounded target overflows signed 64-bit nanoseconds",
        )
    if is_settled_paused(start):
        mode: TimePlanMode = "reserve_pause"
    elif holding:
        mode = "hold_pause" if target_ns == 0 else "advance"
    elif is_free_running(start):
        mode = "running_run_until"
    else:
        raise TimePlanError("invalid-time-state", "pause observed unexpected simulation state")
    return TimePlan(
        mode=mode,
        command="pause",
        start=start,
        target_ns=target_ns,
        grid_ns=grid_ns,
    )


def verify_stop(
    plan: TimePlan,
    accepted: TimeStateLike,
    stopped: TimeStateLike,
) -> Optional[str]:
    """Verify that `stopped` (from `WaitPaused`) proves the exact real stop requested by `plan`.

    Returns `None` on success, or an explanatory failure string if the stop cannot be verified.
    """
    start = plan.start
    if not stopped.available:
        return "WaitPaused returned unavailable TimeState"
    if stopped.ended:
        return "simulation ended before reaching the requested pause"
    if not stopped.paused:
        return "WaitPaused returned a non-paused TimeState"
    expected_epoch = start.time_epoch + 1
    if stopped.time_epoch != expected_epoch:
        return (
            f"unexpected time_epoch at stop: expected {expected_epoch} (from start epoch {start.time_epoch}), "
            f"got {stopped.time_epoch}"
        )
    if plan.grid_ns is not None:
        if stopped.time_step is None or stopped.time_step.ns != plan.grid_ns:
            return (
                f"controller time_step changed during stop: expected {SimTime(plan.grid_ns)}, "
                f"got {stopped.time_step}"
            )

    if plan.mode == "advance":
        assert plan.target_ns is not None
        if stopped.holding:
            return "simulation remained in initial hold instead of advancing"
        if not stopped.running:
            return "simulation is not running at verified stop"
        if stopped.pause_target is not None:
            return f"residual pause_target {stopped.pause_target} remained after advancing to {SimTime(plan.target_ns)}"
        if stopped.now.ns != plan.target_ns:
            return f"stopped at {stopped.now}, expected target {SimTime(plan.target_ns)}"
        return None

    if plan.mode == "stay_paused":
        if stopped.holding:
            return "simulation entered initial hold during same-time run_until"
        if not stopped.running:
            return "simulation is not running at same-time run_until stop"
        if stopped.now.ns != start.now.ns:
            return f"same-time run_until moved from {start.now} to {stopped.now}"
        if stopped.pause_target != start.pause_target:
            return (
                f"same-time run_until changed pause_target from {start.pause_target} to {stopped.pause_target}"
            )
        return None

    if plan.mode == "running_run_until":
        assert plan.target_ns is not None and plan.grid_ns is not None
        if stopped.holding:
            return "simulation entered initial hold during run_until"
        if not stopped.running:
            return "simulation is not running at run_until stop"
        if stopped.pause_target is not None:
            return f"residual pause_target {stopped.pause_target} remained after run_until stop"
        if not accepted.available or accepted.ended:
            return "RunUntil receipt returned unavailable or ended TimeState"
        p_ns = start.now.ns
        t_ns = plan.target_ns
        a_ns = accepted.now.ns
        g_ns = plan.grid_ns
        if a_ns < p_ns:
            return f"simulation time moved backwards between GetTime ({start.now}) and RunUntil receipt ({accepted.now})"
        if a_ns < t_ns:
            if stopped.now.ns != t_ns:
                return f"running run_until stopped at {stopped.now}, expected target {SimTime(t_ns)}"
            return None
        # Accepted already at or past target T:
        if accepted.paused:
            if stopped.now.ns != a_ns:
                return (
                    f"running run_until was already paused at receipt {accepted.now}, "
                    f"but WaitPaused returned {stopped.now}"
                )
            return None
        lo_ns = max(p_ns, t_ns, a_ns)
        hi_ns = a_ns + g_ns
        if stopped.now.ns < lo_ns or stopped.now.ns > hi_ns or (stopped.now.ns % g_ns != 0):
            return (
                f"running run_until stopped at {stopped.now}, outside expected late-accept window "
                f"[{SimTime(lo_ns)}, {SimTime(hi_ns)}] on grid {SimTime(g_ns)}"
            )
        return None

    if plan.mode == "pause":
        if is_initial_hold(start):
            if not is_initial_hold(stopped):
                return (
                    f"immediate pause from initial hold produced unexpected state "
                    f"(holding={stopped.holding}, running={stopped.running}, now={stopped.now})"
                )
            if has_future_pause_target(stopped):
                return f"future pause_target {stopped.pause_target} remained after immediate pause"
            return None
        if stopped.holding:
            return "immediate pause unexpectedly returned initial hold state"
        if not stopped.running:
            return "simulation is not running at immediate pause stop"
        if stopped.now.ns < start.now.ns:
            return f"simulation time moved backwards on pause: start {start.now}, stop {stopped.now}"
        if has_future_pause_target(stopped):
            return f"future pause_target {stopped.pause_target} remained after immediate pause"
        return None

    if plan.mode == "reserve_pause":
        assert plan.target_ns is not None
        if not stopped.running or stopped.holding:
            return "pause reservation did not remain in settled paused state"
        if stopped.now.ns != start.now.ns:
            return (
                f"pause --at-ms while paused moved from {start.now} to {stopped.now} "
                f"(expected paused at {start.now} with reservation {SimTime(plan.target_ns)})"
            )
        if plan.target_ns > start.now.ns and (
            stopped.pause_target is None or stopped.pause_target.ns != plan.target_ns
        ):
            return (
                f"pause reservation mismatch: expected pause_target {SimTime(plan.target_ns)}, "
                f"got {stopped.pause_target}"
            )
        if (
            plan.target_ns == start.now.ns
            and stopped.pause_target is not None
            and stopped.pause_target.ns != plan.target_ns
        ):
            return (
                f"pause reservation mismatch: expected pause_target {SimTime(plan.target_ns)} or None, "
                f"got {stopped.pause_target}"
            )
        return None

    if plan.mode == "hold_pause":
        if not is_initial_hold(stopped):
            return (
                f"pause --at-ms 0 from initial hold produced unexpected state "
                f"(holding={stopped.holding}, running={stopped.running}, now={stopped.now})"
            )
        if stopped.pause_target is not None and stopped.pause_target.ns != 0:
            return f"unexpected pause_target {stopped.pause_target} after initial-hold pause at 0"
        return None

    return f"unsupported time plan mode {plan.mode!r}"


def verify_passive_paused(state: TimeStateLike) -> Optional[str]:
    """Verify a passive `c.low.wait_paused()` `TimeState` (accepts already-paused and initial hold)."""
    if not state.available:
        return "WaitPaused returned unavailable TimeState"
    if state.ended:
        return "simulation ended while waiting for pause"
    if not state.paused:
        return "WaitPaused returned a non-paused TimeState"
    if state.holding:
        if not is_initial_hold(state):
            return (
                f"WaitPaused returned contradictory initial-hold TimeState "
                f"(holding={state.holding}, paused={state.paused}, running={state.running}, now={state.now})"
            )
        return None
    if not state.running:
        return "WaitPaused returned a paused state that is neither running nor in initial hold"
    if state.now.ns < 0:
        return f"WaitPaused returned negative simulation time {state.now}"
    return None


def plan_step_until_step(
    start: TimeStateLike,
    step: SimTime,
    *,
    end_ns: int,
) -> Optional[tuple[int, TimePlan]]:
    """Plan the next `Step(duration_ns)` for `Control.step_until()` within `[start.now, end_ns]`.

    Returns `None` when remaining budget is `< 1` controller grid unit (0-step or final non-match),
    or `(duration_ns, plan)` where `duration_ns` is unrounded `min(step.ns, cap)` and `plan` is
    verified against non-ms grid mismatch and signed int64 overflow/saturation before sending `Step`.
    """
    remaining = end_ns - start.now.ns
    if remaining <= 0:
        return None
    grid_ns = _require_grid_ns(start, op_label="step_until()")
    cap = (remaining // grid_ns) * grid_ns
    if cap <= 0:
        return None
    if has_future_pause_target(start):
        raise TimePlanError(
            "future-pause",
            f"step_until() refused: a future pause target is already scheduled at {start.pause_target}; "
            "clear it explicitly before stepping",
        )
    duration_ns = min(step.ns, cap)
    plan = plan_step(start, SimTime(duration_ns), composite=False)
    pure_delta_ns = ceil_to_grid(duration_ns, grid_ns)
    a5_delta_ns = ceil_to_grid(ceil_ms(duration_ns) * NS_PER_MS, grid_ns)
    if a5_delta_ns != pure_delta_ns:
        raise TimePlanError(
            "unsupported-grid",
            f"step_until() cannot step {SimTime(duration_ns)} on non-millisecond controller grid "
            f"{SimTime(grid_ns)} (whole-ms step rounds to {SimTime(a5_delta_ns)}, pure grid is {SimTime(pure_delta_ns)})",
        )
    from_ns = 0 if is_initial_hold(start) else start.now.ns
    raw_target_ns = from_ns + a5_delta_ns
    if a5_delta_ns > INT64_MAX or raw_target_ns > INT64_MAX or plan.target_ns != raw_target_ns:
        raise TimePlanError(
            "out-of-range",
            f"step_until() target time overflows signed 64-bit nanoseconds "
            f"(from={SimTime(from_ns)}, delta={SimTime(a5_delta_ns)})",
        )
    if not (from_ns < raw_target_ns <= end_ns):
        raise TimePlanError(
            "out-of-range",
            f"step_until() planned target {SimTime(raw_target_ns)} is outside valid budget "
            f"({SimTime(from_ns)}, {SimTime(end_ns)}]",
        )
    return duration_ns, plan


def verify_post_step_snapshot_time(
    stopped: TimeStateLike,
    observed: TimeStateLike,
) -> Optional[str]:
    """Verify that post-step `GetSnapshot.time` matches the `WaitPaused`-verified `stopped` state.

    Permits speed-only changes; rejects any change to `available`, `ended`, `holding`, `running`,
    `paused`, `now`, `time_epoch`, `time_step`, or residual `pause_target`.
    """
    if not observed.available:
        return "GetSnapshot returned unavailable TimeState after verified stop"
    if observed.ended:
        return "simulation ended between WaitPaused and GetSnapshot"
    if observed.holding:
        return "simulation returned to initial hold between WaitPaused and GetSnapshot"
    if not is_settled_paused(observed):
        return (
            f"simulation is no longer in a settled paused state at GetSnapshot "
            f"(running={observed.running}, paused={observed.paused}, holding={observed.holding})"
        )
    if observed.now.ns != stopped.now.ns:
        return f"stop time changed from {stopped.now} to {observed.now} between WaitPaused and GetSnapshot"
    if observed.time_epoch != stopped.time_epoch:
        return (
            f"time_epoch changed from {stopped.time_epoch} to {observed.time_epoch} "
            "between WaitPaused and GetSnapshot"
        )
    if observed.time_step != stopped.time_step:
        return (
            f"controller time_step changed from {stopped.time_step} to {observed.time_step} "
            "between WaitPaused and GetSnapshot"
        )
    if observed.pause_target is not None:
        return f"unexpected pause_target {observed.pause_target} appeared between WaitPaused and GetSnapshot"
    return None
