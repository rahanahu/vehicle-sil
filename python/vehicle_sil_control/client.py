# SPDX-License-Identifier: MIT
"""A client of the vehicle-sil Control API v1 (gRPC)."""
from __future__ import annotations

import contextlib
import dataclasses
import math
import sys
import threading
import time
from types import MappingProxyType
import warnings
from typing import Any, Callable, Dict, Iterator, List, Literal, Mapping, Optional, Sequence, Tuple, Union

import grpc

from . import __version__
from ._stubs import pb, rpc
from ._time_plan import (
    AppliedTimeWindow,
    FirstStepOriginName,
    PeerScheduleInfo,
    TimePlan,
    TimePlanError,
    is_initial_hold as _is_initial_hold,
    is_settled_paused as _is_settled_paused,
    plan_pause as _plan_pause,
    plan_pause_at as _plan_pause_at,
    plan_run_until as _plan_run_until,
    plan_running_write as _plan_running_write,
    plan_step as _plan_step,
    plan_step_until_step as _plan_step_until_step,
    validate_step_duration as _validate_step_duration,
    validate_until_target as _validate_until_target,
    verify_passive_paused as _verify_passive_paused,
    verify_post_step_snapshot_time as _verify_post_step_snapshot_time,
    verify_stop as _verify_stop,
)
from ._write_verify import (
    peer_write_counts_from_request as _peer_write_counts_from_request,
    verify_intake_operation as _verify_intake_operation,
    verify_low_operation_reply as _verify_low_operation_reply,
    verify_write_operation as _verify_write_operation,
)
from .can_log import normalize_can_filter_args, normalize_can_j1939_query_args
from .grpc_helpers import (
    BOUND_WRITE_FEATURE,
    REASON_KEY,
    RUN_KEY,
    build_can_filter_proto,
    build_write_request as _build_write_request,
    can_buckets_from_proto as _can_buckets_from_proto,
    can_frames_from_proto as _can_frames_from_proto,
    can_j1939_message_detail_from_proto as _can_j1939_message_detail_from_proto,
    can_j1939_messages_from_proto as _can_j1939_messages_from_proto,
    can_latest_from_proto as _can_latest_from_proto,
    can_summary_from_proto as _can_summary_from_proto,
    enum_name as _enum_name,
    flatten_write_updates as _flatten_write_updates,
    from_proto_value as _value,
    normalize_write_targets as _normalize_write_targets,
    proto_target_fields,
    resolve_late_policy as _resolve_late_policy_proto,
    to_proto_value,
    trailing_reason,
)
from ._peer_handles import (
    StopPeerResult,
    _PendingPeerGeneration,
    _conn_drift_message,
    _inc_drift_message,
    _is_valid_run_id,
    _snapshot_write_targets,
    _validate_initial_inputs,
    _validate_peer_handle_fields,
    _validate_wire_incarnation,
    _validate_wire_single_line_name,
)
from .protocol import REASON_RUN_CHANGED, REASON_RUN_REQUIRED
from .sim_time import SimTime, require_sim_time

Number = Union[bool, int, float]
WriteValue = Union[bool, int, float, str]
WriteTargetSpec = Union["Peer", "PeerSnapshot", "PeerHandle", Tuple[str, int], Mapping[str, Any]]
WriteStage = Literal["preflight", "submit", "queued", "advance", "stop", "done"]
WriteOutcome = Literal["not-sent", "refused", "reported", "unknown"]
_DEFAULT_WAIT_TIMEOUT_S: float = 30.0
_UINT32_MAX: int = 0xFFFFFFFF
_UINT64_MAX: int = (1 << 64) - 1
_PEER_CONTROL_FEATURE: str = "peer-control-v1"
_REFUSAL_CODES = frozenset((
    grpc.StatusCode.INVALID_ARGUMENT,
    grpc.StatusCode.FAILED_PRECONDITION,
    grpc.StatusCode.PERMISSION_DENIED,
    grpc.StatusCode.UNAUTHENTICATED,
))
_EXPECTED_SERVER_VERSION = "vehicle-sil control v1"
_VALID_VALUE_TYPES = frozenset((
    pb.VALUE_TYPE_BOOL,
    pb.VALUE_TYPE_INTEGER,
    pb.VALUE_TYPE_REAL,
    pb.VALUE_TYPE_ENUM,
))
_VALID_CAUSALITIES = frozenset((
    pb.CAUSALITY_INPUT,
    pb.CAUSALITY_OUTPUT,
    pb.CAUSALITY_PARAMETER,
))
_VALUE_TYPE_TO_ONEOF: Dict[str, str] = {
    "bool": "b",
    "integer": "i",
    "enum": "i",
    "real": "d",
}
_AvailabilityName = Literal["unknown", "active", "inactive"]
_AVAILABILITY_NAMES: Mapping[int, _AvailabilityName] = MappingProxyType({
    pb.AVAILABILITY_UNKNOWN: "unknown",
    pb.AVAILABILITY_ACTIVE: "active",
    pb.AVAILABILITY_INACTIVE: "inactive",
})


_time_mod = time


class ControlWarning(UserWarning):
    """The server answered, but could not tell everything (the message says what is missing)."""


def _warn_every_time(message: str) -> None:
    """Warns (ControlWarning) at the caller of the public method that calls this, on every call.
    warnings.warn() under the default filter shows a warning once per call site, and a client
    that asks again and again would miss the later ones. The user's filters still decide
    (ignore, error, once); only the per-site registry is not used. The filters are not changed."""
    frame = sys._getframe(2)
    warnings.warn_explicit(message, ControlWarning, frame.f_code.co_filename, frame.f_lineno,
                           module=frame.f_globals.get("__name__"), registry=None, module_globals=frame.f_globals)


class ControlError(Exception):
    """A call failed; `code` is the gRPC status code. `reason` is the server's word for why it
    refused the call, for a program that must tell the refusals apart; "" if it gave none. The
    launcher gives one with FAILED_PRECONDITION: "run-changed" (the Control is bound to another run
    than the server's: an earlier run's client at the same address), "run-required" (the server
    takes calls that name its run only: bind the Control to a run), "scenario-running" (the run
    plays a scenario, and a client cannot write meanwhile; it can move the time),
    "outside-real-time" (the run is connected outside the simulation and keeps to real time: no
    pause, step, run_until or speed other than 1; start it with --time-policy free to move its
    time), and the other reasons of a refused command ("not-running", "not-paused", "not-set-up":
    docs/simulation-events.md lists them)."""

    def __init__(self, code: grpc.StatusCode, message: str, reason: str = ""):
        super().__init__(f"{code.name}: {message}")
        self.code = code
        self.reason = reason


_WRITE_STATUS_HINTS: Dict[str, str] = {
    "late": (
        "hint: simulation time already passed `at`; with `c.low.submit_write()`, pass a future "
        "`SimTime` (`at=now + ms(...)`) or `late='apply_next'`"
    ),
    "invalid": (
        "hint: check variable name, type, bounds, or writability (output variables cannot be written; "
        "inspect schema via `check_config()` or `c.peer(name).schema`)"
    ),
    "rejected": (
        "hint: the ECU rejected the write (e.g., parameter written after step 0 or setter threw); "
        "inspect `applied_writes` and `failed_write` before deciding how to proceed"
    ),
    "disconnected": "hint: the target peer disconnected before applying the write",
    "unknown": "hint: the target peer is no longer tracked by the server",
    "cancelled": (
        "hint: the write was cancelled before completion (for example, the simulation ended); "
        "check `applied_writes` (None means unknown)"
    ),
    "busy": (
        "hint: the target peer's write queue was full; inspect the operation and simulation state "
        "before deciding how to proceed"
    ),
    "sent": (
        "hint: the peer has not acknowledged the write yet; verify the peer is connected and responsive"
    ),
    "queued": (
        "hint: the write is queued but has not been applied yet; advance simulation time "
        "(e.g. `c.sim.step(...)`) or use `c.write(updates=..., step=...)`"
    ),
}


class WriteError(ControlError):
    """A write operation failed or could not be verified as applied.

    Attributes:
        stage: Execution stage where failure occurred
            (`"preflight"`, `"submit"`, `"queued"`, `"advance"`, `"stop"`, `"done"`).
        outcome: Disposition at that stage
            (`"not-sent"`, `"refused"`, `"reported"`, `"unknown"`).
        seq: Server-assigned operation sequence number once known, else `None`.
        operation: Last verified `Operation` matching `seq`, else `None`.
        failed: List of failing `Target` results (may be empty when `outcome` is
            `"not-sent"`, `"refused"`, or `"unknown"`).
        code: gRPC `StatusCode`.
        reason: Machine-readable failure reason string (`""` if none).
    """

    def __init__(
        self,
        message: Optional[str] = None,
        *,
        stage: WriteStage = "done",
        outcome: WriteOutcome = "reported",
        seq: Optional[int] = None,
        operation: Optional["Operation"] = None,
        failed: Sequence["Target"] = (),
        code: grpc.StatusCode = grpc.StatusCode.FAILED_PRECONDITION,
        reason: str = "",
    ) -> None:
        self.stage: WriteStage = stage
        self.outcome: WriteOutcome = outcome
        self.operation: Optional[Operation] = operation
        self.seq: Optional[int] = seq if seq is not None else (operation.seq if operation is not None else None)
        self.failed: List[Target] = list(failed)
        eff_reason = reason or (self.failed[0].status if self.failed else "")
        if message is None:
            op_label = f" {self.seq}" if self.seq is not None else ""
            if self.failed:
                parts = [
                    f"{t.peer}: {t.status}" + (f" ({t.reason})" if t.reason else "")
                    for t in self.failed
                ]
                summary = f"write operation{op_label} failed ({stage}/{outcome}): " + "; ".join(parts)
                hints: List[str] = []
                seen_hints: set[str] = set()
                for t in self.failed:
                    hint = _WRITE_STATUS_HINTS.get(t.status)
                    if hint and hint not in seen_hints:
                        seen_hints.add(hint)
                        hints.append(hint)
                message = "\n".join([summary, *hints]) if hints else summary
            else:
                message = f"write operation{op_label} failed ({stage}/{outcome})"
        super().__init__(code, message, reason=eff_reason)


class _PreSendControlError(Exception):
    """Internal wrapper separating a pre-send `ControlError` from a post-send RPC error."""

    def __init__(self, error: ControlError) -> None:
        super().__init__(str(error))
        self.error = error


def _control_error_message(err: ControlError) -> str:
    return str(err).removeprefix(f"{err.code.name}: ")


def _error(e: grpc.RpcError, *, run: Optional[str] = None) -> ControlError:
    reason = trailing_reason(e) or ""
    details = e.details() or ""
    if reason == REASON_RUN_REQUIRED:
        hint = "hint: bind Control to a run with Control.for_current_run(address) or Control(address, run=<run_id>)"
        details = f"{details}\n{hint}" if details else hint
    elif run is not None and e.code() == grpc.StatusCode.UNAVAILABLE:
        hint = (
            f"hint: the control server for run {run!r} is gone "
            "(the run ended; with Serve each run has its own server); "
            "create a new Control for the next run"
        )
        details = f"{details}\n{hint}" if details else hint
    return ControlError(e.code(), details, reason)


@dataclasses.dataclass(frozen=True)
class Variable:
    """Metadata of one variable in a peer's schema."""
    name: str
    type: str  # "bool", "integer", "real", "enum"
    causality: str  # "input", "output", "parameter"
    unit: str = ""
    min: Optional[float] = None
    max: Optional[float] = None
    step: Optional[float] = None
    description: str = ""
    items: Mapping[str, int] = dataclasses.field(default_factory=dict)
    # vehicle-sil gives it to the ECU ("ecu.", "peer.", "j1939."), the application did not declare it
    builtin: bool = False
    # the name the executable declared it under, if the simulation's configuration maps it (the
    # participant's "variables"); "" if it is not mapped. Everything else is as mapped.
    source: str = ""
    # initial declared availability state if the variable reports availability; None if undeclared (always active)
    availability: Optional[_AvailabilityName] = None

    @property
    def writable(self) -> bool:
        """Whether a client may write to this variable (`causality in ("input", "parameter")`)."""
        return self.causality in ("input", "parameter")


@dataclasses.dataclass(frozen=True)
class Peer:
    """A simulation participant known to the control server."""
    participant: str
    incarnation: str
    connected: bool
    schema: Sequence[Variable]
    has_agent: bool = False  # an agent has connected for it (else it is known from SIL Kit only)
    simulation_state: str = ""  # the SIL Kit lifecycle state the server sees ("" if unknown)
    # its agent runs on the simulation's time (false: in real time, or no agent); Snapshot.consistent
    # looks only at these peers
    virtual_time: bool = False
    step: Optional[SimTime] = None  # fixed virtual-time step size (None: real-time, no agent, or unspecified)
    sample_period: Optional[SimTime] = None  # agent sampling period (SimTime(0): every step; None: no agent)
    connection_id: int = 0  # Hub's non-zero ConnectionId (0 for SIL-Kit-only placeholder rows)
    first_step: Optional[SimTime] = None  # observed virtual time of actual first step (None if unobserved)
    first_step_origin: FirstStepOriginName = "unspecified"  # "zero", "unknown", or "unspecified"


@dataclasses.dataclass(frozen=True)
class Target:
    """One peer's result of a write. Its writes are those of the request for this peer, in the
    order given; positions count from 0 (see TargetResult in control.proto).

    `status` is one of the open states ("sent", "queued", "disconnected") or final states
    ("applied", "late", "rejected", "cancelled", "invalid", "busy", "unknown"). `late` is True
    when `at` had already passed before the peer applied (with `late="apply_next"`) or refused
    (with `late="reject"`) the write."""
    peer: str
    status: str
    applied_at: Optional[SimTime] = None
    late: bool = False
    reason: str = ""
    # how many writes took effect, from the first (None: not known, e.g. still queued)
    applied_writes: Optional[int] = None
    # the position of the write `reason` is about (None: none, or not known)
    failed_write: Optional[int] = None


@dataclasses.dataclass(frozen=True)
class Operation:
    """Status of a write operation across its target peers."""
    seq: int
    targets: List[Target]
    done: bool

    def target(self, peer: str) -> Target:
        """Return the `Target` result for `peer` (raises `KeyError(peer)` if absent)."""
        for t in self.targets:
            if t.peer == peer:
                return t
        raise KeyError(peer)

    @property
    def ok(self) -> bool:
        """Whether the operation finished with at least one target and every target reached `"applied"`."""
        return self.done and bool(self.targets) and all(t.status == "applied" for t in self.targets)

    def failed_targets(self, *, allow_queued: bool = False) -> List[Target]:
        """Return targets whose status is not acceptable (`"applied"`, or also `"queued"` when `allow_queued=True`)."""
        ok_statuses = ("applied", "queued") if allow_queued else ("applied",)
        return [t for t in self.targets if t.status not in ok_statuses]

    def raise_for_status(self, *, allow_queued: bool = False) -> "Operation":
        """Raise `WriteError` if targets are empty, any target failed, or `done` is False (unless `allow_queued=True`). Returns `self`."""
        stage: WriteStage = "queued" if allow_queued else "done"
        if not self.targets:
            raise WriteError(
                f"write operation {self.seq} has no target results",
                stage=stage,
                outcome="unknown",
                seq=self.seq,
                operation=self,
                failed=(),
                reason="empty-targets",
            )
        failed = self.failed_targets(allow_queued=allow_queued)
        if failed:
            raise WriteError(
                stage=stage,
                outcome="reported",
                seq=self.seq,
                operation=self,
                failed=failed,
            )
        if not allow_queued and not self.done:
            raise WriteError(
                f"write operation {self.seq} is not done",
                stage="done",
                outcome="unknown",
                seq=self.seq,
                operation=self,
                failed=(),
                reason="not-done",
            )
        return self


@dataclasses.dataclass(frozen=True)
class TimeState:
    """Current state of the simulation clock."""
    available: bool
    now: SimTime
    paused: bool
    pause_target: Optional[SimTime]
    speed: Optional[float]
    running: bool  # started and not ended
    ended: bool = False  # ran and is over (running is False before the start too)
    time_step: Optional[SimTime] = None  # controller step size (None if unavailable or not yet attached)
    holding: bool = False  # held before step 0 (--start-paused with control server)
    time_epoch: int = 0  # monotonic epoch incremented on state-changing time/ownership commands

    @property
    def ns(self) -> int:
        """Current simulation time in integer nanoseconds (delegates to ``self.now.ns``)."""
        return self.now.ns

    @property
    def ms(self) -> float:
        """Current simulation time in milliseconds (delegates to ``self.now.ms``)."""
        return self.now.ms

    @property
    def s(self) -> float:
        """Current simulation time in seconds (delegates to ``self.now.s``)."""
        return self.now.s


@dataclasses.dataclass(frozen=True)
class SimulationState:
    """The coordinated simulation as the server sees it (watch(simulation=True))."""
    available: bool  # False: the server does not coordinate a simulation
    participants: Dict[str, str]  # required participant -> SIL Kit lifecycle state ("" if not seen yet)
    error: str = ""  # not empty: the server could not read the state (why); the rest is the last known
    failed_participant: str = ""  # a participant that failed the simulation ("" if none)
    failed_state: str = ""
    failure_reason: str = ""
    ended: bool = False


@dataclasses.dataclass(frozen=True)
class Values:
    """One sample of a peer's variable values."""
    peer: str
    incarnation: str
    time: SimTime  # the start of the ECU step at whose end the values were read
    sequence: int
    values: Mapping[str, Number]
    _enums: Mapping[str, Mapping[int, str]] = dataclasses.field(default_factory=dict, repr=False, compare=False)

    def text(self, name: str) -> Optional[str]:
        """The enum item name for `name`'s current value, or None if `name` is absent, not an enum,
        or its integer value has no matching item."""
        if name not in self.values:
            return None
        mapping = self._enums.get(name)
        if not mapping:
            return None
        raw = self.values[name]
        if isinstance(raw, bool) or not isinstance(raw, int):
            return None
        return mapping.get(raw)


@dataclasses.dataclass(frozen=True)
class PeerSnapshot:
    """Per-peer liveness metadata and optional live sample returned by `Control.snapshot()`."""
    peer: str
    incarnation: str
    connected: bool
    virtual_time: bool
    values: Optional[Values] = None
    settled: bool = False
    availability: Mapping[str, _AvailabilityName] = dataclasses.field(default_factory=dict)
    connection_id: int = 0
    _schema_names: frozenset[str] = dataclasses.field(default_factory=frozenset, repr=False, compare=False)


@dataclasses.dataclass(frozen=True)
class Snapshot:
    """The time state and the latest values of several peers, read by the server in one go
    (Control.snapshot()).

    For the peers that run on the simulation's time, when `time.available`: the values are never
    older than the time (every step that started before `time.now` is in them; they may be newer).
    With `consistent`, the time stood still at `time.now` and no value of such a peer is of a step
    after it: their values are those of that moment. With `settled`, every requested connected
    virtual-time peer with a known step grid either does not schedule a sample at `time.now` (or
    is in the pre-start hold) or has already published its sample for `time.now`. Pass
    `settle=True` to `Control.snapshot()` to wait deterministically on the server for scheduled
    samples at `time.now` before returning.

    This holds as long as every ECU publishes its samples from within its step (an ECU of ecu_main
    does; otherwise the launcher warns with control-link-late-values). "Every step" means the latest
    sample taken before that time: an agent samples every sample period. Nothing is promised for a
    peer that does not run on the simulation's time (`Peer.virtual_time` / `PeerSnapshot.virtual_time`
    false), and `consistent` and `settled` do not look at its values.
    A peer that is no longer connected (or has reconnected without publishing a new sample yet)
    is omitted from `values` so stale cached values are not returned as live values (inspect
    `peers` on this snapshot or call `Control.peers()` for connection state)."""
    time: TimeState
    values: Mapping[str, Values]  # peer -> its latest live sample; disconnected peers and peers without a sample (or agent) are omitted
    consistent: bool
    settled: bool = False
    peers: Mapping[str, PeerSnapshot] = dataclasses.field(default_factory=dict)
    run: Optional[str] = None


@dataclasses.dataclass(frozen=True, slots=True)
class Sample:
    """One verified peer observation returned by `Control.sample()` or `Control.wait_until()`.

    `time_epoch` is an `int` for strict-stop observations (`sample()`) and `None` for latest-value
    waits (`wait_until()`). `values` is a read-only `Mapping[str, Number]` reusing the peer's
    decoded `Values` map.
    """
    run: str
    peer: str
    incarnation: str
    connection_id: int
    sequence: int
    time: SimTime
    values: Mapping[str, Number]
    time_epoch: Optional[int]

    def __post_init__(self) -> None:
        if not isinstance(self.run, str):
            raise TypeError(f"Sample.run must be a str, got {type(self.run).__name__}")
        if not self.run:
            raise ValueError("Sample.run must not be empty")
        if not isinstance(self.peer, str):
            raise TypeError(f"Sample.peer must be a str, got {type(self.peer).__name__}")
        if not self.peer:
            raise ValueError("Sample.peer must not be empty")
        if not isinstance(self.incarnation, str):
            raise TypeError(f"Sample.incarnation must be a str, got {type(self.incarnation).__name__}")
        if not self.incarnation:
            raise ValueError("Sample.incarnation must not be empty")
        if isinstance(self.connection_id, bool) or not isinstance(self.connection_id, int):
            raise TypeError(f"Sample.connection_id must be an int, got {type(self.connection_id).__name__}")
        if self.connection_id <= 0:
            raise ValueError(f"Sample.connection_id must be a positive int, got {self.connection_id!r}")
        if isinstance(self.sequence, bool) or not isinstance(self.sequence, int):
            raise TypeError(f"Sample.sequence must be an int, got {type(self.sequence).__name__}")
        if self.sequence <= 0:
            raise ValueError(f"Sample.sequence must be a positive int, got {self.sequence!r}")
        if not isinstance(self.time, SimTime):
            raise TypeError(f"Sample.time must be a SimTime, got {type(self.time).__name__}")
        if self.time.ns < 0:
            raise ValueError(f"Sample.time must be non-negative, got {self.time}")
        if not isinstance(self.values, Mapping):
            raise TypeError(f"Sample.values must be a Mapping, got {type(self.values).__name__}")
        if not isinstance(self.values, MappingProxyType):
            object.__setattr__(self, "values", MappingProxyType(dict(self.values)))
        if self.time_epoch is not None:
            if isinstance(self.time_epoch, bool) or not isinstance(self.time_epoch, int):
                raise TypeError(f"Sample.time_epoch must be an int or None, got {type(self.time_epoch).__name__}")
            if self.time_epoch < 0:
                raise ValueError(f"Sample.time_epoch must be a non-negative int or None, got {self.time_epoch!r}")


@dataclasses.dataclass(frozen=True, slots=True)
class WriteReceipt:
    """Immediate intake receipt returned by `Control.low.submit_write_receipt()`.

    Separates per-target intake status from later application (`"applied"`, observed for the same
    `seq` via `Control.low.wait(seq, until="done")` or `Control.low.operation(seq)`, though a
    target can already be `"applied"` by the time `WriteReply` is returned): `"sent"` / `"queued"`
    indicate in-progress acceptance, `"invalid"` / `"busy"` indicate immediate intake rejection
    (including peers already disconnected before intake, which settle as `"invalid"`), and
    `"disconnected"` indicates an uncertain non-terminal state (`done=False`) after `"queued"`
    where callers wait on the same `seq` without re-sending.
    """

    seq: int
    accepted_at: Optional[SimTime]
    operation: Optional[Operation]


@dataclasses.dataclass(frozen=True, slots=True)
class PeerHandle:
    """Target-bound handle for one specific peer generation `(run, peer, connection_id, incarnation)`.

    Returned by `Control.start_peer()` and `Control.peer_handle()`. Methods delegate directly to
    the bound `Control` without requiring manual Run ID handling, pinning writes and `stop()` to
    this exact peer generation.
    """

    run: str
    peer: str
    connection_id: int
    incarnation: str
    _control: Optional["Control"] = dataclasses.field(default=None, repr=False, compare=False)

    def __post_init__(self) -> None:
        exact_run, exact_peer, exact_conn, exact_inc = _validate_peer_handle_fields(
            self.run, self.peer, self.connection_id, self.incarnation
        )
        object.__setattr__(self, "run", exact_run)
        object.__setattr__(self, "peer", exact_peer)
        object.__setattr__(self, "connection_id", exact_conn)
        object.__setattr__(self, "incarnation", exact_inc)

    def _require_control(self, *, write: bool) -> "Control":
        if self._control is not None:
            return self._control
        msg = f"PeerHandle for peer {self.peer!r} (run={self.run!r}) is not bound to a Control client"
        if write:
            raise WriteError(
                msg,
                stage="preflight",
                outcome="not-sent",
                code=grpc.StatusCode.FAILED_PRECONDITION,
                reason="unbound-handle",
            )
        raise ControlError(grpc.StatusCode.FAILED_PRECONDITION, msg, reason="unbound-handle")

    def stop(self, *, timeout: Optional[float] = None) -> StopPeerResult:
        """Stop this exact peer generation on its bound `Control`."""
        return self._require_control(write=False).stop_peer(self, timeout=timeout)

    def write(
        self,
        values: Mapping[str, WriteValue],
        *,
        step: Optional[SimTime] = None,
        until: Optional[SimTime] = None,
        timeout: Optional[float] = None,
    ) -> Operation:
        """Write variables to this exact peer generation and wait for verified application."""
        return self._require_control(write=True).write(
            updates={self.peer: values},
            step=step,
            until=until,
            timeout=timeout,
            targets={self.peer: self},
        )

    def submit_write(
        self,
        values: Mapping[str, WriteValue],
        *,
        at: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = "reject",
        timeout: Optional[float] = None,
    ) -> int:
        """Submit a non-blocking write targeting this exact peer generation and return its Hub `seq`."""
        return self._require_control(write=True).low.submit_write(
            {self.peer: values},
            at=at,
            late=late,
            timeout=timeout,
            targets={self.peer: self},
        )


@dataclasses.dataclass(frozen=True, slots=True)
class _BoundPeerDefinition:
    """Authoritative immutable definition record bound to one (peer, incarnation, connection_id) in a Run."""
    peer: Peer
    incarnation: str
    connection_id: int
    schema: Tuple[Variable, ...]
    schema_names: frozenset[str]
    enum_maps: Mapping[str, Mapping[int, str]]
    reports_availability: bool
    claimed_by_start: bool = False

    @property
    def first_step(self) -> Optional[SimTime]:
        return self.peer.first_step

    @property
    def first_step_origin(self) -> FirstStepOriginName:
        return self.peer.first_step_origin


@dataclasses.dataclass(frozen=True, slots=True)
class _InvalidatedPeer:
    """Terminal per-peer generation mismatch stored in `_bound_peers` (no silent rebind)."""
    reason: str
    message: str
    observed_connection_id: int = 0
    observed_incarnation: str = ""
    observed_disconnected: bool = False
    observed_conflict: bool = False

    def to_error(self) -> ControlError:
        return ControlError(grpc.StatusCode.FAILED_PRECONDITION, self.message, reason=self.reason)


_PeerBindingEntry = Union[_BoundPeerDefinition, _PendingPeerGeneration, _InvalidatedPeer]


@dataclasses.dataclass(frozen=True)
class EventInfo:
    """An event logged by a peer (such as `Ecu::log`)."""
    peer: str
    time: SimTime
    level: str
    text: str


@dataclasses.dataclass(frozen=True)
class StepUntilResult:
    """Outcome of `Control.step_until()`: whether `predicate` matched, final simulation time, step count,
    final `Snapshot`, and collected intermediate snapshots (when `collect=True`)."""
    matched: bool
    time: SimTime
    steps: int
    snapshot: Snapshot
    samples: List[Snapshot] = dataclasses.field(default_factory=list)

    def __bool__(self) -> bool:
        return self.matched


def _enum_lookup(schema: Sequence[Variable]) -> Dict[str, Dict[int, str]]:
    lookup: Dict[str, Dict[int, str]] = {}
    for v in schema:
        if v.items:
            by_value: Dict[int, str] = {}
            for item_name, item_value in v.items.items():
                by_value.setdefault(item_value, item_name)
            lookup[v.name] = by_value
    return lookup


def _build_values(
    peer: str,
    incarnation: str,
    time_ns: int,
    sequence: int,
    schema: Sequence[Variable],
    raw_values: Sequence,
    *,
    builtin: bool = True,
    enums: Optional[Mapping[str, Mapping[int, str]]] = None,
) -> Values:
    named: Dict[str, Number] = {}
    for v, x in zip(schema, raw_values):
        if builtin or not v.builtin:
            named[v.name] = _value(x)
    enum_map = _enum_lookup(schema) if enums is None else enums
    return Values(peer, incarnation, SimTime(time_ns), sequence, named, _enums=enum_map)


def _variable(v) -> Variable:
    raw_av = int(getattr(v, "availability", pb.AVAILABILITY_UNSPECIFIED))
    return Variable(
        name=v.name,
        type=_enum_name(pb.ValueType, v.type, "VALUE_TYPE_"),
        causality=_enum_name(pb.Causality, v.causality, "CAUSALITY_"),
        unit=v.unit,
        min=v.min if v.HasField("min") else None,
        max=v.max if v.HasField("max") else None,
        step=v.step if v.HasField("step") else None,
        description=v.description,
        items={i.name: i.value for i in v.items},
        builtin=v.builtin,
        source=v.source,
        availability=_AVAILABILITY_NAMES.get(raw_av),
    )


_FIRST_STEP_ORIGIN_NAMES: Mapping[int, FirstStepOriginName] = MappingProxyType({
    int(getattr(pb, "FIRST_STEP_ORIGIN_UNSPECIFIED", 0)): "unspecified",
    int(getattr(pb, "FIRST_STEP_ORIGIN_ZERO", 1)): "zero",
    int(getattr(pb, "FIRST_STEP_ORIGIN_UNKNOWN", 2)): "unknown",
})


def _peer(p) -> Peer:
    step = SimTime(p.step_ns) if p.step_ns > 0 else None
    sample_period = SimTime(p.sample_period_ns) if p.has_agent else None
    first_step: Optional[SimTime] = None
    has_first_step_field = hasattr(p, "HasField") and (
        getattr(p, "DESCRIPTOR", None) is None
        or "first_step_ns" in p.DESCRIPTOR.fields_by_name
    )
    if has_first_step_field and p.HasField("first_step_ns"):
        raw_first_step_ns = int(p.first_step_ns)
        if raw_first_step_ns < 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"invalid peer definition: peer {p.participant!r} has negative first_step_ns={raw_first_step_ns}",
                reason="invalid-peer",
            )
        first_step = SimTime(raw_first_step_ns)
    raw_origin = int(getattr(p, "first_step_origin", 0))
    first_step_origin: FirstStepOriginName = _FIRST_STEP_ORIGIN_NAMES.get(raw_origin, "unspecified")
    return Peer(
        p.participant,
        p.incarnation,
        p.connected,
        [_variable(v) for v in p.schema],
        p.has_agent,
        p.simulation_state,
        p.virtual_time,
        step,
        sample_period,
        int(getattr(p, "connection_id", 0)),
        first_step,
        first_step_origin,
    )


def _freeze_variable(v: Variable) -> Variable:
    return Variable(
        name=v.name,
        type=v.type,
        causality=v.causality,
        unit=v.unit,
        min=v.min,
        max=v.max,
        step=v.step,
        description=v.description,
        items=MappingProxyType(dict(v.items)),
        builtin=v.builtin,
        source=v.source,
        availability=v.availability,
    )


def _freeze_peer(p: Peer) -> Peer:
    return Peer(
        participant=p.participant,
        incarnation=p.incarnation,
        connected=p.connected,
        schema=tuple(_freeze_variable(v) for v in p.schema),
        has_agent=p.has_agent,
        simulation_state=p.simulation_state,
        virtual_time=p.virtual_time,
        step=p.step,
        sample_period=p.sample_period,
        connection_id=p.connection_id,
        first_step=p.first_step,
        first_step_origin=p.first_step_origin,
    )


def _peer_schedule_from_peer(peer: Peer) -> PeerScheduleInfo:
    if not peer.virtual_time:
        return PeerScheduleInfo()
    return PeerScheduleInfo(
        step=peer.step,
        first_step=peer.first_step,
        first_step_origin=peer.first_step_origin,
    )


def _needs_schedule_refresh(entry: Optional[_PeerBindingEntry]) -> bool:
    if isinstance(entry, _PendingPeerGeneration):
        return True
    if isinstance(entry, _BoundPeerDefinition):
        return (
            entry.peer.virtual_time
            and entry.peer.step is not None
            and entry.peer.step.ns > 0
            and entry.peer.first_step is None
            and entry.peer.first_step_origin != "zero"
        )
    return False


def _merge_bound_peer_monotonically(
    existing: _BoundPeerDefinition,
    *,
    connected: bool,
    first_step: Optional[SimTime],
    first_step_origin: FirstStepOriginName,
) -> _BoundPeerDefinition:
    """Monotonically merge same-generation `(connected, first_step, first_step_origin)` onto `existing`.

    `connected` transitions only `True -> False`, `first_step` transitions only `None -> Some(t)`,
    and `first_step_origin` upgrades only from `"unspecified"` to a specific origin.
    """
    new_connected = existing.peer.connected and connected
    new_first_step = (
        first_step
        if existing.peer.first_step is None and first_step is not None
        else existing.peer.first_step
    )
    new_origin = (
        first_step_origin
        if existing.peer.first_step_origin == "unspecified" and first_step_origin != "unspecified"
        else existing.peer.first_step_origin
    )
    if (
        new_connected == existing.peer.connected
        and new_first_step == existing.peer.first_step
        and new_origin == existing.peer.first_step_origin
    ):
        return existing
    return dataclasses.replace(
        existing,
        peer=dataclasses.replace(
            existing.peer,
            connected=new_connected,
            first_step=new_first_step,
            first_step_origin=new_origin,
        ),
    )


def _make_bound_definition_from_peer(peer: Peer) -> _BoundPeerDefinition:
    frozen = _freeze_peer(peer)
    schema = tuple(frozen.schema)
    raw_enums = _enum_lookup(schema)
    frozen_enums: Mapping[str, Mapping[int, str]] = MappingProxyType({
        k: MappingProxyType(dict(v)) for k, v in raw_enums.items()
    })
    return _BoundPeerDefinition(
        peer=frozen,
        incarnation=frozen.incarnation,
        connection_id=frozen.connection_id,
        schema=schema,
        schema_names=frozenset(v.name for v in schema),
        enum_maps=frozen_enums,
        reports_availability=any(v.availability is not None for v in schema),
    )


def _validate_peer_definition(raw_peer: Any, peer: Peer) -> Optional[str]:
    if not peer.participant:
        return "PeerInfo has empty participant name"
    if not peer.has_agent:
        return f"peer {peer.participant!r} has connection_id={peer.connection_id} without has_agent=True"
    if peer.connection_id <= 0:
        return f"peer {peer.participant!r} has non-positive connection_id={peer.connection_id}"
    if not peer.incarnation:
        return f"peer {peer.participant!r} has empty incarnation"
    if raw_peer.step_ns < 0:
        return f"peer {peer.participant!r} has negative step_ns={raw_peer.step_ns}"
    if raw_peer.sample_period_ns < 0:
        return f"peer {peer.participant!r} has negative sample_period_ns={raw_peer.sample_period_ns}"
    seen_names: set[str] = set()
    for raw_v, var in zip(raw_peer.schema, peer.schema):
        if not var.name:
            return f"peer {peer.participant!r} schema contains a variable with an empty name"
        if var.name in seen_names:
            return f"peer {peer.participant!r} schema contains duplicate variable {var.name!r}"
        seen_names.add(var.name)
        if raw_v.type not in _VALID_VALUE_TYPES:
            return f"peer {peer.participant!r} variable {var.name!r} has invalid type {var.type!r}"
        if raw_v.causality not in _VALID_CAUSALITIES:
            return f"peer {peer.participant!r} variable {var.name!r} has invalid causality {var.causality!r}"
        raw_av = int(getattr(raw_v, "availability", pb.AVAILABILITY_UNSPECIFIED))
        if raw_av != pb.AVAILABILITY_UNSPECIFIED and raw_av not in _AVAILABILITY_NAMES:
            return f"peer {peer.participant!r} variable {var.name!r} has invalid availability {raw_av!r}"
        seen_items: set[str] = set()
        for raw_item in raw_v.items:
            if not raw_item.name:
                return f"peer {peer.participant!r} variable {var.name!r} has an enum item with an empty name"
            if raw_item.name in seen_items:
                return (
                    f"peer {peer.participant!r} variable {var.name!r} has duplicate enum item "
                    f"{raw_item.name!r}"
                )
            seen_items.add(raw_item.name)
        if raw_v.type == pb.VALUE_TYPE_ENUM and not seen_items:
            return f"peer {peer.participant!r} enum variable {var.name!r} declares no enum items"
    return None


def _make_bound_definition(raw_peer: Any) -> _BoundPeerDefinition:
    peer = _peer(raw_peer)
    err = _validate_peer_definition(raw_peer, peer)
    if err is not None:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"invalid peer definition: {err}",
            reason="invalid-peer",
        )
    return _make_bound_definition_from_peer(peer)


def _decode_bound_values(
    bound: _BoundPeerDefinition,
    time_ns: int,
    sequence: int,
    raw_values: Sequence[Any],
    *,
    builtin: bool = True,
    readonly: bool = False,
) -> Values:
    """Validate EVERY wire Value against the full bound schema before applying `builtin` filtering."""
    if len(raw_values) != len(bound.schema):
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"peer {bound.peer.participant!r} snapshot value count {len(raw_values)} "
            f"does not match bound schema length {len(bound.schema)}",
            reason="invalid-snapshot",
        )
    named: Dict[str, Number] = {}
    for var, raw_val in zip(bound.schema, raw_values):
        expected_type = var.type
        expected_kind = _VALUE_TYPE_TO_ONEOF.get(expected_type)
        kind = raw_val.WhichOneof("kind")
        if not kind:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} variable {var.name!r} (type {expected_type!r}) "
                "has an unset Value",
                reason="invalid-snapshot",
            )
        if kind != expected_kind:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} variable {var.name!r} expects {expected_type!r} "
                f"(Value.{expected_kind}), got Value.{kind}",
                reason="invalid-snapshot",
            )
        decoded = getattr(raw_val, kind)
        if expected_type == "real" and not math.isfinite(decoded):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} variable {var.name!r} has non-finite real value {decoded!r}",
                reason="invalid-snapshot",
            )
        if builtin or not var.builtin:
            named[var.name] = decoded
    return Values(
        bound.peer.participant,
        bound.incarnation,
        SimTime(time_ns),
        sequence,
        MappingProxyType(named) if readonly else named,
        _enums=bound.enum_maps,
    )


def _decode_bound_availability(
    bound: _BoundPeerDefinition,
    raw_availability: Sequence[int],
    *,
    builtin: bool = True,
    readonly: bool = False,
) -> Mapping[str, _AvailabilityName]:
    """Validate EVERY availability state against the full bound schema before applying `builtin` filtering."""
    count = len(raw_availability)
    schema_len = len(bound.schema)
    if count == 0:
        if bound.reports_availability:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} declares variable availability in schema, "
                f"but GetSnapshot returned an empty availability array (expected {schema_len})",
                reason="invalid-snapshot",
            )
        full: Dict[str, _AvailabilityName] = {var.name: "active" for var in bound.schema}
    else:
        if not bound.reports_availability:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} does not declare variable availability in schema, "
                f"but GetSnapshot returned {count} availability entries",
                reason="invalid-snapshot",
            )
        if count != schema_len:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"peer {bound.peer.participant!r} availability count {count} "
                f"does not match bound schema length {schema_len}",
                reason="invalid-snapshot",
            )
        full = {}
        for var, raw_a in zip(bound.schema, raw_availability):
            state = _AVAILABILITY_NAMES.get(raw_a)
            if state is None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"peer {bound.peer.participant!r} variable {var.name!r} has invalid availability {raw_a!r}",
                    reason="invalid-snapshot",
                )
            if var.availability is None and raw_a != pb.AVAILABILITY_ACTIVE:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"peer {bound.peer.participant!r} variable {var.name!r} does not declare availability in schema, "
                    f"expected AVAILABILITY_ACTIVE, got {state!r}",
                    reason="invalid-snapshot",
                )
            full[var.name] = state
    result = full if builtin else {var.name: full[var.name] for var in bound.schema if not var.builtin}
    return MappingProxyType(result) if readonly else result


def _parse_start_catalog(raw_catalog: Any) -> Dict[str, int]:
    parsed: Dict[str, int] = {}
    for row in raw_catalog.rows:
        if not row.peer:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                "startup preparation failed: StartCatalog row has empty peer name",
                reason="invalid-start-catalog",
            )
        if row.peer in parsed:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"startup preparation failed: duplicate peer {row.peer!r} in StartCatalog",
                reason="invalid-start-catalog",
            )
        if row.reason:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"startup preparation failed: expected peer {row.peer!r} failed startup ({row.reason})",
                reason=row.reason,
            )
        if row.connection <= 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"startup preparation failed: expected peer {row.peer!r} has invalid connection id {row.connection}",
                reason="invalid-start-catalog",
            )
        parsed[row.peer] = int(row.connection)
    return parsed


def _to_value(x: Number):
    return to_proto_value(x, pb)


def _operation(o) -> Operation:
    targets: List[Target] = []
    for t in o.targets:
        peer, status, applied_at_ns, late, reason, applied_writes, failed_write = proto_target_fields(t, pb)
        applied_at = SimTime(applied_at_ns) if applied_at_ns is not None else None
        targets.append(Target(peer, status, applied_at, late, reason, applied_writes, failed_write))
    return Operation(o.seq, targets, o.done)


def _time(t) -> TimeState:
    pause_target = SimTime(t.pause_target_ns) if t.HasField("pause_target_ns") else None
    time_step = SimTime(t.time_step_ns) if t.time_step_ns > 0 else None
    return TimeState(
        t.available,
        SimTime(t.now_ns),
        t.paused,
        pause_target,
        t.speed if t.HasField("speed") else None,
        t.running,
        t.ended,
        time_step,
        bool(t.holding),
        int(t.time_epoch),
    )


def _simulation(m) -> SimulationState:
    return SimulationState(m.available, {p.participant: p.state for p in m.participants}, m.error,
                           m.failed_participant, m.failed_state, m.failure_reason, m.ended)


class _MetadataInterceptor(grpc.UnaryUnaryClientInterceptor, grpc.UnaryStreamClientInterceptor,
                           grpc.StreamUnaryClientInterceptor, grpc.StreamStreamClientInterceptor):
    """Adds auth and pinned Run metadata to every call ("authorization: Bearer <token>", "vehicle-sil-run: <ID>")."""

    def __init__(self, *, token: Optional[str], get_run: Callable[[], Optional[str]]):
        self._auth: Tuple[Tuple[str, str], ...] = (("authorization", f"Bearer {token}"),) if token else ()
        self._get_run = get_run

    def _details(self, details):
        metadata = list(details.metadata or [])
        if self._auth:
            metadata.extend(self._auth)
        run_id = self._get_run()
        if run_id:
            metadata.append((RUN_KEY, run_id))
        if not metadata and not details.metadata:
            return details
        return details._replace(metadata=metadata) if hasattr(details, "_replace") else _Details(details, metadata)

    def intercept_unary_unary(self, continuation, details, request):
        return continuation(self._details(details), request)

    def intercept_unary_stream(self, continuation, details, request):
        return continuation(self._details(details), request)

    def intercept_stream_unary(self, continuation, details, request_iterator):
        return continuation(self._details(details), request_iterator)

    def intercept_stream_stream(self, continuation, details, request_iterator):
        return continuation(self._details(details), request_iterator)


class _Details(grpc.ClientCallDetails):
    def __init__(self, base, metadata):
        self.method = base.method
        self.timeout = base.timeout
        self.metadata = metadata
        self.credentials = base.credentials
        self.wait_for_ready = getattr(base, "wait_for_ready", None)
        self.compression = getattr(base, "compression", None)


def _validate_optional_timeout(timeout: Optional[float], *, name: str = "timeout") -> Optional[float]:
    if timeout is None:
        return None
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        raise TypeError(f"{name} must be a positive number or None, got {type(timeout).__name__}")
    if math.isnan(timeout) or math.isinf(timeout) or timeout <= 0:
        raise ValueError(f"{name} must be a positive finite number, got {timeout!r}")
    return float(timeout)


def _validate_wait_timeout(
    timeout: Optional[float],
    *,
    default: float = _DEFAULT_WAIT_TIMEOUT_S,
    name: str = "timeout",
) -> float:
    parsed = _validate_optional_timeout(timeout, name=name)
    val = default if parsed is None else parsed
    if math.ceil(val * 1000.0) > _UINT32_MAX:
        raise ValueError(
            f"{name} exceeds maximum waitable duration ({_UINT32_MAX / 1000:.3f} s), got {val!r}"
        )
    return val


def _validate_seq(seq: object) -> int:
    if isinstance(seq, bool) or not isinstance(seq, int):
        raise TypeError(f"seq must be a positive int, got {type(seq).__name__}")
    exact = seq if type(seq) is int else int.__int__(seq)
    if exact < 1 or exact > _UINT64_MAX:
        raise ValueError(f"seq must be between 1 and {_UINT64_MAX}, got {exact}")
    return exact


def _remaining_timeout(deadline: Optional[float], *, default: float, label: str) -> float:
    if deadline is None:
        return default
    left = deadline - _time_mod.monotonic()
    if left <= 0:
        raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, f"{label} timed out")
    return left


def _remaining_from_deadline(deadline: Optional[float], *, label: str) -> Optional[float]:
    if deadline is None or math.isinf(deadline):
        return None
    left = deadline - _time_mod.monotonic()
    if left <= 0:
        raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, f"{label} timed out")
    return left


def _deadline_wait_ms(remaining_s: float, *, label: str) -> int:
    if remaining_s <= 0:
        raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, f"{label} timed out")
    wait_ms = int(math.ceil(remaining_s * 1000.0))
    if wait_ms > _UINT32_MAX:
        raise ValueError(f"{label} wait timeout exceeds uint32 millisecond limit: {remaining_s!r} s")
    return wait_ms


def _resolve_wait_until(until: str) -> int:
    if until == "done":
        return pb.WAIT_FOR_DONE
    if until == "queued":
        return pb.WAIT_FOR_QUEUED
    raise ValueError(f"until must be 'done' or 'queued', got {until!r}")


def _time_plan_error_code(reason: str) -> grpc.StatusCode:
    if reason == "out-of-range":
        return grpc.StatusCode.INVALID_ARGUMENT
    if reason == "first-step-unknown":
        return grpc.StatusCode.FAILED_PRECONDITION
    return grpc.StatusCode.FAILED_PRECONDITION


def _extract_write_targets(
    targets: Optional[Mapping[str, WriteTargetSpec]],
    *,
    expected_peers: Sequence[str],
) -> Tuple[Optional[Dict[str, Tuple[str, int]]], Dict[str, PeerHandle]]:
    """Normalize explicit `targets` from one single-pass snapshot, checking `PeerHandle.peer == peer_key`."""
    if targets is None:
        return None, {}
    snapshot, handle_targets = _snapshot_write_targets(targets, handle_cls=PeerHandle)
    explicit_targets = {
        p: (inc, conn)
        for p, inc, conn in _normalize_write_targets(snapshot, expected_peers=expected_peers)
    }
    return explicit_targets, handle_targets


class _Simulation:
    """High-level simulation time control (`step`, `run_until`, and `pause` wait for their verified real stop)."""

    def __init__(self, control: "Control"):
        self._c = control

    def time(self) -> TimeState:
        """Return the current `TimeState` of the simulation."""
        return _time(self._c._call(self._c._stub.GetTime, pb.GetTimeRequest()))

    def pause(self, *, timeout: Optional[float] = None) -> TimeState:
        """Pause immediately and wait until the simulation is verified paused, returning the stopped `TimeState`.

        To schedule a future pause reservation without waiting for arrival, use `c.low.pause(at=...)`.
        To passively observe a pause caused by another actor, use `c.low.wait_paused()`.
        """
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        return self._c._execute_time_command(kind="pause", amount=None, deadline=deadline, label="sim.pause")

    def resume(self) -> TimeState:
        """Resume the simulation and clear any planned `pause_target` (last call wins)."""
        return _time(self._c._call(self._c._stub.Resume, pb.ResumeRequest()))

    def run_until(self, at: SimTime, *, timeout: Optional[float] = None) -> TimeState:
        """Advance to `at` (`SimTime`), wait until verified stopped there, and return the stopped `TimeState`.

        `at` is rounded up to whole milliseconds and then up to the controller's `time_step`.
        Verifies the stopped `TimeState` (`time_epoch == start.time_epoch + 1`, target/window, and
        reservation invariants) within a single wall-clock `timeout` (default 30 s).
        """
        at_t = require_sim_time(at, name="at")
        assert at_t is not None
        _validate_until_target(at_t)
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        return self._c._execute_time_command(kind="run_until", amount=at_t, deadline=deadline, label="sim.run_until")

    def step(self, duration: SimTime, *, timeout: Optional[float] = None) -> TimeState:
        """Advance by positive `duration` (`SimTime`) from a paused simulation or initial hold, wait
        until verified stopped at the rounded target, and return the stopped `TimeState`.

        Refuses when a future `pause_target` reservation is active (leaving it untouched). Verifies
        `time_epoch == start.time_epoch + 1`, exact target `now`, and absence of residual
        `pause_target` within a single wall-clock `timeout` (default 30 s).
        """
        dur = require_sim_time(duration, name="duration")
        assert dur is not None
        _validate_step_duration(dur)
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        return self._c._execute_time_command(kind="step", amount=dur, deadline=deadline, label="sim.step")

    def set_speed(self, speed: Optional[float]) -> TimeState:
        """Set simulation speed (simulation seconds per wall-clock second; `None` for max speed)."""
        request = pb.SetSpeedRequest() if speed is None else pb.SetSpeedRequest(speed=speed)
        return _time(self._c._call(self._c._stub.SetSpeed, request))

    def stop(self, reason: str = "") -> TimeState:
        """Stop the simulation (`reason` is recorded in the audit log if enabled)."""
        return _time(self._c._call(self._c._stub.Stop, pb.StopRequest(reason=reason)))


class _LowLevel:
    """Low-level single-RPC control primitives: submit writes, inspect/wait operations, schedule
    pause reservations, and passively wait for external pauses without mutating time."""

    def __init__(self, control: "Control"):
        self._c = control

    def submit_write_receipt(
        self,
        data: Mapping[str, Mapping[str, WriteValue]],
        *,
        at: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = "reject",
        timeout: Optional[float] = None,
        targets: Optional[Mapping[str, WriteTargetSpec]] = None,
    ) -> WriteReceipt:
        """Submit a batch write `{peer: {variable: value}}` and return a verified `WriteReceipt`.

        `WriteReceipt.operation` (when present) reports the post-intake status per target as observed
        when `WriteReply` is built: in-progress acceptance (`"sent"` / `"queued"`), immediate intake
        rejections (`"invalid"` / `"busy"`, including peers already disconnected before intake, which
        settle as `"invalid"`), uncertain post-queue disconnect (`"disconnected"`, `done=False` — wait
        for subsequent outcomes on the same `seq` without re-sending), or an already-settled status
        such as `"applied"` if completed before the reply is returned. For an already-submitted
        `seq`, observe subsequent progress or final application via `low.wait(seq, until="done")` or
        `low.operation(seq)`. `WriteReceipt.accepted_at` holds the server's best-effort admission
        time when time control is active (`SimTime(0)` when present as `0`, `None` when omitted).

        `late` defaults to `"reject"`. `at` is an optional `SimTime` (`None` omits `at_ns`).
        `targets` optionally supplies explicit per-peer target bindings (`Peer`, `PeerSnapshot`,
        `PeerHandle`, `(incarnation, connection_id)`, or `{"incarnation", "connection_id"}`) captured
        when the operation was created; when omitted, uses the peer's bound generation/connection on
        this `Control` (resolving once if not yet bound, never silently rebinding after restart/reconnect).
        Raises `TypeError`/`ValueError` on invalid inputs before any RPC, or `WriteError`
        (`stage="preflight"` or `"submit"`) if submission fails or the reply violates wire invariants.
        """
        parsed_timeout = _validate_optional_timeout(timeout)
        eff_timeout = self._c._timeout if parsed_timeout is None else parsed_timeout
        deadline = (_time_mod.monotonic() + eff_timeout) if eff_timeout is not None else None
        entries = _flatten_write_updates(data)
        at_t = require_sim_time(at, name="at", allow_none=True)
        _resolve_late_policy_proto(late, pb, allow_gui_alias=False)
        target_peers = list(dict.fromkeys(peer for peer, _, _ in entries))
        explicit_targets, handle_targets = _extract_write_targets(targets, expected_peers=target_peers)
        check_peers = None if explicit_targets is not None else target_peers
        try:
            self._c._prepare_rpc(
                deadline=deadline,
                label="write",
                check_peers=check_peers,
                check_connected=(explicit_targets is None),
            )
            if handle_targets:
                self._c._check_peer_handle_runs(handle_targets)
            self._c._check_release(timeout=_remaining_from_deadline(deadline, label="write"), check_run=True)
            if handle_targets:
                self._c._check_peer_handle_runs(handle_targets)
            self._c._require_bound_write_feature()
            resolved_targets, _ = self._c._resolve_write_targets(
                target_peers,
                explicit_targets=explicit_targets,
                deadline=deadline,
                check_connected=(explicit_targets is None),
                allow_unbound=(explicit_targets is None),
            )
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage="preflight",
                outcome="not-sent",
                code=err.code,
                reason=err.reason,
            ) from err
        request = _build_write_request(
            entries,
            pb,
            at_ns=at_t.ns if at_t is not None else None,
            late=late,
            allow_gui_late=False,
            targets=resolved_targets,
            allow_missing_targets=(explicit_targets is None),
        )
        return self._c._submit_write_request_with_reply(
            request,
            deadline=deadline,
            check_peers=check_peers,
            check_connected=(explicit_targets is None),
        )

    def submit_write(
        self,
        data: Mapping[str, Mapping[str, WriteValue]],
        *,
        at: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = "reject",
        timeout: Optional[float] = None,
        targets: Optional[Mapping[str, WriteTargetSpec]] = None,
    ) -> int:
        """Submit a batch write `{peer: {variable: value}}` and return its Hub `seq` (does NOT wait for ECU receipt).

        `late` defaults to `"reject"`. `at` is an optional `SimTime` (`None` omits `at_ns`).
        `targets` optionally supplies explicit per-peer target bindings (`Peer`, `PeerSnapshot`,
        `PeerHandle`, `(incarnation, connection_id)`, or `{"incarnation", "connection_id"}`) captured
        when the operation was created; when omitted, uses the peer's bound generation/connection on
        this `Control` (resolving once if not yet bound, never silently rebinding after restart/reconnect).
        Raises `TypeError`/`ValueError` on invalid inputs before any RPC, or `WriteError`
        (`stage="preflight"` or `"submit"`) if submission fails.
        """
        return self.submit_write_receipt(
            data,
            at=at,
            late=late,
            timeout=timeout,
            targets=targets,
        ).seq

    def wait(
        self,
        seq: int,
        *,
        until: Literal["done", "queued"] = "done",
        timeout: Optional[float] = None,
    ) -> Operation:
        """Wait for operation `seq` until `"done"` (all targets final) or `"queued"` (no target still `"sent"`).

        Returns the `Operation` even when targets report failures (`rejected`, `late`, `invalid`,
        etc.); inspect targets or call `op.raise_for_status()`. Raises `ControlError` (naming
        `seq`) on transport error, timeout, or response inconsistency (never returns another `seq`).
        """
        valid_seq = _validate_seq(seq)
        pb_until = _resolve_wait_until(until)
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        label = f"low.wait(seq={valid_seq})"
        try:
            self._c._ensure_open()
            self._c._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)
            rem = self._c._prepare_rpc(deadline=deadline, label=label)
            assert rem is not None
            wait_ms = _deadline_wait_ms(rem, label=label)
            raw = self._c._invoke(
                self._c._stub.WaitOperation,
                pb.WaitOperationRequest(seq=valid_seq, until=pb_until, timeout_ms=wait_ms),
                timeout=rem,
            )
            op = _operation(raw)
            inconsistency = _verify_low_operation_reply(raw, op, expected_seq=valid_seq, wait_until=until)
            if inconsistency is not None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"inconsistent WaitOperation reply for seq {valid_seq}: {inconsistency}",
                    reason="inconsistent-operation",
                )
            self._c._ensure_open()
            _remaining_from_deadline(deadline, label=label)
        except ControlError as err:
            if f"seq {valid_seq}" not in str(err) and f"seq={valid_seq}" not in str(err):
                raise ControlError(
                    err.code,
                    f"wait for operation seq {valid_seq} failed: {err}",
                    reason=err.reason,
                ) from err
            raise
        return op

    def operation(self, seq: int, *, timeout: Optional[float] = None) -> Operation:
        """Query the current `Operation` state for `seq` (in-progress operations are returned normally).

        Raises `ControlError` (naming `seq`) on RPC failure or response inconsistency (never returns
        another `seq`).
        """
        valid_seq = _validate_seq(seq)
        parsed_timeout = _validate_optional_timeout(timeout)
        eff_timeout = self._c._timeout if parsed_timeout is None else parsed_timeout
        deadline = (_time_mod.monotonic() + eff_timeout) if eff_timeout is not None else None
        label = f"low.operation(seq={valid_seq})"
        try:
            self._c._ensure_open()
            self._c._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)
            rem = self._c._prepare_rpc(deadline=deadline, label=label)
            raw = self._c._invoke(
                self._c._stub.GetOperation,
                pb.GetOperationRequest(seq=valid_seq),
                timeout=rem,
            )
            op = _operation(raw)
            inconsistency = _verify_low_operation_reply(raw, op, expected_seq=valid_seq, wait_until=None)
            if inconsistency is not None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"inconsistent GetOperation reply for seq {valid_seq}: {inconsistency}",
                    reason="inconsistent-operation",
                )
            self._c._ensure_open()
            _remaining_from_deadline(deadline, label=label)
        except ControlError as err:
            if f"seq {valid_seq}" not in str(err) and f"seq={valid_seq}" not in str(err):
                raise ControlError(
                    err.code,
                    f"query operation seq {valid_seq} failed: {err}",
                    reason=err.reason,
                ) from err
            raise
        return op

    def pause(self, *, at: Optional[SimTime] = None, timeout: Optional[float] = None) -> TimeState:
        """Send one `Pause` RPC (immediately if `at=None`, or scheduling a `pause_target` at `at`)
        and return the server's acceptance `TimeState` without waiting for arrival or resuming."""
        at_t = require_sim_time(at, name="at", allow_none=True)
        parsed_timeout = _validate_optional_timeout(timeout)
        eff_timeout = self._c._timeout if parsed_timeout is None else parsed_timeout
        deadline = (_time_mod.monotonic() + eff_timeout) if eff_timeout is not None else None
        label = "low.pause"
        self._c._ensure_open()
        self._c._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)
        rem = self._c._prepare_rpc(deadline=deadline, label=label)
        request = pb.PauseRequest() if at_t is None else pb.PauseRequest(at_ns=at_t.ns)
        reply = self._c._invoke(self._c._stub.Pause, request, timeout=rem)
        self._c._ensure_open()
        _remaining_from_deadline(deadline, label=label)
        return _time(reply)

    def wait_paused(self, *, timeout: Optional[float] = None) -> TimeState:
        """Passively wait (one `WaitPaused` RPC, zero mutating RPCs) until the simulation is paused.

        Returns immediately if the simulation is already paused or in initial hold (does NOT
        correlate with any specific command or guarantee a future pause event). Never succeeds on
        simulation end, timeout, unavailable time control, or run change.
        """
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        label = "low.wait_paused"
        self._c._ensure_open()
        self._c._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)
        rem = self._c._prepare_rpc(deadline=deadline, label=label)
        assert rem is not None
        wait_ms = _deadline_wait_ms(rem, label=label)
        raw = self._c._invoke(
            self._c._stub.WaitPaused,
            pb.WaitPausedRequest(timeout_ms=wait_ms),
            timeout=rem,
        )
        state = _time(raw)
        err_msg = _verify_passive_paused(state)
        if err_msg is not None:
            reason = "not-running" if state.ended else ("not-available" if not state.available else "not-paused")
            raise ControlError(grpc.StatusCode.FAILED_PRECONDITION, err_msg, reason=reason)
        self._c._ensure_open()
        _remaining_from_deadline(deadline, label=label)
        return state


def _eval_bool_predicate(predicate: Callable[[Any], bool], arg: Any) -> bool:
    """Invoke `predicate(arg)` once and require an exact built-in `bool` return (`type(answer) is bool`)."""
    answer = predicate(arg)
    if type(answer) is not bool:
        raise TypeError("predicate must return a built-in bool")
    return answer


def _validate_step_until_snapshot(
    snap: Snapshot,
    expected_peers: Sequence[str],
    *,
    allow_initial_hold: bool,
) -> bool:
    """Validate a strict-stop `Snapshot` for `step_until()`.

    Returns `True` only when `snap.time` is an authoritative initial hold with ALL target peers
    unsampled (meaning initial predicate evaluation is skipped). Returns `False` for a valid real
    stop where EVERY target peer has a live sample aligned to `snap.time.now` with `sequence > 0`.
    """
    t = snap.time
    if not t.available:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() requires time control, which this server does not provide (run={snap.run!r})",
            reason="not-available",
        )
    if t.ended:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() cannot proceed because the simulation has ended (run={snap.run!r})",
            reason="not-running",
        )
    if t.now.ns < 0:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() observed negative simulation time {t.now} "
            f"(run={snap.run!r}, epoch={t.time_epoch})",
            reason="invalid-time-state",
        )
    in_hold = _is_initial_hold(t)
    if t.holding and not in_hold:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() observed contradictory initial-hold TimeState "
            f"(run={snap.run!r}, holding={t.holding}, paused={t.paused}, running={t.running}, now={t.now})",
            reason="invalid-time-state",
        )
    if in_hold and not allow_initial_hold:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() unexpectedly returned to initial hold (run={snap.run!r}, epoch={t.time_epoch})",
            reason="foreign-stop",
        )
    if not in_hold and not _is_settled_paused(t):
        reason = "not-paused" if t.running else "not-running"
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() requires a paused simulation or initial hold "
            f"(run={snap.run!r}, running={t.running}, paused={t.paused}, holding={t.holding}, now={t.now})",
            reason=reason,
        )
    if not snap.consistent or not snap.settled:
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"step_until() requires a consistent and settled stop observation "
            f"(run={snap.run!r}, now={t.now}, epoch={t.time_epoch}, consistent={snap.consistent}, settled={snap.settled})",
            reason="wrong-stop",
        )
    for name in expected_peers:
        ps = snap.peers.get(name)
        if ps is None or not ps.connected:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} is not connected (run={snap.run!r}, now={t.now})",
                reason="peer-disconnected",
            )
        if not ps.virtual_time:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} does not run on virtual time (run={snap.run!r})",
                reason="not-virtual",
            )
        if ps.connection_id <= 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} is missing positive connection_id (run={snap.run!r})",
                reason="missing-id",
            )
    if in_hold:
        for name in expected_peers:
            if snap.peers[name].values is not None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"step_until() observed contradictory sample for peer {name!r} during initial hold "
                    f"(run={snap.run!r}, epoch={t.time_epoch})",
                    reason="wrong-stop",
                )
        return True

    for name in expected_peers:
        vals = snap.peers[name].values
        if vals is None:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} has no sample at stop {t.now} "
                f"(run={snap.run!r}, epoch={t.time_epoch})",
                reason="missing-sample",
            )
        if vals.time != t.now:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} sample time {vals.time} does not match stop {t.now} "
                f"(run={snap.run!r}, epoch={t.time_epoch}, sequence={vals.sequence})",
                reason="wrong-sample-time",
            )
        if vals.sequence <= 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"step_until() target peer {name!r} has non-positive sequence={vals.sequence} at stop {t.now} "
                f"(run={snap.run!r}, epoch={t.time_epoch})",
                reason="invalid-sequence",
            )
    return False


class Control:
    """A connection to a control server, pinned to a single Run ID.

        with launch.control() as c:
            op = c.write(updates={"Body": {"cabin.parking_brake": True}}, step=ms(10))
            assert op.target("Body").applied_at == ms(10)

    Making one does not connect. The first call (or `Control.for_current_run()`) performs a single
    `Ping` on the same channel to verify protocol version, vehicle-sil release (`__version__`), and
    a non-empty server `PingReply.run`. When `run` is given explicitly, it must match exactly; when
    omitted, `PingReply.run` is pinned once and sent as `vehicle-sil-run` metadata on every
    subsequent RPC so a later run at the same address is refused with `ControlError` (`reason`
    `"run-changed"`).
    """

    def __init__(self, address: str, timeout: float = 10.0, token: Optional[str] = None,
                 root_certificates: Optional[bytes] = None, tls: bool = False, run: Optional[str] = None):
        """`token`: a bearer token of the server's credentials. `root_certificates`: PEM bytes of
        the roots the server's certificate must chain to (set: TLS). `tls` without
        root_certificates: TLS with the system's root certificates. `run`: the ID of the run the
        calls are for (sent as the metadata "vehicle-sil-run"; when None, pinned from the first
        `Ping` reply). It is no credential: the token decides what a client may do."""
        if root_certificates is not None or tls:
            self._channel = grpc.secure_channel(address, grpc.ssl_channel_credentials(root_certificates))
        else:
            self._channel = grpc.insecure_channel(address)
        if run is not None and not run:
            raise ValueError("run is the ID of a run (None: pinned on first Ping), not an empty string")
        self._address = address
        self._explicit_run: Optional[str] = run
        self.run: Optional[str] = run
        self._channel = grpc.intercept_channel(
            self._channel,
            _MetadataInterceptor(token=token, get_run=lambda: self.run),
        )
        self._stub = rpc.ControlServiceStub(self._channel)
        self._timeout = timeout
        self._closed = False
        self._defs_lock = threading.Lock()
        self._bound_peers: Dict[str, _PeerBindingEntry] = {}
        self._stopped_peer_generations: Dict[str, Tuple[int, str]] = {}
        self._checked_no_agent: set[str] = set()
        self._all_peers_discovered = False
        self._prepared_peers: Mapping[str, Peer] = MappingProxyType({})
        self._start_catalog: Optional[Mapping[str, int]] = None
        self._checked = False  # the server's release and Run were verified (_check_release)
        self._server_features: frozenset[str] = frozenset()
        self._check_lock = threading.Lock()
        self.sim = _Simulation(self)
        self.low = _LowLevel(self)

    @property
    def prepared_peers(self) -> Mapping[str, Peer]:
        """Immutable map of validated expected peers captured during `run.control()` startup preparation."""
        return self._prepared_peers

    @classmethod
    def for_current_run(cls, address: str, **options) -> "Control":
        """Connect and pin a `Control` to the server's current run in a single `Ping` on one channel.

        `options` are those of `Control()` except `run`. Raises `ControlError` (`FAILED_PRECONDITION`)
        if the server returns an empty `PingReply.run` or a mismatched release/protocol.

            with Control.for_current_run("127.0.0.1:8510") as c:
                c.sim.stop()   # this run, or ControlError "run-changed" once another has begun"""
        if "run" in options:
            raise TypeError("for_current_run() finds the run itself: give the ID to Control(run=...) instead")
        ctrl = cls(address, **options)
        try:
            ctrl._check_release(timeout=ctrl._timeout, check_run=True)
        except BaseException:
            ctrl.close()
            raise
        return ctrl

    def __enter__(self) -> "Control":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        """Close the underlying gRPC channel."""
        with self._defs_lock:
            already_closed = self._closed
            self._closed = True
        if not already_closed:
            self._channel.close()

    def _ensure_open(self) -> None:
        if self._closed:
            raise ControlError(
                grpc.StatusCode.CANCELLED,
                "control client is closed",
                reason="closed",
            )

    @contextlib.contextmanager
    def _acquire_defs_lock(self, deadline: Optional[float], *, label: str) -> Iterator[None]:
        """Acquire `_defs_lock` non-blocking first, waiting at most remaining `deadline` on contention."""
        self._ensure_open()
        if not self._defs_lock.acquire(blocking=False):
            if deadline is None or math.isinf(deadline):
                self._defs_lock.acquire()
            else:
                rem = deadline - _time_mod.monotonic()
                if rem <= 0:
                    self._ensure_open()
                    raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, f"{label} timed out")
                if not self._defs_lock.acquire(timeout=min(rem, threading.TIMEOUT_MAX)):
                    self._ensure_open()
                    raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, f"{label} timed out")
        try:
            self._ensure_open()
            yield
        finally:
            self._defs_lock.release()

    def _invoke(self, method, request, *, timeout: Optional[float]):
        self._ensure_open()
        try:
            return method(request, timeout=timeout)
        except grpc.RpcError as e:
            if self._closed:
                raise ControlError(
                    grpc.StatusCode.CANCELLED,
                    "control client is closed",
                    reason="closed",
                ) from None
            raise _error(e, run=self.run) from None
        except ValueError as e:
            if self._closed or "closed channel" in str(e).lower():
                raise ControlError(
                    grpc.StatusCode.CANCELLED,
                    "control client is closed",
                    reason="closed",
                ) from None
            raise

    def _prepare_rpc(
        self,
        *,
        deadline: Optional[float],
        label: str,
        check_peers: Optional[Sequence[str]] = None,
        check_connected: bool = False,
    ) -> Optional[float]:
        self._ensure_open()
        if check_peers is not None:
            with self._acquire_defs_lock(deadline, label=label):
                self._check_not_invalidated_locked(check_peers)
                if check_connected:
                    self._check_write_targets_connected_locked(check_peers)
        return _remaining_from_deadline(deadline, label=label)

    def _invoke_for_mutation(
        self,
        method: Any,
        request: Any,
        *,
        deadline: Optional[float],
        label: str,
        check_peers: Optional[Sequence[str]] = None,
        check_connected: bool = False,
    ) -> Any:
        """Execute one mutating RPC with a sharp pre-send vs post-send error boundary.

        Raises `_PreSendControlError` for any check that fails BEFORE invoking `method`, and
        `ControlError` for any transport/server failure AFTER invoking `method`.
        """
        try:
            rem = self._prepare_rpc(
                deadline=deadline,
                label=label,
                check_peers=check_peers,
                check_connected=check_connected,
            )
        except ControlError as err:
            raise _PreSendControlError(err) from err
        try:
            return method(request, timeout=rem)
        except ValueError as e:
            if self._closed or "closed channel" in str(e).lower():
                raise _PreSendControlError(
                    ControlError(
                        grpc.StatusCode.CANCELLED,
                        "control client is closed",
                        reason="closed",
                    )
                ) from None
            raise
        except grpc.RpcError as e:
            if self._closed:
                raise ControlError(
                    grpc.StatusCode.CANCELLED,
                    "control client is closed",
                    reason="closed",
                ) from None
            raise _error(e, run=self.run) from None

    def _check_release(self, timeout: Optional[float] = None, *, check_run: bool = True) -> None:
        """Before the first call: verify the server's protocol version, vehicle-sil release, and
        non-empty `PingReply.run` in one `Ping` on this channel. If `run` was given explicitly,
        verify exact match; otherwise pin `self.run = reply.run` once (never re-selected later)."""
        self._ensure_open()
        if self._checked:
            return
        if timeout is None or (math.isinf(timeout) and timeout > 0):
            lock_deadline: Optional[float] = None
            self._check_lock.acquire()
        else:
            if math.isnan(timeout):
                raise ValueError("timeout must not be NaN")
            if timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
            lock_deadline = _time_mod.monotonic() + timeout
            if not self._check_lock.acquire(timeout=min(timeout, threading.TIMEOUT_MAX)):
                self._ensure_open()
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
        try:
            self._ensure_open()
            if self._checked:
                if lock_deadline is not None and _time_mod.monotonic() >= lock_deadline:
                    raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
                return
            if lock_deadline is None:
                ping_timeout = self._timeout
            else:
                ping_timeout = lock_deadline - _time_mod.monotonic()
                if ping_timeout <= 0:
                    raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
            reply = self._invoke(self._stub.Ping, pb.PingRequest(), timeout=ping_timeout)
            self._ensure_open()
            if reply.server_version != _EXPECTED_SERVER_VERSION:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"unsupported control server protocol version {reply.server_version!r}; "
                    f"expected {_EXPECTED_SERVER_VERSION!r}",
                )
            if reply.vehicle_sil != __version__:
                raise ControlError(grpc.StatusCode.FAILED_PRECONDITION,
                                   f"the control server is vehicle-sil {reply.vehicle_sil}; this vehicle_sil_control is "
                                   f"{__version__}: use the vehicle_sil_control of the same release as the launcher")
            server_run = reply.run or ""
            if server_run and not _is_valid_run_id(server_run):
                if check_run:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"control server returned invalid PingReply.run {server_run!r}: "
                        "expected 1..128 printable ASCII characters without spaces",
                        reason="invalid-run",
                    )
                # Diagnostic ping/current_run never pin an invalid run ID or mark _checked=True.
                return
            if self._explicit_run is not None:
                if server_run != self._explicit_run:
                    if check_run:
                        detail = (
                            f"the call is for the run '{self._explicit_run}', but the control server "
                            f"belongs to run '{server_run}'"
                            if server_run
                            else f"the call is for the run '{self._explicit_run}', but the control server "
                            "belongs to no run (empty PingReply.run)"
                        )
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            detail,
                            reason=REASON_RUN_CHANGED,
                        )
                    # Diagnostic ping/current_run are allowed on another run, without marking _checked=True.
                    return
            elif not server_run:
                if check_run:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"the control server at {self._address} belongs to no run (empty PingReply.run), "
                        "so a client cannot be bound to one",
                        reason="run-missing",
                    )
                # Diagnostic ping/current_run on an empty-run server never mark _checked=True.
                return
            with self._acquire_defs_lock(lock_deadline, label="release check"):
                if self.run is None:
                    self.run = server_run
                self._server_features = frozenset(getattr(reply, "features", ()))
                self._checked = True
            self._ensure_open()
            if lock_deadline is not None and _time_mod.monotonic() >= lock_deadline:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
        finally:
            self._check_lock.release()

    def _prepare_startup(
        self,
        *,
        deadline: float,
        timeout_label: float,
        require_initial_hold: bool,
        check_run_ended: Optional[Callable[[], Optional[str]]] = None,
        register_cancel: Optional[Callable[[Callable[[], None]], Callable[[], None]]] = None,
    ) -> None:
        """Complete startup readiness synchronization over 1 Ping + 1 short-lived Watch within `deadline`."""
        def _remaining_budget(stage: str) -> Optional[float]:
            if math.isinf(deadline):
                return None
            left = deadline - _time_mod.monotonic()
            if left <= 0:
                raise ControlError(
                    grpc.StatusCode.DEADLINE_EXCEEDED,
                    f"startup preparation timed out during {stage} within {timeout_label} s",
                )
            return left

        def _ensure_run_active() -> None:
            if check_run_ended is None:
                return
            ended_reason = check_run_ended()
            if ended_reason is not None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"startup preparation failed: {ended_reason}",
                    reason="not-running",
                )

        self._ensure_open()
        _ensure_run_active()
        ping_budget = _remaining_budget("ping")
        self._check_release(timeout=ping_budget, check_run=True)
        _ensure_run_active()

        watch_timeout = _remaining_budget("watch")
        request = pb.WatchRequest(
            peers=[],
            values=False,
            events=False,
            operations=False,
            capacity=0,
            time=True,
            simulation=True,
            availability=False,
            start_catalog=True,
        )
        stream = self._invoke(self._stub.Watch, request, timeout=watch_timeout)
        unregister = register_cancel(stream.cancel) if register_cancel is not None else (lambda: None)

        initial_done = False
        catalog: Optional[Dict[str, int]] = None
        latest_peers: Dict[str, Peer] = {}
        latest_peer_errors: Dict[str, Optional[str]] = {}
        highest_conn: Dict[str, int] = {}
        disconnected_conn: Dict[str, int] = {}
        removed_at_conn: Dict[str, int] = {}
        removed_without_peer: set[str] = set()
        latest_time: Optional[TimeState] = None
        seen_holding = False

        def _validate_catalog_peers() -> Optional[Dict[str, Peer]]:
            if catalog is None:
                return None
            matched: Dict[str, Peer] = {}
            for name, expected_conn in catalog.items():
                seen_max = highest_conn.get(name, 0)
                if seen_max > expected_conn:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: expected peer {name!r} advanced to connection "
                        f"{seen_max} (expected {expected_conn})",
                        reason="connection-changed",
                    )
                if disconnected_conn.get(name, 0) >= expected_conn:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: expected peer {name!r} disconnected "
                        f"(connection {disconnected_conn[name]}, expected {expected_conn})",
                        reason="peer-disconnected",
                    )
                if removed_at_conn.get(name, -1) >= expected_conn or (
                    initial_done and name in removed_without_peer
                ):
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: expected peer {name!r} was removed",
                        reason="peer-removed",
                    )
                p = latest_peers.get(name)
                if p is None:
                    continue
                if seen_max >= expected_conn and p.connection_id < expected_conn:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: expected peer {name!r} regressed from connection "
                        f"{expected_conn} to has_agent={p.has_agent}, connection_id={p.connection_id}",
                        reason="connection-changed",
                    )
                if not p.has_agent and p.connection_id == 0:
                    continue
                if p.connection_id <= 0:
                    zero_err = (
                        latest_peer_errors.get(name)
                        or f"peer {name!r} has non-positive connection_id={p.connection_id}"
                    )
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: invalid peer definition: {zero_err}",
                        reason="invalid-peer",
                    )
                if p.connection_id < expected_conn:
                    continue
                err = latest_peer_errors.get(name)
                if err is not None:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: invalid peer definition: {err}",
                        reason="invalid-peer",
                    )
                matched[name] = p
            if len(matched) == len(catalog):
                return matched
            return None

        def _check_time_state(t: TimeState) -> None:
            nonlocal seen_holding
            if t.ended:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "startup preparation failed: simulation has already ended",
                    reason="not-running",
                )
            if require_initial_hold:
                if t.running:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        "startup preparation failed: initial hold was already released (simulation is running)",
                        reason="initial-hold-released",
                    )
                if t.now > SimTime(0):
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: initial hold was already released (simulation time is {t.now})",
                        reason="initial-hold-released",
                    )
                if t.time_epoch > 0 and not t.holding:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"startup preparation failed: initial hold was already released (time_epoch={t.time_epoch})",
                        reason="initial-hold-released",
                    )
                if seen_holding and not t.holding:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        "startup preparation failed: initial hold ended before startup synchronization completed",
                        reason="initial-hold-released",
                    )
                if t.available and t.holding and t.paused and not t.running and not t.ended and t.now == SimTime(0):
                    seen_holding = True

        def _holding_ready() -> bool:
            if not require_initial_hold:
                return True
            return (
                latest_time is not None
                and latest_time.available
                and latest_time.holding
                and latest_time.paused
                and not latest_time.running
                and not latest_time.ended
                and latest_time.now == SimTime(0)
            )

        ready_peers: Optional[Dict[str, Peer]] = None
        try:
            for u in stream:
                _ensure_run_active()
                kind = u.WhichOneof("kind")
                if kind == "initial":
                    parsed = _parse_start_catalog(u.initial)
                    if catalog is not None:
                        if parsed != catalog:
                            raise ControlError(
                                grpc.StatusCode.FAILED_PRECONDITION,
                                "startup preparation failed: received conflicting second StartCatalog",
                                reason="conflicting-start-catalog",
                            )
                    else:
                        catalog = parsed
                elif kind == "peer":
                    raw_p = u.peer
                    peer = _peer(raw_p)
                    if not peer.participant:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            "startup preparation failed: PeerInfo has empty participant name",
                            reason="invalid-peer",
                        )
                    latest_peers[peer.participant] = peer
                    if peer.has_agent and peer.connection_id > 0:
                        removed_without_peer.discard(peer.participant)
                    if peer.has_agent or peer.connection_id > 0:
                        latest_peer_errors[peer.participant] = _validate_peer_definition(raw_p, peer)
                    else:
                        latest_peer_errors[peer.participant] = None
                    if peer.connection_id > highest_conn.get(peer.participant, 0):
                        highest_conn[peer.participant] = peer.connection_id
                    if peer.connection_id > 0 and not peer.connected:
                        disconnected_conn[peer.participant] = max(
                            disconnected_conn.get(peer.participant, 0),
                            peer.connection_id,
                        )
                elif kind == "removed_peer":
                    name = u.removed_peer
                    latest_peers.pop(name, None)
                    latest_peer_errors.pop(name, None)
                    seen_conn = highest_conn.get(name, 0)
                    removed_at_conn[name] = max(removed_at_conn.get(name, -1), seen_conn)
                    if seen_conn == 0:
                        removed_without_peer.add(name)
                    if catalog is not None and name in catalog and (
                        seen_conn == 0 or seen_conn >= catalog[name]
                    ):
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"startup preparation failed: expected peer {name!r} was removed",
                            reason="peer-removed",
                        )
                elif kind == "time":
                    latest_time = _time(u.time)
                    _check_time_state(latest_time)
                elif kind == "simulation":
                    sim = _simulation(u.simulation)
                    if sim.failed_participant:
                        detail = sim.failure_reason or sim.failed_state or "failed"
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"startup preparation failed: participant {sim.failed_participant!r} failed ({detail})",
                            reason="participant-failed",
                        )
                    if sim.ended:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            "startup preparation failed: simulation has already ended",
                            reason="not-running",
                        )
                elif kind == "initial_done":
                    if u.initial_done:
                        initial_done = True

                matched = _validate_catalog_peers()
                if initial_done and matched is not None and _holding_ready():
                    _ensure_run_active()
                    ready_peers = matched
                    break
        except grpc.RpcError as e:
            if self._closed:
                raise ControlError(
                    grpc.StatusCode.CANCELLED,
                    "control client is closed",
                    reason="closed",
                ) from None
            _ensure_run_active()
            raise _error(e, run=self.run) from None
        except ValueError as e:
            if self._closed or "closed channel" in str(e).lower():
                raise ControlError(
                    grpc.StatusCode.CANCELLED,
                    "control client is closed",
                    reason="closed",
                ) from None
            raise
        finally:
            unregister()
            stream.cancel()

        self._ensure_open()
        if ready_peers is None:
            _ensure_run_active()
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                "startup preparation failed: watch stream ended before startup readiness was confirmed",
                reason="stream-ended",
            )

        assert catalog is not None
        bound_defs: Dict[str, _BoundPeerDefinition] = {}
        frozen_peers: Dict[str, Peer] = {}
        for name, peer in ready_peers.items():
            bdef = _make_bound_definition_from_peer(peer)
            bound_defs[name] = bdef
            frozen_peers[name] = bdef.peer
        self._ensure_open()
        if not math.isinf(deadline) and _time_mod.monotonic() >= deadline:
            raise ControlError(
                grpc.StatusCode.DEADLINE_EXCEEDED,
                f"control startup preparation timed out after {timeout_label} s",
            )
        with self._defs_lock:
            self._ensure_open()
            self._prepared_peers = MappingProxyType(frozen_peers)
            self._start_catalog = MappingProxyType(dict(catalog))
            self._bound_peers.update(bound_defs)
            self._all_peers_discovered = True
            for name in bound_defs:
                self._checked_no_agent.discard(name)

    def _call(self, method, request, timeout: Optional[float] = None, *, check_run: bool = True):
        parsed_timeout = _validate_optional_timeout(timeout)
        eff_timeout = self._timeout if parsed_timeout is None else parsed_timeout
        deadline = (_time_mod.monotonic() + eff_timeout) if eff_timeout is not None else None
        raw_method = getattr(method, "_method", None)
        if isinstance(raw_method, bytes):
            label = raw_method.decode("utf-8", errors="ignore").rsplit("/", 1)[-1] or "rpc"
        elif isinstance(raw_method, str):
            label = raw_method.rsplit("/", 1)[-1] or "rpc"
        else:
            label = "rpc"
        self._ensure_open()
        self._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=check_run)
        rem = self._prepare_rpc(deadline=deadline, label=label)
        reply = self._invoke(method, request, timeout=rem)
        self._ensure_open()
        _remaining_from_deadline(deadline, label=label)
        return reply

    def _check_not_invalidated_locked(self, peers: Optional[Sequence[str]]) -> None:
        """Raise if any requested peer (or any bound/invalidated peer when `peers is None`) is invalidated.
        Caller MUST hold `self._defs_lock`."""
        if peers is None:
            for entry in self._bound_peers.values():
                if isinstance(entry, _InvalidatedPeer):
                    raise entry.to_error()
        else:
            for name in peers:
                entry = self._bound_peers.get(name)
                if isinstance(entry, _InvalidatedPeer):
                    raise entry.to_error()

    def _check_write_targets_connected_locked(self, peers: Sequence[str]) -> None:
        """Raise if any target peer is already bound as disconnected (`connected=False`).
        Caller MUST hold `self._defs_lock`."""
        for name in peers:
            entry = self._bound_peers.get(name)
            if isinstance(entry, _BoundPeerDefinition) and not entry.peer.connected:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"target peer {name!r} is disconnected (connection_id={entry.connection_id}, "
                    f"incarnation={entry.incarnation!r})",
                    reason="peer-disconnected",
                )
            if isinstance(entry, _PendingPeerGeneration) and not entry.connected:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"target peer {name!r} is disconnected (connection_id={entry.connection_id}, "
                    f"incarnation={entry.incarnation!r})",
                    reason="peer-disconnected",
                )

    def _advance_invalidation_locked(
        self,
        name: str,
        existing: _InvalidatedPeer,
        *,
        observed_connection_id: int = 0,
        observed_incarnation: str = "",
        observed_disconnected: bool = False,
    ) -> _InvalidatedPeer:
        """Monotonically advance an existing `_InvalidatedPeer`'s observed watermark.
        Caller MUST hold `self._defs_lock` and have checked `self._ensure_open()`."""
        if observed_connection_id > existing.observed_connection_id:
            updated = dataclasses.replace(
                existing,
                observed_connection_id=observed_connection_id,
                observed_incarnation=observed_incarnation,
                observed_disconnected=observed_disconnected,
                observed_conflict=False,
            )
            self._bound_peers[name] = updated
            return updated
        if observed_connection_id > 0 and observed_connection_id == existing.observed_connection_id:
            new_conflict = existing.observed_conflict
            new_inc = existing.observed_incarnation
            new_disc = existing.observed_disconnected or observed_disconnected
            if observed_incarnation:
                if existing.observed_incarnation and existing.observed_incarnation != observed_incarnation:
                    new_conflict = True
                elif not existing.observed_incarnation:
                    new_inc = observed_incarnation
            if (
                new_conflict != existing.observed_conflict
                or new_inc != existing.observed_incarnation
                or new_disc != existing.observed_disconnected
            ):
                updated = dataclasses.replace(
                    existing,
                    observed_conflict=new_conflict,
                    observed_incarnation=new_inc,
                    observed_disconnected=new_disc,
                )
                self._bound_peers[name] = updated
                return updated
        return existing

    def _mark_peer_id_disconnected_locked(
        self,
        name: str,
        *,
        connection_id: int,
        incarnation: str,
    ) -> None:
        """Monotonically record `connected=False` for `(name, connection_id, incarnation)`.
        Supports bound, pending, invalidated, and not-yet-bound entries without rolling back newer generations.
        Forward generation drift on a bound or pending entry persistently invalidates `name` with
        `observed_disconnected=True`.
        Caller MUST hold `self._defs_lock` and have checked `self._ensure_open()`."""
        prev_stopped = self._stopped_peer_generations.get(name)
        if prev_stopped is None or connection_id > prev_stopped[0]:
            self._stopped_peer_generations[name] = (connection_id, incarnation)
        elif connection_id == prev_stopped[0] and not prev_stopped[1] and incarnation:
            self._stopped_peer_generations[name] = (connection_id, incarnation)
        self._checked_no_agent.discard(name)

        existing = self._bound_peers.get(name)
        if isinstance(existing, (_BoundPeerDefinition, _PendingPeerGeneration)):
            if connection_id > existing.connection_id:
                self._bound_peers[name] = _InvalidatedPeer(
                    reason="connection-changed",
                    message=_conn_drift_message(name, existing.connection_id, connection_id),
                    observed_connection_id=connection_id,
                    observed_incarnation=incarnation,
                    observed_disconnected=True,
                    observed_conflict=False,
                )
            elif connection_id == existing.connection_id and existing.incarnation != incarnation:
                self._bound_peers[name] = _InvalidatedPeer(
                    reason="incarnation-changed",
                    message=_inc_drift_message(name, existing.incarnation, incarnation),
                    observed_connection_id=connection_id,
                    observed_incarnation=incarnation,
                    observed_disconnected=True,
                    observed_conflict=True,
                )
            elif connection_id == existing.connection_id and existing.incarnation == incarnation:
                if isinstance(existing, _BoundPeerDefinition) and existing.peer.connected:
                    self._bound_peers[name] = dataclasses.replace(
                        existing,
                        peer=dataclasses.replace(existing.peer, connected=False),
                    )
                elif isinstance(existing, _PendingPeerGeneration) and existing.connected:
                    self._bound_peers[name] = dataclasses.replace(existing, connected=False)
        elif isinstance(existing, _InvalidatedPeer) and connection_id >= existing.observed_connection_id:
            self._advance_invalidation_locked(
                name,
                existing,
                observed_connection_id=connection_id,
                observed_incarnation=incarnation,
                observed_disconnected=True,
            )

    def _mark_bound_peer_disconnected_locked(self, name: str, expected: _BoundPeerDefinition) -> None:
        """Monotonically record `connected=False` for `name` if still bound to `expected`.
        Caller MUST hold `self._defs_lock` and have checked `self._ensure_open()`."""
        self._mark_peer_id_disconnected_locked(
            name,
            connection_id=expected.connection_id,
            incarnation=expected.incarnation,
        )

    def _mark_bound_peer_disconnected(self, name: str, expected: _BoundPeerDefinition) -> None:
        """Monotonically record `connected=False` for `name` if still bound to `expected`."""
        with self._defs_lock:
            self._ensure_open()
            self._mark_bound_peer_disconnected_locked(name, expected)

    def _apply_peer_observation_locked(
        self,
        name: str,
        *,
        observed_connection_id: int,
        observed_incarnation: str = "",
        observed_disconnected: bool = False,
    ) -> Optional[ControlError]:
        """Monotonically apply an observed `(connection_id, incarnation, disconnected)` to an
        existing `_BoundPeerDefinition`, `_PendingPeerGeneration`, or `_InvalidatedPeer`.

        Forward `connection_id` or same-connection incarnation conflict persistently promotes a
        bound/pending entry to `_InvalidatedPeer`; same-connection disconnect monotonically marks
        it disconnected; older observations (`observed_connection_id < existing.connection_id`)
        never poison a healthy forward binding.
        Caller MUST hold `self._defs_lock` and have checked `self._ensure_open()`."""
        existing = self._bound_peers.get(name)
        if isinstance(existing, _InvalidatedPeer):
            updated = self._advance_invalidation_locked(
                name,
                existing,
                observed_connection_id=observed_connection_id,
                observed_incarnation=observed_incarnation,
                observed_disconnected=observed_disconnected,
            )
            return updated.to_error()
        if not isinstance(existing, (_BoundPeerDefinition, _PendingPeerGeneration)):
            return None
        if observed_connection_id <= 0 or observed_connection_id < existing.connection_id:
            return None
        if observed_connection_id > existing.connection_id:
            inv = _InvalidatedPeer(
                reason="connection-changed",
                message=_conn_drift_message(name, existing.connection_id, observed_connection_id),
                observed_connection_id=observed_connection_id,
                observed_incarnation=observed_incarnation,
                observed_disconnected=observed_disconnected,
                observed_conflict=False,
            )
            self._bound_peers[name] = inv
            self._checked_no_agent.discard(name)
            return inv.to_error()
        if observed_incarnation and observed_incarnation != existing.incarnation:
            inv = _InvalidatedPeer(
                reason="incarnation-changed",
                message=_inc_drift_message(name, existing.incarnation, observed_incarnation),
                observed_connection_id=existing.connection_id,
                observed_incarnation=observed_incarnation,
                observed_disconnected=observed_disconnected,
                observed_conflict=True,
            )
            self._bound_peers[name] = inv
            self._checked_no_agent.discard(name)
            return inv.to_error()
        if observed_disconnected:
            self._mark_peer_id_disconnected_locked(
                name,
                connection_id=existing.connection_id,
                incarnation=existing.incarnation,
            )
        return None

    def _invalidate_peer_if_bound_locked(
        self,
        name: str,
        expected: _BoundPeerDefinition,
        *,
        reason: str,
        message: str,
        observed_connection_id: int = 0,
        observed_incarnation: str = "",
        observed_disconnected: bool = False,
    ) -> ControlError:
        """Persistently invalidate `name` in `_bound_peers` if still bound to `expected`,
        monotonically advance an existing `_InvalidatedPeer`, or apply a forward/conflicting/
        disconnect observation to a concurrent `_BoundPeerDefinition` / `_PendingPeerGeneration`
        without letting older observations poison a newer healthy binding.
        Caller MUST hold `self._defs_lock` and have checked `self._ensure_open()`."""
        existing = self._bound_peers.get(name)
        if existing is expected or (
            isinstance(existing, _BoundPeerDefinition)
            and existing.connection_id == expected.connection_id
            and existing.incarnation == expected.incarnation
        ):
            obs_id = max(expected.connection_id, observed_connection_id)
            obs_inc = observed_incarnation if observed_connection_id > expected.connection_id else ""
            obs_disc = observed_disconnected if observed_connection_id > expected.connection_id else False
            inv = _InvalidatedPeer(
                reason=reason,
                message=message,
                observed_connection_id=obs_id,
                observed_incarnation=obs_inc,
                observed_disconnected=obs_disc,
                observed_conflict=(reason != "connection-changed"),
            )
            self._bound_peers[name] = inv
            self._checked_no_agent.discard(name)
            return inv.to_error()
        err = self._apply_peer_observation_locked(
            name,
            observed_connection_id=observed_connection_id,
            observed_incarnation=observed_incarnation,
            observed_disconnected=observed_disconnected,
        )
        if err is not None:
            return err
        return ControlError(grpc.StatusCode.FAILED_PRECONDITION, message, reason=reason)

    def _invalidate_peer_if_bound(
        self,
        name: str,
        expected: _BoundPeerDefinition,
        *,
        reason: str,
        message: str,
        observed_connection_id: int = 0,
        observed_incarnation: str = "",
        observed_disconnected: bool = False,
    ) -> ControlError:
        """Persistently invalidate `name` in `_bound_peers` if still bound to `expected`."""
        with self._defs_lock:
            self._ensure_open()
            return self._invalidate_peer_if_bound_locked(
                name,
                expected,
                reason=reason,
                message=message,
                observed_connection_id=observed_connection_id,
                observed_incarnation=observed_incarnation,
                observed_disconnected=observed_disconnected,
            )

    def _publish_bound_definitions(
        self,
        candidates: Mapping[str, _BoundPeerDefinition],
        *,
        target_peers: Optional[frozenset[str]] = None,
        invalidated_observations: Mapping[str, Tuple[int, str, bool]] = MappingProxyType({}),
        no_agent_rows: Sequence[str] = (),
        no_agent_names: Sequence[str] = (),
        mark_all_discovered: bool = False,
        deadline: Optional[float] = None,
        label: str = "bind",
    ) -> None:
        """Atomically validate and publish immutable peer definitions under minimal in-memory lock."""
        with self._acquire_defs_lock(deadline, label=label):
            for name, (obs_conn, obs_inc, obs_disc) in invalidated_observations.items():
                self._apply_peer_observation_locked(
                    name,
                    observed_connection_id=obs_conn,
                    observed_incarnation=obs_inc,
                    observed_disconnected=obs_disc,
                )

            first_error: Optional[ControlError] = None
            promotions: Dict[str, _BoundPeerDefinition] = {}
            clamped_first_binds: Dict[str, _BoundPeerDefinition] = {}
            for name, cand in candidates.items():
                existing = self._bound_peers.get(name)
                if existing is None:
                    stopped = self._stopped_peer_generations.get(name)
                    if stopped is not None:
                        if cand.connection_id < stopped[0]:
                            if first_error is None:
                                first_error = ControlError(
                                    grpc.StatusCode.FAILED_PRECONDITION,
                                    _conn_drift_message(name, stopped[0], cand.connection_id),
                                    reason="connection-changed",
                                )
                            continue
                        if cand.connection_id == stopped[0]:
                            if stopped[1] and cand.incarnation != stopped[1]:
                                if first_error is None:
                                    first_error = ControlError(
                                        grpc.StatusCode.FAILED_PRECONDITION,
                                        _inc_drift_message(name, stopped[1], cand.incarnation),
                                        reason="incarnation-changed",
                                    )
                                continue
                            if cand.peer.connected:
                                clamped_first_binds[name] = dataclasses.replace(
                                    cand,
                                    peer=dataclasses.replace(cand.peer, connected=False),
                                )
                    continue
                if isinstance(existing, _InvalidatedPeer):
                    updated = self._advance_invalidation_locked(
                        name,
                        existing,
                        observed_connection_id=cand.connection_id,
                        observed_incarnation=cand.incarnation,
                        observed_disconnected=(not cand.peer.connected),
                    )
                    if first_error is None and (target_peers is None or name in target_peers):
                        first_error = updated.to_error()
                    continue
                if cand.connection_id > existing.connection_id:
                    inv = _InvalidatedPeer(
                        reason="connection-changed",
                        message=_conn_drift_message(name, existing.connection_id, cand.connection_id),
                        observed_connection_id=cand.connection_id,
                        observed_incarnation=cand.incarnation,
                        observed_disconnected=(not cand.peer.connected),
                        observed_conflict=False,
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
                if cand.connection_id < existing.connection_id:
                    # Stale late-arriving ListPeers (older connection_id):
                    # fail ONLY this stale caller without poisoning the newer healthy binding.
                    if first_error is None:
                        first_error = ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            _conn_drift_message(name, existing.connection_id, cand.connection_id),
                            reason="connection-changed",
                        )
                    continue
                if existing.incarnation != cand.incarnation:
                    inv = _InvalidatedPeer(
                        reason="incarnation-changed",
                        message=_inc_drift_message(name, existing.incarnation, cand.incarnation),
                        observed_connection_id=existing.connection_id,
                        observed_conflict=True,
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
                if isinstance(existing, _PendingPeerGeneration):
                    promotions[name] = dataclasses.replace(
                        cand,
                        claimed_by_start=True,
                        peer=(
                            dataclasses.replace(cand.peer, connected=False)
                            if (not existing.connected and cand.peer.connected)
                            else cand.peer
                        ),
                    )
                    continue
                if existing.schema != cand.schema:
                    inv = _InvalidatedPeer(
                        reason="schema-changed",
                        message=(
                            f"peer {name!r} schema changed within the same generation "
                            f"(incarnation={existing.incarnation!r}, connection_id={existing.connection_id})"
                        ),
                        observed_connection_id=existing.connection_id,
                        observed_conflict=True,
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
                merged = _merge_bound_peer_monotonically(
                    existing,
                    connected=cand.peer.connected,
                    first_step=cand.peer.first_step,
                    first_step_origin=cand.peer.first_step_origin,
                )
                if merged is not existing:
                    self._bound_peers[name] = merged
            for name in no_agent_rows:
                existing = self._bound_peers.get(name)
                if existing is None:
                    continue
                if isinstance(existing, _InvalidatedPeer):
                    if first_error is None:
                        first_error = existing.to_error()
                    continue
                # ListPeers returned has_agent=False / connection_id=0 for an already-bound peer:
                # fail ONLY this caller without poisoning a healthy concurrent binding.
                if first_error is None:
                    first_error = ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"bound peer {name!r} lost its agent definition within the same run",
                        reason="connection-changed",
                    )
            if first_error is not None:
                raise first_error
            for name, promoted in promotions.items():
                self._bound_peers[name] = promoted
                self._checked_no_agent.discard(name)
            for name, cand in candidates.items():
                if name not in self._bound_peers:
                    self._bound_peers[name] = clamped_first_binds.get(name, cand)
                self._checked_no_agent.discard(name)
            for name in no_agent_names:
                if name not in self._bound_peers:
                    self._checked_no_agent.add(name)
            if mark_all_discovered:
                self._all_peers_discovered = True

    def _resolve_and_bind_peers(
        self,
        target_peers: Optional[Sequence[str]],
        *,
        deadline: Optional[float],
        label: str,
        scope_to_targets: bool = False,
    ) -> set[str]:
        """Resolve and bind full `PeerInfo` via one `ListPeers` RPC (outside `_defs_lock`).

        Returns the set of participant names present in `ListPeersReply`. When `scope_to_targets`
        is True (used by explicit A6 calls), publication and invalidation checks are scoped strictly
        to `target_peers` so unrelated peer faults never poison explicit target resolution.
        """
        rem = _remaining_from_deadline(deadline, label=label)
        reply = self._invoke(self._stub.ListPeers, pb.ListPeersRequest(), timeout=rem)
        self._ensure_open()
        with self._acquire_defs_lock(deadline, label=label):
            existing_names = frozenset(self._bound_peers.keys())
            invalidated_names = frozenset(
                k for k, v in self._bound_peers.items() if isinstance(v, _InvalidatedPeer)
            )

        target_set = set(target_peers) if target_peers is not None else None
        seen_names: set[str] = set()
        candidates: Dict[str, _BoundPeerDefinition] = {}
        invalidated_observations: Dict[str, Tuple[int, str, bool]] = {}
        no_agent_rows: List[str] = []
        no_agent_found: List[str] = []

        for raw_p in reply.peers:
            name = raw_p.participant
            if not name:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "ListPeers returned a PeerInfo with an empty participant name",
                    reason="invalid-peer",
                )
            if name in seen_names:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"ListPeers returned duplicate participant {name!r}",
                    reason="invalid-peer",
                )
            seen_names.add(name)
            if scope_to_targets and target_set is not None and name not in target_set:
                continue
            has_agent_evidence = bool(raw_p.has_agent) or int(getattr(raw_p, "connection_id", 0)) != 0
            if name in invalidated_names:
                if has_agent_evidence:
                    obs_conn = int(getattr(raw_p, "connection_id", 0))
                    if obs_conn > 0:
                        obs_inc = str(getattr(raw_p, "incarnation", "") or "")
                        obs_disc = not bool(getattr(raw_p, "connected", False))
                        invalidated_observations[name] = (obs_conn, obs_inc, obs_disc)
                if target_set is None or name in target_set:
                    no_agent_rows.append(name)
            elif name in existing_names:
                if not has_agent_evidence:
                    no_agent_rows.append(name)
                else:
                    candidates[name] = _make_bound_definition(raw_p)
            elif target_set is None or name in target_set:
                if has_agent_evidence:
                    candidates[name] = _make_bound_definition(raw_p)
                else:
                    no_agent_rows.append(name)
                    no_agent_found.append(name)

        if target_set is not None:
            for name in target_set:
                if name not in candidates and name not in existing_names and name not in no_agent_found:
                    no_agent_found.append(name)

        self._publish_bound_definitions(
            candidates,
            target_peers=(frozenset(target_set) if target_set is not None else None),
            invalidated_observations=invalidated_observations,
            no_agent_rows=no_agent_rows,
            no_agent_names=no_agent_found,
            mark_all_discovered=(target_peers is None),
            deadline=deadline,
            label=label,
        )
        return seen_names

    def ping(self, text: str = "") -> str:
        """Ping the server (echoing `text`) and return its `server_version` string."""
        return self._call(self._stub.Ping, pb.PingRequest(text=text), check_run=False).server_version

    def current_run(self) -> str:
        """The ID of the run the server belongs to now (PingReply.run; "" if none). Not refused for
        a Control bound to another run: compare it with `run` to see whether this Control still
        reaches its run."""
        return self._call(self._stub.Ping, pb.PingRequest(), check_run=False).run

    def peers(self) -> List[Peer]:
        """The peers. If the server could not read the simulation's participants, it warns
        (ControlWarning) and the list has their last known states."""
        reply = self._call(self._stub.ListPeers, pb.ListPeersRequest())
        if reply.simulation_error:
            _warn_every_time(f"ListPeers: {reply.simulation_error}")
        return [_peer(p) for p in reply.peers]

    def peer(self, name: str) -> Peer:
        """Return the `Peer` named `name`, or raise `ControlError` (`NOT_FOUND`)."""
        for p in self.peers():
            if p.participant == name:
                return p
        raise ControlError(grpc.StatusCode.NOT_FOUND, f"no peer {name}")

    def _check_peer_handle_runs(self, handles: Mapping[str, PeerHandle]) -> None:
        """Verify every `PeerHandle` in `handles` belongs to `self.run` once `self.run` is known."""
        if self.run is None:
            return
        for peer_key, handle in handles.items():
            if handle.run != self.run:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"PeerHandle for peer {peer_key!r} belongs to run {handle.run!r}, "
                    f"but this Control is bound to run {self.run!r}",
                    reason=REASON_RUN_CHANGED,
                )

    def _require_peer_control_feature(self) -> None:
        """Require `_PEER_CONTROL_FEATURE` in `PingReply.features` before sending `StartPeer`/`StopPeer`."""
        if _PEER_CONTROL_FEATURE not in self._server_features:
            raise ControlError(
                grpc.StatusCode.UNIMPLEMENTED,
                f"control server does not advertise required feature {_PEER_CONTROL_FEATURE!r} "
                "(individual peer start/stop is not supported by this server)",
                reason="unsupported-server",
            )

    def _peer_handle_from_binding_locked(self, valid_peer: str) -> Optional[PeerHandle]:
        """Build a `PeerHandle` from `_bound_peers[valid_peer]` if bound/pending, raise if invalidated/disconnected."""
        assert self.run is not None
        entry = self._bound_peers.get(valid_peer)
        if isinstance(entry, _InvalidatedPeer):
            raise entry.to_error()
        if isinstance(entry, _BoundPeerDefinition):
            connected = entry.peer.connected
        elif isinstance(entry, _PendingPeerGeneration):
            connected = entry.connected
        else:
            return None
        if connected:
            return PeerHandle(
                run=self.run,
                peer=valid_peer,
                connection_id=entry.connection_id,
                incarnation=entry.incarnation,
                _control=self,
            )
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"peer {valid_peer!r} is disconnected (connection_id={entry.connection_id}, "
            f"incarnation={entry.incarnation!r})",
            reason="peer-disconnected",
        )

    def peer_handle(self, peer: str, *, timeout: Optional[float] = None) -> PeerHandle:
        """Return a target-bound `PeerHandle` for the currently live peer `peer` in this run.

        Reuses an existing bound or pending peer generation with zero extra RPCs; otherwise resolves
        once via `ListPeers`. Raises `ControlError` (`NOT_FOUND` if absent, `FAILED_PRECONDITION`
        with `reason="peer-disconnected"` if disconnected or without an agent).
        """
        valid_peer = _validate_wire_single_line_name(peer, label="peer")
        parsed_timeout = _validate_optional_timeout(timeout)
        eff_timeout = self._timeout if parsed_timeout is None else parsed_timeout
        deadline = (_time_mod.monotonic() + eff_timeout) if eff_timeout is not None else None

        self._ensure_open()
        self._check_release(timeout=_remaining_from_deadline(deadline, label="peer_handle"), check_run=True)
        assert self.run is not None

        with self._acquire_defs_lock(deadline, label="peer_handle"):
            _remaining_from_deadline(deadline, label="peer_handle")
            handle = self._peer_handle_from_binding_locked(valid_peer)
            if handle is not None:
                return handle

        listed = self._resolve_and_bind_peers(
            [valid_peer],
            deadline=deadline,
            label="peer_handle",
            scope_to_targets=True,
        )
        if valid_peer not in listed:
            self._ensure_open()
            _remaining_from_deadline(deadline, label="peer_handle")
            raise ControlError(grpc.StatusCode.NOT_FOUND, f"no peer {valid_peer}")

        with self._acquire_defs_lock(deadline, label="peer_handle"):
            _remaining_from_deadline(deadline, label="peer_handle")
            handle = self._peer_handle_from_binding_locked(valid_peer)
            if handle is not None:
                return handle
        raise ControlError(
            grpc.StatusCode.FAILED_PRECONDITION,
            f"peer {valid_peer!r} has no connected agent in this run",
            reason="peer-disconnected",
        )

    def start_peer(
        self,
        peer: str,
        *,
        initial_inputs: Optional[Mapping[str, Number]] = None,
        timeout: Optional[float] = None,
    ) -> PeerHandle:
        """Start an individual peer mid-run via `StartPeer` and return its target-bound `PeerHandle`.

        Sends one `StartPeer` RPC (never auto-retrying on timeout or transport error) and records
        the returned `(connection_id, incarnation)` atomically without issuing an extra `ListPeers`.
        """
        valid_peer = _validate_wire_single_line_name(peer, label="peer")
        validated_inputs = _validate_initial_inputs(initial_inputs)
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget

        self._ensure_open()
        self._check_release(timeout=_remaining_from_deadline(deadline, label="start_peer"), check_run=True)
        self._require_peer_control_feature()
        assert self.run is not None

        with self._acquire_defs_lock(deadline, label="start_peer"):
            pre_entry = self._bound_peers.get(valid_peer)
            if isinstance(pre_entry, (_BoundPeerDefinition, _PendingPeerGeneration)):
                pre_max_conn = pre_entry.connection_id
            elif isinstance(pre_entry, _InvalidatedPeer):
                pre_max_conn = pre_entry.observed_connection_id
            else:
                pre_max_conn = 0
            stopped_pre = self._stopped_peer_generations.get(valid_peer)
            if stopped_pre is not None and stopped_pre[0] > pre_max_conn:
                pre_max_conn = stopped_pre[0]

        rem = self._prepare_rpc(deadline=deadline, label="start_peer")
        assert rem is not None
        wait_ms = _deadline_wait_ms(rem, label="start_peer")
        req = pb.StartPeerRequest(
            peer=valid_peer,
            initial_inputs=[
                pb.PeerInput(name=key, value=_to_value(val))
                for key, val in validated_inputs
            ],
            timeout_ms=wait_ms,
        )
        try:
            reply = self._invoke(self._stub.StartPeer, req, timeout=rem)
        except ControlError as err:
            base_msg = _control_error_message(err)
            hint = (
                f"hint: StartPeer is never retried automatically; the ECU may already have "
                f"transmitted externally before completion or on failure/timeout, and already-sent "
                f"frames cannot be undone. Check target run ({self.run!r}), peer {valid_peer!r} "
                f"name/generation/state (e.g. peers()), cleanup status, and external bus reception "
                f"or behavior before acting again."
            )
            msg = f"{base_msg}\n{hint}" if base_msg else hint
            raise ControlError(err.code, msg, reason=err.reason) from err
        self._ensure_open()

        if reply.peer != valid_peer:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"StartPeer reply peer {reply.peer!r} does not match requested peer {valid_peer!r}",
                reason="invalid-peer",
            )
        raw_conn = reply.connection_id
        if isinstance(raw_conn, bool) or not isinstance(raw_conn, int) or not (1 <= raw_conn <= _UINT64_MAX):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"StartPeer reply for {valid_peer!r} returned invalid connection_id {raw_conn!r}",
                reason="invalid-peer",
            )
        conn_id = int(raw_conn)
        try:
            incarnation = _validate_wire_incarnation(reply.incarnation, label="StartPeerReply.incarnation")
        except (TypeError, ValueError) as exc:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"StartPeer reply for {valid_peer!r} returned invalid incarnation: {exc}",
                reason="invalid-peer",
            ) from None

        with self._defs_lock:
            self._ensure_open()
            if conn_id <= pre_max_conn:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"StartPeer reply for {valid_peer!r} returned non-advancing connection_id "
                    f"{conn_id} (already known at {pre_max_conn} before StartPeer)",
                    reason="invalid-peer",
                )
            stopped_now = self._stopped_peer_generations.get(valid_peer)
            if stopped_now is not None:
                if stopped_now[0] > conn_id:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned stale connection_id "
                        f"{conn_id} (already stopped generation {stopped_now[0]})",
                        reason="invalid-peer",
                    )
                if stopped_now[0] == conn_id and stopped_now[1] and stopped_now[1] != incarnation:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned incarnation {incarnation!r} "
                        f"conflicting with stopped incarnation {stopped_now[1]!r} "
                        f"for connection_id {conn_id}",
                        reason="invalid-peer",
                    )
            existing = self._bound_peers.get(valid_peer)
            if isinstance(existing, _PendingPeerGeneration):
                if existing.connection_id >= conn_id:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned non-advancing connection_id "
                        f"{conn_id} (already pending at {existing.connection_id})",
                        reason="invalid-peer",
                    )
            elif isinstance(existing, _BoundPeerDefinition):
                if existing.connection_id > conn_id:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned stale connection_id "
                        f"{conn_id} (already bound to {existing.connection_id})",
                        reason="invalid-peer",
                    )
                if existing.connection_id == conn_id:
                    if existing.claimed_by_start:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"StartPeer reply for {valid_peer!r} returned duplicate connection_id "
                            f"{conn_id} already claimed by an earlier start_peer()",
                            reason="invalid-peer",
                        )
                    if existing.incarnation != incarnation:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"StartPeer reply for {valid_peer!r} returned incarnation {incarnation!r} "
                            f"conflicting with bound incarnation {existing.incarnation!r} "
                            f"for connection_id {conn_id}",
                            reason="invalid-peer",
                        )
                    # A concurrent reader observed and first-bound this generation while our
                    # StartPeer RPC was in flight (conn_id > pre_max_conn). Claim it in place
                    # without downgrading schema or rolling back any concurrent disconnect.
                    stopped_same = (
                        stopped_now is not None
                        and stopped_now[0] == conn_id
                        and (not stopped_now[1] or stopped_now[1] == incarnation)
                    )
                    updated_peer = (
                        dataclasses.replace(existing.peer, connected=False)
                        if (stopped_same and existing.peer.connected)
                        else existing.peer
                    )
                    self._bound_peers[valid_peer] = dataclasses.replace(
                        existing,
                        peer=updated_peer,
                        claimed_by_start=True,
                    )
                    self._checked_no_agent.discard(valid_peer)
                    return PeerHandle(
                        run=self.run,
                        peer=valid_peer,
                        connection_id=conn_id,
                        incarnation=incarnation,
                        _control=self,
                    )
            elif isinstance(existing, _InvalidatedPeer):
                if existing.observed_connection_id > conn_id or (
                    existing.observed_conflict
                    and existing.observed_connection_id >= conn_id
                ):
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned stale connection_id "
                        f"{conn_id} (already observed {existing.observed_connection_id})",
                        reason="invalid-peer",
                    )
                if (
                    existing.observed_connection_id == conn_id
                    and existing.observed_incarnation
                    and existing.observed_incarnation != incarnation
                ):
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"StartPeer reply for {valid_peer!r} returned incarnation {incarnation!r} "
                        f"conflicting with observed incarnation {existing.observed_incarnation!r} "
                        f"for connection_id {conn_id}",
                        reason="invalid-peer",
                    )
            already_disconnected = (
                (
                    isinstance(existing, _InvalidatedPeer)
                    and existing.observed_connection_id == conn_id
                    and existing.observed_disconnected
                )
                or (
                    stopped_now is not None
                    and stopped_now[0] == conn_id
                    and (not stopped_now[1] or stopped_now[1] == incarnation)
                )
            )
            self._bound_peers[valid_peer] = _PendingPeerGeneration(
                peer=valid_peer,
                connection_id=conn_id,
                incarnation=incarnation,
                connected=(not already_disconnected),
            )
            self._checked_no_agent.discard(valid_peer)

        return PeerHandle(
            run=self.run,
            peer=valid_peer,
            connection_id=conn_id,
            incarnation=incarnation,
            _control=self,
        )

    def stop_peer(
        self,
        target: PeerHandle,
        *,
        timeout: Optional[float] = None,
    ) -> StopPeerResult:
        """Stop the exact peer generation identified by `target` (`PeerHandle`) via one `StopPeer` RPC.

        Requires a `PeerHandle` belonging to this `Control`'s run (never accepts a bare peer name,
        and never auto-retries on timeout or transport error).
        """
        if not isinstance(target, PeerHandle):
            raise TypeError(f"target must be a PeerHandle, got {type(target).__name__}")
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget

        self._ensure_open()
        if self.run is not None and target.run != self.run:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"stop_peer target for {target.peer!r} belongs to run {target.run!r}, "
                f"but this Control is bound to run {self.run!r}",
                reason=REASON_RUN_CHANGED,
            )
        self._check_release(timeout=_remaining_from_deadline(deadline, label="stop_peer"), check_run=True)
        assert self.run is not None
        if target.run != self.run:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"stop_peer target for {target.peer!r} belongs to run {target.run!r}, "
                f"but this Control is bound to run {self.run!r}",
                reason=REASON_RUN_CHANGED,
            )
        self._require_peer_control_feature()

        rem = self._prepare_rpc(deadline=deadline, label="stop_peer")
        assert rem is not None
        wait_ms = _deadline_wait_ms(rem, label="stop_peer")
        req = pb.StopPeerRequest(
            target=pb.WriteTarget(
                peer=target.peer,
                incarnation=target.incarnation,
                connection_id=target.connection_id,
            ),
            timeout_ms=wait_ms,
        )
        reply = self._invoke(self._stub.StopPeer, req, timeout=rem)
        self._ensure_open()

        raw_conn = reply.connection_id
        if isinstance(raw_conn, bool) or not isinstance(raw_conn, int):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"StopPeer reply for {target.peer!r} returned invalid connection_id {raw_conn!r}",
                reason="invalid-peer",
            )
        reply_conn_id = int(raw_conn)
        if (
            reply.peer != target.peer
            or reply_conn_id != target.connection_id
            or reply.incarnation != target.incarnation
        ):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"StopPeer reply ({reply.peer!r}, conn={reply_conn_id}, inc={reply.incarnation!r}) "
                f"does not match target ({target.peer!r}, conn={target.connection_id}, inc={target.incarnation!r})",
                reason="invalid-peer",
            )

        with self._defs_lock:
            self._ensure_open()
            self._mark_peer_id_disconnected_locked(
                target.peer,
                connection_id=target.connection_id,
                incarnation=target.incarnation,
            )

        return StopPeerResult(
            run=self.run,
            peer=reply.peer,
            connection_id=reply_conn_id,
            incarnation=reply.incarnation,
            forced=bool(reply.forced),
        )

    def values(self, peer: str, builtin: bool = True) -> Optional[Values]:
        """The peer's latest sample, by variable name (None if there is none yet).
        With `builtin=False`, returns only application-declared variables (`not v.builtin`)."""
        if not isinstance(peer, str):
            raise TypeError(f"peer must be a str, got {type(peer).__name__}")
        if not peer:
            raise ValueError("peer name must not be empty")
        if not isinstance(builtin, bool):
            raise TypeError(f"builtin must be a bool, got {type(builtin).__name__}")
        self._ensure_open()
        deadline = (_time_mod.monotonic() + self._timeout) if self._timeout is not None else None
        self._check_release(timeout=_remaining_from_deadline(deadline, label="values"), check_run=True)

        with self._defs_lock:
            self._ensure_open()
            entry = self._bound_peers.get(peer)
            if isinstance(entry, _InvalidatedPeer):
                raise entry.to_error()
            bound: Optional[_BoundPeerDefinition] = (
                entry if isinstance(entry, _BoundPeerDefinition) else None
            )
        if bound is None:
            listed = self._resolve_and_bind_peers([peer], deadline=deadline, label="values")
            if peer not in listed:
                self._ensure_open()
                _remaining_from_deadline(deadline, label="values")
                raise ControlError(grpc.StatusCode.NOT_FOUND, f"no peer {peer}")
            with self._defs_lock:
                self._ensure_open()
                entry = self._bound_peers.get(peer)
                if isinstance(entry, _InvalidatedPeer):
                    raise entry.to_error()
                bound = entry if isinstance(entry, _BoundPeerDefinition) else None

        reply = self._invoke(
            self._stub.GetValues,
            pb.GetValuesRequest(peer=peer),
            timeout=_remaining_from_deadline(deadline, label="values"),
        )
        self._ensure_open()
        obs_conn_id = int(getattr(reply, "connection_id", 0))
        if not reply.has_values:
            if bound is not None:
                if obs_conn_id > bound.connection_id:
                    raise self._invalidate_peer_if_bound(
                        peer,
                        bound,
                        reason="connection-changed",
                        message=_conn_drift_message(peer, bound.connection_id, obs_conn_id),
                        observed_connection_id=obs_conn_id,
                        observed_incarnation=reply.incarnation,
                    )
                if 0 < obs_conn_id < bound.connection_id:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"stale GetValues reply for peer {peer!r}: observed connection_id={obs_conn_id} "
                        f"< bound connection_id={bound.connection_id}",
                        reason="stale-connection",
                    )
                if reply.incarnation and reply.incarnation != bound.incarnation:
                    raise self._invalidate_peer_if_bound(
                        peer,
                        bound,
                        reason="incarnation-changed",
                        message=_inc_drift_message(peer, bound.incarnation, reply.incarnation),
                        observed_connection_id=bound.connection_id,
                    )
            with self._defs_lock:
                self._ensure_open()
                self._check_not_invalidated_locked((peer,))
            _remaining_from_deadline(deadline, label="values")
            return None
        if bound is None:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"GetValues returned values for unbound peer {peer!r}",
                reason="unbound-peer",
            )
        if obs_conn_id > bound.connection_id:
            raise self._invalidate_peer_if_bound(
                peer,
                bound,
                reason="connection-changed",
                message=_conn_drift_message(peer, bound.connection_id, obs_conn_id),
                observed_connection_id=obs_conn_id,
                observed_incarnation=reply.incarnation,
            )
        if 0 < obs_conn_id < bound.connection_id:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"stale GetValues reply for peer {peer!r}: observed connection_id={obs_conn_id} "
                f"< bound connection_id={bound.connection_id}",
                reason="stale-connection",
            )
        if reply.incarnation != bound.incarnation:
            raise self._invalidate_peer_if_bound(
                peer,
                bound,
                reason="incarnation-changed",
                message=_inc_drift_message(peer, bound.incarnation, reply.incarnation),
                observed_connection_id=bound.connection_id,
            )
        if not reply.HasField("snapshot"):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"GetValues returned has_values=True without a snapshot for peer {peer!r}",
                reason="invalid-snapshot",
            )
        decoded = _decode_bound_values(
            bound,
            reply.snapshot.time_ns,
            reply.snapshot.sequence,
            reply.snapshot.values,
            builtin=builtin,
        )
        with self._defs_lock:
            self._ensure_open()
            self._check_not_invalidated_locked((peer,))
        _remaining_from_deadline(deadline, label="values")
        return decoded

    def _observe_snapshot(
        self,
        expected_peers: List[str],
        *,
        builtin: bool,
        settle: bool,
        stable_stop: bool,
        deadline: Optional[float],
        label: str,
        scope_to_targets: bool,
        require_connection_id: bool,
        readonly: bool,
        check_release: bool = True,
        expected_stop: Optional[TimeState] = None,
    ) -> Snapshot:
        """Shared absolute-deadline observation path backing `snapshot()`, `sample()`, `step_until()`, and `wait_until()`."""
        expected_peer_set = set(expected_peers)
        explicit = len(expected_peers) > 0

        self._ensure_open()
        if check_release:
            self._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)

        # Bind missing or pending definitions strictly BEFORE GetSnapshot so steady-state reads issue 0 ListPeers.
        with self._acquire_defs_lock(deadline, label=label):
            self._check_not_invalidated_locked(expected_peers if explicit else None)
            if explicit:
                missing_pre = [
                    name
                    for name in expected_peers
                    if (
                        (name not in self._bound_peers and name not in self._checked_no_agent)
                        or isinstance(self._bound_peers.get(name), _PendingPeerGeneration)
                    )
                ]
                need_all_pre = False
            else:
                missing_pre = []
                need_all_pre = (
                    not self._all_peers_discovered
                    or any(isinstance(v, _PendingPeerGeneration) for v in self._bound_peers.values())
                )

        if explicit and missing_pre:
            self._resolve_and_bind_peers(
                missing_pre,
                deadline=deadline,
                label=label,
                scope_to_targets=scope_to_targets,
            )
        elif need_all_pre:
            self._resolve_and_bind_peers(None, deadline=deadline, label=label, scope_to_targets=False)

        reply = None
        bound_snapshot: Dict[str, _BoundPeerDefinition] = {}
        seen_peers: set[str] = set()
        for attempt in range(2):
            with self._acquire_defs_lock(deadline, label=label):
                self._check_not_invalidated_locked(expected_peers if explicit else None)
                bound_snapshot = {
                    k: v
                    for k, v in self._bound_peers.items()
                    if isinstance(v, _BoundPeerDefinition)
                }

            rem = _remaining_from_deadline(deadline, label=label)
            if settle:
                if rem is None:
                    settle_timeout_ms = _deadline_wait_ms(_DEFAULT_WAIT_TIMEOUT_S, label=label)
                elif require_connection_id:
                    settle_timeout_ms = _deadline_wait_ms(rem, label=label)
                else:
                    settle_timeout_ms = min(_UINT32_MAX, max(1, int(math.ceil(rem * 1000.0))))
            else:
                settle_timeout_ms = 0
            req_kwargs: Dict[str, Any] = {
                "peers": expected_peers,
                "settle_timeout_ms": settle_timeout_ms,
            }
            if stable_stop:
                req_kwargs["stable_stop"] = True
            reply = self._invoke(
                self._stub.GetSnapshot,
                pb.GetSnapshotRequest(**req_kwargs),
                timeout=rem,
            )
            self._ensure_open()

            # Validate peer names & explicit target set against the pre-send `bound_snapshot`.
            seen_peers = set()
            unbound_agents: List[str] = []
            for v in reply.values:
                if not v.peer:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        "GetSnapshot returned an entry with an empty peer name",
                        reason="invalid-snapshot",
                    )
                if v.peer in seen_peers:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"GetSnapshot returned duplicate peer {v.peer!r}",
                        reason="invalid-snapshot",
                    )
                seen_peers.add(v.peer)
                obs_conn_id = int(getattr(v, "connection_id", 0))
                has_agent_evidence = (
                    bool(v.connected)
                    or bool(v.incarnation)
                    or obs_conn_id > 0
                    or v.HasField("snapshot")
                    or len(v.availability) > 0
                )
                if has_agent_evidence and v.peer not in bound_snapshot:
                    unbound_agents.append(v.peer)

            if explicit and seen_peers != expected_peer_set:
                missing_rep = [p for p in expected_peers if p not in seen_peers]
                extra_rep = [p for p in seen_peers if p not in expected_peer_set]
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot target peer mismatch (missing={missing_rep!r}, unexpected={extra_rep!r})",
                    reason="invalid-snapshot",
                )

            if not unbound_agents:
                break
            if attempt == 1:
                self._ensure_open()
                _remaining_from_deadline(deadline, label=label)
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot returned unbound agent peer(s): {', '.join(repr(p) for p in unbound_agents)}",
                    reason="unbound-peer",
                )
            # Never decode pre-fetched values using post-hoc definitions: discard this reply.
            # If another thread already bound all `unbound_agents`, reuse those definitions directly
            # on attempt 1 (0 extra ListPeers); otherwise resolve via ListPeers first.
            with self._acquire_defs_lock(deadline, label=label):
                self._check_not_invalidated_locked(expected_peers if explicit else None)
                still_missing = [
                    p
                    for p in unbound_agents
                    if not isinstance(self._bound_peers.get(p), _BoundPeerDefinition)
                ]
            if still_missing:
                resolve_targets = [p for p in expected_peers if p not in bound_snapshot] if explicit else None
                self._resolve_and_bind_peers(
                    resolve_targets,
                    deadline=deadline,
                    label=label,
                    scope_to_targets=scope_to_targets,
                )
                with self._acquire_defs_lock(deadline, label=label):
                    self._check_not_invalidated_locked(expected_peers if explicit else None)
                    still_unbound = [
                        p
                        for p in unbound_agents
                        if not isinstance(self._bound_peers.get(p), _BoundPeerDefinition)
                    ]
                if still_unbound:
                    self._ensure_open()
                    _remaining_from_deadline(deadline, label=label)
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"GetSnapshot returned unbound peer(s) missing valid PeerInfo in ListPeers: "
                        f"{', '.join(repr(p) for p in still_unbound)}",
                        reason="unbound-peer",
                    )

        assert reply is not None
        obs_time = _time(reply.time)
        if expected_stop is not None:
            foreign_err = _verify_post_step_snapshot_time(expected_stop, obs_time)
            if foreign_err is not None:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"{label}() post-step snapshot does not match verified stop "
                    f"(run={self.run!r}, expected now={expected_stop.now} epoch={expected_stop.time_epoch}): {foreign_err}",
                    reason="foreign-stop",
                )
        if reply.settled and not reply.consistent:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                "GetSnapshot returned settled=True with consistent=False",
                reason="invalid-snapshot",
            )
        if reply.consistent and not (reply.time.available and reply.time.paused and not reply.time.ended):
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"GetSnapshot returned consistent=True with invalid time state "
                f"(available={reply.time.available}, paused={reply.time.paused}, ended={reply.time.ended})",
                reason="invalid-snapshot",
            )

        values: Dict[str, Values] = {}
        peer_snapshots: Dict[str, PeerSnapshot] = {}
        newly_disconnected: List[Tuple[str, _BoundPeerDefinition]] = []
        gen_invalidations: List[Tuple[str, _BoundPeerDefinition, str, str, int, str, bool]] = []
        call_only_errors: List[ControlError] = []

        for v in reply.values:
            if reply.settled and not v.settled:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot returned settled=True while peer {v.peer!r} has settled=False",
                    reason="invalid-snapshot",
                )
            if not v.connected:
                if v.HasField("snapshot"):
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"peer {v.peer!r} is disconnected but GetSnapshot included a sample snapshot",
                        reason="invalid-snapshot",
                    )
                if len(v.availability) > 0:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"peer {v.peer!r} is disconnected but GetSnapshot included availability states",
                        reason="invalid-snapshot",
                    )
            elif (
                v.HasField("snapshot")
                and reply.consistent
                and v.virtual_time
                and v.snapshot.time_ns > reply.time.now_ns
            ):
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot returned consistent=True with future virtual-time sample for peer {v.peer!r} "
                    f"(sample_ns={v.snapshot.time_ns} > now_ns={reply.time.now_ns})",
                    reason="invalid-snapshot",
                )

            obs_conn_id = int(getattr(v, "connection_id", 0))
            bound = bound_snapshot.get(v.peer)
            if bound is not None and (v.connected or v.incarnation or obs_conn_id > 0):
                if obs_conn_id > bound.connection_id:
                    gen_invalidations.append((
                        v.peer,
                        bound,
                        "connection-changed",
                        _conn_drift_message(v.peer, bound.connection_id, obs_conn_id),
                        obs_conn_id,
                        v.incarnation,
                        not v.connected,
                    ))
                    continue
                if 0 < obs_conn_id < bound.connection_id:
                    call_only_errors.append(
                        ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"stale GetSnapshot row for peer {v.peer!r}: observed connection_id={obs_conn_id} "
                            f"< bound connection_id={bound.connection_id}",
                            reason="stale-connection",
                        )
                    )
                    continue
                if v.incarnation != bound.incarnation:
                    gen_invalidations.append((
                        v.peer,
                        bound,
                        "incarnation-changed",
                        _inc_drift_message(v.peer, bound.incarnation, v.incarnation),
                        bound.connection_id,
                        "",
                        False,
                    ))
                    continue
                if require_connection_id and obs_conn_id <= 0 and (v.connected or not obs_time.ended):
                    call_only_errors.append(
                        ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"peer {v.peer!r} GetSnapshot row is missing positive PeerValues.connection_id "
                            f"(got {obs_conn_id})",
                            reason="missing-id",
                        )
                    )
                    continue

            if not v.connected:
                matched_bound = bound is not None and bool(v.incarnation) and v.incarnation == bound.incarnation
                if matched_bound and bound is not None and bound.peer.connected:
                    newly_disconnected.append((v.peer, bound))
                peer_snapshots[v.peer] = PeerSnapshot(
                    peer=v.peer,
                    incarnation=v.incarnation,
                    connected=False,
                    virtual_time=bool(v.virtual_time),
                    values=None,
                    settled=bool(v.settled),
                    availability=MappingProxyType({}) if readonly else {},
                    connection_id=bound.connection_id if matched_bound else 0,
                    _schema_names=bound.schema_names if matched_bound else frozenset(),
                )
                continue

            assert bound is not None
            peer_avail = _decode_bound_availability(bound, v.availability, builtin=builtin, readonly=readonly)
            peer_vals: Optional[Values] = None
            if v.HasField("snapshot"):
                peer_vals = _decode_bound_values(
                    bound,
                    v.snapshot.time_ns,
                    v.snapshot.sequence,
                    v.snapshot.values,
                    builtin=builtin,
                    readonly=readonly,
                )
                values[v.peer] = peer_vals

            peer_snapshots[v.peer] = PeerSnapshot(
                peer=v.peer,
                incarnation=v.incarnation,
                connected=True,
                virtual_time=bool(v.virtual_time),
                values=peer_vals,
                settled=bool(v.settled),
                availability=peer_avail,
                connection_id=bound.connection_id,
                _schema_names=bound.schema_names,
            )

        first_gen_error: Optional[ControlError] = None
        with self._acquire_defs_lock(deadline, label=label):
            for (
                peer_name,
                expected_bound,
                inv_reason,
                inv_message,
                inv_obs_conn,
                inv_obs_inc,
                inv_obs_disc,
            ) in gen_invalidations:
                err = self._invalidate_peer_if_bound_locked(
                    peer_name,
                    expected_bound,
                    reason=inv_reason,
                    message=inv_message,
                    observed_connection_id=inv_obs_conn,
                    observed_incarnation=inv_obs_inc,
                    observed_disconnected=inv_obs_disc,
                )
                if first_gen_error is None:
                    first_gen_error = err

            for peer_name, expected_bound in newly_disconnected:
                self._mark_bound_peer_disconnected_locked(peer_name, expected_bound)

            if first_gen_error is None:
                self._check_not_invalidated_locked(tuple(seen_peers) if explicit else None)

        if first_gen_error is not None:
            raise first_gen_error
        if call_only_errors:
            raise call_only_errors[0]
        self._ensure_open()
        _remaining_from_deadline(deadline, label=label)

        return Snapshot(
            obs_time,
            MappingProxyType(values) if readonly else values,
            bool(reply.consistent),
            bool(reply.settled),
            MappingProxyType(peer_snapshots) if readonly else peer_snapshots,
            run=self.run,
        )

    def snapshot(
        self,
        peers: Sequence[str] = (),
        builtin: bool = True,
        *,
        settle: bool = False,
        timeout: Optional[float] = None,
    ) -> Snapshot:
        """The time state and the latest values of `peers` (empty: every peer with an agent), read
        by the server in one go: see Snapshot for what holds between the time and the values.
        After `sim.step(...)`, `sim.run_until(...)`, or `sim.pause()`, `consistent` says that the values are those of the time the
        simulation stands still at, and `settled` says that every connected virtual-time peer with
        a sample scheduled at `time.now` has already delivered it. Pass `settle=True` to wait
        deterministically on the server (bounded by `timeout`, default 30 s) for scheduled samples
        at `time.now` before replying. With `builtin=False`, each peer's `Values` and
        `PeerSnapshot.availability` include only application-declared variables (`not v.builtin`),
        after validating all raw wire values and availability entries against the full bound schema."""
        if isinstance(peers, (str, bytes, bytearray, memoryview)):
            raise TypeError("peers is a sequence of names, not one name: pass [name]")
        if not isinstance(builtin, bool):
            raise TypeError(f"builtin must be a bool, got {type(builtin).__name__}")
        if not isinstance(settle, bool):
            raise TypeError(f"settle must be a bool, got {type(settle).__name__}")
        raw_peers = list(peers)
        for p_name in raw_peers:
            if not isinstance(p_name, str):
                raise TypeError(f"peer names must be str, got {type(p_name).__name__}")
            if not p_name:
                raise ValueError("peer name must not be empty")
        expected_peers = list(dict.fromkeys(raw_peers))

        budget = _validate_optional_timeout(timeout)
        effective_budget: Optional[float] = budget if budget is not None else (30.0 if settle else self._timeout)
        deadline = (_time_mod.monotonic() + effective_budget) if effective_budget is not None else None
        return self._observe_snapshot(
            expected_peers,
            builtin=builtin,
            settle=settle,
            stable_stop=False,
            deadline=deadline,
            label="snapshot",
            scope_to_targets=False,
            require_connection_id=False,
            readonly=False,
        )

    def sample(
        self,
        peer: str,
        *,
        at: SimTime,
        timeout: Optional[float] = None,
    ) -> Sample:
        """Read one verified sample of `peer` at the current real pause `at` (no stepping or rounding).

        Issues one strict `GetSnapshot(peers=[peer], settle=True, stable_stop=True)` on a prepared
        `Control` under a single wall-clock deadline (default 30 s). Requires a live settled pause
        (not initial hold), `stop.now == at == values.time`, positive `sequence`, and positive
        `connection_id`. Returns a frozen, read-only `Sample` with `time_epoch: int`.
        """
        if not isinstance(peer, str):
            raise TypeError(f"peer must be a str, got {type(peer).__name__}")
        if not peer:
            raise ValueError("peer name must not be empty")
        at_t = require_sim_time(at, name="at")
        assert at_t is not None
        if at_t.ns < 0:
            raise ValueError(f"at must be non-negative, got {at_t}")
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget

        snap = self._observe_snapshot(
            [peer],
            builtin=True,
            settle=True,
            stable_stop=True,
            deadline=deadline,
            label="sample",
            scope_to_targets=True,
            require_connection_id=True,
            readonly=True,
        )
        t = snap.time
        if not t.available:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) requires time control, which this server does not provide "
                f"(run={snap.run!r})",
                reason="not-available",
            )
        if t.ended:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) cannot read because the simulation has ended (run={snap.run!r})",
                reason="not-running",
            )
        if t.holding:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) refused during initial hold (no step 0 executed yet; "
                f"run={snap.run!r}, epoch={t.time_epoch})",
                reason="wrong-stop",
            )
        if not _is_settled_paused(t):
            reason = "not-paused" if t.running else "not-running"
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) requires a paused simulation "
                f"(run={snap.run!r}, running={t.running}, paused={t.paused}, now={t.now})",
                reason=reason,
            )
        if not snap.consistent or not snap.settled:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) requires a consistent and settled stop observation "
                f"(run={snap.run!r}, now={t.now}, epoch={t.time_epoch}, consistent={snap.consistent}, settled={snap.settled})",
                reason="wrong-stop",
            )
        if t.now != at_t:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) stop time mismatch: stopped at {t.now} "
                f"(run={snap.run!r}, epoch={t.time_epoch})",
                reason="wrong-stop",
            )
        ps = snap.peers.get(peer)
        if ps is None or not ps.connected:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) target peer is not connected (run={snap.run!r}, now={t.now})",
                reason="peer-disconnected",
            )
        if not ps.virtual_time:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) target peer does not run on virtual time (run={snap.run!r})",
                reason="not-virtual",
            )
        if ps.connection_id <= 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) target peer is missing positive connection_id (run={snap.run!r})",
                reason="missing-id",
            )
        vals = ps.values
        if vals is None:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) target peer has no sample at stop {t.now} "
                f"(run={snap.run!r}, epoch={t.time_epoch})",
                reason="missing-sample",
            )
        if vals.time != at_t:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) sample time mismatch: observed sample at {vals.time} "
                f"while stopped at {t.now} (run={snap.run!r}, epoch={t.time_epoch}, sequence={vals.sequence})",
                reason="wrong-sample-time",
            )
        if vals.sequence <= 0:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) observed non-positive sequence={vals.sequence} "
                f"(run={snap.run!r}, epoch={t.time_epoch})",
                reason="invalid-sequence",
            )
        if not snap.run:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"sample({peer!r}, at={at_t}) missing bound run ID",
                reason="run-missing",
            )
        self._prepare_rpc(deadline=deadline, label="sample", check_peers=(peer,))
        return Sample(
            run=snap.run,
            peer=peer,
            incarnation=ps.incarnation,
            connection_id=ps.connection_id,
            sequence=vals.sequence,
            time=vals.time,
            values=vals.values,
            time_epoch=t.time_epoch,
        )

    def _execute_time_command(
        self,
        *,
        kind: Literal["step", "run_until", "pause", "pause_at"],
        amount: Optional[SimTime],
        deadline: float,
        label: str,
    ) -> TimeState:
        """Execute `GetTime -> plan -> (Step|RunUntil|Pause) -> WaitPaused -> verify_stop` under one deadline."""
        self._ensure_open()
        self._check_release(timeout=_remaining_from_deadline(deadline, label=label), check_run=True)
        rem = self._prepare_rpc(deadline=deadline, label=label)
        start = _time(self._invoke(self._stub.GetTime, pb.GetTimeRequest(), timeout=rem))
        try:
            if kind == "step":
                assert amount is not None
                plan = _plan_step(start, amount, composite=False)
            elif kind == "run_until":
                assert amount is not None
                plan = _plan_run_until(start, amount, composite=False)
            elif kind == "pause_at":
                assert amount is not None
                plan = _plan_pause_at(start, amount)
            else:
                plan = _plan_pause(start)
        except TimePlanError as err:
            raise ControlError(_time_plan_error_code(err.reason), err.message, reason=err.reason) from None

        rem = self._prepare_rpc(deadline=deadline, label=label)
        if kind == "step":
            assert amount is not None
            raw_acc = self._invoke(self._stub.Step, pb.StepRequest(duration_ns=amount.ns), timeout=rem)
        elif kind == "run_until":
            assert amount is not None
            raw_acc = self._invoke(self._stub.RunUntil, pb.RunUntilRequest(at_ns=amount.ns), timeout=rem)
        elif kind == "pause_at":
            assert amount is not None
            raw_acc = self._invoke(self._stub.Pause, pb.PauseRequest(at_ns=amount.ns), timeout=rem)
        else:
            raw_acc = self._invoke(self._stub.Pause, pb.PauseRequest(), timeout=rem)
        accepted = _time(raw_acc)

        rem = self._prepare_rpc(deadline=deadline, label=label)
        assert rem is not None
        wait_ms = _deadline_wait_ms(rem, label=label)
        raw_stop = self._invoke(
            self._stub.WaitPaused,
            pb.WaitPausedRequest(timeout_ms=wait_ms),
            timeout=rem,
        )
        stopped = _time(raw_stop)
        stop_err = _verify_stop(plan, accepted, stopped)
        if stop_err is not None:
            raise ControlError(grpc.StatusCode.FAILED_PRECONDITION, stop_err, reason="stop-unverified")
        self._ensure_open()
        _remaining_from_deadline(deadline, label=label)
        return stopped

    def _pause_at_and_wait(self, at: SimTime, *, timeout: Optional[float] = None) -> TimeState:
        """Execute CLI `pause --at-ms T --wait` under one absolute deadline without auto-resuming."""
        at_t = require_sim_time(at, name="at")
        _validate_until_target(at_t)
        budget = _validate_wait_timeout(timeout)
        return self._execute_time_command(
            kind="pause_at",
            amount=at_t,
            deadline=_time_mod.monotonic() + budget,
            label="pause",
        )

    def _require_bound_write_feature(self) -> None:
        """Require `BOUND_WRITE_FEATURE` in `PingReply.features` before transmitting any write RPC."""
        if BOUND_WRITE_FEATURE not in self._server_features:
            raise ControlError(
                grpc.StatusCode.UNIMPLEMENTED,
                f"control server does not advertise required feature {BOUND_WRITE_FEATURE!r} "
                "(target-bound writes are not supported by this server)",
                reason="unsupported-server",
            )

    def _submit_write_request_with_reply(
        self,
        request: Any,
        *,
        deadline: Optional[float],
        check_peers: Optional[Sequence[str]] = None,
        check_connected: bool = True,
    ) -> WriteReceipt:
        """Verify connection/run and submit one pre-built `pb.WriteRequest` via `WriteBound`, returning `WriteReceipt`."""
        try:
            self._prepare_rpc(
                deadline=deadline,
                label="write",
                check_peers=check_peers,
                check_connected=check_connected,
            )
            self._check_release(timeout=_remaining_from_deadline(deadline, label="write"), check_run=True)
            self._require_bound_write_feature()
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage="preflight",
                outcome="not-sent",
                code=err.code,
                reason=err.reason,
            ) from err

        try:
            reply = self._invoke_for_mutation(
                self._stub.WriteBound,
                request,
                deadline=deadline,
                label="write",
                check_peers=check_peers,
                check_connected=check_connected,
            )
        except _PreSendControlError as pre:
            raise WriteError(
                _control_error_message(pre.error),
                stage="preflight",
                outcome="not-sent",
                code=pre.error.code,
                reason=pre.error.reason,
            ) from pre.error
        except ControlError as err:
            if err.code == grpc.StatusCode.UNIMPLEMENTED:
                raise WriteError(
                    _control_error_message(err)
                    or "control server does not implement WriteBound (target-bound writes are not supported)",
                    stage="preflight",
                    outcome="not-sent",
                    code=grpc.StatusCode.UNIMPLEMENTED,
                    reason="unsupported-server",
                ) from err
            outcome: WriteOutcome = "refused" if err.code in _REFUSAL_CODES else "unknown"
            raise WriteError(
                _control_error_message(err),
                stage="submit",
                outcome=outcome,
                code=err.code,
                reason=err.reason,
            ) from err

        seq = int(reply.seq)
        if seq <= 0:
            raise WriteError(
                f"server returned invalid operation seq {seq}",
                stage="submit",
                outcome="unknown",
                seq=None,
                code=grpc.StatusCode.INTERNAL,
                reason="invalid-seq",
            )
        accepted_at: Optional[SimTime] = None
        if reply.HasField("accepted_at_ns"):
            accepted_at_ns = int(reply.accepted_at_ns)
            if accepted_at_ns < 0:
                raise WriteError(
                    f"WriteReply for seq {seq} returned negative accepted_at_ns {accepted_at_ns}",
                    stage="submit",
                    outcome="unknown",
                    seq=seq,
                    operation=None,
                    code=grpc.StatusCode.FAILED_PRECONDITION,
                    reason="inconsistent-operation",
                )
            accepted_at = SimTime(accepted_at_ns)
        intake_op: Optional[Operation] = None
        if reply.HasField("operation"):
            raw_op = reply.operation
            intake_op = _operation(raw_op)
            peer_write_counts = _peer_write_counts_from_request(request)
            intake_err = _verify_intake_operation(
                raw_op,
                intake_op,
                expected_seq=seq,
                sent_request=request,
                peer_write_counts=peer_write_counts,
            )
            if intake_err is not None:
                raise WriteError(
                    f"inconsistent WriteReply.operation for seq {seq}: {intake_err}",
                    stage="submit",
                    outcome="unknown",
                    seq=seq,
                    operation=None,
                    code=grpc.StatusCode.FAILED_PRECONDITION,
                    reason="inconsistent-operation",
                )
        try:
            self._prepare_rpc(deadline=deadline, label="write", check_peers=check_peers)
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage="submit",
                outcome="unknown",
                seq=seq,
                operation=intake_op,
                code=err.code,
                reason=err.reason,
            ) from err
        return WriteReceipt(seq=seq, accepted_at=accepted_at, operation=intake_op)

    def _submit_write_request(
        self,
        request: Any,
        *,
        deadline: Optional[float],
        check_peers: Optional[Sequence[str]] = None,
        check_connected: bool = True,
    ) -> int:
        """Verify connection/run and submit one pre-built `pb.WriteRequest` via `WriteBound`, returning positive `seq`."""
        return self._submit_write_request_with_reply(
            request,
            deadline=deadline,
            check_peers=check_peers,
            check_connected=check_connected,
        ).seq

    def _wait_write_operation(
        self,
        seq: int,
        sent_request: Any,
        *,
        peer_write_counts: Mapping[str, int],
        stage: Literal["queued", "done"],
        deadline: float,
        check_peers: Optional[Sequence[str]],
        last_op: Optional[Operation],
        prev_applied: Optional[Mapping[str, Target]] = None,
        applied_window: Optional[AppliedTimeWindow] = None,
    ) -> Operation:
        """Wait for `seq` at `stage` (`"queued"` or `"done"`), verifying exact request & target invariants."""
        pb_until = pb.WAIT_FOR_QUEUED if stage == "queued" else pb.WAIT_FOR_DONE
        label = f"write({stage}, seq={seq})"
        try:
            rem = self._prepare_rpc(deadline=deadline, label=label, check_peers=check_peers)
            assert rem is not None
            wait_ms = _deadline_wait_ms(rem, label=label)
            raw = self._invoke(
                self._stub.WaitOperation,
                pb.WaitOperationRequest(seq=seq, until=pb_until, timeout_ms=wait_ms),
                timeout=rem,
            )
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage=stage,
                outcome="unknown",
                seq=seq,
                operation=last_op,
                code=err.code,
                reason=err.reason,
            ) from err

        op = _operation(raw)
        check = _verify_write_operation(
            raw,
            op,
            expected_seq=seq,
            sent_request=sent_request,
            peer_write_counts=peer_write_counts,
            stage=stage,
            prev_applied=prev_applied,
            applied_window=applied_window,
        )
        # Only preserve `op` as evidence when seq AND request match our own operation.
        known_op = op if check.own_operation else last_op
        if not check.ok:
            if check.outcome == "reported":
                raise WriteError(
                    stage=stage,
                    outcome="reported",
                    seq=seq,
                    operation=known_op,
                    failed=check.failed_targets,
                    reason=check.reason,
                )
            raise WriteError(
                check.message or f"write operation {seq} failed verification at {stage}",
                stage=stage,
                outcome="unknown",
                seq=seq,
                operation=known_op,
                reason=check.reason,
            )
        try:
            self._prepare_rpc(deadline=deadline, label=label, check_peers=check_peers)
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage=stage,
                outcome="unknown",
                seq=seq,
                operation=known_op,
                code=err.code,
                reason=err.reason,
            ) from err
        return op

    def _lookup_explicit_target_schedules(
        self,
        lookup_targets: Mapping[str, Tuple[str, int]],
        *,
        deadline: Optional[float],
        label: str,
    ) -> Dict[str, PeerScheduleInfo]:
        """Fetch live `PeerInfo` once via `ListPeers` (outside `_defs_lock`) for explicit composite-write
        targets whose local schedule/first_step is missing or undetermined.

        Matches strictly on exact `(incarnation, connection_id)` so a newer server generation's
        `first_step`/`step` is never applied to a stale old handle, disconnected old handles pass
        through to atomic server `INVALID` rejection, and unrelated/unbound `_bound_peers` entries
        are never silently bound or invalidated.
        """
        rem = _remaining_from_deadline(deadline, label=label)
        reply = self._invoke(self._stub.ListPeers, pb.ListPeersRequest(), timeout=rem)
        self._ensure_open()

        seen_names: set[str] = set()
        schedules: Dict[str, PeerScheduleInfo] = {name: PeerScheduleInfo() for name in lookup_targets}
        matched_live: Dict[str, Tuple[Any, Peer]] = {}

        for raw_p in reply.peers:
            name = raw_p.participant
            if not name:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "ListPeers returned a PeerInfo with an empty participant name",
                    reason="invalid-peer",
                )
            if name in seen_names:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"ListPeers returned duplicate participant {name!r}",
                    reason="invalid-peer",
                )
            seen_names.add(name)
            expected = lookup_targets.get(name)
            if expected is None:
                continue
            target_inc, target_conn = expected
            if (
                not bool(raw_p.has_agent)
                or int(getattr(raw_p, "connection_id", 0)) != target_conn
                or raw_p.incarnation != target_inc
            ):
                # Mismatched or absent generation: do not apply a newer generation's schedule to an
                # old explicit handle (let server settle TARGET_STATUS_INVALID atomically).
                continue
            if raw_p.step_ns < 0:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"invalid peer definition: peer {name!r} has negative step_ns={raw_p.step_ns}",
                    reason="invalid-peer",
                )
            peer_obj = _peer(raw_p)
            if not peer_obj.connected:
                # Already disconnected old handle: let server settle TARGET_STATUS_INVALID atomically.
                continue
            schedules[name] = _peer_schedule_from_peer(peer_obj)
            matched_live[name] = (raw_p, peer_obj)

        if matched_live:
            with self._acquire_defs_lock(deadline, label=label):
                for name, (raw_p, peer_obj) in matched_live.items():
                    existing = self._bound_peers.get(name)
                    if (
                        isinstance(existing, _BoundPeerDefinition)
                        and existing.connection_id == peer_obj.connection_id
                        and existing.incarnation == peer_obj.incarnation
                    ):
                        merged = _merge_bound_peer_monotonically(
                            existing,
                            connected=peer_obj.connected,
                            first_step=peer_obj.first_step,
                            first_step_origin=peer_obj.first_step_origin,
                        )
                        if merged is not existing:
                            self._bound_peers[name] = merged
                        if not merged.peer.connected:
                            schedules[name] = PeerScheduleInfo()
                        else:
                            schedules[name] = _peer_schedule_from_peer(merged.peer)
                    elif (
                        isinstance(existing, _PendingPeerGeneration)
                        and existing.connection_id == peer_obj.connection_id
                        and existing.incarnation == peer_obj.incarnation
                    ):
                        cand = _make_bound_definition(raw_p)
                        stopped = self._stopped_peer_generations.get(name)
                        stopped_same = (
                            stopped is not None
                            and stopped[0] == cand.connection_id
                            and (not stopped[1] or stopped[1] == cand.incarnation)
                        )
                        is_disconnected = (not existing.connected) or stopped_same
                        promoted = dataclasses.replace(
                            cand,
                            claimed_by_start=True,
                            peer=(
                                dataclasses.replace(cand.peer, connected=False)
                                if (is_disconnected and cand.peer.connected)
                                else cand.peer
                            ),
                        )
                        self._bound_peers[name] = promoted
                        self._checked_no_agent.discard(name)
                        if not promoted.peer.connected:
                            schedules[name] = PeerScheduleInfo()
                        else:
                            schedules[name] = _peer_schedule_from_peer(promoted.peer)
        _remaining_from_deadline(deadline, label=label)
        return schedules

    def _resolve_write_targets(
        self,
        target_peers: Sequence[str],
        *,
        explicit_targets: Optional[Mapping[str, Tuple[str, int]]],
        deadline: Optional[float],
        check_connected: bool = True,
        allow_unbound: bool = False,
        need_schedule: bool = False,
    ) -> Tuple[Dict[str, Tuple[str, int]], Dict[str, PeerScheduleInfo]]:
        """Resolve per-peer write target bindings `(incarnation, connection_id)` and scheduling metadata.

        When `explicit_targets` is supplied, preserves those exact caller-captured bindings without
        silently binding or invalidating `_bound_peers`; for composite writes (`need_schedule=True`),
        performs at most one `ListPeers` lookup for any target whose live schedule/`first_step` is
        not already known locally (while letting proven stale/disconnected old handles flow to
        atomic server `INVALID` rejection without misapplying a newer generation's `first_step`).
        Otherwise reuses bound peer definitions (0 `ListPeers` when already bound and schedule-ready;
        at most 1 batched `ListPeers` for missing, pending, or unobserved-origin peers).
        """
        if explicit_targets is not None:
            if not need_schedule:
                return dict(explicit_targets), {}
            peer_schedules: Dict[str, PeerScheduleInfo] = {}
            lookup_targets: Dict[str, Tuple[str, int]] = {}
            with self._acquire_defs_lock(deadline, label="write"):
                for name in target_peers:
                    inc, conn = explicit_targets[name]
                    entry = self._bound_peers.get(name)
                    if (
                        isinstance(entry, _BoundPeerDefinition)
                        and entry.incarnation == inc
                        and entry.connection_id == conn
                    ):
                        if not entry.peer.connected:
                            peer_schedules[name] = PeerScheduleInfo()
                        elif not _needs_schedule_refresh(entry):
                            peer_schedules[name] = _peer_schedule_from_peer(entry.peer)
                        else:
                            lookup_targets[name] = (inc, conn)
                    elif (
                        isinstance(entry, _PendingPeerGeneration)
                        and entry.incarnation == inc
                        and entry.connection_id == conn
                    ):
                        if not entry.connected:
                            peer_schedules[name] = PeerScheduleInfo()
                        else:
                            lookup_targets[name] = (inc, conn)
                    elif isinstance(entry, (_BoundPeerDefinition, _PendingPeerGeneration)) and (
                        conn < entry.connection_id
                        or (conn == entry.connection_id and inc != entry.incarnation)
                    ):
                        # Locally proven older/mismatched handle: keep 0 extra ListPeers and let
                        # server settle TARGET_STATUS_INVALID without applying newer gen's schedule.
                        peer_schedules[name] = PeerScheduleInfo()
                    else:
                        # Unbound locally, invalidated, or newer than local cache: inspect server
                        # once so live explicit targets cannot bypass step/first_step checks.
                        lookup_targets[name] = (inc, conn)
            if lookup_targets:
                peer_schedules.update(
                    self._lookup_explicit_target_schedules(
                        lookup_targets,
                        deadline=deadline,
                        label="write",
                    )
                )
            return dict(explicit_targets), peer_schedules

        with self._acquire_defs_lock(deadline, label="write"):
            self._check_not_invalidated_locked(target_peers)
            if check_connected:
                self._check_write_targets_connected_locked(target_peers)
            to_fetch = [
                name
                for name in target_peers
                if (name not in self._bound_peers and name not in self._checked_no_agent)
                or (need_schedule and _needs_schedule_refresh(self._bound_peers.get(name)))
            ]
        if to_fetch:
            self._resolve_and_bind_peers(
                to_fetch,
                deadline=deadline,
                label="write",
            )
        with self._acquire_defs_lock(deadline, label="write"):
            self._check_not_invalidated_locked(target_peers)
            if check_connected:
                self._check_write_targets_connected_locked(target_peers)
            resolved_targets: Dict[str, Tuple[str, int]] = {}
            peer_schedules = {}
            for name in target_peers:
                entry = self._bound_peers.get(name)
                if isinstance(entry, _BoundPeerDefinition):
                    resolved_targets[name] = (entry.incarnation, entry.connection_id)
                    peer_schedules[name] = _peer_schedule_from_peer(entry.peer)
                elif isinstance(entry, _PendingPeerGeneration):
                    if need_schedule:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"target peer {name!r} has no PeerInfo definition in ListPeers",
                            reason="peer-unbound",
                        )
                    resolved_targets[name] = (entry.incarnation, entry.connection_id)
                    peer_schedules[name] = PeerScheduleInfo()
                else:
                    if allow_unbound:
                        peer_schedules[name] = PeerScheduleInfo()
                        continue
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"target peer {name!r} has no bound agent connection in this run",
                        reason="peer-unbound",
                    )
            return resolved_targets, peer_schedules

    def write(
        self,
        *,
        updates: Mapping[str, Mapping[str, WriteValue]],
        step: Optional[SimTime] = None,
        until: Optional[SimTime] = None,
        timeout: Optional[float] = None,
        targets: Optional[Mapping[str, WriteTargetSpec]] = None,
    ) -> Operation:
        """Write variables and verify that every target applied them (and stopped as requested).

        - While paused or in initial hold: pass exactly one of `step` (positive `SimTime`) or
          `until` (non-negative `SimTime`; `ms(0)` is allowed only from initial hold). Steady-state
          flow on a prepared Control is 6 RPCs: `GetTime`, `Write`, `WaitOperation(queued)`,
          `Step`/`RunUntil`, `WaitPaused`, `WaitOperation(done)`.
          In initial hold, omits `at` with `late="apply_next"` (verifies application at 0 ms).
          After execution starts, at paused time `P`, sends `at=P + ns(1)` with `late="reject"`
          and verifies `P < applied_at <= target` (and exact first reachable cycle for known peers).
        - While free-running: omit both `step` and `until`. Confirms actively running via `GetTime`,
          then sends `Write` and `WaitOperation(done)` (3 RPCs, zero time mutations). If paused, in
          initial hold, ended, or time unavailable, fails preflight (`WriteError`, `preflight/not-sent`)
          with zero `Write` RPCs.

        Raises `TypeError`/`ValueError` for invalid arguments before any RPC, or `WriteError`
        preserving `stage`, `outcome`, known `seq`, last matching `operation`, and `failed` targets.
        """
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        entries = _flatten_write_updates(updates)
        step_t = require_sim_time(step, name="step", allow_none=True)
        until_t = require_sim_time(until, name="until", allow_none=True)
        if step_t is not None and until_t is not None:
            raise ValueError("pass at most one of step and until")
        if step_t is not None:
            _validate_step_duration(step_t)
        elif until_t is not None:
            _validate_until_target(until_t)

        target_peers = list(dict.fromkeys(peer for peer, _, _ in entries))
        peer_write_counts: Dict[str, int] = {}
        for peer, _, _ in entries:
            peer_write_counts[peer] = peer_write_counts.get(peer, 0) + 1
        explicit_targets, handle_targets = _extract_write_targets(targets, expected_peers=target_peers)
        check_peers = None if explicit_targets is not None else target_peers

        # Stage 0/1: Preflight (single Ping if needed, peer target bindings, GetTime, plan).
        try:
            self._prepare_rpc(
                deadline=deadline,
                label="write",
                check_peers=check_peers,
                check_connected=(explicit_targets is None),
            )
            if handle_targets:
                self._check_peer_handle_runs(handle_targets)
            self._check_release(timeout=_remaining_from_deadline(deadline, label="write"), check_run=True)
            if handle_targets:
                self._check_peer_handle_runs(handle_targets)
            self._require_bound_write_feature()
            is_composite = step_t is not None or until_t is not None
            resolved_targets, bound_peer_schedules = self._resolve_write_targets(
                target_peers,
                explicit_targets=explicit_targets,
                deadline=deadline,
                check_connected=(explicit_targets is None),
                need_schedule=is_composite,
            )
            peer_schedules: Mapping[str, PeerScheduleInfo] = (
                bound_peer_schedules if is_composite else MappingProxyType({})
            )
            rem = self._prepare_rpc(
                deadline=deadline,
                label="write",
                check_peers=check_peers,
                check_connected=(explicit_targets is None),
            )
            start_time = _time(self._invoke(self._stub.GetTime, pb.GetTimeRequest(), timeout=rem))
            if step_t is not None:
                plan = _plan_step(start_time, step_t, composite=True, peer_schedules=peer_schedules)
            elif until_t is not None:
                plan = _plan_run_until(start_time, until_t, composite=True, peer_schedules=peer_schedules)
            else:
                plan = _plan_running_write(start_time)
        except TimePlanError as err:
            raise WriteError(
                err.message,
                stage="preflight",
                outcome="not-sent",
                code=_time_plan_error_code(err.reason),
                reason=err.reason,
            ) from None
        except ControlError as err:
            raise WriteError(
                _control_error_message(err),
                stage="preflight",
                outcome="not-sent",
                code=err.code,
                reason=err.reason,
            ) from err

        write_req = _build_write_request(
            entries,
            pb,
            at_ns=plan.write_at_ns,
            late=plan.write_late,
            allow_gui_late=False,
            targets=resolved_targets,
        )

        # Stage 2: Submit batch Write once.
        seq = self._submit_write_request(
            write_req,
            deadline=deadline,
            check_peers=check_peers,
            check_connected=(explicit_targets is None),
        )
        last_op: Optional[Operation] = None
        prev_applied: Dict[str, Target] = {}

        if plan.needs_advance:
            # Stage 3: Confirm all targets queued/applied before touching simulation time.
            q_op = self._wait_write_operation(
                seq,
                write_req,
                peer_write_counts=peer_write_counts,
                stage="queued",
                deadline=deadline,
                check_peers=check_peers,
                last_op=last_op,
                applied_window=plan.applied_window,
            )
            last_op = q_op
            prev_applied = {t.peer: t for t in q_op.targets if t.status == "applied"}

            # Stage 4: Advance via Step or RunUntil once.
            try:
                if plan.command == "step":
                    assert step_t is not None
                    raw_adv = self._invoke_for_mutation(
                        self._stub.Step,
                        pb.StepRequest(duration_ns=step_t.ns),
                        deadline=deadline,
                        label="write(advance)",
                        check_peers=check_peers,
                    )
                else:
                    assert until_t is not None
                    raw_adv = self._invoke_for_mutation(
                        self._stub.RunUntil,
                        pb.RunUntilRequest(at_ns=until_t.ns),
                        deadline=deadline,
                        label="write(advance)",
                        check_peers=check_peers,
                    )
            except _PreSendControlError as pre:
                raise WriteError(
                    _control_error_message(pre.error),
                    stage="advance",
                    outcome="not-sent",
                    seq=seq,
                    operation=last_op,
                    code=pre.error.code,
                    reason=pre.error.reason,
                ) from pre.error
            except ControlError as err:
                adv_outcome: WriteOutcome = "refused" if err.code in _REFUSAL_CODES else "unknown"
                raise WriteError(
                    _control_error_message(err),
                    stage="advance",
                    outcome=adv_outcome,
                    seq=seq,
                    operation=last_op,
                    code=err.code,
                    reason=err.reason,
                ) from err
            accepted_time = _time(raw_adv)
            try:
                self._prepare_rpc(deadline=deadline, label="write(advance)", check_peers=check_peers)
            except ControlError as err:
                raise WriteError(
                    _control_error_message(err),
                    stage="advance",
                    outcome="unknown",
                    seq=seq,
                    operation=last_op,
                    code=err.code,
                    reason=err.reason,
                ) from err

            # Stage 5: WaitPaused and verify the exact real stop before waiting for done.
            try:
                rem = self._prepare_rpc(deadline=deadline, label="write(stop)", check_peers=check_peers)
                assert rem is not None
                wait_ms = _deadline_wait_ms(rem, label="write(stop)")
                raw_stop = self._invoke(
                    self._stub.WaitPaused,
                    pb.WaitPausedRequest(timeout_ms=wait_ms),
                    timeout=rem,
                )
            except ControlError as err:
                raise WriteError(
                    _control_error_message(err),
                    stage="stop",
                    outcome="unknown",
                    seq=seq,
                    operation=last_op,
                    code=err.code,
                    reason=err.reason,
                ) from err
            stopped_time = _time(raw_stop)
            stop_err = _verify_stop(plan, accepted_time, stopped_time)
            if stop_err is not None:
                raise WriteError(
                    stop_err,
                    stage="stop",
                    outcome="unknown",
                    seq=seq,
                    operation=last_op,
                    reason="stop-unverified",
                )
            try:
                self._prepare_rpc(deadline=deadline, label="write(stop)", check_peers=check_peers)
            except ControlError as err:
                raise WriteError(
                    _control_error_message(err),
                    stage="stop",
                    outcome="unknown",
                    seq=seq,
                    operation=last_op,
                    code=err.code,
                    reason=err.reason,
                ) from err

        # Stage 6 (or 3 when free-running): WaitOperation(done) and verify full application.
        return self._wait_write_operation(
            seq,
            write_req,
            peer_write_counts=peer_write_counts,
            stage="done",
            deadline=deadline,
            check_peers=check_peers,
            last_op=last_op,
            prev_applied=prev_applied if prev_applied else None,
            applied_window=plan.applied_window,
        )

    def step_until(
        self,
        predicate: Callable[[Snapshot], bool],
        *,
        peers: Sequence[str],
        step: SimTime,
        max_duration: SimTime,
        collect: bool = False,
        timeout: Optional[float] = None,
    ) -> StepUntilResult:
        """Step a paused simulation until `predicate(snapshot)` returns `True` or `max_duration` elapses.

        Requires explicit non-empty `peers`, sole control of simulated time during execution, and a
        synchronous `predicate` returning built-in `bool` (`True` or `False`; any other return type
        raises `TypeError` immediately with no further RPCs).

        Steady-state prepared execution issues `S + n * (Step, WaitPaused, S)` where `S` is strict
        `GetSnapshot(peers=peers, settle=True, stable_stop=True)` under a single wall-clock deadline
        (default 30 s). Initial hold skips initial predicate evaluation when all targets are unsampled.
        Each evaluation point verifies exact stop/sample alignment and advancing `sequence` for every
        selected peer, passing read-only `Mapping` views to `predicate` and `StepUntilResult`.
        """
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget
        if not callable(predicate):
            raise TypeError(f"predicate must be callable, got {type(predicate).__name__}")
        if isinstance(peers, (str, bytes, bytearray, memoryview)):
            raise TypeError("peers is a sequence of names, not one name: pass [name]")
        try:
            raw_peers = list(peers)
        except TypeError:
            raise TypeError(f"peers must be a sequence of peer names, got {type(peers).__name__}") from None
        if not raw_peers:
            raise ValueError("peers must not be empty")
        for p_name in raw_peers:
            if not isinstance(p_name, str):
                raise TypeError(f"peer names must be str, got {type(p_name).__name__}")
            if not p_name:
                raise ValueError("peer name must not be empty")
        expected_peers = list(dict.fromkeys(raw_peers))

        step_t = require_sim_time(step, name="step")
        assert step_t is not None
        _validate_step_duration(step_t)
        max_t = require_sim_time(max_duration, name="max_duration")
        assert max_t is not None
        if max_t.ns < 0:
            raise ValueError(f"max_duration must be non-negative, got {max_t}")
        if not isinstance(collect, bool):
            raise TypeError(f"collect must be a bool, got {type(collect).__name__}")

        snap = self._observe_snapshot(
            expected_peers,
            builtin=True,
            settle=True,
            stable_stop=True,
            deadline=deadline,
            label="step_until",
            scope_to_targets=True,
            require_connection_id=True,
            readonly=True,
        )
        in_hold = _validate_step_until_snapshot(snap, expected_peers, allow_initial_hold=True)
        end_ns = snap.time.now.ns + max_t.ns
        samples: List[Snapshot] = []
        prev_seqs: Dict[str, int] = {}
        steps = 0

        if not in_hold:
            prev_seqs = {p: snap.values[p].sequence for p in expected_peers}
            self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            matched = _eval_bool_predicate(predicate, snap)
            if collect:
                samples.append(snap)
            self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            if matched:
                return StepUntilResult(matched=True, time=snap.time.now, steps=0, snapshot=snap, samples=samples)

        while True:
            try:
                planned = _plan_step_until_step(snap.time, step_t, end_ns=end_ns)
            except TimePlanError as err:
                raise ControlError(_time_plan_error_code(err.reason), err.message, reason=err.reason) from None
            if planned is None:
                self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
                return StepUntilResult(matched=False, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)
            duration_ns, plan = planned

            rem = self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            raw_acc = self._invoke(self._stub.Step, pb.StepRequest(duration_ns=duration_ns), timeout=rem)
            accepted = _time(raw_acc)

            rem = self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            assert rem is not None
            wait_ms = _deadline_wait_ms(rem, label="step_until")
            raw_stop = self._invoke(
                self._stub.WaitPaused,
                pb.WaitPausedRequest(timeout_ms=wait_ms),
                timeout=rem,
            )
            stopped = _time(raw_stop)
            stop_err = _verify_stop(plan, accepted, stopped)
            if stop_err is not None:
                raise ControlError(grpc.StatusCode.FAILED_PRECONDITION, stop_err, reason="stop-unverified")
            steps += 1

            self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            snap = self._observe_snapshot(
                expected_peers,
                builtin=True,
                settle=True,
                stable_stop=True,
                deadline=deadline,
                label="step_until",
                scope_to_targets=True,
                require_connection_id=True,
                readonly=True,
                check_release=False,
                expected_stop=stopped,
            )
            _validate_step_until_snapshot(snap, expected_peers, allow_initial_hold=False)
            for p in expected_peers:
                cur_seq = snap.values[p].sequence
                old_seq = prev_seqs.get(p)
                if old_seq is not None and cur_seq <= old_seq:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"step_until() observed non-advancing sequence for peer {p!r} at {snap.time.now}: "
                        f"previous sequence={old_seq}, got sequence={cur_seq} "
                        f"(run={snap.run!r}, epoch={snap.time.time_epoch})",
                        reason="regression",
                    )
            prev_seqs = {p: snap.values[p].sequence for p in expected_peers}

            self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            matched = _eval_bool_predicate(predicate, snap)
            if collect:
                samples.append(snap)
            self._prepare_rpc(deadline=deadline, label="step_until", check_peers=expected_peers)
            if matched:
                return StepUntilResult(matched=True, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)

    def wait_until(
        self,
        peer: str,
        predicate: Callable[[Mapping[str, Number]], bool],
        *,
        after: Optional[Sample] = None,
        timeout: Optional[float] = None,
    ) -> Sample:
        """Poll `peer`'s latest sample until `predicate(values)` returns `True` within wall-clock `timeout`.

        Never issues time commands or requires time control / virtual time. When `after` is given,
        waits strictly for a newer sample (`sequence > after.sequence` and `time >= after.time`) of
        the same run, peer, `connection_id`, and `incarnation`. `predicate` must return built-in
        `bool` (`True` or `False`). Returns a frozen, read-only `Sample` with `time_epoch=None`.
        """
        if not isinstance(peer, str):
            raise TypeError(f"peer must be a str, got {type(peer).__name__}")
        if not peer:
            raise ValueError("peer name must not be empty")
        if not callable(predicate):
            raise TypeError(f"predicate must be callable, got {type(predicate).__name__}")
        if after is not None:
            if not isinstance(after, Sample):
                raise TypeError(f"after must be a Sample or None, got {type(after).__name__}")
            if after.peer != peer:
                raise ValueError(f"after sample is for peer {after.peer!r}, expected {peer!r}")
            if not isinstance(after.run, str) or not after.run:
                raise ValueError(f"after.run must be a non-empty str, got {after.run!r}")
            if not isinstance(after.incarnation, str) or not after.incarnation:
                raise ValueError(f"after.incarnation must be a non-empty str, got {after.incarnation!r}")
            if isinstance(after.connection_id, bool) or not isinstance(after.connection_id, int) or after.connection_id <= 0:
                raise ValueError(f"after.connection_id must be a positive int, got {after.connection_id!r}")
            if isinstance(after.sequence, bool) or not isinstance(after.sequence, int) or after.sequence <= 0:
                raise ValueError(f"after.sequence must be a positive int, got {after.sequence!r}")
            if not isinstance(after.time, SimTime) or after.time.ns < 0:
                raise ValueError(f"after.time must be a non-negative SimTime, got {after.time!r}")
        budget = _validate_wait_timeout(timeout)
        deadline = _time_mod.monotonic() + budget

        self._ensure_open()
        if after is not None and self.run is not None and after.run != self.run:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"wait_until({peer!r}) after sample belongs to run {after.run!r}, "
                f"but this Control is bound to run {self.run!r}",
                reason="run-changed",
            )
        self._check_release(timeout=_remaining_from_deadline(deadline, label="wait_until"), check_run=True)
        if after is not None and self.run != after.run:
            raise ControlError(
                grpc.StatusCode.FAILED_PRECONDITION,
                f"wait_until({peer!r}) after sample belongs to run {after.run!r}, "
                f"but this Control is bound to run {self.run!r}",
                reason="run-changed",
            )

        last: Optional[Sample] = after
        while True:
            snap = self._observe_snapshot(
                [peer],
                builtin=True,
                settle=False,
                stable_stop=False,
                deadline=deadline,
                label="wait_until",
                scope_to_targets=True,
                require_connection_id=True,
                readonly=True,
                check_release=False,
            )
            if snap.time.ended:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"wait_until({peer!r}) failed: simulation has ended (run={snap.run!r})",
                    reason="not-running",
                )
            ps = snap.peers.get(peer)
            if ps is None or not ps.connected:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"wait_until({peer!r}) failed: peer {peer!r} is not connected (run={snap.run!r})",
                    reason="peer-disconnected",
                )
            if ps.connection_id <= 0 or not ps.incarnation:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"wait_until({peer!r}) failed: missing connection_id or incarnation "
                    f"(connection_id={ps.connection_id}, incarnation={ps.incarnation!r}, run={snap.run!r})",
                    reason="missing-id",
                )
            if last is not None:
                if ps.connection_id != last.connection_id:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"wait_until({peer!r}) connection_id mismatch: expected {last.connection_id}, "
                        f"got {ps.connection_id} (run={snap.run!r})",
                        reason="connection-changed",
                    )
                if ps.incarnation != last.incarnation:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"wait_until({peer!r}) incarnation mismatch: expected {last.incarnation!r}, "
                        f"got {ps.incarnation!r} (run={snap.run!r})",
                        reason="incarnation-changed",
                    )

            vals = ps.values
            if vals is None:
                if last is not None:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"wait_until({peer!r}) sample disappeared after sequence={last.sequence} "
                        f"at {last.time} in same generation (connection_id={ps.connection_id}, run={snap.run!r})",
                        reason="missing-sample",
                    )
            else:
                if vals.sequence <= 0:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"wait_until({peer!r}) observed non-positive sequence={vals.sequence} "
                        f"(time={vals.time}, run={snap.run!r})",
                        reason="invalid-sequence",
                    )
                if vals.time.ns < 0:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"wait_until({peer!r}) observed negative sample time {vals.time} "
                        f"(sequence={vals.sequence}, run={snap.run!r})",
                        reason="invalid-snapshot",
                    )
                should_eval = True
                if last is not None:
                    if vals.sequence == last.sequence and vals.time == last.time:
                        should_eval = False
                    elif vals.sequence < last.sequence:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"wait_until({peer!r}) sequence regressed from {last.sequence} to {vals.sequence} "
                            f"(last_time={last.time}, time={vals.time}, run={snap.run!r})",
                            reason="regression",
                        )
                    elif vals.sequence == last.sequence and vals.time != last.time:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"wait_until({peer!r}) sample time changed from {last.time} to {vals.time} "
                            f"without sequence advancing (sequence={vals.sequence}, run={snap.run!r})",
                            reason="regression",
                        )
                    elif vals.time < last.time:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"wait_until({peer!r}) sample time regressed from {last.time} to {vals.time} "
                            f"(last_sequence={last.sequence}, sequence={vals.sequence}, run={snap.run!r})",
                            reason="regression",
                        )

                if should_eval:
                    if not snap.run:
                        raise ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"wait_until({peer!r}) missing bound run ID",
                            reason="run-missing",
                        )
                    cand = Sample(
                        run=snap.run,
                        peer=peer,
                        incarnation=ps.incarnation,
                        connection_id=ps.connection_id,
                        sequence=vals.sequence,
                        time=vals.time,
                        values=vals.values,
                        time_epoch=None,
                    )
                    self._prepare_rpc(deadline=deadline, label="wait_until", check_peers=(peer,))
                    matched = _eval_bool_predicate(predicate, cand.values)
                    self._prepare_rpc(deadline=deadline, label="wait_until", check_peers=(peer,))
                    if matched:
                        return cand
                    last = cand

            rem = self._prepare_rpc(deadline=deadline, label="wait_until", check_peers=(peer,))
            assert rem is not None
            sleep_s = rem if rem <= 0.010 + 1e-9 else 0.010
            _time_mod.sleep(sleep_s)
            rem_after = self._prepare_rpc(deadline=deadline, label="wait_until", check_peers=(peer,))
            if sleep_s == rem and rem_after is not None and rem_after <= 1e-9:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "wait_until timed out")

    def forget_peer(self, peer: str) -> None:
        """Removes a disconnected peer from the server (its open operations become "unknown")."""
        self._call(self._stub.ForgetPeer, pb.ForgetPeerRequest(peer=peer))

    def watch(self, peers: Sequence[str] = (), values: bool = True, events: bool = True, operations: bool = True,
              capacity: int = 0, time: bool = False, simulation: bool = False,
              timeout: Optional[float] = None) -> Iterator[object]:
        """Yields Peer, ("removed", name), Values, EventInfo, Operation, TimeState (with time=True),
        SimulationState (with simulation=True: participants' states, a failure, the end) and
        ("initial_done",) once the current state has been sent, until the caller stops iterating,
        the server ends the stream, or `timeout` wall-clock seconds pass (raising ControlError with
        code `DEADLINE_EXCEEDED`; `None` waits indefinitely). When `timeout` is given, it bounds both
        the initial release check (if not yet performed) and the stream."""
        self._ensure_open()
        if timeout is None or (math.isinf(timeout) and timeout > 0):
            self._check_release()
            watch_timeout: Optional[float] = None
        else:
            if math.isnan(timeout):
                raise ValueError("timeout must not be NaN")
            if timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "watch timeout expired")
            deadline = _time_mod.monotonic() + timeout
            ping_timeout = timeout if self._timeout is None else min(self._timeout, timeout)
            self._check_release(timeout=ping_timeout)
            watch_timeout = deadline - _time_mod.monotonic()
            if watch_timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "watch timeout expired")
        self._ensure_open()
        schemas: Dict[tuple, List[Variable]] = {}
        enum_maps: Dict[tuple, Dict[str, Dict[int, str]]] = {}
        request = pb.WatchRequest(peers=list(peers), values=values, events=events, operations=operations,
                                  capacity=capacity, time=time, simulation=simulation)
        stream = self._invoke(self._stub.Watch, request, timeout=watch_timeout)
        try:
            for u in stream:
                kind = u.WhichOneof("kind")
                if kind == "peer":
                    peer = _peer(u.peer)
                    key = (peer.participant, peer.incarnation)
                    schemas[key] = list(peer.schema)
                    enum_maps[key] = _enum_lookup(peer.schema)
                    yield peer
                elif kind == "removed_peer":
                    yield ("removed", u.removed_peer)
                elif kind == "values":
                    key = (u.values.peer, u.values.incarnation)
                    schema = schemas.get(key, [])
                    enums = enum_maps.get(key, {})
                    yield _build_values(u.values.peer, u.values.incarnation, u.values.snapshot.time_ns,
                                        u.values.snapshot.sequence, schema, u.values.snapshot.values, enums=enums)
                elif kind == "event":
                    e = u.event.event
                    yield EventInfo(u.event.peer, SimTime(e.time_ns), _enum_name(pb.EventLevel, e.level, "EVENT_LEVEL_"),
                                    e.text)
                elif kind == "operation":
                    yield _operation(u.operation)
                elif kind == "time":
                    yield _time(u.time)
                elif kind == "simulation":
                    yield _simulation(u.simulation)
                elif kind == "initial_done":
                    yield ("initial_done",)
        except grpc.RpcError as e:
            if e.code() != grpc.StatusCode.CANCELLED:
                raise _error(e, run=self.run) from None
        finally:
            stream.cancel()

    # ------------------------------------------------------------ CAN ring buffer queries (Viewer role)

    def can_summary(self, *, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Return live CAN ring-buffer retention and per-network drop statistics (same shape as `CanLogReader.summary()`)."""
        reply = self._call(self._stub.GetCanSummary, pb.GetCanSummaryRequest(), timeout=timeout)
        return _can_summary_from_proto(reply)

    def query_can_frames(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: Optional[int] = None,
        can_ids: Optional[Sequence[int]] = None,
        can_id_prefix: Optional[str] = None,
        extended: Optional[bool] = None,
        rtr: Optional[bool] = None,
        fd: Optional[bool] = None,
        pgn: Optional[int] = None,
        pgns: Optional[Sequence[int]] = None,
        pgn_prefix: Optional[str] = None,
        sa: Optional[int] = None,
        sas: Optional[Sequence[int]] = None,
        da: Optional[int] = None,
        das: Optional[Sequence[int]] = None,
        da_kind: Optional[Literal["specific", "global", "none"]] = None,
        from_ns: Optional[int] = None,
        to_ns: Optional[int] = None,
        from_ms: Optional[float] = None,
        to_ms: Optional[float] = None,
        direction: Literal["forward", "backward"] = "forward",
        after_seq: Optional[int] = None,
        before_seq: Optional[int] = None,
        limit: int = 500,
        scan_limit_chunks: Optional[int] = None,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Query filtered, cursor-paged CAN frames from the live ring buffer (same shape as `CanLogReader.query()`)."""
        req, requested_limit = _build_can_query_request(
            pb,
            network=network,
            networks=networks,
            can_id=can_id,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            direction=direction,
            after_seq=after_seq,
            before_seq=before_seq,
            limit=limit,
            scan_limit_chunks=scan_limit_chunks,
        )
        reply = self._call(self._stub.QueryCanFrames, req, timeout=timeout)
        return _can_frames_from_proto(reply, requested_limit=requested_limit)

    def can_buckets(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: Optional[int] = None,
        can_ids: Optional[Sequence[int]] = None,
        can_id_prefix: Optional[str] = None,
        extended: Optional[bool] = None,
        rtr: Optional[bool] = None,
        fd: Optional[bool] = None,
        pgn: Optional[int] = None,
        pgns: Optional[Sequence[int]] = None,
        pgn_prefix: Optional[str] = None,
        sa: Optional[int] = None,
        sas: Optional[Sequence[int]] = None,
        da: Optional[int] = None,
        das: Optional[Sequence[int]] = None,
        da_kind: Optional[Literal["specific", "global", "none"]] = None,
        from_ns: Optional[int] = None,
        to_ns: Optional[int] = None,
        from_ms: Optional[float] = None,
        to_ms: Optional[float] = None,
        bucket_count: int = 120,
        scan_limit_chunks: Optional[int] = None,
        after_seq: Optional[int] = None,
        exact: bool = False,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Compute time-bucket density counts from the live CAN ring buffer (same shape as `CanLogReader.buckets()`)."""
        req, eff_from_ns, eff_to_ns = _build_can_buckets_request(
            pb,
            network=network,
            networks=networks,
            can_id=can_id,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            bucket_count=bucket_count,
            scan_limit_chunks=scan_limit_chunks,
            after_seq=after_seq,
            exact=exact,
        )
        reply = self._call(self._stub.GetCanBuckets, req, timeout=timeout)
        return _can_buckets_from_proto(reply, req_from_ns=eff_from_ns, req_to_ns=eff_to_ns)

    def can_latest(
        self,
        *,
        max_keys: int = 4096,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Return per-`(network, extended, id)` latest CAN frame summary from the live CAN ring buffer."""
        req = _build_can_latest_request(pb, max_keys=max_keys)
        reply = self._call(self._stub.GetCanLatest, req, timeout=timeout)
        return _can_latest_from_proto(reply)

    def query_can_j1939_messages(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        pgn: Optional[int] = None,
        pgns: Optional[Sequence[int]] = None,
        pgn_prefix: Optional[str] = None,
        sa: Optional[int] = None,
        sas: Optional[Sequence[int]] = None,
        da: Optional[int] = None,
        das: Optional[Sequence[int]] = None,
        da_kind: Optional[Literal["specific", "global", "none"]] = None,
        transport: Optional[str] = None,
        transports: Optional[Sequence[str]] = None,
        status: Optional[str] = None,
        statuses: Optional[Sequence[str]] = None,
        from_ns: Optional[int] = None,
        to_ns: Optional[int] = None,
        from_ms: Optional[float] = None,
        to_ms: Optional[float] = None,
        direction: Literal["forward", "backward"] = "forward",
        after_at_ns: Optional[int] = None,
        after_seq: Optional[int] = None,
        before_at_ns: Optional[int] = None,
        before_seq: Optional[int] = None,
        limit: int = 500,
        scan_limit_chunks: Optional[int] = None,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Query reconstructed 1-message=1-row J1939 messages from the live CAN ring buffer."""
        req, requested_limit = _build_can_j1939_messages_request(
            pb,
            network=network,
            networks=networks,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            transport=transport,
            transports=transports,
            status=status,
            statuses=statuses,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            direction=direction,
            after_at_ns=after_at_ns,
            after_seq=after_seq,
            before_at_ns=before_at_ns,
            before_seq=before_seq,
            limit=limit,
            scan_limit_chunks=scan_limit_chunks,
        )
        reply = self._call(self._stub.QueryCanJ1939Messages, req, timeout=timeout)
        return _can_j1939_messages_from_proto(reply, requested_limit=requested_limit)

    def get_can_j1939_message_detail(
        self,
        first_seq: int,
        *,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Return full reconstructed J1939 message + constituent frames from the live CAN ring buffer."""
        if isinstance(first_seq, bool) or not isinstance(first_seq, int) or first_seq < 1:
            raise ValueError(f"first_seq must be a positive integer, got {first_seq!r}")
        reply = self._call(
            self._stub.GetCanJ1939MessageDetail,
            pb.GetCanJ1939MessageDetailRequest(first_seq=first_seq),
            timeout=timeout,
        )
        return _can_j1939_message_detail_from_proto(reply)


def _build_can_filter(
    proto_pb: Any,
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    can_id: Optional[int] = None,
    can_ids: Optional[Sequence[int]] = None,
    can_id_prefix: Optional[str] = None,
    extended: Optional[bool] = None,
    rtr: Optional[bool] = None,
    fd: Optional[bool] = None,
    pgn: Optional[int] = None,
    pgns: Optional[Sequence[int]] = None,
    pgn_prefix: Optional[str] = None,
    sa: Optional[int] = None,
    sas: Optional[Sequence[int]] = None,
    da: Optional[int] = None,
    das: Optional[Sequence[int]] = None,
    da_kind: Optional[str] = None,
    from_ns: Optional[int] = None,
    to_ns: Optional[int] = None,
    from_ms: Optional[float] = None,
    to_ms: Optional[float] = None,
) -> Tuple[Any, Optional[int], Optional[int]]:
    norm = normalize_can_filter_args(
        network=network,
        networks=networks,
        can_id=can_id,
        can_ids=can_ids,
        can_id_prefix=can_id_prefix,
        extended=extended,
        rtr=rtr,
        fd=fd,
        pgn=pgn,
        pgns=pgns,
        pgn_prefix=pgn_prefix,
        sa=sa,
        sas=sas,
        da=da,
        das=das,
        da_kind=da_kind,  # type: ignore[arg-type]
        from_ns=from_ns,
        to_ns=to_ns,
        from_ms=from_ms,
        to_ms=to_ms,
        error_cls=ValueError,
        flag_error_cls=TypeError,
    )
    flt = build_can_filter_proto(
        proto_pb,
        networks=sorted(norm.networks) if norm.networks else None,
        can_ids=sorted(norm.can_ids) if norm.can_ids else None,
        can_id_prefix=norm.can_id_prefix,
        extended=norm.extended,
        rtr=norm.rtr,
        fd=norm.fd,
        pgns=sorted(norm.pgns) if norm.pgns else None,
        pgn_prefix=norm.pgn_prefix,
        sas=sorted(norm.sas) if norm.sas else None,
        das=sorted(norm.das) if norm.das else None,
        da_kind=norm.da_kind,
        from_ns=norm.from_ns,
        to_ns=norm.to_ns,
    )
    return flt, norm.from_ns, norm.to_ns


def _build_can_query_request(
    proto_pb: Any,
    *,
    direction: str = "forward",
    after_seq: Optional[int] = None,
    before_seq: Optional[int] = None,
    limit: int = 500,
    scan_limit_chunks: Optional[int] = None,
    **filter_kwargs: Any,
) -> Tuple[Any, int]:
    if direction not in ("forward", "backward"):
        raise ValueError(f"direction must be 'forward' or 'backward', got {direction!r}")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 0 or limit > 2000:
        raise ValueError(f"limit must be an integer in 0..2000, got {limit!r}")
    if after_seq is not None and (isinstance(after_seq, bool) or not isinstance(after_seq, int) or after_seq < 0):
        raise ValueError(f"after_seq must be a non-negative integer, got {after_seq!r}")
    if before_seq is not None and (isinstance(before_seq, bool) or not isinstance(before_seq, int) or before_seq < 1):
        raise ValueError(f"before_seq must be a positive integer, got {before_seq!r}")
    if scan_limit_chunks is not None and (
        isinstance(scan_limit_chunks, bool) or not isinstance(scan_limit_chunks, int) or scan_limit_chunks < 0 or scan_limit_chunks > 256
    ):
        raise ValueError(f"scan_limit_chunks must be an integer in 0..256, got {scan_limit_chunks!r}")

    flt, _, _ = _build_can_filter(proto_pb, **filter_kwargs)
    pb_dir = (
        proto_pb.CAN_SCAN_DIRECTION_BACKWARD
        if direction == "backward"
        else proto_pb.CAN_SCAN_DIRECTION_FORWARD
    )
    # Protobuf limit=0 means server default (500); send 1 when caller explicitly asked for 0 and truncate on return.
    wire_limit = 1 if limit == 0 else limit
    req = proto_pb.QueryCanFramesRequest(
        filter=flt,
        direction=pb_dir,
        limit=wire_limit,
        scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
    )
    if after_seq is not None:
        req.after_seq = after_seq
    if before_seq is not None:
        req.before_seq = before_seq
    return req, limit


def _build_can_buckets_request(
    proto_pb: Any,
    *,
    bucket_count: int = 120,
    scan_limit_chunks: Optional[int] = None,
    after_seq: Optional[int] = None,
    exact: bool = False,
    **filter_kwargs: Any,
) -> Tuple[Any, Optional[int], Optional[int]]:
    if isinstance(bucket_count, bool) or not isinstance(bucket_count, int) or bucket_count < 1 or bucket_count > 500:
        raise ValueError(f"bucket_count must be an integer in 1..500, got {bucket_count!r}")
    if after_seq is not None and (isinstance(after_seq, bool) or not isinstance(after_seq, int) or after_seq < 0):
        raise ValueError(f"after_seq must be a non-negative integer, got {after_seq!r}")
    if scan_limit_chunks is not None and (
        isinstance(scan_limit_chunks, bool) or not isinstance(scan_limit_chunks, int) or scan_limit_chunks < 0 or scan_limit_chunks > 256
    ):
        raise ValueError(f"scan_limit_chunks must be an integer in 0..256, got {scan_limit_chunks!r}")
    if not isinstance(exact, bool):
        raise TypeError("exact must be a bool")

    flt, eff_from_ns, eff_to_ns = _build_can_filter(proto_pb, **filter_kwargs)
    req = proto_pb.GetCanBucketsRequest(
        filter=flt,
        bucket_count=bucket_count,
        scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
        exact=exact,
    )
    if eff_from_ns is not None:
        req.from_ns = eff_from_ns
    if eff_to_ns is not None:
        req.to_ns = eff_to_ns
    if after_seq is not None:
        req.after_seq = after_seq
    return req, eff_from_ns, eff_to_ns


def _build_can_latest_request(
    proto_pb: Any,
    *,
    max_keys: int = 4096,
) -> Any:
    if isinstance(max_keys, bool) or not isinstance(max_keys, int) or max_keys < 1 or max_keys > 65536:
        raise ValueError(f"max_keys must be an integer in 1..65536, got {max_keys!r}")
    return proto_pb.GetCanLatestRequest(max_keys=max_keys)


def _build_can_j1939_messages_request(
    proto_pb: Any,
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    pgn: Optional[int] = None,
    pgns: Optional[Sequence[int]] = None,
    pgn_prefix: Optional[str] = None,
    sa: Optional[int] = None,
    sas: Optional[Sequence[int]] = None,
    da: Optional[int] = None,
    das: Optional[Sequence[int]] = None,
    da_kind: Optional[str] = None,
    transport: Optional[str] = None,
    transports: Optional[Sequence[str]] = None,
    status: Optional[str] = None,
    statuses: Optional[Sequence[str]] = None,
    from_ns: Optional[int] = None,
    to_ns: Optional[int] = None,
    from_ms: Optional[float] = None,
    to_ms: Optional[float] = None,
    direction: str = "forward",
    after_at_ns: Optional[int] = None,
    after_seq: Optional[int] = None,
    before_at_ns: Optional[int] = None,
    before_seq: Optional[int] = None,
    limit: int = 500,
    scan_limit_chunks: Optional[int] = None,
) -> Tuple[Any, int]:
    q = normalize_can_j1939_query_args(
        network=network,
        networks=networks,
        pgn=pgn,
        pgns=pgns,
        pgn_prefix=pgn_prefix,
        sa=sa,
        sas=sas,
        da=da,
        das=das,
        da_kind=da_kind,  # type: ignore[arg-type]
        transport=transport,
        transports=transports,
        status=status,
        statuses=statuses,
        from_ns=from_ns,
        to_ns=to_ns,
        from_ms=from_ms,
        to_ms=to_ms,
        direction=direction,
        after_at_ns=after_at_ns,
        after_seq=after_seq,
        before_at_ns=before_at_ns,
        before_seq=before_seq,
        limit=limit,
        scan_limit_chunks=scan_limit_chunks,
        max_limit=2000,
        min_scan_limit_chunks=0,
        max_scan_limit_chunks=256,
        error_cls=ValueError,
    )
    norm = q.filter
    tr_vals: List[int] = [
        getattr(proto_pb, f"CAN_J1939_TRANSPORT_{name.upper()}") for name in (q.transports or ())
    ]
    st_vals: List[int] = [
        getattr(proto_pb, f"CAN_J1939_MESSAGE_STATUS_{name.upper()}") for name in (q.statuses or ())
    ]

    flt = proto_pb.CanJ1939MessageFilter()
    if norm.networks is not None:
        flt.networks.extend(sorted(norm.networks))
    if norm.pgns is not None:
        flt.pgns.extend(sorted(norm.pgns))
    if q.pgn_prefix:
        flt.pgn_prefix = q.pgn_prefix
    if norm.sas is not None:
        flt.sas.extend(sorted(norm.sas))
    if norm.das is not None:
        flt.das.extend(sorted(norm.das))
    if norm.da_kind is not None:
        flt.da_kind = norm.da_kind
    if tr_vals:
        flt.transports.extend(tr_vals)
    if st_vals:
        flt.statuses.extend(st_vals)
    if norm.from_ns is not None:
        flt.from_ns = norm.from_ns
    if norm.to_ns is not None:
        flt.to_ns = norm.to_ns

    pb_dir = (
        proto_pb.CAN_SCAN_DIRECTION_BACKWARD
        if q.direction == "backward"
        else proto_pb.CAN_SCAN_DIRECTION_FORWARD
    )
    wire_limit = 1 if q.limit == 0 else q.limit
    req = proto_pb.QueryCanJ1939MessagesRequest(
        filter=flt,
        direction=pb_dir,
        limit=wire_limit,
        scan_limit_chunks=0 if q.scan_limit_chunks is None else q.scan_limit_chunks,
    )
    if q.after_at_ns is not None:
        req.after_at_ns = q.after_at_ns
    if q.after_seq is not None:
        req.after_seq = q.after_seq
    if q.before_at_ns is not None:
        req.before_at_ns = q.before_at_ns
    if q.before_seq is not None:
        req.before_seq = q.before_seq
    return req, q.limit
