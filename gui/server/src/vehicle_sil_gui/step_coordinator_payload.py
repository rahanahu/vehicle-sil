"""Pure request-read parsing, snapshot reading projection, and response assembly for `StepCoordinator`.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, NoReturn

from .contracts import StepCoordinatorPhase, VariableRefInput
from .refusal import Refused
from .source import Sample
from .variables_state import (
    FINAL,
    NS_PER_MS,
    MergedSnapshot,
    ProjectedPeerSnapshot,
    SnapshotProjectionError,
    _Peer,
    _time_is_holding,
    project_merged_snapshot_peer,
)


@dataclass(frozen=True)
class PeerBaseline:
    """Authoritative pre-step baseline captured from this request's Stage 2 `settle=False` read."""

    sample: Sample
    values: dict[str, object]
    connection_epoch: int
    connection_gen: int


BaselineMap = dict[str, PeerBaseline | None]


def build_step_window(
    *,
    from_ms: int,
    from_ns: int,
    to_ns: int,
    initial_hold: bool,
) -> dict[str, Any]:
    """Builds the strict 6-key `StepWindowWire` dictionary."""
    to_ms = to_ns // NS_PER_MS
    return {
        "from_ms": from_ms,
        "to_ms": to_ms,
        "delta_ms": max(0, to_ms - from_ms),
        "from_ns": from_ns,
        "to_ns": to_ns,
        "initial_hold": initial_hold,
    }


def step_error_detail(
    *,
    mutated: bool,
    reason: str | None = None,
    operation: dict[str, Any] | None = None,
    phase: StepCoordinatorPhase | None = None,
    instance: str | None = None,
    run_id: str | None = None,
    time_epoch: int | None = None,
    time: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Builds a `StepAndReadErrorDetail` dictionary for structured HTTP 4xx/5xx error responses."""
    detail: dict[str, Any] = {
        "mutated": mutated,
        "reason": reason,
        "operation": operation,
        "phase": phase,
    }
    if instance is not None:
        detail["instance"] = instance
    if run_id is not None:
        detail["run_id"] = run_id
    if time_epoch is not None:
        detail["time_epoch"] = time_epoch
    if time is not None:
        detail["time"] = dict(time)
    return detail


def fail_step(
    status: int,
    code: str,
    message: str,
    *,
    mutated: bool,
    reason: str | None = None,
    operation: dict[str, Any] | None = None,
    phase: StepCoordinatorPhase | None = None,
    instance: str | None = None,
    run_id: str | None = None,
    time_epoch: int | None = None,
    time: dict[str, Any] | None = None,
) -> NoReturn:
    """Raises a `Refused` error with a structured `StepAndReadErrorDetail` payload."""
    raise Refused(
        status,
        code,
        message,
        step_error_detail(
            mutated=mutated,
            reason=code if reason is None else reason,
            operation=operation,
            phase=phase,
            instance=instance,
            run_id=run_id,
            time_epoch=time_epoch,
            time=time,
        ),
    )


def _ns_to_ms_num(ns: int | None) -> int | float | None:
    if ns is None:
        return None
    return ns // NS_PER_MS if ns % NS_PER_MS == 0 else ns / NS_PER_MS


def _values_equal(a: object, b: object) -> bool:
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    return a == b


def parse_read_refs(
    read_map: Mapping[str, str | VariableRefInput | Mapping[str, Any]] | None,
) -> dict[str, tuple[str, str]]:
    """Validates and normalizes `read` alias mappings (`<peer>.<variable>` or `{peer, name}`)."""
    out: dict[str, tuple[str, str]] = {}
    for alias, ref in (read_map or {}).items():
        if not isinstance(alias, str) or not alias:
            fail_step(
                400,
                "invalid-field",
                f"read alias must be a non-empty string, got {alias!r}",
                mutated=False,
                phase="validate",
            )
        if isinstance(ref, VariableRefInput):
            out[alias] = (ref.peer, ref.name)
            continue
        if isinstance(ref, Mapping):
            if set(ref) != {"peer", "name"}:
                fail_step(
                    400,
                    "invalid-field",
                    f"read[{alias!r}] must have exact keys {{'peer', 'name'}}, got {sorted(map(str, ref))!r}",
                    mutated=False,
                    phase="validate",
                )
            peer = ref["peer"]
            var = ref["name"]
            if not isinstance(peer, str) or not peer or not isinstance(var, str) or not var:
                fail_step(
                    400,
                    "invalid-field",
                    f"read[{alias!r}] peer and name must be non-empty strings",
                    mutated=False,
                    phase="validate",
                )
            out[alias] = (peer, var)
            continue
        if not isinstance(ref, str):
            fail_step(
                400,
                "invalid-field",
                f"read[{alias!r}] must be '<peer>.<variable>' or {{peer, name}}, got {ref!r}",
                mutated=False,
                phase="validate",
            )
        peer, sep, var = ref.partition(".")
        if not (peer and sep and var):
            fail_step(
                400,
                "invalid-field",
                f"read[{alias!r}] must be '<peer>.<variable>' or {{peer, name}}, got {ref!r}",
                mutated=False,
                phase="validate",
            )
        out[alias] = (peer, var)
    return out


def validate_pre_step_snapshot(
    merged: MergedSnapshot,
    *,
    from_ns: int,
    start_epoch: int,
    initial_hold: bool,
) -> tuple[str, str, int] | None:
    """Validates that Stage 2 pre-read matches the start point `P`; returns `(code, message, status)` or `None`."""
    latest = merged.latest_time or merged.time
    if merged.time.ended or latest.ended:
        return "interrupted", "run ended while reading baseline snapshot", 409
    if not merged.time.paused or not latest.paused:
        return "snapshot-inconsistent", "simulation is no longer paused while reading baseline snapshot", 409
    if not merged.consistent:
        return "snapshot-inconsistent", "simulation time or time_epoch changed across baseline snapshot chunks", 409
    snap_holding = _time_is_holding(merged.time)
    if snap_holding != initial_hold:
        return "snapshot-inconsistent", "simulation holding state changed during baseline snapshot read", 409
    if merged.time.now_ns != from_ns:
        return (
            "snapshot-inconsistent",
            f"baseline snapshot virtual time does not match start point ({merged.time.now_ns} != {from_ns})",
            409,
        )
    if merged.time.time_epoch != start_epoch:
        return (
            "snapshot-inconsistent",
            f"baseline snapshot time_epoch does not match start point ({merged.time.time_epoch} != {start_epoch})",
            409,
        )
    return None


def capture_baseline_from_snapshot(
    peers: Mapping[str, _Peer],
    readable_peers: list[str],
    pre_merged: MergedSnapshot,
    *,
    pre_conn_epochs: Mapping[str, int],
    pre_connection_gen: int,
) -> BaselineMap:
    """Projects per-peer pre-step baselines strictly from this request's Stage 2 `MergedSnapshot`.

    Raises `SnapshotProjectionError` on schema/incarnation mismatch, omitted peer, or unprojectable availability.
    Peers that are unsettled, waiting (no sample), disconnected, or non-virtual get `None` (no diff baseline).
    """
    baselines: BaselineMap = {}
    for peer_name in readable_peers:
        peer = peers.get(peer_name)
        if peer is None:
            baselines[peer_name] = None
            continue
        proj = project_merged_snapshot_peer(peer, snapshot=pre_merged, run_state="paused")
        if proj.status == "observed" and proj.sample is not None and proj.virtual_time is not False:
            baselines[peer_name] = PeerBaseline(
                sample=proj.sample,
                values=dict(proj.values),
                connection_epoch=pre_conn_epochs.get(peer_name, peer.connection_epoch),
                connection_gen=pre_connection_gen,
            )
        else:
            baselines[peer_name] = None
    return baselines


def _compute_diff(
    baseline: PeerBaseline | None,
    *,
    peer: _Peer,
    proj: ProjectedPeerSnapshot,
    var_name: str,
    post_val: object,
    post_connection_gen: int,
) -> tuple[bool | None, bool | None]:
    """Computes `(changed, sample_updated)` strictly from this request's baseline; returns `(None, None)` when incomparable."""
    if baseline is None or proj.sample is None or proj.virtual_time is False:
        return None, None
    if post_connection_gen != baseline.connection_gen:
        return None, None
    if peer.connection_epoch != baseline.connection_epoch:
        return None, None
    pre_sample = baseline.sample
    post_sample = proj.sample
    if post_sample.incarnation != pre_sample.incarnation:
        return None, None
    if var_name not in baseline.values or var_name not in proj.values:
        return None, None
    pre_val = baseline.values[var_name]
    pre_seq = pre_sample.sequence if pre_sample.sequence >= 1 else None
    post_seq = post_sample.sequence if post_sample.sequence >= 1 else None
    if pre_seq is not None and post_seq is not None:
        if post_seq < pre_seq:
            return None, None
        if post_seq == pre_seq:
            if post_sample.time_ns != pre_sample.time_ns or not _values_equal(post_val, pre_val):
                return None, None
            return False, False
        if post_sample.time_ns < pre_sample.time_ns:
            return None, None
        return (not _values_equal(post_val, pre_val)), True
    if pre_seq is None and post_seq is None:
        if post_sample.time_ns < pre_sample.time_ns:
            return None, None
        if post_sample.time_ns > pre_sample.time_ns:
            return (not _values_equal(post_val, pre_val)), True
        if not _values_equal(post_val, pre_val):
            return None, None
        return False, False
    return None, None


def build_readings(
    *,
    peers: Mapping[str, _Peer],
    parsed_reads: Mapping[str, tuple[str, str]],
    baselines: BaselineMap,
    merged: MergedSnapshot | None,
    post_connection_gen: int = 0,
) -> dict[str, dict[str, Any]]:
    """Projects requested read aliases from one consistent `MergedSnapshot` via `project_merged_snapshot_peer`.

    Propagates `SnapshotProjectionError` when any requested known peer fails strict RPC projection.
    """
    out: dict[str, dict[str, Any]] = {}
    peer_cache: dict[str, ProjectedPeerSnapshot] = {}
    for alias, (peer_name, var_name) in parsed_reads.items():
        peer = peers.get(peer_name)
        if peer is None:
            out[alias] = {"status": "missing", "peer": peer_name, "name": var_name, "reason": "unknown-participant"}
            continue
        entry = peer.index.get(var_name)
        if entry is None:
            out[alias] = {"status": "missing", "peer": peer_name, "name": var_name, "reason": "unknown-variable"}
            continue
        if merged is None:
            raise SnapshotProjectionError(
                "snapshot-failed",
                f"no snapshot was returned for peer {peer_name!r}",
                http_status=502,
            )
        proj = peer_cache.get(peer_name)
        if proj is None:
            proj = project_merged_snapshot_peer(peer, snapshot=merged, run_state="paused")
            peer_cache[peer_name] = proj
        sample = proj.sample
        values = proj.values
        availability = proj.availability.get(var_name, entry.get("availability", "active"))
        meta = {
            "virtual_time": proj.virtual_time,
            "step_ns": peer.step_ns,
            "step_ms": _ns_to_ms_num(peer.step_ns),
            "sample_period_ns": peer.sample_period_ns,
            "sample_period_ms": _ns_to_ms_num(peer.sample_period_ns),
        }
        last_fields = {
            "last_value": values.get(var_name) if sample is not None else None,
            "last_sample_ms": None if sample is None else sample.time_ns // NS_PER_MS,
            "last_sample_ns": None if sample is None else sample.time_ns,
            "last_sample_seq": sample.sequence if (sample is not None and sample.sequence >= 1) else None,
        }
        if proj.status == "disconnected":
            out[alias] = {
                "status": "ecu-disconnected",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **last_fields,
                **meta,
            }
            continue
        if proj.status == "not-settled":
            out[alias] = {
                "status": "not-settled",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **last_fields,
                **meta,
            }
            continue
        if proj.status == "waiting" or sample is None:
            out[alias] = {
                "status": "waiting",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **meta,
            }
            continue
        val = values.get(var_name)
        changed, sample_updated = _compute_diff(
            baselines.get(peer_name),
            peer=peer,
            proj=proj,
            var_name=var_name,
            post_val=val,
            post_connection_gen=post_connection_gen,
        )
        out[alias] = {
            "status": "observed",
            "peer": peer_name,
            "name": var_name,
            "value": val,
            "changed": changed,
            "availability": availability,
            "sample_ms": sample.time_ns // NS_PER_MS,
            "sample_ns": sample.time_ns,
            "sample_seq": sample.sequence if sample.sequence >= 1 else None,
            "sample_updated": sample_updated,
            **meta,
        }
    return out


_ZERO_APPLIED_FINAL_STATES = frozenset({"late", "invalid", "busy"})


def project_one_write(
    *,
    seq: int,
    peer_name: str,
    var_name: str,
    value: object,
    idx: int,
    peer_res: dict[str, Any] | None,
    peer_total: int | None = None,
) -> dict[str, Any]:
    """Projects one target variable write outcome from its peer operation record."""
    if peer_res is None:
        return {
            "status": "unknown",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": None,
            "late": False,
            "reason": "operation outcome unavailable",
            "peer_state": "unknown",
        }
    pstate = peer_res["state"]
    applied_at_ms = peer_res.get("applied_at_ms")
    late = bool(peer_res.get("late", False))
    reason = peer_res.get("reason")
    applied_writes = peer_res.get("applied_writes")
    if pstate == "applied":
        return {
            "status": "applied",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": applied_at_ms,
            "late": late,
        }
    if pstate == "queued":
        return {
            "status": "queued",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": None,
            "late": False,
        }
    if pstate in ("rejected", "cancelled"):
        if (
            type(applied_writes) is int
            and peer_total is not None
            and 0 <= applied_writes < peer_total
            and 0 <= idx < peer_total
        ):
            if 0 <= idx < applied_writes:
                return {
                    "status": "applied",
                    "peer": peer_name,
                    "name": var_name,
                    "value": value,
                    "seq": seq,
                    "applied_at_ms": applied_at_ms,
                    "late": late,
                }
            return {
                "status": "not-applied",
                "peer": peer_name,
                "name": var_name,
                "value": value,
                "seq": seq,
                "applied_at_ms": applied_at_ms,
                "late": late,
                "reason": reason or pstate,
                "peer_state": pstate,
            }
        if type(applied_writes) is int and applied_writes == 0 and peer_total is None:
            return {
                "status": "not-applied",
                "peer": peer_name,
                "name": var_name,
                "value": value,
                "seq": seq,
                "applied_at_ms": applied_at_ms,
                "late": late,
                "reason": reason or pstate,
                "peer_state": pstate,
            }
        return {
            "status": "unknown",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": applied_at_ms,
            "late": late,
            "reason": reason or pstate,
            "peer_state": pstate,
        }
    if pstate in _ZERO_APPLIED_FINAL_STATES:
        return {
            "status": "not-applied",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": applied_at_ms,
            "late": late or (pstate == "late"),
            "reason": reason or pstate,
            "peer_state": pstate,
        }
    return {
        "status": "unknown",
        "peer": peer_name,
        "name": var_name,
        "value": value,
        "seq": seq,
        "applied_at_ms": applied_at_ms,
        "late": late,
        "reason": reason or ("write has not been queued by the ECU yet" if pstate == "sent" else pstate),
        "peer_state": pstate,
    }


def build_write_outcomes(
    seq: int,
    writes: list[tuple[str, str, object]] | None,
    op_record: dict[str, Any] | None,
) -> dict[str, dict[str, dict[str, Any]]]:
    """Projects an operation record and write items into peer-nested `StepWriteOutcomeWire` entries (`out[peer][var]`)."""
    peers_map: dict[str, dict[str, Any]] = op_record["peers"] if op_record is not None else {}
    out: dict[str, dict[str, dict[str, Any]]] = {}
    if writes:
        per_peer_total: dict[str, int] = {}
        for peer_name, _, _ in writes:
            per_peer_total[peer_name] = per_peer_total.get(peer_name, 0) + 1
        per_peer_idx: dict[str, int] = {}
        for peer_name, var_name, value in writes:
            idx = per_peer_idx.get(peer_name, 0)
            per_peer_idx[peer_name] = idx + 1
            out.setdefault(peer_name, {})[var_name] = project_one_write(
                seq=seq,
                peer_name=peer_name,
                var_name=var_name,
                value=value,
                idx=idx,
                peer_total=per_peer_total[peer_name],
                peer_res=peers_map.get(peer_name),
            )
        return out
    if peers_map:
        for peer_name, peer_res in peers_map.items():
            out.setdefault(peer_name, {})[""] = project_one_write(
                seq=seq,
                peer_name=peer_name,
                var_name="",
                value=None,
                idx=0,
                peer_total=None,
                peer_res=peer_res,
            )
        return out
    out["*"] = {
        "": {
            "status": "unknown",
            "peer": "*",
            "name": "",
            "value": None,
            "seq": seq,
            "applied_at_ms": None,
            "late": False,
            "reason": "operation not found",
            "peer_state": "unknown",
        },
    }
    return out


def build_step_and_read_response(
    *,
    instance: str,
    run_id: str,
    final_epoch: int,
    from_ms: int,
    from_ns: int,
    to_ns: int,
    initial_hold: bool,
    writes_out: dict[str, dict[str, dict[str, Any]]],
    staged_out: dict[str, dict[str, dict[str, Any]]] | None,
    readings: dict[str, dict[str, Any]],
    op_record: dict[str, Any] | None,
) -> dict[str, Any]:
    """Assembles the HTTP 200 `StepAndReadResponse` wire dictionary including strict 6-key `StepWindowWire`."""
    all_outcomes = [
        item
        for peer_outcomes in writes_out.values()
        for item in peer_outcomes.values()
    ]
    if staged_out is not None:
        all_outcomes.extend(
            item
            for peer_outcomes in staged_out.values()
            for item in peer_outcomes.values()
        )
    all_writes_applied = all(item["status"] == "applied" for item in all_outcomes)
    failed_writes = [item for item in all_outcomes if item["status"] in ("not-applied", "unknown")]
    degraded_readings = any(r["status"] != "observed" for r in readings.values())
    status = "partial" if (failed_writes or degraded_readings) else "ok"

    inline_error: dict[str, Any] | None = None
    if failed_writes:
        code = "write-not-applied" if any(item["status"] == "not-applied" for item in failed_writes) else "write-failed"
        reasons = [
            f"{item['peer']}.{item['name'] or '*'}: {item.get('reason') or item['status']}"
            for item in failed_writes[:5]
        ]
        prefix = (
            "one or more writes were not applied after advancing virtual time: "
            if code == "write-not-applied"
            else "one or more writes had an unknown outcome after advancing virtual time: "
        )
        inline_error = {
            "code": code,
            "message": prefix + "; ".join(reasons),
            "outcome": "unknown",
        }

    return {
        "status": status,
        "instance": instance,
        "run_id": run_id,
        "time_epoch": final_epoch,
        "all_writes_applied": all_writes_applied,
        "time": build_step_window(
            from_ms=from_ms,
            from_ns=from_ns,
            to_ns=to_ns,
            initial_hold=initial_hold,
        ),
        "writes": writes_out,
        "readings": readings,
        "staged_writes": staged_out,
        "operation": op_record,
        "error": inline_error,
    }


def validate_stage7_snapshot(
    merged: MergedSnapshot,
    *,
    to_ns: int,
    stage6_holding: bool,
    expected_epoch: int | None,
    expected_epoch_authoritative: bool,
) -> tuple[str, str] | None:
    """Validates Stage 7 snapshot consistency and strict time/epoch invariants; returns `(reason, message)` or `None`."""
    latest = merged.latest_time or merged.time
    if merged.time.ended or latest.ended:
        return "run-ended", "run ended while reading snapshot"
    if not merged.time.paused or not latest.paused:
        return "epoch-mismatch", "simulation resumed while reading snapshot"
    if not merged.consistent:
        return "epoch-mismatch", "simulation time or time_epoch changed across snapshot chunks"
    snap_holding = _time_is_holding(merged.time)
    if snap_holding and not stage6_holding:
        return "epoch-mismatch", "snapshot time lagged in pre-start hold"
    if merged.time.now_ns != to_ns:
        return "epoch-mismatch", f"snapshot virtual time changed ({merged.time.now_ns} != {to_ns})"
    if (
        expected_epoch is not None
        and (expected_epoch_authoritative or merged.time.time_epoch > 0)
        and merged.time.time_epoch != expected_epoch
    ):
        return (
            "epoch-mismatch",
            f"time_epoch changed during snapshot ({merged.time.time_epoch} != {expected_epoch})",
        )
    return None
