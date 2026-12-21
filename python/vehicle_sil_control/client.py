# SPDX-License-Identifier: MIT
"""A client of the vehicle-sil Control API v1 (gRPC)."""
from __future__ import annotations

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
from .can_log import normalize_can_filter_args, normalize_can_j1939_query_args
from .grpc_helpers import (
    REASON_KEY,
    RUN_KEY,
    add_proto_peer_write,
    build_can_filter_proto,
    can_buckets_from_proto as _can_buckets_from_proto,
    can_frames_from_proto as _can_frames_from_proto,
    can_j1939_message_detail_from_proto as _can_j1939_message_detail_from_proto,
    can_j1939_messages_from_proto as _can_j1939_messages_from_proto,
    can_latest_from_proto as _can_latest_from_proto,
    can_summary_from_proto as _can_summary_from_proto,
    enum_name as _enum_name,
    from_proto_value as _value,
    proto_target_fields,
    to_proto_value,
    trailing_reason,
)
from .protocol import REASON_RUN_CHANGED, REASON_RUN_REQUIRED, STEP_MS_MAX
from .sim_time import NS_PER_MS as _NS_PER_MS, SimTime, require_sim_time

Number = Union[bool, int, float]
WriteValue = Union[bool, int, float, str]
_DEFAULT_LATE: Any = object()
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
        "hint: simulation time already passed `at`; while paused, omit `at` (for the next step), "
        "pass `at=now + ms(...)`, or pass `late='apply_next'`"
    ),
    "invalid": (
        "hint: check variable name, type, bounds, or writability (output variables cannot be written; "
        "inspect schema via `check_config()` or `c.peer(name).schema`)"
    ),
    "rejected": (
        "hint: the ECU rejected the write (e.g., parameter written after step 0 or setter threw); "
        "write parameters while paused before the first step"
    ),
    "disconnected": "hint: the target peer disconnected before applying the write",
    "unknown": "hint: the target peer is no longer tracked by the server",
    "cancelled": (
        "hint: the write was cancelled before completion (for example, the simulation ended); "
        "check applied_writes (None means unknown)"
    ),
    "busy": "hint: the target peer's write queue was full; retry after advancing simulation time",
    "sent": (
        "hint: the peer has not acknowledged the write yet; verify the peer is connected and responsive"
    ),
    "queued": (
        "hint: the write is queued but has not been applied yet; advance simulation time "
        "(e.g. `c.sim.step_and_wait(...)`) or use `c.write_and_apply(..., step=...)`"
    ),
}


class WriteError(ControlError):
    """One or more target peers failed to apply (or queue) a write operation.

    Attributes:
        operation: The `Operation` returned by the server.
        failed: Non-empty list of failing `Target` results (`peer`, `status`, `reason`).
    """

    def __init__(
        self,
        operation: "Operation",
        failed: Sequence["Target"],
        message: Optional[str] = None,
    ) -> None:
        self.operation = operation
        self.failed: List[Target] = list(failed)
        reason = self.failed[0].status if self.failed else ""
        if message is None:
            parts = [
                f"{t.peer}: {t.status}" + (f" ({t.reason})" if t.reason else "")
                for t in self.failed
            ]
            summary = f"write operation {operation.seq} failed: " + "; ".join(parts)
            hints: List[str] = []
            seen_hints: set[str] = set()
            for t in self.failed:
                hint = _WRITE_STATUS_HINTS.get(t.status)
                if hint and hint not in seen_hints:
                    seen_hints.add(hint)
                    hints.append(hint)
            message = "\n".join([summary, *hints]) if hints else summary
        super().__init__(grpc.StatusCode.FAILED_PRECONDITION, message, reason=reason)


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
        """Whether the operation finished and every target reached `"applied"`."""
        return self.done and all(t.status == "applied" for t in self.targets)

    def failed_targets(self, *, allow_queued: bool = False) -> List[Target]:
        """Return targets whose status is not acceptable (`"applied"`, or also `"queued"` when `allow_queued=True`)."""
        ok_statuses = ("applied", "queued") if allow_queued else ("applied",)
        return [t for t in self.targets if t.status not in ok_statuses]

    def raise_for_status(self, *, allow_queued: bool = False) -> "Operation":
        """Raise `WriteError` if any target failed (or has not applied yet unless `allow_queued=True`). Returns `self`."""
        failed = self.failed_targets(allow_queued=allow_queued)
        if failed:
            raise WriteError(self, failed)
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
    values: Dict[str, Number]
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
    values: Dict[str, Values]  # peer -> its latest live sample; disconnected peers and peers without a sample (or agent) are omitted
    consistent: bool
    settled: bool = False
    peers: Dict[str, PeerSnapshot] = dataclasses.field(default_factory=dict)
    run: Optional[str] = None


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


@dataclasses.dataclass(frozen=True, slots=True)
class _InvalidatedPeer:
    """Terminal per-peer generation mismatch stored in `_bound_peers` (no silent rebind)."""
    reason: str
    message: str

    def to_error(self) -> ControlError:
        return ControlError(grpc.StatusCode.FAILED_PRECONDITION, self.message, reason=self.reason)


_PeerBindingEntry = Union[_BoundPeerDefinition, _InvalidatedPeer]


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


def _peer(p) -> Peer:
    step = SimTime(p.step_ns) if p.step_ns > 0 else None
    sample_period = SimTime(p.sample_period_ns) if p.has_agent else None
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
        named,
        _enums=bound.enum_maps,
    )


def _decode_bound_availability(
    bound: _BoundPeerDefinition,
    raw_availability: Sequence[int],
    *,
    builtin: bool = True,
) -> Dict[str, _AvailabilityName]:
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
    if builtin:
        return full
    return {var.name: full[var.name] for var in bound.schema if not var.builtin}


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
    """Adds the same metadata to every call ("authorization: Bearer <token>", "vehicle-sil-run: <ID>")."""

    def __init__(self, metadata: Sequence[tuple]):
        self._metadata = list(metadata)

    def _details(self, details):
        metadata = list(details.metadata or []) + self._metadata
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


def _resolve_late_policy(late: str) -> int:
    if late == "reject":
        return pb.LATE_POLICY_REJECT
    if late == "apply_next":
        return pb.LATE_POLICY_APPLY_NEXT
    if late == "apply":
        raise ValueError(
            "late must be 'reject' or 'apply_next', got 'apply' "
            "(hint: the Python SDK uses 'apply_next', not the GUI API's 'apply')"
        )
    raise ValueError(f"late must be 'reject' or 'apply_next', got {late!r}")


def _resolve_wait_until(until: str) -> int:
    if until == "done":
        return pb.WAIT_FOR_DONE
    if until == "queued":
        return pb.WAIT_FOR_QUEUED
    raise ValueError(f"until must be 'done' or 'queued', got {until!r}")


class _Simulation:
    """Time control (only when the server coordinates the simulation)."""

    def __init__(self, control: "Control"):
        self._c = control

    def time(self) -> TimeState:
        """Return the current `TimeState` of the simulation."""
        return _time(self._c._call(self._c._stub.GetTime, pb.GetTimeRequest()))

    def pause(self, at: Optional[SimTime] = None) -> TimeState:
        """Pause immediately (`at=None`) or schedule a pause at `at` (`SimTime`; replaces any earlier
        `pause_target`; `at` is rounded up to whole milliseconds and then up to the controller's
        time step). Does not resume from a normal post-start pause (only `--start-paused` before
        step 0 advances when `at > ms(0)`); use `run_until(at)` to advance to `at` and pause."""
        at_t = require_sim_time(at, name="at", allow_none=True)
        request = pb.PauseRequest() if at_t is None else pb.PauseRequest(at_ns=at_t.ns)
        return _time(self._c._call(self._c._stub.Pause, request))

    def resume(self) -> TimeState:
        """Resume the simulation and clear any planned `pause_target` (last call wins)."""
        return _time(self._c._call(self._c._stub.Resume, pb.ResumeRequest()))

    def run_until(self, at: SimTime) -> TimeState:
        """Advance to `at` (`SimTime`; resuming if paused before `at`) and pause there. Returns once
        accepted (call `wait_paused()` or `run_until_and_wait()` to wait until the simulation stands
        still); `at` is rounded up to whole milliseconds and then up to the controller's time step."""
        at_t = require_sim_time(at, name="at")
        assert at_t is not None
        return _time(self._c._call(self._c._stub.RunUntil, pb.RunUntilRequest(at_ns=at_t.ns)))

    def run_until_and_wait(self, at: SimTime, *, timeout: Optional[float] = None) -> TimeState:
        """Advance to `at` (`SimTime`), wait until paused, and return the settled `TimeState`."""
        at_t = require_sim_time(at, name="at")
        assert at_t is not None
        wait_timeout = _validate_optional_timeout(timeout)
        self.run_until(at_t)
        return self.wait_paused(timeout=30.0 if wait_timeout is None else wait_timeout)

    def step(self, duration: SimTime) -> TimeState:
        """Advance by `duration` (`SimTime`) from the current paused time and pause again (valid only
        while paused; raises ControlError FAILED_PRECONDITION otherwise). Returns once accepted (call
        `wait_paused()` or `step_and_wait()` to wait until paused); the stop time is rounded up to
        whole milliseconds and then up to the controller's time step."""
        dur = require_sim_time(duration, name="duration")
        assert dur is not None
        return _time(self._c._call(self._c._stub.Step, pb.StepRequest(duration_ns=dur.ns)))

    def step_and_wait(self, duration: SimTime, *, timeout: Optional[float] = None) -> TimeState:
        """Advance by `duration` (`SimTime`), wait until paused, and return the settled `TimeState`."""
        dur = require_sim_time(duration, name="duration")
        assert dur is not None
        wait_timeout = _validate_optional_timeout(timeout)
        self.step(dur)
        return self.wait_paused(timeout=30.0 if wait_timeout is None else wait_timeout)

    def set_speed(self, speed: Optional[float]) -> TimeState:
        """Set simulation speed (simulation seconds per wall-clock second; `None` for max speed)."""
        request = pb.SetSpeedRequest() if speed is None else pb.SetSpeedRequest(speed=speed)
        return _time(self._c._call(self._c._stub.SetSpeed, request))

    def wait_paused(self, timeout: float = 30.0) -> TimeState:
        """Wait up to `timeout` wall-clock seconds until the simulation pauses, returning its `TimeState`."""
        timeout_ms = max(1, int(timeout * 1000)) if timeout > 0 else 0
        return _time(self._c._call(self._c._stub.WaitPaused, pb.WaitPausedRequest(timeout_ms=timeout_ms),
                                   timeout=timeout + 5))

    def stop(self, reason: str = "") -> TimeState:
        """Stop the simulation (`reason` is recorded in the audit log if enabled)."""
        return _time(self._c._call(self._c._stub.Stop, pb.StopRequest(reason=reason)))


def _is_eligible_step_until_snapshot(
    snap: Snapshot,
    *,
    start_time: SimTime,
    deadline_sim: SimTime,
) -> bool:
    """Whether `snap` is a verified paused, settled, in-budget observation for `step_until()`."""
    return (
        snap.time.available
        and snap.consistent
        and snap.settled
        and start_time <= snap.time.now <= deadline_sim
    )


class Control:
    """A connection to a control server.

        with Control("127.0.0.1:8510") as c:
            c.sim.pause(); c.sim.wait_paused()
            seq = c.write({"Body": {"cabin.parking_brake": True}}, at=c.sim.time().now + ms(10))
            c.wait(seq, until="queued")
            c.sim.step(ms(100)); c.sim.wait_paused()

    Making one does not connect. The first call (or watch) checks that the server is of this
    client's vehicle-sil release (__version__) and refuses another with ControlError.

    A Control bound to a run (`run`, or `Control.for_current_run()`) acts on that run only: once
    the server at the address belongs to another run (a launcher with `serve` runs one after
    another), every call but `ping()` and `current_run()` is refused with ControlError, `reason`
    "run-changed". gRPC connects again by itself to whatever server listens at the address, so
    without a run a Control may reach a later run there (a server that requires the run refuses
    it with "run-required").
    """

    def __init__(self, address: str, timeout: float = 10.0, token: Optional[str] = None,
                 root_certificates: Optional[bytes] = None, tls: bool = False, run: Optional[str] = None):
        """`token`: a bearer token of the server's credentials. `root_certificates`: PEM bytes of
        the roots the server's certificate must chain to (set: TLS). `tls` without
        root_certificates: TLS with the system's root certificates. `run`: the ID of the run the
        calls are for (sent as the metadata "vehicle-sil-run"; the launcher's events and
        `current_run()` tell it). It is no credential: the token decides what a client may do."""
        if root_certificates is not None or tls:
            self._channel = grpc.secure_channel(address, grpc.ssl_channel_credentials(root_certificates))
        else:
            self._channel = grpc.insecure_channel(address)
        if run is not None and not run:
            raise ValueError("run is the ID of a run (None: calls name no run), not an empty string")
        self.run = run  # the run the calls are for (None: they name none)
        metadata = ([("authorization", f"Bearer {token}")] if token else []) + ([(RUN_KEY, run)] if run else [])
        if metadata:
            self._channel = grpc.intercept_channel(self._channel, _MetadataInterceptor(metadata))
        self._stub = rpc.ControlServiceStub(self._channel)
        self._timeout = timeout
        self._closed = False
        self._defs_lock = threading.Lock()
        self._bound_peers: Dict[str, _PeerBindingEntry] = {}
        self._checked_no_agent: set[str] = set()
        self._all_peers_discovered = False
        self._prepared_peers: Mapping[str, Peer] = MappingProxyType({})
        self._start_catalog: Optional[Mapping[str, int]] = None
        self._checked = False  # the server's release was compared with this client's (_check_release)
        self._check_lock = threading.Lock()
        self.sim = _Simulation(self)

    @property
    def prepared_peers(self) -> Mapping[str, Peer]:
        """Immutable map of validated expected peers captured during `run.control()` startup preparation."""
        return self._prepared_peers

    @classmethod
    def for_current_run(cls, address: str, **options) -> "Control":
        """A Control bound to the run that the server at `address` belongs to now (one Ping), so
        that its calls never reach a later run at the same address. `options` are those of
        Control() but `run`. ControlError FAILED_PRECONDITION if the server belongs to no run.

            with Control.for_current_run("127.0.0.1:8510") as c:
                c.sim.stop()   # this run, or ControlError "run-changed" once another has begun"""
        if "run" in options:
            raise TypeError("for_current_run() finds the run itself: give the ID to Control(run=...) instead")
        with cls(address, **options) as probe:
            run = probe.current_run()
        if not run:
            raise ControlError(grpc.StatusCode.FAILED_PRECONDITION,
                               f"the control server at {address} belongs to no run, so a client cannot be bound to one")
        return cls(address, run=run, **options)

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

    def _check_release(self, timeout: Optional[float] = None, *, check_run: bool = True) -> None:
        """Before the first call: verify the server's protocol version, vehicle-sil release, and
        (when `self.run` is set and `check_run` is True) explicit `PingReply.run == self.run` match
        (one Ping, once per Control; a Ping that fails or mismatches is tried again at the next call)."""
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
            if self.run is not None and reply.run != self.run:
                if check_run:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"the call is for the run '{self.run}', but the control server belongs to run '{reply.run}'",
                        reason=REASON_RUN_CHANGED,
                    )
                # Ping/current_run are allowed on another run, but do not mark _checked=True.
                return
            with self._defs_lock:
                self._ensure_open()
                self._checked = True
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
        self._ensure_open()
        self._check_release(check_run=check_run)
        return self._invoke(method, request, timeout=self._timeout if timeout is None else timeout)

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

    def _invalidate_peer_if_bound(
        self,
        name: str,
        expected: _BoundPeerDefinition,
        *,
        reason: str,
        message: str,
    ) -> ControlError:
        """Persistently invalidate `name` in `_bound_peers` if still bound to `expected`."""
        with self._defs_lock:
            existing = self._bound_peers.get(name)
            if isinstance(existing, _InvalidatedPeer):
                return existing.to_error()
            if existing is expected or (
                isinstance(existing, _BoundPeerDefinition)
                and existing.connection_id == expected.connection_id
                and existing.incarnation == expected.incarnation
            ):
                inv = _InvalidatedPeer(reason=reason, message=message)
                self._bound_peers[name] = inv
                self._checked_no_agent.discard(name)
                return inv.to_error()
        return ControlError(grpc.StatusCode.FAILED_PRECONDITION, message, reason=reason)

    def _publish_bound_definitions(
        self,
        candidates: Mapping[str, _BoundPeerDefinition],
        *,
        no_agent_rows: Sequence[str] = (),
        no_agent_names: Sequence[str] = (),
        mark_all_discovered: bool = False,
    ) -> None:
        """Atomically validate and publish immutable peer definitions under minimal in-memory lock."""
        with self._defs_lock:
            self._ensure_open()
            first_error: Optional[ControlError] = None
            for name, cand in candidates.items():
                existing = self._bound_peers.get(name)
                if existing is None:
                    continue
                if isinstance(existing, _InvalidatedPeer):
                    if first_error is None:
                        first_error = existing.to_error()
                    continue
                if cand.connection_id > existing.connection_id:
                    inv = _InvalidatedPeer(
                        reason="connection-changed",
                        message=(
                            f"peer {name!r} connection_id changed from {existing.connection_id} to "
                            f"{cand.connection_id} within the same run; start a new run instead of reusing this Control"
                        ),
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
                if cand.connection_id < existing.connection_id:
                    # Stale late-arriving ListPeers from a concurrent first read (older connection_id):
                    # fail ONLY this stale caller without poisoning the newer healthy binding.
                    if first_error is None:
                        first_error = ControlError(
                            grpc.StatusCode.FAILED_PRECONDITION,
                            f"peer {name!r} connection_id changed from {existing.connection_id} to "
                            f"{cand.connection_id} within the same run; start a new run instead of reusing this Control",
                            reason="connection-changed",
                        )
                    continue
                if existing.incarnation != cand.incarnation:
                    inv = _InvalidatedPeer(
                        reason="incarnation-changed",
                        message=(
                            f"peer {name!r} incarnation changed from {existing.incarnation!r} to "
                            f"{cand.incarnation!r} within the same run; start a new run instead of reusing this Control"
                        ),
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
                if existing.schema != cand.schema:
                    inv = _InvalidatedPeer(
                        reason="schema-changed",
                        message=(
                            f"peer {name!r} schema changed within the same generation "
                            f"(incarnation={existing.incarnation!r}, connection_id={existing.connection_id})"
                        ),
                    )
                    self._bound_peers[name] = inv
                    self._checked_no_agent.discard(name)
                    if first_error is None:
                        first_error = inv.to_error()
                    continue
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
            for name, cand in candidates.items():
                if name not in self._bound_peers:
                    self._bound_peers[name] = cand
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
    ) -> set[str]:
        """Resolve and bind full `PeerInfo` via one `ListPeers` RPC (outside `_defs_lock`).

        Returns the set of participant names present in `ListPeersReply`.
        """
        rem = _remaining_from_deadline(deadline, label=label)
        reply = self._invoke(self._stub.ListPeers, pb.ListPeersRequest(), timeout=rem)
        self._ensure_open()
        with self._defs_lock:
            existing_names = frozenset(self._bound_peers.keys())
            invalidated_names = frozenset(
                k for k, v in self._bound_peers.items() if isinstance(v, _InvalidatedPeer)
            )

        target_set = set(target_peers) if target_peers is not None else None
        seen_names: set[str] = set()
        candidates: Dict[str, _BoundPeerDefinition] = {}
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
            has_agent_evidence = bool(raw_p.has_agent) or int(getattr(raw_p, "connection_id", 0)) != 0
            if name in invalidated_names:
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
            no_agent_rows=no_agent_rows,
            no_agent_names=no_agent_found,
            mark_all_discovered=(target_peers is None),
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
            bound: Optional[_BoundPeerDefinition] = entry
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
                bound = entry

        reply = self._invoke(
            self._stub.GetValues,
            pb.GetValuesRequest(peer=peer),
            timeout=_remaining_from_deadline(deadline, label="values"),
        )
        self._ensure_open()
        if not reply.has_values:
            if bound is not None and reply.incarnation and reply.incarnation != bound.incarnation:
                raise self._invalidate_peer_if_bound(
                    peer,
                    bound,
                    reason="incarnation-changed",
                    message=(
                        f"peer {peer!r} incarnation changed from {bound.incarnation!r} to "
                        f"{reply.incarnation!r} within the same run; start a new run instead of reusing this Control"
                    ),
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
        if reply.incarnation != bound.incarnation:
            raise self._invalidate_peer_if_bound(
                peer,
                bound,
                reason="incarnation-changed",
                message=(
                    f"peer {peer!r} incarnation changed from {bound.incarnation!r} to "
                    f"{reply.incarnation!r} within the same run; start a new run instead of reusing this Control"
                ),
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
        After `sim.wait_paused()`, `consistent` says that the values are those of the time the
        simulation stands still at, and `settled` says that every connected virtual-time peer with
        a sample scheduled at `time.now` has already delivered it. Pass `settle=True` to wait
        deterministically on the server (bounded by `timeout`, default 30 s) for scheduled samples
        at `time.now` before replying. With `builtin=False`, each peer's `Values` and
        `PeerSnapshot.availability` include only application-declared variables (`not v.builtin`),
        after validating all raw wire values and availability entries against the full bound schema."""
        if isinstance(peers, (str, bytes)):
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
        expected_peer_set = set(expected_peers)
        explicit = len(expected_peers) > 0

        budget = _validate_optional_timeout(timeout)
        effective_budget: Optional[float] = budget if budget is not None else (30.0 if settle else self._timeout)
        deadline = (_time_mod.monotonic() + effective_budget) if effective_budget is not None else None

        self._ensure_open()
        self._check_release(timeout=_remaining_from_deadline(deadline, label="snapshot"), check_run=True)

        # Bind missing definitions strictly BEFORE GetSnapshot so steady-state reads issue 0 ListPeers.
        with self._defs_lock:
            self._ensure_open()
            self._check_not_invalidated_locked(expected_peers if explicit else None)
            if explicit:
                missing_pre = [
                    name
                    for name in expected_peers
                    if name not in self._bound_peers and name not in self._checked_no_agent
                ]
                need_all_pre = False
            else:
                missing_pre = []
                need_all_pre = not self._all_peers_discovered

        if explicit and missing_pre:
            self._resolve_and_bind_peers(missing_pre, deadline=deadline, label="snapshot")
        elif need_all_pre:
            self._resolve_and_bind_peers(None, deadline=deadline, label="snapshot")

        reply = None
        bound_snapshot: Dict[str, _BoundPeerDefinition] = {}
        seen_peers: set[str] = set()
        for attempt in range(2):
            with self._defs_lock:
                self._ensure_open()
                self._check_not_invalidated_locked(expected_peers if explicit else None)
                bound_snapshot = {
                    k: v
                    for k, v in self._bound_peers.items()
                    if isinstance(v, _BoundPeerDefinition)
                }

            rem = _remaining_from_deadline(deadline, label="snapshot")
            if settle:
                settle_s = 30.0 if rem is None else rem
                settle_timeout_ms = min(0xFFFFFFFF, max(1, int(math.ceil(settle_s * 1000.0))))
            else:
                settle_timeout_ms = 0
            reply = self._invoke(
                self._stub.GetSnapshot,
                pb.GetSnapshotRequest(peers=expected_peers, settle_timeout_ms=settle_timeout_ms),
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
                has_agent_evidence = (
                    bool(v.connected)
                    or bool(v.incarnation)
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
                _remaining_from_deadline(deadline, label="snapshot")
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot returned unbound agent peer(s): {', '.join(repr(p) for p in unbound_agents)}",
                    reason="unbound-peer",
                )
            # Never decode pre-fetched values using post-hoc definitions: discard this reply.
            # If another thread already bound all `unbound_agents`, reuse those definitions directly
            # on attempt 1 (0 extra ListPeers); otherwise resolve via ListPeers first.
            with self._defs_lock:
                self._ensure_open()
                self._check_not_invalidated_locked(expected_peers if explicit else None)
                still_missing = [p for p in unbound_agents if p not in self._bound_peers]
            if still_missing:
                resolve_targets = [p for p in expected_peers if p not in bound_snapshot] if explicit else None
                self._resolve_and_bind_peers(resolve_targets, deadline=deadline, label="snapshot")
                with self._defs_lock:
                    self._ensure_open()
                    self._check_not_invalidated_locked(expected_peers if explicit else None)
                    still_unbound = [p for p in unbound_agents if p not in self._bound_peers]
                if still_unbound:
                    self._ensure_open()
                    _remaining_from_deadline(deadline, label="snapshot")
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"GetSnapshot returned unbound peer(s) missing valid PeerInfo in ListPeers: "
                        f"{', '.join(repr(p) for p in still_unbound)}",
                        reason="unbound-peer",
                    )

        assert reply is not None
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

        for v in reply.values:
            if reply.settled and not v.settled:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    f"GetSnapshot returned settled=True while peer {v.peer!r} has settled=False",
                    reason="invalid-snapshot",
                )
            bound = bound_snapshot.get(v.peer)
            if bound is not None and (v.connected or v.incarnation):
                if v.incarnation != bound.incarnation:
                    raise self._invalidate_peer_if_bound(
                        v.peer,
                        bound,
                        reason="incarnation-changed",
                        message=(
                            f"peer {v.peer!r} incarnation changed from {bound.incarnation!r} to "
                            f"{v.incarnation!r} within the same run; start a new run instead of reusing this Control"
                        ),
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
                matched_bound = bound is not None and v.incarnation == bound.incarnation
                peer_snapshots[v.peer] = PeerSnapshot(
                    peer=v.peer,
                    incarnation=v.incarnation,
                    connected=False,
                    virtual_time=bool(v.virtual_time),
                    values=None,
                    settled=bool(v.settled),
                    availability={},
                    connection_id=bound.connection_id if matched_bound else 0,
                    _schema_names=bound.schema_names if matched_bound else frozenset(),
                )
                continue

            assert bound is not None
            peer_avail = _decode_bound_availability(bound, v.availability, builtin=builtin)
            peer_vals: Optional[Values] = None
            if v.HasField("snapshot"):
                if reply.consistent and v.virtual_time and v.snapshot.time_ns > reply.time.now_ns:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        f"GetSnapshot returned consistent=True with future virtual-time sample for peer {v.peer!r} "
                        f"(sample_ns={v.snapshot.time_ns} > now_ns={reply.time.now_ns})",
                        reason="invalid-snapshot",
                    )
                peer_vals = _decode_bound_values(
                    bound,
                    v.snapshot.time_ns,
                    v.snapshot.sequence,
                    v.snapshot.values,
                    builtin=builtin,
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

        with self._defs_lock:
            self._ensure_open()
            self._check_not_invalidated_locked(tuple(seen_peers) if explicit else None)
        _remaining_from_deadline(deadline, label="snapshot")

        return Snapshot(
            _time(reply.time),
            values,
            bool(reply.consistent),
            bool(reply.settled),
            peer_snapshots,
            run=self.run,
        )

    def write(
        self,
        writes: Mapping[str, Mapping[str, WriteValue]],
        at: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = "reject",
    ) -> int:
        """Writes {peer: {variable: value}}; returns the operation's sequence number.

        Enum variables accept either their integer value or item name (`str`); the server resolves
        item names against the target incarnation's schema.
        `at` is a `SimTime` (None: the next step; after a pause set `at > sim.time().now`
        except in the `--start-paused` pre-start hold). `late` decides what happens if `at` has
        already passed when a peer receives the write: `"reject"` (default) leaves the variable
        unchanged with `Target.status == "late"`, while `"apply_next"` applies it in the next step
        with `Target.status == "applied"` and `Target.late == True`."""
        at_t = require_sim_time(at, name="at", allow_none=True)
        pb_late = _resolve_late_policy(late)
        request = pb.WriteRequest(late=pb_late)
        if at_t is not None:
            request.at_ns = at_t.ns
        for peer, variables in writes.items():
            for name, value in variables.items():
                add_proto_peer_write(request, peer, name, value, pb)
        return self._call(self._stub.Write, request).seq

    def write_and_apply(
        self,
        writes: Mapping[str, Mapping[str, WriteValue]],
        *,
        at: Optional[Union[SimTime, Literal["next"]]] = "next",
        step: Optional[SimTime] = None,
        until: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = _DEFAULT_LATE,  # type: ignore[assignment]
        timeout: Optional[float] = None,
    ) -> Operation:
        """Write variables, optionally advance simulation time via `step` or `until`, wait until applied, and raise `WriteError` on failure.

        `at` defaults to `"next"` (equivalent to `at=None`): it targets each peer's next applicable
        step boundary with `late="apply_next"` (unless `late` is explicitly overridden), working
        cleanly at `t=0` pre-Step-0, `t=0` post-Step-0, and paused `t=P` without `at=now + ns(1)`
        arithmetic. When an explicit `SimTime` is passed for `at`, `late` defaults to `"reject"`
        to preserve strict timestamp validation.

        When `step` or `until` is provided (mutually exclusive):
        1. Pre-validates `at`, `late`, `step` (`ms(0) < step <= ms(STEP_MS_MAX)`) or `until`
           (`ms(0) <= until <= ms(STEP_MS_MAX)`), checks `sim.time()` (paused for `step`; available
           and not ended for `until`, and advancing past `now` once Step 0 has run), and verifies
           explicit `at` (when `TimeState.time_step` is reported) does not lie beyond the target
           pause time so invalid arguments or an unreachable `at` never leak a queued write into an
           ECU or hang waiting for `done`.
        2. Sends the write and waits until `until="queued"`.
        3. Calls `raise_for_status(allow_queued=True)` so invalid/late/rejected targets fail immediately
           instead of hanging until timeout.
        4. Advances via `sim.step_and_wait(step)` or `sim.run_until_and_wait(until)`.
        5. Waits until `until="done"` and calls `raise_for_status()`.

        When both `step` and `until` are `None`: sends the write, waits until `until="done"`, and
        calls `raise_for_status()`.
        """
        if at is None or at == "next":
            at_is_next = True
            at_t: Optional[SimTime] = None
        elif isinstance(at, str):
            raise ValueError(f"at must be a SimTime, 'next', or None, got {at!r}")
        else:
            at_is_next = False
            at_t = require_sim_time(at, name="at")

        step_t = require_sim_time(step, name="step", allow_none=True)
        until_t = require_sim_time(until, name="until", allow_none=True)
        if step_t is not None and until_t is not None:
            raise ValueError("pass at most one of step and until")

        if late is _DEFAULT_LATE:
            effective_late: Literal["reject", "apply_next"] = "apply_next" if at_is_next else "reject"
        else:
            _resolve_late_policy(late)
            effective_late = late

        if step_t is not None:
            if step_t <= SimTime(0):
                raise ValueError(f"step must be positive, got {step_t}")
            step_ms = (step_t.ns + _NS_PER_MS - 1) // _NS_PER_MS
            if step_ms > STEP_MS_MAX:
                raise ValueError(f"step must be at most {STEP_MS_MAX} ms, got {step_t}")
        until_ms: Optional[int] = None
        if until_t is not None:
            if until_t < SimTime(0):
                raise ValueError(f"until must be non-negative, got {until_t}")
            until_ms = (until_t.ns + _NS_PER_MS - 1) // _NS_PER_MS
            if until_ms > STEP_MS_MAX:
                raise ValueError(f"until must be at most {STEP_MS_MAX} ms, got {until_t}")
        budget = _validate_optional_timeout(timeout)
        deadline = (time.monotonic() + budget) if budget is not None else None

        if step_t is not None:
            _remaining_timeout(deadline, default=30.0, label="write_and_apply")
            state = self.sim.time()
            if not state.available:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "write_and_apply(..., step=...) requires time control, which this server does not provide",
                    reason="not-available",
                )
            if not state.paused:
                reason = "not-running" if state.ended else "not-paused"
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "write_and_apply(..., step=...) requires a paused simulation "
                    "(omit step=... while running, or pause first)",
                    reason=reason,
                )
            if at_t is not None and state.time_step is not None and state.time_step > SimTime(0):
                base = (
                    state.pause_target
                    if state.pause_target is not None and state.pause_target > state.now
                    else state.now
                )
                unit_ns = state.time_step.ns
                rounded_ns = ((step_t.ns + unit_ns - 1) // unit_ns) * unit_ns
                step_to = SimTime(base.ns + rounded_ns)
                if at_t > step_to:
                    raise ValueError(
                        f"at ({at_t}) is beyond the stepped pause time ({step_to}; "
                        f"from {base} + rounded step {SimTime(rounded_ns)}): "
                        "increase `step` so the simulation reaches `at`, or omit `step`"
                    )
        elif until_t is not None:
            assert until_ms is not None
            _remaining_timeout(deadline, default=30.0, label="write_and_apply")
            state = self.sim.time()
            if not state.available:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "write_and_apply(..., until=...) requires time control, which this server does not provide",
                    reason="not-available",
                )
            if state.ended:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "write_and_apply(..., until=...) cannot advance because the simulation has ended",
                    reason="not-running",
                )
            until_ms_ns = until_ms * _NS_PER_MS
            if state.time_step is not None and state.time_step > SimTime(0):
                unit_ns = state.time_step.ns
                rounded_until = SimTime(((until_ms_ns + unit_ns - 1) // unit_ns) * unit_ns)
            else:
                rounded_until = SimTime(until_ms_ns)
            if until_t < state.now:
                raise ValueError(
                    f"until ({until_t}) is before current simulation time ({state.now}): "
                    "pass a time after the current simulation time"
                )
            if state.running and rounded_until <= state.now:
                raise ValueError(
                    f"until ({until_t}, rounded to {rounded_until}) does not advance past current simulation "
                    f"time ({state.now}): pass a later `until` or use `step=...`"
                )
            if at_t is not None and state.time_step is not None and state.time_step > SimTime(0):
                if at_t > rounded_until:
                    raise ValueError(
                        f"at ({at_t}) is beyond the target pause time ({rounded_until}): "
                        "increase `until` so the simulation reaches `at`, or omit `until`"
                    )

        seq = self.write(writes, at=at_t, late=effective_late)
        if step_t is not None or until_t is not None:
            queued = self.wait(
                seq,
                until="queued",
                timeout=_remaining_timeout(deadline, default=30.0, label="write_and_apply"),
            )
            queued.raise_for_status(allow_queued=True)
            if step_t is not None:
                self.sim.step_and_wait(
                    step_t,
                    timeout=_remaining_timeout(deadline, default=30.0, label="write_and_apply"),
                )
            else:
                assert until_t is not None
                self.sim.run_until_and_wait(
                    until_t,
                    timeout=_remaining_timeout(deadline, default=30.0, label="write_and_apply"),
                )
        done = self.wait(
            seq,
            until="done",
            timeout=_remaining_timeout(deadline, default=30.0, label="write_and_apply"),
        )
        return done.raise_for_status()

    def step_until(
        self,
        predicate: Callable[[Snapshot], object],
        *,
        step: SimTime,
        max_duration: SimTime,
        peers: Sequence[str] = (),
        builtin: bool = True,
        collect: bool = False,
        timeout: Optional[float] = None,
    ) -> StepUntilResult:
        """Step a paused simulation until `predicate(snapshot)` becomes truthy or `max_duration` elapses.

        Evaluates `predicate(snap)` only on verified snapshots (`snap.time.available`, `snap.consistent`,
        `snap.settled`, and `start_time <= snap.time.now <= start_time + max_duration`), starting with
        an initial `snapshot(peers=peers, builtin=builtin, settle=True)` (`steps == 0`), then repeating
        `sim.step_and_wait(delta)` followed by `snapshot(..., settle=True)`. When `collect=True`,
        `samples` records those same verified snapshots in order; inconsistent, unsettled, or
        out-of-budget snapshots are never passed to `predicate`, never appended to `samples`, and never
        produce `matched=True`.

        Each step `delta` is aligned to the server's controller grid (`TimeState.time_step`) so the
        server's upward grid rounding never advances the simulation past `start_time + max_duration`:
        if the remaining budget is smaller than one `time_step` (or an existing `pause_target > now`
        leaves less than one `time_step` before the deadline), `step_until` stops without issuing
        another `Step` RPC and returns `matched=False`. If advancing is needed and `TimeState.time_step`
        is unavailable, `step_until` fails closed with `ControlError` (`FAILED_PRECONDITION`) before
        sending `Step` (reason `"not-available"`, `"not-running"`, `"not-paused"`, or `"no-time-step"`).

        With `settle=True`, the server deterministically waits (event-driven, no client-side polling)
        for every connected virtual-time peer that schedules a sample at `snap.time.now` (according to
        its step size and `sample_period`), while returning immediately for off-grid steps, unsampled
        steps, disconnected peers, peers without an agent, and non-virtual-time peers.
        """
        if not callable(predicate):
            raise TypeError(f"predicate must be callable, got {type(predicate).__name__}")
        step_t = require_sim_time(step, name="step")
        assert step_t is not None
        if step_t <= SimTime(0):
            raise ValueError(f"step must be positive, got {step_t}")
        max_t = require_sim_time(max_duration, name="max_duration")
        assert max_t is not None
        if max_t < SimTime(0):
            raise ValueError(f"max_duration must be non-negative, got {max_t}")
        if isinstance(peers, (str, bytes)):
            raise TypeError("peers is a sequence of names, not one name: pass [name]")
        if not isinstance(collect, bool):
            raise TypeError(f"collect must be a bool, got {type(collect).__name__}")
        budget = _validate_optional_timeout(timeout)
        deadline = (time.monotonic() + budget) if budget is not None else None

        snap = self.snapshot(
            peers=peers,
            builtin=builtin,
            settle=True,
            timeout=_remaining_timeout(deadline, default=30.0, label="step_until"),
        )
        start_time = snap.time.now
        deadline_sim = start_time + max_t
        samples: List[Snapshot] = []
        if _is_eligible_step_until_snapshot(snap, start_time=start_time, deadline_sim=deadline_sim):
            if collect:
                samples.append(snap)
            if predicate(snap):
                return StepUntilResult(matched=True, time=snap.time.now, steps=0, snapshot=snap, samples=samples)

        steps = 0
        stepped_budget = SimTime(0)
        while True:
            elapsed = (snap.time.now - start_time) if snap.time.available else stepped_budget
            if elapsed < stepped_budget:
                elapsed = stepped_budget
            if elapsed >= max_t:
                break
            if not snap.time.available:
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "step_until() requires time control, which this server does not provide",
                    reason="not-available",
                )
            grid = snap.time.time_step
            if grid is None or grid <= SimTime(0):
                if snap.time.ended:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        "step_until() cannot advance because the simulation has ended",
                        reason="not-running",
                    )
                if not snap.time.paused:
                    raise ControlError(
                        grpc.StatusCode.FAILED_PRECONDITION,
                        "step_until() requires a paused simulation",
                        reason="not-paused",
                    )
                raise ControlError(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    "step_until() requires TimeState.time_step from the server to advance "
                    "within max_duration without overshooting the controller grid",
                    reason="no-time-step",
                )
            remaining = max_t - elapsed
            if snap.time.pause_target is not None and snap.time.pause_target > snap.time.now:
                remaining_from_target = deadline_sim - snap.time.pause_target
                if remaining_from_target < remaining:
                    remaining = remaining_from_target
            if remaining <= SimTime(0):
                break
            unit_ns = grid.ns
            max_in_budget_ns = (remaining.ns // unit_ns) * unit_ns
            if max_in_budget_ns <= 0:
                break
            rounded_step_ns = ((step_t.ns + unit_ns - 1) // unit_ns) * unit_ns
            delta = SimTime(min(rounded_step_ns, max_in_budget_ns))
            wait_t = _remaining_timeout(deadline, default=30.0, label="step_until")
            self.sim.step_and_wait(delta, timeout=wait_t)
            steps += 1
            stepped_budget = stepped_budget + delta
            snap = self.snapshot(
                peers=peers,
                builtin=builtin,
                settle=True,
                timeout=_remaining_timeout(deadline, default=30.0, label="step_until"),
            )
            if _is_eligible_step_until_snapshot(snap, start_time=start_time, deadline_sim=deadline_sim):
                if collect:
                    samples.append(snap)
                if predicate(snap):
                    return StepUntilResult(matched=True, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)

        return StepUntilResult(matched=False, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)

    def operation(self, seq: int) -> Operation:
        """Return the current `Operation` state for write sequence number `seq`."""
        return _operation(self._call(self._stub.GetOperation, pb.GetOperationRequest(seq=seq)))

    def forget_peer(self, peer: str) -> None:
        """Removes a disconnected peer from the server (its open operations become "unknown")."""
        self._call(self._stub.ForgetPeer, pb.ForgetPeerRequest(peer=peer))

    def wait(self, seq: int, until: Literal["done", "queued"] = "done", timeout: float = 30.0) -> Operation:
        """Waits up to `timeout` wall-clock seconds for operation `seq`.

        `until="done"` (default) waits until every target reaches a final `Target.status`
        ("applied", "late", "rejected", "cancelled", "invalid", "busy", "unknown");
        `until="queued"` waits until no target is still "sent"."""
        pb_until = _resolve_wait_until(until)
        timeout_ms = max(1, int(timeout * 1000)) if timeout > 0 else 0
        request = pb.WaitOperationRequest(seq=seq, timeout_ms=timeout_ms, until=pb_until)
        return _operation(self._call(self._stub.WaitOperation, request, timeout=timeout + 5))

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
