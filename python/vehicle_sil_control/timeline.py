# SPDX-License-Identifier: MIT
"""Standard-library-only analyzer for vehicle-sil timeline files (format 2).

Loads ``*.timeline.json`` written by ``vehicle_sil_launch run --timeline`` and provides
bounded, JSON-serializable progressive drill-down queries (``summary``, ``window``,
``value_at``, ``stats``, ``events``, ``can_frames``, ``diff``) without external packages
(safe under ``python -S``).
"""
from __future__ import annotations

import bisect
from collections import Counter
import copy
import dataclasses
import json
import math
import os
import pathlib
from typing import Any, Mapping, Sequence, Union

TIMELINE_FORMAT = 2

_PathLike = Union[str, os.PathLike[str]]


class TimelineError(ValueError):
    """Raised when a timeline file or payload is invalid or a query argument is out of range."""


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _validate_non_negative_int(value: Any, name: str) -> int:
    if not _is_strict_int(value) or value < 0:
        raise TimelineError(f"{name} must be a non-negative integer, got {value!r}")
    return value


def _validate_finite_float(value: Any, name: str) -> float:
    if not _is_finite_number(value):
        raise TimelineError(f"{name} must be a finite number, got {value!r}")
    return float(value)


def _validate_non_negative_float(value: Any, name: str) -> float:
    val = _validate_finite_float(value, name)
    if val < 0.0:
        raise TimelineError(f"{name} must be non-negative, got {value!r}")
    return val


def _values_equal(a: Any, b: Any) -> bool:
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    return bool(a == b)


def _values_close(a: Any, b: Any, *, atol: float, rtol: float) -> tuple[bool, float | None]:
    if a is None and b is None:
        return True, None
    if a is None or b is None:
        return False, None
    if type(a) is bool or type(b) is bool:
        return (type(a) is type(b) and a == b), None
    if _is_finite_number(a) and _is_finite_number(b):
        fa = float(a)
        fb = float(b)
        diff = abs(fb - fa)
        tol = atol + rtol * max(abs(fa), abs(fb))
        return diff <= tol, diff
    return bool(a == b), None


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


def _format_can_id_hex(can_id: int, extended: bool) -> str:
    return f"0x{can_id:08X}" if extended else f"0x{can_id:03X}"


def decode_j1939_id(can_id: int) -> dict[str, Any]:
    """Decode a 29-bit extended CAN identifier into priority, PGN, SA, DA, and PDU1 flag.

    Performs pure bit-field extraction on the 29-bit integer ``can_id`` (0..0x1FFFFFFF):
    bits 28..26 = priority, bit 25 = EDP, bit 24 = DP, bits 23..16 = PF, bits 15..8 = PS,
    bits 7..0 = SA. When ``PF < 240`` (``pdu1=True``), ``DA = PS`` and the low 8 bits of
    ``pgn`` are zero; otherwise (``pdu1=False``), ``DA = 0xFF`` and ``PS`` is part of ``pgn``.
    """
    if not _is_strict_int(can_id) or can_id < 0 or can_id > 0x1FFFFFFF:
        raise ValueError(f"29-bit CAN ID must be an integer in 0..0x1FFFFFFF, got {can_id!r}")
    priority = (can_id >> 26) & 0x7
    edp = (can_id >> 25) & 0x1
    dp = (can_id >> 24) & 0x1
    pf = (can_id >> 16) & 0xFF
    ps = (can_id >> 8) & 0xFF
    sa = can_id & 0xFF
    pdu1 = pf < 240
    pgn = (edp << 17) | (dp << 16) | (pf << 8) | (0 if pdu1 else ps)
    da = ps if pdu1 else 0xFF
    return {
        "priority": priority,
        "pgn": pgn,
        "pgn_hex": f"0x{pgn:04X}",
        "sa": sa,
        "sa_hex": f"0x{sa:02X}",
        "da": da,
        "da_hex": f"0x{da:02X}",
        "pdu1": pdu1,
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
    """Indexed time series for fast bisect queries."""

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
        n = self.effective_len(include_not_applied=include_not_applied)
        return bisect.bisect_right(self.times, at_ms, 0, n) - 1

    def point_dict(self, index: int, *, include_applied_flag: bool = False) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "at_ms": self.times[index],
            "value": self.values[index],
        }
        if self.bases is not None:
            entry["base"] = self.bases[index]
        if include_applied_flag and self.not_applied_from is not None:
            entry["applied"] = index < self.not_applied_from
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
        }

    n = series.applied_len
    has_range = from_ms is not None or to_ms is not None
    if not has_range:
        lo = 0
        hi = n
        hold_idx = -1
    else:
        lo_t = -math.inf if from_ms is None else from_ms
        hi_t = math.inf if to_ms is None else to_ms
        lo = bisect.bisect_left(series.times, lo_t, 0, n)
        hi = bisect.bisect_right(series.times, hi_t, 0, n)
        hold_idx = (
            bisect.bisect_right(series.times, from_ms, 0, n) - 1
            if from_ms is not None
            else -1
        )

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

    # If from_ms falls after a point strictly before the window, seed zero-order hold from it.
    if hold_idx >= 0 and hold_idx < lo:
        val0 = series.values[hold_idx]
        has_initial = True
        initial = val0
        final = val0
        prev = val0
        _update_minmax(val0)

    # Walk points inside [lo, hi). If multiple points share t == from_ms, the last one at
    # from_ms establishes the initial held value only when we had no prior point.
    i = lo
    if has_range and from_ms is not None and not has_initial and lo < hi and series.times[lo] == from_ms:
        # Advance across all points at exact from_ms: the last one is the held value at from_ms.
        while i + 1 < hi and series.times[i + 1] == from_ms:
            i += 1
        val0 = series.values[i]
        has_initial = True
        initial = val0
        final = val0
        prev = val0
        _update_minmax(val0)
        i += 1

    while i < hi:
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
        i += 1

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
    }


class Timeline:
    """Parsed vehicle-sil timeline (format 2) supporting progressive drill-down queries."""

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
    ) -> None:
        """Create a Timeline from pre-validated data; prefer ``Timeline.load`` or ``Timeline.from_dict``."""
        self._raw: dict[str, Any] = copy.deepcopy(dict(raw))
        self._variables = variables
        self._var_map = var_map
        self._series_map = series_map
        self._steps = steps
        self._events = events
        self._can_frames = can_frames
        self._findings = findings
        self._limits = limits

        self._file: str | None = raw.get("file") if isinstance(raw.get("file"), str) else None
        self._variant: str | None = raw.get("variant") if isinstance(raw.get("variant"), str) else None
        self._vehicle_sil: str | None = raw.get("vehicle_sil") if isinstance(raw.get("vehicle_sil"), str) else None
        ts = raw.get("time_step_ms")
        self._time_step_ms: float | None = float(ts) if _is_finite_number(ts) and ts > 0 else None
        rec = raw.get("recorded_to_ms")
        self._recorded_to_ms: float | None = float(rec) if _is_finite_number(rec) else None
        sc = raw.get("scenario")
        self._scenario: dict[str, Any] | None = copy.deepcopy(sc) if isinstance(sc, Mapping) else None
        raw_params = raw.get("params")
        self._params: list[dict[str, Any]] = (
            [copy.deepcopy(dict(p)) for p in raw_params if isinstance(p, Mapping)]
            if isinstance(raw_params, list)
            else []
        )

    @classmethod
    def load(cls, path: _PathLike) -> Timeline:
        """Load and validate a timeline JSON file from ``path``."""
        file_path = pathlib.Path(path)
        try:
            text = file_path.read_text(encoding="utf-8")
        except OSError as exc:
            raise TimelineError(f"cannot read timeline file {file_path}: {exc}") from exc
        except UnicodeDecodeError as exc:
            raise TimelineError(f"timeline file {file_path} is not valid UTF-8: {exc}") from exc
        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            raise TimelineError(f"timeline file {file_path} is not valid JSON: {exc}") from exc
        return cls.from_dict(data)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Timeline:
        """Validate and construct a ``Timeline`` from a parsed JSON mapping (format 2).

        Unknown keys are ignored for forward compatibility. Raises ``TimelineError`` if
        ``vehicle_sil_timeline != 2`` or required structural fields are missing or malformed.
        """
        if not isinstance(data, Mapping):
            raise TimelineError(f"timeline payload must be a JSON object, got {type(data).__name__}")
        if "vehicle_sil_timeline" not in data:
            raise TimelineError("not a vehicle-sil timeline: missing 'vehicle_sil_timeline' key")
        fmt = data["vehicle_sil_timeline"]
        if not (_is_strict_int(fmt) and fmt == TIMELINE_FORMAT):
            raise TimelineError(
                f"unsupported vehicle_sil_timeline format {fmt!r}: expected {TIMELINE_FORMAT}"
            )

        scenario = data.get("scenario")
        if scenario is not None and not isinstance(scenario, Mapping):
            raise TimelineError("timeline 'scenario' must be an object or null")

        if "recorded_to_ms" not in data:
            raise TimelineError("timeline missing required key 'recorded_to_ms'")
        rec_to = data["recorded_to_ms"]
        if rec_to is not None and (not _is_finite_number(rec_to) or rec_to < 0):
            raise TimelineError(f"timeline 'recorded_to_ms' must be a non-negative number or null, got {rec_to!r}")

        for key in ("variables", "steps", "series"):
            arr = data.get(key)
            if not isinstance(arr, list):
                raise TimelineError(f"timeline '{key}' must be a list")
            for idx, item in enumerate(arr):
                if not isinstance(item, Mapping):
                    raise TimelineError(f"timeline '{key}[{idx}]' must be an object")

        for opt_list in ("params", "lines", "findings", "events", "can_frames"):
            if opt_list in data and data[opt_list] is not None and not isinstance(data[opt_list], list):
                raise TimelineError(f"timeline '{opt_list}' must be a list")

        raw_limits = data.get("limits")
        if raw_limits is not None and not isinstance(raw_limits, Mapping):
            raise TimelineError("timeline 'limits' must be an object")
        limits = copy.deepcopy(dict(raw_limits)) if isinstance(raw_limits, Mapping) else {}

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
            vmin = float(rv["min"]) if _is_finite_number(rv.get("min")) else None
            vmax = float(rv["max"]) if _is_finite_number(rv.get("max")) else None
            ecu_step = float(rv["ecu_step_ms"]) if _is_finite_number(rv.get("ecu_step_ms")) else None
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
            raw_cols = rs.get("columns")
            if isinstance(raw_cols, list):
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
                t_raw = pt[ti]
                if not _is_finite_number(t_raw):
                    raise TimelineError(f"timeline 'series[{idx}].points[{pidx}]' has non-numeric timestamp {t_raw!r}")
                t_float = float(t_raw)
                if times and t_float < times[-1]:
                    raise TimelineError(
                        f"timeline 'series[{idx}].points[{pidx}]' timestamp {t_float} is earlier than previous {times[-1]}"
                    )
                times.append(t_float)
                values.append(pt[vi])
                if bases is not None:
                    bases.append(pt[bi] if bi < len(pt) else None)

            naf_raw = rs.get("not_applied_from")
            naf: int | None = None
            if naf_raw is not None:
                if not _is_strict_int(naf_raw) or naf_raw < 0:
                    raise TimelineError(
                        f"timeline 'series[{idx}].not_applied_from' must be a non-negative integer or null"
                    )
                naf = naf_raw

            first_ms = float(rs["first_ms"]) if _is_finite_number(rs.get("first_ms")) else None
            last_ms = float(rs["last_ms"]) if _is_finite_number(rs.get("last_ms")) else None
            samples_raw = rs.get("samples")
            samples = samples_raw if _is_strict_int(samples_raw) and samples_raw >= 0 else None
            encoding = rs.get("encoding") if isinstance(rs.get("encoding"), str) else ""

            key = (var_name, source)
            if key not in series_map:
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
                )

        steps = [copy.deepcopy(dict(s)) for s in data["steps"]]
        findings = [
            copy.deepcopy(dict(f))
            for f in (data.get("findings") or [])
            if isinstance(f, Mapping)
        ]

        # Parse ECU events.
        events: list[dict[str, Any]] = []
        for raw_ev in data.get("events") or []:
            if not isinstance(raw_ev, Mapping):
                continue
            at_raw = raw_ev.get("at_ms")
            if not _is_finite_number(at_raw):
                continue
            level_raw = raw_ev.get("level")
            level = level_raw if isinstance(level_raw, str) and level_raw else "info"
            events.append({
                "at_ms": float(at_raw),
                "participant": raw_ev.get("participant") if isinstance(raw_ev.get("participant"), str) else "",
                "level": level,
                "text": raw_ev.get("text") if isinstance(raw_ev.get("text"), str) else "",
            })

        # Parse CAN frames.
        can_frames: list[dict[str, Any]] = []
        for raw_fr in data.get("can_frames") or []:
            if not isinstance(raw_fr, Mapping):
                continue
            at_raw = raw_fr.get("at_ms")
            id_raw = raw_fr.get("id")
            if not _is_finite_number(at_raw) or not _is_strict_int(id_raw) or id_raw < 0 or id_raw > 0x1FFFFFFF:
                continue
            extended = bool(raw_fr.get("extended", False))
            dlc_raw = raw_fr.get("dlc")
            dlc = dlc_raw if _is_strict_int(dlc_raw) and dlc_raw >= 0 else 0
            data_raw = raw_fr.get("data")
            payload = data_raw.upper() if isinstance(data_raw, str) else ""
            rtr = raw_fr.get("rtr") is True
            fd = raw_fr.get("fd") is True
            j1939 = decode_j1939_id(id_raw) if extended else None
            can_frames.append({
                "at_ms": float(at_raw),
                "network": raw_fr.get("network") if isinstance(raw_fr.get("network"), str) else "",
                "id": id_raw,
                "id_hex": _format_can_id_hex(id_raw, extended),
                "extended": extended,
                "dlc": dlc,
                "data": payload,
                "rtr": rtr,
                "fd": fd,
                "j1939": j1939,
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
        )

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
        for ev in self._events:
            end = max(end, ev["at_ms"])
        for fr in self._can_frames:
            end = max(end, fr["at_ms"])
        return end

    @property
    def first_failure_ms(self) -> float | None:
        """Virtual timestamp (ms) of the first failed step, or None if no step failed."""
        for step in self._steps:
            if step.get("status") != "failed":
                continue
            failed = step.get("failed")
            if isinstance(failed, Mapping) and _is_finite_number(failed.get("at_ms")):
                return float(failed["at_ms"])
            if _is_finite_number(step.get("at_ms")):
                return float(step["at_ms"])
            if _is_finite_number(step.get("start_ms")):
                return float(step["start_ms"])
            return self._recorded_to_ms
        return None

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable deep copy of the raw timeline dictionary."""
        return copy.deepcopy(self._raw)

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
            failed = step.get("failed") if isinstance(step.get("failed"), Mapping) else {}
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
                var_name = wc.get("variable") if wc is not None and isinstance(wc.get("variable"), str) else None
                var_info = self._var_map.get(var_name) if var_name is not None else None

                expected_list: list[dict[str, Any]] = []
                expected_parts: list[str] = []
                raw_compares = wc.get("compare") if wc is not None and isinstance(wc.get("compare"), list) else []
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

                actual = fc.get("value")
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

                resolved_conditions.append({
                    "condition_index": cond_idx if _is_strict_int(cond_idx) else None,
                    "variable": var_name,
                    "expected": expected_list,
                    "expected_text": " and ".join(expected_parts) if expected_parts else None,
                    "actual": actual,
                    "actual_text": var_info.enum_text(actual) if var_info is not None else None,
                    "sample_ms": float(fc["sample_ms"]) if _is_finite_number(fc.get("sample_ms")) else None,
                    "compared": compared_list,
                })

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
                    "is_cause": cause_idx == widx,
                })

            at_ms: float | None = None
            if _is_finite_number(failed.get("at_ms")):
                at_ms = float(failed["at_ms"])
            elif _is_finite_number(step.get("at_ms")):
                at_ms = float(step["at_ms"])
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
            "events_dropped": events_dropped,
            "can_dropped": can_dropped,
            "has_drops": bool(dropped or events_dropped or can_dropped),
        }
        return limits_summary, warnings_list

    def summary(
        self,
        *,
        max_variables: int = 50,
        max_events: int = 10,
        max_can_ids: int = 20,
    ) -> dict[str, Any]:
        """Return a bounded, self-contained summary of metadata, failures, variables, events, CAN frames, and warnings."""
        max_variables = _validate_non_negative_int(max_variables, "max_variables")
        max_events = _validate_non_negative_int(max_events, "max_events")
        max_can_ids = _validate_non_negative_int(max_can_ids, "max_can_ids")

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
            scenario_summary = {
                "file": self._scenario.get("file"),
                "name": self._scenario.get("name"),
                "case": self._scenario.get("case"),
                "status": self._scenario.get("status"),
                "over_at_ms": self._scenario.get("over_at_ms"),
                "end_ms": self._scenario.get("end_ms"),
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

        # CAN frames aggregation by network, by ID, and by 29-bit PGN.
        can_by_network: dict[str, int] = {}
        can_id_groups: dict[tuple[str, int, bool], dict[str, Any]] = {}
        can_pgn_groups: dict[tuple[str, int], dict[str, Any]] = {}
        for fr in self._can_frames:
            net = fr["network"]
            can_by_network[net] = can_by_network.get(net, 0) + 1

            id_key = (net, fr["id"], fr["extended"])
            id_grp = can_id_groups.get(id_key)
            if id_grp is None:
                id_grp = {
                    "network": net,
                    "id": fr["id"],
                    "id_hex": fr["id_hex"],
                    "extended": fr["extended"],
                    "count": 0,
                    "first_ms": fr["at_ms"],
                    "last_ms": fr["at_ms"],
                    "j1939": copy.deepcopy(fr["j1939"]),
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
            key=lambda g: (-g["count"], g["network"], g["id"]),
        )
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

        limits_summary, warnings_list = self._collect_limit_warnings()
        total_vars = len(self._variables)

        return {
            "file": self._file,
            "variant": self._variant,
            "vehicle_sil": self._vehicle_sil,
            "params": copy.deepcopy(self._params),
            "time_step_ms": self._time_step_ms,
            "recorded_to_ms": self._recorded_to_ms,
            "scenario": scenario_summary,
            "steps_total": len(self._steps),
            "step_counts": step_status_counts,
            "failures": failures,
            "findings": copy.deepcopy(self._findings),
            "variables": {
                "items": var_items,
                "total": total_vars,
                "limit": max_variables,
                "truncated": total_vars > max_variables,
            },
            "events": {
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
            "can": {
                "total": len(self._can_frames),
                "by_network": can_by_network,
                "by_id": {
                    "items": sorted_id_groups[:max_can_ids],
                    "total": len(sorted_id_groups),
                    "limit": max_can_ids,
                    "truncated": len(sorted_id_groups) > max_can_ids,
                },
                "by_pgn": {
                    "items": sorted_pgn_groups[:max_can_ids],
                    "total": len(sorted_pgn_groups),
                    "limit": max_can_ids,
                    "truncated": len(sorted_pgn_groups) > max_can_ids,
                },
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
        """Return the zero-order hold value of ``variable`` at ``at_ms`` in O(log N) time.

        ``kind`` must be ``"sampled"`` (default) or ``"written"``. Returns ``None`` if the
        variable has no series of that kind or has no point at or before ``at_ms``.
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

        Computes zero-order hold initial values at ``from_ms`` using O(log N) binary search,
        preserves 3-column dither ``base`` values, and respects ``not_applied_from`` unless
        ``include_not_applied=True``.
        """
        limit = _validate_non_negative_int(limit, "limit")
        if around_failure:
            fail_ms = self.first_failure_ms
            if fail_ms is None:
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
                hold_idx = bisect.bisect_right(s.times, start, 0, n) - 1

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

                series_entries.append({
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
                })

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
                "items": matched_ev[:limit],
                "total": len(matched_ev),
                "limit": limit,
                "truncated": ev_truncated,
            }

        can_block: dict[str, Any] | None = None
        if include_can:
            matched_can = [
                copy.deepcopy(fr)
                for fr in self._can_frames
                if start <= fr["at_ms"] <= end
            ]
            can_truncated = len(matched_can) > limit
            if can_truncated:
                any_truncated = True
            can_block = {
                "items": matched_can[:limit],
                "total": len(matched_can),
                "limit": limit,
                "truncated": can_truncated,
            }

        return {
            "from_ms": start,
            "to_ms": end,
            "around_failure": around_failure,
            "failure_ms": self.first_failure_ms if around_failure else None,
            "series": series_entries,
            "events": events_block,
            "can_frames": can_block,
            "total": total_points,
            "limit": limit,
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
            "items": matched[:limit],
            "total": total,
            "limit": limit,
            "truncated": total > limit,
        }

    def can_frames(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        can_id: int | None = None,
        extended: bool | None = None,
        pgn: int | None = None,
        sa: int | None = None,
        da: int | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Filter recorded CAN frames by network, CAN ID, extended flag, J1939 PGN/SA/DA, and time range."""
        limit = _validate_non_negative_int(limit, "limit")
        start = None if from_ms is None else _validate_finite_float(from_ms, "from_ms")
        end = None if to_ms is None else _validate_finite_float(to_ms, "to_ms")
        if start is not None and end is not None and start > end:
            raise TimelineError(f"from_ms ({start}) must be <= to_ms ({end})")
        net_filter = _normalize_filter(network, "network")
        if can_id is not None and (not _is_strict_int(can_id) or can_id < 0 or can_id > 0x1FFFFFFF):
            raise TimelineError(f"can_id must be an integer in 0..0x1FFFFFFF, got {can_id!r}")
        if extended is not None and not isinstance(extended, bool):
            raise TimelineError(f"extended must be a bool or None, got {extended!r}")
        for field_name, field_val, max_val in (("pgn", pgn, 0x3FFFF), ("sa", sa, 0xFF), ("da", da, 0xFF)):
            if field_val is not None and (not _is_strict_int(field_val) or field_val < 0 or field_val > max_val):
                raise TimelineError(f"{field_name} must be an integer in 0..{max_val:#x}, got {field_val!r}")

        need_j1939 = pgn is not None or sa is not None or da is not None
        matched: list[dict[str, Any]] = []
        for fr in self._can_frames:
            t_val = fr["at_ms"]
            if start is not None and t_val < start:
                continue
            if end is not None and t_val > end:
                continue
            if net_filter is not None and fr["network"] not in net_filter:
                continue
            if can_id is not None and fr["id"] != can_id:
                continue
            if extended is not None and fr["extended"] is not extended:
                continue
            if need_j1939:
                j = fr["j1939"]
                if j is None:
                    continue
                if pgn is not None and j["pgn"] != pgn:
                    continue
                if sa is not None and j["sa"] != sa:
                    continue
                if da is not None and j["da"] != da:
                    continue
            matched.append(copy.deepcopy(fr))

        total = len(matched)
        return {
            "items": matched[:limit],
            "total": total,
            "limit": limit,
            "truncated": total > limit,
        }

    def diff(
        self,
        other: Timeline,
        *,
        atol: float = 1e-9,
        rtol: float = 0.0,
        variables: Union[str, Sequence[str], None] = None,
        participants: Union[str, Sequence[str], None] = None,
        max_variables: int = 50,
        max_events: int = 20,
        max_can: int = 20,
    ) -> dict[str, Any]:
        """Compare this timeline (before) with ``other`` (after) over their common virtual-time range.

        Performs zero-order hold comparison on the union of timestamps in ``[0, min(end_a, end_b)]``
        using ``atol`` and ``rtol`` to absorb floating-point differences.
        """
        if not isinstance(other, Timeline):
            raise TimelineError(f"other must be a Timeline instance, got {type(other).__name__}")
        atol = _validate_non_negative_float(atol, "atol")
        rtol = _validate_non_negative_float(rtol, "rtol")
        max_variables = _validate_non_negative_int(max_variables, "max_variables")
        max_events = _validate_non_negative_int(max_events, "max_events")
        max_can = _validate_non_negative_int(max_can, "max_can")

        end_a = self.end_ms
        end_b = other.end_ms
        common_end_ms = min(end_a, end_b)
        end_time_diff_ms = end_b - end_a

        # Scenario status & step differences.
        before_status = self._scenario.get("status") if self._scenario is not None else None
        after_status = other._scenario.get("status") if other._scenario is not None else None

        steps_a = {s.get("index", i + 1): s for i, s in enumerate(self._steps)}
        steps_b = {s.get("index", i + 1): s for i, s in enumerate(other._steps)}
        step_diffs: list[dict[str, Any]] = []
        for idx in sorted(set(steps_a) | set(steps_b), key=lambda x: (0, x) if isinstance(x, int) else (1, str(x))):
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
                at_same, _ = _values_close(at_a, at_b, atol=atol, rtol=rtol)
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

        # Variable comparison over [0, common_end_ms].
        vars_a = self._select_variables(variables=variables, participants=participants)
        vars_b = other._select_variables(variables=variables, participants=participants)
        names_a = [v.name for v in vars_a]
        names_b = [v.name for v in vars_b]
        set_a = set(names_a)
        set_b = set(names_b)
        added_variables = sorted(set_b - set_a)
        removed_variables = sorted(set_a - set_b)
        common_variables = [name for name in names_a if name in set_b]

        diverged: list[dict[str, Any]] = []
        for var_name in common_variables:
            # Prefer matching source: sampled if both have it, else written if both have it, else primary.
            sa_sampled = self._series_map.get((var_name, "sampled"))
            sb_sampled = other._series_map.get((var_name, "sampled"))
            sa_written = self._series_map.get((var_name, "written"))
            sb_written = other._series_map.get((var_name, "written"))
            if sa_sampled is not None and sb_sampled is not None:
                series_a, series_b, source_label = sa_sampled, sb_sampled, "sampled"
            elif sa_written is not None and sb_written is not None:
                series_a, series_b, source_label = sa_written, sb_written, "written"
            else:
                series_a = sa_sampled or sa_written
                series_b = sb_sampled or sb_written
                source_label = (
                    series_a.source if series_a is not None
                    else (series_b.source if series_b is not None else "none")
                )

            na = series_a.applied_len if series_a is not None else 0
            nb = series_b.applied_len if series_b is not None else 0
            hi_a = bisect.bisect_right(series_a.times, common_end_ms, 0, na) if series_a is not None else 0
            hi_b = bisect.bisect_right(series_b.times, common_end_ms, 0, nb) if series_b is not None else 0

            # Merge timestamps in [0, common_end_ms] from both series.
            times_union = sorted(
                ({series_a.times[i] for i in range(hi_a) if series_a.times[i] >= 0.0} if series_a is not None else set())
                | ({series_b.times[i] for i in range(hi_b) if series_b.times[i] >= 0.0} if series_b is not None else set())
            )

            ia = 0
            ib = 0
            val_a: Any = None
            val_b: Any = None
            first_div_ms: float | None = None
            before_at_first: Any = None
            after_at_first: Any = None
            max_abs_diff: float | None = None
            max_diff_ms: float | None = None

            for t_val in times_union:
                if series_a is not None:
                    while ia < hi_a and series_a.times[ia] <= t_val:
                        val_a = series_a.values[ia]
                        ia += 1
                if series_b is not None:
                    while ib < hi_b and series_b.times[ib] <= t_val:
                        val_b = series_b.values[ib]
                        ib += 1
                is_close, abs_diff = _values_close(val_a, val_b, atol=atol, rtol=rtol)
                if not is_close:
                    if first_div_ms is None:
                        first_div_ms = t_val
                        before_at_first = val_a
                        after_at_first = val_b
                    if abs_diff is not None and (max_abs_diff is None or abs_diff > max_abs_diff):
                        max_abs_diff = abs_diff
                        max_diff_ms = t_val

            if first_div_ms is not None:
                diverged.append({
                    "variable": var_name,
                    "source": source_label,
                    "first_divergence_ms": first_div_ms,
                    "before_at_first": before_at_first,
                    "after_at_first": after_at_first,
                    "max_abs_diff": max_abs_diff,
                    "max_diff_ms": max_diff_ms,
                    "final_before": val_a,
                    "final_after": val_b,
                })

        diverged.sort(key=lambda d: (d["first_divergence_ms"], d["variable"]))

        # Event differences within [0, common_end_ms].
        part_filter = _normalize_filter(participants, "participants")
        ev_a = [
            (ev["at_ms"], ev["participant"], ev["level"], ev["text"])
            for ev in self._events
            if 0.0 <= ev["at_ms"] <= common_end_ms
            and (part_filter is None or ev["participant"] in part_filter)
        ]
        ev_b = [
            (ev["at_ms"], ev["participant"], ev["level"], ev["text"])
            for ev in other._events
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

        # CAN frame differences within [0, common_end_ms].
        can_a = [
            (fr["at_ms"], fr["network"], fr["id"], fr["extended"], fr["dlc"], fr["data"], fr["rtr"], fr["fd"])
            for fr in self._can_frames
            if 0.0 <= fr["at_ms"] <= common_end_ms
        ]
        can_b = [
            (fr["at_ms"], fr["network"], fr["id"], fr["extended"], fr["dlc"], fr["data"], fr["rtr"], fr["fd"])
            for fr in other._can_frames
            if 0.0 <= fr["at_ms"] <= common_end_ms
        ]
        can_ca = Counter(can_a)
        can_cb = Counter(can_b)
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

        end_equal = abs(end_time_diff_ms) <= atol and (
            (self._recorded_to_ms is None) == (other._recorded_to_ms is None)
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
        )

        return {
            "identical": identical,
            "before_recorded_to_ms": self._recorded_to_ms,
            "after_recorded_to_ms": other._recorded_to_ms,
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
            "can": {
                "only_before": can_only_before[:max_can],
                "only_after": can_only_after[:max_can],
                "total_before": len(can_only_before),
                "total_after": len(can_only_after),
                "total": can_diff_total,
                "limit": max_can,
                "truncated": len(can_only_before) > max_can or len(can_only_after) > max_can,
            },
        }


def _coerce_timeline(source: Union[Timeline, _PathLike, Mapping[str, Any]]) -> Timeline:
    if isinstance(source, Timeline):
        return source
    if isinstance(source, Mapping):
        return Timeline.from_dict(source)
    if isinstance(source, (str, os.PathLike)):
        return Timeline.load(source)
    raise TimelineError(f"expected Timeline, path, or dict, got {type(source).__name__}")


def diff_timelines(
    before: Union[Timeline, _PathLike, Mapping[str, Any]],
    after: Union[Timeline, _PathLike, Mapping[str, Any]],
    *,
    atol: float = 1e-9,
    rtol: float = 0.0,
    variables: Union[str, Sequence[str], None] = None,
    participants: Union[str, Sequence[str], None] = None,
    max_variables: int = 50,
    max_events: int = 20,
    max_can: int = 20,
) -> dict[str, Any]:
    """Compare two timelines (each a ``Timeline``, file path, or parsed dict) via ``Timeline.diff``."""
    tl_before = _coerce_timeline(before)
    tl_after = _coerce_timeline(after)
    return tl_before.diff(
        tl_after,
        atol=atol,
        rtol=rtol,
        variables=variables,
        participants=participants,
        max_variables=max_variables,
        max_events=max_events,
        max_can=max_can,
    )
