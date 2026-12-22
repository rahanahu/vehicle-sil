# SPDX-License-Identifier: MIT
"""Local R05 judgment and CLI helpers shared by the C2 launch_control examples.

Standard-library and offline `vehicle_sil_control` (`Timeline`) only (`python3 -S` safe, zero gRPC
imports). Not part of the public SDK API.
"""
from __future__ import annotations

import argparse
from fractions import Fraction
import json
import math
import os
import pathlib
import re
from typing import Any, Mapping, Sequence

from vehicle_sil_control import Timeline

# Keep leading whitespace on variable names (R04 space-padded names) while trimming space before op.
_EXPECT_RE = re.compile(r"^([^<>=!~]+?)\s*(~=|>=|<=|==|!=|>|<|=)\s*(.+?)\s*$")
_NEAR_RE = re.compile(r"^(.+?)\s*(?:\+-|±)\s*(.+)$")
_DECIMAL_INT_RE = re.compile(r"^[+-]?\d(?:_?\d)*$")
_RADIX_INT_RE = re.compile(
    r"^[+-]?0(?:[xX](?:_?[0-9a-fA-F])+|[oO](?:_?[0-7])+|[bB](?:_?[01])+)$"
)
_REUSABLE_LAUNCHER_STATES = frozenset(("ready", "unprepared"))


def write_json_atomic(path: pathlib.Path, payload: Any) -> None:
    """Write JSON atomically via a sibling `.tmp` file and `os.replace`."""
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def add_observation_args(parser: argparse.ArgumentParser) -> None:
    """Register shared R05 required-observation CLI options on `parser`."""
    parser.add_argument("--require-var", action="append", default=[], help="required sampled variable (repeatable)")
    parser.add_argument("--require-active-var", action="append", default=[], help="variable requiring availability=='active'")
    parser.add_argument("--check-at-ms", action="append", type=float, default=[], help="check timestamp in ms (repeatable)")
    parser.add_argument("--from-ms", type=float, default=None, help="required observation window start (ms)")
    parser.add_argument("--to-ms", type=float, default=None, help="required observation window end (ms)")
    parser.add_argument(
        "--min-samples",
        action="append",
        default=[],
        help="minimum whole-run sample count as VAR=N (repeatable for distinct variables; duplicate VAR is rejected)",
    )
    parser.add_argument("--expect", action="append", default=[], help="expectation VAR<op>VALUE (e.g. Hydraulic.pressure>=150)")


def parse_observation_args(args: argparse.Namespace) -> dict[str, Any]:
    """Parse shared observation CLI arguments into a normalized dictionary."""
    min_samples: dict[str, int] = {}
    for spec in args.min_samples:
        var, count = parse_min_samples(spec)
        if var in min_samples:
            raise ValueError(
                f"duplicate --min-samples for variable {var!r} "
                f"(already {min_samples[var]}, got {count})"
            )
        min_samples[var] = count
    expectations = [parse_expectation(spec) for spec in args.expect]
    required = derive_required_variables(
        args.require_var,
        require_active=args.require_active_var,
        min_samples=min_samples,
        expectations=expectations,
    )
    return {
        "required": required,
        "require_active": list(args.require_active_var),
        "check_at_ms": list(args.check_at_ms),
        "from_ms": args.from_ms,
        "to_ms": args.to_ms,
        "min_samples": min_samples,
        "expectations": expectations,
        "has_time_flags": bool(args.check_at_ms or args.from_ms is not None or args.to_ms is not None),
    }


def _is_finite_number(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, (int, float)) and (
        not isinstance(value, float) or math.isfinite(value)
    )


def _valid_time_ms(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    try:
        fval = float(value)
    except OverflowError:
        return None
    if not math.isfinite(fval) or fval < 0.0:
        return None
    return 0.0 if fval == 0.0 else fval


def time_ns_to_ms(time_ns: Any) -> float | None:
    """Convert a non-negative integer nanosecond timestamp to finite float ms, or None."""
    if isinstance(time_ns, bool) or not isinstance(time_ns, int) or time_ns < 0:
        return None
    try:
        t_ms = time_ns / 1_000_000.0
    except OverflowError:
        return None
    if not math.isfinite(t_ms) or t_ms < 0.0:
        return None
    return 0.0 if t_ms == 0.0 else t_ms


def format_time_key(when: float) -> str:
    """Format a finite non-negative timestamp losslessly without `%g` rounding collisions."""
    normalized = 0.0 if when == 0.0 else float(when)
    return str(int(normalized)) if normalized.is_integer() else repr(normalized)


def _time_ns_matches_ms(time_ns: int, at_ms: Any) -> bool:
    if isinstance(at_ms, bool):
        return False
    if isinstance(at_ms, int):
        return at_ms >= 0 and at_ms * 1_000_000 == time_ns
    valid = _valid_time_ms(at_ms)
    return valid is not None and Fraction(time_ns) == Fraction(str(valid)) * 1_000_000


def derive_required_variables(
    require_vars: Sequence[str],
    *,
    require_active: Sequence[str] = (),
    min_samples: Mapping[str, int] | None = None,
    expectations: Sequence[Mapping[str, Any]] = (),
) -> list[str]:
    """Derive the order-preserving deduplicated union of declared observation variables."""
    result: list[str] = []
    seen: set[str] = set()
    for var in (
        *require_vars,
        *require_active,
        *(min_samples.keys() if min_samples else ()),
        *(e.get("variable") for e in expectations if isinstance(e, Mapping)),
    ):
        if isinstance(var, str) and var not in seen:
            seen.add(var)
            result.append(var)
    return result


def parse_scalar(raw: str) -> bool | int | float | str:
    """Parse a CLI scalar literal (bool, int, finite float, or non-empty string)."""
    text = raw.strip()
    if not text:
        raise ValueError("scalar value must not be empty")
    if text.lower() in ("true", "false"):
        return text.lower() == "true"
    if _DECIMAL_INT_RE.fullmatch(text):
        try:
            return int(text, 10)
        except ValueError:
            raise ValueError(f"integer value exceeds conversion limit: {raw!r}") from None
    if _RADIX_INT_RE.fullmatch(text):
        try:
            return int(text, 0)
        except ValueError:
            raise ValueError(f"invalid integer literal: {raw!r}") from None
    try:
        val = float(text)
    except ValueError:
        return text
    if not math.isfinite(val):
        raise ValueError(f"expected finite number, got {raw!r}")
    return val


def parse_min_samples(spec: str) -> tuple[str, int]:
    """Parse `VAR=N` into `(variable, min_count)` with `min_count >= 1`."""
    if "=" not in spec:
        raise ValueError(f"min-samples spec must be VAR=N, got {spec!r}")
    var, raw_count = spec.split("=", 1)
    if not var.strip():
        raise ValueError(f"variable name must not be empty in {spec!r}")
    try:
        count = int(raw_count.strip(), 10)
    except ValueError as exc:
        raise ValueError(f"sample count must be a positive integer in {spec!r}") from exc
    if count <= 0:
        raise ValueError(f"sample count must be >= 1 in {spec!r}")
    return var, count


def parse_expectation(spec: str) -> dict[str, Any]:
    """Parse `VAR<op>VALUE` (e.g. `Hydraulic.pressure>=150`, `Engine.engine.speed~=1800+-10`)."""
    match = _EXPECT_RE.match(spec)
    if match is None:
        raise ValueError(
            f"invalid expectation {spec!r}; expected VAR<op>VALUE "
            "(operators: ==, !=, >=, <=, >, <, ~=VAL+-TOL)"
        )
    var, op, rhs = match.group(1), match.group(2), match.group(3)
    if not var.strip():
        raise ValueError(f"variable name must not be empty in expectation {spec!r}")
    op = "==" if op == "=" else op
    tolerance: int | float | None = None
    if op == "~=":
        near_match = _NEAR_RE.match(rhs)
        if near_match is None:
            raise ValueError(f"near expectation must use ~=VALUE+-TOL, got {spec!r}")
        expected = parse_scalar(near_match.group(1))
        tol_parsed = parse_scalar(near_match.group(2))
        if not _is_finite_number(expected) or not _is_finite_number(tol_parsed) or tol_parsed < 0:
            raise ValueError(f"near expectation requires finite numeric value and tolerance >= 0: {spec!r}")
        tolerance = tol_parsed
    else:
        expected = parse_scalar(rhs)
        if op in (">=", "<=", ">", "<") and not _is_finite_number(expected):
            raise ValueError(f"ordering expectation {op!r} requires a finite number: {spec!r}")
    return {"variable": var, "op": op, "expected": expected, "tolerance": tolerance}


def evaluate_expectation(actual: Any, expectation: Mapping[str, Any]) -> bool:
    """Evaluate one structured expectation against an observed scalar value."""
    op, expected, tolerance = expectation["op"], expectation["expected"], expectation.get("tolerance")
    if actual is None:
        return False
    if isinstance(expected, (bool, str)) or isinstance(actual, (bool, str)):
        if op == "==":
            return type(actual) is type(expected) and actual == expected
        if op == "!=":
            return type(actual) is type(expected) and actual != expected
        return False
    if not _is_finite_number(actual) or not _is_finite_number(expected):
        return False
    left, right = Fraction(actual), Fraction(expected)
    if op == "~=":
        return _is_finite_number(tolerance) and tolerance >= 0 and abs(left - right) <= Fraction(tolerance)
    cmp_ops = {"==": left == right, "!=": left != right, ">=": left >= right, "<=": left <= right, ">": left > right, "<": left < right}
    if op not in cmp_ops:
        raise ValueError(f"unsupported expectation operator {op!r}")
    return cmp_ops[op]


def values_equal(left: Any, right: Any, *, atol: float = 0.0) -> bool:
    """Compare two observed scalar values without confusing bool and int."""
    if not _is_finite_number(atol) or atol < 0:
        return False
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) or isinstance(right, (int, float)):
        if not (_is_finite_number(left) and _is_finite_number(right)):
            return False
        return Fraction(left) == Fraction(right) if atol == 0.0 else abs(Fraction(left) - Fraction(right)) <= Fraction(atol)
    return left == right


def _inconclusive_result(missing_issues: list[str], *, recorded_to_ms: Any = None, checked_times_ms: Sequence[float] = ()) -> dict[str, Any]:
    return {
        "ok": False, "observable": False, "expectations_met": False, "status": "INCONCLUSIVE",
        "recorded_to_ms": recorded_to_ms, "checked_times_ms": list(checked_times_ms),
        "values": {}, "missing_issues": missing_issues, "value_failures": [],
    }


def _append_unique(items: list[str], message: str) -> None:
    if message not in items:
        items.append(message)


def _validate_inputs(
    required: Sequence[str],
    require_active: Sequence[str],
    min_samples: Mapping[str, int] | None,
    expectations: Sequence[Mapping[str, Any]],
    missing_issues: list[str],
) -> tuple[list[str], list[str], dict[str, int], list[str]]:
    def _clean_names(raw: Sequence[str], label: str) -> list[str]:
        out: list[str] = []
        for item in raw:
            if not isinstance(item, str) or not item.strip():
                missing_issues.append(f"invalid_{label}_variable: {item!r}")
            elif item not in out:
                out.append(item)
        return out

    req_list = _clean_names(required, "required")
    active_list = _clean_names(require_active, "active")
    min_sample_map: dict[str, int] = {}
    for var, count in (min_samples or {}).items():
        if not isinstance(var, str) or not var.strip():
            missing_issues.append(f"invalid_min_samples_variable: {var!r}")
        elif isinstance(count, bool) or not isinstance(count, int) or count <= 0:
            missing_issues.append(f"invalid_min_samples_count: {var}={count!r}")
        else:
            min_sample_map[var] = count
    valid_exps: list[Mapping[str, Any]] = []
    for exp in expectations:
        exp_var = exp.get("variable") if isinstance(exp, Mapping) else None
        if not isinstance(exp_var, str) or not exp_var.strip():
            missing_issues.append(f"invalid_expectation_variable: {exp_var!r}")
        else:
            valid_exps.append(exp)
    all_vars = derive_required_variables(req_list, require_active=active_list, min_samples=min_sample_map, expectations=valid_exps)
    return req_list, active_list, min_sample_map, all_vars


def _validate_times(
    recorded_end: float,
    check_at_ms: Sequence[float] | float | None,
    from_ms: float | None,
    to_ms: float | None,
    expectations: Sequence[Mapping[str, Any]],
) -> tuple[float | None, float | None, list[float], list[float], list[str]]:
    issues: list[str] = []
    v_from = _valid_time_ms(from_ms) if from_ms is not None else None
    if from_ms is not None and v_from is None:
        issues.append(f"invalid_from_ms: {from_ms!r}")
    v_to = _valid_time_ms(to_ms) if to_ms is not None else None
    if to_ms is not None and v_to is None:
        issues.append(f"invalid_to_ms: {to_ms!r}")
    if v_from is not None and v_to is not None and v_from > v_to:
        issues.append(f"invalid_range: from_ms ({from_ms}) > to_ms ({to_ms})")

    default_time = [v_to] if v_to is not None else [recorded_end]
    times: list[float] = []
    if check_at_ms is None:
        times = default_time
    elif isinstance(check_at_ms, bool) or isinstance(check_at_ms, (str, bytes)):
        issues.append(f"invalid_check_at_ms: {check_at_ms!r}")
    elif isinstance(check_at_ms, (int, float)):
        tf = _valid_time_ms(check_at_ms)
        if tf is None:
            issues.append(f"invalid_check_at_ms: {check_at_ms!r}")
        else:
            times = [tf]
    elif isinstance(check_at_ms, Sequence):
        for t in check_at_ms:
            tf = _valid_time_ms(t)
            if tf is None:
                issues.append(f"invalid_check_at_ms: {t!r}")
            elif tf not in times:
                times.append(tf)
        if not times and not issues:
            times = default_time
    else:
        issues.append(f"invalid_check_at_ms: {check_at_ms!r}")

    exp_times: list[float] = []
    for exp in expectations:
        if not isinstance(exp, Mapping):
            issues.append(f"invalid_expectation: {exp!r}")
        elif exp.get("at_ms") is not None:
            tf = _valid_time_ms(exp["at_ms"])
            if tf is None:
                issues.append(f"invalid_expectation_at_ms: {exp.get('variable')!r} at_ms={exp['at_ms']!r}")
            else:
                exp_times.append(tf)
    return v_from, v_to, times, exp_times, issues


def _sampled_map(window: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
    return {e["variable"]: e for e in window.get("series", ()) if e.get("source") == "sampled"}


def _check_interval_coverage(
    timeline: Timeline,
    all_vars: Sequence[str],
    active_set: set[str],
    win_from: float,
    win_to: float,
    missing_issues: list[str],
) -> set[str]:
    """Verify full [win_from, win_to] coverage, gaps, mid-interval nulls, and active availability."""
    win = timeline.window(from_ms=win_from, to_ms=win_to, variables=all_vars, include_events=False, include_can=False, limit=1)
    sampled = _sampled_map(win)
    max_needed = max(
        (
            max(
                int(e.get("total", 1)) if e.get("truncated") else 1,
                int(e.get("availability_total", 1)) if (v in active_set and e.get("availability_truncated")) else 1,
            )
            for v, e in sampled.items()
        ),
        default=1,
    )
    if max_needed > 1:
        win = timeline.window(from_ms=win_from, to_ms=win_to, variables=all_vars, include_events=False, include_can=False, limit=max_needed)
        sampled = _sampled_map(win)

    for var in all_vars:
        entry = sampled.get(var)
        if entry is None:
            _append_unique(missing_issues, f"missing_sampled_series: {var}")
            continue
        if entry.get("dropped_gaps"):
            _append_unique(missing_issues, f"dropped_gaps: {var}")
        initial = entry.get("initial")
        if initial is None or initial.get("value") is None:
            _append_unique(missing_issues, f"unobservable_interval_start: {var} at {format_time_key(win_from)} ms")
        if timeline.value_at(var, win_to, kind="sampled") is None:
            _append_unique(missing_issues, f"unobservable_interval_end: {var} at {format_time_key(win_to)} ms")
        for pt in entry.get("points", ()):
            if pt.get("value") is None:
                pt_t = _valid_time_ms(pt.get("at_ms"))
                pt_label = format_time_key(pt_t) if pt_t is not None else repr(pt.get("at_ms"))
                _append_unique(missing_issues, f"null_value_in_interval: {var} at {pt_label} ms")
                break
        if var in active_set:
            if entry.get("availability_dropped_gaps"):
                _append_unique(missing_issues, f"availability_dropped_gaps: {var}")
            for label, state in (
                (format_time_key(win_from), entry.get("initial_availability")),
                (format_time_key(win_to), timeline.availability_at(var, win_to)),
            ):
                if state != "active":
                    _append_unique(missing_issues, f"availability_not_active: {var} at {label} ms (availability={state!r})")
            for av in entry.get("availability", ()):
                if av.get("state") != "active":
                    av_t = _valid_time_ms(av.get("at_ms"))
                    av_label = format_time_key(av_t) if av_t is not None else repr(av.get("at_ms"))
                    _append_unique(missing_issues, f"availability_not_active_in_interval: {var} at {av_label} ms (availability={av.get('state')!r})")
                    break
    return set(sampled.keys())


def _check_point_gaps(
    timeline: Timeline,
    variables: Sequence[str],
    active_set: set[str],
    when: float,
    missing_issues: list[str],
    *,
    record_missing_series: bool,
) -> set[str]:
    win = timeline.window(from_ms=when, to_ms=when, variables=variables, include_events=False, include_can=False, limit=0)
    sampled = _sampled_map(win)
    for var in variables:
        entry = sampled.get(var)
        if entry is None:
            if record_missing_series:
                _append_unique(missing_issues, f"missing_sampled_series: {var}")
            continue
        if entry.get("dropped_gaps"):
            _append_unique(missing_issues, f"dropped_gaps: {var}")
        if var in active_set and entry.get("availability_dropped_gaps"):
            _append_unique(missing_issues, f"availability_dropped_gaps: {var}")
    return set(sampled.keys())


def _check_min_samples(timeline: Timeline, min_sample_map: Mapping[str, int], missing_issues: list[str]) -> None:
    if not min_sample_map:
        return
    stats = timeline.stats(variables=list(min_sample_map.keys()))
    by_name = {item["name"]: item for item in stats.get("items", ()) if item.get("source") == "sampled"}
    for var, min_count in min_sample_map.items():
        item = by_name.get(var)
        actual = None if item is None else item.get("samples")
        if isinstance(actual, bool) or not isinstance(actual, int):
            missing_issues.append(f"missing_sample_count: {var} (stats.samples={actual!r})")
        elif actual < min_count:
            missing_issues.append(f"insufficient_samples: {var} samples={actual} < expected_min={min_count}")
        if item is not None and item.get("dropped_gaps"):
            missing_issues.append(f"dropped_gaps_whole_run: {var}")


def verify_timeline_observations(
    timeline: Timeline,
    required: Sequence[str],
    *,
    check_at_ms: Sequence[float] | float | None = None,
    from_ms: float | None = None,
    to_ms: float | None = None,
    require_active: Sequence[str] = (),
    min_samples: Mapping[str, int] | None = None,
    expectations: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Verify pre-declared required observations on a `Timeline` (R05).

    Distinguishes missing/unobservable evidence (`INCONCLUSIVE`) from observed values failing an
    expectation (`FAIL`). Accepts valid ZOH constant intervals and never infers physical sample
    counts from Timeline change-point `points` or `window.total`.
    """
    missing_issues: list[str] = []
    value_failures: list[str] = []

    req_list, active_list, min_sample_map, all_vars = _validate_inputs(
        required, require_active, min_samples, expectations, missing_issues
    )
    if not req_list:
        missing_issues.append("empty_required_variables: at least one required variable must be declared")
        return _inconclusive_result(missing_issues)

    recorded_to_ms = timeline.summary().get("recorded_to_ms")
    if not _is_finite_number(recorded_to_ms):
        missing_issues.append("empty_timeline: recorded_to_ms is null")
        return _inconclusive_result(missing_issues, recorded_to_ms=recorded_to_ms)
    recorded_end = float(recorded_to_ms)

    v_from, v_to, times, exp_extra_times, time_issues = _validate_times(
        recorded_end, check_at_ms, from_ms, to_ms, expectations
    )
    if time_issues:
        missing_issues.extend(time_issues)
        return _inconclusive_result(missing_issues, recorded_to_ms=recorded_end, checked_times_ms=times)

    horizon = [*times, *exp_extra_times, *(t for t in (v_from, v_to) if t is not None)]
    required_end = max(horizon)
    if recorded_end < required_end:
        missing_issues.append(
            f"recording_short: recorded_to_ms={format_time_key(recorded_end)} < required {format_time_key(required_end)} ms"
        )

    active_set = set(active_list)
    has_interval = v_from is not None or v_to is not None
    if has_interval:
        win_from = 0.0 if v_from is None else v_from
        win_to = max(win_from, recorded_end) if v_to is None else v_to
        sampled_vars = _check_interval_coverage(timeline, all_vars, active_set, win_from, win_to, missing_issues)
    else:
        win_from = win_to = None
        sampled_vars = _check_point_gaps(timeline, all_vars, active_set, times[0], missing_issues, record_missing_series=True)

    for idx, when in enumerate(times):
        if (win_from is None or win_to is None or when < win_from or when > win_to) and (has_interval or idx > 0):
            _check_point_gaps(timeline, all_vars, active_set, when, missing_issues, record_missing_series=False)

    observed_values: dict[str, dict[str, Any]] = {}
    for when in times:
        at_key = format_time_key(when)
        at_map: dict[str, Any] = {}
        for var in all_vars:
            if var not in sampled_vars:
                continue
            val = timeline.value_at(var, when, kind="sampled")
            if val is None:
                _append_unique(missing_issues, f"unobservable_value: {var} at {at_key} ms")
            else:
                at_map[var] = val
        observed_values[at_key] = at_map
        for var in active_list:
            if var in sampled_vars:
                avail = timeline.availability_at(var, when)
                if avail != "active":
                    _append_unique(missing_issues, f"availability_not_active: {var} at {at_key} ms (availability={avail!r})")

    _check_min_samples(timeline, min_sample_map, missing_issues)

    checked_exp_gaps: set[tuple[str, float]] = set()
    for exp in expectations:
        var = exp["variable"]
        if var not in sampled_vars:
            continue
        raw_at = exp.get("at_ms")
        exp_times = [_valid_time_ms(raw_at)] if raw_at is not None else times
        for when in exp_times:
            if when is None:
                continue
            if raw_at is not None and (win_from is None or win_to is None or when < win_from or when > win_to):
                if (var, when) not in checked_exp_gaps:
                    checked_exp_gaps.add((var, when))
                    _check_point_gaps(timeline, [var], active_set, when, missing_issues, record_missing_series=False)
            if raw_at is not None and var in active_set:
                avail = timeline.availability_at(var, when)
                if avail != "active":
                    _append_unique(missing_issues, f"availability_not_active: {var} at {format_time_key(when)} ms (availability={avail!r})")
            val = timeline.value_at(var, when, kind="sampled")
            if val is None:
                _append_unique(missing_issues, f"unobservable_value: {var} at {format_time_key(when)} ms")
            elif not evaluate_expectation(val, exp):
                tol = f"+-{exp['tolerance']}" if exp.get("tolerance") is not None else ""
                value_failures.append(
                    f"expectation_failed: {var} at {format_time_key(when)} ms was {val!r}, "
                    f"expected {exp['op']} {exp['expected']!r}{tol}"
                )

    observable = not missing_issues
    expectations_met = observable and not value_failures
    return {
        "ok": expectations_met,
        "observable": observable,
        "expectations_met": expectations_met,
        "status": "INCONCLUSIVE" if not observable else ("FAIL" if value_failures else "PASS"),
        "recorded_to_ms": recorded_end,
        "checked_times_ms": times,
        "values": observed_values,
        "missing_issues": missing_issues,
        "value_failures": value_failures,
    }


def _lookup_sample_value(ev_values: Mapping[str, Any], key: str, peer: str) -> tuple[bool, Any]:
    if key in ev_values:
        return True, ev_values[key]
    if peer:
        prefix = f"{peer}."
        alt = key[len(prefix):] if key.startswith(prefix) else f"{prefix}{key}"
        if alt in ev_values:
            return True, ev_values[alt]
    return False, None


def verify_sample_evidence(
    evidence: Mapping[str, Any] | None,
    *,
    expected_run: str,
    expected_peer: str,
    expected_time_ns: int | None = None,
    required_value_keys: Sequence[str] = (),
    expected_values: Mapping[str, Any] | None = None,
    expectations: Sequence[Mapping[str, Any]] = (),
    expected_incarnation: str | None = None,
    expected_connection_id: int | None = None,
    min_sequence: int = 1,
    atol: float = 0.0,
) -> dict[str, Any]:
    """Validate exact physical sample evidence (A6 `Sample` or scenario decision record)."""
    issues: list[str] = []
    if not isinstance(expected_run, str) or not expected_run:
        issues.append("invalid_expected_run: expected_run must be a non-empty string")
    if not isinstance(expected_peer, str) or not expected_peer:
        issues.append("invalid_expected_peer: expected_peer must be a non-empty string")
    if expected_time_ns is not None and time_ns_to_ms(expected_time_ns) is None:
        issues.append(f"invalid_expected_time_ns: {expected_time_ns!r}")
    if not isinstance(evidence, Mapping):
        issues.append("missing_sample_evidence: no sample evidence provided")
        return {"ok": False, "issues": issues}

    ev_run, ev_peer, ev_inc = evidence.get("run"), evidence.get("peer"), evidence.get("incarnation")
    if not isinstance(ev_run, str) or not ev_run:
        issues.append(f"invalid_run: {ev_run!r}")
    elif expected_run and ev_run != expected_run:
        issues.append(f"cross_run_evidence: evidence run {ev_run!r} != expected {expected_run!r}")
    if not isinstance(ev_peer, str) or not ev_peer:
        issues.append(f"invalid_peer: {ev_peer!r}")
    elif expected_peer and ev_peer != expected_peer:
        issues.append(f"peer_mismatch: evidence peer {ev_peer!r} != expected {expected_peer!r}")
    if not isinstance(ev_inc, str) or not ev_inc:
        issues.append(f"invalid_incarnation: {ev_inc!r}")
    elif expected_incarnation is not None and ev_inc != expected_incarnation:
        issues.append(f"incarnation_mismatch: evidence incarnation {ev_inc!r} != expected {expected_incarnation!r}")

    ev_conn, ev_seq = evidence.get("connection_id"), evidence.get("sequence")
    if isinstance(ev_conn, bool) or not isinstance(ev_conn, int) or ev_conn <= 0:
        issues.append(f"invalid_connection_id: {ev_conn!r}")
    elif expected_connection_id is not None and ev_conn != expected_connection_id:
        issues.append(f"connection_id_mismatch: evidence connection_id {ev_conn} != expected {expected_connection_id}")
    if isinstance(ev_seq, bool) or not isinstance(ev_seq, int) or ev_seq < min_sequence:
        issues.append(f"invalid_sequence: {ev_seq!r} (expected int >= {min_sequence})")

    raw_time_ns = evidence.get("time_ns") if evidence.get("time_ns") is not None else evidence.get("at_ns")
    valid_time_ns = raw_time_ns if time_ns_to_ms(raw_time_ns) is not None else None
    if valid_time_ns is None:
        issues.append(f"invalid_time_ns: {raw_time_ns!r}")
    elif expected_time_ns is not None and valid_time_ns != expected_time_ns:
        issues.append(f"time_mismatch: evidence time_ns {valid_time_ns} != expected {expected_time_ns}")

    eff_peer = expected_peer if (isinstance(expected_peer, str) and expected_peer) else (ev_peer if isinstance(ev_peer, str) else "")
    ev_values = evidence.get("values")
    if not isinstance(ev_values, Mapping) or not ev_values:
        issues.append("invalid_values: evidence values must be a non-empty mapping")
    elif not any(v is not None for v in ev_values.values()):
        issues.append("invalid_values: evidence values must contain at least one non-null value")
    else:
        for key in required_value_keys:
            found, val = _lookup_sample_value(ev_values, key, eff_peer)
            if not found or val is None:
                issues.append(f"missing_value_key: {key}")
            elif isinstance(val, float) and not math.isfinite(val):
                issues.append(f"invalid_value: {key} is non-finite ({val!r})")
        for key, exp_val in (expected_values or {}).items():
            found, val = _lookup_sample_value(ev_values, key, eff_peer)
            if not found or val is None:
                issues.append(f"missing_expected_value: {key}")
            elif not values_equal(val, exp_val, atol=atol):
                issues.append(f"value_mismatch: {key} was {val!r}, expected {exp_val!r}")
        for exp in expectations:
            if not isinstance(exp, Mapping):
                continue
            var = exp.get("variable")
            if not isinstance(var, str) or not var:
                continue
            exp_at = exp.get("at_ms")
            if exp_at is not None and valid_time_ns is not None and not _time_ns_matches_ms(valid_time_ns, exp_at):
                continue
            if not (var in ev_values or (bool(eff_peer) and var.startswith(f"{eff_peer}.")) or "." not in var):
                continue
            found, val = _lookup_sample_value(ev_values, var, eff_peer)
            if not found or val is None:
                issues.append(f"missing_expectation_value: {var}")
            elif not evaluate_expectation(val, exp):
                tol = f"+-{exp['tolerance']}" if exp.get("tolerance") is not None else ""
                issues.append(f"expectation_failed: {var} was {val!r}, expected {exp['op']} {exp['expected']!r}{tol}")

    return {"ok": not issues, "issues": issues}


def has_reap_unconfirmed(result: Mapping[str, Any] | None) -> tuple[bool, list[str]]:
    """Inspect a launcher result payload for top-level or per-participant `reap_unconfirmed`."""
    issues: list[str] = []
    if not isinstance(result, Mapping):
        return False, issues
    top = result.get("reap_unconfirmed")
    if top is True:
        issues.append("launcher reported reap_unconfirmed=True")
    elif top is not None and top is not False:
        issues.append(f"invalid reap_unconfirmed flag {top!r}")
    participants = result.get("participants")
    if isinstance(participants, Sequence) and not isinstance(participants, (str, bytes)):
        for entry in participants:
            if not isinstance(entry, Mapping):
                continue
            p_reap = entry.get("reap_unconfirmed")
            if p_reap is True:
                issues.append(f"participant {entry.get('name')!r} reported reap_unconfirmed=True")
            elif p_reap is not None and p_reap is not False:
                issues.append(f"participant {entry.get('name')!r} has invalid reap_unconfirmed flag {p_reap!r}")
    return (bool(issues), issues)


def confirm_run_reusable(run: Any, result: Mapping[str, Any] | None) -> tuple[bool, list[str]]:
    """Confirm cleanup and launcher readiness before starting a subsequent run in `Serve`."""
    issues: list[str] = []
    if not isinstance(result, Mapping):
        issues.append("missing settled result payload")
    else:
        issues.extend(has_reap_unconfirmed(result)[1])
    if getattr(run, "launcher_ends", None) is not False:
        issues.append(f"launcher_ends is {getattr(run, 'launcher_ends', None)!r}, expected False")

    status = getattr(run, "status", None)
    if not isinstance(status, Mapping):
        issues.append("run status missing after settlement")
    else:
        state = status.get("launcher_state")
        if state not in _REUSABLE_LAUNCHER_STATES:
            issues.append(f"launcher_state is {state!r}, expected one of {sorted(_REUSABLE_LAUNCHER_STATES)}")
        if "launcher_allowed" in status:
            allowed = status.get("launcher_allowed")
            run_allowed = allowed.get("run") if isinstance(allowed, Mapping) else None
            if not isinstance(run_allowed, Mapping):
                issues.append(f"launcher_allowed.run is {run_allowed!r}, expected mapping")
            elif run_allowed.get("ok") is not True:
                reason = run_allowed.get("reason")
                suffix = f" (reason={reason!r})" if reason else ""
                issues.append(f"launcher_allowed.run.ok is {run_allowed.get('ok')!r}, expected True{suffix}")
        if status.get("active_run_id") is not None:
            issues.append(f"lingering active_run_id {status.get('active_run_id')!r}")
    return (not issues, issues)
