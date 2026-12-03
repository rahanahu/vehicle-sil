# SPDX-License-Identifier: MIT
"""A client of the vehicle-sil Control API v1 (gRPC)."""
from __future__ import annotations

import dataclasses
import math
import sys
import threading
from time import monotonic as _monotonic, sleep as _sleep
import warnings
from typing import Any, Callable, Dict, Iterator, List, Literal, Mapping, Optional, Sequence, Tuple, Union

import grpc

from . import __version__
from ._stubs import pb, rpc
from .can_log import _decode_j1939_id, _format_can_id_hex
from .grpc_helpers import (
    REASON_KEY,
    RUN_KEY,
    add_proto_peer_write,
    enum_name as _enum_name,
    from_proto_value as _value,
    proto_target_fields,
    to_proto_value,
    trailing_reason,
)
from .protocol import REASON_RUN_REQUIRED, STEP_MS_MAX
from .sim_time import NS_PER_MS as _NS_PER_MS, SimTime, require_sim_time

Number = Union[bool, int, float]
WriteValue = Union[bool, int, float, str]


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
    "cancelled": "hint: the write was cancelled before it could be applied (for example, the simulation ended)",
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
    schema: List[Variable]
    has_agent: bool = False  # an agent has connected for it (else it is known from SIL Kit only)
    simulation_state: str = ""  # the SIL Kit lifecycle state the server sees ("" if unknown)
    # its agent runs on the simulation's time (false: in real time, or no agent); Snapshot.consistent
    # looks only at these peers
    virtual_time: bool = False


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
class Snapshot:
    """The time state and the latest values of several peers, read by the server in one go
    (Control.snapshot()).

    For the peers that run on the simulation's time, when `time.available`: the values are never
    older than the time (every step that started before `time.now` is in them; they may be newer).
    With `consistent`, the time stood still at `time.now` and no value of such a peer is of a step
    after it: their values are those of that moment. A step that starts exactly at `time.now` may or may not be in
    them yet (see `Values.time`).

    This holds as long as every ECU publishes its samples from within its step (an ECU of ecu_main
    does; otherwise the launcher warns with control-link-late-values). "Every step" means the latest
    sample taken before that time: an agent samples every sample period. Nothing is promised for a
    peer that does not run on the simulation's time (`Peer.virtual_time` false in `peers()`), and
    `consistent` does not look at its values.
    A peer that is no longer connected (or has reconnected without publishing a new sample yet)
    is omitted from `values` so stale cached values are not returned as live values (check
    `peers()` for connection state)."""
    time: TimeState
    values: Dict[str, Values]  # peer -> its latest live sample; disconnected peers and peers without a sample (or agent) are omitted
    consistent: bool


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
    )


def _peer(p) -> Peer:
    return Peer(p.participant, p.incarnation, p.connected, [_variable(v) for v in p.schema], p.has_agent,
                p.simulation_state, p.virtual_time)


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
    return TimeState(t.available, SimTime(t.now_ns), t.paused, pause_target,
                     t.speed if t.HasField("speed") else None, t.running, t.ended)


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
    left = deadline - _monotonic()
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
        self._schemas: Dict[tuple, List[Variable]] = {}  # (peer, incarnation) -> schema, for snapshot()
        self._enum_maps: Dict[tuple, Dict[str, Dict[int, str]]] = {}  # (peer, incarnation) -> {var: {int: name}}
        self._peer_virtual_time: Dict[tuple, bool] = {}  # (peer, incarnation) -> virtual_time (immutable per incarnation)
        self._checked = False  # the server's release was compared with this client's (_check_release)
        self._check_lock = threading.Lock()
        self.sim = _Simulation(self)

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
        self._channel.close()

    def _check_release(self, timeout: Optional[float] = None) -> None:
        """Before the first call: the server must be of this client's vehicle-sil release (one Ping, once
        per Control; a Ping that fails is tried again at the next call). Another release:
        ControlError FAILED_PRECONDITION."""
        if self._checked:
            return
        if timeout is None:
            lock_deadline: Optional[float] = None
            self._check_lock.acquire()
        else:
            if math.isnan(timeout):
                raise ValueError("timeout must not be NaN")
            if timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
            lock_deadline = _monotonic() + timeout
            if not self._check_lock.acquire(timeout=min(timeout, threading.TIMEOUT_MAX)):
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
        try:
            if self._checked:
                return
            if lock_deadline is None:
                ping_timeout = self._timeout
            else:
                ping_timeout = lock_deadline - _monotonic()
                if ping_timeout <= 0:
                    raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "release check timed out")
            try:
                reply = self._stub.Ping(pb.PingRequest(), timeout=ping_timeout)
            except grpc.RpcError as e:
                raise _error(e, run=self.run) from None
            if reply.vehicle_sil != __version__:
                raise ControlError(grpc.StatusCode.FAILED_PRECONDITION,
                                   f"the control server is vehicle-sil {reply.vehicle_sil}; this vehicle_sil_control is "
                                   f"{__version__}: use the vehicle_sil_control of the same release as the launcher")
            self._checked = True
        finally:
            self._check_lock.release()

    def _call(self, method, request, timeout: Optional[float] = None):
        self._check_release()
        try:
            return method(request, timeout=timeout or self._timeout)
        except grpc.RpcError as e:
            raise _error(e, run=self.run) from None

    def ping(self, text: str = "") -> str:
        """Ping the server (echoing `text`) and return its `server_version` string."""
        return self._call(self._stub.Ping, pb.PingRequest(text=text)).server_version

    def current_run(self) -> str:
        """The ID of the run the server belongs to now (PingReply.run; "" if none). Not refused for
        a Control bound to another run: compare it with `run` to see whether this Control still
        reaches its run."""
        return self._call(self._stub.Ping, pb.PingRequest()).run

    def _record_peer_meta(self, pb_peers: Sequence[Any]) -> Dict[str, Any]:
        by_name: Dict[str, Any] = {}
        for p in pb_peers:
            by_name[p.participant] = p
            if p.has_agent:
                self._peer_virtual_time[(p.participant, p.incarnation)] = bool(p.virtual_time)
        return by_name

    def peers(self) -> List[Peer]:
        """The peers. If the server could not read the simulation's participants, it warns
        (ControlWarning) and the list has their last known states."""
        reply = self._call(self._stub.ListPeers, pb.ListPeersRequest())
        if reply.simulation_error:
            _warn_every_time(f"ListPeers: {reply.simulation_error}")
        self._record_peer_meta(reply.peers)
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
        for _ in range(3):
            info = self.peer(peer)
            reply = self._call(self._stub.GetValues, pb.GetValuesRequest(peer=peer))
            if not reply.has_values:
                return None
            if reply.incarnation == info.incarnation:
                break  # the schema fits the values
        else:
            raise ControlError(grpc.StatusCode.UNAVAILABLE, f"{peer} keeps restarting")
        key = (peer, reply.incarnation)
        enums = self._enum_maps.get(key)
        if enums is None:
            enums = _enum_lookup(info.schema)
            self._enum_maps[key] = enums
        return _build_values(peer, reply.incarnation, reply.snapshot.time_ns, reply.snapshot.sequence,
                             info.schema, reply.snapshot.values, builtin=builtin, enums=enums)

    def snapshot(self, peers: Sequence[str] = (), builtin: bool = True) -> Snapshot:
        """The time state and the latest values of `peers` (empty: every peer with an agent), read
        by the server in one go: see Snapshot for what holds between the time and the values.
        After `sim.wait_paused()`, `consistent` says that the values are those of the time the
        simulation stands still at. With `builtin=False`, each peer's `Values` includes only
        application-declared variables (`not v.builtin`)."""
        if isinstance(peers, (str, bytes)):
            raise TypeError("peers is a sequence of names, not one name: pass [name]")
        reply = self._call(self._stub.GetSnapshot, pb.GetSnapshotRequest(peers=list(peers)))
        sampled = [v for v in reply.values if v.HasField("snapshot")]
        if any((v.peer, v.incarnation) not in self._schemas for v in sampled):
            # The names of the values: a schema belongs to an incarnation and does not change.
            pb_peers = self._call(self._stub.ListPeers, pb.ListPeersRequest()).peers
            self._record_peer_meta(pb_peers)
            for p in pb_peers:
                if p.has_agent:
                    schema = [_variable(v) for v in p.schema]
                    key = (p.participant, p.incarnation)
                    self._schemas[key] = schema
                    self._enum_maps[key] = _enum_lookup(schema)
        values: Dict[str, Values] = {}
        for v in sampled:
            key = (v.peer, v.incarnation)
            schema = self._schemas.get(key)
            if schema is None:
                raise ControlError(grpc.StatusCode.UNAVAILABLE, f"{v.peer} restarted during the call: ask again")
            enums = self._enum_maps.get(key)
            if enums is None:
                enums = _enum_lookup(schema)
                self._enum_maps[key] = enums
            values[v.peer] = _build_values(v.peer, v.incarnation, v.snapshot.time_ns, v.snapshot.sequence,
                                           schema, v.snapshot.values, builtin=builtin, enums=enums)
        return Snapshot(_time(reply.time), values, reply.consistent)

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
        at: Optional[SimTime] = None,
        step: Optional[SimTime] = None,
        late: Literal["reject", "apply_next"] = "reject",
        timeout: Optional[float] = None,
    ) -> Operation:
        """Write variables, optionally advance simulation time by `step`, wait until applied, and raise `WriteError` on failure.

        When `step` is provided (for paused stepping workflows):
        1. Validates `late`, `ms(0) < step <= ms(STEP_MS_MAX)`, checks `sim.time()` is paused, and
           verifies `at` (when given) is reachable within the stepped window before sending any
           write so invalid arguments or a non-paused simulation never leak a queued write into an ECU.
        2. Sends the write and waits until `until="queued"`.
        3. Calls `raise_for_status(allow_queued=True)` so invalid/late/rejected targets fail immediately
           instead of hanging until timeout.
        4. Calls `sim.step_and_wait(step)` to advance simulation time.
        5. Waits until `until="done"` and calls `raise_for_status()`.

        When `step` is `None`: sends the write, waits until `until="done"`, and calls `raise_for_status()`.
        """
        at_t = require_sim_time(at, name="at", allow_none=True)
        step_t = require_sim_time(step, name="step", allow_none=True)
        _resolve_late_policy(late)
        step_ms: Optional[int] = None
        if step_t is not None:
            if step_t <= SimTime(0):
                raise ValueError(f"step must be positive, got {step_t}")
            step_ms = (step_t.ns + _NS_PER_MS - 1) // _NS_PER_MS
            if step_ms > STEP_MS_MAX:
                raise ValueError(f"step must be at most {STEP_MS_MAX} ms, got {step_t}")
        budget = _validate_optional_timeout(timeout)
        deadline = (_monotonic() + budget) if budget is not None else None

        if step_t is not None:
            assert step_ms is not None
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
            if at_t is not None:
                base = (
                    state.pause_target
                    if (state.pause_target is not None and state.pause_target > state.now)
                    else state.now
                )
                effective_step = SimTime(step_ms * _NS_PER_MS)
                step_end = base + effective_step
                if at_t > step_end:
                    raise ValueError(
                        f"at ({at_t}) is beyond the stepped time {step_end} ({base} + {effective_step}); "
                        "pass a larger step or use sim.run_until_and_wait()"
                    )

        seq = self.write(writes, at=at_t, late=late)
        if step_t is not None:
            queued = self.wait(
                seq,
                until="queued",
                timeout=_remaining_timeout(deadline, default=30.0, label="write_and_apply"),
            )
            queued.raise_for_status(allow_queued=True)
            self.sim.step_and_wait(
                step_t,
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

        Evaluates `predicate(snap)` on an initial `snapshot(peers=peers, builtin=builtin)` (`steps == 0`),
        then repeats `sim.step_and_wait(delta)` (clamping the final step so elapsed simulation time does
        not exceed `max_duration`) followed by `snapshot(...)` until `predicate(snap)` is truthy or
        `elapsed >= max_duration`.

        Every step strictly before `snap.time.now` is guaranteed present (`snap.consistent` is `True`).
        For samples stamped exactly at `snap.time.now`, a short bounded settle window (up to 50 ms
        wall-clock with backoff, bounded by `timeout`) waits for `Values.time >= snap.time.now` before
        returning the latest consistent snapshot so off-grid `step` sizes never hang. Disconnected peers,
        peers without a control agent, and non-virtual-time peers (`Peer.virtual_time` false) are
        excluded from the settle wait. For strict cross-run determinism on the step at `now`, choose
        `step` as a multiple of the target peers' `step_ms` and `sample_period`.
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
        deadline = (_monotonic() + budget) if budget is not None else None

        snap = self.snapshot(peers=peers, builtin=builtin)
        start_time = snap.time.now
        samples: List[Snapshot] = [snap] if collect else []
        if predicate(snap):
            return StepUntilResult(matched=True, time=snap.time.now, steps=0, snapshot=snap, samples=samples)

        steps = 0
        stepped_budget = SimTime(0)
        inactive_peers: set[str] = set()
        while True:
            elapsed = (snap.time.now - start_time) if snap.time.available else stepped_budget
            if elapsed < stepped_budget:
                elapsed = stepped_budget
            if elapsed >= max_t:
                break
            remaining = max_t - elapsed
            delta = step_t if step_t <= remaining else remaining
            wait_t = _remaining_timeout(deadline, default=30.0, label="step_until")
            state = self.sim.step_and_wait(delta, timeout=wait_t)
            steps += 1
            stepped_budget = stepped_budget + delta
            snap = self._snapshot_settled(
                peers=peers,
                builtin=builtin,
                target_now=state.now if state.available else None,
                deadline=deadline,
                inactive_peers=inactive_peers,
            )
            if collect:
                samples.append(snap)
            if predicate(snap):
                return StepUntilResult(matched=True, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)

        return StepUntilResult(matched=False, time=snap.time.now, steps=steps, snapshot=snap, samples=samples)

    def _snapshot_settled(
        self,
        *,
        peers: Sequence[str],
        builtin: bool,
        target_now: Optional[SimTime],
        deadline: Optional[float],
        inactive_peers: Optional[set[str]] = None,
    ) -> Snapshot:
        """Read a snapshot after pausing, allowing a bounded backoff window for samples stamped at `target_now` to arrive."""
        snap = self.snapshot(peers=peers, builtin=builtin)
        if target_now is None or not (snap.time.available and snap.time.paused):
            return snap
        candidates = list(dict.fromkeys(peers)) if peers else list(snap.values)
        if not candidates:
            return snap
        if inactive_peers is None:
            inactive_peers = set()

        # Any peer that produced a live value is connected again; re-evaluate it normally.
        inactive_peers.difference_update(snap.values.keys())

        expected_peers: List[str] = []
        need_peer_check = False
        for p in candidates:
            v = snap.values.get(p)
            if v is not None:
                vt = self._peer_virtual_time.get((p, v.incarnation))
                if vt is False:
                    continue
                if vt is None and v.time < target_now:
                    need_peer_check = True
                expected_peers.append(p)
            else:
                if p in inactive_peers:
                    continue
                need_peer_check = True
                expected_peers.append(p)

        if not expected_peers:
            return snap

        refreshed_peers = False

        def _filter_with_list_peers(s_obj: Snapshot) -> None:
            nonlocal expected_peers, refreshed_peers
            refreshed_peers = True
            by_name = self._record_peer_meta(self._call(self._stub.ListPeers, pb.ListPeersRequest()).peers)
            filtered: List[str] = []
            for p in expected_peers:
                info = by_name.get(p)
                if info is None or not info.has_agent or not info.connected or not info.virtual_time:
                    if p not in s_obj.values:
                        inactive_peers.add(p)
                    continue
                filtered.append(p)
            expected_peers = filtered

        def _all_fresh(s_obj: Snapshot) -> bool:
            if s_obj.time.now < target_now:
                return False
            for p in expected_peers:
                v = s_obj.values.get(p)
                if v is None or v.time < target_now:
                    return False
            return True

        if need_peer_check:
            _filter_with_list_peers(snap)
            if not expected_peers:
                return snap

        if _all_fresh(snap):
            return snap

        settle_until = _monotonic() + 0.05
        if deadline is not None:
            settle_until = min(settle_until, deadline)
        delay = 0.001
        while True:
            now_wall = _monotonic()
            if now_wall >= settle_until:
                break
            _sleep(min(delay, settle_until - now_wall))
            snap = self.snapshot(peers=peers, builtin=builtin)
            if not snap.time.paused:
                break
            expected_peers = [
                p
                for p in expected_peers
                if (v := snap.values.get(p)) is None
                or self._peer_virtual_time.get((p, v.incarnation)) is not False
            ]
            if not expected_peers:
                break
            if not refreshed_peers and any(
                (v := snap.values.get(p)) is None
                or (v.time < target_now and self._peer_virtual_time.get((p, v.incarnation)) is None)
                for p in expected_peers
            ):
                _filter_with_list_peers(snap)
                if not expected_peers:
                    break
            if _all_fresh(snap):
                break
            delay = min(delay * 2.0, 0.01)
        return snap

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
        if timeout is None or (math.isinf(timeout) and timeout > 0):
            self._check_release()
            watch_timeout: Optional[float] = None
        else:
            if math.isnan(timeout):
                raise ValueError("timeout must not be NaN")
            if timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "watch timeout expired")
            deadline = _monotonic() + timeout
            ping_timeout = timeout if self._timeout is None else min(self._timeout, timeout)
            self._check_release(timeout=ping_timeout)
            watch_timeout = deadline - _monotonic()
            if watch_timeout <= 0:
                raise ControlError(grpc.StatusCode.DEADLINE_EXCEEDED, "watch timeout expired")
        schemas: Dict[tuple, List[Variable]] = {}
        enum_maps: Dict[tuple, Dict[str, Dict[int, str]]] = {}
        request = pb.WatchRequest(peers=list(peers), values=values, events=events, operations=operations,
                                  capacity=capacity, time=time, simulation=simulation)
        stream = self._stub.Watch(request, timeout=watch_timeout)
        try:
            for u in stream:
                kind = u.WhichOneof("kind")
                if kind == "peer":
                    peer = _peer(u.peer)
                    key = (peer.participant, peer.incarnation)
                    schemas[key] = peer.schema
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
        extended: Optional[bool] = None,
        rtr: Optional[bool] = None,
        fd: Optional[bool] = None,
        pgn: Optional[int] = None,
        pgns: Optional[Sequence[int]] = None,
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
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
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
        extended: Optional[bool] = None,
        rtr: Optional[bool] = None,
        fd: Optional[bool] = None,
        pgn: Optional[int] = None,
        pgns: Optional[Sequence[int]] = None,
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
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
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


def _merge_str_filter(single: Union[str, Sequence[str], None], many: Union[str, Sequence[str], None], name: str) -> List[str]:
    out: List[str] = []
    for raw in (single, many):
        if raw is None:
            continue
        if isinstance(raw, str):
            out.append(raw)
        elif isinstance(raw, bytes):
            raise TypeError(f"{name} must be str or sequence of str, not bytes")
        else:
            for item in raw:
                if not isinstance(item, str):
                    raise TypeError(f"{name} elements must be str, got {type(item).__name__}")
                out.append(item)
    return list(dict.fromkeys(out))


def _merge_int_filter(single: Optional[int], many: Optional[Sequence[int]], name: str, lo: int, hi: int) -> List[int]:
    out: List[int] = []
    items: List[Any] = []
    if single is not None:
        items.append(single)
    if many is not None:
        if isinstance(many, (str, bytes)):
            raise TypeError(f"{name} must be a sequence of int")
        items.extend(many)
    for val in items:
        if isinstance(val, bool) or not isinstance(val, int):
            raise TypeError(f"{name} must be an int, got {type(val).__name__}")
        if val < lo or val > hi:
            raise ValueError(f"{name} must be between {lo} and {hi}, got {val}")
        out.append(val)
    return list(dict.fromkeys(out))


def _resolve_bound_ns(
    val_ns: Optional[int],
    val_ms: Optional[float],
    ns_name: str,
    ms_name: str,
) -> Optional[int]:
    if val_ns is not None and val_ms is not None:
        raise ValueError(f"cannot specify both {ns_name} and {ms_name}")
    if val_ns is not None:
        if isinstance(val_ns, bool) or not isinstance(val_ns, int):
            raise TypeError(f"{ns_name} must be an int")
        return val_ns
    if val_ms is not None:
        if isinstance(val_ms, bool) or not isinstance(val_ms, (int, float)) or not math.isfinite(val_ms):
            raise ValueError(f"{ms_name} must be a finite number")
        return int(round(float(val_ms) * _NS_PER_MS))
    return None


def _build_can_filter(
    proto_pb: Any,
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    can_id: Optional[int] = None,
    can_ids: Optional[Sequence[int]] = None,
    extended: Optional[bool] = None,
    rtr: Optional[bool] = None,
    fd: Optional[bool] = None,
    pgn: Optional[int] = None,
    pgns: Optional[Sequence[int]] = None,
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
    eff_from_ns = _resolve_bound_ns(from_ns, from_ms, "from_ns", "from_ms")
    eff_to_ns = _resolve_bound_ns(to_ns, to_ms, "to_ns", "to_ms")
    if eff_from_ns is not None and eff_to_ns is not None and eff_from_ns > eff_to_ns:
        raise ValueError(f"from_ns ({eff_from_ns}) must be <= to_ns ({eff_to_ns})")
    if da_kind is not None and da_kind not in ("specific", "global", "none"):
        raise ValueError(f"da_kind must be 'specific', 'global', or 'none', got {da_kind!r}")
    for flag_name, flag_val in (("extended", extended), ("rtr", rtr), ("fd", fd)):
        if flag_val is not None and not isinstance(flag_val, bool):
            raise TypeError(f"{flag_name} must be a bool")

    flt = proto_pb.CanFilter(
        networks=_merge_str_filter(network, networks, "networks"),
        can_ids=_merge_int_filter(can_id, can_ids, "can_ids", 0, 0x1FFFFFFF),
        pgns=_merge_int_filter(pgn, pgns, "pgns", 0, 0x3FFFF),
        sas=_merge_int_filter(sa, sas, "sas", 0, 0xFF),
        das=_merge_int_filter(da, das, "das", 0, 0xFF),
        da_kind=da_kind or "",
    )
    if extended is not None:
        flt.extended = extended
    if rtr is not None:
        flt.rtr = rtr
    if fd is not None:
        flt.fd = fd
    if eff_from_ns is not None:
        flt.from_ns = eff_from_ns
    if eff_to_ns is not None:
        flt.to_ns = eff_to_ns
    return flt, eff_from_ns, eff_to_ns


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


def _can_retention_from_proto(r: Any) -> Dict[str, Any]:
    oldest_at_ns = int(r.oldest_at_ns) if r.HasField("oldest_at_ns") else None
    latest_at_ns = int(r.latest_at_ns) if r.HasField("latest_at_ns") else None
    return {
        "available": bool(r.available),
        "recording": bool(r.recording),
        "closed": bool(r.closed),
        "clean_close": bool(r.clean_close),
        "max_bytes": int(r.max_bytes),
        "retained_bytes": int(r.retained_bytes),
        "chunk_count": int(r.chunk_count),
        "total_frames": int(r.total_frames),
        "retained_frames": int(r.retained_frames),
        "dropped_frames": int(r.dropped_frames),
        "untimed_dropped": int(r.untimed_dropped),
        "oldest_seq": int(r.oldest_seq),
        "latest_seq": int(r.latest_seq),
        "oldest_at_ns": oldest_at_ns,
        "latest_at_ns": latest_at_ns,
        "oldest_ms": (oldest_at_ns / _NS_PER_MS) if oldest_at_ns is not None else None,
        "latest_ms": (latest_at_ns / _NS_PER_MS) if latest_at_ns is not None else None,
    }


def _can_summary_from_proto(reply: Any) -> Dict[str, Any]:
    retention = _can_retention_from_proto(reply.retention)
    networks: List[Dict[str, Any]] = []
    for n in reply.networks:
        d_from = int(n.dropped_from_ns) if n.HasField("dropped_from_ns") else None
        d_before = int(n.dropped_before_ns) if n.HasField("dropped_before_ns") else None
        networks.append({
            "name": str(n.name),
            "total_frames": int(n.total_frames),
            "dropped_frames": int(n.dropped_frames),
            "untimed_dropped": int(n.untimed_dropped),
            "dropped_from_ns": d_from,
            "dropped_before_ns": d_before,
            "dropped_from_ms": (d_from / _NS_PER_MS) if d_from is not None else None,
            "dropped_before_ms": (d_before / _NS_PER_MS) if d_before is not None else None,
        })
    return {
        "format": 1 if retention["available"] else None,
        "retention": retention,
        "networks": networks,
    }


def _can_frames_from_proto(reply: Any, *, requested_limit: Optional[int] = None) -> Dict[str, Any]:
    retention = _can_retention_from_proto(reply.retention)
    networks = [str(name) for name in reply.networks]
    if requested_limit == 0:
        has_more = bool(reply.items) or bool(reply.has_more)
        items: List[Dict[str, Any]] = []
        cursor_seq: Optional[int] = None
    else:
        has_more = bool(reply.has_more)
        cursor_seq = int(reply.cursor_seq) if reply.HasField("cursor_seq") else None
        items = []
        for rec in reply.items:
            flags = int(rec.flags)
            extended = bool(flags & 1)
            rtr = bool(flags & 2)
            fd = bool(flags & 4)
            at_ns = int(rec.at_ns)
            cid = int(rec.id)
            net_idx = int(rec.net_idx)
            net_name = networks[net_idx] if net_idx < len(networks) else ""
            items.append({
                "seq": int(rec.seq),
                "at_ns": at_ns,
                "at_ms": at_ns / _NS_PER_MS,
                "network": net_name,
                "id": cid,
                "id_hex": _format_can_id_hex(cid, extended),
                "extended": extended,
                "dlc": int(rec.dlc),
                "data": bytes(rec.data).hex().upper(),
                "rtr": rtr,
                "fd": fd,
                "j1939": _decode_j1939_id(cid) if extended else None,
            })
    return {
        "retention": retention,
        "networks": networks,
        "items": items,
        "has_more": has_more,
        "scan_limited": bool(reply.scan_limited),
        "cursor_seq": cursor_seq,
        "scanned_chunks": int(reply.scanned_chunks),
        "skipped_chunks": int(reply.skipped_chunks),
        "total_chunks_in_range": int(reply.total_chunks_in_range),
        "requested_evicted": bool(reply.requested_evicted),
    }


def _can_buckets_from_proto(
    reply: Any,
    *,
    req_from_ns: Optional[int] = None,
    req_to_ns: Optional[int] = None,
) -> Dict[str, Any]:
    retention = _can_retention_from_proto(reply.retention)
    buckets: List[Dict[str, Any]] = []
    for b in reply.buckets:
        b_from = int(b.from_ns)
        b_to = int(b.to_ns)
        buckets.append({
            "from_ns": b_from,
            "to_ns": b_to,
            "from_ms": b_from / _NS_PER_MS,
            "to_ms": b_to / _NS_PER_MS,
            "count": int(b.count),
            "first_seq": int(b.first_seq),
            "last_seq": int(b.last_seq),
        })
    if buckets:
        range_from_ns = buckets[0]["from_ns"]
        range_to_ns = buckets[-1]["to_ns"]
    else:
        range_from_ns = req_from_ns if req_from_ns is not None else (retention["oldest_at_ns"] or 0)
        range_to_ns = req_to_ns if req_to_ns is not None else (
            retention["latest_at_ns"] if retention["latest_at_ns"] is not None else range_from_ns
        )
    return {
        "retention": retention,
        "from_ns": range_from_ns,
        "to_ns": range_to_ns,
        "from_ms": range_from_ns / _NS_PER_MS,
        "to_ms": range_to_ns / _NS_PER_MS,
        "buckets": buckets,
        "approximate": bool(reply.approximate),
        "complete": bool(reply.complete),
        "cursor_seq": int(reply.cursor_seq) if reply.HasField("cursor_seq") else None,
    }
