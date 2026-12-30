# SPDX-License-Identifier: MIT
"""Standard-library-only timeline diff engine (internal helper for ``timeline.py``).

Compares two ``Timeline`` instances over their common virtual-time range without
copying or re-parsing timeline payloads, delegating sibling ``.canlog`` diffs to
``can_log.diff_can_logs()`` while remaining ``python -S`` safe.
"""
from __future__ import annotations

import bisect
from collections import Counter
import dataclasses
import math
import os
from typing import TYPE_CHECKING, Any, Callable, Mapping, Sequence, Union

from .can_log import (
    CanLogError,
    _format_can_id_hex,
    _ms_to_ns,
    _reader_evicted_in_range,
    diff_can_logs,
)

if TYPE_CHECKING:
    from .timeline import Timeline

_PathLike = Union[str, os.PathLike[str]]


_MAX_SAFE_INT: int = (1 << 53) - 1


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    if _is_strict_int(value):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _values_close_exact(
    a: int | float,
    b: int | float,
    *,
    atol: float,
    rtol: float,
) -> tuple[bool, float | None, bool]:
    """Exact arbitrary-precision comparison when an integer operand exceeds IEEE-754 safe-int range."""
    if a == b:
        return True, 0.0, False
    from fractions import Fraction

    fa = Fraction(a)
    fb = Fraction(b)
    diff = abs(fb - fa)
    try:
        diff_f: float | None = float(diff)
    except OverflowError:
        diff_f = None
        overflowed = True
    else:
        if not math.isfinite(diff_f):
            diff_f = None
            overflowed = True
        else:
            overflowed = False
    if (math.isinf(atol) and atol > 0.0) or (math.isinf(rtol) and rtol > 0.0):
        return True, diff_f, overflowed
    tol = Fraction(atol)
    if rtol > 0.0:
        max_mag = abs(fa) if abs(fa) >= abs(fb) else abs(fb)
        tol += Fraction(rtol) * max_mag
    return diff <= tol, diff_f, overflowed


def _float_values_close(a: float, b: float, *, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
    diff = abs(b - a)
    if math.isfinite(diff):
        max_mag = abs(a) if abs(a) >= abs(b) else abs(b)
        tol = atol + rtol * max_mag
        is_close = True if math.isinf(tol) else diff <= tol
        return is_close, diff, False
    # Subtraction overflowed (e.g. 1e308 vs -1e308): halve both sides to stay finite.
    half_diff = abs((b * 0.5) - (a * 0.5))
    half_max = max(abs(a * 0.5), abs(b * 0.5))
    half_tol = (atol * 0.5) + rtol * half_max
    is_close = True if math.isinf(half_tol) else half_diff <= half_tol
    return is_close, None, True


def _values_close(a: Any, b: Any, *, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
    """Compare two values with ``atol``/``rtol`` without IEEE-754 overflow or large-int precision loss.

    Finite floats and safe integers (``-(2**53 - 1) .. (2**53 - 1)``) share the standard
    IEEE-754 float64 comparison path for representation invariance and TypeScript parity.
    Only comparisons involving an integer with ``abs(n) > 2**53 - 1`` use exact arithmetic.

    Returns ``(is_close, abs_diff_or_none, overflowed)`` where ``abs_diff_or_none`` is
    always a finite ``float`` or ``None`` (never ``inf`` or ``nan``).
    """
    if a is None and b is None:
        return True, None, False
    if a is None or b is None:
        return False, None, False
    ta = type(a)
    tb = type(b)
    if ta is bool or tb is bool:
        return (ta is tb and a == b), None, False
    if ta is float and tb is float:
        if not (math.isfinite(a) and math.isfinite(b)):
            return bool(a == b), None, False
        return _float_values_close(a, b, atol=atol, rtol=rtol)
    if ta is int and tb is int:
        if -_MAX_SAFE_INT <= a <= _MAX_SAFE_INT and -_MAX_SAFE_INT <= b <= _MAX_SAFE_INT:
            return _float_values_close(float(a), float(b), atol=atol, rtol=rtol)
        return _values_close_exact(a, b, atol=atol, rtol=rtol)
    if ta is int and tb is float:
        if not math.isfinite(b):
            return False, None, False
        if -_MAX_SAFE_INT <= a <= _MAX_SAFE_INT:
            return _float_values_close(float(a), b, atol=atol, rtol=rtol)
        return _values_close_exact(a, b, atol=atol, rtol=rtol)
    if ta is float and tb is int:
        if not math.isfinite(a):
            return False, None, False
        if -_MAX_SAFE_INT <= b <= _MAX_SAFE_INT:
            return _float_values_close(a, float(b), atol=atol, rtol=rtol)
        return _values_close_exact(a, b, atol=atol, rtol=rtol)
    if _is_finite_number(a) and _is_finite_number(b):
        if (_is_strict_int(a) and abs(a) > _MAX_SAFE_INT) or (_is_strict_int(b) and abs(b) > _MAX_SAFE_INT):
            na: int | float = int(a) if _is_strict_int(a) else float(a)
            nb: int | float = int(b) if _is_strict_int(b) else float(b)
            return _values_close_exact(na, nb, atol=atol, rtol=rtol)
        return _float_values_close(float(a), float(b), atol=atol, rtol=rtol)
    return bool(a == b), None, False


def _copy_fault(fault: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(fault)
    dc = out.get("drop_counts")
    if isinstance(dc, Mapping):
        out["drop_counts"] = dict(dc)
    return out


def _fault_overlaps_window(fault: Mapping[str, Any], start_ms: float, end_ms: float) -> bool:
    """Return True if a fault's effective (or requested when unapplied) interval overlaps closed ``[start_ms, end_ms]``."""
    if fault["applied"]:
        f_start: float = fault["effective_start_ms"]
        f_end: float | None = fault["effective_end_ms"]
    else:
        f_start = fault["requested_start_ms"]
        f_end = fault["requested_end_ms"]
    if f_end is None:
        return f_start <= end_ms
    if f_start == f_end:
        return start_ms <= f_start <= end_ms
    return f_start <= end_ms and f_end > start_ms


def _fault_diff_key(fault: Mapping[str, Any]) -> tuple[Any, ...]:
    dc = fault["drop_counts"]
    return (
        fault["placement"],
        fault["network"],
        fault["participant"],
        fault["controller"],
        fault["direction"],
        fault["requested_start_ms"],
        fault["requested_end_ms"],
        fault["effective_start_ms"],
        fault["effective_end_ms"],
        fault["end_reason"],
        dc["tx_canceled"],
        dc["rx_suppressed"],
        fault["matched_controllers"],
    )


def _fault_sort_key(fault: Mapping[str, Any]) -> tuple[Any, ...]:
    start = fault["effective_start_ms"] if fault["effective_start_ms"] is not None else fault["requested_start_ms"]
    return (
        start,
        fault["requested_start_ms"],
        fault["index"],
        fault["placement"],
        fault["network"],
        fault["participant"],
    )


def _diff_fault_lists(
    faults_a: Sequence[Mapping[str, Any]],
    faults_b: Sequence[Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Compare two normalized fault lists, skipping ``network_kind`` diffs only when one side is v2 ``None``."""
    groups_a: dict[tuple[Any, ...], list[Mapping[str, Any]]] = {}
    groups_b: dict[tuple[Any, ...], list[Mapping[str, Any]]] = {}
    for f in faults_a:
        groups_a.setdefault(_fault_diff_key(f), []).append(f)
    for f in faults_b:
        groups_b.setdefault(_fault_diff_key(f), []).append(f)

    only_before: list[dict[str, Any]] = []
    only_after: list[dict[str, Any]] = []
    for base_key in set(groups_a) | set(groups_b):
        ga = groups_a.get(base_key, [])
        gb = groups_b.get(base_key, [])
        if not gb:
            only_before.extend(_copy_fault(f) for f in ga)
            continue
        if not ga:
            only_after.extend(_copy_fault(f) for f in gb)
            continue

        # Step 1: exact network_kind matches (including None == None).
        by_kind_a: dict[str | None, list[Mapping[str, Any]]] = {}
        by_kind_b: dict[str | None, list[Mapping[str, Any]]] = {}
        for f in ga:
            by_kind_a.setdefault(f.get("network_kind"), []).append(f)
        for f in gb:
            by_kind_b.setdefault(f.get("network_kind"), []).append(f)

        rem_a_none: list[Mapping[str, Any]] = []
        rem_a_known: list[Mapping[str, Any]] = []
        rem_b_none: list[Mapping[str, Any]] = []
        rem_b_known: list[Mapping[str, Any]] = []
        for kind in sorted(set(by_kind_a) | set(by_kind_b), key=lambda k: (k is not None, k or "")):
            la = by_kind_a.get(kind, [])
            lb = by_kind_b.get(kind, [])
            matched = min(len(la), len(lb))
            if kind is None:
                rem_a_none.extend(la[matched:])
                rem_b_none.extend(lb[matched:])
            else:
                rem_a_known.extend(la[matched:])
                rem_b_known.extend(lb[matched:])

        # Step 2: wildcard None matches against known kinds on the opposite side.
        wild_a = min(len(rem_a_none), len(rem_b_known))
        rem_a_none = rem_a_none[wild_a:]
        rem_b_known = rem_b_known[wild_a:]

        wild_b = min(len(rem_b_none), len(rem_a_known))
        rem_b_none = rem_b_none[wild_b:]
        rem_a_known = rem_a_known[wild_b:]

        # Step 3: remaining entries are true mismatches or count differences.
        only_before.extend(_copy_fault(f) for f in rem_a_none)
        only_before.extend(_copy_fault(f) for f in rem_a_known)
        only_after.extend(_copy_fault(f) for f in rem_b_none)
        only_after.extend(_copy_fault(f) for f in rem_b_known)

    only_before.sort(key=_fault_sort_key)
    only_after.sort(key=_fault_sort_key)
    return only_before, only_after


def _series_gap_sort_key(gap: Any) -> tuple[Any, ...]:
    return (
        gap.after_ms,
        math.inf if gap.before_ms is None else gap.before_ms,
        gap.from_generation,
        -1 if gap.to_generation is None else gap.to_generation,
        gap.kind,
    )


def _series_gaps_equal(
    gaps_a: Sequence[Any],
    gaps_b: Sequence[Any],
    *,
    atol: float,
    rtol: float,
) -> bool:
    if len(gaps_a) != len(gaps_b):
        return False
    for ga, gb in zip(gaps_a, gaps_b):
        after_ok, _, _ = _values_close(ga.after_ms, gb.after_ms, atol=atol, rtol=rtol)
        if not after_ok:
            return False
        before_ok, _, _ = _values_close(ga.before_ms, gb.before_ms, atol=atol, rtol=rtol)
        if not before_ok:
            return False
        if ga.kind != gb.kind:
            return False
        if ga.from_generation != gb.from_generation:
            return False
        if ga.to_generation != gb.to_generation:
            return False
    return True


def _diff_peer_generations(
    pg_a_list: Sequence[Mapping[str, Any]],
    pg_b_list: Sequence[Mapping[str, Any]],
    *,
    atol: float,
    rtol: float,
) -> list[dict[str, Any]]:
    map_a = {(pg["participant"], pg["generation"]): pg for pg in pg_a_list}
    map_b = {(pg["participant"], pg["generation"]): pg for pg in pg_b_list}
    diffs: list[dict[str, Any]] = []
    for key in sorted(set(map_a) | set(map_b)):
        participant, generation = key
        ga = map_a.get(key)
        gb = map_b.get(key)
        if ga is None:
            assert gb is not None
            diffs.append({
                "participant": participant,
                "generation": generation,
                "change": "added",
                "before": None,
                "after": dict(gb),
            })
        elif gb is None:
            diffs.append({
                "participant": participant,
                "generation": generation,
                "change": "removed",
                "before": dict(ga),
                "after": None,
            })
        else:
            step_ok, _, _ = _values_close(
                ga["first_step_ms"], gb["first_step_ms"], atol=atol, rtol=rtol
            )
            if (
                not step_ok
                or ga["first_step_origin"] != gb["first_step_origin"]
                or ga["reconnects"] != gb["reconnects"]
            ):
                diffs.append({
                    "participant": participant,
                    "generation": generation,
                    "change": "changed",
                    "before": dict(ga),
                    "after": dict(gb),
                })
    return diffs


def _clone_json(val: Any) -> Any:
    if isinstance(val, Mapping):
        return {k: _clone_json(v) for k, v in val.items()}
    if isinstance(val, list):
        return [_clone_json(x) for x in val]
    return val


def _strict_scalar_equal(a: Any, b: Any) -> bool:
    if a is None or b is None:
        return a is None and b is None
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    if _is_finite_number(a) and _is_finite_number(b):
        return bool(a == b)
    return type(a) is type(b) and bool(a == b)


def _expected_equal(
    exp_a: Sequence[Mapping[str, Any]] | None,
    exp_b: Sequence[Mapping[str, Any]] | None,
) -> bool:
    if exp_a is None or exp_b is None:
        return exp_a is None and exp_b is None
    if len(exp_a) != len(exp_b):
        return False
    for ca, cb in zip(exp_a, exp_b):
        if ca.get("op") != cb.get("op"):
            return False
        if not _strict_scalar_equal(ca.get("value"), cb.get("value")):
            return False
        if ca.get("variable") != cb.get("variable"):
            return False
        if not _strict_scalar_equal(ca.get("tolerance"), cb.get("tolerance")):
            return False
    return True


def _compared_equal(
    cmp_a: Sequence[Mapping[str, Any]] | None,
    cmp_b: Sequence[Mapping[str, Any]] | None,
    *,
    atol: float,
    rtol: float,
) -> bool:
    if cmp_a is None or cmp_b is None:
        return cmp_a is None and cmp_b is None
    if len(cmp_a) != len(cmp_b):
        return False
    for xa, xb in zip(cmp_a, cmp_b):
        if xa.get("variable") != xb.get("variable"):
            return False
        val_ok, _, _ = _values_close(xa.get("value"), xb.get("value"), atol=atol, rtol=rtol)
        if not val_ok:
            return False
        ms_ok, _, _ = _values_close(xa.get("sample_ms"), xb.get("sample_ms"), atol=atol, rtol=rtol)
        if not ms_ok:
            return False
    return True


@dataclasses.dataclass(frozen=True)
class _StepDiffReasons:
    step_fields: frozenset[str] = frozenset()
    condition_fields: dict[int, frozenset[str]] = dataclasses.field(default_factory=dict)
    write_fields: dict[int, frozenset[str]] = dataclasses.field(default_factory=dict)
    can_evidence_fields: frozenset[str] = frozenset()
    can_signal_fields: dict[str, frozenset[str]] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class _DiffReasons:
    scenario_failure_fields: frozenset[str] = frozenset()
    steps: dict[int, _StepDiffReasons] = dataclasses.field(default_factory=dict)


def _last_observed_in_range(
    series: Any,
    common_end_ms: float,
) -> tuple[Any, float | None]:
    """Return ``(value, at_ms)`` of the last observed sample/write in ``[0, common_end_ms]``.

    Distinguishes the last observed value and its timestamp from whether a value is known
    at ``common_end_ms`` (``hold_index(common_end_ms)``):
    - Never returns points or ``last_ms`` after ``common_end_ms``.
    - For ``sampled`` series with ``last_ms <= common_end_ms``, uses ``hold_index(last_ms)``
      so value-changes compression preserves the sample timestamp at ``last_ms`` unless a
      ``limits.dropped`` gap invalidates holding across to ``last_ms``, in which case it
      falls back to the last explicitly retained point at or before ``min(common_end_ms, last_ms)``.
    - Returns ``(None, None)`` when no applied point exists in ``[0, min(common_end_ms, last_ms)]``.
    """
    if series is None or series.applied_len == 0 or common_end_ms < 0.0:
        return None, None
    bound_ms = common_end_ms
    if series.source == "sampled" and series.last_ms is not None:
        if series.last_ms < 0.0:
            return None, None
        bound_ms = min(common_end_ms, series.last_ms)
        if series.last_ms <= common_end_ms:
            idx = series.hold_index(series.last_ms)
            if idx >= 0:
                t_obs = 0.0 if series.last_ms == 0.0 else series.last_ms
                return series.values[idx], t_obs
    hi = bisect.bisect_right(series.times, bound_ms, 0, series.applied_len)
    if hi <= 0:
        return None, None
    idx = hi - 1
    t_obs = series.times[idx]
    if t_obs < 0.0:
        return None, None
    return series.values[idx], (0.0 if t_obs == 0.0 else t_obs)


def _watch_combinator(step: Mapping[str, Any] | None) -> str | None:
    if not isinstance(step, Mapping):
        return None
    watch = step.get("watch")
    if not isinstance(watch, Mapping):
        return None
    comb = watch.get("combinator")
    return comb if isinstance(comb, str) else "all"


def _watch_combinator_differs(comb_a: str | None, comb_b: str | None) -> bool:
    if comb_a == comb_b:
        return False
    # Legacy timelines without a watch object compare equivalent to default implicit "all".
    return {comb_a, comb_b} != {None, "all"}


def _step_failure_write_info(step: Mapping[str, Any] | None) -> tuple[int | None, str | None]:
    if not isinstance(step, Mapping):
        return None, None
    failure = step.get("failure")
    if not isinstance(failure, Mapping):
        return None, None
    w_idx = failure.get("write")
    if not _is_strict_int(w_idx):
        return None, None
    writes = failure.get("writes")
    if isinstance(writes, list) and 0 <= w_idx < len(writes) and isinstance(writes[w_idx], Mapping):
        var = writes[w_idx].get("variable")
        return w_idx, (var if isinstance(var, str) else None)
    return w_idx, None


def _diff_step_conditions(
    sa: Mapping[str, Any],
    sb: Mapping[str, Any],
    *,
    atol: float,
    rtol: float,
) -> tuple[list[dict[str, Any]], dict[int, frozenset[str]]]:
    fa = sa.get("failure") if isinstance(sa.get("failure"), Mapping) else None
    fb = sb.get("failure") if isinstance(sb.get("failure"), Mapping) else None
    raw_a = fa.get("conditions") if fa is not None and isinstance(fa.get("conditions"), list) else []
    raw_b = fb.get("conditions") if fb is not None and isinstance(fb.get("conditions"), list) else []
    conds_a: dict[int, Mapping[str, Any]] = {
        (c["condition"] if _is_strict_int(c.get("condition")) else i): c
        for i, c in enumerate(raw_a)
        if isinstance(c, Mapping)
    }
    conds_b: dict[int, Mapping[str, Any]] = {
        (c["condition"] if _is_strict_int(c.get("condition")) else i): c
        for i, c in enumerate(raw_b)
        if isinstance(c, Mapping)
    }
    diffs: list[dict[str, Any]] = []
    reasons: dict[int, frozenset[str]] = {}
    for cid in sorted(set(conds_a) | set(conds_b)):
        ca = conds_a.get(cid)
        cb = conds_b.get(cid)
        if ca is None:
            assert cb is not None
            item: dict[str, Any] = {
                "condition": cid,
                "change": "added",
                "before_variable": None,
                "after_variable": cb.get("variable"),
                "before_expected": None,
                "after_expected": _clone_json(cb["expected"]) if cb.get("expected") is not None else None,
                "before_actual": None,
                "after_actual": cb.get("actual"),
                "before_sample_ms": None,
                "after_sample_ms": cb.get("sample_ms"),
                "before_expected_availability": None,
                "after_expected_availability": cb.get("expected_availability"),
                "before_actual_availability": None,
                "after_actual_availability": cb.get("actual_availability"),
                "before_availability_ms": None,
                "after_availability_ms": cb.get("availability_ms"),
                "before_availability_since_ms": None,
                "after_availability_since_ms": cb.get("availability_since_ms"),
                "before_availability_reason": None,
                "after_availability_reason": cb.get("availability_reason"),
                "before_compared": None,
                "after_compared": _clone_json(cb["compared"]) if cb.get("compared") else None,
            }
            if any(
                k in cb and cb[k] is not None
                for k in ("expected_transition", "previous", "previous_sample_ms", "transition_reason")
            ):
                item.update({
                    "before_expected_transition": None,
                    "after_expected_transition": cb.get("expected_transition"),
                    "before_previous": None,
                    "after_previous": cb.get("previous"),
                    "before_previous_sample_ms": None,
                    "after_previous_sample_ms": cb.get("previous_sample_ms"),
                    "before_transition_reason": None,
                    "after_transition_reason": cb.get("transition_reason"),
                })
            diffs.append(item)
        elif cb is None:
            item = {
                "condition": cid,
                "change": "removed",
                "before_variable": ca.get("variable"),
                "after_variable": None,
                "before_expected": _clone_json(ca["expected"]) if ca.get("expected") is not None else None,
                "after_expected": None,
                "before_actual": ca.get("actual"),
                "after_actual": None,
                "before_sample_ms": ca.get("sample_ms"),
                "after_sample_ms": None,
                "before_expected_availability": ca.get("expected_availability"),
                "after_expected_availability": None,
                "before_actual_availability": ca.get("actual_availability"),
                "after_actual_availability": None,
                "before_availability_ms": ca.get("availability_ms"),
                "after_availability_ms": None,
                "before_availability_since_ms": ca.get("availability_since_ms"),
                "after_availability_since_ms": None,
                "before_availability_reason": ca.get("availability_reason"),
                "after_availability_reason": None,
                "before_compared": _clone_json(ca["compared"]) if ca.get("compared") else None,
                "after_compared": None,
            }
            if any(
                k in ca and ca[k] is not None
                for k in ("expected_transition", "previous", "previous_sample_ms", "transition_reason")
            ):
                item.update({
                    "before_expected_transition": ca.get("expected_transition"),
                    "after_expected_transition": None,
                    "before_previous": ca.get("previous"),
                    "after_previous": None,
                    "before_previous_sample_ms": ca.get("previous_sample_ms"),
                    "after_previous_sample_ms": None,
                    "before_transition_reason": ca.get("transition_reason"),
                    "after_transition_reason": None,
                })
            diffs.append(item)
        else:
            changed_fields: set[str] = set()
            if ca.get("variable") != cb.get("variable"):
                changed_fields.add("variable")
            exp_a = ca.get("expected")
            exp_b = cb.get("expected")
            if not _expected_equal(exp_a, exp_b):
                changed_fields.add("expected")
            act_ok, _, _ = _values_close(ca.get("actual"), cb.get("actual"), atol=atol, rtol=rtol)
            if not act_ok:
                changed_fields.add("actual")
            ms_ok, _, _ = _values_close(ca.get("sample_ms"), cb.get("sample_ms"), atol=atol, rtol=rtol)
            if not ms_ok:
                changed_fields.add("sample_ms")
            if ca.get("expected_availability") != cb.get("expected_availability"):
                changed_fields.add("expected_availability")
            if ca.get("actual_availability") != cb.get("actual_availability"):
                changed_fields.add("actual_availability")
            av_ms_ok, _, _ = _values_close(
                ca.get("availability_ms"), cb.get("availability_ms"), atol=atol, rtol=rtol
            )
            if not av_ms_ok:
                changed_fields.add("availability_ms")
            av_since_ok, _, _ = _values_close(
                ca.get("availability_since_ms"), cb.get("availability_since_ms"), atol=atol, rtol=rtol
            )
            if not av_since_ok:
                changed_fields.add("availability_since_ms")
            if ca.get("availability_reason") != cb.get("availability_reason"):
                changed_fields.add("availability_reason")
            if ca.get("expected_transition") != cb.get("expected_transition"):
                changed_fields.add("expected_transition")
            prev_ok, _, _ = _values_close(ca.get("previous"), cb.get("previous"), atol=atol, rtol=rtol)
            if not prev_ok:
                changed_fields.add("previous")
            prev_ms_ok, _, _ = _values_close(
                ca.get("previous_sample_ms"), cb.get("previous_sample_ms"), atol=atol, rtol=rtol
            )
            if not prev_ms_ok:
                changed_fields.add("previous_sample_ms")
            if ca.get("transition_reason") != cb.get("transition_reason"):
                changed_fields.add("transition_reason")
            cmp_a = ca.get("compared") or None
            cmp_b = cb.get("compared") or None
            if not _compared_equal(cmp_a, cmp_b, atol=atol, rtol=rtol):
                changed_fields.add("compared")
            if changed_fields:
                reasons[cid] = frozenset(changed_fields)
                item = {
                    "condition": cid,
                    "change": "changed",
                    "before_variable": ca.get("variable"),
                    "after_variable": cb.get("variable"),
                    "before_expected": _clone_json(exp_a) if exp_a is not None else None,
                    "after_expected": _clone_json(exp_b) if exp_b is not None else None,
                    "before_actual": ca.get("actual"),
                    "after_actual": cb.get("actual"),
                    "before_sample_ms": ca.get("sample_ms"),
                    "after_sample_ms": cb.get("sample_ms"),
                    "before_expected_availability": ca.get("expected_availability"),
                    "after_expected_availability": cb.get("expected_availability"),
                    "before_actual_availability": ca.get("actual_availability"),
                    "after_actual_availability": cb.get("actual_availability"),
                    "before_availability_ms": ca.get("availability_ms"),
                    "after_availability_ms": cb.get("availability_ms"),
                    "before_availability_since_ms": ca.get("availability_since_ms"),
                    "after_availability_since_ms": cb.get("availability_since_ms"),
                    "before_availability_reason": ca.get("availability_reason"),
                    "after_availability_reason": cb.get("availability_reason"),
                    "before_compared": _clone_json(cmp_a) if cmp_a is not None else None,
                    "after_compared": _clone_json(cmp_b) if cmp_b is not None else None,
                }
                if any(
                    (k in ca and ca[k] is not None) or (k in cb and cb[k] is not None)
                    for k in ("expected_transition", "previous", "previous_sample_ms", "transition_reason")
                ):
                    item.update({
                        "before_expected_transition": ca.get("expected_transition"),
                        "after_expected_transition": cb.get("expected_transition"),
                        "before_previous": ca.get("previous"),
                        "after_previous": cb.get("previous"),
                        "before_previous_sample_ms": ca.get("previous_sample_ms"),
                        "after_previous_sample_ms": cb.get("previous_sample_ms"),
                        "before_transition_reason": ca.get("transition_reason"),
                        "after_transition_reason": cb.get("transition_reason"),
                    })
                diffs.append(item)
    return diffs, reasons


def _diff_step_writes(
    sa: Mapping[str, Any],
    sb: Mapping[str, Any],
    *,
    atol: float,
    rtol: float,
) -> tuple[list[dict[str, Any]], dict[int, frozenset[str]]]:
    fa = sa.get("failure") if isinstance(sa.get("failure"), Mapping) else None
    fb = sb.get("failure") if isinstance(sb.get("failure"), Mapping) else None
    writes_a = fa.get("writes") if fa is not None and isinstance(fa.get("writes"), list) else []
    writes_b = fb.get("writes") if fb is not None and isinstance(fb.get("writes"), list) else []
    diffs: list[dict[str, Any]] = []
    reasons: dict[int, frozenset[str]] = {}
    for widx in range(max(len(writes_a), len(writes_b))):
        wa = writes_a[widx] if widx < len(writes_a) else None
        wb = writes_b[widx] if widx < len(writes_b) else None
        if wa is None:
            assert wb is not None
            diffs.append({
                "index": widx,
                "change": "added",
                "before_variable": None,
                "after_variable": wb.get("variable"),
                "before_at_ms": None,
                "after_at_ms": wb.get("at_ms"),
                "before_value": None,
                "after_value": wb.get("value"),
                "before_applied": None,
                "after_applied": wb.get("applied"),
                "before_reason": None,
                "after_reason": wb.get("reason"),
            })
        elif wb is None:
            diffs.append({
                "index": widx,
                "change": "removed",
                "before_variable": wa.get("variable"),
                "after_variable": None,
                "before_at_ms": wa.get("at_ms"),
                "after_at_ms": None,
                "before_value": wa.get("value"),
                "after_value": None,
                "before_applied": wa.get("applied"),
                "after_applied": None,
                "before_reason": wa.get("reason"),
                "after_reason": None,
            })
        else:
            changed_fields: set[str] = set()
            if wa.get("variable") != wb.get("variable"):
                changed_fields.add("variable")
            at_ok, _, _ = _values_close(wa.get("at_ms"), wb.get("at_ms"), atol=atol, rtol=rtol)
            if not at_ok:
                changed_fields.add("at_ms")
            val_ok, _, _ = _values_close(wa.get("value"), wb.get("value"), atol=atol, rtol=rtol)
            if not val_ok:
                changed_fields.add("value")
            if not _strict_scalar_equal(wa.get("applied"), wb.get("applied")):
                changed_fields.add("applied")
            if wa.get("reason") != wb.get("reason"):
                changed_fields.add("reason")
            if changed_fields:
                reasons[widx] = frozenset(changed_fields)
                diffs.append({
                    "index": widx,
                    "change": "changed",
                    "before_variable": wa.get("variable"),
                    "after_variable": wb.get("variable"),
                    "before_at_ms": wa.get("at_ms"),
                    "after_at_ms": wb.get("at_ms"),
                    "before_value": wa.get("value"),
                    "after_value": wb.get("value"),
                    "before_applied": wa.get("applied"),
                    "after_applied": wb.get("applied"),
                    "before_reason": wa.get("reason"),
                    "after_reason": wb.get("reason"),
                })
    return diffs, reasons


_CAN_EVIDENCE_STRICT_FIELDS = (
    "network",
    "kind",
    "message",
    "can_id",
    "extended",
    "pgn",
    "sa",
    "da",
    "matched_count",
)
_CAN_EVIDENCE_TIME_FIELDS = (
    "at_ms",
    "started_at_ms",
    "observable_at_ms",
    "ack_at_ms",
)
_CAN_SIGNAL_FIELDS = ("expected", "actual", "state", "matched")


def _build_can_evidence_diff_entry(
    change: str,
    cea: Mapping[str, Any] | None,
    ceb: Mapping[str, Any] | None,
    signal_diffs: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "change": change,
        "before_network": cea.get("network") if cea is not None else None,
        "after_network": ceb.get("network") if ceb is not None else None,
        "before_kind": cea.get("kind") if cea is not None else None,
        "after_kind": ceb.get("kind") if ceb is not None else None,
        "before_message": cea.get("message") if cea is not None else None,
        "after_message": ceb.get("message") if ceb is not None else None,
        "before_can_id": cea.get("can_id") if cea is not None else None,
        "after_can_id": ceb.get("can_id") if ceb is not None else None,
        "before_extended": cea.get("extended") if cea is not None else None,
        "after_extended": ceb.get("extended") if ceb is not None else None,
        "before_pgn": cea.get("pgn") if cea is not None else None,
        "after_pgn": ceb.get("pgn") if ceb is not None else None,
        "before_sa": cea.get("sa") if cea is not None else None,
        "after_sa": ceb.get("sa") if ceb is not None else None,
        "before_da": cea.get("da") if cea is not None else None,
        "after_da": ceb.get("da") if ceb is not None else None,
        "before_at_ms": cea.get("at_ms") if cea is not None else None,
        "after_at_ms": ceb.get("at_ms") if ceb is not None else None,
        "before_started_at_ms": cea.get("started_at_ms") if cea is not None else None,
        "after_started_at_ms": ceb.get("started_at_ms") if ceb is not None else None,
        "before_observable_at_ms": cea.get("observable_at_ms") if cea is not None else None,
        "after_observable_at_ms": ceb.get("observable_at_ms") if ceb is not None else None,
        "before_ack_at_ms": cea.get("ack_at_ms") if cea is not None else None,
        "after_ack_at_ms": ceb.get("ack_at_ms") if ceb is not None else None,
        "before_matched_count": cea.get("matched_count") if cea is not None else None,
        "after_matched_count": ceb.get("matched_count") if ceb is not None else None,
        "signal_diffs": signal_diffs,
    }


def _diff_step_can_evidence(
    sa: Mapping[str, Any],
    sb: Mapping[str, Any],
    *,
    atol: float,
    rtol: float,
) -> tuple[dict[str, Any] | None, frozenset[str], dict[str, frozenset[str]]]:
    cea = sa.get("can_evidence") if isinstance(sa.get("can_evidence"), Mapping) else None
    ceb = sb.get("can_evidence") if isinstance(sb.get("can_evidence"), Mapping) else None
    if cea is None and ceb is None:
        return None, frozenset(), {}
    if cea is None:
        assert ceb is not None
        sigs_b = {
            s["name"]: s
            for s in (ceb.get("signals") or [])
            if isinstance(s, Mapping) and isinstance(s.get("name"), str)
        }
        sig_diffs = [
            {
                "name": name,
                "change": "added",
                "before_expected": None,
                "after_expected": sigs_b[name].get("expected"),
                "before_actual": None,
                "after_actual": sigs_b[name].get("actual"),
                "before_state": None,
                "after_state": sigs_b[name].get("state"),
                "before_matched": None,
                "after_matched": sigs_b[name].get("matched"),
            }
            for name in sorted(sigs_b)
        ]
        return _build_can_evidence_diff_entry("added", None, ceb, sig_diffs), frozenset(), {}
    if ceb is None:
        sigs_a = {
            s["name"]: s
            for s in (cea.get("signals") or [])
            if isinstance(s, Mapping) and isinstance(s.get("name"), str)
        }
        sig_diffs = [
            {
                "name": name,
                "change": "removed",
                "before_expected": sigs_a[name].get("expected"),
                "after_expected": None,
                "before_actual": sigs_a[name].get("actual"),
                "after_actual": None,
                "before_state": sigs_a[name].get("state"),
                "after_state": None,
                "before_matched": sigs_a[name].get("matched"),
                "after_matched": None,
            }
            for name in sorted(sigs_a)
        ]
        return _build_can_evidence_diff_entry("removed", cea, None, sig_diffs), frozenset(), {}

    ce_reasons: set[str] = set()
    for field in _CAN_EVIDENCE_STRICT_FIELDS:
        if not _strict_scalar_equal(cea.get(field), ceb.get(field)):
            ce_reasons.add(field)
    for field in _CAN_EVIDENCE_TIME_FIELDS:
        ok, _, _ = _values_close(cea.get(field), ceb.get(field), atol=atol, rtol=rtol)
        if not ok:
            ce_reasons.add(field)

    sigs_a = {
        s["name"]: s
        for s in (cea.get("signals") or [])
        if isinstance(s, Mapping) and isinstance(s.get("name"), str)
    }
    sigs_b = {
        s["name"]: s
        for s in (ceb.get("signals") or [])
        if isinstance(s, Mapping) and isinstance(s.get("name"), str)
    }
    sig_diffs: list[dict[str, Any]] = []
    sig_reasons: dict[str, frozenset[str]] = {}
    for name in sorted(set(sigs_a) | set(sigs_b)):
        sga = sigs_a.get(name)
        sgb = sigs_b.get(name)
        if sga is None:
            assert sgb is not None
            sig_diffs.append({
                "name": name,
                "change": "added",
                "before_expected": None,
                "after_expected": sgb.get("expected"),
                "before_actual": None,
                "after_actual": sgb.get("actual"),
                "before_state": None,
                "after_state": sgb.get("state"),
                "before_matched": None,
                "after_matched": sgb.get("matched"),
            })
        elif sgb is None:
            sig_diffs.append({
                "name": name,
                "change": "removed",
                "before_expected": sga.get("expected"),
                "after_expected": None,
                "before_actual": sga.get("actual"),
                "after_actual": None,
                "before_state": sga.get("state"),
                "after_state": None,
                "before_matched": sga.get("matched"),
                "after_matched": None,
            })
        else:
            changed_sf = {
                sf
                for sf in _CAN_SIGNAL_FIELDS
                if not _strict_scalar_equal(sga.get(sf), sgb.get(sf))
            }
            if changed_sf:
                sig_reasons[name] = frozenset(changed_sf)
                sig_diffs.append({
                    "name": name,
                    "change": "changed",
                    "before_expected": sga.get("expected"),
                    "after_expected": sgb.get("expected"),
                    "before_actual": sga.get("actual"),
                    "after_actual": sgb.get("actual"),
                    "before_state": sga.get("state"),
                    "after_state": sgb.get("state"),
                    "before_matched": sga.get("matched"),
                    "after_matched": sgb.get("matched"),
                })

    if not ce_reasons and not sig_diffs:
        return None, frozenset(), {}
    return (
        _build_can_evidence_diff_entry("changed", cea, ceb, sig_diffs),
        frozenset(ce_reasons),
        sig_reasons,
    )


def _diff_timeline_pair_with_reasons(
    before: Timeline,
    after: Timeline,
    *,
    error_cls: type[Exception],
    is_wall_clock: Callable[[str], bool],
    normalize_filter: Callable[[Union[str, Sequence[str], None], str], set[str] | None],
    atol: float,
    rtol: float,
    variables: Union[str, Sequence[str], None] = None,
    participants: Union[str, Sequence[str], None] = None,
    exclude_wall_clock: bool = True,
    max_variables: int = 50,
    max_events: int = 20,
    max_can: int = 20,
    max_faults: int = 20,
) -> tuple[dict[str, Any], _DiffReasons]:
    """Compare ``before`` and ``after`` ``Timeline`` instances and return ``(public_result, diff_reasons)``."""
    end_a = before.end_ms
    end_b = after.end_ms
    common_end_ms = min(end_a, end_b)
    end_time_diff_ms = end_b - end_a

    # Scenario status, out-of-step failure, and step differences (unaffected by variable/participant filters).
    before_status = before._scenario.get("status") if before._scenario is not None else None
    after_status = after._scenario.get("status") if after._scenario is not None else None

    before_failed_at = before._scenario.get("failed_at_ms") if before._scenario is not None else None
    after_failed_at = after._scenario.get("failed_at_ms") if after._scenario is not None else None
    before_sc_code = before._scenario.get("code") if before._scenario is not None else None
    after_sc_code = after._scenario.get("code") if after._scenario is not None else None
    sc_fail_reasons: set[str] = set()
    sc_at_same, _, _ = _values_close(before_failed_at, after_failed_at, atol=atol, rtol=rtol)
    if not sc_at_same:
        sc_fail_reasons.add("failed_at_ms")
    if before_sc_code != after_sc_code:
        sc_fail_reasons.add("code")
    scenario_failure_diff: dict[str, Any] | None = (
        {
            "before_failed_at_ms": before_failed_at,
            "after_failed_at_ms": after_failed_at,
            "before_code": before_sc_code,
            "after_code": after_sc_code,
        }
        if sc_fail_reasons
        else None
    )

    steps_a = {
        (s["index"] if _is_strict_int(s.get("index")) else i + 1): s
        for i, s in enumerate(before._steps)
    }
    steps_b = {
        (s["index"] if _is_strict_int(s.get("index")) else i + 1): s
        for i, s in enumerate(after._steps)
    }
    step_diffs: list[dict[str, Any]] = []
    step_reasons_map: dict[int, _StepDiffReasons] = {}
    for idx in sorted(set(steps_a) | set(steps_b)):
        sa = steps_a.get(idx)
        sb = steps_b.get(idx)
        if sa is None:
            fw_b, fw_var_b = _step_failure_write_info(sb)
            text_b = sb.get("text") if sb is not None and isinstance(sb.get("text"), str) else None
            step_diffs.append({
                "index": idx,
                "change": "added",
                "kind": sb.get("kind") if sb else None,
                "before_kind": None,
                "text": text_b,
                "before_text": None,
                "after_text": text_b,
                "before_status": None,
                "after_status": sb.get("status") if sb else None,
                "before_at_ms": None,
                "after_at_ms": sb.get("at_ms") if sb else None,
                "before_code": None,
                "after_code": sb.get("code") if sb else None,
                "before_failure_write": None,
                "after_failure_write": fw_b,
                "before_failure_write_variable": None,
                "after_failure_write_variable": fw_var_b,
                "condition_diffs": [],
                "write_diffs": [],
                "can_evidence_diff": None,
            })
        elif sb is None:
            fw_a, fw_var_a = _step_failure_write_info(sa)
            text_a = sa.get("text") if isinstance(sa.get("text"), str) else None
            step_diffs.append({
                "index": idx,
                "change": "removed",
                "kind": sa.get("kind"),
                "before_kind": sa.get("kind"),
                "text": text_a,
                "before_text": text_a,
                "after_text": None,
                "before_status": sa.get("status"),
                "after_status": None,
                "before_at_ms": sa.get("at_ms"),
                "after_at_ms": None,
                "before_code": sa.get("code"),
                "after_code": None,
                "before_failure_write": fw_a,
                "after_failure_write": None,
                "before_failure_write_variable": fw_var_a,
                "after_failure_write_variable": None,
                "condition_diffs": [],
                "write_diffs": [],
                "can_evidence_diff": None,
            })
        else:
            at_a = sa.get("at_ms")
            at_b = sb.get("at_ms")
            at_same, _, _ = _values_close(at_a, at_b, atol=atol, rtol=rtol)
            text_a = sa.get("text") if isinstance(sa.get("text"), str) else None
            text_b = sb.get("text") if isinstance(sb.get("text"), str) else None
            s_fields: set[str] = set()
            if sa.get("status") != sb.get("status"):
                s_fields.add("status")
            if sa.get("code") != sb.get("code"):
                s_fields.add("code")
            if not at_same:
                s_fields.add("at_ms")
            if sa.get("kind") != sb.get("kind"):
                s_fields.add("kind")
            if text_a != text_b:
                s_fields.add("text")
            comb_a = _watch_combinator(sa)
            comb_b = _watch_combinator(sb)
            if _watch_combinator_differs(comb_a, comb_b):
                s_fields.add("watch_combinator")
            fw_a, fw_var_a = _step_failure_write_info(sa)
            fw_b, fw_var_b = _step_failure_write_info(sb)
            if fw_a != fw_b:
                s_fields.add("failure_write")
            cond_diffs, cond_reasons = _diff_step_conditions(sa, sb, atol=atol, rtol=rtol)
            write_diffs, write_reasons = _diff_step_writes(sa, sb, atol=atol, rtol=rtol)
            can_ev_diff, can_ev_reasons, can_sig_reasons = _diff_step_can_evidence(
                sa, sb, atol=atol, rtol=rtol
            )
            if s_fields or cond_diffs or write_diffs or can_ev_diff is not None:
                step_reasons_map[idx] = _StepDiffReasons(
                    step_fields=frozenset(s_fields),
                    condition_fields=cond_reasons,
                    write_fields=write_reasons,
                    can_evidence_fields=can_ev_reasons,
                    can_signal_fields=can_sig_reasons,
                )
                step_diff_entry: dict[str, Any] = {
                    "index": idx,
                    "change": "changed",
                    "kind": sb.get("kind"),
                    "before_kind": sa.get("kind"),
                    "text": text_b,
                    "before_text": text_a,
                    "after_text": text_b,
                    "before_status": sa.get("status"),
                    "after_status": sb.get("status"),
                    "before_at_ms": at_a,
                    "after_at_ms": at_b,
                    "before_code": sa.get("code"),
                    "after_code": sb.get("code"),
                    "before_failure_write": fw_a,
                    "after_failure_write": fw_b,
                    "before_failure_write_variable": fw_var_a,
                    "after_failure_write_variable": fw_var_b,
                    "condition_diffs": cond_diffs,
                    "write_diffs": write_diffs,
                    "can_evidence_diff": can_ev_diff,
                }
                if "watch_combinator" in s_fields:
                    step_diff_entry["before_watch_combinator"] = comb_a
                    step_diff_entry["after_watch_combinator"] = comb_b
                step_diffs.append(step_diff_entry)

    # Variable comparison over [0, common_end_ms], per (variable, source).
    vars_a = before._select_variables(variables=variables, participants=participants)
    vars_b = after._select_variables(variables=variables, participants=participants)
    if exclude_wall_clock:
        vars_a = [v for v in vars_a if not is_wall_clock(v.name)]
        vars_b = [v for v in vars_b if not is_wall_clock(v.name)]
    names_a = [v.name for v in vars_a]
    names_b = [v.name for v in vars_b]
    set_a = set(names_a)
    set_b = set(names_b)
    added_variables = sorted(set_b - set_a)
    removed_variables = sorted(set_a - set_b)
    common_variables = [name for name in names_a if name in set_b]

    sources_by_var: dict[str, list[str]] = {}
    for var_name in common_variables:
        present_sources: list[str] = []
        for src in ("sampled", "written"):
            if (var_name, src) in before._series_map or (var_name, src) in after._series_map:
                present_sources.append(src)
        extra = sorted(
            {
                src
                for (vn, src) in (set(before._series_map) | set(after._series_map))
                if vn == var_name and src not in ("sampled", "written")
            }
        )
        present_sources.extend(extra)
        sources_by_var[var_name] = present_sources

    diverged: list[dict[str, Any]] = []
    gap_diffs: list[dict[str, Any]] = []
    for var_name in common_variables:
        for source_label in sources_by_var[var_name]:
            series_a = before._series_map.get((var_name, source_label))
            series_b = after._series_map.get((var_name, source_label))

            na = series_a.applied_len if series_a is not None else 0
            nb = series_b.applied_len if series_b is not None else 0
            hi_a = bisect.bisect_right(series_a.times, common_end_ms, 0, na) if series_a is not None else 0
            hi_b = bisect.bisect_right(series_b.times, common_end_ms, 0, nb) if series_b is not None else 0

            ts_set: set[float] = set()
            has_early_horizon = False

            def _add_unobserved_gap_probes(series: Any) -> None:
                if series is None or not series.unobserved_gaps:
                    return
                for ug in series.unobserved_gaps:
                    if 0.0 <= ug.after_ms <= common_end_ms:
                        ts_set.add(ug.after_ms)
                        upper = (
                            min(ug.before_ms, common_end_ms)
                            if ug.before_ms is not None
                            else common_end_ms
                        )
                        if ug.before_ms is not None and 0.0 <= ug.before_ms <= common_end_ms:
                            ts_set.add(ug.before_ms)
                        if upper > ug.after_ms:
                            mid = (ug.after_ms + upper) / 2.0
                            if ug.after_ms < mid < upper:
                                ts_set.add(mid)
                            else:
                                cand = math.nextafter(ug.after_ms, math.inf)
                                if cand < upper:
                                    ts_set.add(cand)
                            if ug.before_ms is None:
                                ts_set.add(common_end_ms)

            if series_a is not None:
                for i in range(hi_a):
                    ts_set.add(series_a.times[i])
                for g in series_a.dropped_gaps:
                    if 0.0 <= g.from_ms <= common_end_ms:
                        ts_set.add(g.from_ms)
                    if g.before_ms is not None and 0.0 <= g.before_ms <= common_end_ms:
                        ts_set.add(g.before_ms)
                _add_unobserved_gap_probes(series_a)
                if series_a.source == "sampled" and series_a.last_ms is not None:
                    if 0.0 <= series_a.last_ms <= common_end_ms:
                        ts_set.add(series_a.last_ms)
                    if series_a.last_ms < common_end_ms:
                        has_early_horizon = True
            if series_b is not None:
                for i in range(hi_b):
                    ts_set.add(series_b.times[i])
                for g in series_b.dropped_gaps:
                    if 0.0 <= g.from_ms <= common_end_ms:
                        ts_set.add(g.from_ms)
                    if g.before_ms is not None and 0.0 <= g.before_ms <= common_end_ms:
                        ts_set.add(g.before_ms)
                _add_unobserved_gap_probes(series_b)
                if series_b.source == "sampled" and series_b.last_ms is not None:
                    if 0.0 <= series_b.last_ms <= common_end_ms:
                        ts_set.add(series_b.last_ms)
                    if series_b.last_ms < common_end_ms:
                        has_early_horizon = True
            if has_early_horizon:
                ts_set.add(common_end_ms)

            ug_a = sorted(
                (ug for ug in (series_a.unobserved_gaps if series_a is not None else ()) if ug.after_ms <= common_end_ms),
                key=_series_gap_sort_key,
            )
            ug_b = sorted(
                (ug for ug in (series_b.unobserved_gaps if series_b is not None else ()) if ug.after_ms <= common_end_ms),
                key=_series_gap_sort_key,
            )
            if not _series_gaps_equal(ug_a, ug_b, atol=atol, rtol=rtol):
                gap_diffs.append({
                    "variable": var_name,
                    "source": source_label,
                    "before": [ug.to_dict() for ug in ug_a],
                    "after": [ug.to_dict() for ug in ug_b],
                })

            times_union = sorted(ts_set)
            first_div_ms: float | None = None
            before_at_first: Any = None
            after_at_first: Any = None
            max_abs_diff: float | None = None
            max_diff_ms: float | None = None
            max_diff_overflowed = False

            def _check_sample(probe_t: float) -> None:
                nonlocal first_div_ms, before_at_first, after_at_first
                nonlocal max_abs_diff, max_diff_ms, max_diff_overflowed
                idx_a = series_a.hold_index(probe_t) if series_a is not None else -1
                idx_b = series_b.hold_index(probe_t) if series_b is not None else -1
                val_a = series_a.values[idx_a] if idx_a >= 0 and series_a is not None else None
                val_b = series_b.values[idx_b] if idx_b >= 0 and series_b is not None else None
                is_close, abs_diff, overflowed = _values_close(val_a, val_b, atol=atol, rtol=rtol)
                if not is_close:
                    if first_div_ms is None:
                        first_div_ms = probe_t
                        before_at_first = val_a
                        after_at_first = val_b
                    if overflowed:
                        if not max_diff_overflowed:
                            max_diff_overflowed = True
                            max_abs_diff = None
                            max_diff_ms = probe_t
                    elif not max_diff_overflowed and abs_diff is not None:
                        if max_abs_diff is None or abs_diff > max_abs_diff:
                            max_abs_diff = abs_diff
                            max_diff_ms = probe_t

            last_ms_a = (
                series_a.last_ms
                if series_a is not None and series_a.source == "sampled"
                else None
            )
            last_ms_b = (
                series_b.last_ms
                if series_b is not None and series_b.source == "sampled"
                else None
            )
            for t_val in times_union:
                _check_sample(t_val)
                # Probe strictly after sampled.last_ms (reporting t_after so value_at(first_divergence_ms)
                # stays consistent and never claims None at t == last_ms where the value is still defined).
                if t_val < common_end_ms and (t_val == last_ms_a or t_val == last_ms_b):
                    t_after = math.nextafter(t_val, math.inf)
                    if t_after <= common_end_ms:
                        _check_sample(t_after)

            if first_div_ms is not None:
                end_idx_a = series_a.hold_index(common_end_ms) if series_a is not None else -1
                end_idx_b = series_b.hold_index(common_end_ms) if series_b is not None else -1
                final_before = series_a.values[end_idx_a] if end_idx_a >= 0 and series_a is not None else None
                final_after = series_b.values[end_idx_b] if end_idx_b >= 0 and series_b is not None else None
                last_before, last_before_ms = _last_observed_in_range(series_a, common_end_ms)
                last_after, last_after_ms = _last_observed_in_range(series_b, common_end_ms)
                diverged.append({
                    "variable": var_name,
                    "source": source_label,
                    "first_divergence_ms": first_div_ms,
                    "before_at_first": before_at_first,
                    "after_at_first": after_at_first,
                    "max_abs_diff": max_abs_diff,
                    "max_diff_ms": max_diff_ms,
                    "final_before": final_before,
                    "final_after": final_after,
                    "last_before": last_before,
                    "last_before_ms": last_before_ms,
                    "last_after": last_after,
                    "last_after_ms": last_after_ms,
                })

    diverged.sort(key=lambda d: (d["first_divergence_ms"], d["variable"], d["source"]))
    gap_diffs.sort(key=lambda d: (d["variable"], d["source"]))

    # I/O availability history comparison over [0, common_end_ms] (symmetric with variable selection).
    avail_diverged: list[dict[str, Any]] = []
    for var_name in common_variables:
        sa_sampled = before._series_map.get((var_name, "sampled"))
        sb_sampled = after._series_map.get((var_name, "sampled"))
        has_a = sa_sampled is not None and sa_sampled.availability_times is not None
        has_b = sb_sampled is not None and sb_sampled.availability_times is not None
        if not has_a and not has_b:
            continue

        av_ts_set: set[float] = {0.0, common_end_ms}
        if has_a:
            assert sa_sampled is not None and sa_sampled.availability_times is not None
            av_hi_a = bisect.bisect_right(sa_sampled.availability_times, common_end_ms)
            for i in range(av_hi_a):
                av_ts_set.add(sa_sampled.availability_times[i])
            transitions_before = av_hi_a
        else:
            transitions_before = 0
        if has_b:
            assert sb_sampled is not None and sb_sampled.availability_times is not None
            av_hi_b = bisect.bisect_right(sb_sampled.availability_times, common_end_ms)
            for i in range(av_hi_b):
                av_ts_set.add(sb_sampled.availability_times[i])
            transitions_after = av_hi_b
        else:
            transitions_after = 0

        for g in before._avail_gaps_by_var.get(var_name, ()):
            if 0.0 <= g.from_ms <= common_end_ms:
                av_ts_set.add(g.from_ms)
            if g.before_ms is not None and 0.0 <= g.before_ms <= common_end_ms:
                av_ts_set.add(g.before_ms)
        for g in after._avail_gaps_by_var.get(var_name, ()):
            if 0.0 <= g.from_ms <= common_end_ms:
                av_ts_set.add(g.from_ms)
            if g.before_ms is not None and 0.0 <= g.before_ms <= common_end_ms:
                av_ts_set.add(g.before_ms)

        av_first_div: float | None = None
        av_before_first: str | None = None
        av_after_first: str | None = None
        for t_val in sorted(av_ts_set):
            if t_val < 0.0 or t_val > common_end_ms:
                continue
            st_a = before.availability_at(var_name, t_val)
            st_b = after.availability_at(var_name, t_val)
            if st_a != st_b:
                av_first_div = t_val
                av_before_first = st_a
                av_after_first = st_b
                break
        if av_first_div is not None:
            avail_diverged.append({
                "variable": var_name,
                "first_divergence_ms": av_first_div,
                "before_at_first": av_before_first,
                "after_at_first": av_after_first,
                "final_before": before.availability_at(var_name, common_end_ms),
                "final_after": after.availability_at(var_name, common_end_ms),
                "transitions_before": transitions_before,
                "transitions_after": transitions_after,
            })

    avail_diverged.sort(key=lambda d: (d["first_divergence_ms"], d["variable"]))

    # Event differences within [0, common_end_ms].
    part_filter = normalize_filter(participants, "participants")
    ev_a = [
        (
            ev["at_ms"],
            ev["participant"],
            ev.get("generation"),
            ev.get("generation_reset") or 0,
            ev["level"],
            ev["text"],
        )
        for ev in before._events
        if 0.0 <= ev["at_ms"] <= common_end_ms
        and (part_filter is None or ev["participant"] in part_filter)
    ]
    ev_b = [
        (
            ev["at_ms"],
            ev["participant"],
            ev.get("generation"),
            ev.get("generation_reset") or 0,
            ev["level"],
            ev["text"],
        )
        for ev in after._events
        if 0.0 <= ev["at_ms"] <= common_end_ms
        and (part_filter is None or ev["participant"] in part_filter)
    ]
    ev_ca = Counter(ev_a)
    ev_cb = Counter(ev_b)
    ev_only_before: list[dict[str, Any]] = []
    ev_only_after: list[dict[str, Any]] = []
    for key, count in (ev_ca - ev_cb).items():
        for _ in range(count):
            ev_entry: dict[str, Any] = {
                "at_ms": key[0],
                "participant": key[1],
                "level": key[4],
                "text": key[5],
            }
            if key[2] is not None:
                ev_entry["generation"] = key[2]
            if key[3]:
                ev_entry["generation_reset"] = key[3]
            ev_only_before.append(ev_entry)
    for key, count in (ev_cb - ev_ca).items():
        for _ in range(count):
            ev_entry = {
                "at_ms": key[0],
                "participant": key[1],
                "level": key[4],
                "text": key[5],
            }
            if key[2] is not None:
                ev_entry["generation"] = key[2]
            if key[3]:
                ev_entry["generation_reset"] = key[3]
            ev_only_after.append(ev_entry)
    ev_only_before.sort(
        key=lambda e: (
            e["at_ms"],
            e["participant"],
            e.get("generation") or 0,
            e.get("generation_reset") or 0,
            e["level"],
            e["text"],
        )
    )
    ev_only_after.sort(
        key=lambda e: (
            e["at_ms"],
            e["participant"],
            e.get("generation") or 0,
            e.get("generation_reset") or 0,
            e["level"],
            e["text"],
        )
    )
    ev_diff_total = len(ev_only_before) + len(ev_only_after)

    # CAN frame differences within [0, common_end_ms] (zero-dict streaming for sibling .canlog).
    reader_a = before._get_can_log_reader()
    reader_b = after._get_can_log_reader()
    common_end_ns = _ms_to_ns(common_end_ms, "common_end_ms", error_cls=error_cls)
    if reader_a is not None and reader_b is not None:
        try:
            can_res = diff_can_logs(
                reader_a,
                reader_b,
                from_ns=0,
                to_ns=common_end_ns,
                max_diffs=max_can,
            )
        except CanLogError as exc:
            raise error_cls(str(exc)) from exc
        can_block_out: dict[str, Any] = {
            "source_before": "can_log",
            "source_after": "can_log",
            "scan_limited": bool(can_res["scan_limited"]),
            "requested_evicted_before": bool(can_res["requested_evicted_before"]),
            "requested_evicted_after": bool(can_res["requested_evicted_after"]),
            "only_before": can_res["only_before"],
            "only_after": can_res["only_after"],
            "total_before": int(can_res["total_before"]),
            "total_after": int(can_res["total_after"]),
            "total": int(can_res["total"]),
            "limit": max_can,
            "truncated": bool(can_res["truncated"]),
        }
        can_diff_total = int(can_res["total"])
        can_evicted_before = bool(can_res["requested_evicted_before"])
        can_evicted_after = bool(can_res["requested_evicted_after"])
        can_scan_limited = bool(can_res["scan_limited"])
    else:
        can_scan_limited = False
        if reader_a is not None:
            can_source_before = "can_log"
            try:
                can_ca = reader_a.frame_counts_in_range(0, common_end_ns)
                can_evicted_before = _reader_evicted_in_range(reader_a, 0, common_end_ns)
            except CanLogError as exc:
                raise error_cls(str(exc)) from exc
        else:
            can_source_before = "inline_preview"
            can_ca = Counter(
                (fr["at_ms"], fr["network"], fr["id"], fr["extended"], fr["dlc"], fr["data"], fr["rtr"], fr["fd"])
                for fr in before._can_frames
                if 0.0 <= fr["at_ms"] <= common_end_ms
            )
            can_evicted_before = before._inline_can_evicted_in_range(common_end_ms)

        if reader_b is not None:
            can_source_after = "can_log"
            try:
                can_cb = reader_b.frame_counts_in_range(0, common_end_ns)
                can_evicted_after = _reader_evicted_in_range(reader_b, 0, common_end_ns)
            except CanLogError as exc:
                raise error_cls(str(exc)) from exc
        else:
            can_source_after = "inline_preview"
            can_cb = Counter(
                (fr["at_ms"], fr["network"], fr["id"], fr["extended"], fr["dlc"], fr["data"], fr["rtr"], fr["fd"])
                for fr in after._can_frames
                if 0.0 <= fr["at_ms"] <= common_end_ms
            )
            can_evicted_after = after._inline_can_evicted_in_range(common_end_ms)

        can_only_before: list[dict[str, Any]] = []
        can_only_after: list[dict[str, Any]] = []
        for key, count in (can_ca - can_cb).items():
            for _ in range(count):
                can_only_before.append({
                    "at_ms": key[0],
                    "network": key[1],
                    "id": key[2],
                    "id_hex": _format_can_id_hex(key[2], key[3]),
                    "extended": key[3],
                    "dlc": key[4],
                    "data": key[5],
                    "rtr": key[6],
                    "fd": key[7],
                })
        for key, count in (can_cb - can_ca).items():
            for _ in range(count):
                can_only_after.append({
                    "at_ms": key[0],
                    "network": key[1],
                    "id": key[2],
                    "id_hex": _format_can_id_hex(key[2], key[3]),
                    "extended": key[3],
                    "dlc": key[4],
                    "data": key[5],
                    "rtr": key[6],
                    "fd": key[7],
                })
        can_only_before.sort(key=lambda f: (f["at_ms"], f["network"], f["id"], f["data"]))
        can_only_after.sort(key=lambda f: (f["at_ms"], f["network"], f["id"], f["data"]))
        can_diff_total = len(can_only_before) + len(can_only_after)
        can_block_out = {
            "source_before": can_source_before,
            "source_after": can_source_after,
            "scan_limited": False,
            "requested_evicted_before": can_evicted_before,
            "requested_evicted_after": can_evicted_after,
            "only_before": can_only_before[:max_can],
            "only_after": can_only_after[:max_can],
            "total_before": len(can_only_before),
            "total_after": len(can_only_after),
            "total": can_diff_total,
            "limit": max_can,
            "truncated": len(can_only_before) > max_can or len(can_only_after) > max_can,
        }

    # Selective communication fault differences (filtered by participants when given).
    faults_a_list = [
        f for f in before._faults if part_filter is None or f["participant"] in part_filter
    ]
    faults_b_list = [
        f for f in after._faults if part_filter is None or f["participant"] in part_filter
    ]
    faults_only_before, faults_only_after = _diff_fault_lists(faults_a_list, faults_b_list)
    faults_diff_total = len(faults_only_before) + len(faults_only_after)

    # Participant generation differences (filtered by participants when given).
    pg_a_list = [
        pg for pg in before._peer_generations if part_filter is None or pg["participant"] in part_filter
    ]
    pg_b_list = [
        pg for pg in after._peer_generations if part_filter is None or pg["participant"] in part_filter
    ]
    peer_gen_diffs = _diff_peer_generations(pg_a_list, pg_b_list, atol=atol, rtol=rtol)

    end_close, _, _ = _values_close(end_a, end_b, atol=atol, rtol=rtol)
    end_equal = end_close and (
        (before._recorded_to_ms is None) == (after._recorded_to_ms is None)
    )
    identical = (
        end_equal
        and before_status == after_status
        and scenario_failure_diff is None
        and not step_diffs
        and not added_variables
        and not removed_variables
        and not diverged
        and not avail_diverged
        and not gap_diffs
        and not peer_gen_diffs
        and ev_diff_total == 0
        and can_diff_total == 0
        and not can_scan_limited
        and not can_evicted_before
        and not can_evicted_after
        and faults_diff_total == 0
    )

    result = {
        "identical": identical,
        "before_recorded_to_ms": before._recorded_to_ms,
        "after_recorded_to_ms": after._recorded_to_ms,
        "common_end_ms": common_end_ms,
        "end_time_diff_ms": end_time_diff_ms,
        "before_status": before_status,
        "after_status": after_status,
        "scenario_failure_diff": scenario_failure_diff,
        "step_diffs": step_diffs,
        "added_variables": added_variables,
        "removed_variables": removed_variables,
        "variables": {
            "items": diverged[:max_variables],
            "total": len(diverged),
            "limit": max_variables,
            "truncated": len(diverged) > max_variables,
        },
        "availability": {
            "items": avail_diverged[:max_variables],
            "total": len(avail_diverged),
            "limit": max_variables,
            "truncated": len(avail_diverged) > max_variables,
        },
        "gaps": {
            "items": gap_diffs[:max_variables],
            "total": len(gap_diffs),
            "limit": max_variables,
            "truncated": len(gap_diffs) > max_variables,
        },
        "peer_generations": {
            "items": peer_gen_diffs[:max_variables],
            "total": len(peer_gen_diffs),
            "limit": max_variables,
            "truncated": len(peer_gen_diffs) > max_variables,
        },
        "events": {
            "only_before": ev_only_before[:max_events],
            "only_after": ev_only_after[:max_events],
            "total_before": len(ev_only_before),
            "total_after": len(ev_only_after),
            "total": ev_diff_total,
            "limit": max_events,
            "truncated": len(ev_only_before) > max_events or len(ev_only_after) > max_events,
        },
        "can": can_block_out,
        "faults": {
            "only_before": faults_only_before[:max_faults],
            "only_after": faults_only_after[:max_faults],
            "total_before": len(faults_only_before),
            "total_after": len(faults_only_after),
            "total": faults_diff_total,
            "limit": max_faults,
            "truncated": len(faults_only_before) > max_faults or len(faults_only_after) > max_faults,
        },
    }
    diff_reasons = _DiffReasons(
        scenario_failure_fields=frozenset(sc_fail_reasons),
        steps=step_reasons_map,
    )
    return result, diff_reasons


def _diff_timeline_pair(
    before: Timeline,
    after: Timeline,
    *,
    error_cls: type[Exception],
    is_wall_clock: Callable[[str], bool],
    normalize_filter: Callable[[Union[str, Sequence[str], None], str], set[str] | None],
    atol: float,
    rtol: float,
    variables: Union[str, Sequence[str], None] = None,
    participants: Union[str, Sequence[str], None] = None,
    exclude_wall_clock: bool = True,
    max_variables: int = 50,
    max_events: int = 20,
    max_can: int = 20,
    max_faults: int = 20,
) -> dict[str, Any]:
    """Compare ``before`` and ``after`` ``Timeline`` instances over their common virtual-time range."""
    result, _ = _diff_timeline_pair_with_reasons(
        before,
        after,
        error_cls=error_cls,
        is_wall_clock=is_wall_clock,
        normalize_filter=normalize_filter,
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


def _coerce_timeline(
    source: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    timeline_cls: type[Timeline],
    error_cls: type[Exception],
) -> Timeline:
    if isinstance(source, timeline_cls):
        return source
    if isinstance(source, Mapping):
        return timeline_cls.from_dict(source)
    if isinstance(source, (str, os.PathLike)):
        return timeline_cls.load(source)
    raise error_cls(f"expected Timeline, path, or dict, got {type(source).__name__}")


def _diff_timelines_with_reasons(
    before: Union[Timeline, _PathLike, Mapping[str, Any]],
    after: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    timeline_cls: type[Timeline],
    error_cls: type[Exception],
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
    tl_before = _coerce_timeline(before, timeline_cls=timeline_cls, error_cls=error_cls)
    try:
        tl_after = _coerce_timeline(after, timeline_cls=timeline_cls, error_cls=error_cls)
    except BaseException:
        if not isinstance(before, timeline_cls):
            tl_before.close()
        raise
    try:
        return tl_before._diff_with_reasons(
            tl_after,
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
    finally:
        if not isinstance(before, timeline_cls):
            tl_before.close()
        if not isinstance(after, timeline_cls):
            tl_after.close()


def _diff_timelines(
    before: Union[Timeline, _PathLike, Mapping[str, Any]],
    after: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    timeline_cls: type[Timeline],
    error_cls: type[Exception],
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
    result, _ = _diff_timelines_with_reasons(
        before,
        after,
        timeline_cls=timeline_cls,
        error_cls=error_cls,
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
