"""Pure variable schema, peer state, watch planning, and snapshot projection helpers.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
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


class _Peer:
    __slots__ = ("name", "incarnation", "connected", "simulation_state", "variables", "index", "types", "slots",
                 "sample", "decoded", "version", "read", "declared", "states")

    def __init__(self, name: str):
        self.name = name
        self.incarnation = ""
        self.connected = False
        self.simulation_state = ""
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


def merge_snapshot_reads(good: list[SnapshotInfo]) -> tuple[TimeInfo, dict[str, Sample | None], bool]:
    samples: dict[str, Sample | None] = {}
    for answer in good:
        samples.update(answer.samples)
    earliest = min((a.time for a in good), key=lambda t: t.now_ns)
    standing = all(
        a.consistent
        and (a.settled is not False)
        and a.time.now_ns == earliest.now_ns
        and a.time.running == earliest.running
        for a in good
    )
    return earliest, samples, standing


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
    paused = state == READY and len(times) == 1 and all(read_stands(read, epoch) for read in reads)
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
