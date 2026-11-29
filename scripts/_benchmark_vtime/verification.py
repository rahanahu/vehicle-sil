# SPDX-License-Identifier: MIT
"""Trace parsing, deterministic causal CAN verification, Control metrics validation, and launcher report checks."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from . import ModuleContext, default_runtime
from .cases import CaseSpec, TraceEvent, VerificationError


def parse_comm_tsv(path: Path, *, ctx: ModuleContext | None = None) -> list[TraceEvent]:
    _ = ctx
    events: list[TraceEvent] = []
    if not path.is_file():
        raise VerificationError(f"missing communication trace file: {path}")
    for lineno, raw in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        if not raw:
            continue
        parts = raw.split("\t")
        if len(parts) != 6:
            raise VerificationError(f"{path}:{lineno}: expected 6 tab-separated fields, got {len(parts)}")
        direction, tx_s, rx_s, id_s, seq_s, payload_hex = parts
        if direction not in ("T", "R"):
            raise VerificationError(f"{path}:{lineno}: invalid direction {direction!r}")
        try:
            tx_ms = int(tx_s)
            rx_ms = None if rx_s == "-" else int(rx_s)
            can_id = int(id_s, 0)
            seq = int(seq_s)
        except ValueError as exc:
            raise VerificationError(f"{path}:{lineno}: malformed integer field: {exc}") from exc
        if direction == "T" and rx_ms is not None:
            raise VerificationError(f"{path}:{lineno}: TX event must have rx_ms == '-'")
        if direction == "R" and rx_ms is None:
            raise VerificationError(f"{path}:{lineno}: RX event missing rx_ms")
        events.append(TraceEvent(direction, tx_ms, rx_ms, can_id, seq, payload_hex.lower()))
    return events


def _require_int(obj: dict[str, Any], key: str, context: str, *, ctx: ModuleContext | None = None) -> int:
    _ = ctx
    if key not in obj:
        raise VerificationError(f"{context}: missing required integer key {key!r}")
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise VerificationError(f"{context}: {key!r} must be an integer, got {val!r}")
    return val


def _payload_u64_le(payload_hex: str, context: str, *, ctx: ModuleContext | None = None) -> int:
    _ = ctx
    try:
        raw = bytes.fromhex(payload_hex)
    except ValueError as exc:
        raise VerificationError(f"{context}: malformed hex payload {payload_hex!r}: {exc}") from exc
    return int.from_bytes(raw[:8].ljust(8, b"\x00"), "little")


def verify_iteration_traces(
    case: CaseSpec,
    warmup_ms: int,
    measure_ms: int,
    ecu_summaries: dict[str, dict[str, Any]],
    ecu_traces: dict[str, list[TraceEvent]],
    *,
    ctx: ModuleContext | None = None,
) -> dict[str, Any]:
    """Verify exact window completeness, zero drops, causal CAN TX/RX delivery, and compute digests."""
    rt = ctx or default_runtime()
    measure_end_ms = warmup_ms + measure_ms
    ecu_by_name = {e.name: e for e in case.ecus}

    if set(ecu_summaries.keys()) != set(ecu_by_name.keys()):
        raise VerificationError(
            f"{case.case_id}: ECU summary set mismatch: expected {sorted(ecu_by_name)}, got {sorted(ecu_summaries)}"
        )
    if set(ecu_traces.keys()) != set(ecu_by_name.keys()):
        raise VerificationError(
            f"{case.case_id}: ECU trace set mismatch: expected {sorted(ecu_by_name)}, got {sorted(ecu_traces)}"
        )

    # 1. Step & window completeness + zero CAN drops/overflows + zero sub-ms RX timestamps.
    for ecu in case.ecus:
        ecu_ctx = f"{case.case_id}/{ecu.name}"
        summary = ecu_summaries[ecu.name]
        if not summary.get("saw_window_start") or not summary.get("saw_window_end"):
            raise VerificationError(f"{ecu_ctx}: missing steady-state window boundary snapshot")
        if summary.get("window_start_step_ms") != warmup_ms:
            raise VerificationError(
                f"{ecu_ctx}: window_start_step_ms={summary.get('window_start_step_ms')}, expected {warmup_ms}"
            )
        if summary.get("window_end_step_ms") != measure_end_ms:
            raise VerificationError(
                f"{ecu_ctx}: window_end_step_ms={summary.get('window_end_step_ms')}, expected {measure_end_ms}"
            )
        expected_steps = measure_ms // ecu.step_ms
        if summary.get("window_steps") != expected_steps:
            raise VerificationError(
                f"{ecu_ctx}: window_steps={summary.get('window_steps')}, expected {expected_steps}"
            )
        sub_ms = rt._require_int(summary, "sub_ms_rx_timestamps", ecu_ctx)
        if sub_ms != 0:
            raise VerificationError(f"{ecu_ctx}: non-integer-ms CAN RX timestamps detected (sub_ms_rx_timestamps={sub_ms})")
        can_stats = summary.get("can_stats")
        if not isinstance(can_stats, dict):
            raise VerificationError(f"{ecu_ctx}: missing required can_stats object")
        for stat_key in ("receive_overflows", "sends_rejected", "frames_dropped", "port_receive_overflows"):
            val = rt._require_int(can_stats, stat_key, f"{ecu_ctx}.can_stats")
            if val != 0:
                raise VerificationError(f"{ecu_ctx}: non-zero CAN drop counter {stat_key}={val}")

    # 2. Sender TX schedule verification over [0, W + M).
    tx_by_sender: dict[str, list[TraceEvent]] = {}
    rx_by_receiver: dict[str, list[TraceEvent]] = {}

    for ecu in case.ecus:
        ecu_ctx = f"{case.case_id}/{ecu.name}"
        events = ecu_traces[ecu.name]
        tx_events = [ev for ev in events if ev.direction == "T"]
        rx_events = [ev for ev in events if ev.direction == "R"]
        tx_by_sender[ecu.name] = tx_events
        rx_by_receiver[ecu.name] = rx_events

        expected_tx_times: list[tuple[int, int]] = []
        if ecu.can_period_ms > 0:
            t = ecu.can_offset_ms
            while t < measure_end_ms:
                for f_idx in range(ecu.can_frames):
                    expected_tx_times.append((t, f_idx))
                t += ecu.can_period_ms

        if len(tx_events) != len(expected_tx_times):
            raise VerificationError(
                f"{ecu_ctx}: TX count {len(tx_events)} != expected {len(expected_tx_times)}"
            )

        expected_id = rt.CAN_BASE_ID + ecu.ecu_id
        for idx, (ev, (exp_t, exp_f)) in enumerate(zip(tx_events, expected_tx_times, strict=True)):
            if ev.tx_ms >= measure_end_ms:
                raise VerificationError(f"{ecu_ctx}: TX at tx_ms={ev.tx_ms} >= W+M ({measure_end_ms})")
            if ev.tx_ms != exp_t:
                raise VerificationError(f"{ecu_ctx}: TX #{idx} at tx_ms={ev.tx_ms}, expected {exp_t}")
            if ev.can_id != expected_id:
                raise VerificationError(f"{ecu_ctx}: TX #{idx} id=0x{ev.can_id:x}, expected 0x{expected_id:x}")
            exp_seq = idx & 0xFFFF
            if ev.seq != exp_seq:
                raise VerificationError(f"{ecu_ctx}: TX #{idx} seq={ev.seq}, expected {exp_seq}")
            if len(ev.payload_hex) != 16:
                raise VerificationError(
                    f"{ecu_ctx}: TX #{idx} payload length {len(ev.payload_hex)} != 16 hex chars"
                )
            try:
                raw_bytes = bytes.fromhex(ev.payload_hex)
            except ValueError as exc:
                raise VerificationError(f"{ecu_ctx}: TX #{idx} malformed hex payload {ev.payload_hex!r}: {exc}") from exc
            if raw_bytes[0] != (ecu.ecu_id & 0xFF) or raw_bytes[1] != (exp_f & 0xFF):
                raise VerificationError(f"{ecu_ctx}: TX #{idx} payload header mismatch ({ev.payload_hex})")
            wire_seq = raw_bytes[2] | (raw_bytes[3] << 8)
            if wire_seq != exp_seq:
                raise VerificationError(f"{ecu_ctx}: TX #{idx} payload seq={wire_seq}, expected {exp_seq}")

        summary = ecu_summaries[ecu.name]
        exp_tx_in_win = sum(1 for ev in tx_events if warmup_ms <= ev.tx_ms < measure_end_ms)
        if summary.get("tx_total") != len(tx_events) or summary.get("tx_in_window") != exp_tx_in_win:
            raise VerificationError(
                f"{ecu_ctx}: summary TX counts ({summary.get('tx_total')}, {summary.get('tx_in_window')}) "
                f"!= trace counts ({len(tx_events)}, {exp_tx_in_win})"
            )
        frames_sent = rt._require_int(summary["can_stats"], "frames_sent", f"{ecu_ctx}.can_stats")
        if frames_sent != len(tx_events):
            raise VerificationError(
                f"{ecu_ctx}: can_stats.frames_sent={frames_sent} != tx_total={len(tx_events)}"
            )

    # 3. Causal RX verification over {tx_ms < W + M, rx_ms <= W + M} in strict canonical order.
    for receiver in case.ecus:
        ecu_ctx = f"{case.case_id}/{receiver.name}"
        actual_rx = rx_by_receiver[receiver.name]
        for ev in actual_rx:
            if ev.rx_ms is None or ev.rx_ms > measure_end_ms:
                raise VerificationError(
                    f"{ecu_ctx}: unexpected RX at rx_ms={ev.rx_ms} > W+M ({measure_end_ms})"
                )
            if ev.tx_ms >= measure_end_ms:
                raise VerificationError(
                    f"{ecu_ctx}: unexpected RX with tx_ms={ev.tx_ms} >= W+M ({measure_end_ms})"
                )

        expected_rx: list[tuple[int, int, int, int, str]] = []
        for sender in case.ecus:
            if sender.name == receiver.name:
                continue
            for tx_ev in tx_by_sender[sender.name]:
                exp_rx_ms = ((tx_ev.tx_ms // receiver.step_ms) + 1) * receiver.step_ms
                if exp_rx_ms > measure_end_ms:
                    raise VerificationError(
                        f"{ecu_ctx}: expected causal rx_ms={exp_rx_ms} exceeds W+M ({measure_end_ms})"
                    )
                expected_rx.append((exp_rx_ms, tx_ev.tx_ms, tx_ev.can_id, tx_ev.seq, tx_ev.payload_hex))

        # Match tools/bench_ecu/main.cpp canonical order: (rx_ms, tx_ms, id, payload_u64_le).
        expected_rx.sort(
            key=lambda item: (item[0], item[1], item[2], rt._payload_u64_le(item[4], ecu_ctx))
        )
        # Preserve actual_rx order without re-sorting so trace reordering is caught!
        actual_rx_tuples = [
            (ev.rx_ms, ev.tx_ms, ev.can_id, ev.seq, ev.payload_hex) for ev in actual_rx
        ]

        if len(actual_rx_tuples) != len(expected_rx):
            raise VerificationError(
                f"{ecu_ctx}: RX count {len(actual_rx_tuples)} != expected {len(expected_rx)}"
            )
        for idx, (act, exp) in enumerate(zip(actual_rx_tuples, expected_rx, strict=True)):
            if act != exp:
                raise VerificationError(
                    f"{ecu_ctx}: RX mismatch at index {idx}: "
                    f"got (rx_ms={act[0]}, tx_ms={act[1]}, id=0x{act[2]:x}, seq={act[3]}, payload={act[4]}), "
                    f"expected (rx_ms={exp[0]}, tx_ms={exp[1]}, id=0x{exp[2]:x}, seq={exp[3]}, payload={exp[4]})"
                )

        summary = ecu_summaries[receiver.name]
        exp_rx_in_win = sum(1 for ev in actual_rx if warmup_ms <= ev.tx_ms < measure_end_ms)
        if summary.get("rx_total") != len(actual_rx) or summary.get("rx_in_window") != exp_rx_in_win:
            raise VerificationError(
                f"{ecu_ctx}: summary RX counts ({summary.get('rx_total')}, {summary.get('rx_in_window')}) "
                f"!= trace counts ({len(actual_rx)}, {exp_rx_in_win})"
            )
        frames_received = rt._require_int(summary["can_stats"], "frames_received", f"{ecu_ctx}.can_stats")
        if frames_received != len(actual_rx):
            raise VerificationError(
                f"{ecu_ctx}: can_stats.frames_received={frames_received} != rx_total={len(actual_rx)}"
            )

    # 4. Canonical SHA-256 digests (per-ECU order preserved without re-sorting events).
    out_hasher = hashlib.sha256()
    for ecu in sorted(case.ecus, key=lambda e: e.name):
        s = ecu_summaries[ecu.name]
        line = f"{ecu.name}\t{s['window_steps']}\t{s['state_digest_hex']}\n"
        out_hasher.update(line.encode("utf-8"))

    trace_hasher = hashlib.sha256()
    for ecu in sorted(case.ecus, key=lambda e: e.name):
        for ev in ecu_traces[ecu.name]:
            rx_val = -1 if ev.rx_ms is None else ev.rx_ms
            line = f"{ecu.name}\t{ev.direction}\t{ev.tx_ms}\t{rx_val}\t0x{ev.can_id:x}\t{ev.seq}\t{ev.payload_hex}\n"
            trace_hasher.update(line.encode("utf-8"))

    tx_in_window = sum(int(ecu_summaries[e.name]["tx_in_window"]) for e in case.ecus)
    rx_in_window = sum(int(ecu_summaries[e.name]["rx_in_window"]) for e in case.ecus)
    tx_total = sum(int(ecu_summaries[e.name]["tx_total"]) for e in case.ecus)
    rx_total = sum(int(ecu_summaries[e.name]["rx_total"]) for e in case.ecus)

    return {
        "output_sha256": out_hasher.hexdigest(),
        "comm_trace_sha256": trace_hasher.hexdigest(),
        "comm_events_verified": tx_total + rx_total,
        "tx_in_window": tx_in_window,
        "rx_in_window": rx_in_window,
        "tx_total": tx_total,
        "rx_total": rx_total,
    }


def parse_and_validate_control_metrics(
    path: Path,
    require_available: bool,
    *,
    ctx: ModuleContext | None = None,
) -> dict[str, Any]:
    rt = ctx or default_runtime()
    if not path.is_file():
        raise VerificationError(f"control metrics file missing: {path}")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise VerificationError(f"failed to parse control metrics JSON {path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise VerificationError(f"control metrics JSON {path} is not an object")
    if raw.get("vehicle_sil_control_metrics") != 1:
        raise VerificationError(
            f"unsupported vehicle_sil_control_metrics version: {raw.get('vehicle_sil_control_metrics')!r}"
        )

    status = raw.get("status")
    if status == "unavailable":
        reason = raw.get("unavailable_reason")
        if reason not in rt.ISSUE1_UNAVAILABLE_REASONS:
            raise VerificationError(f"unknown control metrics unavailable_reason: {reason!r}")
        if raw.get("counters") is not None:
            raise VerificationError("unavailable control metrics must have counters == null")
        if require_available:
            raise VerificationError(f"--control-metrics on expected available metrics, got unavailable ({reason})")
        src_raw = raw.get("source")
        src_out = None
        if isinstance(src_raw, dict):
            src_out = {
                "transport": src_raw.get("transport"),
                "collector": src_raw.get("collector"),
                "scope": src_raw.get("scope"),
                "collection_point": src_raw.get("collection_point"),
            }
        return {
            "status": "unavailable",
            "unavailable_reason": reason,
            "source": src_out,
            "counters": None,
        }

    if status != "available":
        raise VerificationError(f"invalid control metrics status: {status!r}")
    if raw.get("unavailable_reason") is not None:
        raise VerificationError("available control metrics must have unavailable_reason == null")

    src = raw.get("source")
    if not isinstance(src, dict):
        raise VerificationError("available control metrics missing source object")
    if src.get("transport") != "silkit" or src.get("collector") != "HubTransport::stats":
        raise VerificationError(f"unexpected control metrics source: {src!r}")
    if src.get("scope") != "cumulative_hub_transport_lifetime":
        raise VerificationError(f"unexpected control metrics scope: {src.get('scope')!r}")

    counters = raw.get("counters")
    if not isinstance(counters, dict):
        raise VerificationError("available control metrics missing counters object")
    required_keys = (
        "messages",
        "bytes",
        "handler_calls",
        "handler_time_ns",
        "max_handler_time_ns",
        "hellos",
        "last_words",
        "late_messages",
        "undecodable",
        "unknown",
        "refused_hellos",
    )
    parsed_counters: dict[str, int] = {}
    for k in required_keys:
        v = counters.get(k)
        if isinstance(v, bool) or not isinstance(v, int) or v < 0:
            raise VerificationError(f"control metrics counter {k} must be non-negative int, got {v!r}")
        parsed_counters[k] = v

    if parsed_counters["max_handler_time_ns"] > parsed_counters["handler_time_ns"]:
        raise VerificationError(
            f"control metrics invariant violated: max_handler_time_ns ({parsed_counters['max_handler_time_ns']}) "
            f"> handler_time_ns ({parsed_counters['handler_time_ns']})"
        )
    if parsed_counters["messages"] > parsed_counters["handler_calls"]:
        raise VerificationError(
            f"control metrics invariant violated: messages ({parsed_counters['messages']}) "
            f"> handler_calls ({parsed_counters['handler_calls']})"
        )
    for zero_key in ("late_messages", "undecodable", "unknown", "refused_hellos"):
        if parsed_counters[zero_key] != 0:
            raise VerificationError(
                f"control metrics benchmark-clean invariant violated: {zero_key} == {parsed_counters[zero_key]}"
            )

    return {
        "status": "available",
        "unavailable_reason": None,
        "source": {
            "transport": "silkit",
            "collector": "HubTransport::stats",
            "scope": "cumulative_hub_transport_lifetime",
            "collection_point": src.get("collection_point"),
        },
        "counters": parsed_counters,
    }


def launcher_supports_control_metrics(
    version_info: dict[str, Any],
    *,
    ctx: ModuleContext | None = None,
) -> bool:
    _ = ctx
    features = version_info.get("features", [])
    formats = version_info.get("formats", {})
    return (
        isinstance(features, list)
        and "control-metrics" in features
        and isinstance(formats, dict)
        and formats.get("control_metrics") == 1
    )


def validate_launcher_report(
    case: CaseSpec,
    run_report: dict[str, Any],
    expected_stop_at_ms: int,
    expected_time_step_ms: int,
    *,
    ctx: ModuleContext | None = None,
) -> tuple[int, int]:
    """Validate vehicle_sil_launch run --json invariants. Returns (launcher_run_wall_ms, paused_ms)."""
    rt = ctx or default_runtime()
    if run_report.get("result") != "passed":
        raise VerificationError(
            f"{case.case_id}: launcher result={run_report.get('result')!r}, findings={run_report.get('findings')}"
        )
    findings = run_report.get("findings") or []
    bad_findings = [f for f in findings if isinstance(f, dict) and f.get("severity") in ("error", "warning")]
    if bad_findings:
        raise VerificationError(f"{case.case_id}: launcher reported error/warning findings: {bad_findings}")

    timing = run_report.get("timing")
    if not isinstance(timing, dict):
        raise VerificationError(f"{case.case_id}: launcher run --json missing timing object")
    if timing.get("sim_ms") != expected_stop_at_ms:
        raise VerificationError(
            f"{case.case_id}: timing.sim_ms={timing.get('sim_ms')}, expected {expected_stop_at_ms}"
        )
    if timing.get("time_step_ms") != expected_time_step_ms:
        raise VerificationError(
            f"{case.case_id}: timing.time_step_ms={timing.get('time_step_ms')}, expected {expected_time_step_ms}"
        )
    paused_ms = rt._require_int(timing, "paused_ms", f"{case.case_id}.timing")
    if paused_ms != 0:
        raise VerificationError(f"{case.case_id}: measurement boundary violated: timing.paused_ms={paused_ms} != 0")
    paced_steps = rt._require_int(timing, "paced_steps", f"{case.case_id}.timing")
    if paced_steps != 0:
        raise VerificationError(f"{case.case_id}: measurement boundary violated: timing.paced_steps={paced_steps} != 0")

    participants = run_report.get("participants")
    if not isinstance(participants, list):
        raise VerificationError(f"{case.case_id}: launcher run --json missing participants list")
    by_name: dict[str, dict[str, Any]] = {}
    for p in participants:
        if not isinstance(p, dict) or not isinstance(p.get("name"), str):
            raise VerificationError(f"{case.case_id}: malformed participant entry in launcher report: {p!r}")
        if p["name"] in by_name:
            raise VerificationError(f"{case.case_id}: duplicate participant {p['name']!r} in launcher report")
        by_name[p["name"]] = p
    expected_names = {ecu.name for ecu in case.ecus}
    if set(by_name.keys()) != expected_names:
        raise VerificationError(
            f"{case.case_id}: launcher participants {sorted(by_name)} != expected {sorted(expected_names)}"
        )
    for ecu in case.ecus:
        p = by_name[ecu.name]
        if p.get("exit_code") != 0:
            raise VerificationError(f"{case.case_id}/{ecu.name}: exit_code={p.get('exit_code')} != 0")
        cl = p.get("control_link")
        if not isinstance(cl, dict):
            raise VerificationError(f"{case.case_id}/{ecu.name}: missing control_link object")
        if cl.get("state") != "connected":
            raise VerificationError(f"{case.case_id}/{ecu.name}: control_link.state={cl.get('state')!r} != 'connected'")
        late_msgs = rt._require_int(cl, "late_messages", f"{case.case_id}/{ecu.name}.control_link")
        if late_msgs != 0:
            raise VerificationError(
                f"{case.case_id}/{ecu.name}: control_link.late_messages={late_msgs} != 0"
            )

    wall_ms = rt._require_int(timing, "wall_ms", f"{case.case_id}.timing")
    return max(0, wall_ms - paused_ms), paused_ms


__all__ = [
    "_payload_u64_le",
    "_require_int",
    "launcher_supports_control_metrics",
    "parse_and_validate_control_metrics",
    "parse_comm_tsv",
    "validate_launcher_report",
    "verify_iteration_traces",
]
