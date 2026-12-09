# SPDX-License-Identifier: MIT
"""Standard-library-only timeline diff engine (internal helper for ``timeline.py``).

Compares two ``Timeline`` instances over their common virtual-time range without
copying or re-parsing timeline payloads, delegating sibling ``.canlog`` diffs to
``can_log.diff_can_logs()`` while remaining ``python -S`` safe.
"""
from __future__ import annotations

import bisect
from collections import Counter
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


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    if _is_strict_int(value):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _values_close(a: Any, b: Any, *, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
    """Compare two values with ``atol``/``rtol`` without IEEE-754 overflow.

    Returns ``(is_close, abs_diff_or_none, overflowed)`` where ``abs_diff_or_none`` is
    always a finite ``float`` or ``None`` (never ``inf`` or ``nan``).
    """
    if a is None and b is None:
        return True, None, False
    if a is None or b is None:
        return False, None, False
    if type(a) is bool or type(b) is bool:
        return (type(a) is type(b) and a == b), None, False
    if _is_finite_number(a) and _is_finite_number(b):
        # Exact arbitrary-precision path when both operands are strict ints.
        if _is_strict_int(a) and _is_strict_int(b):
            diff_int = abs(b - a)
            if diff_int == 0:
                return True, 0.0, False
            max_mag_int = max(abs(a), abs(b))
            try:
                diff_f = float(diff_int)
            except OverflowError:
                diff_f = math.inf
            if math.isfinite(diff_f):
                try:
                    max_f = float(max_mag_int)
                except OverflowError:
                    max_f = math.inf
                if math.isfinite(max_f):
                    tol = atol + rtol * max_f
                    return (True if math.isinf(tol) else diff_f <= tol), diff_f, False
                # max_f overflowed while diff_f is finite -> rtol > 0 gives infinite tolerance.
                if rtol > 0.0:
                    return True, diff_f, False
                return diff_f <= atol, diff_f, False
            # diff_int overflowed float: compare via bit-scaled ratio if rtol > 0.
            if rtol > 0.0:
                shift = max(diff_int.bit_length(), max_mag_int.bit_length()) - 512
                if shift > 0:
                    scaled_diff = float(diff_int >> shift)
                    scaled_max = float(max_mag_int >> shift)
                    return scaled_diff <= rtol * scaled_max, None, True
            return False, None, True

        try:
            fa = float(a)
            fb = float(b)
        except OverflowError:
            return False, None, True
        if not (math.isfinite(fa) and math.isfinite(fb)):
            return False, None, True
        diff = abs(fb - fa)
        if math.isfinite(diff):
            max_mag = max(abs(fa), abs(fb))
            tol = atol + rtol * max_mag
            is_close = True if math.isinf(tol) else diff <= tol
            return is_close, diff, False
        # Subtraction overflowed (e.g. 1e308 vs -1e308): halve both sides to stay finite.
        half_diff = abs((fb * 0.5) - (fa * 0.5))
        half_max = max(abs(fa * 0.5), abs(fb * 0.5))
        half_tol = (atol * 0.5) + rtol * half_max
        is_close = True if math.isinf(half_tol) else half_diff <= half_tol
        return is_close, None, True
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
    end_a = before.end_ms
    end_b = after.end_ms
    common_end_ms = min(end_a, end_b)
    end_time_diff_ms = end_b - end_a

    # Scenario status & step differences.
    before_status = before._scenario.get("status") if before._scenario is not None else None
    after_status = after._scenario.get("status") if after._scenario is not None else None

    steps_a = {
        (s["index"] if _is_strict_int(s.get("index")) else i + 1): s
        for i, s in enumerate(before._steps)
    }
    steps_b = {
        (s["index"] if _is_strict_int(s.get("index")) else i + 1): s
        for i, s in enumerate(after._steps)
    }
    step_diffs: list[dict[str, Any]] = []
    for idx in sorted(set(steps_a) | set(steps_b)):
        sa = steps_a.get(idx)
        sb = steps_b.get(idx)
        if sa is None:
            step_diffs.append({
                "index": idx,
                "change": "added",
                "kind": sb.get("kind") if sb else None,
                "text": sb.get("text") if sb else None,
                "before_status": None,
                "after_status": sb.get("status") if sb else None,
                "before_at_ms": None,
                "after_at_ms": sb.get("at_ms") if sb else None,
                "before_code": None,
                "after_code": sb.get("code") if sb else None,
            })
        elif sb is None:
            step_diffs.append({
                "index": idx,
                "change": "removed",
                "kind": sa.get("kind"),
                "text": sa.get("text"),
                "before_status": sa.get("status"),
                "after_status": None,
                "before_at_ms": sa.get("at_ms"),
                "after_at_ms": None,
                "before_code": sa.get("code"),
                "after_code": None,
            })
        else:
            at_a = sa.get("at_ms")
            at_b = sb.get("at_ms")
            at_same, _, _ = _values_close(at_a, at_b, atol=atol, rtol=rtol)
            if (
                sa.get("status") != sb.get("status")
                or sa.get("code") != sb.get("code")
                or not at_same
                or sa.get("kind") != sb.get("kind")
            ):
                step_diffs.append({
                    "index": idx,
                    "change": "changed",
                    "kind": sb.get("kind"),
                    "text": sb.get("text"),
                    "before_status": sa.get("status"),
                    "after_status": sb.get("status"),
                    "before_at_ms": at_a,
                    "after_at_ms": at_b,
                    "before_code": sa.get("code"),
                    "after_code": sb.get("code"),
                })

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
            if series_a is not None:
                for i in range(hi_a):
                    ts_set.add(series_a.times[i])
                for g in series_a.dropped_gaps:
                    if 0.0 <= g.from_ms <= common_end_ms:
                        ts_set.add(g.from_ms)
                    if g.before_ms is not None and 0.0 <= g.before_ms <= common_end_ms:
                        ts_set.add(g.before_ms)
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
                if series_b.source == "sampled" and series_b.last_ms is not None:
                    if 0.0 <= series_b.last_ms <= common_end_ms:
                        ts_set.add(series_b.last_ms)
                    if series_b.last_ms < common_end_ms:
                        has_early_horizon = True
            if has_early_horizon:
                ts_set.add(common_end_ms)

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
                })

    diverged.sort(key=lambda d: (d["first_divergence_ms"], d["variable"], d["source"]))

    # Event differences within [0, common_end_ms].
    part_filter = normalize_filter(participants, "participants")
    ev_a = [
        (ev["at_ms"], ev["participant"], ev["level"], ev["text"])
        for ev in before._events
        if 0.0 <= ev["at_ms"] <= common_end_ms
        and (part_filter is None or ev["participant"] in part_filter)
    ]
    ev_b = [
        (ev["at_ms"], ev["participant"], ev["level"], ev["text"])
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
            ev_only_before.append({
                "at_ms": key[0],
                "participant": key[1],
                "level": key[2],
                "text": key[3],
            })
    for key, count in (ev_cb - ev_ca).items():
        for _ in range(count):
            ev_only_after.append({
                "at_ms": key[0],
                "participant": key[1],
                "level": key[2],
                "text": key[3],
            })
    ev_only_before.sort(key=lambda e: (e["at_ms"], e["participant"], e["level"], e["text"]))
    ev_only_after.sort(key=lambda e: (e["at_ms"], e["participant"], e["level"], e["text"]))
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

    end_close, _, _ = _values_close(end_a, end_b, atol=atol, rtol=rtol)
    end_equal = end_close and (
        (before._recorded_to_ms is None) == (after._recorded_to_ms is None)
    )
    identical = (
        end_equal
        and before_status == after_status
        and not step_diffs
        and not added_variables
        and not removed_variables
        and not diverged
        and ev_diff_total == 0
        and can_diff_total == 0
        and not can_scan_limited
        and not can_evicted_before
        and not can_evicted_after
        and faults_diff_total == 0
    )

    return {
        "identical": identical,
        "before_recorded_to_ms": before._recorded_to_ms,
        "after_recorded_to_ms": after._recorded_to_ms,
        "common_end_ms": common_end_ms,
        "end_time_diff_ms": end_time_diff_ms,
        "before_status": before_status,
        "after_status": after_status,
        "step_diffs": step_diffs,
        "added_variables": added_variables,
        "removed_variables": removed_variables,
        "variables": {
            "items": diverged[:max_variables],
            "total": len(diverged),
            "limit": max_variables,
            "truncated": len(diverged) > max_variables,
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
    tl_before = _coerce_timeline(before, timeline_cls=timeline_cls, error_cls=error_cls)
    try:
        tl_after = _coerce_timeline(after, timeline_cls=timeline_cls, error_cls=error_cls)
    except BaseException:
        if not isinstance(before, timeline_cls):
            tl_before.close()
        raise
    try:
        return tl_before.diff(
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
