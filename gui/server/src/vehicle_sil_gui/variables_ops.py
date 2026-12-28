"""Pure write validation and operation-result tracking helpers for Variables.

Contains only deterministic functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
import math

from pydantic import ValidationError
from vehicle_sil_control.grpc_helpers import validate_write_value

from .contracts import WritePayload, format_validation_error
from .source import OperationInfo
from .variables_state import (
    CONNECTING,
    ENDED,
    EXACT,
    FINAL,
    FORGOTTEN_OPEN,
    INT64_MAX,
    INT64_MIN,
    NS_PER_MS,
    READY,
    Limits,
    Rejected,
    _Peer,
    cut,
    finite_float_or_none,
    peer_rank,
    peer_schema_complete,
)

ADMITTED_TARGET_STATES = frozenset({"queued", "disconnected", "applied", "cancelled"})


@dataclass(frozen=True, slots=True)
class KeptInput:
    """Latest GUI-admitted write retained for a `(peer, variable)` pair."""

    value: object
    seq: int
    write_order: int
    incarnation: str
    connection_id: int
    var_type: str
    role: str
    enum_items: tuple[tuple[str, int], ...] | None


@dataclass(frozen=True, slots=True)
class _PendingKeptItem:
    write_order: int
    name: str
    value: object
    var_type: str
    role: str
    enum_items: tuple[tuple[str, int], ...] | None


@dataclass(slots=True)
class _PendingKeptTarget:
    incarnation: str
    connection_id: int
    items: list[_PendingKeptItem]


def is_kept_input_compatible(
    peer_name: str,
    live_meta: dict | None,
    *,
    value: object,
    var_type: str,
    role: str,
    enum_items: tuple[tuple[str, int], ...] | None,
) -> bool:
    """Returns True iff a retained write remains type-, role-, enum-, and range-compatible with `live_meta`."""
    if live_meta is None or not var_type:
        return False
    if live_meta.get("type") != var_type:
        return False
    live_role = live_meta.get("role")
    if live_role != role or live_role == "output" or not live_meta.get("writable"):
        return False
    if var_type == "enum":
        live_enum = live_meta.get("enum")
        if enum_items is None or not isinstance(live_enum, list):
            return False
        live_pairs = tuple((i["name"], i["value"]) for i in live_enum)
        if len(live_pairs) != len(enum_items) or sorted(live_pairs) != sorted(enum_items):
            return False
    try:
        check_value(peer_name, live_meta, value, {})
    except Rejected:
        return False
    return True


def check_value(peer: str, entry: dict, value: object, detail: dict) -> bool | int | float | str:
    """Validates and converts a write value for the variable's type before range checking.

    Integers stay exact 64-bit ints; reals convert to finite IEEE-754 doubles (rejecting overflows cleanly)
    before comparing against `min`/`max`, matching `Agent::check`.
    """
    name, type_ = entry["name"], entry["type"]

    def bad(expected: str) -> Rejected:
        try:
            shown = cut(repr(value), 60)
        except ValueError:
            shown = f"<{value.bit_length()}-bit integer>" if isinstance(value, int) else "<unrepresentable>"
        return Rejected(400, "invalid-field", f"{peer}'s {name} takes {expected}, not {shown}", detail)

    if type_ == "bool":
        if not isinstance(value, bool):
            raise bad("true or false")
        return value
    if type_ == "enum":
        items = entry["enum"] or []
        listed = ", ".join(f"{i['name']} ({i['value']})" for i in items[:20])
        expected = f"one of {listed} (the name or the number)" if listed else "an enum item name or integer"
        if isinstance(value, str):
            if value not in [i["name"] for i in items]:
                raise bad(expected)
            return value
        if isinstance(value, bool) or not isinstance(value, int) or value not in [i["value"] for i in items]:
            raise bad(expected)
        return value
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise bad("a number")
    if isinstance(value, float) and not math.isfinite(value):
        raise bad("a finite number")
    low, high = entry["min"], entry["max"]
    if type_ == "integer":
        if isinstance(value, float):
            if value != int(value) or abs(value) > EXACT:
                raise bad("a whole number")
            value = int(value)
        if not INT64_MIN <= value <= INT64_MAX:
            raise bad("a whole number of 64 bits")
        converted: int | float = value
    else:
        real_value = finite_float_or_none(value)
        if real_value is None:
            raise bad("a number a double can hold")
        converted = real_value
    if (low is not None and converted < low) or (high is not None and converted > high):
        raise bad(f"a number from {'-inf' if low is None else format(low, 'g')} to "
                  f"{'inf' if high is None else format(high, 'g')}")
    return converted


def validate_write_payload(
    body: dict,
    *,
    limits: Limits,
    state: str,
    reason: str | None,
    source_present: bool,
    peers: dict[str, _Peer],
    seen_peers: Collection[str] = (),
) -> tuple[list[tuple[str, str, object]], dict[str, tuple[str, int]], int | None, str]:
    """Validates POST /api/write payload against target bindings and peer schemas.

    Returns `(writes, targets, at_ns, late)`. When a peer's target `(incarnation, connection_id)`
    matches the current live peer, validates variable names, writability, and value bounds against
    that peer's schema. When a peer was observed in this run but the caller-supplied target is stale
    (peer restarted or reconnected), forwards the scalar values and original target unchanged so
    sibling peers proceed and the Control Server settles the stale peer as `invalid` with zero
    delivery.
    """
    payload = {k: v for k, v in body.items() if k not in ("run_id", "instance")} if isinstance(body, dict) else body
    try:
        req = WritePayload.model_validate(payload, context={"limits": limits})
    except ValidationError as exc:
        _, message = format_validation_error(exc)
        raise Rejected(400, "invalid-field", message) from None
    writes, req_targets, at_ms, late = req.writes, req.targets, req.at_ms, req.late
    if state != READY or not source_present:
        why = {CONNECTING: "the variables are not read yet: wait for the state ready",
               ENDED: "the run has ended"}.get(state, "the variables cannot be reached")
        raise Rejected(409, "variables-not-ready", f"{why}{': ' + reason if reason else ''}")
    out: list[tuple[str, str, object]] = []
    target_bindings: dict[str, tuple[str, int]] = {}
    for peer_name, variables in writes.items():
        target = req_targets[peer_name]
        target_bindings[peer_name] = (target.incarnation, target.connection_id)
        peer = peers.get(peer_name)
        if peer is None and peer_name not in seen_peers:
            raise Rejected(400, "unknown-variable",
                           f"no peer named {cut(peer_name, 80)!r} has variables in this run: the peers are "
                           f"{', '.join(list(peers)[:20]) or 'none'}", {"peer": cut(peer_name, 256)})
        matches_live_target = (
            peer is not None
            and peer.incarnation == target.incarnation
            and peer.connection_id == target.connection_id
        )
        for name, value in variables.items():
            detail = {"peer": peer_name, "name": cut(name, 256)}
            if matches_live_target:
                assert peer is not None
                entry = peer.index.get(name)
                if entry is None:
                    raise Rejected(400, "unknown-variable", f"{peer_name} has no variable {cut(name, 80)!r}: the "
                                                            "summary's variables.peers lists them", detail)
                if not entry["writable"]:
                    raise Rejected(400, "not-writable", f"{peer_name}'s {name} is an output: only inputs and "
                                                        "parameters can be written", detail)
                out.append((peer_name, name, check_value(peer_name, entry, value, detail)))
            else:
                try:
                    normalized = validate_write_value(value)
                except (TypeError, ValueError) as exc:
                    raise Rejected(400, "invalid-field", f"{peer_name}'s {name}: {exc}", detail) from None
                out.append((peer_name, name, normalized))
    return out, target_bindings, None if at_ms is None else at_ms * NS_PER_MS, late


def merge_operation(prev: dict | None, op: OperationInfo, clean: Callable[[str], str]) -> dict:
    incoming = {}
    for t in op.targets:
        incoming[t.peer] = {"state": t.status,
                            "applied_at_ms": None if t.applied_at_ns is None else t.applied_at_ns // NS_PER_MS,
                            "late": t.late, "reason": clean(t.reason) if t.reason else None,
                            "applied_writes": t.applied_writes, "failed_write": t.failed_write}
    if prev is None:
        peers = incoming
    else:
        peers = dict(prev["peers"])
        for name, new_p in incoming.items():
            old_p = peers.get(name)
            if old_p is None:
                peers[name] = new_p
            elif old_p["state"] not in FINAL and peer_rank(new_p["state"]) >= peer_rank(old_p["state"]):
                peers[name] = new_p
    states = [p["state"] for p in peers.values()]
    done = op.done or (bool(states) and all(s in FINAL for s in states))
    if not done:
        state = "sent" if "sent" in states or not states else "queued"
    else:  # every peer the same: that; else mixed (the peers say which)
        state = "unknown" if not states else states[0] if len(set(states)) == 1 else "mixed"
    return {"seq": op.seq, "state": state, "done": done, "peers": peers}


def record_operation(
    operations: dict[int, dict],
    entry: dict,
    *,
    max_operations: int,
    forgotten_open: set[int],
    forgotten_max: int,
) -> int:
    """Stores an operation entry, evicting the oldest finished (or open) operation if over capacity."""
    operations[entry["seq"]] = entry
    if entry["done"]:
        forgotten_open.discard(entry["seq"])
    if len(operations) > max_operations:
        done = next((seq for seq, e in operations.items() if e["done"]), None)
        if done is None:  # only open ones: the oldest is forgotten, but for its number (it gets its end)
            done = next(iter(operations))
            if len(forgotten_open) < FORGOTTEN_OPEN:
                forgotten_open.add(done)
        forgotten_max = max(forgotten_max, done)
        del operations[done]
    return forgotten_max


def operation_confirmed(
    operations: dict[int, dict],
    seq: int,
    *,
    forgotten_max: int,
    forgotten_open: set[int],
) -> bool:
    existing = operations.get(seq)
    if existing is not None:
        return bool(existing["done"] or existing["state"] != "sent")
    return seq <= forgotten_max and seq not in forgotten_open


def close_open_operation(entry: dict) -> dict:
    peers = {name: p if p["state"] in FINAL else
             {**p, "state": "unknown", "reason": "the run ended before the result came"}
             for name, p in entry["peers"].items()}
    states = {p["state"] for p in peers.values()}
    return {**entry, "done": True, "peers": peers,
            "state": states.pop() if len(states) == 1 else "mixed" if states else "unknown"}


def build_closed_write_operation(seq: int, existing: dict | None, writes: list[tuple[str, str, object]]) -> dict:
    prev_peers = existing["peers"] if existing is not None else {}
    target_names = dict.fromkeys([*prev_peers, *(w[0] for w in writes)])
    peers = {}
    for peer in target_names:
        prev_p = prev_peers.get(peer)
        if prev_p is not None and prev_p["state"] in FINAL:
            peers[peer] = prev_p
        elif prev_p is not None:
            peers[peer] = {**prev_p, "state": "unknown", "reason": "the run ended before the result came"}
        else:
            peers[peer] = {"state": "unknown", "applied_at_ms": None, "late": False,
                           "reason": "the run ended before the result came",
                           "applied_writes": None, "failed_write": None}
    states = {p["state"] for p in peers.values()}
    return {"seq": seq, "done": True, "peers": peers,
            "state": states.pop() if len(states) == 1 else "mixed" if states else "unknown"}


def build_sent_operation(seq: int, writes: list[tuple[str, str, object]]) -> dict:
    return {
        "seq": seq,
        "state": "sent",
        "done": False,
        "peers": {
            peer: {"state": "sent", "applied_at_ms": None, "late": False, "reason": None,
                   "applied_writes": None, "failed_write": None}
            for peer in dict.fromkeys(w[0] for w in writes)
        },
    }


def build_variables_summary(
    *,
    state: str,
    reason: str | None,
    initial: dict,
    confirmed_targets: Mapping[str, int],
    peers: dict[str, _Peer],
    peers_omitted: int,
    variables_omitted: int,
    operations: dict[int, dict],
    operations_in_summary: int,
    forgotten_max: int,
    forgotten_open_count: int,
) -> dict:
    # the operations: every open one that is kept, and the last ones. Every operation from `from_seq` on is
    # in the list; one that is not in it and has a lower number is done, unless open ones had to be forgotten
    first_recent = len(operations) - operations_in_summary
    listed, left_out = [], forgotten_max
    for at, entry in enumerate(operations.values()):
        if at >= first_recent or not entry["done"]:
            listed.append(entry)
        else:
            left_out = max(left_out, entry["seq"])
    initial_ready = initial.get("state") == "ready"
    return {
        "state": state, "reason": reason, "initial": initial,
        "peers": [
            {
                "name": p.name,
                "incarnation": p.incarnation,
                "connection_id": p.connection_id,
                "connected": p.connected,
                "step0_eligible": bool(
                    initial_ready
                    and p.connected
                    and p.has_agent
                    and p.virtual_time is True
                    and p.connection_id > 0
                    and confirmed_targets.get(p.name) == p.connection_id
                    and peer_schema_complete(p)
                ),
                "virtual_time": p.virtual_time,
                "step_ns": p.step_ns,
                "sample_period_ns": p.sample_period_ns,
                "variables": p.variables,
            }
            for p in peers.values()
        ],
        "peers_omitted": peers_omitted, "variables_omitted": variables_omitted,
        "operations": listed, "operations_from_seq": left_out + 1,
        "operations_open_omitted": forgotten_open_count,
    }
