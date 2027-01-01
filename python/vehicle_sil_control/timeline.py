# SPDX-License-Identifier: MIT
"""Standard-library-only analyzer for vehicle-sil timeline files (format 2, 3, and 4).

Loads ``*.timeline.json`` written by ``vehicle_sil_launch run --timeline`` and provides
bounded, JSON-serializable progressive drill-down queries (``summary``, ``window``,
``value_at``, ``stats``, ``events``, ``can_frames``, ``diff``) without external packages
(safe under ``python -S``).
"""
from __future__ import annotations

import bisect
import copy
import dataclasses
import json
import math
import os
import pathlib
from typing import Any, Literal, Mapping, Sequence, Union

from ._timeline_diff import (
    _DiffReasons,
    _copy_fault,
    _diff_timeline_pair_with_reasons,
    _diff_timelines_with_reasons as _diff_timelines_impl_with_reasons,
    _fault_overlaps_window,
)
from .can_log import (
    CanLogError,
    CanLogReader,
    NormalizedCanFilter,
    _NS_PER_MS,
    _format_can_id_hex,
    can_log_path_for,
    decode_j1939_id,
    match_can_id_prefix,
    match_j1939_pgn_prefix,
    normalize_can_filter_args,
    open_and_verify_can_log,
    validate_can_log_metadata,
)

TIMELINE_FORMAT = 4
SUPPORTED_TIMELINE_FORMATS = (2, 3, 4)
_VALID_FAULT_DIRECTIONS = frozenset({"tx", "rx", "both"})
_VALID_FAULT_NETWORK_KINDS = frozenset({"can", "lin", "ethernet"})
_VALID_WATCH_COMBINATORS = frozenset({"all", "any"})
_VALID_AVAILABILITY_STATES = frozenset({"active", "inactive", "unknown"})
_VALID_AVAILABILITY_REASONS = frozenset({
    "mismatch",
    "not_reported",
    "no_sample_yet",
    "no_sample_in_window",
    "no_value_since_availability",
    "disconnected",
})
_VALID_TRANSITIONS = frozenset({"changed", "rising", "falling"})
_VALID_TRANSITION_REASONS = frozenset({
    "mismatch",
    "no_prior_sample",
    "no_new_sample_at_time",
    "generation_reset",
    "sequence_gap",
    "disconnected",
    "non_finite",
})
_KNOWN_TOP_KEYS = frozenset({
    "vehicle_sil_timeline",
    "vehicle_sil",
    "file",
    "variant",
    "params",
    "time_step_ms",
    "scenario",
    "recorded_to_ms",
    "variables",
    "steps",
    "lines",
    "series",
    "findings",
    "events",
    "can_frames",
    "faults",
    "limits",
    "recording",
    "can_log",
    "peer_generations",
})

# Built-in per-participant wall-clock metrics excluded during determinism comparisons.
# All other built-in variables (such as ecu.connected, peer.steps, j1939.*) are deterministic.
WALL_CLOCK_VARIABLES: frozenset[str] = frozenset({"peer.speed", "peer.app_time_max_us"})
# Reserved controller participant name that cannot be a user-configured participant (libs/config).
_RESERVED_PARTICIPANT_NAMES: frozenset[str] = frozenset({"SimulationController"})
# Shared explicit whitespace set (Unicode White_Space + BOM U+FEFF), kept identical to gui/timeline/src/diff.ts.
_SHARED_WHITESPACE_CHARS: frozenset[str] = frozenset(
    "\t\n\v\f\r \u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def is_wall_clock_variable(full_name: str) -> bool:
    """Return True if ``full_name`` is a participant-prefixed wall-clock metric (e.g. ``Engine.peer.speed``)."""
    if not isinstance(full_name, str):
        raise TypeError(f"full_name must be a str, got {type(full_name).__name__}")
    participant, sep, var_name = full_name.partition(".")
    if not sep or not participant or var_name not in WALL_CLOCK_VARIABLES:
        return False
    if participant.startswith("-") or participant in _RESERVED_PARTICIPANT_NAMES:
        return False
    all_whitespace = True
    for ch in participant:
        code = ord(ch)
        if code < 0x20 or code == 0x7F or 0xD800 <= code <= 0xDFFF:
            return False
        if ch not in _SHARED_WHITESPACE_CHARS:
            all_whitespace = False
    return not all_whitespace

_PathLike = Union[str, os.PathLike[str]]


class TimelineError(ValueError):
    """Raised when a timeline file or payload is invalid or a query argument is out of range."""


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    if _is_strict_int(value):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _non_negative_finite_float(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    try:
        out = float(value)
    except OverflowError:
        return None
    if not (math.isfinite(out) and out >= 0.0):
        return None
    return 0.0 if out == 0.0 else out


def _to_finite_float(value: Any, name: str) -> float:
    if not _is_finite_number(value):
        raise TimelineError(f"{name} must be a finite number, got {value!r}")
    try:
        out = float(value)
    except OverflowError as exc:
        raise TimelineError(f"{name} is out of float range, got {value!r}") from exc
    if not math.isfinite(out):
        raise TimelineError(f"{name} must be a finite number, got {value!r}")
    return 0.0 if out == 0.0 else out


def _validate_non_negative_int(value: Any, name: str) -> int:
    if not _is_strict_int(value) or value < 0:
        raise TimelineError(f"{name} must be a non-negative integer, got {value!r}")
    return value


def _validate_finite_float(value: Any, name: str) -> float:
    return _to_finite_float(value, name)


def _validate_non_negative_float(value: Any, name: str) -> float:
    val = _to_finite_float(value, name)
    if val < 0.0:
        raise TimelineError(f"{name} must be non-negative, got {value!r}")
    return val


def _validate_point_scalar(value: Any, label: str) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        raise TimelineError(f"{label} must not be a non-finite float, got {value!r}")
    return value


def _validate_nullable_scalar(value: Any, label: str) -> Any:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if _is_strict_int(value):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise TimelineError(f"{label} must be a finite number, boolean, or null, got {value!r}")
        return 0.0 if value == 0.0 else value
    raise TimelineError(f"{label} must be a finite number, boolean, or null, got {value!r}")


def _normalize_comparisons(raw_list: list[Any], label: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for eidx, raw_exp in enumerate(raw_list):
        if not isinstance(raw_exp, Mapping):
            raise TimelineError(f"{label}[{eidx}] must be an object")
        exp = dict(raw_exp)
        op_raw = exp.get("op")
        if "op" not in exp or not isinstance(op_raw, str):
            raise TimelineError(f"{label}[{eidx}].op must be a string, got {op_raw!r}")
        exp["value"] = _validate_nullable_scalar(exp.get("value", None), f"{label}[{eidx}].value")
        tol_raw = exp.get("tolerance", None)
        if tol_raw is None:
            exp["tolerance"] = None
        else:
            exp["tolerance"] = _to_finite_float(tol_raw, f"{label}[{eidx}].tolerance")
        if "variable" in exp:
            if exp["variable"] is None:
                del exp["variable"]
            elif not isinstance(exp["variable"], str):
                raise TimelineError(
                    f"{label}[{eidx}].variable must be a string or null, got {exp['variable']!r}"
                )
        out.append(exp)
    return out


_CAN_EVIDENCE_TIME_KEYS = ("at_ms", "started_at_ms", "observable_at_ms", "ack_at_ms")
_CAN_EVIDENCE_INT_BOUNDS = (
    ("can_id", 0x1FFFFFFF),
    ("pgn", 0x3FFFF),
    ("sa", 255),
    ("da", 255),
)
_CAN_EVIDENCE_SEQ_KEYS = ("seq", "first_seq", "last_seq")


def _normalize_can_evidence(raw_ce: Any, label: str) -> dict[str, Any]:
    if not isinstance(raw_ce, Mapping):
        raise TimelineError(f"{label} must be an object")
    ce = dict(raw_ce)
    for req_str in ("network", "kind"):
        if req_str not in ce or not isinstance(ce[req_str], str):
            raise TimelineError(f"{label}.{req_str} must be a string, got {ce.get(req_str)!r}")
    if "matched_count" not in ce or not _is_strict_int(ce["matched_count"]) or ce["matched_count"] < 0:
        raise TimelineError(
            f"{label}.matched_count must be a non-negative integer, got {ce.get('matched_count')!r}"
        )
    if "signals" not in ce or not isinstance(ce["signals"], list):
        raise TimelineError(f"{label}.signals must be a list")

    # Reader compat rule: explicit null on the 4 optional timing keys normalizes to omitted
    # so canonical output (including Timeline.to_dict()) never emits null for them.
    for tkey in _CAN_EVIDENCE_TIME_KEYS:
        if tkey in ce:
            if ce[tkey] is None:
                del ce[tkey]
            else:
                ce[tkey] = _validate_non_negative_float(ce[tkey], f"{label}.{tkey}")
    if "started_at_ms" in ce and "at_ms" in ce and ce["started_at_ms"] == ce["at_ms"]:
        del ce["started_at_ms"]

    if "message" in ce:
        if ce["message"] is None:
            del ce["message"]
        elif not isinstance(ce["message"], str):
            raise TimelineError(f"{label}.message must be a string or null, got {ce['message']!r}")
    if "extended" in ce:
        if ce["extended"] is None:
            del ce["extended"]
        elif not isinstance(ce["extended"], bool):
            raise TimelineError(f"{label}.extended must be a boolean or null, got {ce['extended']!r}")
    for ikey, max_val in _CAN_EVIDENCE_INT_BOUNDS:
        if ikey in ce:
            if ce[ikey] is None:
                del ce[ikey]
            elif not _is_strict_int(ce[ikey]) or ce[ikey] < 0 or ce[ikey] > max_val:
                raise TimelineError(
                    f"{label}.{ikey} must be an integer in 0..{max_val} or null, got {ce[ikey]!r}"
                )
    for skey in _CAN_EVIDENCE_SEQ_KEYS:
        if skey in ce:
            if ce[skey] is None:
                del ce[skey]
            elif not _is_strict_int(ce[skey]) or ce[skey] < 1:
                raise TimelineError(
                    f"{label}.{skey} must be a positive integer (>= 1) or null, got {ce[skey]!r}"
                )

    norm_signals: list[dict[str, Any]] = []
    for sidx, raw_sig in enumerate(ce["signals"]):
        if not isinstance(raw_sig, Mapping):
            raise TimelineError(f"{label}.signals[{sidx}] must be an object")
        sig = dict(raw_sig)
        for sf in ("name", "expected", "actual", "state"):
            if sf not in sig or not isinstance(sig[sf], str):
                raise TimelineError(
                    f"{label}.signals[{sidx}].{sf} must be a string, got {sig.get(sf)!r}"
                )
        if "matched" not in sig or not isinstance(sig["matched"], bool):
            raise TimelineError(
                f"{label}.signals[{sidx}].matched must be a boolean, got {sig.get('matched')!r}"
            )
        norm_signals.append(sig)
    ce["signals"] = norm_signals
    return ce


def _normalize_step_failure(
    fail_obj: dict[str, Any],
    *,
    watch_conds: list[Any],
    step_idx: int,
    written_applied_overrides: dict[str, dict[int, bool | None]],
) -> dict[str, Any]:
    if fail_obj.get("at_ms") is not None:
        fail_obj["at_ms"] = _to_finite_float(fail_obj["at_ms"], f"steps[{step_idx}].failure.at_ms")
    if "code" in fail_obj and fail_obj["code"] is not None and not isinstance(fail_obj["code"], str):
        raise TimelineError(f"timeline 'steps[{step_idx}].failure.code' must be a string or null")

    if "conditions" in fail_obj:
        raw_conds = fail_obj["conditions"]
        if not isinstance(raw_conds, list):
            raise TimelineError(f"timeline 'steps[{step_idx}].failure.conditions' must be a list")
        seen_cond_indices: set[int] = set()
        norm_conds: list[dict[str, Any]] = []
        for cidx, raw_fc in enumerate(raw_conds):
            if not isinstance(raw_fc, Mapping):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.conditions[{cidx}]' must be an object"
                )
            fc = dict(raw_fc)
            if "condition" not in fc:
                cond_idx = cidx
                fc["condition"] = cond_idx
            else:
                cond_raw = fc["condition"]
                if cond_raw is None or not _is_strict_int(cond_raw) or cond_raw < 0:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].condition' "
                        f"must be a non-negative integer, got {cond_raw!r}"
                    )
                cond_idx = cond_raw
            if cond_idx in seen_cond_indices:
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.conditions' has duplicate condition index {cond_idx}"
                )
            seen_cond_indices.add(cond_idx)

            wc = (
                watch_conds[cond_idx]
                if 0 <= cond_idx < len(watch_conds) and isinstance(watch_conds[cond_idx], Mapping)
                else None
            )
            if "actual" not in fc:
                raw_actual = fc.pop("value", None)
            else:
                raw_actual = fc["actual"]
                fc.pop("value", None)
            fc["actual"] = _validate_nullable_scalar(
                raw_actual, f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].actual'"
            )
            if "variable" in fc and fc["variable"] is not None and not isinstance(fc["variable"], str):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].variable' must be a string"
                )
            if not isinstance(fc.get("variable"), str) and wc is not None and isinstance(wc.get("variable"), str):
                fc["variable"] = wc["variable"]

            if "expected" in fc:
                if not isinstance(fc["expected"], list):
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].expected' must be a list"
                    )
                fc["expected"] = _normalize_comparisons(
                    fc["expected"],
                    f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].expected'",
                )
            elif wc is not None and isinstance(wc.get("compare"), list):
                fc["expected"] = _normalize_comparisons(
                    _clone_json(wc["compare"]),
                    f"timeline 'steps[{step_idx}].watch.conditions[{cond_idx}].compare'",
                )

            if "sample_ms" in fc and fc["sample_ms"] is not None:
                fc["sample_ms"] = _to_finite_float(
                    fc["sample_ms"], f"steps[{step_idx}].failure.conditions[{cidx}].sample_ms"
                )

            if "expected_availability" in fc:
                exp_av = fc["expected_availability"]
                if not isinstance(exp_av, str) or exp_av not in _VALID_AVAILABILITY_STATES:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].expected_availability' "
                        f"must be one of 'active', 'inactive', 'unknown', got {exp_av!r}"
                    )
            elif wc is not None and isinstance(wc.get("availability"), str):
                fc["expected_availability"] = wc["availability"]

            if "actual_availability" in fc and fc["actual_availability"] is not None:
                act_av = fc["actual_availability"]
                if not isinstance(act_av, str) or act_av not in _VALID_AVAILABILITY_STATES:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].actual_availability' "
                        f"must be one of 'active', 'inactive', 'unknown', or null, got {act_av!r}"
                    )

            for av_tfield in ("availability_ms", "availability_since_ms"):
                if av_tfield in fc and fc[av_tfield] is not None:
                    fc[av_tfield] = _validate_non_negative_float(
                        fc[av_tfield], f"steps[{step_idx}].failure.conditions[{cidx}].{av_tfield}"
                    )

            if "availability_reason" in fc and fc["availability_reason"] is not None:
                av_reason = fc["availability_reason"]
                if not isinstance(av_reason, str) or av_reason not in _VALID_AVAILABILITY_REASONS:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].availability_reason' "
                        f"must be a valid availability failure reason or null, got {av_reason!r}"
                    )

            if "expected_transition" in fc:
                exp_tr = fc["expected_transition"]
                if not isinstance(exp_tr, str) or exp_tr not in _VALID_TRANSITIONS:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].expected_transition' "
                        f"must be one of 'changed', 'rising', 'falling', got {exp_tr!r}"
                    )
            elif wc is not None and isinstance(wc.get("transition"), str):
                fc["expected_transition"] = wc["transition"]

            if "previous" in fc:
                fc["previous"] = _validate_nullable_scalar(
                    fc["previous"], f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].previous'"
                )

            if "previous_sample_ms" in fc and fc["previous_sample_ms"] is not None:
                fc["previous_sample_ms"] = _to_finite_float(
                    fc["previous_sample_ms"],
                    f"steps[{step_idx}].failure.conditions[{cidx}].previous_sample_ms",
                )

            if "transition_reason" in fc and fc["transition_reason"] is not None:
                tr_reason = fc["transition_reason"]
                if not isinstance(tr_reason, str) or tr_reason not in _VALID_TRANSITION_REASONS:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].transition_reason' "
                        f"must be a valid transition failure reason or null, got {tr_reason!r}"
                    )

            if "compared" in fc:
                raw_cmp = fc["compared"]
                if raw_cmp is None:
                    del fc["compared"]
                elif not isinstance(raw_cmp, list):
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].compared' must be a list or null"
                    )
                elif not raw_cmp:
                    del fc["compared"]
                else:
                    norm_cmp: list[dict[str, Any]] = []
                    for cm_idx, raw_cm in enumerate(raw_cmp):
                        if not isinstance(raw_cm, Mapping):
                            raise TimelineError(
                                f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].compared[{cm_idx}]' "
                                "must be an object"
                            )
                        cm = dict(raw_cm)
                        if not isinstance(cm.get("variable"), str):
                            raise TimelineError(
                                f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].compared[{cm_idx}].variable' "
                                "must be a string"
                            )
                        cm["value"] = _validate_nullable_scalar(
                            cm.get("value", None),
                            f"timeline 'steps[{step_idx}].failure.conditions[{cidx}].compared[{cm_idx}].value'",
                        )
                        if cm.get("sample_ms") is not None:
                            cm["sample_ms"] = _to_finite_float(
                                cm["sample_ms"],
                                f"steps[{step_idx}].failure.conditions[{cidx}].compared[{cm_idx}].sample_ms",
                            )
                        else:
                            cm["sample_ms"] = None
                        norm_cmp.append(cm)
                    fc["compared"] = norm_cmp

            norm_conds.append(fc)
        fail_obj["conditions"] = norm_conds

    norm_writes: list[dict[str, Any]] = []
    if "writes" in fail_obj:
        raw_fw = fail_obj["writes"]
        if not isinstance(raw_fw, list):
            raise TimelineError(f"timeline 'steps[{step_idx}].failure.writes' must be a list")
        for widx, raw_w in enumerate(raw_fw):
            if not isinstance(raw_w, Mapping):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.writes[{widx}]' must be an object"
                )
            fw = dict(raw_w)
            if "variable" not in fw or not isinstance(fw["variable"], str):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.writes[{widx}].variable' must be a string"
                )
            if "at_ms" in fw:
                if fw["at_ms"] is None:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.writes[{widx}].at_ms' must not be null"
                    )
                fw["at_ms"] = _to_finite_float(
                    fw["at_ms"], f"steps[{step_idx}].failure.writes[{widx}].at_ms"
                )
            if "value" in fw:
                fw["value"] = _validate_nullable_scalar(
                    fw["value"], f"timeline 'steps[{step_idx}].failure.writes[{widx}].value'"
                )
            if "applied" in fw and fw["applied"] is not None and not isinstance(fw["applied"], bool):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.writes[{widx}].applied' must be a boolean or null"
                )
            if "reason" not in fw:
                fw["reason"] = None
            elif fw["reason"] is not None and not isinstance(fw["reason"], str):
                raise TimelineError(
                    f"timeline 'steps[{step_idx}].failure.writes[{widx}].reason' must be a string or null"
                )
            if "point" in fw and fw["point"] is not None:
                if not _is_strict_int(fw["point"]) or fw["point"] < 0:
                    raise TimelineError(
                        f"timeline 'steps[{step_idx}].failure.writes[{widx}].point' "
                        "must be a non-negative integer or null"
                    )
            w_var = fw["variable"]
            w_pt = fw.get("point")
            if _is_strict_int(w_pt) and w_pt >= 0 and "applied" in fw:
                app_val = fw["applied"]
                written_applied_overrides.setdefault(w_var, {})[w_pt] = (
                    app_val if isinstance(app_val, bool) else None
                )
            norm_writes.append(fw)
        fail_obj["writes"] = norm_writes

    if "write" not in fail_obj or fail_obj["write"] is None:
        fail_obj["write"] = None
    else:
        w_idx = fail_obj["write"]
        if not _is_strict_int(w_idx) or w_idx < 0 or w_idx >= len(norm_writes):
            raise TimelineError(
                f"timeline 'steps[{step_idx}].failure.write' must be an integer in 0..{len(norm_writes) - 1} "
                f"or null, got {w_idx!r}"
            )
    return fail_obj


def _reject_json_constant(token: str) -> Any:
    raise TimelineError(f"non-standard JSON constant {token!r} is not allowed in timeline files")


def _values_equal(a: Any, b: Any) -> bool:
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    return bool(a == b)


def _normalize_filter(values: Union[str, Sequence[str], None], name: str) -> set[str] | None:
    if values is None:
        return None
    if isinstance(values, str):
        return {values}
    if isinstance(values, Sequence):
        out: set[str] = set()
        for item in values:
            if not isinstance(item, str):
                raise TimelineError(f"{name} entries must be strings, got {item!r}")
            out.add(item)
        return out
    raise TimelineError(f"{name} must be a string, sequence of strings, or None, got {type(values).__name__}")


def _participant_of(variable_name: str) -> str:
    head, sep, _ = variable_name.partition(".")
    return head if sep else variable_name


def _clone_json(val: Any) -> Any:
    if isinstance(val, Mapping):
        return {k: _clone_json(v) for k, v in val.items()}
    if isinstance(val, list):
        return [_clone_json(x) for x in val]
    return val


def _copy_can_frame(fr: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(fr)
    j = out.get("j1939")
    if j is not None:
        out["j1939"] = dict(j)
    return out


@dataclasses.dataclass(frozen=True)
class _DroppedGap:
    """Half-open missing interval ``[from_ms, before_ms)`` from ``limits.dropped``."""

    from_ms: float
    before_ms: float | None
    count: int

    def blocks_hold(self, prev_ms: float, at_ms: float) -> bool:
        """Return True if this gap invalidates holding a point at ``prev_ms`` across to ``at_ms``."""
        return self.from_ms <= at_ms and (self.before_ms is None or self.before_ms > prev_ms)

    def overlaps(self, start_ms: float, end_ms: float) -> bool:
        """Return True if ``[from_ms, before_ms)`` intersects closed ``[start_ms, end_ms]``."""
        if self.from_ms > end_ms:
            return False
        return self.before_ms is None or self.before_ms > start_ms

    def to_dict(self) -> dict[str, Any]:
        return {
            "from_ms": self.from_ms,
            "before_ms": self.before_ms,
            "count": self.count,
        }


@dataclasses.dataclass(frozen=True)
class _SeriesGap:
    """Authoritative unobserved interval ``(after_ms, before_ms)`` from ``series[].gaps``."""

    after_ms: float
    before_ms: float | None
    kind: str
    from_generation: int
    to_generation: int | None

    def blocks_hold(self, prev_ms: float, at_ms: float) -> bool:
        """Return True if this gap blocks zero-order hold from ``prev_ms`` across to ``at_ms``."""
        if self.before_ms is not None and self.before_ms == self.after_ms:
            return prev_ms < self.after_ms and at_ms > self.after_ms
        return prev_ms <= self.after_ms and at_ms > self.after_ms

    def overlaps(self, start_ms: float, end_ms: float) -> bool:
        """Return True if this unobserved interval intersects closed ``[start_ms, end_ms]``."""
        if self.before_ms is not None and self.before_ms == self.after_ms:
            return start_ms <= self.after_ms <= end_ms
        if self.after_ms >= end_ms:
            return False
        return self.before_ms is None or self.before_ms > start_ms

    def to_dict(self) -> dict[str, Any]:
        return {
            "after_ms": self.after_ms,
            "before_ms": self.before_ms,
            "kind": self.kind,
            "from_generation": self.from_generation,
            "to_generation": self.to_generation,
        }


@dataclasses.dataclass(frozen=True)
class _VariableInfo:
    """Parsed variable metadata."""

    name: str
    participant: str
    type: str
    causality: str | None
    unit: str
    min: float | None
    max: float | None
    ecu_step_ms: float | None
    items: Mapping[int, str]
    written: bool
    watched: bool
    recorded: bool

    def enum_text(self, value: Any) -> str | None:
        if self.items and _is_strict_int(value):
            return self.items.get(value)
        return None

    def format_value(self, value: Any) -> str:
        if value is None:
            return "null"
        label = self.enum_text(value)
        if label is not None:
            return f"{label} ({value})"
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, float):
            return f"{value:g}"
        return str(value)


@dataclasses.dataclass(frozen=True)
class _ParsedSeries:
    """Indexed time series for fast bisect queries with dropped-gap awareness."""

    variable: str
    source: str
    encoding: str
    times: tuple[float, ...]
    values: tuple[Any, ...]
    bases: tuple[Any, ...] | None
    not_applied_from: int | None
    first_ms: float | None
    last_ms: float | None
    samples: int | None
    dropped_gaps: tuple[_DroppedGap, ...] = ()
    unobserved_gaps: tuple[_SeriesGap, ...] = ()
    applied_overrides: Mapping[int, bool | None] | None = None
    availability_times: tuple[float, ...] | None = None
    availability_states: tuple[str | None, ...] | None = None
    availability_dropped_gaps: tuple[_DroppedGap, ...] = ()

    @property
    def applied_len(self) -> int:
        if self.not_applied_from is None:
            return len(self.times)
        return min(len(self.times), max(0, self.not_applied_from))

    @property
    def not_applied_count(self) -> int:
        return len(self.times) - self.applied_len

    def effective_len(self, *, include_not_applied: bool = False) -> int:
        return len(self.times) if include_not_applied else self.applied_len

    def hold_index(self, at_ms: float, *, include_not_applied: bool = False) -> int:
        """Return index of zero-order hold point at ``at_ms``, or -1 if absent, past ``last_ms``, or blocked by a dropped or unobserved gap."""
        if self.source == "sampled" and self.last_ms is not None and at_ms > self.last_ms:
            return -1
        n = self.effective_len(include_not_applied=include_not_applied)
        idx = bisect.bisect_right(self.times, at_ms, 0, n) - 1
        if idx < 0:
            return -1
        t_prev = self.times[idx]
        if t_prev == at_ms:
            return idx
        for gap in self.dropped_gaps:
            if gap.blocks_hold(t_prev, at_ms):
                return -1
        for ugap in self.unobserved_gaps:
            if ugap.blocks_hold(t_prev, at_ms):
                return -1
        return idx

    def overlapping_gaps(self, start_ms: float, end_ms: float) -> list[dict[str, Any]]:
        return [g.to_dict() for g in self.dropped_gaps if g.overlaps(start_ms, end_ms)]

    def overlapping_unobserved_gaps(self, start_ms: float, end_ms: float) -> list[dict[str, Any]]:
        return [g.to_dict() for g in self.unobserved_gaps if g.overlaps(start_ms, end_ms)]

    def point_dict(self, index: int, *, include_applied_flag: bool = False) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "at_ms": self.times[index],
            "value": self.values[index],
        }
        if self.bases is not None:
            entry["base"] = self.bases[index]
        if include_applied_flag and self.not_applied_from is not None:
            if index < self.not_applied_from:
                entry["applied"] = True
            elif self.applied_overrides is not None and index in self.applied_overrides:
                entry["applied"] = self.applied_overrides[index]
            else:
                entry["applied"] = False
        return entry


def _format_compare_clause(cmp: Mapping[str, Any], var_info: _VariableInfo | None) -> str:
    op = str(cmp.get("op", "?"))
    rhs_var = cmp.get("variable")
    if isinstance(rhs_var, str) and rhs_var:
        rhs = rhs_var
    else:
        val = cmp.get("value")
        rhs = var_info.format_value(val) if var_info is not None else str(val)
    tol = cmp.get("tolerance")
    if op == "near" and _is_finite_number(tol):
        return f"near {rhs} +/- {float(tol):g}"
    return f"{op} {rhs}"


def _compute_series_stats(
    var: _VariableInfo,
    series: _ParsedSeries | None,
    written_series: _ParsedSeries | None,
    *,
    from_ms: float | None = None,
    to_ms: float | None = None,
) -> dict[str, Any]:
    not_applied_count = written_series.not_applied_count if written_series is not None else 0
    is_numeric_var = var.type not in ("bool", "enum")

    if series is None:
        return {
            "name": var.name,
            "participant": var.participant,
            "type": var.type,
            "causality": var.causality,
            "unit": var.unit,
            "source": None,
            "initial": None,
            "initial_text": None,
            "final": None,
            "final_text": None,
            "min": None,
            "max": None,
            "changes": 0,
            "first_change_ms": None,
            "last_change_ms": None,
            "points": 0,
            "samples": None,
            "not_applied_count": not_applied_count,
            "dropped_gaps": [],
            "gaps_count": 0,
            "gap_reasons": {},
        }

    n = series.applied_len
    has_range = from_ms is not None or to_ms is not None
    if not has_range:
        lo = 0
        hi = n
        seed_idx = -1
        gaps = [g.to_dict() for g in series.dropped_gaps]
        unobserved = series.unobserved_gaps
    else:
        lo_t = -math.inf if from_ms is None else from_ms
        hi_t = math.inf if to_ms is None else to_ms
        lo = bisect.bisect_left(series.times, lo_t, 0, n)
        hi = bisect.bisect_right(series.times, hi_t, 0, n)
        # Seed zero-order hold from strictly prior point only when no point sits at from_ms
        # and no dropped gap separates that prior point from from_ms.
        seed_idx = -1
        if from_ms is not None and (lo >= hi or series.times[lo] > from_ms):
            seed_idx = series.hold_index(from_ms)
            if seed_idx >= lo:
                seed_idx = -1
        gaps = series.overlapping_gaps(lo_t, hi_t)
        unobserved = tuple(g for g in series.unobserved_gaps if g.overlaps(lo_t, hi_t))

    reason_counts: dict[str, int] = {}
    for g in unobserved:
        reason_counts[g.kind] = reason_counts.get(g.kind, 0) + 1
    gap_reasons = dict(sorted(reason_counts.items()))

    points_count = hi - lo
    has_initial = False
    initial: Any = None
    final: Any = None
    prev: Any = None
    vmin: float | int | None = None
    vmax: float | int | None = None
    changes = 0
    first_change_ms: float | None = None
    last_change_ms: float | None = None

    def _update_minmax(val: Any) -> None:
        nonlocal vmin, vmax
        if is_numeric_var and _is_finite_number(val):
            if vmin is None or val < vmin:
                vmin = val
            if vmax is None or val > vmax:
                vmax = val

    if seed_idx >= 0:
        val0 = series.values[seed_idx]
        has_initial = True
        initial = val0
        final = val0
        prev = val0
        _update_minmax(val0)

    for i in range(lo, hi):
        t_val = series.times[i]
        v_val = series.values[i]
        if not has_initial:
            has_initial = True
            initial = v_val
            final = v_val
            prev = v_val
            _update_minmax(v_val)
        else:
            if not _values_equal(v_val, prev):
                changes += 1
                if first_change_ms is None:
                    first_change_ms = t_val
                last_change_ms = t_val
                prev = v_val
            final = v_val
            _update_minmax(v_val)

    return {
        "name": var.name,
        "participant": var.participant,
        "type": var.type,
        "causality": var.causality,
        "unit": var.unit,
        "source": series.source,
        "initial": initial,
        "initial_text": var.enum_text(initial),
        "final": final,
        "final_text": var.enum_text(final),
        "min": vmin,
        "max": vmax,
        "changes": changes,
        "first_change_ms": first_change_ms,
        "last_change_ms": last_change_ms,
        "points": points_count,
        "samples": series.samples,
        "not_applied_count": not_applied_count,
        "dropped_gaps": gaps,
        "gaps_count": len(unobserved),
        "gap_reasons": gap_reasons,
    }


class Timeline:
    """Parsed vehicle-sil timeline (format 2, 3, or 4) supporting progressive drill-down queries."""

    def __init__(
        self,
        raw: Mapping[str, Any],
        *,
        variables: list[_VariableInfo],
        var_map: dict[str, _VariableInfo],
        series_map: dict[tuple[str, str], _ParsedSeries],
        steps: list[dict[str, Any]],
        events: list[dict[str, Any]],
        can_frames: list[dict[str, Any]],
        findings: list[dict[str, Any]],
        limits: dict[str, Any],
        faults: list[dict[str, Any]] | None = None,
        lines: list[dict[str, Any]] | None = None,
        peer_generations: list[dict[str, Any]] | None = None,
        source_path: pathlib.Path | None = None,
        recording: Mapping[str, Any] | None = None,
        events_recording: str | None = None,
        can_log: Mapping[str, Any] | None = None,
        has_can_key: bool | None = None,
        extra_top_keys: Mapping[str, Any] | None = None,
        present_optional_keys: frozenset[str] | None = None,
        avail_gaps_by_var: Mapping[str, tuple[_DroppedGap, ...]] | None = None,
        require_sidecar_hash: bool = False,
    ) -> None:
        """Create a Timeline from pre-validated data; prefer ``Timeline.load`` or ``Timeline.from_dict``."""
        fmt_val = raw.get("vehicle_sil_timeline", TIMELINE_FORMAT)
        self._source_format: int = fmt_val if _is_strict_int(fmt_val) else TIMELINE_FORMAT
        self._variables = variables
        self._var_map = var_map
        self._series_map = series_map
        self._avail_gaps_by_var: dict[str, tuple[_DroppedGap, ...]] = (
            dict(avail_gaps_by_var) if avail_gaps_by_var else {}
        )
        self._steps = steps
        self._lines: list[dict[str, Any]] | None = lines
        self._events = events
        self._can_frames = can_frames
        self._faults: list[dict[str, Any]] = list(faults) if faults is not None else []
        self._peer_generations: list[dict[str, Any]] = (
            [dict(pg) for pg in peer_generations] if peer_generations is not None else []
        )
        self._findings = findings
        self._limits = limits
        self._recording: dict[str, Any] | None = (
            _clone_json(dict(recording)) if isinstance(recording, Mapping) else None
        )
        if events_recording is not None:
            self._events_recording: str = events_recording
        elif self._recording is not None and isinstance(self._recording.get("events"), bool):
            self._events_recording = "enabled" if self._recording["events"] else "disabled"
        elif ("events" in raw and raw["events"] is not None) or any(
            k in limits for k in ("events_per_participant", "events_total", "events_dropped")
        ):
            self._events_recording = "enabled"
        else:
            self._events_recording = "unknown"
        self._source_path: pathlib.Path | None = source_path
        self._can_log: dict[str, Any] | None = (
            _clone_json(dict(can_log)) if isinstance(can_log, Mapping) else None
        )
        self._has_can_key: bool = (
            has_can_key
            if has_can_key is not None
            else (("can_frames" in raw and raw["can_frames"] is not None) or (self._can_log is not None))
        )
        self._extra_top_keys: dict[str, Any] = (
            _clone_json(dict(extra_top_keys))
            if extra_top_keys is not None
            else {k: _clone_json(v) for k, v in raw.items() if k not in _KNOWN_TOP_KEYS}
        )
        self._present_optional_keys: frozenset[str] = (
            present_optional_keys
            if present_optional_keys is not None
            else frozenset(k for k in raw if k in _KNOWN_TOP_KEYS)
        )
        self._can_log_path: pathlib.Path | None = (
            can_log_path_for(source_path)
            if (self._can_log is not None and source_path is not None)
            else None
        )
        self._require_sidecar_hash: bool = bool(require_sidecar_hash)
        self._can_log_reader: CanLogReader | None = None

        self._file: str | None = raw.get("file") if isinstance(raw.get("file"), str) else None
        self._variant: str | None = raw.get("variant") if isinstance(raw.get("variant"), str) else None
        self._vehicle_sil: str | None = raw.get("vehicle_sil") if isinstance(raw.get("vehicle_sil"), str) else None
        ts = raw.get("time_step_ms")
        self._time_step_ms: float | None = (
            _to_finite_float(ts, "time_step_ms") if ts is not None and _is_finite_number(ts) and ts > 0 else None
        )
        rec = raw.get("recorded_to_ms")
        self._recorded_to_ms: float | None = _to_finite_float(rec, "recorded_to_ms") if rec is not None else None
        sc = raw.get("scenario")
        self._scenario: dict[str, Any] | None = _clone_json(sc) if isinstance(sc, Mapping) else None
        if self._scenario is not None and self._scenario.get("failed_at_ms") is not None:
            self._scenario["failed_at_ms"] = _to_finite_float(
                self._scenario["failed_at_ms"], "timeline 'scenario.failed_at_ms'"
            )
        raw_params = raw.get("params")
        self._params: list[dict[str, Any]] = (
            [_clone_json(p) for p in raw_params if isinstance(p, Mapping)]
            if isinstance(raw_params, list)
            else []
        )

    def close(self) -> None:
        """Close any lazily opened sidecar ``.canlog`` reader."""
        if self._can_log_reader is not None:
            try:
                self._can_log_reader.close()
            finally:
                self._can_log_reader = None

    def __enter__(self) -> Timeline:
        """Enter context manager returning ``self``."""
        return self

    def __exit__(self, *exc: object) -> None:
        """Exit context manager and close any attached ``.canlog`` reader."""
        self.close()

    def _get_can_log_reader(self) -> CanLogReader | None:
        if self._can_log_path is None:
            return None
        if self._can_log_reader is None:
            assert self._can_log is not None
            if self._require_sidecar_hash and (
                "bytes" not in self._can_log or "sha256" not in self._can_log
            ):
                raise TimelineError(
                    f"unverified CAN log sidecar {self._can_log_path}: "
                    f"timeline can_log metadata is missing 'bytes'/'sha256' digest "
                    f"required to verify run ownership"
                )
            try:
                self._can_log_reader = open_and_verify_can_log(self._can_log_path, self._can_log)
            except CanLogError as exc:
                raise TimelineError(str(exc)) from None
        return self._can_log_reader

    @classmethod
    def _from_verified_bytes(
        cls,
        raw_bytes: bytes | bytearray,
        *,
        source_path: pathlib.Path | None,
        require_sidecar_hash: bool = True,
    ) -> Timeline:
        """Decode and validate an already-verified UTF-8 timeline JSON byte buffer without re-opening disk."""
        label = str(source_path) if source_path is not None else "<bytes>"
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise TimelineError(f"timeline file {label} is not valid UTF-8: {exc}") from exc
        if isinstance(raw_bytes, bytearray):
            raw_bytes.clear()
        raw_bytes = b""
        try:
            data = json.loads(text, parse_constant=_reject_json_constant)
        except TimelineError:
            raise
        except json.JSONDecodeError as exc:
            raise TimelineError(f"timeline file {label} is not valid JSON: {exc}") from exc
        text = ""
        return cls._from_dict_internal(
            data,
            source_path=source_path,
            require_sidecar_hash=require_sidecar_hash,
        )

    @classmethod
    def load(cls, path: _PathLike) -> Timeline:
        """Load and validate a strict RFC 8259 timeline JSON file from ``path``.

        Explicit offline loading remains compatible with older recordings (without run-result
        ``timeline_content`` or ``can_log`` ``bytes``/``sha256`` digests) and makes no claim
        of attribution to a specific simulation run.
        """
        file_path = pathlib.Path(path)
        try:
            text = file_path.read_text(encoding="utf-8")
        except OSError as exc:
            raise TimelineError(f"cannot read timeline file {file_path}: {exc}") from exc
        except UnicodeDecodeError as exc:
            raise TimelineError(f"timeline file {file_path} is not valid UTF-8: {exc}") from exc
        try:
            data = json.loads(text, parse_constant=_reject_json_constant)
        except TimelineError:
            raise
        except json.JSONDecodeError as exc:
            raise TimelineError(f"timeline file {file_path} is not valid JSON: {exc}") from exc
        return cls._from_dict_internal(data, source_path=file_path, require_sidecar_hash=False)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Timeline:
        """Validate and construct a ``Timeline`` from a parsed JSON mapping (format 2, 3, or 4).

        Unknown keys are ignored for forward compatibility, and format-2 step failures
        (``steps[].failed`` / ``conditions[].value``) are normalized to format-3/4
        (``steps[].failure`` / ``conditions[].actual``) without mutating ``data``. Raises
        ``TimelineError`` if ``vehicle_sil_timeline`` is not in ``SUPPORTED_TIMELINE_FORMATS``
        or required structural fields are missing or malformed.
        """
        return cls._from_dict_internal(data, source_path=None, require_sidecar_hash=False)

    @classmethod
    def _from_dict_internal(
        cls,
        data: Mapping[str, Any],
        *,
        source_path: pathlib.Path | None,
        require_sidecar_hash: bool = False,
    ) -> Timeline:
        if not isinstance(data, Mapping):
            raise TimelineError(f"timeline payload must be a JSON object, got {type(data).__name__}")
        if "vehicle_sil_timeline" not in data:
            raise TimelineError("not a vehicle-sil timeline: missing 'vehicle_sil_timeline' key")
        fmt = data["vehicle_sil_timeline"]
        if not (_is_strict_int(fmt) and fmt in SUPPORTED_TIMELINE_FORMATS):
            raise TimelineError(
                f"unsupported vehicle_sil_timeline format {fmt!r}: expected 2, 3, or 4"
            )

        scenario = data.get("scenario")
        if scenario is not None and not isinstance(scenario, Mapping):
            raise TimelineError("timeline 'scenario' must be an object or null")
        if scenario is not None:
            if "failed_at_ms" in scenario and scenario["failed_at_ms"] is not None:
                fail_at = _to_finite_float(scenario["failed_at_ms"], "timeline 'scenario.failed_at_ms'")
                if fail_at < 0.0:
                    raise TimelineError(
                        f"timeline 'scenario.failed_at_ms' must be non-negative, got {scenario['failed_at_ms']!r}"
                    )
            for str_field in ("code", "message", "failed_file", "failed_name"):
                if str_field in scenario and scenario[str_field] is not None and not isinstance(scenario[str_field], str):
                    raise TimelineError(f"timeline 'scenario.{str_field}' must be a string or null")
            if "failed_line" in scenario and scenario["failed_line"] is not None:
                if not _is_strict_int(scenario["failed_line"]) or scenario["failed_line"] < 1:
                    raise TimelineError(
                        f"timeline 'scenario.failed_line' must be a positive integer (>= 1) or null, got {scenario['failed_line']!r}"
                    )
            if "failed_call_stack" in scenario and scenario["failed_call_stack"] is not None:
                if not isinstance(scenario["failed_call_stack"], list):
                    raise TimelineError("timeline 'scenario.failed_call_stack' must be a list or null")
                for idx, item in enumerate(scenario["failed_call_stack"]):
                    if not isinstance(item, Mapping):
                        raise TimelineError(f"timeline 'scenario.failed_call_stack[{idx}]' must be an object")
                    if "file" in item and not isinstance(item["file"], str):
                        raise TimelineError(
                            f"timeline 'scenario.failed_call_stack[{idx}].file' must be a string"
                        )
                    if "line" in item and not _is_strict_int(item["line"]):
                        raise TimelineError(
                            f"timeline 'scenario.failed_call_stack[{idx}].line' must be an integer"
                        )
                    if "name" in item and item["name"] is not None and not isinstance(item["name"], str):
                        raise TimelineError(
                            f"timeline 'scenario.failed_call_stack[{idx}].name' must be a string or null"
                        )
                    if "params" in item and not isinstance(item["params"], Mapping):
                        raise TimelineError(
                            f"timeline 'scenario.failed_call_stack[{idx}].params' must be an object"
                        )

        if "recorded_to_ms" not in data:
            raise TimelineError("timeline missing required key 'recorded_to_ms'")
        rec_to = data["recorded_to_ms"]
        if rec_to is not None:
            rec_float = _to_finite_float(rec_to, "timeline 'recorded_to_ms'")
            if rec_float < 0.0:
                raise TimelineError(f"timeline 'recorded_to_ms' must be non-negative, got {rec_to!r}")

        if "time_step_ms" in data and data["time_step_ms"] is not None:
            ts_float = _to_finite_float(data["time_step_ms"], "timeline 'time_step_ms'")
            if ts_float <= 0.0:
                raise TimelineError(f"timeline 'time_step_ms' must be positive, got {data['time_step_ms']!r}")

        for key in ("variables", "steps", "series"):
            arr = data.get(key)
            if not isinstance(arr, list):
                raise TimelineError(f"timeline '{key}' must be a list")
            for idx, item in enumerate(arr):
                if not isinstance(item, Mapping):
                    raise TimelineError(f"timeline '{key}[{idx}]' must be an object")

        for opt_list in ("params", "lines", "findings", "events", "can_frames", "faults"):
            if opt_list in data and data[opt_list] is not None:
                arr = data[opt_list]
                if not isinstance(arr, list):
                    raise TimelineError(f"timeline '{opt_list}' must be a list")
                for idx, item in enumerate(arr):
                    if not isinstance(item, Mapping):
                        raise TimelineError(f"timeline '{opt_list}[{idx}]' must be an object")

        raw_limits = data.get("limits")
        if raw_limits is not None and not isinstance(raw_limits, Mapping):
            raise TimelineError("timeline 'limits' must be an object")
        limits = _clone_json(raw_limits) if isinstance(raw_limits, Mapping) else {}

        raw_recording = data.get("recording")
        if raw_recording is not None and not isinstance(raw_recording, Mapping):
            raise TimelineError("timeline 'recording' must be an object or null")
        recording_meta: dict[str, Any] | None = None
        if isinstance(raw_recording, Mapping):
            if "events" in raw_recording and not isinstance(raw_recording["events"], bool):
                raise TimelineError("timeline 'recording.events' must be a boolean")
            recording_meta = _clone_json(raw_recording)

        if recording_meta is not None and "events" in recording_meta:
            events_recording = "enabled" if recording_meta["events"] else "disabled"
        elif ("events" in data and data["events"] is not None) or any(
            k in limits for k in ("events_per_participant", "events_total", "events_dropped")
        ):
            events_recording = "enabled"
        else:
            events_recording = "unknown"

        raw_can_log = data.get("can_log")
        if raw_can_log is not None and not isinstance(raw_can_log, Mapping):
            raise TimelineError("timeline 'can_log' must be an object or null")
        can_log_meta = _clone_json(raw_can_log) if isinstance(raw_can_log, Mapping) else None
        if can_log_meta is not None:
            validate_can_log_metadata(can_log_meta, error_cls=TimelineError)

        for lim_key in ("dropped", "events_dropped", "can_dropped"):
            if lim_key in limits and limits[lim_key] is not None:
                lim_arr = limits[lim_key]
                if not isinstance(lim_arr, list):
                    raise TimelineError(f"timeline 'limits.{lim_key}' must be a list")
                for idx, item in enumerate(lim_arr):
                    if not isinstance(item, Mapping):
                        raise TimelineError(f"timeline 'limits.{lim_key}[{idx}]' must be an object")

        for av_lim_int_key in ("availability_per_series", "availability_total"):
            if av_lim_int_key in limits:
                limits[av_lim_int_key] = _validate_non_negative_int(
                    limits[av_lim_int_key], f"timeline 'limits.{av_lim_int_key}'"
                )

        avail_gaps_by_var: dict[str, list[_DroppedGap]] = {}
        if "availability_dropped" in limits:
            raw_av_dropped = limits["availability_dropped"]
            if not isinstance(raw_av_dropped, list):
                raise TimelineError("timeline 'limits.availability_dropped' must be a list")
            norm_av_dropped: list[dict[str, Any]] = []
            for idx, d in enumerate(raw_av_dropped):
                if not isinstance(d, Mapping):
                    raise TimelineError(f"timeline 'limits.availability_dropped[{idx}]' must be an object")
                d_copy = dict(d)
                d_var = d_copy.get("variable")
                if not isinstance(d_var, str) or not d_var:
                    raise TimelineError(
                        f"timeline 'limits.availability_dropped[{idx}].variable' must be a non-empty string"
                    )
                if "dropped" not in d_copy:
                    raise TimelineError(
                        f"timeline 'limits.availability_dropped[{idx}]' missing required key 'dropped'"
                    )
                d_cnt = _validate_non_negative_int(
                    d_copy["dropped"], f"timeline 'limits.availability_dropped[{idx}].dropped'"
                )
                df_raw = d_copy.get("dropped_from_ms")
                db_raw = d_copy.get("dropped_before_ms")
                df_val = (
                    _validate_non_negative_float(df_raw, f"limits.availability_dropped[{idx}].dropped_from_ms")
                    if df_raw is not None
                    else None
                )
                db_val = (
                    _validate_non_negative_float(db_raw, f"limits.availability_dropped[{idx}].dropped_before_ms")
                    if db_raw is not None
                    else None
                )
                if df_val is not None and db_val is not None and db_val < df_val:
                    raise TimelineError(
                        f"timeline 'limits.availability_dropped[{idx}].dropped_before_ms' ({db_val}) "
                        f"< dropped_from_ms ({df_val})"
                    )
                d_copy["dropped"] = d_cnt
                d_copy["dropped_from_ms"] = df_val
                d_copy["dropped_before_ms"] = db_val
                norm_av_dropped.append(d_copy)
                if d_cnt > 0 and df_val is not None:
                    avail_gaps_by_var.setdefault(d_var, []).append(
                        _DroppedGap(from_ms=df_val, before_ms=db_val, count=d_cnt)
                    )
            limits["availability_dropped"] = norm_av_dropped

        # Index per-series dropped intervals from limits.dropped.
        gaps_by_series: dict[tuple[str, str], list[_DroppedGap]] = {}
        for idx, d in enumerate(limits.get("dropped") or []):
            d_var = d.get("variable")
            d_src = d.get("source")
            d_cnt = d.get("dropped")
            if d_cnt is not None and (not _is_strict_int(d_cnt) or d_cnt < 0):
                raise TimelineError(f"timeline 'limits.dropped[{idx}].dropped' must be a non-negative integer")
            df_raw = d.get("dropped_from_ms")
            db_raw = d.get("dropped_before_ms")
            df_val = _to_finite_float(df_raw, f"limits.dropped[{idx}].dropped_from_ms") if df_raw is not None else None
            db_val = _to_finite_float(db_raw, f"limits.dropped[{idx}].dropped_before_ms") if db_raw is not None else None
            if df_val is not None and df_val < 0.0:
                raise TimelineError(f"timeline 'limits.dropped[{idx}].dropped_from_ms' must be non-negative")
            if db_val is not None and db_val < 0.0:
                raise TimelineError(f"timeline 'limits.dropped[{idx}].dropped_before_ms' must be non-negative")
            if df_val is not None and db_val is not None and db_val < df_val:
                raise TimelineError(
                    f"timeline 'limits.dropped[{idx}].dropped_before_ms' ({db_val}) < dropped_from_ms ({df_val})"
                )
            if isinstance(d_var, str) and isinstance(d_src, str) and isinstance(d_cnt, int) and d_cnt > 0 and df_val is not None:
                gaps_by_series.setdefault((d_var, d_src), []).append(
                    _DroppedGap(from_ms=df_val, before_ms=db_val, count=d_cnt)
                )

        # Validate steps[].index (strict int when present) and non-finite step times,
        # normalize v2 steps[].failed -> v3 steps[].failure,
        # and collect tri-state written-point applied statuses from failure.writes[].
        steps: list[dict[str, Any]] = []
        written_applied_overrides: dict[str, dict[int, bool | None]] = {}
        for idx, rs in enumerate(data["steps"]):
            step_copy = _clone_json(rs)
            if "index" in step_copy and step_copy["index"] is not None:
                if not _is_strict_int(step_copy["index"]):
                    raise TimelineError(
                        f"timeline 'steps[{idx}].index' must be an integer, got {step_copy['index']!r}"
                    )
            for tfield in ("start_ms", "at_ms", "end_ms"):
                if tfield in step_copy and step_copy[tfield] is not None:
                    step_copy[tfield] = _to_finite_float(step_copy[tfield], f"steps[{idx}].{tfield}")
            watch_obj = step_copy.get("watch")
            if isinstance(watch_obj, Mapping) and "combinator" in watch_obj:
                watch_comb = watch_obj["combinator"]
                if not isinstance(watch_comb, str) or watch_comb not in _VALID_WATCH_COMBINATORS:
                    raise TimelineError(
                        f"timeline 'steps[{idx}].watch.combinator' must be 'all' or 'any', got {watch_comb!r}"
                    )
            watch_conds = (
                watch_obj.get("conditions")
                if isinstance(watch_obj, Mapping) and isinstance(watch_obj.get("conditions"), list)
                else []
            )
            for wci, wc in enumerate(watch_conds):
                if isinstance(wc, Mapping):
                    if isinstance(wc.get("compare"), list):
                        wc["compare"] = _normalize_comparisons(
                            wc["compare"], f"timeline 'steps[{idx}].watch.conditions[{wci}].compare'"
                        )
                    if "availability" in wc:
                        wc_av = wc["availability"]
                        if not isinstance(wc_av, str) or wc_av not in _VALID_AVAILABILITY_STATES:
                            raise TimelineError(
                                f"timeline 'steps[{idx}].watch.conditions[{wci}].availability' "
                                f"must be one of 'active', 'inactive', 'unknown', got {wc_av!r}"
                            )
                    if "transition" in wc:
                        wc_tr = wc["transition"]
                        if not isinstance(wc_tr, str) or wc_tr not in _VALID_TRANSITIONS:
                            raise TimelineError(
                                f"timeline 'steps[{idx}].watch.conditions[{wci}].transition' "
                                f"must be one of 'changed', 'rising', 'falling', got {wc_tr!r}"
                            )
            has_failure_key = "failure" in step_copy
            has_failure = has_failure_key and step_copy["failure"] is not None
            if has_failure and not isinstance(step_copy["failure"], Mapping):
                raise TimelineError(f"timeline 'steps[{idx}].failure' must be an object or null")
            if fmt == 2 and "failed" in step_copy and step_copy["failed"] is not None and not isinstance(step_copy["failed"], Mapping):
                raise TimelineError(f"timeline 'steps[{idx}].failed' must be an object or null")
            raw_legacy_failed = step_copy.pop("failed", None) if fmt == 2 else None
            if has_failure:
                fail_obj: dict[str, Any] | None = step_copy["failure"]
            elif fmt == 2 and not has_failure_key and isinstance(raw_legacy_failed, Mapping):
                fail_obj = raw_legacy_failed
            else:
                fail_obj = None
            if fail_obj is not None:
                step_copy["failure"] = _normalize_step_failure(
                    fail_obj,
                    watch_conds=watch_conds,
                    step_idx=idx,
                    written_applied_overrides=written_applied_overrides,
                )
            elif has_failure_key or fmt == 2:
                step_copy["failure"] = None
            if "can_evidence" in step_copy:
                step_copy["can_evidence"] = _normalize_can_evidence(
                    step_copy["can_evidence"], f"timeline 'steps[{idx}].can_evidence'"
                )
            steps.append(step_copy)

        # Parse variables.
        variables: list[_VariableInfo] = []
        var_map: dict[str, _VariableInfo] = {}
        for idx, rv in enumerate(data["variables"]):
            name = rv.get("name")
            if not isinstance(name, str) or not name:
                raise TimelineError(f"timeline 'variables[{idx}].name' must be a non-empty string")
            participant = rv.get("participant")
            if not isinstance(participant, str) or not participant:
                participant = _participant_of(name)
            vtype = rv.get("type") if isinstance(rv.get("type"), str) else "unknown"
            causality = rv.get("causality") if isinstance(rv.get("causality"), str) else None
            unit = rv.get("unit") if isinstance(rv.get("unit"), str) else ""
            vmin = _to_finite_float(rv["min"], f"variables[{idx}].min") if rv.get("min") is not None else None
            vmax = _to_finite_float(rv["max"], f"variables[{idx}].max") if rv.get("max") is not None else None
            ecu_step = (
                _to_finite_float(rv["ecu_step_ms"], f"variables[{idx}].ecu_step_ms")
                if rv.get("ecu_step_ms") is not None
                else None
            )
            enum_items: dict[int, str] = {}
            raw_items = rv.get("items")
            if isinstance(raw_items, list):
                for item in raw_items:
                    if (
                        isinstance(item, Mapping)
                        and isinstance(item.get("name"), str)
                        and _is_strict_int(item.get("value"))
                    ):
                        enum_items.setdefault(item["value"], item["name"])
            info = _VariableInfo(
                name=name,
                participant=participant,
                type=vtype,
                causality=causality,
                unit=unit,
                min=vmin,
                max=vmax,
                ecu_step_ms=ecu_step,
                items=enum_items,
                written=bool(rv.get("written", False)),
                watched=bool(rv.get("watched", False)),
                recorded=bool(rv.get("recorded", False)),
            )
            if name not in var_map:
                variables.append(info)
                var_map[name] = info

        # Parse series.
        series_map: dict[tuple[str, str], _ParsedSeries] = {}
        for idx, rs in enumerate(data["series"]):
            var_name = rs.get("variable")
            source = rs.get("source")
            if not isinstance(var_name, str) or not var_name:
                raise TimelineError(f"timeline 'series[{idx}].variable' must be a non-empty string")
            if not isinstance(source, str) or not source:
                raise TimelineError(f"timeline 'series[{idx}].source' must be a non-empty string")
            if var_name not in var_map:
                fallback = _VariableInfo(
                    name=var_name,
                    participant=_participant_of(var_name),
                    type="unknown",
                    causality=None,
                    unit="",
                    min=None,
                    max=None,
                    ecu_step_ms=None,
                    items={},
                    written=(source == "written"),
                    watched=(source == "sampled"),
                    recorded=False,
                )
                variables.append(fallback)
                var_map[var_name] = fallback

            raw_points = rs.get("points")
            if not isinstance(raw_points, list):
                raise TimelineError(f"timeline 'series[{idx}].points' must be a list")

            ti = 0
            vi = 1
            bi = -1
            if "columns" in rs and rs["columns"] is not None:
                raw_cols = rs["columns"]
                if not isinstance(raw_cols, list) or not all(isinstance(c, str) for c in raw_cols):
                    raise TimelineError(f"timeline 'series[{idx}].columns' must be a list of strings")
                try:
                    ti = raw_cols.index("at_ms")
                    vi = raw_cols.index("value")
                except ValueError as exc:
                    raise TimelineError(
                        f"timeline 'series[{idx}].columns' must include 'at_ms' and 'value'"
                    ) from exc
                if "base" in raw_cols:
                    bi = raw_cols.index("base")

            times: list[float] = []
            values: list[Any] = []
            bases: list[Any] | None = [] if bi >= 0 else None
            for pidx, pt in enumerate(raw_points):
                if not isinstance(pt, list) or len(pt) <= max(ti, vi):
                    raise TimelineError(f"timeline 'series[{idx}].points[{pidx}]' is malformed")
                t_float = _to_finite_float(pt[ti], f"timeline 'series[{idx}].points[{pidx}]' timestamp")
                if t_float < 0.0:
                    raise TimelineError(
                        f"timeline 'series[{idx}].points[{pidx}]' timestamp must be non-negative, got {t_float}"
                    )
                if times and t_float < times[-1]:
                    raise TimelineError(
                        f"timeline 'series[{idx}].points[{pidx}]' timestamp {t_float} is earlier than previous {times[-1]}"
                    )
                times.append(t_float)
                values.append(_validate_point_scalar(pt[vi], f"series[{idx}].points[{pidx}].value"))
                if bases is not None:
                    b_val = pt[bi] if bi < len(pt) else None
                    bases.append(_validate_point_scalar(b_val, f"series[{idx}].points[{pidx}].base"))

            naf_raw = rs.get("not_applied_from")
            naf: int | None = None
            if naf_raw is not None:
                if not _is_strict_int(naf_raw) or naf_raw < 0:
                    raise TimelineError(
                        f"timeline 'series[{idx}].not_applied_from' must be a non-negative integer or null"
                    )
                naf = naf_raw

            first_ms = (
                _to_finite_float(rs["first_ms"], f"series[{idx}].first_ms")
                if rs.get("first_ms") is not None
                else None
            )
            last_ms = (
                _to_finite_float(rs["last_ms"], f"series[{idx}].last_ms")
                if rs.get("last_ms") is not None
                else None
            )
            samples_raw = rs.get("samples")
            samples: int | None = None
            if samples_raw is not None:
                if not _is_strict_int(samples_raw) or samples_raw < 0:
                    raise TimelineError(
                        f"timeline 'series[{idx}].samples' must be a non-negative integer or null"
                    )
                samples = samples_raw
            encoding = rs.get("encoding") if isinstance(rs.get("encoding"), str) else ""

            avail_times: tuple[float, ...] | None = None
            avail_states: tuple[str | None, ...] | None = None
            if "availability" in rs:
                raw_avail = rs["availability"]
                if not isinstance(raw_avail, list):
                    raise TimelineError(f"timeline 'series[{idx}].availability' must be a list")
                av_t: list[float] = []
                av_s: list[str | None] = []
                for aidx, entry in enumerate(raw_avail):
                    if not isinstance(entry, Mapping):
                        raise TimelineError(
                            f"timeline 'series[{idx}].availability[{aidx}]' must be an object"
                        )
                    if "at_ms" not in entry:
                        raise TimelineError(
                            f"timeline 'series[{idx}].availability[{aidx}]' missing required key 'at_ms'"
                        )
                    if "state" not in entry:
                        raise TimelineError(
                            f"timeline 'series[{idx}].availability[{aidx}]' missing required key 'state'"
                        )
                    a_ms = _validate_non_negative_float(
                        entry["at_ms"], f"timeline 'series[{idx}].availability[{aidx}].at_ms'"
                    )
                    if av_t and a_ms < av_t[-1]:
                        raise TimelineError(
                            f"timeline 'series[{idx}].availability[{aidx}].at_ms' {a_ms} "
                            f"is earlier than previous {av_t[-1]}"
                        )
                    a_st = entry["state"]
                    if a_st is not None and (not isinstance(a_st, str) or a_st not in _VALID_AVAILABILITY_STATES):
                        raise TimelineError(
                            f"timeline 'series[{idx}].availability[{aidx}].state' must be one of "
                            f"'active', 'inactive', 'unknown', or null, got {a_st!r}"
                        )
                    av_t.append(a_ms)
                    av_s.append(a_st)
                avail_times = tuple(av_t)
                avail_states = tuple(av_s)

            unobserved_gaps_list: list[_SeriesGap] = []
            if "gaps" in rs:
                if fmt < 4:
                    raise TimelineError(
                        f"timeline 'series[{idx}].gaps' requires vehicle_sil_timeline >= 4, got {fmt}"
                    )
                raw_gaps = rs["gaps"]
                if not isinstance(raw_gaps, list):
                    raise TimelineError(f"timeline 'series[{idx}].gaps' must be a list")
                for gidx, raw_g in enumerate(raw_gaps):
                    if not isinstance(raw_g, Mapping):
                        raise TimelineError(f"timeline 'series[{idx}].gaps[{gidx}]' must be an object")
                    for req_gk in ("after_ms", "before_ms", "kind", "from_generation", "to_generation"):
                        if req_gk not in raw_g:
                            raise TimelineError(
                                f"timeline 'series[{idx}].gaps[{gidx}]' missing required key {req_gk!r}"
                            )
                    g_after = _validate_non_negative_float(
                        raw_g["after_ms"], f"timeline 'series[{idx}].gaps[{gidx}].after_ms'"
                    )
                    g_before_raw = raw_g["before_ms"]
                    if g_before_raw is None:
                        g_before: float | None = None
                    else:
                        g_before = _validate_non_negative_float(
                            g_before_raw, f"timeline 'series[{idx}].gaps[{gidx}].before_ms'"
                        )
                        if g_before < g_after:
                            raise TimelineError(
                                f"timeline 'series[{idx}].gaps[{gidx}].before_ms' ({g_before}) "
                                f"< after_ms ({g_after})"
                            )
                    g_kind = raw_g["kind"]
                    if not isinstance(g_kind, str) or not g_kind:
                        raise TimelineError(
                            f"timeline 'series[{idx}].gaps[{gidx}].kind' must be a non-empty string, got {g_kind!r}"
                        )
                    g_from_gen = raw_g["from_generation"]
                    if not _is_strict_int(g_from_gen) or g_from_gen < 1:
                        raise TimelineError(
                            f"timeline 'series[{idx}].gaps[{gidx}].from_generation' "
                            f"must be an integer >= 1, got {g_from_gen!r}"
                        )
                    g_to_gen_raw = raw_g["to_generation"]
                    if g_to_gen_raw is None:
                        g_to_gen: int | None = None
                    else:
                        if not _is_strict_int(g_to_gen_raw) or g_to_gen_raw < 1:
                            raise TimelineError(
                                f"timeline 'series[{idx}].gaps[{gidx}].to_generation' "
                                f"must be an integer >= 1 or null, got {g_to_gen_raw!r}"
                            )
                        g_to_gen = g_to_gen_raw
                    unobserved_gaps_list.append(
                        _SeriesGap(
                            after_ms=g_after,
                            before_ms=g_before,
                            kind=g_kind,
                            from_generation=g_from_gen,
                            to_generation=g_to_gen,
                        )
                    )

            key = (var_name, source)
            if key not in series_map:
                series_gaps = tuple(sorted(gaps_by_series.get(key, ()), key=lambda g: g.from_ms))
                av_gaps = (
                    tuple(sorted(avail_gaps_by_var.get(var_name, ()), key=lambda g: g.from_ms))
                    if source == "sampled"
                    else ()
                )
                app_ov = written_applied_overrides.get(var_name) if source == "written" else None
                series_map[key] = _ParsedSeries(
                    variable=var_name,
                    source=source,
                    encoding=encoding,
                    times=tuple(times),
                    values=tuple(values),
                    bases=tuple(bases) if bases is not None else None,
                    not_applied_from=naf,
                    first_ms=first_ms,
                    last_ms=last_ms,
                    samples=samples,
                    dropped_gaps=series_gaps,
                    unobserved_gaps=tuple(unobserved_gaps_list),
                    applied_overrides=app_ov,
                    availability_times=avail_times,
                    availability_states=avail_states,
                    availability_dropped_gaps=av_gaps,
                )

        raw_lines = data.get("lines")
        lines = [_clone_json(ln) for ln in raw_lines] if isinstance(raw_lines, list) else None
        findings = [_clone_json(f) for f in (data.get("findings") or [])]

        # Parse ECU events strictly.
        events: list[dict[str, Any]] = []
        for idx, raw_ev in enumerate(data.get("events") or []):
            if "at_ms" not in raw_ev:
                raise TimelineError(f"timeline 'events[{idx}]' missing required key 'at_ms'")
            at_float = _to_finite_float(raw_ev["at_ms"], f"events[{idx}].at_ms")
            if at_float < 0.0:
                raise TimelineError(f"timeline 'events[{idx}].at_ms' must be non-negative, got {at_float}")
            part_raw = raw_ev.get("participant", "")
            if part_raw is not None and not isinstance(part_raw, str):
                raise TimelineError(f"timeline 'events[{idx}].participant' must be a string")
            level_raw = raw_ev.get("level", "info")
            if level_raw is not None and not isinstance(level_raw, str):
                raise TimelineError(f"timeline 'events[{idx}].level' must be a string")
            text_raw = raw_ev.get("text", "")
            if text_raw is not None and not isinstance(text_raw, str):
                raise TimelineError(f"timeline 'events[{idx}].text' must be a string")
            ev_dict: dict[str, Any] = {
                "at_ms": at_float,
                "participant": part_raw or "",
                "level": level_raw if level_raw else "info",
                "text": text_raw or "",
            }
            if "generation" in raw_ev:
                if fmt < 4:
                    raise TimelineError(
                        f"timeline 'events[{idx}].generation' requires vehicle_sil_timeline >= 4, got {fmt}"
                    )
                gen_raw = raw_ev["generation"]
                if not _is_strict_int(gen_raw) or gen_raw < 1:
                    raise TimelineError(
                        f"timeline 'events[{idx}].generation' must be an integer >= 1, got {gen_raw!r}"
                    )
                ev_dict["generation"] = gen_raw
            if "generation_reset" in raw_ev:
                if fmt < 4:
                    raise TimelineError(
                        f"timeline 'events[{idx}].generation_reset' requires vehicle_sil_timeline >= 4, got {fmt}"
                    )
                if "generation" not in ev_dict:
                    raise TimelineError(
                        f"timeline 'events[{idx}].generation_reset' requires 'generation'"
                    )
                reset_raw = raw_ev["generation_reset"]
                if not _is_strict_int(reset_raw) or reset_raw < 1:
                    raise TimelineError(
                        f"timeline 'events[{idx}].generation_reset' must be an integer >= 1, got {reset_raw!r}"
                    )
                ev_dict["generation_reset"] = reset_raw
            events.append(ev_dict)

        # Parse CAN frames strictly.
        can_frames: list[dict[str, Any]] = []
        for idx, raw_fr in enumerate(data.get("can_frames") or []):
            if "at_ms" not in raw_fr:
                raise TimelineError(f"timeline 'can_frames[{idx}]' missing required key 'at_ms'")
            at_float = _to_finite_float(raw_fr["at_ms"], f"can_frames[{idx}].at_ms")
            if at_float < 0.0:
                raise TimelineError(f"timeline 'can_frames[{idx}].at_ms' must be non-negative, got {at_float}")
            if "extended" not in raw_fr or not isinstance(raw_fr["extended"], bool):
                raise TimelineError(
                    f"timeline 'can_frames[{idx}].extended' must be a boolean, got {raw_fr.get('extended')!r}"
                )
            extended = raw_fr["extended"]
            id_raw = raw_fr.get("id")
            max_id = 0x1FFFFFFF if extended else 0x7FF
            if not _is_strict_int(id_raw) or id_raw < 0 or id_raw > max_id:
                raise TimelineError(
                    f"timeline 'can_frames[{idx}].id' must be an integer in 0..{max_id:#x}, got {id_raw!r}"
                )
            dlc_raw = raw_fr.get("dlc", 0)
            if not _is_strict_int(dlc_raw) or dlc_raw < 0 or dlc_raw > 15:
                raise TimelineError(f"timeline 'can_frames[{idx}].dlc' must be an integer in 0..15, got {dlc_raw!r}")
            net_raw = raw_fr.get("network", "")
            if net_raw is not None and not isinstance(net_raw, str):
                raise TimelineError(f"timeline 'can_frames[{idx}].network' must be a string")
            data_raw = raw_fr.get("data", "")
            if data_raw is not None and not isinstance(data_raw, str):
                raise TimelineError(f"timeline 'can_frames[{idx}].data' must be a string")
            rtr_raw = raw_fr.get("rtr", False)
            if not isinstance(rtr_raw, bool):
                raise TimelineError(f"timeline 'can_frames[{idx}].rtr' must be a boolean")
            fd_raw = raw_fr.get("fd", False)
            if not isinstance(fd_raw, bool):
                raise TimelineError(f"timeline 'can_frames[{idx}].fd' must be a boolean")

            payload = (data_raw or "").upper()
            max_data_bytes = 64 if fd_raw else 8
            if payload:
                if len(payload) % 2 != 0 or len(payload) // 2 > max_data_bytes:
                    raise TimelineError(
                        f"timeline 'can_frames[{idx}].data' must be an even-length hex string of at most "
                        f"{max_data_bytes} bytes, got {len(payload)} hex chars"
                    )
                try:
                    bytes.fromhex(payload)
                except ValueError as exc:
                    raise TimelineError(f"timeline 'can_frames[{idx}].data' is not valid hex: {exc}") from exc
            j1939 = decode_j1939_id(id_raw) if extended else None
            can_frames.append({
                "at_ms": at_float,
                "network": net_raw or "",
                "id": id_raw,
                "id_hex": _format_can_id_hex(id_raw, extended),
                "extended": extended,
                "dlc": dlc_raw,
                "data": payload,
                "rtr": rtr_raw,
                "fd": fd_raw,
                "j1939": j1939,
            })

        # Parse selective communication faults strictly per schema/timeline.schema.json.
        faults: list[dict[str, Any]] = []
        for idx, raw_f in enumerate(data.get("faults") or []):
            for req_key in (
                "index",
                "placement",
                "network",
                "participant",
                "direction",
                "requested_start_ms",
                "effective_start_ms",
                "effective_end_ms",
                "end_reason",
                "drop_counts",
                "matched_controllers",
            ):
                if req_key not in raw_f:
                    raise TimelineError(f"timeline 'faults[{idx}]' missing required key {req_key!r}")

            f_index = _validate_non_negative_int(raw_f["index"], f"faults[{idx}].index")
            for sfield in ("placement", "network", "participant", "end_reason"):
                if not isinstance(raw_f[sfield], str):
                    raise TimelineError(f"timeline 'faults[{idx}].{sfield}' must be a string")

            nk_raw = raw_f.get("network_kind")
            if fmt >= 3:
                if "network_kind" not in raw_f:
                    raise TimelineError(f"timeline 'faults[{idx}]' missing required key 'network_kind'")
                if not isinstance(nk_raw, str) or nk_raw not in _VALID_FAULT_NETWORK_KINDS:
                    raise TimelineError(
                        f"timeline 'faults[{idx}].network_kind' must be one of 'can', 'lin', 'ethernet', got {nk_raw!r}"
                    )
                network_kind: str | None = nk_raw
            else:
                if nk_raw is not None:
                    if not isinstance(nk_raw, str) or nk_raw not in _VALID_FAULT_NETWORK_KINDS:
                        raise TimelineError(
                            f"timeline 'faults[{idx}].network_kind' must be one of 'can', 'lin', 'ethernet', got {nk_raw!r}"
                        )
                    network_kind = nk_raw
                elif raw_f["placement"] == "can_bus_simulator":
                    network_kind = "can"
                else:
                    network_kind = None

            direction = raw_f["direction"]
            if not isinstance(direction, str) or direction not in _VALID_FAULT_DIRECTIONS:
                raise TimelineError(
                    f"timeline 'faults[{idx}].direction' must be one of 'tx', 'rx', 'both', got {direction!r}"
                )

            ctrl_raw = raw_f.get("controller")
            if ctrl_raw is not None and not isinstance(ctrl_raw, str):
                raise TimelineError(f"timeline 'faults[{idx}].controller' must be a string or null")
            controller: str | None = ctrl_raw

            req_start = _validate_non_negative_int(
                raw_f["requested_start_ms"], f"faults[{idx}].requested_start_ms"
            )
            req_end_raw = raw_f.get("requested_end_ms")
            req_end: int | None = (
                _validate_non_negative_int(req_end_raw, f"faults[{idx}].requested_end_ms")
                if req_end_raw is not None
                else None
            )
            if req_end is not None and req_end < req_start:
                raise TimelineError(
                    f"timeline 'faults[{idx}].requested_end_ms' ({req_end}) < requested_start_ms ({req_start})"
                )

            eff_start_raw = raw_f["effective_start_ms"]
            eff_start = (
                _validate_non_negative_float(eff_start_raw, f"faults[{idx}].effective_start_ms")
                if eff_start_raw is not None
                else None
            )
            eff_end_raw = raw_f["effective_end_ms"]
            eff_end = (
                _validate_non_negative_float(eff_end_raw, f"faults[{idx}].effective_end_ms")
                if eff_end_raw is not None
                else None
            )
            if eff_start is not None and eff_end is not None and eff_end < eff_start:
                raise TimelineError(
                    f"timeline 'faults[{idx}].effective_end_ms' ({eff_end}) < effective_start_ms ({eff_start})"
                )

            raw_dc = raw_f["drop_counts"]
            if not isinstance(raw_dc, Mapping):
                raise TimelineError(f"timeline 'faults[{idx}].drop_counts' must be an object")
            for dc_key in ("tx_canceled", "rx_suppressed"):
                if dc_key not in raw_dc:
                    raise TimelineError(
                        f"timeline 'faults[{idx}].drop_counts' missing required key {dc_key!r}"
                    )
            tx_int = _validate_non_negative_int(
                raw_dc["tx_canceled"], f"faults[{idx}].drop_counts.tx_canceled"
            )
            rx_int = _validate_non_negative_int(
                raw_dc["rx_suppressed"], f"faults[{idx}].drop_counts.rx_suppressed"
            )
            raw_measured = raw_dc.get("measured")
            if "measured" in raw_dc and not isinstance(raw_measured, bool):
                raise TimelineError(
                    f"timeline 'faults[{idx}].drop_counts.measured' must be a boolean"
                )
            if raw_measured is False:
                tx_canceled: int | None = None
                rx_suppressed: int | None = None
            elif raw_measured is True:
                tx_canceled = tx_int
                rx_suppressed = rx_int
            elif raw_f["placement"] == "ecu_gate" and tx_int == 0 and rx_int == 0:
                tx_canceled = None
                rx_suppressed = None
            else:
                tx_canceled = tx_int
                rx_suppressed = rx_int
            matched_ctrl = _validate_non_negative_int(
                raw_f["matched_controllers"], f"faults[{idx}].matched_controllers"
            )
            applied = eff_start is not None and eff_end is not None and eff_end >= eff_start
            faults.append({
                "index": f_index,
                "placement": raw_f["placement"],
                "network": raw_f["network"],
                "network_kind": network_kind,
                "participant": raw_f["participant"],
                "controller": controller,
                "direction": direction,
                "requested_start_ms": req_start,
                "requested_end_ms": req_end,
                "effective_start_ms": eff_start,
                "effective_end_ms": eff_end,
                "end_reason": raw_f["end_reason"],
                "drop_counts": {
                    "tx_canceled": tx_canceled,
                    "rx_suppressed": rx_suppressed,
                },
                "matched_controllers": matched_ctrl,
                "applied": applied,
            })

        # Parse optional peer_generations strictly per schema/timeline.schema.json.
        peer_generations: list[dict[str, Any]] = []
        if "peer_generations" in data:
            if fmt < 4:
                raise TimelineError(
                    f"timeline 'peer_generations' requires vehicle_sil_timeline >= 4, got {fmt}"
                )
            raw_pgs = data["peer_generations"]
            if not isinstance(raw_pgs, list):
                raise TimelineError("timeline 'peer_generations' must be a list")
            seen_peer_gens: set[tuple[str, int]] = set()
            for idx, raw_pg in enumerate(raw_pgs):
                if not isinstance(raw_pg, Mapping):
                    raise TimelineError(f"timeline 'peer_generations[{idx}]' must be an object")
                for req_pgk in ("participant", "generation", "first_step_ms", "first_step_origin", "reconnects"):
                    if req_pgk not in raw_pg:
                        raise TimelineError(
                            f"timeline 'peer_generations[{idx}]' missing required key {req_pgk!r}"
                        )
                pg_part = raw_pg["participant"]
                if not isinstance(pg_part, str) or not pg_part:
                    raise TimelineError(
                        f"timeline 'peer_generations[{idx}].participant' must be a non-empty string, got {pg_part!r}"
                    )
                pg_gen = raw_pg["generation"]
                if not _is_strict_int(pg_gen) or pg_gen < 1:
                    raise TimelineError(
                        f"timeline 'peer_generations[{idx}].generation' must be an integer >= 1, got {pg_gen!r}"
                    )
                pg_key = (pg_part, pg_gen)
                if pg_key in seen_peer_gens:
                    raise TimelineError(
                        f"timeline 'peer_generations' has duplicate entry for ({pg_part!r}, {pg_gen})"
                    )
                seen_peer_gens.add(pg_key)
                pg_first_raw = raw_pg["first_step_ms"]
                pg_first: float | None = (
                    None
                    if pg_first_raw is None
                    else _validate_non_negative_float(
                        pg_first_raw, f"timeline 'peer_generations[{idx}].first_step_ms'"
                    )
                )
                pg_origin = raw_pg["first_step_origin"]
                if not isinstance(pg_origin, str) or not pg_origin:
                    raise TimelineError(
                        f"timeline 'peer_generations[{idx}].first_step_origin' "
                        f"must be a non-empty string, got {pg_origin!r}"
                    )
                pg_reconn = _validate_non_negative_int(
                    raw_pg["reconnects"], f"timeline 'peer_generations[{idx}].reconnects'"
                )
                peer_generations.append({
                    "participant": pg_part,
                    "generation": pg_gen,
                    "first_step_ms": pg_first,
                    "first_step_origin": pg_origin,
                    "reconnects": pg_reconn,
                })

        return cls(
            data,
            variables=variables,
            var_map=var_map,
            series_map=series_map,
            steps=steps,
            events=events,
            can_frames=can_frames,
            findings=findings,
            limits=limits,
            faults=faults,
            lines=lines,
            peer_generations=peer_generations,
            source_path=source_path,
            recording=recording_meta,
            events_recording=events_recording,
            can_log=can_log_meta,
            has_can_key=("can_frames" in data and data["can_frames"] is not None) or (can_log_meta is not None),
            extra_top_keys={k: _clone_json(v) for k, v in data.items() if k not in _KNOWN_TOP_KEYS},
            present_optional_keys=frozenset(k for k in data if k in _KNOWN_TOP_KEYS),
            avail_gaps_by_var={
                k: tuple(sorted(v, key=lambda g: g.from_ms)) for k, v in avail_gaps_by_var.items()
            },
            require_sidecar_hash=require_sidecar_hash,
        )

    @property
    def faults(self) -> list[dict[str, Any]]:
        """Copy of normalized selective communication fault records (empty list if none)."""
        return [_copy_fault(f) for f in self._faults]

    @property
    def events_recording(self) -> str:
        """ECU event recording state: ``"enabled"``, ``"disabled"``, or ``"unknown"`` (legacy timeline)."""
        return self._events_recording

    @property
    def source_format(self) -> int:
        """Original ``vehicle_sil_timeline`` format version read from input (2, 3, or 4)."""
        return self._source_format

    def peer_generations(self, participant: str | None = None) -> list[dict[str, Any]]:
        """Return defensive copies of participant generation records, optionally filtered by ``participant``."""
        if participant is not None and not isinstance(participant, str):
            raise TimelineError(f"participant must be a string or None, got {type(participant).__name__}")
        if participant is None:
            return [dict(pg) for pg in self._peer_generations]
        return [dict(pg) for pg in self._peer_generations if pg["participant"] == participant]

    def series_gaps(self, variable: str, *, source: str = "sampled") -> list[dict[str, Any]]:
        """Return defensive copies of authoritative unobserved gap intervals for ``(variable, source)``."""
        if not isinstance(variable, str) or not variable:
            raise TimelineError(f"variable must be a non-empty string, got {variable!r}")
        if not isinstance(source, str) or not source:
            raise TimelineError(f"source must be a non-empty string, got {source!r}")
        series = self._series_map.get((variable, source))
        if series is None:
            return []
        return [g.to_dict() for g in series.unobserved_gaps]

    @property
    def source_path(self) -> pathlib.Path | None:
        """Filesystem path this timeline was loaded from via ``Timeline.load``, or None."""
        return self._source_path

    @property
    def can_log(self) -> dict[str, Any] | None:
        """Copy of the optional top-level ``can_log`` metadata dict from ``timeline.json``, or None."""
        return copy.deepcopy(self._can_log)

    @property
    def can_log_path(self) -> pathlib.Path | None:
        """Resolved path to the sibling ``.canlog`` binary file when ``can_log`` metadata is declared, or None."""
        return self._can_log_path

    @property
    def file(self) -> str | None:
        """Simulation configuration path recorded in the timeline, if present."""
        return self._file

    @property
    def variant(self) -> str | None:
        """Configuration variant recorded in the timeline, or None."""
        return self._variant

    @property
    def params(self) -> list[dict[str, Any]]:
        """Copy of the scenario parameters recorded in the timeline."""
        return copy.deepcopy(self._params)

    @property
    def time_step_ms(self) -> float | None:
        """Controller virtual-time step in milliseconds, or None."""
        return self._time_step_ms

    @property
    def recorded_to_ms(self) -> float | None:
        """Right end of the recorded timeline in virtual milliseconds, or None."""
        return self._recorded_to_ms

    @property
    def scenario(self) -> dict[str, Any] | None:
        """Copy of the scenario metadata dict, or None for a manual run."""
        return copy.deepcopy(self._scenario)

    @property
    def end_ms(self) -> float:
        """Effective end time in milliseconds (``recorded_to_ms``, or latest recorded timestamp, or 0.0)."""
        if self._recorded_to_ms is not None:
            return self._recorded_to_ms
        end = 0.0
        for s in self._series_map.values():
            if s.times:
                end = max(end, s.times[-1])
            if s.availability_times:
                end = max(end, s.availability_times[-1])
            for g in s.unobserved_gaps:
                end = max(end, g.after_ms)
                if g.before_ms is not None:
                    end = max(end, g.before_ms)
        for ev in self._events:
            end = max(end, ev["at_ms"])
        for fr in self._can_frames:
            end = max(end, fr["at_ms"])
        return end

    @property
    def first_failure_ms(self) -> float | None:
        """Authoritative virtual timestamp (ms) of the scenario failure, or None when absent/unknown."""
        if self._scenario is not None and self._scenario.get("status") == "failed":
            sc_at = _non_negative_finite_float(self._scenario.get("failed_at_ms"))
            if sc_at is not None:
                return sc_at
        for step in self._steps:
            if step.get("status") != "failed":
                continue
            raw_fail = step.get("failure") if "failure" in step else step.get("failed")
            failed = raw_fail if isinstance(raw_fail, Mapping) else None
            if isinstance(failed, Mapping):
                f_at = _non_negative_finite_float(failed.get("at_ms"))
                if f_at is not None:
                    return f_at
            s_at = _non_negative_finite_float(step.get("at_ms"))
            if s_at is not None:
                return s_at
            return None
        return None

    def to_dict(self) -> dict[str, Any]:
        """Reconstruct a JSON-serializable normalized format-4 timeline dictionary."""
        has_unknown_fault_kind = any(f.get("network_kind") is None for f in self._faults)
        has_v4_metadata = (
            bool(self._peer_generations)
            or any(s.unobserved_gaps for s in self._series_map.values())
            or any("generation" in ev or "generation_reset" in ev for ev in self._events)
        )
        out: dict[str, Any] = {
            "vehicle_sil_timeline": (
                2
                if (has_unknown_fault_kind and self._source_format < 3 and not has_v4_metadata)
                else TIMELINE_FORMAT
            ),
        }
        if self._vehicle_sil is not None or "vehicle_sil" in self._present_optional_keys:
            out["vehicle_sil"] = self._vehicle_sil
        if self._file is not None or "file" in self._present_optional_keys:
            out["file"] = self._file
        if self._variant is not None or "variant" in self._present_optional_keys:
            out["variant"] = self._variant
        if self._params or "params" in self._present_optional_keys:
            out["params"] = _clone_json(self._params)
        if self._time_step_ms is not None or "time_step_ms" in self._present_optional_keys:
            out["time_step_ms"] = self._time_step_ms
        if self._scenario is not None or "scenario" in self._present_optional_keys:
            out["scenario"] = _clone_json(self._scenario)
        out["recorded_to_ms"] = self._recorded_to_ms

        vars_out: list[dict[str, Any]] = []
        for v in self._variables:
            vdict: dict[str, Any] = {
                "name": v.name,
                "participant": v.participant,
                "type": v.type,
                "causality": v.causality,
                "unit": v.unit,
                "min": v.min,
                "max": v.max,
                "items": [{"name": label, "value": val} for val, label in v.items.items()],
                "ecu_step_ms": v.ecu_step_ms,
                "written": v.written,
                "watched": v.watched,
            }
            if v.recorded:
                vdict["recorded"] = True
            vars_out.append(vdict)
        out["variables"] = vars_out
        out["steps"] = _clone_json(self._steps)

        series_out: list[dict[str, Any]] = []
        for s in self._series_map.values():
            if s.bases is not None:
                cols = ["at_ms", "value", "base"]
                pts = [[t, v, b] for t, v, b in zip(s.times, s.values, s.bases)]
            else:
                cols = ["at_ms", "value"]
                pts = [[t, v] for t, v in zip(s.times, s.values)]
            s_entry: dict[str, Any] = {
                "variable": s.variable,
                "source": s.source,
                "encoding": s.encoding,
                "columns": cols,
                "samples": s.samples,
                "first_ms": s.first_ms,
                "last_ms": s.last_ms,
                "not_applied_from": s.not_applied_from,
                "points": pts,
            }
            if s.availability_times is not None and s.availability_states is not None:
                s_entry["availability"] = [
                    {"at_ms": t, "state": st}
                    for t, st in zip(s.availability_times, s.availability_states)
                ]
            if s.unobserved_gaps:
                s_entry["gaps"] = [g.to_dict() for g in s.unobserved_gaps]
            series_out.append(s_entry)
        out["series"] = series_out

        if self._lines is not None:
            out["lines"] = _clone_json(self._lines)
        if self._findings or "findings" in self._present_optional_keys:
            out["findings"] = _clone_json(self._findings)
        if self._events or "events" in self._present_optional_keys:
            out["events"] = [dict(ev) for ev in self._events]
        if self._can_frames or "can_frames" in self._present_optional_keys:
            can_out: list[dict[str, Any]] = []
            for fr in self._can_frames:
                entry: dict[str, Any] = {
                    "at_ms": fr["at_ms"],
                    "network": fr["network"],
                    "id": fr["id"],
                    "extended": fr["extended"],
                    "dlc": fr["dlc"],
                    "data": fr["data"],
                }
                if fr["rtr"]:
                    entry["rtr"] = True
                if fr["fd"]:
                    entry["fd"] = True
                can_out.append(entry)
            out["can_frames"] = can_out
        if self._faults or "faults" in self._present_optional_keys:
            faults_out: list[dict[str, Any]] = []
            for f in self._faults:
                dc = f["drop_counts"]
                tx_val = dc["tx_canceled"]
                rx_val = dc["rx_suppressed"]
                if tx_val is None or rx_val is None:
                    dc_out: dict[str, Any] = {
                        "tx_canceled": 0 if tx_val is None else tx_val,
                        "rx_suppressed": 0 if rx_val is None else rx_val,
                        "measured": False,
                    }
                elif f["placement"] == "ecu_gate" and tx_val == 0 and rx_val == 0:
                    dc_out = {
                        "tx_canceled": 0,
                        "rx_suppressed": 0,
                        "measured": True,
                    }
                else:
                    dc_out = {
                        "tx_canceled": tx_val,
                        "rx_suppressed": rx_val,
                    }
                fdict: dict[str, Any] = {
                    "index": f["index"],
                    "placement": f["placement"],
                    "network": f["network"],
                    "participant": f["participant"],
                    "direction": f["direction"],
                    "requested_start_ms": f["requested_start_ms"],
                    "requested_end_ms": f["requested_end_ms"],
                    "effective_start_ms": f["effective_start_ms"],
                    "effective_end_ms": f["effective_end_ms"],
                    "end_reason": f["end_reason"],
                    "drop_counts": dc_out,
                    "matched_controllers": f["matched_controllers"],
                }
                if f.get("network_kind") is not None:
                    fdict["network_kind"] = f["network_kind"]
                if f["controller"] is not None:
                    fdict["controller"] = f["controller"]
                faults_out.append(fdict)
            out["faults"] = faults_out
        if self._limits or "limits" in self._present_optional_keys:
            out["limits"] = _clone_json(self._limits)
        if self._recording is not None or "recording" in self._present_optional_keys:
            out["recording"] = _clone_json(self._recording)
        if self._can_log is not None or "can_log" in self._present_optional_keys:
            out["can_log"] = _clone_json(self._can_log)
        if self._peer_generations:
            out["peer_generations"] = [dict(pg) for pg in self._peer_generations]
        for k, v in self._extra_top_keys.items():
            out[k] = _clone_json(v)
        return out

    def _primary_series(self, var_name: str) -> _ParsedSeries | None:
        return self._series_map.get((var_name, "sampled")) or self._series_map.get((var_name, "written"))

    def _select_variables(
        self,
        *,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
    ) -> list[_VariableInfo]:
        var_filter = _normalize_filter(variables, "variables")
        part_filter = _normalize_filter(participants, "participants")
        selected: list[_VariableInfo] = []
        for v in self._variables:
            if var_filter is not None and v.name not in var_filter:
                continue
            if part_filter is not None and v.participant not in part_filter:
                continue
            selected.append(v)
        return selected

    def _resolve_failures(self) -> list[dict[str, Any]]:
        scenario_file = (
            self._scenario.get("file")
            if self._scenario is not None and isinstance(self._scenario.get("file"), str)
            else None
        )
        failures: list[dict[str, Any]] = []
        for step in self._steps:
            if step.get("status") != "failed":
                continue
            raw_fail = step.get("failure") if "failure" in step else step.get("failed")
            failed = raw_fail if isinstance(raw_fail, Mapping) else {}
            watch = step.get("watch") if isinstance(step.get("watch"), Mapping) else None
            watch_conditions = (
                watch.get("conditions")
                if watch is not None and isinstance(watch.get("conditions"), list)
                else []
            )

            resolved_conditions: list[dict[str, Any]] = []
            raw_failed_conds = failed.get("conditions") if isinstance(failed.get("conditions"), list) else []
            for fc in raw_failed_conds:
                if not isinstance(fc, Mapping):
                    continue
                cond_idx = fc.get("condition")
                wc = (
                    watch_conditions[cond_idx]
                    if _is_strict_int(cond_idx) and 0 <= cond_idx < len(watch_conditions)
                    and isinstance(watch_conditions[cond_idx], Mapping)
                    else None
                )
                var_name = (
                    fc.get("variable")
                    if isinstance(fc.get("variable"), str) and fc.get("variable")
                    else (wc.get("variable") if wc is not None and isinstance(wc.get("variable"), str) else None)
                )
                var_info = self._var_map.get(var_name) if var_name is not None else None

                expected_list: list[dict[str, Any]] = []
                expected_parts: list[str] = []
                raw_compares = (
                    fc.get("expected")
                    if isinstance(fc.get("expected"), list)
                    else (wc.get("compare") if wc is not None and isinstance(wc.get("compare"), list) else [])
                )
                for cmp_item in raw_compares:
                    if not isinstance(cmp_item, Mapping):
                        continue
                    cval = cmp_item.get("value")
                    rhs_var = cmp_item.get("variable") if isinstance(cmp_item.get("variable"), str) else None
                    entry: dict[str, Any] = {
                        "op": cmp_item.get("op"),
                        "value": cval,
                        "value_text": var_info.enum_text(cval) if var_info is not None else None,
                        "variable": rhs_var,
                        "tolerance": cmp_item.get("tolerance"),
                    }
                    expected_list.append(entry)
                    expected_parts.append(_format_compare_clause(cmp_item, var_info))

                expected_avail = (
                    fc.get("expected_availability")
                    if isinstance(fc.get("expected_availability"), str)
                    else (wc.get("availability") if wc is not None and isinstance(wc.get("availability"), str) else None)
                )
                if expected_avail is not None:
                    expected_parts.append(f"availability {expected_avail}")
                expected_trans = (
                    fc.get("expected_transition")
                    if isinstance(fc.get("expected_transition"), str)
                    else (wc.get("transition") if wc is not None and isinstance(wc.get("transition"), str) else None)
                )
                if expected_trans is not None:
                    expected_parts.append(f"transition {expected_trans}")
                previous_val = fc.get("previous")
                previous_sample_ms = (
                    float(fc["previous_sample_ms"]) if _is_finite_number(fc.get("previous_sample_ms")) else None
                )
                trans_reason = fc.get("transition_reason") if isinstance(fc.get("transition_reason"), str) else None

                actual = fc["actual"] if "actual" in fc else fc.get("value")
                actual_avail = fc.get("actual_availability") if isinstance(fc.get("actual_availability"), str) else None
                avail_ms = float(fc["availability_ms"]) if _is_finite_number(fc.get("availability_ms")) else None
                avail_since_ms = (
                    float(fc["availability_since_ms"]) if _is_finite_number(fc.get("availability_since_ms")) else None
                )
                avail_reason = fc.get("availability_reason") if isinstance(fc.get("availability_reason"), str) else None
                enum_actual_text = var_info.enum_text(actual) if var_info is not None else None
                if enum_actual_text is not None:
                    actual_text: str | None = enum_actual_text
                elif expected_avail is not None and not expected_list and actual is None:
                    if actual_avail is not None:
                        actual_text = (
                            f"availability {actual_avail} ({avail_reason})"
                            if avail_reason is not None
                            else f"availability {actual_avail}"
                        )
                    elif avail_reason is not None:
                        actual_text = f"availability - ({avail_reason})"
                    else:
                        actual_text = "availability -"
                else:
                    actual_text = None
                compared_list: list[dict[str, Any]] = []
                if isinstance(fc.get("compared"), list):
                    for rhs in fc["compared"]:
                        if not isinstance(rhs, Mapping):
                            continue
                        rhs_name = rhs.get("variable") if isinstance(rhs.get("variable"), str) else None
                        rhs_info = self._var_map.get(rhs_name) if rhs_name is not None else None
                        rhs_val = rhs.get("value")
                        compared_list.append({
                            "variable": rhs_name,
                            "value": rhs_val,
                            "value_text": rhs_info.enum_text(rhs_val) if rhs_info is not None else None,
                            "sample_ms": float(rhs["sample_ms"]) if _is_finite_number(rhs.get("sample_ms")) else None,
                        })

                cond_entry: dict[str, Any] = {
                    "condition_index": cond_idx if _is_strict_int(cond_idx) else None,
                    "variable": var_name,
                    "expected": expected_list,
                    "expected_text": " and ".join(expected_parts) if expected_parts else None,
                    "actual": actual,
                    "actual_text": actual_text,
                    "sample_ms": float(fc["sample_ms"]) if _is_finite_number(fc.get("sample_ms")) else None,
                    "expected_availability": expected_avail,
                    "actual_availability": actual_avail,
                    "availability_ms": avail_ms,
                    "availability_since_ms": avail_since_ms,
                    "availability_reason": avail_reason,
                    "compared": compared_list,
                }
                if (
                    expected_trans is not None
                    or previous_val is not None
                    or previous_sample_ms is not None
                    or trans_reason is not None
                ):
                    cond_entry["expected_transition"] = expected_trans
                    cond_entry["previous"] = previous_val
                    cond_entry["previous_text"] = (
                        var_info.enum_text(previous_val) if var_info is not None else None
                    )
                    cond_entry["previous_sample_ms"] = previous_sample_ms
                    cond_entry["transition_reason"] = trans_reason
                resolved_conditions.append(cond_entry)

            resolved_writes: list[dict[str, Any]] = []
            raw_failed_writes = failed.get("writes") if isinstance(failed.get("writes"), list) else []
            cause_idx = failed.get("write") if _is_strict_int(failed.get("write")) else None
            for widx, fw in enumerate(raw_failed_writes):
                if not isinstance(fw, Mapping):
                    continue
                w_var = fw.get("variable") if isinstance(fw.get("variable"), str) else None
                w_info = self._var_map.get(w_var) if w_var is not None else None
                w_val = fw.get("value")
                resolved_writes.append({
                    "variable": w_var,
                    "at_ms": float(fw["at_ms"]) if _is_finite_number(fw.get("at_ms")) else None,
                    "value": w_val,
                    "value_text": w_info.enum_text(w_val) if w_info is not None else None,
                    "point": fw.get("point") if _is_strict_int(fw.get("point")) else None,
                    "applied": fw.get("applied") if isinstance(fw.get("applied"), bool) else None,
                    "reason": fw.get("reason") if isinstance(fw.get("reason"), str) else None,
                    "is_cause": cause_idx == widx,
                })

            at_ms: float | None = None
            if not failures and self._scenario is not None and self._scenario.get("status") == "failed":
                at_ms = _non_negative_finite_float(self._scenario.get("failed_at_ms"))
            if at_ms is None:
                at_ms = _non_negative_finite_float(failed.get("at_ms"))
            if at_ms is None:
                at_ms = _non_negative_finite_float(step.get("at_ms"))
            code = failed.get("code") or step.get("code")
            step_file = step.get("file") if isinstance(step.get("file"), str) else scenario_file

            failures.append({
                "step_index": step.get("index"),
                "kind": step.get("kind"),
                "name": step.get("name"),
                "file": step_file,
                "line": step.get("line"),
                "failed_line": step.get("failed_line"),
                "text": step.get("text"),
                "at_ms": at_ms,
                "code": code,
                "message": step.get("message"),
                "watch_mode": watch.get("mode") if watch is not None else None,
                "watch_from_ms": (
                    float(watch["from_ms"])
                    if watch is not None and _is_finite_number(watch.get("from_ms"))
                    else None
                ),
                "watch_to_ms": (
                    float(watch["to_ms"])
                    if watch is not None and _is_finite_number(watch.get("to_ms"))
                    else None
                ),
                "conditions": resolved_conditions,
                "writes": resolved_writes,
                "call_stack": copy.deepcopy(step.get("call_stack")) if isinstance(step.get("call_stack"), list) else [],
            })
        if not failures and self._scenario is not None and self._scenario.get("status") == "failed":
            sc_at = _non_negative_finite_float(self._scenario.get("failed_at_ms"))
            sc_code = self._scenario.get("code") if isinstance(self._scenario.get("code"), str) else None
            sc_msg = self._scenario.get("message") if isinstance(self._scenario.get("message"), str) else None
            sc_file = (
                self._scenario.get("failed_file")
                if isinstance(self._scenario.get("failed_file"), str) and self._scenario.get("failed_file")
                else scenario_file
            )
            sc_line = (
                self._scenario.get("failed_line")
                if _is_strict_int(self._scenario.get("failed_line")) and self._scenario["failed_line"] > 0
                else None
            )
            sc_name = self._scenario.get("failed_name") if isinstance(self._scenario.get("failed_name"), str) else None
            sc_stack = (
                copy.deepcopy(self._scenario.get("failed_call_stack"))
                if isinstance(self._scenario.get("failed_call_stack"), list)
                else []
            )
            if sc_code is None and sc_msg is None:
                err_finding = next(
                    (f for f in self._findings if isinstance(f, Mapping) and f.get("severity") == "error"),
                    None,
                )
                if err_finding is not None:
                    sc_code = err_finding.get("code") if isinstance(err_finding.get("code"), str) else None
                    sc_msg = err_finding.get("message") if isinstance(err_finding.get("message"), str) else None
                    if isinstance(err_finding.get("file"), str) and err_finding.get("file"):
                        sc_file = err_finding["file"]
                    if _is_strict_int(err_finding.get("line")) and err_finding["line"] > 0:
                        sc_line = err_finding["line"]
            failures.append({
                "step_index": None,
                "kind": None,
                "name": sc_name,
                "file": sc_file,
                "line": sc_line,
                "failed_line": sc_line,
                "text": None,
                "at_ms": sc_at,
                "code": sc_code,
                "message": sc_msg,
                "watch_mode": None,
                "watch_from_ms": None,
                "watch_to_ms": None,
                "conditions": [],
                "writes": [],
                "call_stack": sc_stack,
            })
        return failures

    def _collect_limit_warnings(self) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        dropped = [
            copy.deepcopy(dict(d))
            for d in (self._limits.get("dropped") or [])
            if isinstance(d, Mapping) and _is_strict_int(d.get("dropped")) and d["dropped"] > 0
        ]
        events_dropped = [
            copy.deepcopy(dict(d))
            for d in (self._limits.get("events_dropped") or [])
            if isinstance(d, Mapping)
            and (
                (_is_strict_int(d.get("dropped")) and d["dropped"] > 0)
                or (_is_strict_int(d.get("agent_dropped")) and d["agent_dropped"] > 0)
            )
        ]
        can_dropped = [
            copy.deepcopy(dict(d))
            for d in (self._limits.get("can_dropped") or [])
            if isinstance(d, Mapping)
            and (
                (_is_strict_int(d.get("dropped")) and d["dropped"] > 0)
                or (_is_strict_int(d.get("untimed_dropped")) and d["untimed_dropped"] > 0)
            )
        ]

        availability_dropped = [
            copy.deepcopy(dict(d))
            for d in (self._limits.get("availability_dropped") or [])
            if isinstance(d, Mapping) and _is_strict_int(d.get("dropped")) and d["dropped"] > 0
        ]

        warnings_list: list[dict[str, Any]] = []
        for d in dropped:
            warnings_list.append({
                "kind": "series_dropped",
                "variable": d.get("variable"),
                "source": d.get("source"),
                "dropped": d.get("dropped"),
                "dropped_from_ms": d.get("dropped_from_ms"),
                "dropped_before_ms": d.get("dropped_before_ms"),
                "message": (
                    f"{d.get('variable')} ({d.get('source')}): {d.get('dropped')} points dropped"
                ),
            })
        for d in availability_dropped:
            warnings_list.append({
                "kind": "availability_dropped",
                "variable": d.get("variable"),
                "dropped": d.get("dropped"),
                "dropped_from_ms": d.get("dropped_from_ms"),
                "dropped_before_ms": d.get("dropped_before_ms"),
                "message": (
                    f"{d.get('variable')} (availability): {d.get('dropped')} transitions dropped"
                ),
            })
        for d in events_dropped:
            warnings_list.append({
                "kind": "events_dropped",
                "participant": d.get("participant"),
                "dropped": d.get("dropped", 0),
                "agent_dropped": d.get("agent_dropped", 0),
                "dropped_from_ms": d.get("dropped_from_ms"),
                "dropped_before_ms": d.get("dropped_before_ms"),
                "message": (
                    f"events for {d.get('participant')}: "
                    f"dropped={d.get('dropped', 0)}, agent_dropped={d.get('agent_dropped', 0)}"
                ),
            })
        for d in can_dropped:
            warnings_list.append({
                "kind": "can_dropped",
                "network": d.get("network"),
                "dropped": d.get("dropped", 0),
                "untimed_dropped": d.get("untimed_dropped", 0),
                "dropped_from_ms": d.get("dropped_from_ms"),
                "dropped_before_ms": d.get("dropped_before_ms"),
                "message": (
                    f"CAN frames on {d.get('network')}: "
                    f"dropped={d.get('dropped', 0)}, untimed_dropped={d.get('untimed_dropped', 0)}"
                ),
            })
        for finding in self._findings:
            code = finding.get("code")
            severity = finding.get("severity")
            if code == "control-link-late-values" or severity == "warning":
                warnings_list.append({
                    "kind": "finding",
                    "severity": severity,
                    "code": code,
                    "message": finding.get("message") or str(code or "warning"),
                })

        limits_summary = {
            "points_per_series": self._limits.get("points_per_series"),
            "points_total": self._limits.get("points_total"),
            "dropped": dropped,
            "availability_per_series": self._limits.get("availability_per_series"),
            "availability_total": self._limits.get("availability_total"),
            "availability_dropped": availability_dropped,
            "events_dropped": events_dropped,
            "can_dropped": can_dropped,
            "has_drops": bool(dropped or availability_dropped or events_dropped or can_dropped),
        }
        return limits_summary, warnings_list

    def _inline_can_evicted_in_range(self, end_ms: float) -> bool:
        for d in self._limits.get("can_dropped") or []:
            if isinstance(d, Mapping) and _is_strict_int(d.get("dropped")) and d["dropped"] > 0:
                df = d.get("dropped_from_ms")
                if df is None or (_is_finite_number(df) and float(df) <= end_ms):
                    return True
        if isinstance(self._can_log, Mapping):
            if _is_strict_int(self._can_log.get("dropped_frames")) and self._can_log["dropped_frames"] > 0:
                return True
            if (
                "can_dropped" not in self._limits
                and _is_strict_int(self._can_log.get("retained_frames"))
                and self._can_log["retained_frames"] > len(self._can_frames)
            ):
                return True
        return False

    def summary(
        self,
        *,
        max_variables: int = 50,
        max_events: int = 10,
        max_can_ids: int = 20,
        max_faults: int = 50,
    ) -> dict[str, Any]:
        """Return a bounded, self-contained summary of metadata, failures, variables, events, CAN frames, faults, and warnings."""
        max_variables = _validate_non_negative_int(max_variables, "max_variables")
        max_events = _validate_non_negative_int(max_events, "max_events")
        max_can_ids = _validate_non_negative_int(max_can_ids, "max_can_ids")
        max_faults = _validate_non_negative_int(max_faults, "max_faults")

        step_status_counts: dict[str, int] = {
            "total": len(self._steps),
            "passed": 0,
            "failed": 0,
            "unfinished": 0,
            "not_run": 0,
            "skipped": 0,
        }
        for step in self._steps:
            st = step.get("status")
            if isinstance(st, str):
                step_status_counts[st] = step_status_counts.get(st, 0) + 1

        scenario_summary: dict[str, Any] | None = None
        if self._scenario is not None:
            sc_failed_at = (
                self.first_failure_ms
                if self._scenario.get("status") == "failed"
                else None
            )
            scenario_summary = {
                "file": self._scenario.get("file"),
                "name": self._scenario.get("name"),
                "case": self._scenario.get("case"),
                "status": self._scenario.get("status"),
                "over_at_ms": self._scenario.get("over_at_ms"),
                "end_ms": self._scenario.get("end_ms"),
                "failed_at_ms": sc_failed_at,
                "step_counts": step_status_counts,
            }

        failures = self._resolve_failures()

        # Variable summaries (bounded by max_variables).
        var_items: list[dict[str, Any]] = []
        for v in self._variables[:max_variables]:
            primary = self._primary_series(v.name)
            written = self._series_map.get((v.name, "written"))
            sampled = self._series_map.get((v.name, "sampled"))
            entry = _compute_series_stats(v, primary, written)
            entry["has_written"] = written is not None
            entry["has_sampled"] = sampled is not None
            var_items.append(entry)

        # ECU events aggregation and warning/error highlights.
        ev_by_level: dict[str, int] = {}
        ev_by_participant: dict[str, int] = {}
        highlights_all: list[dict[str, Any]] = []
        for ev in self._events:
            lvl = ev["level"]
            ev_by_level[lvl] = ev_by_level.get(lvl, 0) + 1
            part = ev["participant"]
            ev_by_participant[part] = ev_by_participant.get(part, 0) + 1
            if lvl in ("error", "warning"):
                highlights_all.append(dict(ev))

        # CAN frames aggregation: delegate to zero-dict .canlog stats() when available, else inline preview.
        reader = self._get_can_log_reader()
        if reader is not None:
            try:
                log_stats = reader.stats(max_ids=max_can_ids)
            except CanLogError as exc:
                raise TimelineError(str(exc)) from exc
            can_summary_block: dict[str, Any] = {
                "source": "can_log",
                "complete": bool(log_stats["complete"]),
                "total": int(log_stats["total"]),
                "by_network": log_stats["by_network"],
                "by_id": log_stats["by_id"],
                "by_standard_id": log_stats["by_standard_id"],
                "by_pgn": log_stats["by_pgn"],
                "can_log": _clone_json(self._can_log),
            }
        else:
            can_by_network: dict[str, int] = {}
            can_id_groups: dict[tuple[str, int, bool], dict[str, Any]] = {}
            can_pgn_groups: dict[tuple[str, int], dict[str, Any]] = {}
            for fr in self._can_frames:
                net = fr["network"]
                can_by_network[net] = can_by_network.get(net, 0) + 1

                id_key = (net, fr["id"], fr["extended"])
                id_grp = can_id_groups.get(id_key)
                if id_grp is None:
                    j_val = fr["j1939"]
                    id_grp = {
                        "network": net,
                        "id": fr["id"],
                        "id_hex": fr["id_hex"],
                        "extended": fr["extended"],
                        "count": 0,
                        "first_ms": fr["at_ms"],
                        "last_ms": fr["at_ms"],
                        "j1939": dict(j_val) if j_val is not None else None,
                    }
                    can_id_groups[id_key] = id_grp
                id_grp["count"] += 1
                id_grp["first_ms"] = min(id_grp["first_ms"], fr["at_ms"])
                id_grp["last_ms"] = max(id_grp["last_ms"], fr["at_ms"])

                j1939 = fr["j1939"]
                if j1939 is not None:
                    pgn_key = (net, j1939["pgn"])
                    pgn_grp = can_pgn_groups.get(pgn_key)
                    if pgn_grp is None:
                        pgn_grp = {
                            "network": net,
                            "pgn": j1939["pgn"],
                            "pgn_hex": j1939["pgn_hex"],
                            "count": 0,
                            "sources": set(),
                            "first_ms": fr["at_ms"],
                            "last_ms": fr["at_ms"],
                        }
                        can_pgn_groups[pgn_key] = pgn_grp
                    pgn_grp["count"] += 1
                    pgn_grp["sources"].add(j1939["sa_hex"])
                    pgn_grp["first_ms"] = min(pgn_grp["first_ms"], fr["at_ms"])
                    pgn_grp["last_ms"] = max(pgn_grp["last_ms"], fr["at_ms"])

            sorted_id_groups = sorted(
                can_id_groups.values(),
                key=lambda g: (-g["count"], g["network"], g["id"], g["extended"]),
            )
            sorted_std_id_groups = [g for g in sorted_id_groups if not g["extended"]]
            sorted_pgn_groups: list[dict[str, Any]] = []
            for g in sorted(can_pgn_groups.values(), key=lambda g: (-g["count"], g["network"], g["pgn"])):
                sorted_pgn_groups.append({
                    "network": g["network"],
                    "pgn": g["pgn"],
                    "pgn_hex": g["pgn_hex"],
                    "count": g["count"],
                    "sources": sorted(g["sources"]),
                    "first_ms": g["first_ms"],
                    "last_ms": g["last_ms"],
                })
            preview_truncated = any(
                isinstance(d, Mapping) and _is_strict_int(d.get("dropped")) and d["dropped"] > 0
                for d in (self._limits.get("can_dropped") or [])
            ) or (
                isinstance(self._can_log, Mapping)
                and (
                    (_is_strict_int(self._can_log.get("dropped_frames")) and self._can_log["dropped_frames"] > 0)
                    or (
                        "can_dropped" not in self._limits
                        and _is_strict_int(self._can_log.get("retained_frames"))
                        and self._can_log["retained_frames"] > len(self._can_frames)
                    )
                )
            )
            can_summary_block = {
                "source": "inline_preview",
                "complete": not preview_truncated,
                "total": len(self._can_frames),
                "by_network": can_by_network,
                "by_id": {
                    "items": sorted_id_groups[:max_can_ids],
                    "total": len(sorted_id_groups),
                    "limit": max_can_ids,
                    "truncated": len(sorted_id_groups) > max_can_ids,
                },
                "by_standard_id": {
                    "items": sorted_std_id_groups[:max_can_ids],
                    "total": len(sorted_std_id_groups),
                    "limit": max_can_ids,
                    "truncated": len(sorted_std_id_groups) > max_can_ids,
                },
                "by_pgn": {
                    "items": sorted_pgn_groups[:max_can_ids],
                    "total": len(sorted_pgn_groups),
                    "limit": max_can_ids,
                    "truncated": len(sorted_pgn_groups) > max_can_ids,
                },
                "can_log": _clone_json(self._can_log),
            }

        # Selective communication faults summary.
        fault_by_placement: dict[str, int] = {}
        applied_faults = 0
        total_tx_canceled = 0
        total_rx_suppressed = 0
        measured_tx_faults = 0
        measured_rx_faults = 0
        unmeasured_tx_faults = 0
        unmeasured_rx_faults = 0
        unmeasured_drop_faults = 0
        for f in self._faults:
            pl = f["placement"]
            fault_by_placement[pl] = fault_by_placement.get(pl, 0) + 1
            if f["applied"]:
                applied_faults += 1
            dc = f["drop_counts"]
            tx_val = dc["tx_canceled"]
            rx_val = dc["rx_suppressed"]
            if tx_val is None:
                unmeasured_tx_faults += 1
            else:
                measured_tx_faults += 1
                total_tx_canceled += tx_val
            if rx_val is None:
                unmeasured_rx_faults += 1
            else:
                measured_rx_faults += 1
                total_rx_suppressed += rx_val
            if tx_val is None or rx_val is None:
                unmeasured_drop_faults += 1

        summary_tx_canceled: int | None = (
            0 if not self._faults else (total_tx_canceled if measured_tx_faults > 0 else None)
        )
        summary_rx_suppressed: int | None = (
            0 if not self._faults else (total_rx_suppressed if measured_rx_faults > 0 else None)
        )

        limits_summary, warnings_list = self._collect_limit_warnings()
        total_vars = len(self._variables)

        return {
            "file": self._file,
            "variant": self._variant,
            "vehicle_sil": self._vehicle_sil,
            "params": _clone_json(self._params),
            "time_step_ms": self._time_step_ms,
            "recorded_to_ms": self._recorded_to_ms,
            "scenario": scenario_summary,
            "steps_total": len(self._steps),
            "step_counts": step_status_counts,
            "failures": failures,
            "findings": _clone_json(self._findings),
            "variables": {
                "items": var_items,
                "total": total_vars,
                "limit": max_variables,
                "truncated": total_vars > max_variables,
            },
            "events": {
                "recording": self._events_recording,
                "total": len(self._events),
                "by_level": ev_by_level,
                "by_participant": ev_by_participant,
                "highlights": {
                    "items": highlights_all[:max_events],
                    "total": len(highlights_all),
                    "limit": max_events,
                    "truncated": len(highlights_all) > max_events,
                },
            },
            "can": can_summary_block,
            "faults": {
                "items": [_copy_fault(f) for f in self._faults[:max_faults]],
                "total": len(self._faults),
                "applied": applied_faults,
                "unapplied": len(self._faults) - applied_faults,
                "tx_canceled": summary_tx_canceled,
                "rx_suppressed": summary_rx_suppressed,
                "tx_canceled_unmeasured": unmeasured_tx_faults,
                "rx_suppressed_unmeasured": unmeasured_rx_faults,
                "unmeasured_drop_counts": unmeasured_drop_faults,
                "by_placement": fault_by_placement,
                "limit": max_faults,
                "truncated": len(self._faults) > max_faults,
            },
            "limits": limits_summary,
            "warnings": warnings_list,
        }

    def value_at(
        self,
        variable: str,
        at_ms: float,
        *,
        kind: str = "sampled",
        include_not_applied: bool = False,
    ) -> Any:
        """Return the zero-order hold scalar value of ``variable`` at ``at_ms`` in O(log N) time.

        ``kind`` must be ``"sampled"`` (default) or ``"written"``. Returns ``None`` if the
        variable has no series of that kind, has no point at or before ``at_ms``, if
        ``kind == "sampled"`` and ``at_ms`` exceeds the series ``last_ms`` horizon, or if
        ``at_ms`` falls inside or after a ``limits.dropped`` missing interval without an
        exact recorded point at ``at_ms``.
        """
        if kind not in ("sampled", "written"):
            raise TimelineError(f"kind must be 'sampled' or 'written', got {kind!r}")
        t = _validate_finite_float(at_ms, "at_ms")
        series = self._series_map.get((variable, kind))
        if series is None:
            return None
        idx = series.hold_index(t, include_not_applied=include_not_applied)
        if idx < 0:
            return None
        return series.values[idx]

    def availability_at(self, variable: str, at_ms: float) -> str | None:
        """Return the piecewise-constant effective I/O availability state of ``variable`` at ``at_ms``.

        Completely independent of ``series.last_ms``. Returns ``None`` if ``at_ms < 0``,
        ``recorded_to_ms`` is set and ``at_ms > recorded_to_ms``, ``at_ms`` falls inside
        a ``limits.availability_dropped`` eviction interval (including open-ended
        ``dropped_before_ms is None``), the sampled series has no recorded availability
        transitions, or ``at_ms`` precedes the first transition.
        """
        t = _validate_finite_float(at_ms, "at_ms")
        if t < 0.0:
            return None
        if self._recorded_to_ms is not None and t > self._recorded_to_ms:
            return None
        for gap in self._avail_gaps_by_var.get(variable, ()):
            if gap.count > 0 and t >= gap.from_ms and (gap.before_ms is None or t < gap.before_ms):
                return None
        series = self._series_map.get((variable, "sampled"))
        if (
            series is None
            or series.availability_times is None
            or series.availability_states is None
            or not series.availability_times
        ):
            return None
        if t < series.availability_times[0]:
            return None
        idx = bisect.bisect_right(series.availability_times, t) - 1
        return series.availability_states[idx] if idx >= 0 else None

    def window(
        self,
        *,
        from_ms: float | None = None,
        to_ms: float | None = None,
        around_failure: bool = False,
        before_ms: float = 200.0,
        after_ms: float = 100.0,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
        include_events: bool = True,
        include_can: bool = False,
        include_not_applied: bool = False,
        limit: int = 200,
    ) -> dict[str, Any]:
        """Slice series, optional ECU events, and optional CAN frames over a time window.

        Computes zero-order hold initial values at ``from_ms`` in O(log N) without crossing
        ``limits.dropped`` gaps, preserves 3-column dither ``base`` values, attaches any
        overlapping ``dropped_gaps`` per series, and respects ``not_applied_from`` unless
        ``include_not_applied=True``. ``limit`` caps points per series (and items for events
        and CAN frames), reported top-level as ``limit_per_series``, ``total_points``, and
        ``truncated``.
        """
        limit = _validate_non_negative_int(limit, "limit")
        fail_ms: float | None = None
        if around_failure:
            fail_ms = self.first_failure_ms
            if fail_ms is None:
                has_failed_step = any(s.get("status") == "failed" for s in self._steps)
                if has_failed_step:
                    raise TimelineError("failed step has no timestamp for around_failure=True")
                if self._scenario is not None and self._scenario.get("status") == "failed":
                    raise TimelineError("failed scenario has no timestamp for around_failure=True")
                raise TimelineError("timeline has no failed step for around_failure=True")
            before = _validate_non_negative_float(before_ms, "before_ms")
            after = _validate_non_negative_float(after_ms, "after_ms")
            start = max(0.0, fail_ms - before) if from_ms is None else _validate_finite_float(from_ms, "from_ms")
            end = (fail_ms + after) if to_ms is None else _validate_finite_float(to_ms, "to_ms")
        else:
            start = 0.0 if from_ms is None else _validate_finite_float(from_ms, "from_ms")
            end = self.end_ms if to_ms is None else _validate_finite_float(to_ms, "to_ms")

        if start > end:
            raise TimelineError(f"from_ms ({start}) must be <= to_ms ({end})")

        selected_vars = self._select_variables(variables=variables, participants=participants)
        part_filter = _normalize_filter(participants, "participants")

        series_entries: list[dict[str, Any]] = []
        total_points = 0
        any_truncated = False

        for var in selected_vars:
            for source in ("sampled", "written"):
                s = self._series_map.get((var.name, source))
                if s is None:
                    continue
                n = s.effective_len(include_not_applied=include_not_applied)
                lo = bisect.bisect_left(s.times, start, 0, n)
                hi = bisect.bisect_right(s.times, end, 0, n)
                hold_idx = s.hold_index(start, include_not_applied=include_not_applied)

                initial_entry = (
                    s.point_dict(hold_idx, include_applied_flag=include_not_applied)
                    if hold_idx >= 0
                    else None
                )
                count_in_window = hi - lo
                total_points += count_in_window
                capped_hi = min(hi, lo + limit)
                s_truncated = count_in_window > limit
                if s_truncated:
                    any_truncated = True

                pts = [
                    s.point_dict(i, include_applied_flag=include_not_applied)
                    for i in range(lo, capped_hi)
                ]

                not_applied_omitted = 0
                if not include_not_applied and s.not_applied_from is not None and s.applied_len < len(s.times):
                    na_lo = bisect.bisect_left(s.times, start, s.applied_len, len(s.times))
                    na_hi = bisect.bisect_right(s.times, end, s.applied_len, len(s.times))
                    not_applied_omitted = na_hi - na_lo

                win_entry: dict[str, Any] = {
                    "variable": var.name,
                    "participant": var.participant,
                    "type": var.type,
                    "unit": var.unit,
                    "source": source,
                    "encoding": s.encoding,
                    "has_base": s.bases is not None,
                    "initial": initial_entry,
                    "points": pts,
                    "total": count_in_window,
                    "limit": limit,
                    "truncated": s_truncated,
                    "not_applied_from": s.not_applied_from,
                    "not_applied_omitted": not_applied_omitted,
                    "dropped_gaps": s.overlapping_gaps(start, end),
                }
                if s.unobserved_gaps:
                    win_entry["gaps"] = s.overlapping_unobserved_gaps(start, end)
                if s.availability_times is not None and s.availability_states is not None:
                    av_lo = bisect.bisect_left(s.availability_times, start)
                    av_hi = bisect.bisect_right(s.availability_times, end)
                    av_count = av_hi - av_lo
                    av_capped_hi = min(av_hi, av_lo + limit)
                    av_trunc = av_count > limit
                    if av_trunc:
                        any_truncated = True
                    win_entry["initial_availability"] = self.availability_at(var.name, start)
                    win_entry["availability"] = [
                        {"at_ms": s.availability_times[i], "state": s.availability_states[i]}
                        for i in range(av_lo, av_capped_hi)
                    ]
                    win_entry["availability_total"] = av_count
                    win_entry["availability_truncated"] = av_trunc
                    win_entry["availability_dropped_gaps"] = [
                        g.to_dict() for g in s.availability_dropped_gaps if g.overlaps(start, end)
                    ]
                series_entries.append(win_entry)

        events_block: dict[str, Any] | None = None
        if include_events:
            matched_ev = [
                dict(ev)
                for ev in self._events
                if start <= ev["at_ms"] <= end
                and (part_filter is None or ev["participant"] in part_filter)
            ]
            ev_truncated = len(matched_ev) > limit
            if ev_truncated:
                any_truncated = True
            events_block = {
                "recording": self._events_recording,
                "items": matched_ev[:limit],
                "total": len(matched_ev),
                "limit": limit,
                "truncated": ev_truncated,
            }

        can_block: dict[str, Any] | None = None
        if include_can:
            reader = self._get_can_log_reader()
            if reader is not None:
                try:
                    can_res = reader.query(from_ms=start, to_ms=end, limit=limit)
                    can_truncated = bool(can_res["has_more"])
                    if can_truncated:
                        any_truncated = True
                        # O(chunks) exact count via single-bucket header aggregation (decodes <= 2 boundary chunks).
                        bk = reader.buckets(from_ms=start, to_ms=end, bucket_count=1, exact=False)
                        if bk["complete"]:
                            can_total: int | None = int(bk["buckets"][0]["count"]) if bk["buckets"] else 0
                        else:
                            can_total = None
                    else:
                        can_total = len(can_res["items"])
                except CanLogError as exc:
                    raise TimelineError(str(exc)) from exc
                can_block = {
                    "items": can_res["items"],
                    "total": can_total,
                    "limit": limit,
                    "truncated": can_truncated,
                    "source": "can_log",
                    "requested_evicted": bool(can_res["requested_evicted"]),
                }
            else:
                matched_can = [
                    fr
                    for fr in self._can_frames
                    if start <= fr["at_ms"] <= end
                ]
                can_truncated = len(matched_can) > limit
                if can_truncated:
                    any_truncated = True
                can_block = {
                    "items": [_copy_can_frame(fr) for fr in matched_can[:limit]],
                    "total": len(matched_can),
                    "limit": limit,
                    "truncated": can_truncated,
                    "source": "inline_preview",
                }

        matched_faults = [
            _copy_fault(f)
            for f in self._faults
            if _fault_overlaps_window(f, start, end)
            and (part_filter is None or f["participant"] in part_filter)
        ]
        faults_truncated = len(matched_faults) > limit
        if faults_truncated:
            any_truncated = True
        faults_block = {
            "items": matched_faults[:limit],
            "total": len(matched_faults),
            "limit": limit,
            "truncated": faults_truncated,
        }

        return {
            "from_ms": start,
            "to_ms": end,
            "around_failure": around_failure,
            "failure_ms": fail_ms if around_failure else None,
            "series": series_entries,
            "events": events_block,
            "can_frames": can_block,
            "faults": faults_block,
            "total_points": total_points,
            "limit_per_series": limit,
            "truncated": any_truncated,
        }

    def stats(
        self,
        *,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """Compute per-variable statistics (min/max for numeric types, change counts, and last change time)."""
        start = None if from_ms is None else _validate_finite_float(from_ms, "from_ms")
        end = None if to_ms is None else _validate_finite_float(to_ms, "to_ms")
        if start is not None and end is not None and start > end:
            raise TimelineError(f"from_ms ({start}) must be <= to_ms ({end})")
        eff_limit = None if limit is None else _validate_non_negative_int(limit, "limit")

        selected = self._select_variables(variables=variables, participants=participants)
        total = len(selected)
        subset = selected if eff_limit is None else selected[:eff_limit]
        items = [
            _compute_series_stats(
                v,
                self._primary_series(v.name),
                self._series_map.get((v.name, "written")),
                from_ms=start,
                to_ms=end,
            )
            for v in subset
        ]
        return {
            "from_ms": start,
            "to_ms": end,
            "recorded_to_ms": self._recorded_to_ms,
            "items": items,
            "total": total,
            "limit": eff_limit,
            "truncated": eff_limit is not None and total > eff_limit,
        }

    def events(
        self,
        *,
        participant: Union[str, Sequence[str], None] = None,
        level: Union[str, Sequence[str], None] = None,
        contains: str | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Filter structured ECU events by participant, level, substring, and virtual-time range."""
        limit = _validate_non_negative_int(limit, "limit")
        start = None if from_ms is None else _validate_finite_float(from_ms, "from_ms")
        end = None if to_ms is None else _validate_finite_float(to_ms, "to_ms")
        if start is not None and end is not None and start > end:
            raise TimelineError(f"from_ms ({start}) must be <= to_ms ({end})")

        part_filter = _normalize_filter(participant, "participant")
        level_filter_raw = _normalize_filter(level, "level")
        level_filter = {lv.lower() for lv in level_filter_raw} if level_filter_raw is not None else None
        needle = contains.lower() if isinstance(contains, str) and contains else None

        matched: list[dict[str, Any]] = []
        for ev in self._events:
            t_val = ev["at_ms"]
            if start is not None and t_val < start:
                continue
            if end is not None and t_val > end:
                continue
            if part_filter is not None and ev["participant"] not in part_filter:
                continue
            if level_filter is not None and ev["level"].lower() not in level_filter:
                continue
            if needle is not None and needle not in ev["text"].lower():
                continue
            matched.append(dict(ev))

        total = len(matched)
        return {
            "recording": self._events_recording,
            "items": matched[:limit],
            "total": total,
            "limit": limit,
            "truncated": total > limit,
        }

    def _inline_can_summary(self) -> dict[str, Any]:
        net_order: list[str] = []
        net_counts: dict[str, int] = {}
        min_ms: float | None = None
        max_ms: float | None = None
        for fr in self._can_frames:
            net = fr["network"]
            if net not in net_counts:
                net_order.append(net)
                net_counts[net] = 0
            net_counts[net] += 1
            t_ms = fr["at_ms"]
            min_ms = t_ms if min_ms is None else min(min_ms, t_ms)
            max_ms = t_ms if max_ms is None else max(max_ms, t_ms)

        drop_by_net: dict[str, Mapping[str, Any]] = {}
        extra_dropped = 0
        extra_untimed = 0
        for d in self._limits.get("can_dropped") or []:
            if not isinstance(d, Mapping):
                continue
            if isinstance(d.get("network"), str):
                net = d["network"]
                if net not in net_counts:
                    net_order.append(net)
                    net_counts[net] = 0
                drop_by_net[net] = d
            else:
                if _is_strict_int(d.get("dropped")) and d["dropped"] > 0:
                    extra_dropped += d["dropped"]
                if _is_strict_int(d.get("untimed_dropped")) and d["untimed_dropped"] > 0:
                    extra_untimed += d["untimed_dropped"]

        networks_out: list[dict[str, Any]] = []
        total_dropped = extra_dropped
        total_untimed = extra_untimed
        for net in net_order:
            d = drop_by_net.get(net, {})
            drp = d.get("dropped", 0) if _is_strict_int(d.get("dropped")) else 0
            unt = d.get("untimed_dropped", 0) if _is_strict_int(d.get("untimed_dropped")) else 0
            df_ms = float(d["dropped_from_ms"]) if _is_finite_number(d.get("dropped_from_ms")) else None
            db_ms = float(d["dropped_before_ms"]) if _is_finite_number(d.get("dropped_before_ms")) else None
            total_dropped += drp
            total_untimed += unt
            networks_out.append({
                "name": net,
                "total_frames": net_counts[net] + drp,
                "dropped_frames": drp,
                "untimed_dropped": unt,
                "dropped_from_ns": int(round(df_ms * 1_000_000)) if df_ms is not None else None,
                "dropped_before_ns": int(round(db_ms * 1_000_000)) if db_ms is not None else None,
                "dropped_from_ms": df_ms,
                "dropped_before_ms": db_ms,
            })

        retained = len(self._can_frames)
        has_can_key = self._has_can_key
        oldest_ns = int(round(min_ms * 1_000_000)) if min_ms is not None else None
        latest_ns = int(round(max_ms * 1_000_000)) if max_ms is not None else None
        return {
            "format": self._can_log.get("format") if isinstance(self._can_log, Mapping) else None,
            "retention": {
                "available": has_can_key,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": (
                    self._can_log.get("max_bytes", 0)
                    if isinstance(self._can_log, Mapping) and _is_strict_int(self._can_log.get("max_bytes"))
                    else 0
                ),
                "retained_bytes": 0,
                "chunk_count": 0,
                "total_frames": retained + total_dropped,
                "retained_frames": retained,
                "dropped_frames": total_dropped,
                "untimed_dropped": total_untimed,
                "oldest_seq": 1 if retained > 0 else 0,
                "latest_seq": retained,
                "oldest_at_ns": oldest_ns,
                "latest_at_ns": latest_ns,
                "oldest_ms": min_ms,
                "latest_ms": max_ms,
            },
            "networks": networks_out,
        }

    def can_summary(self) -> dict[str, Any]:
        """Return CAN retention metadata and per-network frame/drop counters.

        Uses the sibling ``.canlog`` binary file when present; otherwise summarizes
        the inline ``can_frames`` and ``limits.can_dropped`` from ``timeline.json``.
        """
        reader = self._get_can_log_reader()
        if reader is not None:
            try:
                return reader.summary()
            except CanLogError as exc:
                raise TimelineError(str(exc)) from exc
        return self._inline_can_summary()

    def can_latest(self, *, max_keys: int = 4096) -> dict[str, Any]:
        """Return per-``(network, extended, id)`` latest-value summary across the CAN recording.

        Uses the sibling ``.canlog`` binary file when present; otherwise aggregates
        inline ``can_frames`` from ``timeline.json``.
        """
        if not _is_strict_int(max_keys) or max_keys < 1:
            raise TimelineError(f"max_keys must be a positive integer, got {max_keys!r}")
        reader = self._get_can_log_reader()
        if reader is not None:
            try:
                return reader.latest(max_keys=max_keys)
            except CanLogError as exc:
                raise TimelineError(str(exc)) from exc

        retention = self._inline_can_summary()["retention"]
        by_key: dict[tuple[str, bool, int], list[Any]] = {}
        overflow = 0
        for idx, fr in enumerate(self._can_frames):
            seq = idx + 1
            key = (fr["network"], bool(fr["extended"]), int(fr["id"]))
            t_ms = fr["at_ms"]
            finite_at_ms = float(t_ms) if _is_finite_number(t_ms) else None
            existing = by_key.get(key)
            if existing is None:
                if len(by_key) >= max_keys:
                    overflow += 1
                    continue
                by_key[key] = [seq, fr, None, None, 1, None, finite_at_ms]
            else:
                existing[2] = existing[1]["data"]
                existing[3] = int(existing[1]["dlc"])
                existing[0] = seq
                existing[1] = fr
                existing[4] += 1
                if finite_at_ms is not None:
                    if existing[6] is not None:
                        existing[5] = finite_at_ms - existing[6]
                    existing[6] = finite_at_ms

        entries_out: list[dict[str, Any]] = []
        for seq, fr, prev_data, prev_dlc, count, last_interval_ms, last_at_ms in by_key.values():
            item = _copy_can_frame(fr)
            item["seq"] = seq
            item["at_ns"] = int(round(fr["at_ms"] * 1_000_000)) if _is_finite_number(fr["at_ms"]) else None
            entries_out.append({
                "latest": item,
                "prev_data": None if prev_data is None else str(prev_data).upper(),
                "prev_dlc": prev_dlc,
                "count": count,
                "last_interval_ms": last_interval_ms,
                "last_at_ms": last_at_ms,
            })
        return {
            "retention": retention,
            "entries": entries_out,
            "overflow": overflow,
        }

    def can_buckets(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: int | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
        sa: int | None = None,
        sas: Sequence[int] | None = None,
        da: int | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        bucket_count: int = 120,
        scan_limit_chunks: int | None = None,
        after_seq: int | None = None,
        exact: bool = False,
    ) -> dict[str, Any]:
        """Compute time-bucket CAN frame density across ``[from_ms, to_ms]`` / ``[from_ns, to_ns]``.

        Uses the sibling ``.canlog`` binary file when present; otherwise aggregates
        inline ``can_frames`` from ``timeline.json``.
        """
        if not _is_strict_int(bucket_count) or bucket_count < 1 or bucket_count > 500:
            raise TimelineError(f"bucket_count must be an integer in 1..500, got {bucket_count!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise TimelineError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if scan_limit_chunks is not None and (not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0):
            raise TimelineError(f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}")
        if not isinstance(exact, bool):
            raise TimelineError(f"exact must be a bool, got {exact!r}")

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
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            error_cls=TimelineError,
        )

        reader = self._get_can_log_reader()
        if reader is not None:
            try:
                return reader.buckets(
                    bucket_count=bucket_count,
                    scan_limit_chunks=scan_limit_chunks,
                    after_seq=after_seq,
                    exact=exact,
                    _normalized=norm,
                )
            except CanLogError as exc:
                raise TimelineError(str(exc)) from exc

        summary = self._inline_can_summary()
        retention = summary["retention"]
        oldest_ns = retention["oldest_at_ns"]
        latest_ns = retention["latest_at_ns"]
        range_from_ns = norm.from_ns if norm.from_ns is not None else (oldest_ns if oldest_ns is not None else 0)
        range_to_ns = norm.to_ns if norm.to_ns is not None else (latest_ns if latest_ns is not None else range_from_ns)
        if (
            retention["retained_frames"] == 0
            or oldest_ns is None
            or latest_ns is None
            or range_from_ns > range_to_ns
        ):
            return {
                "retention": retention,
                "from_ns": range_from_ns,
                "to_ns": range_to_ns,
                "from_ms": range_from_ns / _NS_PER_MS,
                "to_ms": range_to_ns / _NS_PER_MS,
                "buckets": [],
                "approximate": False,
                "complete": True,
                "cursor_seq": None,
            }

        span = range_to_ns - range_from_ns
        counts = [0] * bucket_count
        first_seqs = [0] * bucket_count
        last_seqs = [0] * bucket_count

        if not norm.impossible:
            for idx, fr in enumerate(self._can_frames):
                seq = idx + 1
                if after_seq is not None and seq <= after_seq:
                    continue
                at_ns = int(round(fr["at_ms"] * _NS_PER_MS))
                if at_ns < range_from_ns or at_ns > range_to_ns:
                    continue
                if norm.networks is not None and fr["network"] not in norm.networks:
                    continue
                if norm.can_ids is not None and fr["id"] not in norm.can_ids:
                    continue
                if norm.can_id_prefix is not None and not match_can_id_prefix(
                    fr["id"], fr["extended"], norm.can_id_prefix
                ):
                    continue
                if norm.extended is not None and fr["extended"] is not norm.extended:
                    continue
                if norm.rtr is not None and fr["rtr"] is not norm.rtr:
                    continue
                if norm.fd is not None and fr["fd"] is not norm.fd:
                    continue
                if norm.need_j1939:
                    j = fr["j1939"]
                    if j is None:
                        continue
                    if norm.pgns is not None and j["pgn"] not in norm.pgns:
                        continue
                    if norm.pgn_prefix is not None and not match_j1939_pgn_prefix(j["pgn"], norm.pgn_prefix):
                        continue
                    if norm.sas is not None and j["sa"] not in norm.sas:
                        continue
                    if norm.das is not None and (j["da"] is None or j["da"] not in norm.das):
                        continue
                    if norm.da_kind is not None and j["da_kind"] != norm.da_kind:
                        continue
                if span == 0 or at_ns <= range_from_ns:
                    b = 0
                elif at_ns >= range_to_ns:
                    b = bucket_count - 1
                else:
                    b = min(bucket_count - 1, ((at_ns - range_from_ns) * bucket_count) // span)
                counts[b] += 1
                if first_seqs[b] == 0:
                    first_seqs[b] = seq
                last_seqs[b] = seq

        bucket_list: list[dict[str, Any]] = []
        for b in range(bucket_count):
            b_from = range_from_ns + (span * b) // bucket_count
            b_to = range_to_ns if b + 1 == bucket_count else range_from_ns + (span * (b + 1)) // bucket_count
            bucket_list.append({
                "from_ns": b_from,
                "to_ns": b_to,
                "from_ms": b_from / _NS_PER_MS,
                "to_ms": b_to / _NS_PER_MS,
                "count": counts[b],
                "first_seq": first_seqs[b],
                "last_seq": last_seqs[b],
            })

        return {
            "retention": retention,
            "from_ns": range_from_ns,
            "to_ns": range_to_ns,
            "from_ms": range_from_ns / _NS_PER_MS,
            "to_ms": range_to_ns / _NS_PER_MS,
            "buckets": bucket_list,
            "approximate": False,
            "complete": True,
            "cursor_seq": None,
        }

    def can_j1939_messages(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
        sa: int | None = None,
        sas: Sequence[int] | None = None,
        da: int | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        transport: str | None = None,
        transports: Sequence[str] | None = None,
        status: str | None = None,
        statuses: Sequence[str] | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: Literal["forward", "backward"] = "forward",
        after_at_ns: int | None = None,
        after_seq: int | None = None,
        before_at_ns: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
    ) -> dict[str, Any]:
        """Reconstruct and query 1-message=1-row J1939 messages from the sibling ``.canlog`` file."""
        reader = self._get_can_log_reader()
        if reader is None:
            raise TimelineError(
                "J1939 message reconstruction requires a binary .canlog sidecar "
                "(not supported on inline-only timelines)"
            )
        try:
            return reader.j1939_messages(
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
                from_ms=from_ms,
                to_ms=to_ms,
                from_ns=from_ns,
                to_ns=to_ns,
                direction=direction,
                after_at_ns=after_at_ns,
                after_seq=after_seq,
                before_at_ns=before_at_ns,
                before_seq=before_seq,
                limit=limit,
                scan_limit_chunks=scan_limit_chunks,
            )
        except CanLogError as exc:
            raise TimelineError(str(exc)) from exc

    def can_j1939_message_detail(self, first_seq: int) -> dict[str, Any]:
        """Return full reconstructed J1939 message + chronological constituent frames from ``.canlog``."""
        reader = self._get_can_log_reader()
        if reader is None:
            raise TimelineError(
                "J1939 message reconstruction requires a binary .canlog sidecar "
                "(not supported on inline-only timelines)"
            )
        try:
            return reader.j1939_message_detail(first_seq)
        except CanLogError as exc:
            raise TimelineError(str(exc)) from exc

    def can_frames(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: int | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
        sa: int | None = None,
        sas: Sequence[int] | None = None,
        da: int | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        after_seq: int | None = None,
        before_seq: int | None = None,
        direction: Literal["forward", "backward"] = "forward",
        scan_limit_chunks: int | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Filter recorded CAN frames by network, CAN ID, flags, J1939 fields, time range, and cursor.

        Accepts both singular and plural filter kwargs (``network``/``networks``, ``can_id``/``can_ids``,
        ``pgn``/``pgns``, ``sa``/``sas``, ``da``/``das``) and ``from_ms``/``to_ms`` or ``from_ns``/``to_ns``.
        Automatically delegates to the sibling ``.canlog`` binary reader when present,
        falling back to inline ``can_frames`` from ``timeline.json`` otherwise.
        """
        limit = _validate_non_negative_int(limit, "limit")
        if direction not in ("forward", "backward"):
            raise TimelineError(f"direction must be 'forward' or 'backward', got {direction!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise TimelineError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if before_seq is not None and (not _is_strict_int(before_seq) or before_seq < 1):
            raise TimelineError(f"before_seq must be a positive integer, got {before_seq!r}")
        if scan_limit_chunks is not None and (not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0):
            raise TimelineError(f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}")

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
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            error_cls=TimelineError,
        )

        reader = self._get_can_log_reader()
        if reader is not None:
            try:
                res = reader.query(
                    direction=direction,
                    after_seq=after_seq,
                    before_seq=before_seq,
                    limit=limit,
                    scan_limit_chunks=scan_limit_chunks,
                    _normalized=norm,
                )
            except CanLogError as exc:
                raise TimelineError(str(exc)) from exc
            res["limit"] = limit
            res["truncated"] = bool(res["has_more"])
            res["total"] = (
                len(res["items"])
                if not res["has_more"] and after_seq is None and before_seq is None
                else None
            )
            return res

        summary = self._inline_can_summary()
        retention = summary["retention"]
        known_nets = [n["name"] for n in summary["networks"]]

        req_min_seq = (after_seq + 1) if after_seq is not None else 1
        req_max_seq = (before_seq - 1) if before_seq is not None else None
        impossible = norm.impossible or (req_max_seq is not None and req_min_seq > req_max_seq)
        if norm.networks is not None and not (norm.networks & set(known_nets)):
            impossible = True

        if impossible:
            return {
                "retention": retention,
                "networks": known_nets,
                "items": [],
                "total": 0,
                "limit": limit,
                "truncated": False,
                "has_more": False,
                "scan_limited": False,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": False,
            }

        requested_evicted = False
        if retention["dropped_frames"] > 0:
            if retention["retained_frames"] == 0:
                if (
                    (after_seq is not None and after_seq < retention["total_frames"])
                    or before_seq is not None
                    or norm.from_ns is not None
                ):
                    requested_evicted = True
            else:
                oldest_ns = retention["oldest_at_ns"]
                if norm.from_ns is not None and oldest_ns is not None and norm.from_ns < oldest_ns:
                    requested_evicted = True

        matched_refs: list[tuple[int, int, dict[str, Any]]] = []
        for idx, fr in enumerate(self._can_frames):
            seq = idx + 1
            if after_seq is not None and seq <= after_seq:
                continue
            if before_seq is not None and seq >= before_seq:
                continue
            at_ns = int(round(fr["at_ms"] * _NS_PER_MS))
            if norm.from_ns is not None and at_ns < norm.from_ns:
                continue
            if norm.to_ns is not None and at_ns > norm.to_ns:
                continue
            if norm.networks is not None and fr["network"] not in norm.networks:
                continue
            if norm.can_ids is not None and fr["id"] not in norm.can_ids:
                continue
            if norm.can_id_prefix is not None and not match_can_id_prefix(
                fr["id"], fr["extended"], norm.can_id_prefix
            ):
                continue
            if norm.extended is not None and fr["extended"] is not norm.extended:
                continue
            if norm.rtr is not None and fr["rtr"] is not norm.rtr:
                continue
            if norm.fd is not None and fr["fd"] is not norm.fd:
                continue
            if norm.need_j1939:
                j = fr["j1939"]
                if j is None:
                    continue
                if norm.pgns is not None and j["pgn"] not in norm.pgns:
                    continue
                if norm.pgn_prefix is not None and not match_j1939_pgn_prefix(j["pgn"], norm.pgn_prefix):
                    continue
                if norm.sas is not None and j["sa"] not in norm.sas:
                    continue
                if norm.das is not None and (j["da"] is None or j["da"] not in norm.das):
                    continue
                if norm.da_kind is not None and j["da_kind"] != norm.da_kind:
                    continue
            matched_refs.append((seq, at_ns, fr))

        total = len(matched_refs)
        has_more = total > limit
        if direction == "backward":
            selected_refs = matched_refs[-limit:] if limit > 0 else []
        else:
            selected_refs = matched_refs[:limit]
        items: list[dict[str, Any]] = []
        for seq, at_ns, fr in selected_refs:
            item = _copy_can_frame(fr)
            item["seq"] = seq
            item["at_ns"] = at_ns
            items.append(item)
        if direction == "backward":
            cursor_seq = items[0]["seq"] if (has_more and limit > 0 and items) else None
        else:
            cursor_seq = items[-1]["seq"] if (has_more and limit > 0 and items) else None
        return {
            "retention": retention,
            "networks": known_nets,
            "items": items,
            "total": total,
            "limit": limit,
            "truncated": has_more,
            "has_more": has_more,
            "scan_limited": False,
            "cursor_seq": cursor_seq,
            "scanned_chunks": 0,
            "skipped_chunks": 0,
            "total_chunks_in_range": 0,
            "requested_evicted": requested_evicted,
        }

    def _diff_with_reasons(
        self,
        other: Timeline,
        *,
        atol: float = 1e-9,
        rtol: float = 0.0,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
        exclude_wall_clock: bool = True,
        max_variables: int = 50,
        max_events: int = 20,
        max_can: int = 20,
        max_faults: int = 20,
    ) -> tuple[dict[str, Any], _DiffReasons]:
        if not isinstance(other, Timeline):
            raise TimelineError(f"other must be a Timeline instance, got {type(other).__name__}")
        return _diff_timeline_pair_with_reasons(
            self,
            other,
            error_cls=TimelineError,
            is_wall_clock=is_wall_clock_variable,
            normalize_filter=_normalize_filter,
            atol=_validate_non_negative_float(atol, "atol"),
            rtol=_validate_non_negative_float(rtol, "rtol"),
            variables=variables,
            participants=participants,
            exclude_wall_clock=exclude_wall_clock,
            max_variables=_validate_non_negative_int(max_variables, "max_variables"),
            max_events=_validate_non_negative_int(max_events, "max_events"),
            max_can=_validate_non_negative_int(max_can, "max_can"),
            max_faults=_validate_non_negative_int(max_faults, "max_faults"),
        )

    def diff(
        self,
        other: Timeline,
        *,
        atol: float = 1e-9,
        rtol: float = 0.0,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
        exclude_wall_clock: bool = True,
        max_variables: int = 50,
        max_events: int = 20,
        max_can: int = 20,
        max_faults: int = 20,
    ) -> dict[str, Any]:
        """Compare this timeline (before) with ``other`` (after) over their common virtual-time range.

        Compares each ``(variable, source)`` series independently (``sampled`` and ``written``
        are never merged or cross-compared) on the union of timestamps, ``sampled.last_ms``
        horizons, and dropped-gap boundaries in ``[0, min(end_a, end_b)]`` using gap-aware
        zero-order hold and ``atol``/``rtol``. Also compares scenario out-of-step failures
        (``scenario_failure_diff``) and recorded step verdict evidence (``condition_diffs``,
        ``write_diffs``, ``failure.write``, and ``can_evidence_diff``) regardless of
        variable/participant filters. Delegates CAN comparison to zero-dict
        ``diff_can_logs()`` when sibling ``.canlog`` files exist and includes ``faults[]`` diffs.
        """
        result, _ = self._diff_with_reasons(
            other,
            atol=atol,
            rtol=rtol,
            variables=variables,
            participants=participants,
            exclude_wall_clock=exclude_wall_clock,
            max_variables=max_variables,
            max_events=max_events,
            max_can=max_can,
            max_faults=max_faults,
        )
        return result


def _diff_timelines_with_reasons(
    before: Union[Timeline, _PathLike, Mapping[str, Any]],
    after: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    atol: float = 1e-9,
    rtol: float = 0.0,
    variables: Union[str, Sequence[str], None] = None,
    participants: Union[str, Sequence[str], None] = None,
    exclude_wall_clock: bool = True,
    max_variables: int = 50,
    max_events: int = 20,
    max_can: int = 20,
    max_faults: int = 20,
) -> tuple[dict[str, Any], _DiffReasons]:
    return _diff_timelines_impl_with_reasons(
        before,
        after,
        timeline_cls=Timeline,
        error_cls=TimelineError,
        atol=atol,
        rtol=rtol,
        variables=variables,
        participants=participants,
        exclude_wall_clock=exclude_wall_clock,
        max_variables=max_variables,
        max_events=max_events,
        max_can=max_can,
        max_faults=max_faults,
    )


def diff_timelines(
    before: Union[Timeline, _PathLike, Mapping[str, Any]],
    after: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    atol: float = 1e-9,
    rtol: float = 0.0,
    variables: Union[str, Sequence[str], None] = None,
    participants: Union[str, Sequence[str], None] = None,
    exclude_wall_clock: bool = True,
    max_variables: int = 50,
    max_events: int = 20,
    max_can: int = 20,
    max_faults: int = 20,
) -> dict[str, Any]:
    """Compare two timelines (each a ``Timeline``, file path, or parsed dict) via ``Timeline.diff``."""
    result, _ = _diff_timelines_with_reasons(
        before,
        after,
        atol=atol,
        rtol=rtol,
        variables=variables,
        participants=participants,
        exclude_wall_clock=exclude_wall_clock,
        max_variables=max_variables,
        max_events=max_events,
        max_can=max_can,
        max_faults=max_faults,
    )
    return result
