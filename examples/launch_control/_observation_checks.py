# SPDX-License-Identifier: MIT
"""Small local judgment helpers shared by the C2 launch_control examples.

Standard-library and offline `vehicle_sil_control` (`Timeline`) only (`python3 -S` safe, zero gRPC
imports). Not part of the public SDK API.
"""
from __future__ import annotations

from fractions import Fraction
import math
import re
from typing import Any, Mapping, Sequence

from vehicle_sil_control import Timeline

_EXPECT_RE = re.compile(r"^\s*([^<>=!~]+?)\s*(~=|>=|<=|==|!=|>|<|=)\s*(.+?)\s*$")
_NEAR_RE = re.compile(r"^(.+?)\s*(?:\+-|±)\s*(.+)$")


def _is_finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return not isinstance(value, float) or math.isfinite(value)


def _valid_time_ms(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    try:
        fval = float(value)
    except OverflowError:
        return None
    if not math.isfinite(fval) or fval < 0.0:
        return None
    return fval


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
    for var in require_vars:
        if var not in seen:
            seen.add(var)
            result.append(var)
    for var in (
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
    low = text.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    try:
        return int(text, 0)
    except ValueError:
        pass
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
    var = var.strip()
    if not var:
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
    var, op, rhs = match.group(1).strip(), match.group(2), match.group(3)
    if not var:
        raise ValueError(f"variable name must not be empty in expectation {spec!r}")
    if op == "=":
        op = "=="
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
    return {
        "variable": var,
        "op": op,
        "expected": expected,
        "tolerance": tolerance,
    }


def evaluate_expectation(actual: Any, expectation: Mapping[str, Any]) -> bool:
    """Evaluate one structured expectation against an observed scalar value."""
    op = expectation["op"]
    expected = expectation["expected"]
    tolerance = expectation.get("tolerance")
    if actual is None:
        return False
    if isinstance(expected, bool) or isinstance(actual, bool):
        if op == "==":
            return type(actual) is type(expected) and actual == expected
        if op == "!=":
            return type(actual) is type(expected) and actual != expected
        return False
    if isinstance(expected, str) or isinstance(actual, str):
        if op == "==":
            return isinstance(actual, str) and isinstance(expected, str) and actual == expected
        if op == "!=":
            return isinstance(actual, str) and isinstance(expected, str) and actual != expected
        return False
    if not _is_finite_number(actual) or not _is_finite_number(expected):
        return False
    left = Fraction(actual)
    right = Fraction(expected)
    if op == "==":
        return left == right
    if op == "!=":
        return left != right
    if op == ">=":
        return left >= right
    if op == "<=":
        return left <= right
    if op == ">":
        return left > right
    if op == "<":
        return left < right
    if op == "~=":
        if not _is_finite_number(tolerance) or tolerance < 0:
            return False
        return abs(left - right) <= Fraction(tolerance)
    raise ValueError(f"unsupported expectation operator {op!r}")


def values_equal(left: Any, right: Any, *, atol: float = 0.0) -> bool:
    """Compare two observed scalar values without confusing bool and int."""
    if not _is_finite_number(atol) or atol < 0:
        return False
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) or isinstance(right, (int, float)):
        if not (_is_finite_number(left) and _is_finite_number(right)):
            return False
        if atol == 0.0:
            return Fraction(left) == Fraction(right)
        return abs(Fraction(left) - Fraction(right)) <= Fraction(atol)
    return left == right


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

    Distinguishes missing/unobservable evidence (`status == "INCONCLUSIVE"`) from valid observed
    values that fail a pre-declared expectation (`status == "FAIL"`). Tolerates valid ZOH
    zero-change intervals where the held value is non-null and no gaps overlap. Never infers
    interval sample counts from Timeline change-point `points` or `window.total`.
    """
    missing_issues: list[str] = []
    value_failures: list[str] = []

    req_list: list[str] = []
    for raw_name in required:
        if not isinstance(raw_name, str) or not raw_name.strip():
            missing_issues.append(f"invalid_required_variable: {raw_name!r}")
        elif raw_name not in req_list:
            req_list.append(raw_name)

    if not req_list:
        missing_issues.append("empty_required_variables: at least one required variable must be declared")
        return {
            "ok": False,
            "observable": False,
            "expectations_met": False,
            "status": "INCONCLUSIVE",
            "recorded_to_ms": None,
            "checked_times_ms": [],
            "values": {},
            "missing_issues": missing_issues,
            "value_failures": value_failures,
        }

    active_list: list[str] = []
    for raw_name in require_active:
        if not isinstance(raw_name, str) or not raw_name.strip():
            missing_issues.append(f"invalid_active_variable: {raw_name!r}")
        elif raw_name not in active_list:
            active_list.append(raw_name)

    min_sample_map: dict[str, int] = {}
    if min_samples is not None:
        for var, count in min_samples.items():
            if not isinstance(var, str) or not var.strip():
                missing_issues.append(f"invalid_min_samples_variable: {var!r}")
                continue
            if isinstance(count, bool) or not isinstance(count, int) or count <= 0:
                missing_issues.append(f"invalid_min_samples_count: {var}={count!r}")
                continue
            min_sample_map[var] = count

    all_vars = list(req_list)
    for extra_var in (*active_list, *min_sample_map.keys()):
        if isinstance(extra_var, str) and extra_var and extra_var not in all_vars:
            all_vars.append(extra_var)
    for exp in expectations:
        exp_var = exp.get("variable") if isinstance(exp, Mapping) else None
        if not isinstance(exp_var, str) or not exp_var.strip():
            missing_issues.append(f"invalid_expectation_variable: {exp_var!r}")
        elif exp_var not in all_vars:
            all_vars.append(exp_var)

    summary = timeline.summary()
    recorded_to_ms = summary.get("recorded_to_ms")
    if not _is_finite_number(recorded_to_ms):
        missing_issues.append("empty_timeline: recorded_to_ms is null")
        return {
            "ok": False,
            "observable": False,
            "expectations_met": False,
            "status": "INCONCLUSIVE",
            "recorded_to_ms": recorded_to_ms,
            "checked_times_ms": [],
            "values": {},
            "missing_issues": missing_issues,
            "value_failures": value_failures,
        }
    recorded_end = float(recorded_to_ms)

    time_issues: list[str] = []
    valid_from_ms: float | None = None
    if from_ms is not None:
        valid_from_ms = _valid_time_ms(from_ms)
        if valid_from_ms is None:
            time_issues.append(f"invalid_from_ms: {from_ms!r}")

    valid_to_ms: float | None = None
    if to_ms is not None:
        valid_to_ms = _valid_time_ms(to_ms)
        if valid_to_ms is None:
            time_issues.append(f"invalid_to_ms: {to_ms!r}")

    if valid_from_ms is not None and valid_to_ms is not None and valid_from_ms > valid_to_ms:
        time_issues.append(f"invalid_range: from_ms ({from_ms}) > to_ms ({to_ms})")

    times: list[float] = []
    if check_at_ms is None:
        times = [valid_to_ms] if valid_to_ms is not None else [recorded_end]
    elif isinstance(check_at_ms, bool):
        time_issues.append(f"invalid_check_at_ms: {check_at_ms!r}")
    elif isinstance(check_at_ms, (int, float)):
        tf = _valid_time_ms(check_at_ms)
        if tf is None:
            time_issues.append(f"invalid_check_at_ms: {check_at_ms!r}")
        else:
            times = [tf]
    elif isinstance(check_at_ms, Sequence) and not isinstance(check_at_ms, (str, bytes)):
        for t in check_at_ms:
            tf = _valid_time_ms(t)
            if tf is None:
                time_issues.append(f"invalid_check_at_ms: {t!r}")
            elif tf not in times:
                times.append(tf)
        if not times and not time_issues:
            times = [valid_to_ms] if valid_to_ms is not None else [recorded_end]
    else:
        time_issues.append(f"invalid_check_at_ms: {check_at_ms!r}")

    exp_extra_times: list[float] = []
    for exp in expectations:
        if not isinstance(exp, Mapping):
            time_issues.append(f"invalid_expectation: {exp!r}")
            continue
        raw_at = exp.get("at_ms")
        if raw_at is not None:
            tf = _valid_time_ms(raw_at)
            if tf is None:
                time_issues.append(f"invalid_expectation_at_ms: {exp.get('variable')!r} at_ms={raw_at!r}")
            else:
                exp_extra_times.append(tf)

    if time_issues:
        missing_issues.extend(time_issues)
        return {
            "ok": False,
            "observable": False,
            "expectations_met": False,
            "status": "INCONCLUSIVE",
            "recorded_to_ms": recorded_end,
            "checked_times_ms": times,
            "values": {},
            "missing_issues": missing_issues,
            "value_failures": value_failures,
        }

    horizon_candidates = [*times, *exp_extra_times]
    if valid_to_ms is not None:
        horizon_candidates.append(valid_to_ms)
    if valid_from_ms is not None:
        horizon_candidates.append(valid_from_ms)
    required_end = max(horizon_candidates)
    if recorded_end < required_end:
        missing_issues.append(
            f"recording_short: recorded_to_ms={recorded_end:g} < required {required_end:g} ms"
        )

    win_from = valid_from_ms if valid_from_ms is not None else min(horizon_candidates)
    win_to = valid_to_ms if valid_to_ms is not None else max(horizon_candidates)
    if win_from > win_to:
        win_from, win_to = 0.0, recorded_end

    window = timeline.window(
        from_ms=win_from,
        to_ms=win_to,
        variables=all_vars,
        include_events=False,
        include_can=False,
        limit=1,
    )
    sampled = {
        entry["variable"]: entry
        for entry in window.get("series", [])
        if entry.get("source") == "sampled"
    }

    for var in all_vars:
        entry = sampled.get(var)
        if entry is None:
            missing_issues.append(f"missing_sampled_series: {var}")
            continue
        if entry.get("dropped_gaps"):
            missing_issues.append(f"dropped_gaps: {var}")
        if entry.get("availability_dropped_gaps"):
            missing_issues.append(f"availability_dropped_gaps: {var}")

    observed_values: dict[str, dict[str, Any]] = {}
    for when in times:
        at_key = f"{when:g}"
        at_map: dict[str, Any] = {}
        for var in all_vars:
            if var not in sampled:
                continue
            val = timeline.value_at(var, when, kind="sampled")
            if val is None:
                missing_issues.append(f"unobservable_value: {var} at {when:g} ms")
            else:
                at_map[var] = val
        observed_values[at_key] = at_map

    # Check active availability ONLY for variables explicitly declared in require_active.
    for when in times:
        for var in active_list:
            if var not in sampled:
                continue
            avail = timeline.availability_at(var, when)
            if avail != "active":
                missing_issues.append(
                    f"availability_not_active: {var} at {when:g} ms (availability={avail!r})"
                )

    # Check pre-declared whole-run total sample counts via stats.items[].samples (never from points).
    if min_sample_map:
        stats = timeline.stats(variables=list(min_sample_map.keys()))
        stats_by_name = {
            item["name"]: item
            for item in stats.get("items", [])
            if item.get("source") == "sampled"
        }
        for var, min_count in min_sample_map.items():
            item = stats_by_name.get(var)
            actual_samples = None if item is None else item.get("samples")
            if isinstance(actual_samples, bool) or not isinstance(actual_samples, int):
                missing_issues.append(
                    f"missing_sample_count: {var} (stats.samples={actual_samples!r})"
                )
            elif actual_samples < min_count:
                missing_issues.append(
                    f"insufficient_samples: {var} samples={actual_samples} < expected_min={min_count}"
                )
            if item is not None and item.get("dropped_gaps"):
                missing_issues.append(f"dropped_gaps_whole_run: {var}")

    for exp in expectations:
        var = exp["variable"]
        if var not in sampled:
            continue
        exp_times = [float(exp["at_ms"])] if exp.get("at_ms") is not None else times
        for when in exp_times:
            val = timeline.value_at(var, when, kind="sampled")
            if val is None:
                msg = f"unobservable_value: {var} at {when:g} ms"
                if msg not in missing_issues:
                    missing_issues.append(msg)
                continue
            if not evaluate_expectation(val, exp):
                tol_suffix = f"+-{exp['tolerance']}" if exp.get("tolerance") is not None else ""
                value_failures.append(
                    f"expectation_failed: {var} at {when:g} ms was {val!r}, "
                    f"expected {exp['op']} {exp['expected']!r}{tol_suffix}"
                )

    observable = len(missing_issues) == 0
    expectations_met = observable and len(value_failures) == 0
    status = "INCONCLUSIVE" if not observable else ("FAIL" if value_failures else "PASS")
    return {
        "ok": expectations_met,
        "observable": observable,
        "expectations_met": expectations_met,
        "status": status,
        "recorded_to_ms": recorded_end,
        "checked_times_ms": times,
        "values": observed_values,
        "missing_issues": missing_issues,
        "value_failures": value_failures,
    }


def _lookup_sample_value(ev_values: Mapping[str, Any], key: str, peer: str) -> tuple[bool, Any]:
    if key in ev_values:
        return True, ev_values[key]
    if peer and key.startswith(f"{peer}."):
        bare = key[len(peer) + 1:]
        if bare in ev_values:
            return True, ev_values[bare]
    if peer and "." not in key:
        qualified = f"{peer}.{key}"
        if qualified in ev_values:
            return True, ev_values[qualified]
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
) -> dict[str, Any]:
    """Validate exact physical sample evidence (A6 `Sample` or scenario decision record).

    Rejects missing evidence, cross-Run reuse (`evidence["run"] != expected_run`), peer/generation
    mismatch, non-positive sequence/connection_id, timestamp mismatch, empty values, and
    missing/wrong values or failed expectations.
    """
    issues: list[str] = []
    if not isinstance(expected_run, str) or not expected_run:
        issues.append("invalid_expected_run: expected_run must be a non-empty string")
    if not isinstance(expected_peer, str) or not expected_peer:
        issues.append("invalid_expected_peer: expected_peer must be a non-empty string")
    if not isinstance(evidence, Mapping):
        issues.append("missing_sample_evidence: no sample evidence provided")
        return {"ok": False, "issues": issues}

    ev_run = evidence.get("run")
    if not isinstance(ev_run, str) or not ev_run:
        issues.append(f"invalid_run: {ev_run!r}")
    elif expected_run and ev_run != expected_run:
        issues.append(f"cross_run_evidence: evidence run {ev_run!r} != expected {expected_run!r}")

    ev_peer = evidence.get("peer")
    if not isinstance(ev_peer, str) or not ev_peer:
        issues.append(f"invalid_peer: {ev_peer!r}")
    elif expected_peer and ev_peer != expected_peer:
        issues.append(f"peer_mismatch: evidence peer {ev_peer!r} != expected {expected_peer!r}")

    ev_inc = evidence.get("incarnation")
    if not isinstance(ev_inc, str) or not ev_inc:
        issues.append(f"invalid_incarnation: {ev_inc!r}")
    elif expected_incarnation is not None and ev_inc != expected_incarnation:
        issues.append(
            f"incarnation_mismatch: evidence incarnation {ev_inc!r} != expected {expected_incarnation!r}"
        )

    ev_conn = evidence.get("connection_id")
    if isinstance(ev_conn, bool) or not isinstance(ev_conn, int) or ev_conn <= 0:
        issues.append(f"invalid_connection_id: {ev_conn!r}")
    elif expected_connection_id is not None and ev_conn != expected_connection_id:
        issues.append(
            f"connection_id_mismatch: evidence connection_id {ev_conn} != expected {expected_connection_id}"
        )

    ev_seq = evidence.get("sequence")
    if isinstance(ev_seq, bool) or not isinstance(ev_seq, int) or ev_seq < min_sequence:
        issues.append(f"invalid_sequence: {ev_seq!r} (expected int >= {min_sequence})")

    raw_time_ns = evidence.get("time_ns")
    if raw_time_ns is None:
        raw_time_ns = evidence.get("at_ns")
    if isinstance(raw_time_ns, bool) or not isinstance(raw_time_ns, int) or raw_time_ns < 0:
        issues.append(f"invalid_time_ns: {raw_time_ns!r}")
    elif expected_time_ns is not None and raw_time_ns != expected_time_ns:
        issues.append(f"time_mismatch: evidence time_ns {raw_time_ns} != expected {expected_time_ns}")

    effective_peer = (
        expected_peer
        if isinstance(expected_peer, str) and expected_peer
        else (ev_peer if isinstance(ev_peer, str) else "")
    )
    ev_values = evidence.get("values")
    if not isinstance(ev_values, Mapping) or len(ev_values) == 0:
        issues.append("invalid_values: evidence values must be a non-empty mapping")
    elif not any(v is not None for v in ev_values.values()):
        issues.append("invalid_values: evidence values must contain at least one non-null value")
    else:
        for key in required_value_keys:
            found, val = _lookup_sample_value(ev_values, key, effective_peer)
            if not found or val is None:
                issues.append(f"missing_value_key: {key}")
            elif isinstance(val, float) and not math.isfinite(val):
                issues.append(f"invalid_value: {key} is non-finite ({val!r})")
        if expected_values is not None:
            for key, exp_val in expected_values.items():
                found, val = _lookup_sample_value(ev_values, key, effective_peer)
                if not found or val is None:
                    issues.append(f"missing_expected_value: {key}")
                elif not values_equal(val, exp_val):
                    issues.append(
                        f"value_mismatch: {key} was {val!r}, expected {exp_val!r}"
                    )
        for exp in expectations:
            if not isinstance(exp, Mapping):
                continue
            var = exp.get("variable")
            if not isinstance(var, str) or not var:
                continue
            applies = (
                var in ev_values
                or (bool(effective_peer) and var.startswith(f"{effective_peer}."))
                or "." not in var
            )
            if not applies:
                continue
            found, val = _lookup_sample_value(ev_values, var, effective_peer)
            if not found or val is None:
                issues.append(f"missing_expectation_value: {var}")
            elif not evaluate_expectation(val, exp):
                tol_suffix = f"+-{exp['tolerance']}" if exp.get("tolerance") is not None else ""
                issues.append(
                    f"expectation_failed: {var} was {val!r}, "
                    f"expected {exp['op']} {exp['expected']!r}{tol_suffix}"
                )

    return {"ok": len(issues) == 0, "issues": issues}


_REUSABLE_LAUNCHER_STATES = frozenset(("ready", "unprepared"))


def confirm_run_reusable(run: Any, result: Mapping[str, Any] | None) -> tuple[bool, list[str]]:
    """Confirm cleanup and launcher readiness before starting a subsequent run in `Serve`.

    Distinguishes a reap request from confirmed cleanup: requires a settled result payload without
    top-level or per-participant `reap_unconfirmed`, `run.launcher_ends is False`, a clean idle
    `launcher_state` accepted by `ExecutionRuntime::start_run()` (`"ready"` after `prepare()`, or
    `"unprepared"` without `prepare()` — `"cold_only"`, `"preparing"`, `"running"`, `"ending"`,
    and `"contaminated"` cannot start a subsequent run), `launcher_allowed.run.ok is True` when
    `launcher_allowed` is present, and no lingering `active_run_id`.
    """
    issues: list[str] = []
    if not isinstance(result, Mapping):
        issues.append("missing settled result payload")
    else:
        top_reap = result.get("reap_unconfirmed")
        if top_reap is True:
            issues.append("launcher reported reap_unconfirmed=True")
        elif top_reap is not None and top_reap is not False:
            issues.append(f"invalid reap_unconfirmed flag {top_reap!r}")
        participants = result.get("participants")
        if isinstance(participants, Sequence) and not isinstance(participants, (str, bytes)):
            for entry in participants:
                if not isinstance(entry, Mapping):
                    continue
                p_reap = entry.get("reap_unconfirmed")
                if p_reap is True:
                    issues.append(f"participant {entry.get('name')!r} reported reap_unconfirmed=True")
                elif p_reap is not None and p_reap is not False:
                    issues.append(
                        f"participant {entry.get('name')!r} has invalid reap_unconfirmed flag {p_reap!r}"
                    )

    if getattr(run, "launcher_ends", None) is not False:
        issues.append(f"launcher_ends is {getattr(run, 'launcher_ends', None)!r}, expected False")

    status = getattr(run, "status", None)
    if not isinstance(status, Mapping):
        issues.append("run status missing after settlement")
    else:
        state = status.get("launcher_state")
        if state not in _REUSABLE_LAUNCHER_STATES:
            issues.append(
                f"launcher_state is {state!r}, expected one of {sorted(_REUSABLE_LAUNCHER_STATES)}"
            )
        if "launcher_allowed" in status:
            allowed = status.get("launcher_allowed")
            if not isinstance(allowed, Mapping):
                issues.append(f"launcher_allowed is {allowed!r}, expected mapping")
            else:
                run_allowed = allowed.get("run")
                if not isinstance(run_allowed, Mapping):
                    issues.append(f"launcher_allowed.run is {run_allowed!r}, expected mapping")
                elif run_allowed.get("ok") is not True:
                    reason = run_allowed.get("reason")
                    suffix = f" (reason={reason!r})" if reason else ""
                    issues.append(
                        f"launcher_allowed.run.ok is {run_allowed.get('ok')!r}, expected True{suffix}"
                    )
        active_run = status.get("active_run_id")
        if active_run is not None:
            issues.append(f"lingering active_run_id {active_run!r}")

    return (len(issues) == 0, issues)
