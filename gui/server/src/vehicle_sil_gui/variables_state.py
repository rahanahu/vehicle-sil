"""Pure variable schema, peer state, watch planning, and snapshot projection helpers.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass, field
import math
from typing import Literal

from pydantic import ValidationError
from vehicle_sil_control.protocol import STEP_MS_MAX as AT_MS_MAX

from .contracts import (
    DEFAULT_PERIOD_MS_MAX,
    DEFAULT_PERIOD_MS_MIN,
    DEFAULT_WATCH_VARIABLES,
    DEFAULT_WRITES_PER_REQUEST,
    WatchPayload,
    format_validation_error,
)
from .source import AVAILABILITY, PeerInfo, Sample, SnapshotInfo, TimeInfo

OFF, CONNECTING, READY, FAILED, ENDED = "off", "connecting", "ready", "failed", "ended"
NS_PER_MS = 1_000_000
INT64_MIN, INT64_MAX = -2 ** 63, 2 ** 63 - 1
EXACT = 2 ** 53  # whole numbers that a JSON number carries exactly
TYPES = ("bool", "integer", "real", "enum")
ROLES = ("input", "output", "parameter")
FINAL = frozenset({"applied", "late", "rejected", "cancelled", "invalid", "busy", "unknown"})
FORGOTTEN_OPEN = 100_000  # numbers kept of open operations that were forgotten (they get their end with the run)


@dataclass(frozen=True)
class Limits:
    peers: int = 256
    variables: int = 10_000  # of all peers together; the others are counted in variables_omitted
    enum_items: int = 256  # of one variable; a variable with more is left out
    name_chars: int = 256  # a peer's or a variable's name; one with a longer name is left out
    text_chars: int = 256  # a unit, a description, an enum item's name: cut
    reason_chars: int = 500  # a reason from the source or from an ECU: cut
    operations: int = 256  # kept for the server's own use (results that were dropped, the end of the run)
    operations_in_summary: int = 32  # the last ones, for a screen opened later (the open ones are all in it)
    watches: int = 16  # of one connection
    watch_variables: int = DEFAULT_WATCH_VARIABLES  # named in one watch ("all" is not counted)
    period_ms_min: int = DEFAULT_PERIOD_MS_MIN
    period_ms_max: int = DEFAULT_PERIOD_MS_MAX
    writes_per_request: int = DEFAULT_WRITES_PER_REQUEST
    writes_waiting: int = 32  # concurrent api/write requests in flight (awaiting submission or ECU queue ack)
    write_timeout_s: float = 5.0  # total budget for submission and WAIT_FOR_QUEUED acknowledgement
    read_timeout_s: float = 2.0  # one read of the time and the values, or of an operation


class Rejected(Exception):
    """A request that the variables refuse: an HTTP status, a code of the protocol, a sentence."""

    def __init__(self, status: int, code: str, message: str, detail: object = None):
        super().__init__(message)
        self.status, self.code, self.detail = status, code, detail


def cut(text: object, limit: int) -> str:
    text = text if isinstance(text, str) else ""
    return text if len(text) <= limit else text[:limit] + "..."


def clean_text(text: str, *, secret: str | None, limit: int) -> str:
    if secret:
        text = text.replace(secret, "<token>")
    return cut(text, limit)


def is_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= EXACT


def finite_or_none(value: object) -> float | int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return value


def peer_rank(state: str) -> int:
    if state in FINAL:
        return 3
    if state == "disconnected":
        return 2
    if state == "queued":
        return 1
    return 0


@dataclass(frozen=True)
class _Read:
    """A read of the source (Source.read_snapshot) as the peers read by it remember it."""

    now_ns: int  # the time it gave (the values read are not older)
    standing: bool  # it stood still at now_ns, and the values read are those of that moment
    epoch: int  # Variables._epoch then: `standing` counts as long as that has not changed
    at: float  # when it was taken (the event loop's clock)
    holding: bool = False  # True while standing in pre-start hold (paused, not yet running)
    settled: bool | None = None  # per-peer settled status from GetSnapshot (None falls back to `standing`)
    time_epoch: int = 0  # time_epoch observed in this read

    @property
    def is_settled(self) -> bool:
        return self.standing if self.settled is None else self.settled


class _Peer:
    __slots__ = ("name", "incarnation", "connected", "simulation_state", "virtual_time", "step_ns",
                 "sample_period_ns", "variables", "index", "types", "slots",
                 "sample", "decoded", "version", "read", "declared", "states")

    def __init__(self, name: str):
        self.name = name
        self.incarnation = ""
        self.connected = False
        self.simulation_state = ""
        self.virtual_time: bool | None = None
        self.step_ns: int | None = None
        self.sample_period_ns: int | None = None
        self.variables: list[dict] = []  # as the summary shows them
        self.index: dict[str, dict] = {}  # by name
        self.types: list[str] = []  # of every variable the source has for it, in the source's order
        self.slots: list[dict | None] = []  # the summary's variable of each of those (None: left out)
        self.sample: Sample | None = None
        self.decoded: dict[str, object] | None = None  # the sample's values by name (made when first asked for)
        self.version = 0  # counts the samples taken
        self.read: _Read | None = None  # the read that `sample` (or its absence) is from (None: not from a read)
        self.declared: list[str | None] = []  # the availability each variable starts with (None: does not report)
        self.states: list[str] | None = None  # as `incarnation` last told it (None: nothing told: as declared)

    def availability(self) -> list[str]:
        """The availability of each variable now, in the source's order ("active": one that does not report)."""
        states = self.states if self.states is not None and len(self.states) == len(self.declared) else self.declared
        return [s if d is not None else "active" for s, d in zip(states, self.declared)]

    def values(self) -> dict[str, object]:
        if self.decoded is None:
            raw = self.sample.decode(self.types) if self.sample is not None else None
            self.decoded = {} if raw is None else {v["name"]: x for v, x in zip(self.slots, raw) if v is not None}
        return self.decoded


class Watch:
    """One watch of one connection: the variables it names, how often, and what it was last sent. Its `values`
    message is made when the connection's queue comes to it (hub.Client.put_deferred), so a screen that reads
    slowly gets the latest values each time, and nothing waits for it in between."""

    size = 0  # in a queue it holds no text

    def __init__(self, id: int, wanted: list[tuple[str, str]] | None, period_s: float, now: float,
                 render: Callable[["Watch"], str | None]):
        self.id = id
        self.wanted = wanted  # None: all
        self.period_s = period_s
        self.due = now
        self.sent: object = None  # the stamp of what was sent last
        self.plan: tuple[object, list[tuple[_Peer, list[str] | None]]] | None = None
        self.cancelled = False
        self._render = render

    def render(self) -> str | None:
        return None if self.cancelled else self._render(self)


def check_watch(message: dict, limits: Limits) -> tuple[int, list[tuple[str, str]] | None, float]:
    """A `watch` message of a screen: (id, the variables or None for all, the period in seconds). Rejected
    (invalid-watch) with what to send instead."""
    raw_id = message.get("id") if isinstance(message, dict) else None
    payload = {k: v for k, v in message.items() if k != "type"} if isinstance(message, dict) else message
    try:
        watch = WatchPayload.model_validate(payload, context={"limits": limits})
    except ValidationError as exc:
        _, reason = format_validation_error(exc)
        raise Rejected(
            400,
            "invalid-watch",
            reason + ': send {"type":"watch","id":1,"variables":"all","period_ms":100}',
            {"id": raw_id if is_count(raw_id) else None},
        ) from None
    period = limits.period_ms_min if watch.period_ms is None else watch.period_ms
    if watch.variables == "all":
        return watch.id, None, period / 1000
    wanted = list(dict.fromkeys((v.peer, v.name) for v in watch.variables))
    return watch.id, wanted, period / 1000


def normalize_variable(v: dict, limits: Limits) -> dict | None:
    name, type_, role, items = v.get("name"), v.get("type"), v.get("role"), v.get("enum") or []
    if not isinstance(name, str) or not 0 < len(name) <= limits.name_chars or type_ not in TYPES or \
            len(items) > limits.enum_items:
        return None
    n = limits.text_chars
    return {"name": name, "type": type_, "role": role if role in ROLES else "output",
            "writable": role in ("input", "parameter"), "builtin": v.get("builtin") is True,
            "unit": cut(v.get("unit"), n),
            "min": finite_or_none(v.get("min")), "max": finite_or_none(v.get("max")),
            "step": finite_or_none(v.get("step")), "description": cut(v.get("description"), n),
            "enum": [{"name": cut(i[0], n), "value": i[1]} for i in items] if type_ == "enum" else None}


def apply_peer_schema(peer: _Peer, variables: list[dict], *, room: int, limits: Limits) -> bool:
    """Applies `variables` schema to `peer` within `room` slots; returns True if the schema changed."""
    before = (peer.types, [v["name"] if v is not None else None for v in peer.slots])
    peer.variables, peer.index, peer.types, peer.slots = [], {}, [], []
    peer.decoded = None
    for v in variables:
        entry = normalize_variable(v, limits) if len(peer.variables) < room else None
        if entry is not None and entry["name"] in peer.index:
            entry = None
        peer.types.append(v.get("type") if v.get("type") in TYPES else "")
        peer.slots.append(entry)
        if entry is not None:
            peer.variables.append(entry)
            peer.index[entry["name"]] = entry
    changed = before != (peer.types, [v["name"] if v is not None else None for v in peer.slots])
    if changed and peer.sample is not None:  # other variables under the same incarnation: read with the old ones
        peer.sample, peer.read = None, None
        peer.version += 1
    return changed


def show_peer_availability(peer: _Peer) -> None:
    for entry, state in zip(peer.slots, peer.availability()):
        if entry is not None:
            entry["availability"] = state


class SnapshotProjectionError(Exception):
    """Raised when a `MergedSnapshot` cannot be consistently or validly projected onto known peer schemas."""

    def __init__(self, code: str, message: str, *, http_status: int):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


@dataclass(frozen=True)
class ProjectedPeerSnapshot:
    """Single-peer authoritative projection derived strictly from one `MergedSnapshot`."""

    status: Literal["observed", "waiting", "not-settled", "disconnected"]
    connected: bool
    virtual_time: bool | None
    settled: bool
    sample: Sample | None
    values: dict[str, object]
    availability: dict[str, str]


def project_peer_availability(
    peer: _Peer,
    av_map: Mapping[str, str] | None,
    *,
    connected: bool = True,
    run_state: str = "paused",
    invalid: bool = False,
) -> dict[str, str]:
    """Projects point-in-time snapshot availability over `peer`'s schema strictly from the RPC reply."""
    fail_code = "snapshot-unavailable" if run_state == "ended" else "snapshot-failed"
    fail_status = 409 if run_state == "ended" else 502
    if invalid:
        raise SnapshotProjectionError(
            fail_code,
            f"peer {peer.name!r} availability could not be projected from the snapshot reply",
            http_status=fail_status,
        )
    has_declared = any(d is not None for d in peer.declared)
    if not has_declared:
        return {v["name"]: "active" for v in peer.variables}
    if av_map is None:
        if not connected and run_state != "ended":
            return {
                entry["name"]: ("active" if decl is None else "unknown")
                for entry, decl in zip(peer.slots, peer.declared)
                if entry is not None
            }
        raise SnapshotProjectionError(
            fail_code,
            f"peer {peer.name!r} declared availability was missing from the snapshot reply",
            http_status=fail_status,
        )
    out: dict[str, str] = {}
    for entry, decl in zip(peer.slots, peer.declared):
        if entry is None:
            continue
        name = entry["name"]
        if decl is None:
            out[name] = "active"
        else:
            state = av_map.get(name)
            if state not in AVAILABILITY:
                raise SnapshotProjectionError(
                    fail_code,
                    f"peer {peer.name!r} availability for {name!r} could not be projected from the snapshot reply",
                    http_status=fail_status,
                )
            out[name] = state
    return out


def update_omitted_counts(
    seen: dict[str, int],
    peers_by_name: dict[str, _Peer],
    peers: list[PeerInfo],
    removed: list[str],
) -> tuple[int, int]:
    for name in removed:
        seen.pop(name, None)
    for info in peers:
        seen[info.name] = len(info.variables)
    peers_omitted = sum(1 for name in seen if name not in peers_by_name)
    variables_omitted = sum(n for name, n in seen.items() if name not in peers_by_name) + \
        sum(seen.get(p.name, 0) - len(p.variables) for p in peers_by_name.values())
    return peers_omitted, variables_omitted


def build_availability_diff(peers: dict[str, _Peer], changed: set[str]) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    for peer in peers.values():
        if peer.name in changed:
            states = {v["name"]: v["availability"] for v, d in zip(peer.slots, peer.declared)
                      if v is not None and d is not None}
            if states:
                out[peer.name] = states
    return out


@dataclass(frozen=True)
class MergedSnapshot:
    """Combined result of one or more `Source.read_snapshot` calls covering a refresh batch."""

    time: TimeInfo
    samples: dict[str, Sample | None]
    consistent: bool
    standing: bool
    peer_settled: dict[str, bool]
    peer_availability: dict[str, dict[str, str]]
    peer_incarnation: dict[str, str] = field(default_factory=dict)
    peer_connected: dict[str, bool] = field(default_factory=dict)
    peer_virtual_time: dict[str, bool | None] = field(default_factory=dict)
    peer_availability_invalid: frozenset[str] = field(default_factory=frozenset)
    latest_time: TimeInfo | None = None
    all_ended: bool = False


def _snapshot_time_order(t: TimeInfo) -> tuple[int, int, int, int, int]:
    return (t.time_epoch, t.now_ns, int(t.ended), int(not t.holding), int(not t.paused))


def merge_snapshot_reads_detailed(good: list[SnapshotInfo]) -> MergedSnapshot:
    samples: dict[str, Sample | None] = {}
    peer_settled: dict[str, bool] = {}
    peer_availability: dict[str, dict[str, str]] = {}
    peer_incarnation: dict[str, str] = {}
    peer_connected: dict[str, bool] = {}
    peer_virtual_time: dict[str, bool | None] = {}
    peer_availability_invalid: set[str] = set()
    earliest = min((a.time for a in good), key=_snapshot_time_order)
    latest = max((a.time for a in good), key=_snapshot_time_order)
    consistent = all(
        a.consistent
        and a.time.now_ns == earliest.now_ns
        and a.time.paused == earliest.paused
        and a.time.running == earliest.running
        and a.time.ended == earliest.ended
        and a.time.holding == earliest.holding
        and a.time.time_epoch == earliest.time_epoch
        for a in good
    )
    all_ended = all(
        a.time.ended
        and a.time.now_ns == earliest.now_ns
        and a.time.time_epoch == earliest.time_epoch
        for a in good
    )
    for answer in good:
        for name, sample in answer.samples.items():
            samples[name] = sample
            if name in answer.peer_incarnation:
                peer_incarnation[name] = answer.peer_incarnation[name]
            elif sample is not None and sample.incarnation:
                peer_incarnation[name] = sample.incarnation
            if name in answer.peer_connected:
                peer_connected[name] = bool(answer.peer_connected[name])
            if name in answer.peer_virtual_time:
                peer_virtual_time[name] = answer.peer_virtual_time[name]
            if name in answer.peer_settled:
                peer_settled[name] = consistent and bool(answer.peer_settled[name])
            else:
                peer_settled[name] = consistent and (answer.settled is not False)
        for name, av_map in answer.peer_availability.items():
            if av_map:
                peer_availability[name] = dict(av_map)
        if answer.peer_availability_invalid:
            peer_availability_invalid.update(answer.peer_availability_invalid)
    standing = (
        consistent and all(peer_settled.get(name, True) for name in samples)
        if samples
        else consistent and all(a.settled is not False for a in good)
    )
    return MergedSnapshot(
        time=earliest,
        samples=samples,
        consistent=consistent,
        standing=standing,
        peer_settled=peer_settled,
        peer_availability=peer_availability,
        peer_incarnation=peer_incarnation,
        peer_connected=peer_connected,
        peer_virtual_time=peer_virtual_time,
        peer_availability_invalid=frozenset(peer_availability_invalid),
        latest_time=latest,
        all_ended=all_ended,
    )


def merge_snapshot_reads(good: list[SnapshotInfo]) -> tuple[TimeInfo, dict[str, Sample | None], bool]:
    merged = merge_snapshot_reads_detailed(good)
    return merged.time, merged.samples, merged.standing


def read_stands(read: _Read | None, epoch: int) -> bool:
    return read is not None and read.standing and read.epoch == epoch


def plan_watch(
    watch: Watch,
    *,
    run_id: str,
    schema_version: int,
    peers: dict[str, _Peer],
) -> list[tuple[_Peer, list[str] | None]]:
    key = (run_id, schema_version)
    if watch.plan is None or watch.plan[0] != key:
        if watch.wanted is None:
            plan = [(p, None) for p in peers.values()]
        else:
            by_peer: dict[str, list[str]] = {}
            for peer, name in watch.wanted:
                if peer in peers and name in peers[peer].index:
                    by_peer.setdefault(peer, []).append(name)
            plan = [(peers[peer], names) for peer, names in by_peer.items()]
        watch.plan = (key, plan)
    return watch.plan[1]


def compute_watch_moment(
    plan: list[tuple[_Peer, list[str] | None]],
    *,
    state: str,
    epoch: int,
    time: TimeInfo | None = None,
) -> tuple[bool, int | None, int | None, int | None, bool]:
    """(`paused`, `sim_ms`, `sim_ns`, `time_epoch`, `holding`) of a `values` message covering `plan`.

    Never backfills from session `time`: returns unconfirmed (`False, None, None, None, False`) whenever `plan` is
    empty, any watched peer has no read yet, or peers carry different `(now_ns, time_epoch, holding)` points.
    """
    del time
    if not plan:
        return False, None, None, None, False
    reads = [peer.read for peer, _ in plan]
    if any(read is None for read in reads):
        return False, None, None, None, False
    points = {(read.now_ns, read.time_epoch, read.holding) for read in reads if read is not None}
    if len(points) != 1:
        return False, None, None, None, False
    now_ns, time_epoch, point_holding = next(iter(points))
    paused = (
        state == READY
        and any(peer.connected for peer, _ in plan)
        and all(read_stands(read, epoch) for read in reads)
    )
    holding = paused and point_holding
    return paused, now_ns // NS_PER_MS, now_ns, time_epoch, holding


def build_values_message(
    watch: Watch,
    *,
    run_id: str,
    schema_version: int,
    state_version: int,
    state: str,
    epoch: int,
    time: TimeInfo | None = None,
    peers: dict[str, _Peer],
) -> dict:
    """Projects `watch`'s current samples and read observation point into a `values` frame and updates `watch.sent`."""
    plan = plan_watch(watch, run_id=run_id, schema_version=schema_version, peers=peers)
    out_peers = {}
    for peer, names in plan:
        if peer.sample is None:
            continue
        values = peer.values()
        out_peers[peer.name] = {
            "sample_ms": peer.sample.time_ns // NS_PER_MS,
            "sample_ns": peer.sample.time_ns,
            "sample_seq": peer.sample.sequence if peer.sample.sequence >= 1 else None,
            "values": values if names is None else {n: values[n] for n in names if n in values},
        }
    moment = compute_watch_moment(plan, state=state, epoch=epoch, time=time)
    watch.sent = (run_id, state_version, epoch, moment, sum(peer.version for peer, _ in plan))
    paused, sim_ms, sim_ns, time_epoch, holding = moment
    msg: dict = {
        "type": "values",
        "watch_id": watch.id,
        "run_id": run_id,
        "sim_ms": sim_ms,
        "sim_ns": sim_ns,
        "time_epoch": time_epoch,
        "paused": paused,
        "peers": out_peers,
    }
    if holding:
        msg["holding"] = True
    return msg


def _time_is_holding(time: TimeInfo) -> bool:
    return bool(time.holding or (time.paused and not time.running and not time.ended))


def _decode_sample_for_peer(peer: _Peer, sample: Sample) -> dict[str, object]:
    if peer.sample is sample:
        return dict(peer.values())
    raw = sample.decode(peer.types)
    return {v["name"]: x for v, x in zip(peer.slots, raw) if v is not None}


def _trivial_settled_for_sample(
    trivial_settled: bool,
    sample: Sample | None,
    sim_ns: int | None,
    *,
    virtual_time: bool | None = True,
) -> bool:
    """Allows trivial-settled promotion; non-virtual peers are never judged against virtual `sim_ns`."""
    if not trivial_settled:
        return False
    if virtual_time is False:
        return True
    return not (sample is not None and sim_ns is not None and sample.time_ns > sim_ns)


def project_merged_snapshot_peer(
    peer: _Peer,
    *,
    snapshot: MergedSnapshot,
    run_state: str = "paused",
    pre_end_connected: bool | None = None,
) -> ProjectedPeerSnapshot:
    """Projects one peer strictly from `snapshot`'s RPC response facts without reading mutable Watch state."""
    mismatch_code = "snapshot-unavailable" if run_state == "ended" else "snapshot-inconsistent"
    if peer.name not in snapshot.samples:
        raise SnapshotProjectionError(
            mismatch_code,
            f"snapshot reply omitted peer {peer.name!r}",
            http_status=409,
        )
    snap_sample = snapshot.samples[peer.name]
    if peer.name in snapshot.peer_incarnation:
        snap_inc: str | None = snapshot.peer_incarnation[peer.name]
    elif snap_sample is not None:
        snap_inc = snap_sample.incarnation
    else:
        snap_inc = None
    if snap_inc is not None and snap_inc != peer.incarnation:
        raise SnapshotProjectionError(
            mismatch_code,
            f"peer {peer.name!r} incarnation changed during snapshot read",
            http_status=409,
        )
    if snap_sample is not None and (
        snap_sample.incarnation != peer.incarnation or snap_sample.count != len(peer.types)
    ):
        raise SnapshotProjectionError(
            mismatch_code,
            f"peer {peer.name!r} schema changed during snapshot read",
            http_status=409,
        )

    if run_state == "ended":
        if pre_end_connected is not None:
            connected = pre_end_connected
        elif peer.name in snapshot.peer_connected and snapshot.peer_connected[peer.name]:
            connected = True
        else:
            connected = peer.connected
    else:
        connected = snapshot.peer_connected[peer.name] if peer.name in snapshot.peer_connected else peer.connected

    virtual_time = (
        snapshot.peer_virtual_time[peer.name]
        if peer.name in snapshot.peer_virtual_time
        else peer.virtual_time
    )

    if snap_sample is not None:
        sample: Sample | None = snap_sample
        values = _decode_sample_for_peer(peer, snap_sample)
    elif (
        not connected
        and not _time_is_holding(snapshot.time)
        and peer.sample is not None
        and peer.sample.incarnation == peer.incarnation
        and (virtual_time is False or peer.sample.time_ns <= snapshot.time.now_ns)
    ):
        sample = peer.sample
        values = dict(peer.values())
    else:
        sample = None
        values = {}

    if run_state == "ended":
        peer_settled = True
    elif virtual_time is False:
        peer_settled = snapshot.consistent
    elif not connected:
        peer_settled = snapshot.consistent and _trivial_settled_for_sample(
            True, sample, snapshot.time.now_ns, virtual_time=virtual_time,
        )
    else:
        peer_settled = snapshot.consistent and bool(snapshot.peer_settled.get(peer.name, snapshot.standing))

    availability = project_peer_availability(
        peer,
        snapshot.peer_availability.get(peer.name),
        connected=connected,
        run_state=run_state,
        invalid=peer.name in snapshot.peer_availability_invalid,
    )

    if not connected:
        status: Literal["observed", "waiting", "not-settled", "disconnected"] = "disconnected"
    elif run_state != "ended" and not peer_settled:
        status = "not-settled"
    elif sample is None:
        status = "waiting"
    else:
        status = "observed"
    return ProjectedPeerSnapshot(
        status=status,
        connected=connected,
        virtual_time=virtual_time,
        settled=peer_settled,
        sample=sample,
        values=values,
        availability=availability,
    )


def validate_ended_snapshot(
    snapshot: MergedSnapshot,
    peers: Mapping[str, _Peer],
    *,
    expected_peer_names: Collection[str] | None = None,
    pre_end_connected: Mapping[str, bool] | None = None,
) -> None:
    """Validates that an ended `MergedSnapshot` is complete (`all_ended`, exhaustive, schema/availability valid)."""
    if not snapshot.all_ended:
        raise SnapshotProjectionError(
            "snapshot-unavailable",
            "the final snapshot did not observe ended=True consistently across all chunks",
            http_status=409,
        )
    names = list(peers) if expected_peer_names is None else list(expected_peer_names)
    for name in names:
        peer = peers.get(name)
        if peer is None:
            raise SnapshotProjectionError(
                "snapshot-unavailable",
                f"peer {name!r} is missing from the run schema",
                http_status=409,
            )
        project_merged_snapshot_peer(
            peer,
            snapshot=snapshot,
            run_state="ended",
            pre_end_connected=None if pre_end_connected is None else pre_end_connected.get(name),
        )


def project_merged_snapshot_peer(
    peer: _Peer,
    *,
    connected: bool,
    snapshot: MergedSnapshot,
    run_state: str = "paused",
) -> tuple[bool, Sample | None, dict[str, object], dict[str, str]]:
    """Projects a single peer's settled flag, sample, decoded values, and availability from one `MergedSnapshot`."""
    trivial_settled = (not connected) or (peer.virtual_time is False)
    sim_ns = snapshot.time.now_ns
    snap_present = peer.name in snapshot.samples
    snap_sample = snapshot.samples[peer.name] if snap_present else None
    snap_inc = (
        snapshot.peer_incarnation.get(peer.name)
        or (snap_sample.incarnation if snap_sample is not None else None)
    ) if snap_present else None
    if snap_present and (snap_inc is None or snap_inc == peer.incarnation):
        if (
            snap_sample is not None
            and snap_sample.incarnation == peer.incarnation
            and snap_sample.count == len(peer.types)
        ):
            sample: Sample | None = snap_sample
            values = _decode_sample_for_peer(peer, snap_sample)
        elif (
            snap_sample is None
            and not connected
            and not _time_is_holding(snapshot.time)
            and peer.sample is not None
            and peer.sample.incarnation == peer.incarnation
            and peer.sample.time_ns <= snapshot.time.now_ns
        ):
            sample = peer.sample
            values = dict(peer.values())
        else:
            sample = None
            values = {}
        peer_settled = (
            True
            if _trivial_settled_for_sample(trivial_settled, sample, sim_ns)
            else (snapshot.consistent and bool(snapshot.peer_settled.get(peer.name, snapshot.standing)))
        )
        availability = project_peer_availability(peer, snapshot.peer_availability.get(peer.name))
        return peer_settled, sample, values, availability
    if run_state == "ended":
        sample = peer.sample
        values = dict(peer.values()) if sample is not None else {}
        return True, sample, values, project_peer_availability(peer, None)
    return False, None, {}, project_peer_availability(peer, None)


def build_run_snapshot_payload(
    *,
    instance: str,
    run_id: str,
    run_state: str,
    peers: dict[str, _Peer],
    peer_names: list[str] | None,
    watch_time: TimeInfo | None,
    ended_sim_ms: int | None,
    reason: str | None,
    pre_end_connected: dict[str, bool] | None = None,
    snapshot: MergedSnapshot | None = None,
) -> dict:
    """Projects an authoritative `MergedSnapshot` (active paused) or frozen ended snapshot into `RunSnapshotResponse`."""
    del watch_time, ended_sim_ms
    if run_state == "paused" and snapshot is None:
        raise ValueError("authoritative snapshot is required when run_state == 'paused'")
    if run_state == "ended" and (snapshot is None or not snapshot.all_ended):
        raise SnapshotProjectionError(
            "snapshot-unavailable",
            f"the final snapshot for ended run {run_id!r} is unavailable",
            http_status=409,
        )
    assert snapshot is not None
    selected = [peers[name] for name in peer_names] if peer_names is not None else list(peers.values())

    sim_ns: int = snapshot.time.now_ns
    time_epoch: int = snapshot.time.time_epoch
    holding = False if run_state == "ended" else _time_is_holding(snapshot.time)

    out_peers: dict[str, dict] = {}
    for peer in selected:
        proj = project_merged_snapshot_peer(
            peer,
            snapshot=snapshot,
            run_state=run_state,
            pre_end_connected=(
                pre_end_connected.get(peer.name)
                if (run_state == "ended" and pre_end_connected is not None)
                else None
            ),
        )
        out_peers[peer.name] = {
            "status": proj.status,
            "connected": proj.connected,
            "virtual_time": proj.virtual_time,
            "step_ns": peer.step_ns,
            "sample_period_ns": peer.sample_period_ns,
            "sample_ms": None if proj.sample is None else proj.sample.time_ns // NS_PER_MS,
            "sample_ns": None if proj.sample is None else proj.sample.time_ns,
            "sample_seq": proj.sample.sequence if (proj.sample is not None and proj.sample.sequence >= 1) else None,
            "values": proj.values,
            "availability": proj.availability,
        }

    return {
        "instance": instance,
        "run_id": run_id,
        "run_state": run_state,
        "sim_ms": sim_ns // NS_PER_MS,
        "sim_ns": sim_ns,
        "time_epoch": time_epoch,
        "holding": holding,
        "reason": reason,
        "peers": out_peers,
    }
