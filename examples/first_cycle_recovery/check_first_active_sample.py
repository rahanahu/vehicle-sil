# SPDX-License-Identifier: MIT
"""Verify the first active sample after an ``inactive -> active`` availability transition.

Inspects a saved ``*.timeline.json`` file using only the Python 3.11+ standard library
(``python3 -S`` safe, zero gRPC dependencies):

    PYTHONPATH=python python3 -S examples/first_cycle_recovery/check_first_active_sample.py \\
        recovery.timeline.json --var Receiver.receiver.oil_temp --expected 40

Must fail (exit code 1) if:
  - no ``inactive -> active`` transition occurred (recovery never happened),
  - ``series[].availability`` was not recorded, was truncated, or had dropped transitions,
  - the sampled value at the transition timestamp cannot be proven (missing sampled series,
    outside ``[first_ms, last_ms]``, blocked by ``limits.dropped``, ``null``/non-finite value,
    ``control-link-late-values``, or ``samples: as_sent`` without an exact point at ``t_active``),
  - or the proven value at ``t_active`` does not match ``--expected`` (within ``--tolerance``).
"""
from __future__ import annotations

import argparse
from fractions import Fraction
import json
import math
import pathlib
import re
import sys
from typing import Any, Sequence

from vehicle_sil_control import Timeline, TimelineError

_DECIMAL_INT_RE = re.compile(r"^[+-]?\d(?:_?\d)*$")
_RADIX_INT_RE = re.compile(
    r"^[+-]?0(?:[xX](?:_?[0-9a-fA-F])+|[oO](?:_?[0-7])+|[bB](?:_?[01])+)$"
)


def _parse_int_literal(text: str, raw: str) -> int | None:
    if _DECIMAL_INT_RE.fullmatch(text):
        try:
            return int(text, 10)
        except ValueError:
            raise argparse.ArgumentTypeError(f"integer value exceeds conversion limit: {raw!r}") from None
    if _RADIX_INT_RE.fullmatch(text):
        try:
            return int(text, 0)
        except ValueError:
            raise argparse.ArgumentTypeError(f"invalid integer literal: {raw!r}") from None
    return None


def _parse_scalar(raw: str) -> bool | int | float:
    text = raw.strip()
    low = text.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    int_val = _parse_int_literal(text, raw)
    if int_val is not None:
        return int_val
    try:
        val = float(text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"expected bool, int, or finite float, got {raw!r}") from exc
    if not math.isfinite(val):
        raise argparse.ArgumentTypeError(f"expected finite float, got {raw!r}")
    return val


def _parse_tolerance(raw: str) -> int | float:
    text = raw.strip()
    int_val = _parse_int_literal(text, raw)
    if int_val is not None:
        return int_val
    try:
        val = float(text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"expected non-negative integer or finite float, got {raw!r}"
        ) from exc
    if not math.isfinite(val):
        raise argparse.ArgumentTypeError(f"expected finite float, got {raw!r}")
    return val


def _values_match(actual: Any, expected: bool | int | float, tolerance: int | float | None) -> bool:
    if isinstance(expected, bool) or isinstance(actual, bool):
        return type(actual) is type(expected) and actual == expected
    if not isinstance(actual, (int, float)):
        return False
    if isinstance(actual, float) and not math.isfinite(actual):
        return False
    if isinstance(expected, float) and not math.isfinite(expected):
        return False
    if tolerance is None:
        return actual == expected
    if isinstance(actual, int) and isinstance(expected, int) and isinstance(tolerance, int):
        return abs(actual - expected) <= tolerance
    return abs(Fraction(actual) - Fraction(expected)) <= Fraction(tolerance)


def _fail(variable: str, expected: Any, tolerance: int | float | None, reason: str, message: str,
          *, transition_ms: float | None = None, value: Any = None) -> dict[str, Any]:
    return {
        "ok": False,
        "variable": variable,
        "transition_ms": transition_ms,
        "value": value,
        "expected": expected,
        "tolerance": tolerance,
        "reason": reason,
        "message": message,
    }


def verify_first_active_sample(
    timeline: Timeline | str | pathlib.Path,
    variable: str,
    expected: bool | int | float,
    *,
    tolerance: int | float | None = None,
    after_ms: float = 0.0,
) -> dict[str, Any]:
    """Verify the sampled value of ``variable`` at its first ``inactive -> active`` transition.

    Returns a JSON-serializable verdict dictionary with ``ok`` (bool), ``transition_ms``,
    ``value``, ``reason``, and ``message``.
    """
    if tolerance is not None:
        if isinstance(expected, bool):
            raise ValueError("tolerance cannot be used with boolean expectations")
        if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)):
            raise ValueError(f"tolerance must be a non-negative finite number, got {tolerance!r}")
        if isinstance(tolerance, float) and not math.isfinite(tolerance):
            raise ValueError(f"tolerance must be a non-negative finite number, got {tolerance!r}")
        if tolerance < 0:
            raise ValueError(f"tolerance must be a non-negative finite number, got {tolerance!r}")
    if not math.isfinite(after_ms) or after_ms < 0.0:
        raise ValueError(f"after_ms must be a non-negative finite number, got {after_ms!r}")

    if isinstance(timeline, Timeline):
        return _check_loaded_timeline(timeline, variable, expected, tolerance=tolerance, after_ms=after_ms)
    with Timeline.load(timeline) as tl:
        return _check_loaded_timeline(tl, variable, expected, tolerance=tolerance, after_ms=after_ms)


def _check_loaded_timeline(
    tl: Timeline,
    variable: str,
    expected: bool | int | float,
    *,
    tolerance: int | float | None,
    after_ms: float,
) -> dict[str, Any]:
    recorded_to_ms = tl.recorded_to_ms
    if recorded_to_ms is None:
        return _fail(variable, expected, tolerance, "empty_timeline",
                     "timeline recorded nothing (recorded_to_ms is null)")

    findings = tl.to_dict().get("findings") or []
    finding_codes = {f.get("code") for f in findings if isinstance(f, dict)}
    if "control-link-late-values" in finding_codes:
        return _fail(variable, expected, tolerance, "late_values",
                     "timeline reported control-link-late-values; sample timing at recovery cannot be proven")
    is_as_sent = "scenario-samples-as-sent" in finding_codes

    win = tl.window(
        variables=[variable],
        from_ms=0.0,
        to_ms=recorded_to_ms,
        include_events=False,
        include_can=False,
        limit=1_000_000,
    )
    sampled_entry = next((s for s in win["series"] if s.get("source") == "sampled"), None)
    if sampled_entry is None:
        return _fail(variable, expected, tolerance, "missing_sampled_series",
                     f"no sampled series recorded for {variable!r}")

    if "availability" not in sampled_entry:
        return _fail(variable, expected, tolerance, "availability_not_recorded",
                     f"no availability history recorded for {variable!r}; "
                     "reference it in an availability condition (e.g. wait_until) when recording the timeline")

    if sampled_entry.get("availability_truncated"):
        return _fail(variable, expected, tolerance, "availability_truncated",
                     f"availability history for {variable!r} was truncated in window query")

    if sampled_entry.get("availability_dropped_gaps"):
        return _fail(variable, expected, tolerance, "availability_dropped",
                     f"availability transitions for {variable!r} were dropped at timeline limits")

    transitions = sampled_entry["availability"]
    t_active: float | None = None
    prev_state: str | None = None
    for entry in transitions:
        cur_state = entry.get("state")
        at_ms = entry.get("at_ms")
        if prev_state == "inactive" and cur_state == "active" and at_ms is not None and at_ms >= after_ms:
            t_active = float(at_ms)
            break
        prev_state = cur_state

    if t_active is None:
        return _fail(variable, expected, tolerance, "no_recovery_transition",
                     f"no inactive -> active transition observed for {variable!r} at >= {after_ms:g} ms")

    actual = tl.value_at(variable, t_active, kind="sampled")
    if actual is None:
        return _fail(variable, expected, tolerance, "value_unprovable",
                     f"sampled value of {variable!r} at transition {t_active:g} ms cannot be proven "
                     "(no sample covering that timestamp, dropped gap, or null value)",
                     transition_ms=t_active)

    if is_as_sent:
        exact_win = tl.window(
            variables=[variable],
            from_ms=t_active,
            to_ms=t_active,
            include_events=False,
            include_can=False,
            limit=10,
        )
        exact_sampled = next((s for s in exact_win["series"] if s.get("source") == "sampled"), None)
        exact_points = exact_sampled.get("points", []) if exact_sampled is not None else []
        if not any(pt.get("at_ms") == t_active for pt in exact_points):
            return _fail(variable, expected, tolerance, "value_unprovable_as_sent",
                         f"scenario used samples: as_sent and recorded no sampled point at {t_active:g} ms; "
                         "cannot prove the value at recovery was not held from an earlier step",
                         transition_ms=t_active)

    if not _values_match(actual, expected, tolerance):
        if tolerance is None:
            tol_text = ""
        elif isinstance(tolerance, float):
            tol_text = f" +/- {tolerance:g}"
        else:
            tol_text = f" +/- {tolerance}"
        return _fail(variable, expected, tolerance, "value_mismatch",
                     f"{variable} at first active cycle ({t_active:g} ms after inactive -> active) "
                     f"was {actual!r}, expected {expected!r}{tol_text}",
                     transition_ms=t_active, value=actual)

    return {
        "ok": True,
        "variable": variable,
        "transition_ms": t_active,
        "value": actual,
        "expected": expected,
        "tolerance": tolerance,
        "reason": None,
        "message": (
            f"ok: {variable} transitioned inactive -> active at {t_active:g} ms "
            f"with sampled value {actual!r}"
        ),
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify the sampled value of a variable at its first inactive -> active transition."
    )
    parser.add_argument("timeline", help="path to a *.timeline.json file")
    parser.add_argument("--var", required=True, help="variable name (<participant>.<variable>)")
    parser.add_argument("--expected", required=True, type=_parse_scalar,
                        help="expected value (bool, int, or finite float) at the transition timestamp")
    parser.add_argument("--tolerance", type=_parse_tolerance, default=None,
                        help="optional non-negative tolerance for numeric comparison")
    parser.add_argument("--after-ms", type=float, default=0.0,
                        help="ignore transitions strictly before this virtual time in ms (default: 0)")
    parser.add_argument("--json", action="store_true", default=False,
                        help="print structured verdict JSON")
    args = parser.parse_args(argv)

    try:
        result = verify_first_active_sample(
            args.timeline,
            args.var,
            args.expected,
            tolerance=args.tolerance,
            after_ms=args.after_ms,
        )
    except (TimelineError, ValueError) as exc:
        if args.json:
            print(json.dumps({
                "ok": False,
                "variable": args.var,
                "transition_ms": None,
                "value": None,
                "expected": args.expected,
                "tolerance": args.tolerance,
                "reason": "error",
                "message": str(exc),
            }, indent=2))
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 2

    if args.json:
        print(json.dumps(result, indent=2))
    else:
        stream = sys.stdout if result["ok"] else sys.stderr
        print(result["message"], file=stream)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
