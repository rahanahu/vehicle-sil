# SPDX-License-Identifier: MIT
"""Command line of the vehicle-sil Control API and timeline analyzer.

    python -m vehicle_sil_control [--server HOST:PORT] [--json] <command> ...
    python -m vehicle_sil_control timeline <summary|window|stats|events|can|j1939|export|diff> ...
    python -m vehicle_sil_control migrate-check [--json] [--no-follow] <paths...>

Times are milliseconds of simulation time. The ``timeline`` subcommands, ``--help``,
and ``--version`` use only the Python standard library (safe under ``python -S``);
gRPC and PyYAML are imported lazily only when running a command that needs them.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Mapping, Sequence

from ._cli_can import (
    fmt_j1939_id as _fmt_j1939,
    format_codec_error as _format_codec_error,
    parse_int_auto as _parse_int_auto,
    parse_j1939_args as _parse_j1939_args,
    parse_raw_can_args as _parse_raw_can_args,
    register_live_can_parser as _register_live_can_parser,
    register_live_j1939_parser as _register_live_j1939_parser,
    register_timeline_can_parser as _register_timeline_can_parser,
    register_timeline_j1939_parser as _register_timeline_j1939_parser,
    run_live_can as _run_live_can,
    run_live_j1939 as _run_live_j1939,
    run_timeline_can as _run_timeline_can,
    run_timeline_j1939 as _run_timeline_j1939,
    validate_da_and_da_kind as _validate_da_and_da_kind,
)
from .sim_time import NS_PER_MS, SimTime, require_sim_time

_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1
_UINT64_MAX = (1 << 64) - 1
_DECIMAL_INT_RE = re.compile(r"^[+-]?\d(?:_?\d)*$")
_RADIX_INT_RE = re.compile(
    r"^[+-]?0(?:[xX](?:_?[0-9a-fA-F])+|[oO](?:_?[0-7])+|[bB](?:_?[01])+)$"
)


def _parse_value(text: str) -> Any:
    lowered = text.lower()
    if lowered in ("true", "false"):
        return lowered == "true"
    stripped = text.strip()
    if _DECIMAL_INT_RE.fullmatch(stripped):
        try:
            value = int(stripped, 10)
        except ValueError:
            raise ValueError(f"integer value exceeds conversion limit: {text!r}") from None
        if not (_INT64_MIN <= value <= _INT64_MAX):
            raise ValueError(f"integer value out of 64-bit range: {text!r}")
        return value
    if _RADIX_INT_RE.fullmatch(stripped):
        try:
            value = int(stripped, 0)
        except ValueError:
            raise ValueError(f"invalid integer literal: {text!r}") from None
        if not (_INT64_MIN <= value <= _INT64_MAX):
            raise ValueError(f"integer value out of 64-bit range: {text!r}")
        return value
    try:
        value = float(text)
    except ValueError:
        return text
    if not math.isfinite(value):
        raise ValueError(f"non-finite value: {text!r}")
    return value


def _parse_ms(value: float, label: str) -> SimTime:
    if not math.isfinite(value):
        raise ValueError(f"{label} must be a finite number, got {value!r}")
    try:
        return SimTime.from_ms(value)
    except (OverflowError, ValueError):
        raise ValueError(f"{label} is out of range, got {value!r}") from None


def _time_ns(value: SimTime | int | None) -> int | None:
    if value is None:
        return None
    return value.ns if isinstance(value, SimTime) else value


def _time_ms(value: SimTime | int | None) -> float | None:
    if value is None:
        return None
    return value.ms if isinstance(value, SimTime) else value / 1e6


def _fmt_ms(value: SimTime | int | None) -> str:
    ms_val = _time_ms(value)
    return "-" if ms_val is None else f"{ms_val:g} ms"


def _fmt_num_ms(ms_value: float | int | None) -> str:
    return "-" if ms_value is None else f"{float(ms_value):g} ms"


def _fmt_event_participant(ev: Mapping[str, Any]) -> str:
    participant = ev.get("participant")
    part_s = "" if participant is None else str(participant)
    gen = ev.get("generation")
    if gen is not None:
        gen_reset = ev.get("generation_reset")
        if gen_reset is not None:
            return f"{part_s} (gen {gen}, reset {gen_reset})"
        return f"{part_s} (gen {gen})"
    return part_s


def _fmt_scalar(value: Any, text: str | None = None) -> str:
    if value is None:
        return "-"
    if text is not None:
        return f"{text} ({value})"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def _fmt_call_stack_param(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, float):
        return f"{value:g}"
    return str(value)


def _format_call_frame(frame: dict[str, Any]) -> str:
    file_name = frame.get("file")
    line = frame.get("line")
    has_line = isinstance(line, int) and not isinstance(line, bool)
    if file_name and has_line:
        loc = f"{file_name}:{line}"
    elif file_name:
        loc = str(file_name)
    elif has_line:
        loc = f"line {line}"
    else:
        loc = "-"
    meta: list[str] = []
    name = frame.get("name")
    if isinstance(name, str) and name:
        meta.append(f"step '{name}'")
    params = frame.get("params")
    if isinstance(params, dict):
        for k, v in params.items():
            meta.append(f"{k}={_fmt_call_stack_param(v)}")
    if meta:
        return f"{loc} ({', '.join(meta)})"
    return loc


def _dump_json(payload: Any, *, compact: bool = False) -> None:
    if compact:
        print(json.dumps(payload, separators=(",", ":"), allow_nan=False))
    else:
        print(json.dumps(payload, indent=2, allow_nan=False))


def _time_to_dict(t: Any) -> dict[str, Any]:
    if not t.available:
        return {
            "available": False,
            "now_ns": None,
            "now_ms": None,
            "paused": False,
            "pause_target_ns": None,
            "pause_target_ms": None,
            "speed": None,
            "running": False,
            "ended": False,
            "holding": False,
            "time_epoch": 0,
        }
    return {
        "available": True,
        "now_ns": _time_ns(t.now),
        "now_ms": _time_ms(t.now),
        "paused": bool(t.paused),
        "pause_target_ns": _time_ns(t.pause_target),
        "pause_target_ms": _time_ms(t.pause_target),
        "speed": t.speed,
        "running": bool(t.running),
        "ended": bool(getattr(t, "ended", False)),
        "holding": bool(getattr(t, "holding", False)),
        "time_epoch": int(getattr(t, "time_epoch", 0)),
    }


def _target_to_dict(t: Any, names: Sequence[str] = ()) -> dict[str, Any]:
    failed_var = None
    if t.failed_write is not None and 0 <= t.failed_write < len(names):
        failed_var = names[t.failed_write]
    entry: dict[str, Any] = {
        "peer": t.peer,
        "status": t.status,
        "applied_at_ns": _time_ns(t.applied_at),
        "applied_at_ms": _time_ms(t.applied_at),
        "late": bool(getattr(t, "late", False)),
        "reason": t.reason or "",
        "applied_writes": t.applied_writes,
        "failed_write": t.failed_write,
    }
    if failed_var is not None:
        entry["failed_variable"] = failed_var
    return entry


def _operation_to_dict(
    op: Any,
    names: Sequence[str] = (),
    *,
    run: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "seq": op.seq,
        "done": bool(op.done),
        "targets": [_target_to_dict(t, names) for t in op.targets],
    }
    if run is not None:
        payload["run"] = run
    return payload


def _print_operation(op: Any, names: Sequence[str] = ()) -> None:
    """Print each target's write status; ``names`` maps write positions to variable names."""
    if not op.targets:
        print(f"seq {op.seq} (done={op.done}, no targets)")
        return
    for t in op.targets:
        extra = f" at {_fmt_ms(t.applied_at)}" if t.applied_at is not None else ""
        reason = f" ({t.reason})" if t.reason else ""
        writes = ""
        if t.status == "cancelled":
            if t.applied_writes is None:
                writes = ", applied writes unknown"
            elif len(names) > 0:
                writes = f", {t.applied_writes} of {len(names)} writes took effect"
            else:
                noun = "write" if t.applied_writes == 1 else "writes"
                writes = f", {t.applied_writes} {noun} took effect"
        elif len(names) > 1 and t.applied_writes is not None and t.status in ("rejected", "invalid"):
            writes = f", {t.applied_writes} of {len(names)} writes took effect"
            if t.failed_write is not None and 0 <= t.failed_write < len(names):
                writes += f", refused: {names[t.failed_write]}"
        elif len(names) == 0 and t.status == "rejected":
            parts: list[str] = []
            if t.applied_writes is not None:
                noun = "write" if t.applied_writes == 1 else "writes"
                parts.append(f"{t.applied_writes} {noun} took effect")
            if t.failed_write is not None:
                parts.append(f"failed write #{t.failed_write}")
            if parts:
                writes = ", " + ", ".join(parts)
        print(f"seq {op.seq} {t.peer}: {t.status}{extra}{reason}{writes}")


def _print_time(t: Any) -> None:
    if not t.available:
        print("this server does not control the time")
        return
    state = "paused" if t.paused else ("running" if t.running else ("ended" if t.ended else "not started"))
    speed = "max" if t.speed is None else f"{t.speed:g}x"
    print(f"{state} at {_fmt_ms(t.now)}, speed {speed}" + (f", pause at {_fmt_ms(t.pause_target)}" if t.pause_target is not None else ""))


def _operation_failed(op: Any, wait_mode: str) -> bool:
    if not op.targets:
        return True
    if wait_mode == "done" and not op.done:
        return True
    ok_statuses = {"queued", "applied"} if wait_mode == "queued" else {"applied"}
    return any(t.status not in ok_statuses for t in op.targets)


def _format_write_error_diagnostic(err: Any, *, run_id: str | None) -> str:
    meta = [f"stage={err.stage}", f"outcome={err.outcome}"]
    if run_id:
        meta.append(f"run={run_id}")
    if err.seq is not None:
        meta.append(f"seq={err.seq}")
    return f"error: write failed ({', '.join(meta)}): {err}"


def _write_error_to_dict(
    err: Any,
    names: Sequence[str],
    *,
    run_id: str | None,
) -> dict[str, Any]:
    if err.operation is not None:
        payload = _operation_to_dict(err.operation, names, run=run_id)
    else:
        payload = {
            "seq": err.seq,
            "done": None,
            "targets": [],
        }
        if run_id is not None:
            payload["run"] = run_id
    code = getattr(err, "code", None)
    code_name = code.name if hasattr(code, "name") else (str(code) if code is not None else "")
    payload["error"] = {
        "stage": getattr(err, "stage", ""),
        "outcome": getattr(err, "outcome", ""),
        "code": code_name,
        "reason": getattr(err, "reason", ""),
        "message": str(err),
    }
    return payload


def _print_timeline_summary(data: dict[str, Any]) -> None:
    file_label = data.get("file") or "-"
    variant = f" (variant: {data['variant']})" if data.get("variant") else ""
    rec = _fmt_num_ms(data.get("recorded_to_ms"))
    step = _fmt_num_ms(data.get("time_step_ms"))
    print(f"file: {file_label}{variant} | recorded_to: {rec} | time_step: {step}")

    sc = data.get("scenario")
    if sc is not None:
        sc_name = sc.get("name") or sc.get("file") or "-"
        case_str = f" [case: {sc['case']}]" if sc.get("case") else ""
        fail_str = (
            f" at {_fmt_num_ms(sc['failed_at_ms'])}"
            if sc.get("status") == "failed" and sc.get("failed_at_ms") is not None
            else ""
        )
        counts = sc.get("step_counts", {})
        print(
            f"scenario: {sc_name}{case_str} -> {sc.get('status')}{fail_str} "
            f"(steps: {counts.get('total', 0)} total, "
            f"{counts.get('passed', 0)} passed, {counts.get('failed', 0)} failed, "
            f"{counts.get('not_run', 0)} not_run)"
        )
    else:
        print("mode: manual run (no scenario)")

    if data.get("params"):
        params_str = ", ".join(f"{p.get('name')}={p.get('value')}" for p in data["params"])
        print(f"params: {params_str}")

    for fail in data.get("failures", []):
        loc = f"{fail.get('file')}:{fail.get('line')}" if fail.get("file") and fail.get("line") else ""
        loc_str = f" ({loc})" if loc else ""
        step_idx = fail.get("step_index")
        target = f"step {step_idx}" if step_idx is not None else "scenario"
        at_part = f" at {_fmt_num_ms(fail['at_ms'])}" if fail.get("at_ms") is not None else ""
        text_part = f": {fail['text']}" if fail.get("text") else ""
        print(f"FAILURE {target} [{fail.get('code')}]{at_part}{loc_str}{text_part}")
        if fail.get("message"):
            print(f"  message: {fail['message']}")
        call_stack = fail.get("call_stack")
        if isinstance(call_stack, list):
            for frame in reversed(call_stack):
                if isinstance(frame, dict):
                    print(f"  called from: {_format_call_frame(frame)}")
        for cond in fail.get("conditions", []):
            exp_av = cond.get("expected_availability")
            exp_tr = cond.get("expected_transition")
            has_val_cmp = bool(cond.get("expected"))
            if exp_tr is not None:
                actual_str = _fmt_scalar(cond.get("actual"), cond.get("actual_text"))
                prev_str = _fmt_scalar(cond.get("previous"), cond.get("previous_text"))
                prev_ms = cond.get("previous_sample_ms")
                prev_part = f", previous {prev_str} (sample {_fmt_num_ms(prev_ms)})" if prev_ms is not None else ""
                tr_reason = cond.get("transition_reason")
                tr_reason_s = f" [{tr_reason}]" if tr_reason is not None else ""
                print(
                    f"  condition: {cond.get('variable')} expected {cond.get('expected_text')}, "
                    f"actual {actual_str} (sample {_fmt_num_ms(cond.get('sample_ms'))}){prev_part}{tr_reason_s}"
                )
            elif exp_av is not None:
                act_av = cond.get("actual_availability")
                av_ms = cond.get("availability_ms")
                av_since = cond.get("availability_since_ms")
                av_reason = cond.get("availability_reason")
                av_time_parts: list[str] = []
                if av_since is not None:
                    av_time_parts.append(f"since {_fmt_num_ms(av_since)}")
                if av_ms is not None:
                    av_time_parts.append(f"seen {_fmt_num_ms(av_ms)}")
                av_time_s = f" ({', '.join(av_time_parts)})" if av_time_parts else ""
                av_reason_s = f" [{av_reason}]" if av_reason is not None else ""
                av_detail = f"{act_av if act_av is not None else '-'}{av_time_s}{av_reason_s}"
                if not has_val_cmp:
                    print(
                        f"  condition: {cond.get('variable')} expected {cond.get('expected_text')}, "
                        f"actual availability {av_detail}"
                    )
                else:
                    actual_str = _fmt_scalar(cond.get("actual"), cond.get("actual_text"))
                    print(
                        f"  condition: {cond.get('variable')} expected {cond.get('expected_text')}, "
                        f"actual {actual_str} (sample {_fmt_num_ms(cond.get('sample_ms'))}), "
                        f"availability {av_detail}"
                    )
            else:
                actual_str = _fmt_scalar(cond.get("actual"), cond.get("actual_text"))
                print(
                    f"  condition: {cond.get('variable')} expected {cond.get('expected_text')}, "
                    f"actual {actual_str} (sample {_fmt_num_ms(cond.get('sample_ms'))})"
                )
            for rhs in cond.get("compared", []):
                rhs_str = _fmt_scalar(rhs.get("value"), rhs.get("value_text"))
                print(
                    f"    compared: {rhs.get('variable')} = {rhs_str} "
                    f"(sample {_fmt_num_ms(rhs.get('sample_ms'))})"
                )
        for wr in fail.get("writes", []):
            val_str = _fmt_scalar(wr.get("value"), wr.get("value_text"))
            cause = " [cause]" if wr.get("is_cause") else ""
            print(
                f"  write: {wr.get('variable')} = {val_str} at {_fmt_num_ms(wr.get('at_ms'))} "
                f"applied={wr.get('applied')}{cause}"
            )

    vars_block = data.get("variables", {})
    var_items = vars_block.get("items", [])
    trunc_v = f" (showing {len(var_items)} of {vars_block.get('total', 0)})" if vars_block.get("truncated") else ""
    print(f"variables ({vars_block.get('total', 0)}){trunc_v}:")
    for v in var_items:
        init_s = _fmt_scalar(v.get("initial"), v.get("initial_text"))
        fin_s = _fmt_scalar(v.get("final"), v.get("final_text"))
        rng = ""
        if v.get("min") is not None and v.get("max") is not None:
            rng = f" [{_fmt_scalar(v['min'])}..{_fmt_scalar(v['max'])}]"
        unit = f" {v['unit']}" if v.get("unit") else ""
        na = f" not_applied={v['not_applied_count']}" if v.get("not_applied_count") else ""
        gaps_count = v.get("gaps_count", 0)
        if isinstance(gaps_count, int) and not isinstance(gaps_count, bool) and gaps_count > 0:
            gap_reasons = v.get("gap_reasons")
            if isinstance(gap_reasons, Mapping) and gap_reasons:
                breakdown = ", ".join(f"{k}={c}" for k, c in sorted(gap_reasons.items()))
                gaps_s = f" gaps={gaps_count} ({breakdown})"
            else:
                gaps_s = f" gaps={gaps_count}"
        else:
            gaps_s = ""
        print(
            f"  {v['name']}{unit}\t{init_s} -> {fin_s}{rng}\t"
            f"changes={v.get('changes', 0)} last={_fmt_num_ms(v.get('last_change_ms'))} "
            f"pts={v.get('points', 0)}{na}{gaps_s}"
        )

    ev_block = data.get("events", {})
    ev_recording = ev_block.get("recording", "unknown")
    if ev_block.get("total", 0) > 0:
        levels = ", ".join(f"{k}={v}" for k, v in sorted(ev_block.get("by_level", {}).items()))
        print(f"events: {ev_block['total']} ({levels})")
        hl = ev_block.get("highlights", {})
        for ev in hl.get("items", []):
            print(f"  [{_fmt_num_ms(ev.get('at_ms'))}] {_fmt_event_participant(ev)} {ev.get('level')}: {ev.get('text')}")
        if hl.get("truncated"):
            print(f"  ... ({hl['total'] - len(hl['items'])} more warning/error events)")
    elif ev_recording == "enabled":
        print("events: 0 (recording enabled)")
    elif ev_recording == "disabled":
        print("events: recording disabled")
    else:
        print("events: unknown (recording state not recorded in legacy timeline)")

    can_block = data.get("can", {})
    if can_block.get("total", 0) > 0:
        nets = ", ".join(f"{k}={v}" for k, v in sorted(can_block.get("by_network", {}).items()))
        print(f"can_frames: {can_block['total']} ({nets})")
        by_pgn = can_block.get("by_pgn", {})
        for grp in by_pgn.get("items", []):
            srcs = ",".join(grp.get("sources", []))
            print(
                f"  PGN {grp['pgn_hex']} ({grp['network']}): "
                f"{grp['count']} frames, SA=[{srcs}], "
                f"{_fmt_num_ms(grp.get('first_ms'))}..{_fmt_num_ms(grp.get('last_ms'))}"
            )
        if by_pgn.get("truncated"):
            rem = by_pgn.get("total", 0) - len(by_pgn.get("items", []))
            print(f"  ... ({rem} more PGNs)")
        by_std = can_block.get("by_standard_id")
        if by_std is not None:
            for grp in by_std.get("items", []):
                print(
                    f"  ID {grp['id_hex']} ({grp['network']}): "
                    f"{grp['count']} frames, "
                    f"{_fmt_num_ms(grp.get('first_ms'))}..{_fmt_num_ms(grp.get('last_ms'))}"
                )
            if by_std.get("truncated"):
                rem = by_std.get("total", 0) - len(by_std.get("items", []))
                print(f"  ... ({rem} more standard CAN IDs)")
        else:
            by_id = can_block.get("by_id", {})
            for grp in by_id.get("items", []):
                if grp.get("extended") and by_pgn.get("items"):
                    continue
                print(
                    f"  ID {grp['id_hex']} ({grp['network']}): "
                    f"{grp['count']} frames, "
                    f"{_fmt_num_ms(grp.get('first_ms'))}..{_fmt_num_ms(grp.get('last_ms'))}"
                )
            if by_id.get("truncated"):
                rem = by_id.get("total", 0) - len(by_id.get("items", []))
                print(f"  ... ({rem} more CAN IDs)")

    faults_block = data.get("faults", {})
    if faults_block.get("total", 0) > 0:
        def _fmt_drop_total(val: Any, unmeasured: int) -> str:
            if val is None:
                return "unmeasured"
            if unmeasured > 0:
                return f"{val} (+{unmeasured} unmeasured)"
            return str(val)

        def _fmt_drop_item(val: Any) -> str:
            return "unmeasured" if val is None else str(val)

        tx_total_s = _fmt_drop_total(
            faults_block.get("tx_canceled"),
            int(faults_block.get("tx_canceled_unmeasured") or 0),
        )
        rx_total_s = _fmt_drop_total(
            faults_block.get("rx_suppressed"),
            int(faults_block.get("rx_suppressed_unmeasured") or 0),
        )
        print(
            f"faults: {faults_block['total']} "
            f"(applied={faults_block.get('applied', 0)}, unapplied={faults_block.get('unapplied', 0)}, "
            f"tx_canceled={tx_total_s}, rx_suppressed={rx_total_s})"
        )
        for f in faults_block.get("items", []):
            target = f"{f['participant']}/{f['controller']}" if f.get("controller") else f.get("participant", "")
            if f.get("applied"):
                win = f"{_fmt_num_ms(f.get('effective_start_ms'))}..{_fmt_num_ms(f.get('effective_end_ms'))}"
            else:
                req_end = _fmt_num_ms(f.get("requested_end_ms")) if f.get("requested_end_ms") is not None else "open"
                win = f"unapplied (req {_fmt_num_ms(f.get('requested_start_ms'))}..{req_end})"
            dc = f.get("drop_counts") or {}
            print(
                f"  #{f.get('index')} [{f.get('placement')}] {f.get('network')} {target} "
                f"dir={f.get('direction')} {win} reason={f.get('end_reason')} "
                f"tx={_fmt_drop_item(dc.get('tx_canceled'))} rx={_fmt_drop_item(dc.get('rx_suppressed'))} "
                f"matched={f.get('matched_controllers', 0)}"
            )
        if faults_block.get("truncated"):
            rem = faults_block.get("total", 0) - len(faults_block.get("items", []))
            print(f"  ... ({rem} more faults)")

    for warn in data.get("warnings", []):
        print(f"WARNING [{warn.get('kind')}]: {warn.get('message')}")


def _print_timeline_window(data: dict[str, Any]) -> None:
    hdr = f"window {_fmt_num_ms(data['from_ms'])} .. {_fmt_num_ms(data['to_ms'])}"
    if data.get("around_failure"):
        hdr += f" (around failure at {_fmt_num_ms(data.get('failure_ms'))})"
    if data.get("truncated"):
        hdr += " [truncated]"
    print(hdr)
    for s in data.get("series", []):
        init = s.get("initial")
        if init is not None:
            init_s = f"{_fmt_scalar(init['value'])} (from {_fmt_num_ms(init['at_ms'])})"
            if "base" in init:
                init_s += f" base={_fmt_scalar(init['base'])}"
        else:
            init_s = "-"
        trunc = f" (showing {len(s['points'])}/{s['total']})" if s.get("truncated") else f" ({s['total']} pts)"
        na = f" [not_applied_omitted={s['not_applied_omitted']}]" if s.get("not_applied_omitted") else ""
        dropped_gaps = s.get("dropped_gaps") or []
        dropped_s = (
            " [dropped_gaps="
            + ", ".join(
                f"{_fmt_num_ms(g['from_ms'])}..{_fmt_num_ms(g['before_ms'])}({g['count']})"
                for g in dropped_gaps
            )
            + "]"
            if dropped_gaps
            else ""
        )
        unobserved_gaps = s.get("gaps") or []
        unobserved_s = (
            " [gaps=" + ", ".join(_fmt_series_gap(g) for g in unobserved_gaps) + "]"
            if unobserved_gaps
            else ""
        )
        print(f"  {s['variable']} [{s['source']}] initial={init_s}{trunc}{na}{dropped_s}{unobserved_s}")
        for pt in s.get("points", []):
            base_s = f" base={_fmt_scalar(pt['base'])}" if "base" in pt else ""
            app_s = f" applied={pt['applied']}" if "applied" in pt else ""
            print(f"    {_fmt_num_ms(pt['at_ms'])}\t{_fmt_scalar(pt['value'])}{base_s}{app_s}")
        if "availability" in s:
            av_init = s.get("initial_availability") or "-"
            av_items = s.get("availability") or []
            av_tot = s.get("availability_total", len(av_items))
            av_trunc = (
                f" (showing {len(av_items)}/{av_tot})"
                if s.get("availability_truncated")
                else f" ({av_tot} transitions)"
            )
            print(f"    availability: initial={av_init}{av_trunc}")
            for av in av_items:
                st_s = av["state"] if av.get("state") is not None else "null"
                print(f"      {_fmt_num_ms(av['at_ms'])}\t{st_s}")
    ev_block = data.get("events")
    if ev_block is not None:
        if ev_block.get("total", 0) > 0:
            trunc = f" (showing {len(ev_block['items'])}/{ev_block['total']})" if ev_block.get("truncated") else ""
            print(f"  events ({ev_block['total']}){trunc}:")
            for ev in ev_block["items"]:
                print(f"    {_fmt_num_ms(ev['at_ms'])}\t{_fmt_event_participant(ev)}\t{ev['level']}\t{ev['text']}")
        else:
            ev_recording = ev_block.get("recording", "unknown")
            if ev_recording == "disabled":
                print("  events: recording disabled (0; run with --record-events to capture ECU events)")
            elif ev_recording == "enabled":
                print("  events (0, recording enabled):")
            else:
                print("  events (0, recording state unknown):")
    can_block = data.get("can_frames")
    if can_block is not None:
        can_items = can_block.get("items", [])
        can_total = can_block.get("total")
        if (can_total is not None and can_total > 0) or (
            can_total is None and (can_items or can_block.get("truncated"))
        ):
            if can_total is not None:
                trunc = f" (showing {len(can_items)}/{can_total})" if can_block.get("truncated") else ""
                print(f"  can_frames ({can_total}){trunc}:")
            else:
                trunc = " (more available)" if can_block.get("truncated") else ""
                print(f"  can_frames (showing {len(can_items)}){trunc}:")
            for fr in can_items:
                j_info = _fmt_j1939(fr.get("j1939"))
                j_s = f" {j_info}" if j_info else ""
                print(f"    {_fmt_num_ms(fr['at_ms'])}\t{fr['network']}\t{fr['id_hex']}\tdlc={fr['dlc']}\t{fr['data']}{j_s}")
    fault_block = data.get("faults")
    if fault_block is not None and fault_block.get("total", 0) > 0:
        trunc = f" (showing {len(fault_block['items'])}/{fault_block['total']})" if fault_block.get("truncated") else ""
        print(f"  faults ({fault_block['total']}){trunc}:")
        for f in fault_block["items"]:
            target = f"{f['participant']}/{f['controller']}" if f.get("controller") else f.get("participant", "")
            win = (
                f"{_fmt_num_ms(f.get('effective_start_ms'))}..{_fmt_num_ms(f.get('effective_end_ms'))}"
                if f.get("applied")
                else f"unapplied (req {_fmt_num_ms(f.get('requested_start_ms'))})"
            )
            print(f"    #{f.get('index')}\t{f.get('placement')}\t{f.get('network')}\t{target}\t{f.get('direction')}\t{win}")


def _print_timeline_stats(data: dict[str, Any]) -> None:
    rng = ""
    if data.get("from_ms") is not None or data.get("to_ms") is not None:
        rng = f" [{_fmt_num_ms(data.get('from_ms'))}..{_fmt_num_ms(data.get('to_ms'))}]"
    trunc = f" (showing {len(data['items'])}/{data['total']})" if data.get("truncated") else ""
    print(f"stats ({data['total']} variables{rng}, recorded_to={_fmt_num_ms(data.get('recorded_to_ms'))}){trunc}:")
    for v in data.get("items", []):
        init_s = _fmt_scalar(v.get("initial"), v.get("initial_text"))
        fin_s = _fmt_scalar(v.get("final"), v.get("final_text"))
        rng_s = f" min={_fmt_scalar(v['min'])} max={_fmt_scalar(v['max'])}" if v.get("min") is not None else ""
        unit = f" {v['unit']}" if v.get("unit") else ""
        print(
            f"  {v['name']}{unit}\tinitial={init_s} final={fin_s}{rng_s}\t"
            f"changes={v['changes']} first_change={_fmt_num_ms(v.get('first_change_ms'))} "
            f"last_change={_fmt_num_ms(v.get('last_change_ms'))} pts={v['points']}"
        )


def _print_timeline_events(data: dict[str, Any]) -> None:
    trunc = f" (showing {len(data['items'])}/{data['total']})" if data.get("truncated") else ""
    ev_recording = data.get("recording", "unknown")
    if data["total"] == 0:
        if ev_recording == "disabled":
            print("events: recording disabled (0; run with --record-events to capture ECU events)")
        elif ev_recording == "enabled":
            print("events (0, recording enabled):")
        else:
            print("events (0, recording state unknown):")
    else:
        print(f"events ({data['total']}){trunc}:")
    for ev in data.get("items", []):
        print(f"  {_fmt_num_ms(ev['at_ms'])}\t{_fmt_event_participant(ev)}\t{ev['level']}\t{ev['text']}")


def _print_timeline_export(report: Any, *, stream: Any) -> None:
    ex = report.execution
    sg = report.source_gaps
    cv = report.conversion
    dest = report.output_path if report.output_path is not None else "stdout"
    print(
        f"exported {ex.written_frames} frames to {dest} "
        f"(format={report.format}, matched={ex.matched_frames}, skipped={ex.skipped_frames}, "
        f"complete={'true' if ex.complete else 'false'})",
        file=stream,
    )
    if not sg.clean_close:
        print("  WARNING: source .canlog was not cleanly closed (tail may be truncated)", file=stream)
    if sg.requested_evicted:
        print("  WARNING: requested scope overlaps ring-buffer eviction", file=stream)
    if sg.matching_networks_have_untimed_drops:
        print(
            f"  WARNING: matching network(s) recorded {sg.matching_networks_untimed_dropped} "
            "untimed dropped frames (timestamp unknown)",
            file=stream,
        )
    if cv.has_value_or_frame_loss:
        parts: list[str] = []
        if cv.value_losses:
            losses_s = ", ".join(f"{k}={v}" for k, v in sorted(cv.value_losses.items()))
            parts.append(f"value_losses=({losses_s})")
        if cv.skipped_reasons:
            skip_s = ", ".join(f"{k}={v}" for k, v in sorted(cv.skipped_reasons.items()))
            parts.append(f"skipped_reasons=({skip_s})")
        print(f"  NOTE: conversion loss: {'; '.join(parts)}", file=stream)


def _diff_field_changed_fallback(a: Any, b: Any) -> bool:
    if type(a) is bool or type(b) is bool:
        return not (type(a) is type(b) and a == b)
    if isinstance(a, Mapping) and isinstance(b, Mapping):
        if a.keys() != b.keys():
            return True
        return any(_diff_field_changed_fallback(a[k], b[k]) for k in a)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        if len(a) != len(b):
            return True
        return any(_diff_field_changed_fallback(x, y) for x, y in zip(a, b))
    if isinstance(a, (Mapping, list, tuple)) or isinstance(b, (Mapping, list, tuple)):
        return True
    return bool(a != b)


def _fmt_diff_comparison(comp: dict[str, Any]) -> str:
    op = comp.get("op", "?")
    target = comp["variable"] if comp.get("variable") is not None else _fmt_scalar(comp.get("value"))
    tol = comp.get("tolerance")
    if tol is not None:
        return f"{op} {target} ± {_fmt_scalar(tol)}"
    return f"{op} {target}"


def _fmt_diff_expected(expected: Sequence[dict[str, Any]] | None) -> str:
    if expected is None:
        return "-"
    return ", ".join(_fmt_diff_comparison(c) for c in expected)


def _fmt_diff_compared(compared: Sequence[dict[str, Any]] | None) -> str:
    if not compared:
        return "none"
    return ", ".join(
        f"{c.get('variable')}={_fmt_scalar(c.get('value'))}@{_fmt_num_ms(c.get('sample_ms'))}"
        for c in compared
    )


def _fmt_diff_failure_write(idx: int | None, variable: str | None) -> str:
    if idx is None:
        return "none"
    return f"[{idx}] {variable}" if variable is not None else f"[{idx}]"


def _fmt_diff_reason_str(reason: str | None) -> str:
    if reason is None:
        return "none"
    return json.dumps(reason, ensure_ascii=False)


_CLI_CAN_EVIDENCE_FIELDS = (
    "network",
    "kind",
    "message",
    "can_id",
    "extended",
    "pgn",
    "sa",
    "da",
    "at_ms",
    "started_at_ms",
    "observable_at_ms",
    "ack_at_ms",
    "matched_count",
)
_CLI_CAN_TIME_CONTEXT_FIELDS = (
    ("started_at_ms", "started_at"),
    ("at_ms", "at"),
    ("observable_at_ms", "observable_at"),
    ("ack_at_ms", "ack_at"),
)


def _print_step_condition_diffs(
    cond_diffs: Sequence[dict[str, Any]],
    cond_reasons: dict[int, frozenset[str]] | None,
) -> None:
    for cd in cond_diffs:
        change = cd["change"]
        cid = cd["condition"]
        if change in ("added", "removed"):
            side = "after" if change == "added" else "before"
            var_s = cd.get(f"{side}_variable") or "-"
            exp = cd.get(f"{side}_expected")
            exp_av = cd.get(f"{side}_expected_availability")
            exp_tr = cd.get(f"{side}_expected_transition")
            exp_chunks: list[str] = []
            if exp:
                exp_chunks.append(_fmt_diff_expected(exp))
            if exp_av is not None:
                exp_chunks.append(f"availability {exp_av}")
            if exp_tr is not None:
                exp_chunks.append(f"transition {exp_tr}")
            if exp_chunks:
                exp_s = f" ({', '.join(exp_chunks)})"
            elif exp is not None:
                exp_s = f" ({_fmt_diff_expected(exp)})"
            else:
                exp_s = ""
            detail_parts: list[str] = []
            if exp or exp_av is None or cd.get(f"{side}_actual") is not None:
                detail_parts.append(f"actual={_fmt_scalar(cd.get(f'{side}_actual'))}")
                sms = cd.get(f"{side}_sample_ms")
                if sms is not None:
                    detail_parts.append(f"at {_fmt_num_ms(sms)}")
            if (
                exp_av is not None
                or cd.get(f"{side}_actual_availability") is not None
                or cd.get(f"{side}_availability_reason") is not None
            ):
                act_av = cd.get(f"{side}_actual_availability")
                detail_parts.append(f"availability={act_av if act_av is not None else '-'}")
                av_ms = cd.get(f"{side}_availability_ms")
                if av_ms is not None:
                    detail_parts.append(f"availability_ms={_fmt_num_ms(av_ms)}")
                av_since = cd.get(f"{side}_availability_since_ms")
                if av_since is not None:
                    detail_parts.append(f"availability_since_ms={_fmt_num_ms(av_since)}")
                av_reason = cd.get(f"{side}_availability_reason")
                if av_reason is not None:
                    detail_parts.append(f"availability_reason={av_reason}")
            if (
                exp_tr is not None
                or cd.get(f"{side}_previous") is not None
                or cd.get(f"{side}_previous_sample_ms") is not None
                or cd.get(f"{side}_transition_reason") is not None
            ):
                if cd.get(f"{side}_previous") is not None or cd.get(f"{side}_previous_sample_ms") is not None:
                    detail_parts.append(f"previous={_fmt_scalar(cd.get(f'{side}_previous'))}")
                    if cd.get(f"{side}_previous_sample_ms") is not None:
                        detail_parts.append(f"previous_sample_ms={_fmt_num_ms(cd.get(f'{side}_previous_sample_ms'))}")
                tr_reason = cd.get(f"{side}_transition_reason")
                if tr_reason is not None:
                    detail_parts.append(f"transition_reason={tr_reason}")
            cmps = cd.get(f"{side}_compared")
            if cmps:
                detail_parts.append(f"compared=[{_fmt_diff_compared(cmps)}]")
            detail_s = f" {' '.join(detail_parts)}" if detail_parts else ""
            print(f"    cond[{cid}] ({change}): {var_s}{exp_s}{detail_s}")
            continue
        if cond_reasons is not None:
            cr = cond_reasons.get(cid, frozenset())
        else:
            cr = frozenset(
                f
                for f in (
                    "variable",
                    "expected",
                    "actual",
                    "sample_ms",
                    "expected_availability",
                    "actual_availability",
                    "availability_ms",
                    "availability_since_ms",
                    "availability_reason",
                    "expected_transition",
                    "previous",
                    "previous_sample_ms",
                    "transition_reason",
                    "compared",
                )
                if _diff_field_changed_fallback(cd.get(f"before_{f}"), cd.get(f"after_{f}"))
            )
        var_part = (
            f"{cd.get('before_variable') or '-'} -> {cd.get('after_variable') or '-'}"
            if "variable" in cr
            else (cd.get("after_variable") or "-")
        )
        exp_ctx_chunks: list[str] = []
        if "expected" not in cr and cd.get("after_expected"):
            exp_ctx_chunks.append(_fmt_diff_expected(cd.get("after_expected")))
        if "expected_availability" not in cr and cd.get("after_expected_availability") is not None:
            exp_ctx_chunks.append(f"availability {cd.get('after_expected_availability')}")
        if "expected_transition" not in cr and cd.get("after_expected_transition") is not None:
            exp_ctx_chunks.append(f"transition {cd.get('after_expected_transition')}")
        if exp_ctx_chunks:
            exp_ctx = f" ({', '.join(exp_ctx_chunks)})"
        elif (
            "expected" not in cr
            and cd.get("after_expected") is not None
            and cd.get("after_expected_availability") is None
            and cd.get("after_expected_transition") is None
        ):
            exp_ctx = f" ({_fmt_diff_expected(cd.get('after_expected'))})"
        else:
            exp_ctx = ""
        parts: list[str] = []
        if "expected" in cr:
            parts.append(
                f"expected [{_fmt_diff_expected(cd.get('before_expected'))}] -> "
                f"[{_fmt_diff_expected(cd.get('after_expected'))}]"
            )
        if "expected_availability" in cr:
            parts.append(
                f"expected_availability {cd.get('before_expected_availability') or '-'} -> "
                f"{cd.get('after_expected_availability') or '-'}"
            )
        if "actual" in cr:
            parts.append(
                f"actual {_fmt_scalar(cd.get('before_actual'))} -> {_fmt_scalar(cd.get('after_actual'))}"
            )
        if "sample_ms" in cr:
            parts.append(
                f"sample_ms {_fmt_num_ms(cd.get('before_sample_ms'))} -> {_fmt_num_ms(cd.get('after_sample_ms'))}"
            )
        if "actual_availability" in cr:
            parts.append(
                f"actual_availability {cd.get('before_actual_availability') or '-'} -> "
                f"{cd.get('after_actual_availability') or '-'}"
            )
        if "availability_ms" in cr:
            parts.append(
                f"availability_ms {_fmt_num_ms(cd.get('before_availability_ms'))} -> "
                f"{_fmt_num_ms(cd.get('after_availability_ms'))}"
            )
        if "availability_since_ms" in cr:
            parts.append(
                f"availability_since_ms {_fmt_num_ms(cd.get('before_availability_since_ms'))} -> "
                f"{_fmt_num_ms(cd.get('after_availability_since_ms'))}"
            )
        if "availability_reason" in cr:
            parts.append(
                f"availability_reason {cd.get('before_availability_reason') or 'none'} -> "
                f"{cd.get('after_availability_reason') or 'none'}"
            )
        if "expected_transition" in cr:
            parts.append(
                f"expected_transition {cd.get('before_expected_transition') or '-'} -> "
                f"{cd.get('after_expected_transition') or '-'}"
            )
        if "previous" in cr:
            parts.append(
                f"previous {_fmt_scalar(cd.get('before_previous'))} -> {_fmt_scalar(cd.get('after_previous'))}"
            )
        if "previous_sample_ms" in cr:
            parts.append(
                f"previous_sample_ms {_fmt_num_ms(cd.get('before_previous_sample_ms'))} -> "
                f"{_fmt_num_ms(cd.get('after_previous_sample_ms'))}"
            )
        if "transition_reason" in cr:
            parts.append(
                f"transition_reason {cd.get('before_transition_reason') or 'none'} -> "
                f"{cd.get('after_transition_reason') or 'none'}"
            )
        if "compared" in cr:
            parts.append(
                f"compared [{_fmt_diff_compared(cd.get('before_compared'))}] -> "
                f"[{_fmt_diff_compared(cd.get('after_compared'))}]"
            )
        tail = (
            f" (at {_fmt_num_ms(cd.get('after_sample_ms'))})"
            if ("sample_ms" not in cr and cd.get("after_sample_ms") is not None)
            else ""
        )
        if parts:
            print(f"    cond[{cid}] {var_part}{exp_ctx}: {' | '.join(parts)}{tail}")
        else:
            print(f"    cond[{cid}] {var_part}{exp_ctx}{tail}")


def _print_step_write_diffs(
    write_diffs: Sequence[dict[str, Any]],
    write_reasons: dict[int, frozenset[str]] | None,
) -> None:
    for wd in write_diffs:
        change = wd["change"]
        widx = wd["index"]
        if change in ("added", "removed"):
            side = "after" if change == "added" else "before"
            var_s = wd.get(f"{side}_variable") or "-"
            parts = [f"value={_fmt_scalar(wd.get(f'{side}_value'))}"]
            if wd.get(f"{side}_at_ms") is not None:
                parts.append(f"at {_fmt_num_ms(wd.get(f'{side}_at_ms'))}")
            parts.append(f"applied={_fmt_scalar(wd.get(f'{side}_applied'))}")
            if wd.get(f"{side}_reason") is not None:
                parts.append(f"reason={_fmt_diff_reason_str(wd.get(f'{side}_reason'))}")
            print(f"    write[{widx}] ({change}): {var_s} {' '.join(parts)}")
            continue
        if write_reasons is not None:
            wr = write_reasons.get(widx, frozenset())
        else:
            wr = frozenset(
                f
                for f in ("variable", "at_ms", "value", "applied", "reason")
                if _diff_field_changed_fallback(wd.get(f"before_{f}"), wd.get(f"after_{f}"))
            )
        var_part = (
            f"{wd.get('before_variable') or '-'} -> {wd.get('after_variable') or '-'}"
            if "variable" in wr
            else (wd.get("after_variable") or "-")
        )
        parts = []
        if "at_ms" in wr:
            parts.append(f"at_ms {_fmt_num_ms(wd.get('before_at_ms'))} -> {_fmt_num_ms(wd.get('after_at_ms'))}")
        if "value" in wr:
            parts.append(f"value {_fmt_scalar(wd.get('before_value'))} -> {_fmt_scalar(wd.get('after_value'))}")
        if "applied" in wr:
            parts.append(
                f"applied {_fmt_scalar(wd.get('before_applied'))} -> {_fmt_scalar(wd.get('after_applied'))}"
            )
        if "reason" in wr:
            parts.append(
                f"reason {_fmt_diff_reason_str(wd.get('before_reason'))} -> "
                f"{_fmt_diff_reason_str(wd.get('after_reason'))}"
            )
        tail = (
            f" (at {_fmt_num_ms(wd.get('after_at_ms'))})"
            if ("at_ms" not in wr and wd.get("after_at_ms") is not None)
            else ""
        )
        if parts:
            print(f"    write[{widx}] {var_part}: {' | '.join(parts)}{tail}")
        else:
            print(f"    write[{widx}] {var_part}{tail}")


def _print_step_can_evidence_diff(
    ced: dict[str, Any],
    ce_reasons: frozenset[str] | None,
    sig_reasons: dict[str, frozenset[str]] | None,
) -> None:
    change = ced["change"]
    if change in ("added", "removed"):
        side = "after" if change == "added" else "before"
        net = ced.get(f"{side}_network") or "-"
        kind = ced.get(f"{side}_kind") or "-"
        target_parts: list[str] = []
        for field in ("message", "pgn", "can_id", "extended", "sa", "da"):
            val = ced.get(f"{side}_{field}")
            if val is not None:
                target_parts.append(f"{field}={_fmt_scalar(val)}")
        target_s = f" ({', '.join(target_parts)})" if target_parts else ""
        at_val = ced.get(f"{side}_at_ms")
        at_s = f" at={_fmt_num_ms(at_val)}" if at_val is not None else ""
        print(
            f"    can_evidence ({change}): {net} {kind}{target_s} "
            f"matched_count={_fmt_scalar(ced.get(f'{side}_matched_count'))}{at_s}"
        )
    else:
        if ce_reasons is not None:
            cer = ce_reasons
        else:
            cer = frozenset(
                f
                for f in _CLI_CAN_EVIDENCE_FIELDS
                if _diff_field_changed_fallback(ced.get(f"before_{f}"), ced.get(f"after_{f}"))
            )
        net = ced.get("after_network") or "-"
        kind = ced.get("after_kind") or "-"
        ctx_parts: list[str] = []
        for field in ("message", "pgn", "can_id", "sa", "da"):
            if field not in cer and ced.get(f"after_{field}") is not None:
                ctx_parts.append(f"{field}={_fmt_scalar(ced.get(f'after_{field}'))}")
        ctx_s = f" ({', '.join(ctx_parts)})" if ctx_parts else ""
        changes: list[str] = []
        any_time_changed = False
        for field in _CLI_CAN_EVIDENCE_FIELDS:
            if field not in cer:
                continue
            if field.endswith("_ms"):
                any_time_changed = True
                bv = _fmt_num_ms(ced.get(f"before_{field}"))
                av = _fmt_num_ms(ced.get(f"after_{field}"))
            else:
                bv = _fmt_scalar(ced.get(f"before_{field}"))
                av = _fmt_scalar(ced.get(f"after_{field}"))
            changes.append(f"{field} {bv} -> {av}")
        time_tail = ""
        if any_time_changed:
            tctx = [
                f"{label} {_fmt_num_ms(ced.get(f'after_{field}'))}"
                for field, label in _CLI_CAN_TIME_CONTEXT_FIELDS
                if field not in cer and ced.get(f"after_{field}") is not None
            ]
            if tctx:
                time_tail = f" ({', '.join(tctx)})"
        if changes:
            print(f"    can_evidence {net} {kind}{ctx_s}: {' | '.join(changes)}{time_tail}")
        else:
            print(f"    can_evidence {net} {kind}{ctx_s}:")

    for sigd in ced.get("signal_diffs", []):
        sname = sigd["name"]
        schange = sigd["change"]
        if schange in ("added", "removed"):
            side = "after" if schange == "added" else "before"
            print(
                f"      signal {sname} ({schange}): expected={sigd.get(f'{side}_expected')} "
                f"actual={sigd.get(f'{side}_actual')} state={sigd.get(f'{side}_state')} "
                f"matched={_fmt_scalar(sigd.get(f'{side}_matched'))}"
            )
            continue
        if sig_reasons is not None:
            sr = sig_reasons.get(sname, frozenset())
        else:
            sr = frozenset(
                sf
                for sf in ("expected", "actual", "state", "matched")
                if _diff_field_changed_fallback(sigd.get(f"before_{sf}"), sigd.get(f"after_{sf}"))
            )
        sparts: list[str] = []
        for sf in ("expected", "actual", "state", "matched"):
            if sf not in sr:
                continue
            if sf == "matched":
                sparts.append(
                    f"matched {_fmt_scalar(sigd.get('before_matched'))} -> {_fmt_scalar(sigd.get('after_matched'))}"
                )
            else:
                sparts.append(f"{sf} {sigd.get(f'before_{sf}')} -> {sigd.get(f'after_{sf}')}")
        print(f"      signal {sname}: {' | '.join(sparts)}")


def _fmt_observed_sample(val: Any, at_ms: Any) -> str:
    if at_ms is None:
        return "-"
    return f"{_fmt_scalar(val)}@{_fmt_num_ms(at_ms)}"


def _fmt_series_gap(gap: Mapping[str, Any]) -> str:
    after_s = _fmt_num_ms(gap.get("after_ms"))
    before_s = _fmt_num_ms(gap.get("before_ms")) if gap.get("before_ms") is not None else "end"
    to_gen = gap.get("to_generation")
    to_gen_s = str(to_gen) if to_gen is not None else "none"
    return f"{after_s}..{before_s} {gap.get('kind', '?')} (gen {gap.get('from_generation', '?')}->{to_gen_s})"


def _fmt_peer_generation(pg: Mapping[str, Any] | None) -> str:
    if not isinstance(pg, Mapping):
        return "-"
    first_s = _fmt_num_ms(pg.get("first_step_ms")) if pg.get("first_step_ms") is not None else "null"
    return (
        f"first_step={first_s} "
        f"origin={pg.get('first_step_origin', '?')} "
        f"reconnects={pg.get('reconnects', '?')}"
    )


def _print_timeline_diff(data: dict[str, Any], reasons: Any = None) -> None:
    state = "identical" if data["identical"] else "different"
    print(
        f"diff: {state} | common_end={_fmt_num_ms(data['common_end_ms'])} | "
        f"end_diff={_fmt_num_ms(data['end_time_diff_ms'])} | "
        f"status: {data['before_status']} -> {data['after_status']}"
    )
    sfd = data.get("scenario_failure_diff")
    if isinstance(sfd, dict):
        if reasons is not None:
            sf_reasons = reasons.scenario_failure_fields
        else:
            sf_reasons = frozenset(
                f
                for f in ("failed_at_ms", "code")
                if _diff_field_changed_fallback(sfd.get(f"before_{f}"), sfd.get(f"after_{f}"))
            )
        sf_parts: list[str] = []
        if "failed_at_ms" in sf_reasons:
            sf_parts.append(
                f"failed_at_ms {_fmt_num_ms(sfd.get('before_failed_at_ms'))} -> "
                f"{_fmt_num_ms(sfd.get('after_failed_at_ms'))}"
            )
        elif sfd.get("after_failed_at_ms") is not None:
            sf_parts.append(f"at {_fmt_num_ms(sfd.get('after_failed_at_ms'))}")
        if "code" in sf_reasons:
            sf_parts.append(f"code {sfd.get('before_code') or 'none'} -> {sfd.get('after_code') or 'none'}")
        elif sfd.get("after_code") is not None:
            sf_parts.append(f"code={sfd.get('after_code')}")
        print(f"scenario_failure_diff: {' | '.join(sf_parts)}")
    if data.get("step_diffs"):
        print(f"step_diffs ({len(data['step_diffs'])}):")
        for sd in data["step_diffs"]:
            idx = sd["index"]
            change = sd["change"]
            has_split_text = "before_text" in sd or "after_text" in sd
            before_text = (
                sd.get("before_text")
                if has_split_text
                else (sd.get("text") if change == "removed" else None)
            )
            after_text = (
                sd.get("after_text")
                if has_split_text
                else (sd.get("text") if change in ("added", "changed") else None)
            )
            step_r = reasons.steps.get(idx) if reasons is not None else None
            if change in ("added", "removed"):
                side_status = sd.get("after_status") if change == "added" else sd.get("before_status")
                side_at = sd.get("after_at_ms") if change == "added" else sd.get("before_at_ms")
                side_code = sd.get("after_code") if change == "added" else sd.get("before_code")
                side_text = after_text if change == "added" else before_text
                side_extras: list[str] = []
                if side_code:
                    side_extras.append(f"code: {side_code}")
                if side_text:
                    side_extras.append(side_text)
                side_extra_s = f" | {' | '.join(side_extras)}" if side_extras else ""
                print(
                    f"  step {idx} ({change}): "
                    f"{side_status}@{_fmt_num_ms(side_at)}{side_extra_s}"
                )
                s_fields: frozenset[str] = frozenset()
            else:
                if step_r is not None:
                    s_fields = step_r.step_fields
                else:
                    raw_checks: list[tuple[str, Any, Any]] = [
                        ("status", sd.get("before_status"), sd.get("after_status")),
                        ("at_ms", sd.get("before_at_ms"), sd.get("after_at_ms")),
                        ("code", sd.get("before_code"), sd.get("after_code")),
                        ("kind", sd.get("before_kind"), sd.get("kind")),
                        ("watch_combinator", sd.get("before_watch_combinator"), sd.get("after_watch_combinator")),
                        ("failure_write", sd.get("before_failure_write"), sd.get("after_failure_write")),
                    ]
                    if has_split_text:
                        raw_checks.append(("text", before_text, after_text))
                    s_fields = frozenset(
                        f for f, bv, av in raw_checks if _diff_field_changed_fallback(bv, av)
                    )
                before_at_disp = sd.get("before_at_ms")
                after_at_disp = (
                    before_at_disp
                    if "at_ms" not in s_fields
                    else sd.get("after_at_ms")
                )
                extras: list[str] = []
                if "code" in s_fields:
                    extras.append(f"code: {sd.get('before_code') or 'none'} -> {sd.get('after_code') or 'none'}")
                if "kind" in s_fields:
                    extras.append(f"kind: {sd.get('before_kind') or 'none'} -> {sd.get('kind') or 'none'}")
                if "watch_combinator" in s_fields:
                    extras.append(
                        f"watch.combinator: {sd.get('before_watch_combinator') or 'none'} -> "
                        f"{sd.get('after_watch_combinator') or 'none'}"
                    )
                text_changed = "text" in s_fields or (has_split_text and before_text != after_text)
                if not text_changed and after_text:
                    extras.append(after_text)
                extra_s = f" | {' | '.join(extras)}" if extras else ""
                print(
                    f"  step {idx} ({change}): "
                    f"{sd['before_status']}@{_fmt_num_ms(before_at_disp)} -> "
                    f"{sd['after_status']}@{_fmt_num_ms(after_at_disp)}{extra_s}"
                )
                if text_changed:
                    print(
                        f"    before ({_fmt_num_ms(sd.get('before_at_ms'))}): "
                        f"{before_text if before_text is not None else '-'}"
                    )
                    print(
                        f"    after  ({_fmt_num_ms(sd.get('after_at_ms'))}): "
                        f"{after_text if after_text is not None else '-'}"
                    )
            if sd.get("condition_diffs"):
                _print_step_condition_diffs(
                    sd["condition_diffs"],
                    step_r.condition_fields if step_r is not None else None,
                )
            if "failure_write" in s_fields:
                print(
                    "    failure_write: "
                    f"{_fmt_diff_failure_write(sd.get('before_failure_write'), sd.get('before_failure_write_variable'))} -> "
                    f"{_fmt_diff_failure_write(sd.get('after_failure_write'), sd.get('after_failure_write_variable'))}"
                )
            if sd.get("write_diffs"):
                _print_step_write_diffs(
                    sd["write_diffs"],
                    step_r.write_fields if step_r is not None else None,
                )
            ced = sd.get("can_evidence_diff")
            if isinstance(ced, dict):
                _print_step_can_evidence_diff(
                    ced,
                    step_r.can_evidence_fields if step_r is not None else None,
                    step_r.can_signal_fields if step_r is not None else None,
                )
    if data.get("added_variables"):
        print(f"added_variables ({len(data['added_variables'])}): {', '.join(data['added_variables'])}")
    if data.get("removed_variables"):
        print(f"removed_variables ({len(data['removed_variables'])}): {', '.join(data['removed_variables'])}")
    vblock = data.get("variables", {})
    if vblock.get("total", 0) > 0:
        trunc = f" (showing {len(vblock['items'])}/{vblock['total']})" if vblock.get("truncated") else ""
        print(f"diverged_variables ({vblock['total']}){trunc}:")
        for dv in vblock["items"]:
            md = (
                f" max_diff={_fmt_scalar(dv['max_abs_diff'])}@{_fmt_num_ms(dv['max_diff_ms'])}"
                if dv.get("max_abs_diff") is not None
                else ""
            )
            last_s = ""
            if (dv.get("final_before") is None or dv.get("final_after") is None) and (
                dv.get("last_before_ms") is not None or dv.get("last_after_ms") is not None
            ):
                last_s = (
                    f" last=({_fmt_observed_sample(dv.get('last_before'), dv.get('last_before_ms'))} -> "
                    f"{_fmt_observed_sample(dv.get('last_after'), dv.get('last_after_ms'))})"
                )
            print(
                f"  {dv['variable']} [{dv['source']}]\tfirst={_fmt_num_ms(dv['first_divergence_ms'])} "
                f"({_fmt_scalar(dv['before_at_first'])} -> {_fmt_scalar(dv['after_at_first'])}){md} "
                f"final=({_fmt_scalar(dv['final_before'])} -> {_fmt_scalar(dv['final_after'])}){last_s}"
            )
    ablock = data.get("availability", {})
    if ablock.get("total", 0) > 0:
        trunc = f" (showing {len(ablock['items'])}/{ablock['total']})" if ablock.get("truncated") else ""
        print(f"availability_diffs ({ablock['total']}){trunc}:")
        for da in ablock["items"]:
            b_first = da["before_at_first"] if da.get("before_at_first") is not None else "null"
            a_first = da["after_at_first"] if da.get("after_at_first") is not None else "null"
            b_fin = da["final_before"] if da.get("final_before") is not None else "null"
            a_fin = da["final_after"] if da.get("final_after") is not None else "null"
            print(
                f"  {da['variable']}\tfirst={_fmt_num_ms(da['first_divergence_ms'])} "
                f"({b_first} -> {a_first}) "
                f"final=({b_fin} -> {a_fin}) "
                f"transitions={da['transitions_before']} -> {da['transitions_after']}"
            )
    gblock = data.get("gaps", {})
    if gblock.get("total", 0) > 0:
        trunc = f" (showing {len(gblock['items'])}/{gblock['total']})" if gblock.get("truncated") else ""
        print(f"gap_diffs ({gblock['total']}){trunc}:")
        for dg in gblock["items"]:
            b_gaps = [_fmt_series_gap(g) for g in dg.get("before", [])]
            a_gaps = [_fmt_series_gap(g) for g in dg.get("after", [])]
            b_s = ", ".join(b_gaps) if b_gaps else "none"
            a_s = ", ".join(a_gaps) if a_gaps else "none"
            print(f"  {dg['variable']} [{dg['source']}]\tbefore=[{b_s}] -> after=[{a_s}]")
    pgblock = data.get("peer_generations", {})
    if pgblock.get("total", 0) > 0:
        trunc = f" (showing {len(pgblock['items'])}/{pgblock['total']})" if pgblock.get("truncated") else ""
        print(f"peer_generation_diffs ({pgblock['total']}){trunc}:")
        for dpg in pgblock["items"]:
            change = dpg["change"]
            label = f"{dpg['participant']} gen {dpg['generation']} ({change})"
            if change == "added":
                print(f"  {label}: {_fmt_peer_generation(dpg.get('after'))}")
            elif change == "removed":
                print(f"  {label}: {_fmt_peer_generation(dpg.get('before'))}")
            else:
                print(
                    f"  {label}: {_fmt_peer_generation(dpg.get('before'))} -> "
                    f"{_fmt_peer_generation(dpg.get('after'))}"
                )
    eblock = data.get("events", {})
    if eblock.get("total", 0) > 0:
        trunc = " [truncated]" if eblock.get("truncated") else ""
        print(f"event_diffs: -{eblock['total_before']} / +{eblock['total_after']}{trunc}")
        for ev in eblock.get("only_before", []):
            print(
                f"  - [{_fmt_num_ms(ev.get('at_ms'))}] {_fmt_event_participant(ev)} "
                f"{ev.get('level')}: {ev.get('text')}"
            )
        for ev in eblock.get("only_after", []):
            print(
                f"  + [{_fmt_num_ms(ev.get('at_ms'))}] {_fmt_event_participant(ev)} "
                f"{ev.get('level')}: {ev.get('text')}"
            )
    cblock = data.get("can", {})
    if cblock.get("total", 0) > 0:
        print(f"can_diffs: -{cblock['total_before']} / +{cblock['total_after']}")
    if cblock.get("scan_limited"):
        print("can_diffs: scan_limited (CAN comparison incomplete)")
    if cblock.get("requested_evicted_before") or cblock.get("requested_evicted_after"):
        print("can_diffs: evicted (CAN comparison incomplete due to ring eviction)")
    fblock = data.get("faults", {})
    if fblock.get("total", 0) > 0:
        print(f"fault_diffs: -{fblock['total_before']} / +{fblock['total_after']}")


def _add_json_flag(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--json",
        action="store_true",
        default=argparse.SUPPRESS,
        help="output JSON",
    )


class _CompatArgumentParser(argparse.ArgumentParser):
    """ArgumentParser matching Python 3.14's negative-number matching on Python 3.11-3.13.

    Python 3.11-3.13's default ``_negative_number_matcher`` only matches plain decimal
    numbers and rejects negative scientific notation (e.g. ``--to-ms -1e20`` or
    ``--from-ms -1e-5``) as an expected argument error.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        if sys.version_info < (3, 14):
            self._negative_number_matcher = re.compile(r"-\.?\d")


def _build_parser() -> argparse.ArgumentParser:
    from . import __version__

    parser = _CompatArgumentParser(
        prog="python -m vehicle_sil_control",
        description="vehicle-sil Control API and timeline command line",
    )
    parser.add_argument("--server", default=os.environ.get("VEHICLE_SIL_CONTROL_SERVER", "127.0.0.1:8510"))
    parser.add_argument(
        "--token",
        default=os.environ.get("VEHICLE_SIL_CONTROL_TOKEN"),
        help="bearer token (default: $VEHICLE_SIL_CONTROL_TOKEN)",
    )
    parser.add_argument(
        "--root-cert",
        default=os.environ.get("VEHICLE_SIL_CONTROL_ROOT_CERT"),
        help="PEM file of the server's root certificate: use TLS (default: $VEHICLE_SIL_CONTROL_ROOT_CERT)",
    )
    parser.add_argument(
        "--run",
        default=os.environ.get("VEHICLE_SIL_CONTROL_RUN") or None,
        help="the ID of the run the command is for; refused once the server belongs to another run "
        "(default: $VEHICLE_SIL_CONTROL_RUN; when omitted, pinned to the server's run from the initial Ping)",
    )
    _add_json_flag(parser)
    parser.add_argument(
        "--version",
        action="version",
        version=f"vehicle-sil-control {__version__}",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("peers", help="list the peers")
    _add_json_flag(p)

    p = sub.add_parser("show", help="variables of a peer with their latest values")
    p.add_argument("peer")
    p.add_argument("--no-builtin", action="store_true", help="exclude vehicle-sil built-in variables")
    p.add_argument("--var", action="append", default=[], help="show only the named variable (repeatable)")
    _add_json_flag(p)

    p = sub.add_parser("set", help="write variables: set PEER NAME=VALUE...")
    p.add_argument("peer")
    p.add_argument("assignments", nargs="+")
    p.add_argument("--at-ms", type=float, help="simulation time to take effect (default: the next step)")
    p.add_argument(
        "--apply-late",
        action="store_true",
        help="apply at the next step if --at-ms has passed (default: reject late writes)",
    )
    p.add_argument(
        "--wait",
        choices=["none", "queued", "done"],
        default="queued",
        help="wait until every peer queued it (default), until it took effect (done), or do not wait (none); "
        "never advances simulation time",
    )
    _add_json_flag(p)

    p = sub.add_parser("snapshot", help="read simulation time and latest values of peers together")
    p.add_argument("peers", nargs="*", help="peer names to read (default: all peers with an agent)")
    p.add_argument("--no-builtin", action="store_true", help="exclude vehicle-sil built-in variables")
    p.add_argument(
        "--settle",
        action="store_true",
        help="wait on the server for scheduled samples at the paused simulation time",
    )
    p.add_argument(
        "--var",
        action="append",
        default=[],
        help="show only the named variable (<name> or <peer>.<name>, repeatable)",
    )
    _add_json_flag(p)

    p = sub.add_parser("operation", help="read the current status of a write operation")
    p.add_argument("seq", type=int, help="operation sequence number")
    _add_json_flag(p)

    p = sub.add_parser("time", help="where the simulation time stands")
    _add_json_flag(p)

    p = sub.add_parser("pause", help="stand still (at the next gate step, or --at-ms)")
    p.add_argument("--at-ms", type=float)
    p.add_argument("--wait", action="store_true")
    _add_json_flag(p)

    p = sub.add_parser("resume", help="resume the simulation")
    _add_json_flag(p)

    p = sub.add_parser("step", help="run for MS and stand still")
    p.add_argument("ms", type=float)
    _add_json_flag(p)

    p = sub.add_parser("run-until", help="run until MS and stand still")
    p.add_argument("ms", type=float)
    _add_json_flag(p)

    p = sub.add_parser("speed", help="simulation seconds per wall-clock second, or 'max'")
    p.add_argument("factor")
    _add_json_flag(p)

    p = sub.add_parser("forget", help="remove a disconnected peer from the server")
    p.add_argument("peer")
    _add_json_flag(p)

    p = sub.add_parser("stop", help="stop the simulation")
    p.add_argument("--reason", default="stopped from python -m vehicle_sil_control")
    _add_json_flag(p)

    p = sub.add_parser("watch", help="print updates until Ctrl+C or --count")
    p.add_argument("--peer", action="append", default=[])
    p.add_argument("--no-values", action="store_true")
    p.add_argument("--count", type=int, default=0)
    _add_json_flag(p)

    _register_live_can_parser(sub, _add_json_flag)
    _register_live_j1939_parser(sub, _add_json_flag)

    # Offline stdlib-only timeline analyzer subcommands.
    tl = sub.add_parser("timeline", help="analyze *.timeline.json files offline (stdlib only)")
    _add_json_flag(tl)
    tl_sub = tl.add_subparsers(dest="timeline_command", required=True)

    tp = tl_sub.add_parser("summary", help="compact summary of a timeline file")
    tp.add_argument("file", help="path to a *.timeline.json file")
    tp.add_argument("--max-variables", type=int, default=50)
    tp.add_argument("--max-events", type=int, default=10)
    tp.add_argument("--max-can-ids", type=int, default=20)
    _add_json_flag(tp)

    tp = tl_sub.add_parser("window", help="slice series, events, and CAN frames in a time window")
    tp.add_argument("file", help="path to a *.timeline.json file")
    tp.add_argument("--from-ms", type=float, default=None)
    tp.add_argument("--to-ms", type=float, default=None)
    tp.add_argument("--around-failure", action="store_true")
    tp.add_argument("--before-ms", type=float, default=200.0)
    tp.add_argument("--after-ms", type=float, default=100.0)
    tp.add_argument("--var", action="append", default=None, help="filter to named variable (repeatable)")
    tp.add_argument("--participant", action="append", default=None, help="filter to participant (repeatable)")
    tp.add_argument("--no-events", action="store_true", help="omit ECU events from the window")
    tp.add_argument("--can", action="store_true", help="include CAN frames in the window")
    tp.add_argument("--include-not-applied", action="store_true", help="include not-applied written points")
    tp.add_argument("--limit", type=int, default=200)
    _add_json_flag(tp)

    tp = tl_sub.add_parser("stats", help="per-variable statistics")
    tp.add_argument("file", help="path to a *.timeline.json file")
    tp.add_argument("--var", action="append", default=None, help="filter to named variable (repeatable)")
    tp.add_argument("--participant", action="append", default=None, help="filter to participant (repeatable)")
    tp.add_argument("--from-ms", type=float, default=None)
    tp.add_argument("--to-ms", type=float, default=None)
    tp.add_argument("--limit", type=int, default=None)
    _add_json_flag(tp)

    tp = tl_sub.add_parser("events", help="filter structured ECU events")
    tp.add_argument("file", help="path to a *.timeline.json file")
    tp.add_argument("--participant", action="append", default=None)
    tp.add_argument("--level", action="append", default=None)
    tp.add_argument("--contains", default=None)
    tp.add_argument("--from-ms", type=float, default=None)
    tp.add_argument("--to-ms", type=float, default=None)
    tp.add_argument("--limit", type=int, default=100)
    _add_json_flag(tp)

    _register_timeline_can_parser(tl_sub, _add_json_flag)
    _register_timeline_j1939_parser(tl_sub, _add_json_flag)

    tp = tl_sub.add_parser("export", help="export recorded CAN frames from .canlog or .timeline.json")
    tp.add_argument("file", help="path to a *.timeline.json or *.canlog file")
    tp.add_argument(
        "--format",
        choices=("asc",),
        required=True,
        help="target export format",
    )
    tp.add_argument(
        "-o",
        "--output",
        required=True,
        help="output file path, or '-' for stdout (cannot be combined with --json)",
    )
    tp.add_argument("--network", action="append", default=None)
    tp.add_argument("--id", dest="can_id", default=None, help="CAN ID (decimal or 0x hex)")
    exp_ext_grp = tp.add_mutually_exclusive_group()
    exp_ext_grp.add_argument("--extended", action="store_true", default=False, help="29-bit extended frames only")
    exp_ext_grp.add_argument("--standard", action="store_true", default=False, help="11-bit standard frames only")
    tp.add_argument("--pgn", default=None, help="J1939 PGN (decimal or 0x hex)")
    tp.add_argument("--sa", default=None, help="J1939 source address (decimal or 0x hex)")
    tp.add_argument("--da", default=None, help="J1939 destination address (decimal or 0x hex)")
    tp.add_argument(
        "--da-kind",
        choices=("specific", "global", "none"),
        default=None,
        help="J1939 destination kind: specific (PDU1 DA != 0xFF), global (PDU1 DA == 0xFF), or none (PDU2)",
    )
    tp.add_argument("--from-ms", type=float, default=None)
    tp.add_argument("--to-ms", type=float, default=None)
    tp.add_argument("--after-seq", type=int, default=None, help="export frames strictly after this 1-based seq")
    tp.add_argument("--before-seq", type=int, default=None, help="export frames strictly before this 1-based seq")
    tp.add_argument(
        "--on-unsupported",
        choices=("error", "skip"),
        default="error",
        help="action when a frame cannot be represented in the target format (default: error)",
    )
    _add_json_flag(tp)

    tp = tl_sub.add_parser("diff", help="compare two timeline files over their common time range")
    tp.add_argument("before", help="path to baseline *.timeline.json")
    tp.add_argument("after", help="path to comparison *.timeline.json")
    tp.add_argument("--atol", type=float, default=1e-9)
    tp.add_argument("--rtol", type=float, default=0.0)
    tp.add_argument("--var", action="append", default=None, help="filter to named variable (repeatable)")
    tp.add_argument("--participant", action="append", default=None, help="filter to participant (repeatable)")
    tp.add_argument("--max-variables", type=int, default=50)
    tp.add_argument("--max-events", type=int, default=20)
    tp.add_argument("--max-can", type=int, default=20)
    _add_json_flag(tp)

    mc = sub.add_parser(
        "migrate-check",
        help="inspect legacy owned YAML files before upgrading to YAML 1.2 Core (requires PyYAML)",
    )
    mc.add_argument("paths", nargs="+", type=Path, help="YAML file(s) or directory tree(s) to inspect.")
    mc.add_argument(
        "--no-follow",
        action="store_true",
        help="do not follow referenced templates, codecs, includes, or project-linked YAML files",
    )
    _add_json_flag(mc)

    return parser


def _is_can_log_file(path_str: str) -> bool:
    if path_str.endswith(".canlog"):
        return True
    try:
        with open(path_str, "rb") as fp:
            return fp.read(8) == b"VSLCAN01"
    except OSError:
        return False


def _run_timeline(args: argparse.Namespace, use_json: bool) -> int:
    from .can_codec import CanCodecError
    from .can_log import CanLogError
    from .timeline import Timeline, TimelineError, _diff_timelines_with_reasons

    try:
        cmd = args.timeline_command
        if cmd == "summary":
            with Timeline.load(args.file) as tl:
                result = tl.summary(
                    max_variables=args.max_variables,
                    max_events=args.max_events,
                    max_can_ids=args.max_can_ids,
                )
            if use_json:
                _dump_json(result)
            else:
                _print_timeline_summary(result)
        elif cmd == "window":
            with Timeline.load(args.file) as tl:
                result = tl.window(
                    from_ms=args.from_ms,
                    to_ms=args.to_ms,
                    around_failure=args.around_failure,
                    before_ms=args.before_ms,
                    after_ms=args.after_ms,
                    variables=args.var,
                    participants=args.participant,
                    include_events=not args.no_events,
                    include_can=args.can,
                    include_not_applied=args.include_not_applied,
                    limit=args.limit,
                )
            if use_json:
                _dump_json(result)
            else:
                _print_timeline_window(result)
        elif cmd == "stats":
            with Timeline.load(args.file) as tl:
                result = tl.stats(
                    variables=args.var,
                    participants=args.participant,
                    from_ms=args.from_ms,
                    to_ms=args.to_ms,
                    limit=args.limit,
                )
            if use_json:
                _dump_json(result)
            else:
                _print_timeline_stats(result)
        elif cmd == "events":
            with Timeline.load(args.file) as tl:
                result = tl.events(
                    participant=args.participant,
                    level=args.level,
                    contains=args.contains,
                    from_ms=args.from_ms,
                    to_ms=args.to_ms,
                    limit=args.limit,
                )
            if use_json:
                _dump_json(result)
            else:
                _print_timeline_events(result)
        elif cmd == "can":
            return _run_timeline_can(
                args,
                use_json=use_json,
                is_can_log_file=_is_can_log_file,
                dump_json=_dump_json,
            )
        elif cmd == "j1939":
            return _run_timeline_j1939(
                args,
                use_json=use_json,
                is_can_log_file=_is_can_log_file,
                dump_json=_dump_json,
            )
        elif cmd == "export":
            if args.output == "-" and use_json:
                raise ValueError("cannot combine '-o -' (stdout) with '--json'")
            can_id = _parse_int_auto(args.can_id, "--id") if args.can_id is not None else None
            pgn = _parse_int_auto(args.pgn, "--pgn") if args.pgn is not None else None
            sa = _parse_int_auto(args.sa, "--sa") if args.sa is not None else None
            da = _parse_int_auto(args.da, "--da") if args.da is not None else None
            da_kind = args.da_kind
            _validate_da_and_da_kind(
                [da] if da is not None else None,
                da_kind,
                [args.da] if args.da is not None else None,
            )
            extended = True if args.extended else (False if args.standard else None)
            from .can_export import AscWriter, export_can_log

            if args.format == "asc":
                writer = AscWriter(on_unsupported=args.on_unsupported)
            else:
                raise ValueError(f"unsupported export format: {args.format!r}")
            out_target: Any = sys.stdout if args.output == "-" else args.output
            report = export_can_log(
                args.file,
                writer,
                out_target,
                network=args.network,
                can_id=can_id,
                extended=extended,
                pgn=pgn,
                sa=sa,
                da=da,
                da_kind=da_kind,
                from_ms=args.from_ms,
                to_ms=args.to_ms,
                after_seq=args.after_seq,
                before_seq=args.before_seq,
            )
            if use_json:
                _dump_json(report.to_dict())
            else:
                _print_timeline_export(
                    report,
                    stream=sys.stderr if args.output == "-" else sys.stdout,
                )
        elif cmd == "diff":
            result, diff_reasons = _diff_timelines_with_reasons(
                args.before,
                args.after,
                atol=args.atol,
                rtol=args.rtol,
                variables=args.var,
                participants=args.participant,
                max_variables=args.max_variables,
                max_events=args.max_events,
                max_can=args.max_can,
            )
            if use_json:
                _dump_json(result)
            else:
                _print_timeline_diff(result, diff_reasons)
        else:
            print(f"error: unknown timeline command {cmd!r}", file=sys.stderr)
            return 2
    except CanCodecError as exc:
        print(f"error: {_format_codec_error(exc)}", file=sys.stderr)
        return 1
    except (TimelineError, CanLogError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


def _run_control(args: argparse.Namespace, parser: argparse.ArgumentParser, use_json: bool) -> int:
    # Validate pure CLI arguments before importing gRPC or making RPC calls.
    parsed_entries: list[tuple[str, str, Any]] = []
    parsed_at: SimTime | None = None
    parsed_step: SimTime | None = None
    parsed_run_until: SimTime | None = None
    parsed_speed: float | None = None
    parsed_can: dict[str, Any] | None = None
    parsed_j1939: dict[str, Any] | None = None

    try:
        if args.run == "":
            raise ValueError("--run must not be empty")
        if args.command == "set":
            if not args.peer:
                raise ValueError("peer name must not be empty")
            for assignment in args.assignments:
                name, sep, text = assignment.partition("=")
                if not sep or not name or not text:
                    parser.error(f"expected NAME=VALUE, got {assignment}")
                try:
                    val = _parse_value(text)
                except ValueError as exc:
                    print(f"error: invalid value {text!r} for {name}: {exc}", file=sys.stderr)
                    return 2
                parsed_entries.append((args.peer, name, val))
            if args.at_ms is not None:
                parsed_at = _parse_ms(args.at_ms, "--at-ms")
                require_sim_time(parsed_at, name="--at-ms")
        elif args.command == "pause":
            if args.at_ms is not None:
                from ._time_plan import validate_until_target as _validate_until_target

                parsed_at = _parse_ms(args.at_ms, "--at-ms")
                _validate_until_target(parsed_at)
        elif args.command == "step":
            from ._time_plan import validate_step_duration as _validate_step_duration

            parsed_step = _parse_ms(args.ms, "ms")
            _validate_step_duration(parsed_step)
        elif args.command == "run-until":
            from ._time_plan import validate_until_target as _validate_until_target

            parsed_run_until = _parse_ms(args.ms, "ms")
            _validate_until_target(parsed_run_until)
        elif args.command == "speed":
            if args.factor == "max":
                parsed_speed = None
            else:
                try:
                    parsed_speed = float(args.factor)
                except ValueError:
                    print(f"error: invalid speed {args.factor!r}: expected a number or 'max'", file=sys.stderr)
                    return 2
                if not math.isfinite(parsed_speed):
                    print(f"error: invalid speed {args.factor!r}: expected a finite number or 'max'", file=sys.stderr)
                    return 2
        elif args.command == "operation":
            if args.seq < 1 or args.seq > _UINT64_MAX:
                raise ValueError(f"seq must be a positive 64-bit integer, got {args.seq}")
        elif args.command == "watch":
            if args.count < 0:
                raise ValueError(f"--count must be non-negative, got {args.count}")
        elif args.command == "can":
            parsed_can = _parse_raw_can_args(args, is_live=True)
        elif args.command == "j1939":
            parsed_j1939 = _parse_j1939_args(args, is_live=True)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    from .can_codec import CanCodecError
    try:
        from .client import Control, ControlError, EventInfo, Operation, Peer, Values
    except ImportError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    client_mod = sys.modules[f"{__package__}.client"]
    WriteError = getattr(client_mod, "WriteError", ControlError)

    try:
        roots = None
        if args.root_cert:
            with open(args.root_cert, "rb") as f:
                roots = f.read()
        with Control(args.server, token=args.token, root_certificates=roots, run=args.run) as c:
            if args.command == "peers":
                peers = c.peers()
                if use_json:
                    _dump_json([
                        {
                            "participant": peer.participant,
                            "incarnation": peer.incarnation,
                            "connected": bool(peer.connected),
                            "has_agent": bool(peer.has_agent),
                            "simulation_state": peer.simulation_state,
                            "virtual_time": bool(peer.virtual_time),
                            "variable_count": len(peer.schema),
                        }
                        for peer in peers
                    ])
                else:
                    for peer in peers:
                        state = ("connected" if peer.connected else "disconnected") if peer.has_agent else "no agent"
                        sim = f"\tSIL Kit: {peer.simulation_state}" if peer.simulation_state else ""
                        print(f"{peer.participant}\t{state}\t{len(peer.schema)} variables{sim}")
            elif args.command == "show":
                peer = c.peer(args.peer)
                values = c.values(args.peer)
                schema_names = {v.name for v in peer.schema}
                wanted_vars = set(args.var) if args.var else None
                if wanted_vars is not None:
                    unknown = [name for name in args.var if name not in schema_names]
                    if unknown:
                        raise ValueError(f"unknown variable(s) for peer {args.peer!r}: {', '.join(unknown)}")
                selected = [
                    v
                    for v in peer.schema
                    if (not args.no_builtin or not v.builtin)
                    and (wanted_vars is None or v.name in wanted_vars)
                ]
                if use_json:
                    _dump_json({
                        "peer": peer.participant,
                        "incarnation": peer.incarnation,
                        "connected": bool(peer.connected),
                        "time_ns": _time_ns(values.time) if values is not None else None,
                        "time_ms": _time_ms(values.time) if values is not None else None,
                        "sequence": values.sequence if values is not None else None,
                        "variables": [
                            {
                                "name": v.name,
                                "value": None if values is None else values.values.get(v.name),
                                "text": None if values is None else values.text(v.name),
                                "type": v.type,
                                "causality": v.causality,
                                "unit": v.unit,
                                "min": v.min,
                                "max": v.max,
                                "step": v.step,
                                "items": dict(v.items),
                                "builtin": bool(v.builtin),
                                "source": v.source,
                            }
                            for v in selected
                        ],
                    })
                else:
                    for v in selected:
                        value = "" if values is None else values.values.get(v.name)
                        limits = ""
                        if v.min is not None or v.max is not None:
                            limits = f" [{'' if v.min is None else f'{v.min:g}'}..{'' if v.max is None else f'{v.max:g}'}]"
                        items = f" {{{', '.join(f'{k}={n}' for k, n in v.items.items())}}}" if v.items else ""
                        print(f"{v.name}\t{value}\t{v.unit}\t{v.causality} {v.type}{limits}{items}")
                    print(f"# sample at {_fmt_ms(values.time if values is not None else None)}")
            elif args.command == "set":
                names = [name for _, name, _ in parsed_entries]
                late = "apply_next" if args.apply_late else "reject"
                clock = getattr(client_mod, "_time_mod", time)
                budget = float(getattr(client_mod, "_DEFAULT_WAIT_TIMEOUT_S", 30.0))
                deadline = clock.monotonic() + budget
                from ._write_verify import peer_write_counts_from_request
                from .grpc_helpers import build_write_request

                pb = getattr(client_mod, "pb", None)
                if pb is None:
                    from ._stubs import pb as stubs_pb

                    pb = stubs_pb
                target_peers = list(dict.fromkeys(peer for peer, _, _ in parsed_entries))
                try:
                    if hasattr(c, "_resolve_write_targets"):
                        try:
                            c._prepare_rpc(deadline=deadline, label="write", check_peers=target_peers, check_connected=True)
                            c._check_release(
                                timeout=client_mod._remaining_from_deadline(deadline, label="write"),
                                check_run=True,
                            )
                            if hasattr(c, "_require_bound_write_feature"):
                                c._require_bound_write_feature()
                            resolved_targets, _ = c._resolve_write_targets(
                                target_peers,
                                explicit_targets=None,
                                deadline=deadline,
                                check_connected=True,
                            )
                        except ControlError as err:
                            raise WriteError(
                                client_mod._control_error_message(err),
                                stage="preflight",
                                outcome="not-sent",
                                code=err.code,
                                reason=err.reason,
                            ) from err
                    else:
                        resolved_targets = None
                    sent_request = build_write_request(
                        parsed_entries,
                        pb,
                        at_ns=parsed_at.ns if parsed_at is not None else None,
                        late=late,
                        allow_gui_late=False,
                        targets=resolved_targets,
                    )
                    peer_counts = peer_write_counts_from_request(sent_request)
                    seq = c._submit_write_request(sent_request, deadline=deadline, check_peers=target_peers)
                    op = (
                        None
                        if args.wait == "none"
                        else c._wait_write_operation(
                            seq,
                            sent_request,
                            peer_write_counts=peer_counts,
                            stage=args.wait,
                            deadline=deadline,
                            check_peers=target_peers,
                            last_op=None,
                        )
                    )
                except WriteError as err:
                    run_id = getattr(c, "run", None) or args.run
                    if use_json:
                        _dump_json(_write_error_to_dict(err, names, run_id=run_id))
                        if getattr(err, "outcome", "") != "reported":
                            print(_format_write_error_diagnostic(err, run_id=run_id), file=sys.stderr)
                    else:
                        if getattr(err, "seq", None) is not None:
                            print(f"seq {err.seq}")
                        if getattr(err, "operation", None) is not None:
                            _print_operation(err.operation, names)
                        if getattr(err, "outcome", "") != "reported" or getattr(err, "operation", None) is None:
                            print(_format_write_error_diagnostic(err, run_id=run_id), file=sys.stderr)
                    return 1
                run_id = getattr(c, "run", None) or args.run
                if use_json:
                    if op is None:
                        payload: dict[str, Any] = {"seq": seq, "done": None, "targets": []}
                        if run_id is not None:
                            payload["run"] = run_id
                        _dump_json(payload)
                    else:
                        _dump_json(_operation_to_dict(op, names, run=run_id))
                else:
                    print(f"seq {seq}")
                    if op is not None:
                        _print_operation(op, names)
                if op is not None and _operation_failed(op, args.wait):
                    return 1
            elif args.command == "snapshot":
                snap = c.snapshot(peers=args.peers, builtin=not args.no_builtin, settle=bool(args.settle))
                wanted_vars = set(args.var) if args.var else None
                snap_peers = getattr(snap, "peers", {})
                if wanted_vars is not None:
                    known_names: set[str] = set()
                    for peer_name, peer_snap in snap_peers.items():
                        for k in getattr(peer_snap, "_schema_names", ()):
                            known_names.add(k)
                            known_names.add(f"{peer_name}.{k}")
                        peer_avail = getattr(peer_snap, "availability", {})
                        if isinstance(peer_avail, Mapping):
                            for k in peer_avail:
                                known_names.add(k)
                                known_names.add(f"{peer_name}.{k}")
                    for peer_name, vals in snap.values.items():
                        for k in vals.values:
                            known_names.add(k)
                            known_names.add(f"{peer_name}.{k}")
                    unknown = list(dict.fromkeys(name for name in args.var if name not in known_names))
                    if unknown:
                        if len(args.peers) == 1:
                            scope = f" for peer {args.peers[0]!r}"
                        elif len(args.peers) > 1:
                            scope = f" for peers {', '.join(repr(p) for p in args.peers)}"
                        else:
                            scope = ""
                        raise ValueError(f"unknown variable(s){scope}: {', '.join(unknown)}")
                filtered_by_peer = {
                    peer_name: (
                        dict(vals.values)
                        if wanted_vars is None
                        else {
                            k: v
                            for k, v in vals.values.items()
                            if k in wanted_vars or f"{peer_name}.{k}" in wanted_vars
                        }
                    )
                    for peer_name, vals in snap.values.items()
                }
                if use_json:
                    peers_json: dict[str, Any] = {}
                    for peer_name, peer_snap in snap_peers.items():
                        peer_vals = peer_snap.values
                        raw_avail = getattr(peer_snap, "availability", {})
                        avail_dict = dict(raw_avail) if isinstance(raw_avail, Mapping) else {}
                        if wanted_vars is not None:
                            avail_dict = {
                                k: v
                                for k, v in avail_dict.items()
                                if k in wanted_vars or f"{peer_name}.{k}" in wanted_vars
                            }
                        peers_json[peer_name] = {
                            "connected": bool(peer_snap.connected),
                            "incarnation": peer_snap.incarnation,
                            "connection_id": int(getattr(peer_snap, "connection_id", 0)),
                            "virtual_time": bool(peer_snap.virtual_time),
                            "settled": bool(getattr(peer_snap, "settled", False)),
                            "sample_ns": _time_ns(peer_vals.time) if peer_vals is not None else None,
                            "sequence": peer_vals.sequence if peer_vals is not None else None,
                            "availability": avail_dict,
                        }
                    _dump_json({
                        "run": getattr(snap, "run", None),
                        "time": _time_to_dict(snap.time),
                        "consistent": bool(snap.consistent),
                        "settled": bool(getattr(snap, "settled", False)),
                        "values": {
                            peer_name: {
                                "peer": vals.peer,
                                "incarnation": vals.incarnation,
                                "time_ns": _time_ns(vals.time),
                                "time_ms": _time_ms(vals.time),
                                "sequence": vals.sequence,
                                "values": filtered_by_peer[peer_name],
                                "text": {
                                    k: vals.text(k)
                                    for k in filtered_by_peer[peer_name]
                                    if vals.text(k) is not None
                                },
                            }
                            for peer_name, vals in snap.values.items()
                        },
                        "peers": peers_json,
                    })
                else:
                    cons = "consistent" if snap.consistent else "inconsistent"
                    if snap.time.available:
                        t = snap.time
                        state = "paused" if t.paused else ("running" if t.running else ("ended" if t.ended else "not started"))
                        print(f"snapshot ({cons}): {state} at {_fmt_ms(t.now)}")
                    else:
                        print(f"snapshot ({cons}): time unavailable")
                    for peer_name, vals in snap.values.items():
                        pairs = " ".join(
                            f"{k}={_fmt_scalar(v, vals.text(k))}"
                            for k, v in filtered_by_peer[peer_name].items()
                        )
                        print(f"{peer_name}\t{_fmt_ms(vals.time)}\t{pairs}")
            elif args.command == "operation":
                op = c.low.operation(args.seq)
                run_id = getattr(c, "run", None) or args.run
                if use_json:
                    _dump_json(_operation_to_dict(op, run=run_id))
                else:
                    _print_operation(op)
            elif args.command == "time":
                t = c.sim.time()
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "pause":
                if not args.wait:
                    t = c.low.pause(at=parsed_at)
                elif parsed_at is None:
                    t = c.sim.pause()
                else:
                    t = c._pause_at_and_wait(parsed_at)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "resume":
                t = c.sim.resume()
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "step":
                assert parsed_step is not None
                t = c.sim.step(parsed_step)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "run-until":
                assert parsed_run_until is not None
                t = c.sim.run_until(parsed_run_until)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "speed":
                t = c.sim.set_speed(parsed_speed)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "forget":
                c.forget_peer(args.peer)
                if use_json:
                    _dump_json({"peer": args.peer, "forgotten": True})
                else:
                    print(f"{args.peer} forgotten")
            elif args.command == "stop":
                t = c.sim.stop(args.reason)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "watch":
                n = 0
                for u in c.watch(peers=args.peer, values=not args.no_values):
                    if isinstance(u, Peer):
                        if use_json:
                            _dump_json(
                                {
                                    "kind": "peer",
                                    "participant": u.participant,
                                    "incarnation": u.incarnation,
                                    "connected": bool(u.connected),
                                    "has_agent": bool(u.has_agent),
                                    "simulation_state": u.simulation_state,
                                    "virtual_time": bool(u.virtual_time),
                                },
                                compact=True,
                            )
                        else:
                            print(f"peer {u.participant} {'connected' if u.connected else 'disconnected'}")
                    elif isinstance(u, Values):
                        if use_json:
                            _dump_json(
                                {
                                    "kind": "values",
                                    "peer": u.peer,
                                    "time_ns": _time_ns(u.time),
                                    "time_ms": _time_ms(u.time),
                                    "sequence": u.sequence,
                                    "values": dict(u.values),
                                },
                                compact=True,
                            )
                        else:
                            print(f"values {u.peer} {_fmt_ms(u.time)} " + " ".join(f"{k}={v}" for k, v in u.values.items()))
                    elif isinstance(u, EventInfo):
                        if use_json:
                            _dump_json(
                                {
                                    "kind": "event",
                                    "peer": u.peer,
                                    "time_ns": _time_ns(u.time),
                                    "time_ms": _time_ms(u.time),
                                    "level": u.level,
                                    "text": u.text,
                                },
                                compact=True,
                            )
                        else:
                            print(f"event {u.peer} {_fmt_ms(u.time)} {u.level}: {u.text}")
                    elif isinstance(u, Operation):
                        if use_json:
                            payload = _operation_to_dict(u)
                            payload["kind"] = "operation"
                            _dump_json(payload, compact=True)
                        else:
                            _print_operation(u)
                    elif u[0] == "initial_done":
                        continue
                    else:
                        if use_json:
                            _dump_json({"kind": "peer_removed", "peer": u[1]}, compact=True)
                        else:
                            print(f"peer {u[1]} removed")
                    sys.stdout.flush()
                    n += 1
                    if args.count and n >= args.count:
                        break
            elif args.command == "can":
                assert parsed_can is not None
                return _run_live_can(c, parsed_can, use_json=use_json, dump_json=_dump_json)
            elif args.command == "j1939":
                assert parsed_j1939 is not None
                return _run_live_j1939(c, parsed_j1939, use_json=use_json, dump_json=_dump_json)
    except CanCodecError as exc:
        print(f"error: {_format_codec_error(exc)}", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except ControlError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point for ``python -m vehicle_sil_control``."""
    parser = _build_parser()
    args = parser.parse_args(argv)
    use_json = bool(getattr(args, "json", False))
    if args.command == "timeline":
        return _run_timeline(args, use_json)
    if args.command == "migrate-check":
        from .yaml_migrate_check import run_migrate_check

        return run_migrate_check(args.paths, as_json=use_json, follow_references=not args.no_follow)
    return _run_control(args, parser, use_json)


if __name__ == "__main__":
    sys.exit(main())
