"""Where the variables of a run come from, as the GUI server sees it: the types, and what a source must do.

The source of a real run is the launcher's control server (control.GrpcSource). The tests put a stand-in in its
place (server.Options.source). A source owns its threads and connections; everything it tells (the on_* methods
of its sink) it tells on the event loop that called start(), and its reads and writes are coroutines that never
block that loop and end within their timeout.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Protocol

LATE_POLICIES = ("reject", "apply")  # a write that comes after its time: not made, or made at the next step
AVAILABILITY = ("unknown", "active", "inactive")  # whether the ECU uses a variable now (docs/control-api.md)


class SourceError(Exception):
    """A read or a write did not work. kind: "timeout" (no answer in time: a write may have been taken),
    "refused" (the source said no: the message says why), "unavailable" (not connected, or closed), "too-large"
    (read_snapshot: the samples of the peers asked for do not fit one answer; fewer peers may)."""

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


class PeerControlError(Exception):
    """Individual peer Start/Stop error carrying HTTP status, stable code, mutation flag, and optional reason."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        mutated: bool,
        reason: str | None = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.mutated = mutated
        self.reason = reason


@dataclass(frozen=True)
class StartPeerResult:
    peer: str
    connection_id: int
    incarnation: str


@dataclass(frozen=True)
class StopPeerResult:
    peer: str
    connection_id: int
    incarnation: str
    forced: bool


@dataclass(frozen=True)
class TimeInfo:
    now_ns: int  # the virtual time
    paused: bool  # standing still at now_ns: every step that began before it has run, none after it
    running: bool  # started and not ended
    ended: bool
    holding: bool = False  # held before step 0 (--start-paused with control server)
    time_epoch: int = 0  # monotonic epoch incremented on accepted state-changing time/ownership commands


@dataclass(frozen=True, order=True)
class StartCatalogRow:
    """One required/scenario target participant from the C++ run-start catalog confirmation (`StartCatalog.Row`)."""
    peer: str
    connection: int  # non-zero with empty reason: confirmed; 0 with non-empty reason: failed
    reason: str = ""


@dataclass(frozen=True)
class StartCatalogInfo:
    """Run-level frozen start catalog sent once per Watch (`Update.initial`)."""
    rows: tuple[StartCatalogRow, ...] = ()


@dataclass(frozen=True)
class PeerInfo:
    """A participant as the source knows it. variables: in the order of its samples, each {"name", "type" (bool,
    integer, real, enum), "role" (input, output, parameter), "unit", "min", "max", "step", "description",
    "enum": [(name, value), ...], "builtin" (bool), "availability"}. availability: None when the variable does not
    report whether it is in use (it always is), else the state each incarnation starts with (one of AVAILABILITY)."""
    name: str
    incarnation: str  # changes when another process takes the name: a sample belongs to one incarnation
    connected: bool
    variables: list[dict] = field(default_factory=list)
    simulation_state: str = ""
    virtual_time: bool | None = None
    step_ns: int | None = None
    sample_period_ns: int | None = None
    connection_id: int = 0  # Hub connection ID (0 for synthetic / SIL-Kit-only placeholder rows)
    has_agent: bool | None = None  # True when a Control Agent has connected (None in legacy test stand-ins)
    schema_included: bool = True  # False for schema-less intermediate lifecycle transitions in coalesced drains


class Sample(Protocol):
    """The values of every variable of a peer, read in one step."""
    incarnation: str
    time_ns: int  # the step's virtual time
    sequence: int  # grows with every sample of the incarnation
    count: int  # how many values

    def decode(self, types: list[str]) -> list:
        """The values in the schema's order: true/false, whole numbers, numbers; a number that is not finite is
        None. Called when a screen needs them, not for every sample."""


@dataclass(frozen=True)
class ListSample:
    """A sample whose values are already a list (the stand-ins of the tests)."""
    incarnation: str
    time_ns: int
    sequence: int
    values: list
    origin: int | None = None

    @property
    def count(self) -> int:
        return len(self.values)

    def decode(self, types: list[str]) -> list:
        return list(self.values)


@dataclass(frozen=True)
class SnapshotInfo:
    """The time and the last samples of several peers, read by the source in one go: the time first, then all the
    samples at one moment (GetSnapshot of docs/control-api.md, whose promise this carries). The samples are never
    older than the time. consistent: it stood still at time.now_ns and no sample is of a step after it, so the
    samples are those of that moment (every step that began before it, none after it; the step that begins
    exactly at it may or may not be in them yet). settled: whether every scheduled virtual-time peer has also
    published its sample at time.now_ns (None when the source does not report settled, treated as consistent)."""
    time: TimeInfo
    samples: dict[str, Sample | None]  # by peer, for every peer asked for (None: it has no sample yet, or is unknown)
    consistent: bool
    settled: bool | None = None
    peer_settled: dict[str, bool] = field(default_factory=dict)
    peer_availability: dict[str, dict[str, str]] = field(default_factory=dict)
    peer_incarnation: dict[str, str] = field(default_factory=dict)
    peer_connected: dict[str, bool] = field(default_factory=dict)
    peer_virtual_time: dict[str, bool | None] = field(default_factory=dict)
    peer_availability_invalid: frozenset[str] = field(default_factory=frozenset)


@dataclass(frozen=True)
class TargetInfo:
    peer: str
    status: str  # sent, queued, disconnected (open); applied, late, rejected, cancelled, invalid, busy, unknown
    applied_at_ns: int | None = None
    late: bool = False
    reason: str = ""
    applied_writes: int | None = None  # how many of the peer's writes took effect, from the first (None: not known)
    failed_write: int | None = None  # the position of the write `reason` is about (None: none, or not known)


@dataclass(frozen=True)
class OperationInfo:
    seq: int
    done: bool
    targets: list[TargetInfo]


class Sink(Protocol):
    """What a source tells, on the event loop (variables.Variables). After a connection is made: on_peers,
    on_samples and on_time for what there is, then on_synced; then every change. Of values and of the time only
    the latest need be told (the values need not be told at all: they are read with read_snapshot, and only a read
    says of which moment they are); of the operations every one, with its latest state. on_dropped when changes were
    lost on the way. on_lost when the connection ended (fatal: the source will not connect again); after it,
    nothing of that connection is told. on_availability for the peers that have a variable that reports its
    availability: its state now with the first peers, then when it changes, after the peer's on_peers; only the
    latest need be told."""

    def on_peers(self, peers: list[PeerInfo], removed: list[str]) -> None: ...
    def on_samples(self, samples: dict[str, Sample]) -> None: ...
    def on_operations(self, operations: list[OperationInfo]) -> None: ...
    def on_time(self, time: TimeInfo) -> None: ...
    def on_initial_catalog(self, catalog: StartCatalogInfo) -> None: ...
    def on_protocol_error(self, reason: str) -> None: ...
    def on_synced(self) -> None: ...
    def on_dropped(self) -> None: ...
    def on_availability(self, peer: str, incarnation: str, states: list[str]) -> None:
        """The availability of every variable of the peer's incarnation, in the order of its variables (one of
        AVAILABILITY each; "active" for a variable that does not report). It is information only: nothing here
        or in the source reads, writes or watches differently because of it."""
    def on_lost(self, reason: str, fatal: bool) -> None: ...


class Source(Protocol):
    def start(self, sink: Sink) -> None:
        """Begins (called once, on the event loop): connects, and connects again when the connection is lost."""

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        """Every peer the source knows now."""

    async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
        """The time and the last sample of each peer named (at least one), as the source has them now. This is
        the only way the values and their time are asked for."""

    async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
        """None: the source does not know it (any more)."""

    async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
        """Waits until no target of operation `seq` is still `sent`, returning the operation as it is then
        (None: the source does not know it any more)."""

    async def write(self, writes: list[tuple[str, str, object]], at_ns: int | None, late: str,
                    timeout_s: float, *, targets: Mapping[str, tuple[str, int]]) -> int:
        """Writes (peer, variable, value) together bound to explicit per-peer `(incarnation, connection_id)` targets;
        returns the operation's number. Its result comes by on_operations (and wait_queued waits until every target
        has left `sent`)."""

    async def close(self) -> None:
        """Ends everything of the source; nothing is told after it returns. Safe to call twice."""


class CanQueryCapableSource(Protocol):
    """Optional live CAN ring-buffer query methods exposed by `control.GrpcSource` when supported."""

    async def can_summary(self, *, timeout_s: float = 5.0) -> dict | None: ...

    async def query_can_frames(self, *, timeout_s: float = 5.0, **kwargs) -> dict | None: ...

    async def can_buckets(self, *, timeout_s: float = 5.0, **kwargs) -> dict | None: ...

    async def can_latest(self, *, timeout_s: float = 5.0, **kwargs) -> dict | None: ...


class PeerControlCapableSource(Protocol):
    """Optional individual peer Start/Stop RPCs exposed by `control.GrpcSource` when supported."""

    async def start_peer(
        self,
        peer: str,
        initial_inputs: Mapping[str, bool | int | float] | None = None,
        timeout_s: float = 60.0,
    ) -> StartPeerResult: ...

    async def stop_peer(
        self,
        peer: str,
        incarnation: str,
        connection_id: int,
        timeout_s: float = 60.0,
    ) -> StopPeerResult: ...
