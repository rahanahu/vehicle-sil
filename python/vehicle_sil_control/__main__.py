# SPDX-License-Identifier: MIT
"""Command line of the vehicle-sil Control API and timeline analyzer.

    python -m vehicle_sil_control [--server HOST:PORT] [--json] <command> ...
    python -m vehicle_sil_control timeline <summary|window|stats|events|can|export|diff> ...

Times are milliseconds of simulation time. The ``timeline`` subcommands and ``--help``
use only the Python standard library (safe under ``python -S``); gRPC is imported lazily
only when running a live Control API command.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from typing import Any, Sequence

from .sim_time import SimTime

_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1


def _parse_value(text: str) -> Any:
    lowered = text.lower()
    if lowered in ("true", "false"):
        return lowered == "true"
    try:
        value = int(text, 0)
    except ValueError:
        pass
    else:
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


def _parse_int_auto(text: str, label: str) -> int:
    try:
        return int(text, 0)
    except ValueError:
        raise ValueError(f"{label} must be an integer (decimal or 0x hex), got {text!r}") from None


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


def _operation_to_dict(op: Any, names: Sequence[str] = ()) -> dict[str, Any]:
    return {
        "seq": op.seq,
        "done": bool(op.done),
        "targets": [_target_to_dict(t, names) for t in op.targets],
    }


def _print_operation(op: Any, names: Sequence[str] = ()) -> None:
    """Print each target's write status; ``names`` maps write positions to variable names."""
    if not op.targets:
        print(f"seq {op.seq} (done={op.done}, no targets)")
        return
    for t in op.targets:
        extra = f" at {_fmt_ms(t.applied_at)}" if t.applied_at is not None else ""
        reason = f" ({t.reason})" if t.reason else ""
        writes = ""
        if len(names) > 1 and t.applied_writes is not None and t.status in ("rejected", "invalid"):
            writes = f", {t.applied_writes} of {len(names)} writes took effect"
            if t.failed_write is not None and 0 <= t.failed_write < len(names):
                writes += f", refused: {names[t.failed_write]}"
        print(f"seq {op.seq} {t.peer}: {t.status}{extra}{reason}{writes}")


def _print_time(t: Any) -> None:
    if not t.available:
        print("this server does not control the time")
        return
    state = "paused" if t.paused else ("running" if t.running else ("ended" if t.ended else "not started"))
    speed = "max" if t.speed is None else f"{t.speed:g}x"
    print(f"{state} at {_fmt_ms(t.now)}, speed {speed}" + (f", pause at {_fmt_ms(t.pause_target)}" if t.pause_target is not None else ""))


def _operation_failed(op: Any, wait_mode: str) -> bool:
    ok_statuses = {"queued", "applied"} if wait_mode == "queued" else {"applied"}
    return any(t.status not in ok_statuses for t in op.targets)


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
        for cond in fail.get("conditions", []):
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
        print(
            f"  {v['name']}{unit}\t{init_s} -> {fin_s}{rng}\t"
            f"changes={v.get('changes', 0)} last={_fmt_num_ms(v.get('last_change_ms'))} "
            f"pts={v.get('points', 0)}{na}"
        )

    ev_block = data.get("events", {})
    if ev_block.get("total", 0) > 0:
        levels = ", ".join(f"{k}={v}" for k, v in sorted(ev_block.get("by_level", {}).items()))
        print(f"events: {ev_block['total']} ({levels})")
        hl = ev_block.get("highlights", {})
        for ev in hl.get("items", []):
            print(f"  [{_fmt_num_ms(ev.get('at_ms'))}] {ev.get('participant')} {ev.get('level')}: {ev.get('text')}")
        if hl.get("truncated"):
            print(f"  ... ({hl['total'] - len(hl['items'])} more warning/error events)")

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
        print(
            f"faults: {faults_block['total']} "
            f"(applied={faults_block.get('applied', 0)}, unapplied={faults_block.get('unapplied', 0)}, "
            f"tx_canceled={faults_block.get('tx_canceled', 0)}, rx_suppressed={faults_block.get('rx_suppressed', 0)})"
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
                f"tx={dc.get('tx_canceled', 0)} rx={dc.get('rx_suppressed', 0)} matched={f.get('matched_controllers', 0)}"
            )
        if faults_block.get("truncated"):
            rem = faults_block.get("total", 0) - len(faults_block.get("items", []))
            print(f"  ... ({rem} more faults)")

    for warn in data.get("warnings", []):
        print(f"WARNING [{warn.get('kind')}]: {warn.get('message')}")


def _fmt_j1939(j: dict[str, Any] | None) -> str:
    if not j:
        return ""
    if j.get("da_hex") is not None:
        return f"PGN={j['pgn_hex']} SA={j['sa_hex']}->DA={j['da_hex']}"
    return f"PGN={j['pgn_hex']} SA={j['sa_hex']}->\u2014"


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
        gaps = s.get("dropped_gaps") or []
        gap_s = (
            " [dropped_gaps="
            + ", ".join(
                f"{_fmt_num_ms(g['from_ms'])}..{_fmt_num_ms(g['before_ms'])}({g['count']})"
                for g in gaps
            )
            + "]"
            if gaps
            else ""
        )
        print(f"  {s['variable']} [{s['source']}] initial={init_s}{trunc}{na}{gap_s}")
        for pt in s.get("points", []):
            base_s = f" base={_fmt_scalar(pt['base'])}" if "base" in pt else ""
            app_s = f" applied={pt['applied']}" if "applied" in pt else ""
            print(f"    {_fmt_num_ms(pt['at_ms'])}\t{_fmt_scalar(pt['value'])}{base_s}{app_s}")
    ev_block = data.get("events")
    if ev_block is not None and ev_block.get("total", 0) > 0:
        trunc = f" (showing {len(ev_block['items'])}/{ev_block['total']})" if ev_block.get("truncated") else ""
        print(f"  events ({ev_block['total']}){trunc}:")
        for ev in ev_block["items"]:
            print(f"    {_fmt_num_ms(ev['at_ms'])}\t{ev['participant']}\t{ev['level']}\t{ev['text']}")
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
    print(f"events ({data['total']}){trunc}:")
    for ev in data.get("items", []):
        print(f"  {_fmt_num_ms(ev['at_ms'])}\t{ev['participant']}\t{ev['level']}\t{ev['text']}")


def _print_timeline_can(data: dict[str, Any]) -> None:
    items = data.get("items", [])
    total = data.get("total")
    if total is not None:
        trunc = f" (showing {len(items)}/{total})" if data.get("truncated") else ""
        print(f"can_frames ({total}){trunc}:")
    else:
        meta_parts: list[str] = [f"showing {len(items)}"]
        if data.get("has_more"):
            meta_parts.append("more available")
        if data.get("scan_limited"):
            meta_parts.append("scan_limited")
        if data.get("cursor_seq") is not None:
            meta_parts.append(f"cursor_seq={data['cursor_seq']}")
        print(f"can_frames ({', '.join(meta_parts)}):")
    if data.get("requested_evicted"):
        print("  WARNING: requested range overlaps evicted frames")
    for fr in items:
        j_info = _fmt_j1939(fr.get("j1939"))
        j_s = f"\t{j_info}" if j_info else ""
        flags = (" FD" if fr.get("fd") else "") + (" RTR" if fr.get("rtr") else "")
        print(f"  {_fmt_num_ms(fr['at_ms'])}\t{fr['network']}\t{fr['id_hex']}{flags}\tdlc={fr['dlc']}\t{fr['data']}{j_s}")


def _print_timeline_can_summary(data: dict[str, Any]) -> None:
    ret = data.get("retention", {})
    span = f"{_fmt_num_ms(ret.get('oldest_ms'))}..{_fmt_num_ms(ret.get('latest_ms'))}"
    print(
        f"can_summary: retained={ret.get('retained_frames', 0)}/{ret.get('total_frames', 0)} "
        f"dropped={ret.get('dropped_frames', 0)} untimed_dropped={ret.get('untimed_dropped', 0)} "
        f"seq={ret.get('oldest_seq', 0)}..{ret.get('latest_seq', 0)} time={span} "
        f"bytes={ret.get('retained_bytes', 0)}/{ret.get('max_bytes', 0)} chunks={ret.get('chunk_count', 0)}"
    )
    if not ret.get("clean_close", True):
        print("  WARNING: unclean close (recovered forward from intact chunks)")
    for net in data.get("networks", []):
        print(
            f"  {net['name']}\ttotal={net['total_frames']} dropped={net['dropped_frames']} "
            f"untimed={net['untimed_dropped']}"
        )


def _print_timeline_can_buckets(data: dict[str, Any]) -> None:
    buckets = data.get("buckets", [])
    parts = ["complete" if data.get("complete", True) else f"partial (cursor_seq={data.get('cursor_seq')})"]
    if data.get("approximate"):
        parts.append("approximate")
    status = ", ".join(parts)
    print(
        f"can_buckets ({len(buckets)}, {_fmt_num_ms(data.get('from_ms'))}..{_fmt_num_ms(data.get('to_ms'))}, {status}):"
    )
    for b in buckets:
        if b["count"] > 0:
            print(
                f"  {_fmt_num_ms(b['from_ms'])}..{_fmt_num_ms(b['to_ms'])}\t"
                f"count={b['count']}\tseq={b['first_seq']}..{b['last_seq']}"
            )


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


def _print_timeline_diff(data: dict[str, Any]) -> None:
    state = "identical" if data["identical"] else "different"
    print(
        f"diff: {state} | common_end={_fmt_num_ms(data['common_end_ms'])} | "
        f"end_diff={_fmt_num_ms(data['end_time_diff_ms'])} | "
        f"status: {data['before_status']} -> {data['after_status']}"
    )
    if data.get("step_diffs"):
        print(f"step_diffs ({len(data['step_diffs'])}):")
        for sd in data["step_diffs"]:
            print(
                f"  step {sd['index']} ({sd['change']}): "
                f"{sd['before_status']}@{_fmt_num_ms(sd['before_at_ms'])} -> "
                f"{sd['after_status']}@{_fmt_num_ms(sd['after_at_ms'])}"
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
            print(
                f"  {dv['variable']} [{dv['source']}]\tfirst={_fmt_num_ms(dv['first_divergence_ms'])} "
                f"({_fmt_scalar(dv['before_at_first'])} -> {_fmt_scalar(dv['after_at_first'])}){md} "
                f"final=({_fmt_scalar(dv['final_before'])} -> {_fmt_scalar(dv['final_after'])})"
            )
    eblock = data.get("events", {})
    if eblock.get("total", 0) > 0:
        print(f"event_diffs: -{eblock['total_before']} / +{eblock['total_after']}")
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


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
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
        "(default: $VEHICLE_SIL_CONTROL_RUN; none: any run, where the server allows it)",
    )
    _add_json_flag(parser)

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
    p.add_argument("--apply-late", action="store_true", help="apply in the next step if the time has passed")
    p.add_argument(
        "--wait",
        choices=["none", "queued", "done"],
        default="queued",
        help="wait until every peer queued it (default) or until it took effect (done)",
    )
    _add_json_flag(p)

    p = sub.add_parser("snapshot", help="read simulation time and latest values of peers together")
    p.add_argument("peers", nargs="*", help="peer names to read (default: all peers with an agent)")
    p.add_argument("--no-builtin", action="store_true", help="exclude vehicle-sil built-in variables")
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

    tp = tl_sub.add_parser("can", help="filter recorded CAN frames")
    tp.add_argument("file", help="path to a *.timeline.json or *.canlog file")
    tp.add_argument("--network", action="append", default=None)
    tp.add_argument("--id", dest="can_id", default=None, help="CAN ID (decimal or 0x hex)")
    ext_grp = tp.add_mutually_exclusive_group()
    ext_grp.add_argument("--extended", action="store_true", default=False, help="29-bit extended frames only")
    ext_grp.add_argument("--standard", action="store_true", default=False, help="11-bit standard frames only")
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
    tp.add_argument("--after-seq", type=int, default=None, help="return frames strictly after this 1-based seq")
    tp.add_argument("--before-seq", type=int, default=None, help="return frames strictly before this 1-based seq")
    tp.add_argument(
        "--direction",
        choices=("forward", "backward"),
        default="forward",
        help="scan direction (items are always returned in ascending seq order)",
    )
    tp.add_argument(
        "--scan-limit-chunks",
        type=int,
        default=None,
        help="max decoded chunks per call before returning a continuation cursor",
    )
    tp.add_argument("--limit", type=int, default=100)
    mode_grp = tp.add_mutually_exclusive_group()
    mode_grp.add_argument("--summary", action="store_true", default=False, help="show CAN retention summary")
    mode_grp.add_argument(
        "--buckets",
        type=int,
        default=None,
        metavar="N",
        help="aggregate matching CAN frames into N time buckets (1..500)",
    )
    tp.add_argument(
        "--exact",
        action="store_true",
        default=False,
        help="with --buckets, decode every chunk for exact counts instead of header-level approximation",
    )
    _add_json_flag(tp)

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
    from .can_log import CanLogError, CanLogReader
    from .timeline import Timeline, TimelineError, diff_timelines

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
            can_id = _parse_int_auto(args.can_id, "--id") if args.can_id is not None else None
            pgn = _parse_int_auto(args.pgn, "--pgn") if args.pgn is not None else None
            sa = _parse_int_auto(args.sa, "--sa") if args.sa is not None else None
            da = _parse_int_auto(args.da, "--da") if args.da is not None else None
            da_kind = args.da_kind
            if da is not None and da_kind is not None:
                if da_kind == "none":
                    raise ValueError(
                        "--da cannot be combined with --da-kind none (PDU2 frames have no destination address)"
                    )
                if da_kind == "specific" and da == 0xFF:
                    raise ValueError("--da 0xFF matches PDU1 global frames and conflicts with --da-kind specific")
                if da_kind == "global" and da != 0xFF:
                    raise ValueError(
                        f"--da-kind global only matches destination address 0xFF (conflicts with --da {args.da})"
                    )
            if args.exact and args.buckets is None:
                raise ValueError("--exact can only be used with --buckets")
            extended: bool | None = True if args.extended else (False if args.standard else None)
            if _is_can_log_file(args.file):
                with CanLogReader(args.file) as reader:
                    if args.summary:
                        result = reader.summary()
                    elif args.buckets is not None:
                        result = reader.buckets(
                            network=args.network,
                            can_id=can_id,
                            extended=extended,
                            pgn=pgn,
                            sa=sa,
                            da=da,
                            da_kind=da_kind,
                            from_ms=args.from_ms,
                            to_ms=args.to_ms,
                            bucket_count=args.buckets,
                            scan_limit_chunks=args.scan_limit_chunks,
                            after_seq=args.after_seq,
                            exact=args.exact,
                        )
                    else:
                        result = reader.query(
                            network=args.network,
                            can_id=can_id,
                            extended=extended,
                            pgn=pgn,
                            sa=sa,
                            da=da,
                            da_kind=da_kind,
                            from_ms=args.from_ms,
                            to_ms=args.to_ms,
                            direction=args.direction,
                            after_seq=args.after_seq,
                            before_seq=args.before_seq,
                            limit=args.limit,
                            scan_limit_chunks=args.scan_limit_chunks,
                        )
                        result["limit"] = args.limit
                        result["truncated"] = bool(result["has_more"])
                        result["total"] = (
                            len(result["items"])
                            if not result["has_more"] and args.after_seq is None and args.before_seq is None
                            else None
                        )
            else:
                with Timeline.load(args.file) as tl:
                    if args.summary:
                        result = tl.can_summary()
                    elif args.buckets is not None:
                        result = tl.can_buckets(
                            network=args.network,
                            can_id=can_id,
                            extended=extended,
                            pgn=pgn,
                            sa=sa,
                            da=da,
                            da_kind=da_kind,
                            from_ms=args.from_ms,
                            to_ms=args.to_ms,
                            bucket_count=args.buckets,
                            scan_limit_chunks=args.scan_limit_chunks,
                            after_seq=args.after_seq,
                            exact=args.exact,
                        )
                    else:
                        result = tl.can_frames(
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
                            direction=args.direction,
                            scan_limit_chunks=args.scan_limit_chunks,
                            limit=args.limit,
                        )
            if use_json:
                _dump_json(result)
            elif args.summary:
                _print_timeline_can_summary(result)
            elif args.buckets is not None:
                _print_timeline_can_buckets(result)
            else:
                _print_timeline_can(result)
        elif cmd == "export":
            if args.output == "-" and use_json:
                raise ValueError("cannot combine '-o -' (stdout) with '--json'")
            can_id = _parse_int_auto(args.can_id, "--id") if args.can_id is not None else None
            pgn = _parse_int_auto(args.pgn, "--pgn") if args.pgn is not None else None
            sa = _parse_int_auto(args.sa, "--sa") if args.sa is not None else None
            da = _parse_int_auto(args.da, "--da") if args.da is not None else None
            da_kind = args.da_kind
            if da is not None and da_kind is not None:
                if da_kind == "none":
                    raise ValueError(
                        "--da cannot be combined with --da-kind none (PDU2 frames have no destination address)"
                    )
                if da_kind == "specific" and da == 0xFF:
                    raise ValueError("--da 0xFF matches PDU1 global frames and conflicts with --da-kind specific")
                if da_kind == "global" and da != 0xFF:
                    raise ValueError(
                        f"--da-kind global only matches destination address 0xFF (conflicts with --da {args.da})"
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
            result = diff_timelines(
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
                _print_timeline_diff(result)
        else:
            print(f"error: unknown timeline command {cmd!r}", file=sys.stderr)
            return 2
    except (TimelineError, CanLogError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


def _run_control(args: argparse.Namespace, parser: argparse.ArgumentParser, use_json: bool) -> int:
    # Validate pure CLI arguments before importing gRPC or making RPC calls.
    parsed_vars: dict[str, Any] = {}
    parsed_at: SimTime | None = None
    parsed_step: SimTime | None = None
    parsed_run_until: SimTime | None = None
    parsed_speed: float | None = None

    try:
        if args.command == "set":
            for assignment in args.assignments:
                name, sep, text = assignment.partition("=")
                if not sep or not name or not text:
                    parser.error(f"expected NAME=VALUE, got {assignment}")
                try:
                    parsed_vars[name] = _parse_value(text)
                except ValueError as exc:
                    print(f"error: invalid value {text!r} for {name}: {exc}", file=sys.stderr)
                    return 2
            if args.at_ms is not None:
                parsed_at = _parse_ms(args.at_ms, "--at-ms")
        elif args.command == "pause":
            if args.at_ms is not None:
                parsed_at = _parse_ms(args.at_ms, "--at-ms")
        elif args.command == "step":
            parsed_step = _parse_ms(args.ms, "ms")
        elif args.command == "run-until":
            parsed_run_until = _parse_ms(args.ms, "ms")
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
            if args.seq < 0:
                raise ValueError(f"seq must be non-negative, got {args.seq}")
        elif args.command == "watch":
            if args.count < 0:
                raise ValueError(f"--count must be non-negative, got {args.count}")
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    from .client import Control, ControlError, EventInfo, Operation, Peer, Values

    try:
        roots = None
        if args.root_cert:
            with open(args.root_cert, "rb") as f:
                roots = f.read()
        with Control(args.server, token=args.token, root_certificates=roots, run=args.run or None) as c:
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
                seq = c.write(
                    {args.peer: parsed_vars},
                    at=parsed_at,
                    late="apply_next" if args.apply_late else "reject",
                )
                names = list(parsed_vars)
                op = None if args.wait == "none" else c.wait(seq, until=args.wait)
                if use_json:
                    if op is None:
                        _dump_json({"seq": seq, "done": None, "targets": []})
                    else:
                        _dump_json(_operation_to_dict(op, names))
                else:
                    print(f"seq {seq}")
                    if op is not None:
                        _print_operation(op, names)
                if op is not None and _operation_failed(op, args.wait):
                    return 1
            elif args.command == "snapshot":
                snap = c.snapshot(peers=args.peers, builtin=not args.no_builtin)
                wanted_vars = set(args.var) if args.var else None
                if wanted_vars is not None:
                    requested_peers = set(args.peers) if args.peers else None
                    known_names: set[str] = set()
                    for p in c.peers():
                        if requested_peers is not None:
                            if p.participant not in requested_peers:
                                continue
                        elif not p.has_agent:
                            continue
                        for v in p.schema:
                            known_names.add(v.name)
                            known_names.add(f"{p.participant}.{v.name}")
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
                    _dump_json({
                        "consistent": bool(snap.consistent),
                        "time": _time_to_dict(snap.time),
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
                op = c.operation(args.seq)
                if use_json:
                    _dump_json(_operation_to_dict(op))
                else:
                    _print_operation(op)
            elif args.command == "time":
                t = c.sim.time()
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "pause":
                c.sim.pause(parsed_at)
                t = c.sim.wait_paused() if args.wait else c.sim.time()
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
                t = c.sim.step_and_wait(parsed_step)
                if use_json:
                    _dump_json(_time_to_dict(t))
                else:
                    _print_time(t)
            elif args.command == "run-until":
                assert parsed_run_until is not None
                t = c.sim.run_until_and_wait(parsed_run_until)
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
    return _run_control(args, parser, use_json)


if __name__ == "__main__":
    sys.exit(main())
