"""Pure variable schema, peer state, watch planning, and snapshot projection helpers.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass, field
import math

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
    availability: tuple[tuple[str, str], ...] | None = None  # point-in-time snapshot availability (does not mutate Watch)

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


def project_peer_availability(peer: _Peer, av_map: Mapping[str, str] | None) -> dict[str, str]:
    """Projects point-in-time snapshot availability over `peer`'s schema without mutating Watch-owned metadata."""
    if not av_map or not any(d is not None for d in peer.declared):
        return {v["name"]: v["availability"] for v in peer.variables}
    out: dict[str, str] = {}
    for entry, decl in zip(peer.slots, peer.declared):
        if entry is None:
            continue
        name = entry["name"]
        if decl is None:
            out[name] = "active"
        else:
            state = av_map.get(name)
            out[name] = state if state in AVAILABILITY else entry["availability"]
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


def merge_snapshot_reads_detailed(good: list[SnapshotInfo]) -> MergedSnapshot:
    samples: dict[str, Sample | None] = {}
    peer_settled: dict[str, bool] = {}
    peer_availability: dict[str, dict[str, str]] = {}
    peer_incarnation: dict[str, str] = {}
    earliest = min((a.time for a in good), key=lambda t: (t.now_ns, t.time_epoch))
    consistent = all(
        a.consistent
        and a.time.now_ns == earliest.now_ns
        and a.time.running == earliest.running
        and a.time.holding == earliest.holding
        and a.time.time_epoch == earliest.time_epoch
        for a in good
    )
    for answer in good:
        for name, sample in answer.samples.items():
            samples[name] = sample
            inc = answer.peer_incarnation.get(name) or (sample.incarnation if sample is not None else "")
            if inc:
                peer_incarnation[name] = inc
            if name in answer.peer_settled:
                peer_settled[name] = consistent and bool(answer.peer_settled[name])
            else:
                peer_settled[name] = consistent and (answer.settled is not False)
        for name, av_map in answer.peer_availability.items():
            if av_map:
                peer_availability[name] = dict(av_map)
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
    time: TimeInfo | None,
) -> tuple[bool, int | None, bool]:
    """(`paused`, `sim_ms`, `holding`) of a `values` message covering `plan`."""
    reads = [peer.read for peer, _ in plan]
    times = {read.now_ns for read in reads if read is not None}
    paused = (
        state == READY
        and any(peer.connected for peer, _ in plan)
        and len(times) == 1
        and all(read_stands(read, epoch) for read in reads)
    )
    holding = paused and any(read is not None and read.holding for read in reads)
    now_ns = min(times) if times else time.now_ns if time is not None else None
    return paused, None if now_ns is None else now_ns // NS_PER_MS, holding


def build_values_message(
    watch: Watch,
    *,
    run_id: str,
    schema_version: int,
    state_version: int,
    state: str,
    epoch: int,
    time: TimeInfo | None,
    peers: dict[str, _Peer],
) -> dict:
    """Projects `watch`'s current samples and pause moment into a `values` frame and updates `watch.sent`."""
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
    paused, sim_ms, holding = moment
    msg: dict = {
        "type": "values",
        "watch_id": watch.id,
        "run_id": run_id,
        "sim_ms": sim_ms,
        "paused": paused,
        "peers": out_peers,
    }
    if holding:
        msg["holding"] = True
    return msg


def _time_is_holding(time: TimeInfo) -> bool:
    return bool(time.holding or (time.paused and not time.running and not time.ended))


def _launcher_pause_point(launcher_state: dict | None) -> tuple[int | None, int | None, bool]:
    if not isinstance(launcher_state, dict):
        return None, None, False
    raw_ns = launcher_state.get("paused_at_ns")
    raw_ms = launcher_state.get("paused_at_ms")
    if type(raw_ns) is int:
        ls_ns: int | None = raw_ns
    elif type(raw_ms) is int:
        ls_ns = raw_ms * NS_PER_MS
    else:
        ls_ns = None
    raw_epoch = launcher_state.get("time_epoch")
    ls_epoch = raw_epoch if (type(raw_epoch) is int and raw_epoch >= 0) else None
    ls_holding = launcher_state.get("holding") is True
    return ls_ns, ls_epoch, ls_holding


def _decode_sample_for_peer(peer: _Peer, sample: Sample) -> dict[str, object]:
    if peer.sample is sample:
        return dict(peer.values())
    raw = sample.decode(peer.types)
    return {v["name"]: x for v, x in zip(peer.slots, raw) if v is not None}


def build_run_snapshot_payload(
    *,
    instance: str,
    run_id: str,
    run_state: str,
    peers: dict[str, _Peer],
    peer_names: list[str] | None,
    epoch: int,
    time: TimeInfo | None,
    launcher_state: dict | None,
    ended_sim_ms: int | None,
    reason: str | None,
    pre_end_connected: dict[str, bool] | None = None,
    snapshot: MergedSnapshot | None = None,
    watch_time: TimeInfo | None = None,
    awaiting_live_sample: Collection[str] | None = None,
) -> dict:
    """Projects a single consistent observation point into a `RunSnapshotResponse` payload."""
    selected = [peers[name] for name in peer_names] if peer_names is not None else list(peers.values())

    sim_ns: int | None = None
    time_epoch: int | None = None
    holding = False

    if snapshot is not None:
        sim_ns = snapshot.time.now_ns
        time_epoch = snapshot.time.time_epoch
        holding = False if run_state == "ended" else _time_is_holding(snapshot.time)
    elif run_state == "paused":
        current_reads = [p.read for p in selected if p.read is not None and p.read.epoch == epoch]
        if current_reads:
            ref_read = min(current_reads, key=lambda r: (r.now_ns, r.time_epoch))
            sim_ns = ref_read.now_ns
            time_epoch = ref_read.time_epoch
            holding = any(r.holding for r in current_reads)
        elif time is not None:
            sim_ns = time.now_ns
            time_epoch = time.time_epoch
            holding = _time_is_holding(time)
        else:
            ls_ns, ls_epoch, ls_holding = _launcher_pause_point(launcher_state)
            if ls_ns is not None and watch_time is not None:
                use_launcher = (
                    (ls_epoch is not None and (ls_epoch, ls_ns) >= (watch_time.time_epoch, watch_time.now_ns))
                    or (ls_epoch is None and ls_ns >= watch_time.now_ns)
                )
                if use_launcher:
                    sim_ns, time_epoch, holding = ls_ns, ls_epoch, ls_holding
                else:
                    sim_ns = watch_time.now_ns
                    time_epoch = watch_time.time_epoch
                    holding = _time_is_holding(watch_time)
            elif ls_ns is not None:
                sim_ns, time_epoch, holding = ls_ns, ls_epoch, ls_holding
            elif watch_time is not None:
                sim_ns = watch_time.now_ns
                time_epoch = watch_time.time_epoch
                holding = _time_is_holding(watch_time)
            else:
                sim_ns, time_epoch, holding = None, ls_epoch, ls_holding
    else:
        holding = False
        if time is not None and time.ended:
            sim_ns, time_epoch = time.now_ns, time.time_epoch
        elif watch_time is not None and watch_time.ended:
            sim_ns, time_epoch = watch_time.now_ns, watch_time.time_epoch
        elif time is not None:
            sim_ns, time_epoch = time.now_ns, time.time_epoch
        elif watch_time is not None:
            sim_ns, time_epoch = watch_time.now_ns, watch_time.time_epoch
        else:
            any_reads = [p.read for p in peers.values() if p.read is not None]
            if any_reads:
                latest_read = max(any_reads, key=lambda r: (r.now_ns, r.time_epoch))
                sim_ns, time_epoch = latest_read.now_ns, latest_read.time_epoch
            elif ended_sim_ms is not None:
                sim_ns, time_epoch = ended_sim_ms * NS_PER_MS, None

    out_peers: dict[str, dict] = {}
    for peer in selected:
        connected = (
            pre_end_connected.get(peer.name, peer.connected)
            if (run_state == "ended" and pre_end_connected is not None)
            else peer.connected
        )
        trivial_settled = (not connected) or (peer.virtual_time is False)
        if snapshot is not None:
            if peer.name in snapshot.samples:
                snap_sample = snapshot.samples[peer.name]
                snap_inc = snapshot.peer_incarnation.get(peer.name) or (
                    snap_sample.incarnation if snap_sample is not None else None
                )
                inc_ok = snap_inc is None or snap_inc == peer.incarnation
                if inc_ok:
                    future_inconsistent_sample = (
                        not snapshot.consistent
                        and snap_sample is not None
                        and snap_sample.time_ns > snapshot.time.now_ns
                    )
                    peer_settled = (
                        True
                        if (trivial_settled and not future_inconsistent_sample)
                        else (snapshot.consistent and bool(snapshot.peer_settled.get(peer.name, snapshot.standing)))
                    )
                    if (
                        snap_sample is not None
                        and snap_sample.incarnation == peer.incarnation
                        and snap_sample.count == len(peer.types)
                    ):
                        sample: Sample | None = snap_sample
                        values = _decode_sample_for_peer(peer, snap_sample)
                    elif (
                        snap_sample is None
                        and not _time_is_holding(snapshot.time)
                        and peer.sample is not None
                        and peer.sample.incarnation == peer.incarnation
                        and peer.sample.time_ns <= snapshot.time.now_ns
                        and (not connected or (awaiting_live_sample is not None and peer.name in awaiting_live_sample))
                    ):
                        sample = peer.sample
                        values = dict(peer.values())
                    else:
                        sample = None
                        values = {}
                    availability = project_peer_availability(peer, snapshot.peer_availability.get(peer.name))
                else:
                    peer_settled = trivial_settled
                    sample = peer.sample
                    values = dict(peer.values()) if sample is not None else {}
                    availability = project_peer_availability(peer, None)
            else:
                peer_settled = trivial_settled
                sample = peer.sample
                values = dict(peer.values()) if sample is not None else {}
                availability = project_peer_availability(peer, None)
        else:
            read_current = peer.read is not None and peer.read.epoch == epoch
            peer_settled = True if trivial_settled else (read_current and peer.read.is_settled)
            sample = peer.sample
            values = dict(peer.values()) if sample is not None else {}
            read_av_valid = (
                (
                    peer.read is not None
                    and sim_ns is not None
                    and peer.read.now_ns == sim_ns
                    and (time_epoch is None or peer.read.time_epoch == time_epoch)
                )
                if run_state == "ended"
                else read_current
            )
            if read_av_valid and peer.read is not None and peer.read.availability is not None:
                availability = project_peer_availability(peer, dict(peer.read.availability))
            else:
                availability = project_peer_availability(peer, None)

        if not connected:
            status = "disconnected"
        elif run_state != "ended" and not peer_settled:
            status = "not-settled"
        elif sample is None:
            status = "waiting"
        else:
            status = "observed"
        out_peers[peer.name] = {
            "status": status,
            "connected": connected,
            "virtual_time": peer.virtual_time,
            "step_ns": peer.step_ns,
            "sample_period_ns": peer.sample_period_ns,
            "sample_ms": None if sample is None else sample.time_ns // NS_PER_MS,
            "sample_ns": None if sample is None else sample.time_ns,
            "sample_seq": sample.sequence if (sample is not None and sample.sequence >= 1) else None,
            "values": values,
            "availability": availability,
        }

    return {
        "instance": instance,
        "run_id": run_id,
        "run_state": run_state,
        "sim_ms": None if sim_ns is None else sim_ns // NS_PER_MS,
        "sim_ns": sim_ns,
        "time_epoch": time_epoch,
        "holding": holding,
        "reason": reason,
        "peers": out_peers,
    }
