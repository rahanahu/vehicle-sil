"""Pure request-read parsing, snapshot reading projection, and response assembly for `StepCoordinator`.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, NoReturn

from .contracts import StepCoordinatorPhase
from .refusal import Refused
from .source import Sample
from .variables_state import (
    FINAL,
    NS_PER_MS,
    MergedSnapshot,
    _Peer,
    _trivial_settled_for_sample,
    project_merged_snapshot_peer,
    project_peer_availability,
)

PrevSampleMap = dict[str, tuple[tuple[str, int, int] | None, tuple[bool, object]]]
LastObservedMap = Mapping[str, tuple[Sample, Mapping[str, object]]]


def step_error_detail(
    *,
    mutated: bool,
    reason: str | None = None,
    operation: dict[str, Any] | None = None,
    phase: StepCoordinatorPhase | None = None,
) -> dict[str, Any]:
    """Builds a `StepAndReadErrorDetail` dictionary for structured HTTP 4xx/5xx error responses."""
    return {"mutated": mutated, "reason": reason, "operation": operation, "phase": phase}


def fail_step(
    status: int,
    code: str,
    message: str,
    *,
    mutated: bool,
    reason: str | None = None,
    operation: dict[str, Any] | None = None,
    phase: StepCoordinatorPhase | None = None,
) -> NoReturn:
    """Raises a `Refused` error with a structured `StepAndReadErrorDetail` payload."""
    raise Refused(
        status,
        code,
        message,
        step_error_detail(mutated=mutated, reason=code if reason is None else reason, operation=operation, phase=phase),
    )


def _ns_to_ms_num(ns: int | None) -> int | float | None:
    if ns is None:
        return None
    return ns // NS_PER_MS if ns % NS_PER_MS == 0 else ns / NS_PER_MS


def _values_equal(a: object, b: object) -> bool:
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    return a == b


def parse_read_refs(read_map: Mapping[str, str] | None) -> dict[str, tuple[str, str]]:
    """Validates and splits `read` alias mappings of the form `<peer>.<variable>`."""
    out: dict[str, tuple[str, str]] = {}
    for alias, ref in (read_map or {}).items():
        peer, sep, var = ref.partition(".")
        if not (peer and sep and var):
            fail_step(
                400,
                "invalid-field",
                f"read[{alias!r}] must be '<peer>.<variable>', got {ref!r}",
                mutated=False,
                phase="validate",
            )
        out[alias] = (peer, var)
    return out


def capture_prev_samples(
    peers: Mapping[str, _Peer],
    parsed_reads: Mapping[str, tuple[str, str]],
    *,
    last_observed: LastObservedMap | None = None,
) -> PrevSampleMap:
    """Snapshots pre-step `(incarnation, sequence, time_ns)` and decoded values for `changed`/`sample_updated`."""
    prev: PrevSampleMap = {}
    for alias, (peer_name, var_name) in parsed_reads.items():
        peer = peers.get(peer_name)
        if peer is None:
            prev[alias] = (None, (False, None))
            continue
        best_sample: Sample | None = None
        best_vals: Mapping[str, object] | None = None
        if peer.sample is not None and peer.sample.incarnation == peer.incarnation:
            best_sample = peer.sample
            best_vals = peer.values()
        if last_observed is not None and (obs := last_observed.get(peer_name)) is not None:
            obs_sample, obs_vals = obs
            if obs_sample.incarnation == peer.incarnation and (
                best_sample is None
                or (obs_sample.time_ns, obs_sample.sequence) > (best_sample.time_ns, best_sample.sequence)
            ):
                best_sample = obs_sample
                best_vals = obs_vals
        if best_sample is not None and best_vals is not None:
            prev[alias] = (
                (best_sample.incarnation, best_sample.sequence, best_sample.time_ns),
                (var_name in best_vals, best_vals.get(var_name)),
            )
        else:
            prev[alias] = (None, (False, None))
    return prev


def build_readings(
    *,
    peers: Mapping[str, _Peer],
    parsed_reads: Mapping[str, tuple[str, str]],
    prev_samples: PrevSampleMap,
    merged: MergedSnapshot | None,
    observed_out: dict[str, tuple[Sample, dict[str, object]] | None] | None = None,
) -> dict[str, dict[str, Any]]:
    """Projects requested read aliases from one consistent `MergedSnapshot` into `SnapshotReadingWire` records."""
    out: dict[str, dict[str, Any]] = {}
    peer_cache: dict[str, tuple[bool, Sample | None, dict[str, object], dict[str, str]]] = {}
    for alias, (peer_name, var_name) in parsed_reads.items():
        peer = peers.get(peer_name)
        if peer is None:
            out[alias] = {"status": "missing", "peer": peer_name, "name": var_name, "reason": "unknown-participant"}
            continue
        entry = peer.index.get(var_name)
        if entry is None:
            out[alias] = {"status": "missing", "peer": peer_name, "name": var_name, "reason": "unknown-variable"}
            continue
        projected = peer_cache.get(peer_name)
        if projected is None:
            if merged is not None:
                projected = project_merged_snapshot_peer(
                    peer,
                    connected=peer.connected,
                    snapshot=merged,
                )
            else:
                trivial = (not peer.connected) or (peer.virtual_time is False)
                projected = (_trivial_settled_for_sample(trivial, None, None), None, {}, project_peer_availability(peer, None))
            peer_cache[peer_name] = projected
            if observed_out is not None:
                observed_out[peer_name] = (projected[1], projected[2]) if projected[1] is not None else None
        peer_settled, sample, values, projected_av = projected
        availability = projected_av.get(var_name, entry.get("availability", "active"))
        meta = {
            "virtual_time": peer.virtual_time,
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
        if not peer.connected:
            out[alias] = {
                "status": "ecu-disconnected",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **last_fields,
                **meta,
            }
            continue
        if not peer_settled:
            out[alias] = {
                "status": "not-settled",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **last_fields,
                **meta,
            }
            continue
        if sample is None:
            out[alias] = {
                "status": "waiting",
                "peer": peer_name,
                "name": var_name,
                "availability": availability,
                **meta,
            }
            continue
        val = values.get(var_name)
        prev_key, (prev_had, prev_val) = prev_samples.get(alias, (None, (False, None)))
        out[alias] = {
            "status": "observed",
            "peer": peer_name,
            "name": var_name,
            "value": val,
            "changed": (not prev_had) or (not _values_equal(val, prev_val)),
            "availability": availability,
            "sample_ms": sample.time_ns // NS_PER_MS,
            "sample_ns": sample.time_ns,
            "sample_seq": sample.sequence if sample.sequence >= 1 else None,
            "sample_updated": (sample.incarnation, sample.sequence, sample.time_ns) != prev_key,
            **meta,
        }
    return out


def project_one_write(
    *,
    seq: int,
    peer_name: str,
    var_name: str,
    value: object,
    idx: int,
    peer_res: dict[str, Any] | None,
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
    if pstate in ("queued", "sent"):
        return {
            "status": "queued",
            "peer": peer_name,
            "name": var_name,
            "value": value,
            "seq": seq,
            "applied_at_ms": None,
            "late": False,
        }
    if pstate in FINAL and pstate != "unknown":
        if isinstance(applied_writes, int) and idx < applied_writes:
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
        "reason": reason or pstate,
        "peer_state": pstate,
    }


def build_write_outcomes(
    seq: int,
    writes: list[tuple[str, str, object]] | None,
    op_record: dict[str, Any] | None,
) -> dict[str, dict[str, Any]]:
    """Projects an operation record and write items into `StepWriteOutcomeWire` entries keyed by `<peer>.<var>`."""
    peers_map: dict[str, dict[str, Any]] = op_record["peers"] if op_record is not None else {}
    out: dict[str, dict[str, Any]] = {}
    if writes:
        per_peer_idx: dict[str, int] = {}
        for peer_name, var_name, value in writes:
            idx = per_peer_idx.get(peer_name, 0)
            per_peer_idx[peer_name] = idx + 1
            out[f"{peer_name}.{var_name}"] = project_one_write(
                seq=seq,
                peer_name=peer_name,
                var_name=var_name,
                value=value,
                idx=idx,
                peer_res=peers_map.get(peer_name),
            )
        return out
    if peers_map:
        for peer_name, peer_res in peers_map.items():
            out[peer_name] = project_one_write(
                seq=seq,
                peer_name=peer_name,
                var_name="",
                value=None,
                idx=0,
                peer_res=peer_res,
            )
        return out
    out["*"] = {
        "status": "unknown",
        "peer": "*",
        "name": "",
        "value": None,
        "seq": seq,
        "applied_at_ms": None,
        "late": False,
        "reason": "operation not found",
        "peer_state": "unknown",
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
    writes_out: dict[str, dict[str, Any]],
    staged_out: dict[str, dict[str, Any]] | None,
    readings: dict[str, dict[str, Any]],
    op_record: dict[str, Any] | None,
) -> dict[str, Any]:
    """Assembles the HTTP 200 `StepAndReadResponse` wire dictionary including strict 6-key `StepWindowWire`."""
    all_outcomes = [*writes_out.values(), *(staged_out.values() if staged_out is not None else ())]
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
        inline_error = {
            "code": code,
            "message": "one or more writes were not applied after advancing virtual time: " + "; ".join(reasons),
            "outcome": "unknown",
        }

    to_ms = to_ns // NS_PER_MS
    return {
        "status": status,
        "instance": instance,
        "run_id": run_id,
        "time_epoch": final_epoch,
        "all_writes_applied": all_writes_applied,
        "time": {
            "from_ms": from_ms,
            "to_ms": to_ms,
            "delta_ms": max(0, to_ms - from_ms),
            "from_ns": from_ns,
            "to_ns": to_ns,
            "initial_hold": initial_hold,
        },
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
    to_ns_exact: bool,
    stage6_holding: bool,
    expected_epoch: int | None,
    expected_epoch_authoritative: bool,
    pause_requested: bool,
) -> tuple[str, str] | None:
    """Validates Stage 7 snapshot consistency and time/epoch invariants; returns `(reason, message)` or `None`."""
    latest = merged.latest_time or merged.time
    if merged.time.ended or latest.ended:
        return "run-ended", "run ended while reading snapshot"
    if not merged.time.paused or not latest.paused:
        return "epoch-mismatch", "simulation resumed while reading snapshot"
    if not merged.consistent:
        return "epoch-mismatch", "simulation time or time_epoch changed across snapshot chunks"
    snap_holding = merged.time.holding or (
        merged.time.paused and not merged.time.running and not merged.time.ended
    )
    if snap_holding and not stage6_holding:
        return "epoch-mismatch", "snapshot time lagged in pre-start hold"
    time_matches = (
        merged.time.now_ns == to_ns
        if to_ns_exact
        else (merged.time.now_ns // NS_PER_MS == to_ns // NS_PER_MS)
    )
    if not time_matches:
        return "epoch-mismatch", f"snapshot virtual time changed ({merged.time.now_ns} != {to_ns})"
    if (
        expected_epoch is not None
        and (expected_epoch_authoritative or merged.time.time_epoch > 0)
        and merged.time.time_epoch != expected_epoch
        and not (
            pause_requested
            and merged.time.paused
            and merged.time.time_epoch > expected_epoch
            and time_matches
        )
    ):
        return (
            "epoch-mismatch",
            f"time_epoch changed during snapshot ({merged.time.time_epoch} != {expected_epoch})",
        )
    return None

