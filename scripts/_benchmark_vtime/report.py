# SPDX-License-Identifier: MIT
"""Summary statistics, per-case report assembly, schema reference formatting, and CLI summary printing."""

from __future__ import annotations

import math
import statistics
from pathlib import Path
from typing import Any

from . import ModuleContext, default_runtime
from .cases import CaseSpec, VerificationError


def _percentile(sorted_vals: list[float], p: float, *, ctx: ModuleContext | None = None) -> float:
    _ = ctx
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * p
    lo = math.floor(k)
    hi = math.ceil(k)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (k - lo)


def summarize_triple(
    values: list[float],
    *,
    as_int: bool = False,
    ctx: ModuleContext | None = None,
) -> dict[str, int | float]:
    _ = ctx
    med = statistics.median(values)
    lo = min(values)
    hi = max(values)
    if as_int:
        return {"median": int(round(med)), "min": int(lo), "max": int(hi)}
    return {"median": round(float(med), 3), "min": round(float(lo), 3), "max": round(float(hi), 3)}


def summarize_with_iqr(values: list[float], *, ctx: ModuleContext | None = None) -> dict[str, float]:
    rt = ctx or default_runtime()
    ordered = sorted(float(v) for v in values)
    q1 = rt._percentile(ordered, 0.25)
    q3 = rt._percentile(ordered, 0.75)
    return {
        "median": round(float(statistics.median(ordered)), 3),
        "min": round(ordered[0], 3),
        "max": round(ordered[-1], 3),
        "iqr": round(max(0.0, q3 - q1), 3),
    }


def summarize_optional_cpu(records: list[dict[str, Any]], *, ctx: ModuleContext | None = None) -> dict[str, Any]:
    rt = ctx or default_runtime()
    if all(r["status"] == "available" and r["total_ms"] is not None for r in records):
        vals = [float(r["total_ms"]) for r in records]
        return {"status": "available", **rt.summarize_triple(vals)}
    return {"status": "unavailable", "median": None, "min": None, "max": None}


def summarize_control_metrics(records: list[dict[str, Any]], *, ctx: ModuleContext | None = None) -> dict[str, Any]:
    rt = ctx or default_runtime()
    if all(r["status"] == "available" and r["counters"] is not None for r in records):
        return {
            "status": "available",
            "scope": "cumulative_hub_transport_lifetime",
            "handler_time_ns": rt.summarize_triple([r["counters"]["handler_time_ns"] for r in records], as_int=True),
            "max_handler_time_ns": rt.summarize_triple(
                [r["counters"]["max_handler_time_ns"] for r in records], as_int=True
            ),
            "messages": rt.summarize_triple([r["counters"]["messages"] for r in records], as_int=True),
            "bytes": rt.summarize_triple([r["counters"]["bytes"] for r in records], as_int=True),
            "handler_calls": rt.summarize_triple([r["counters"]["handler_calls"] for r in records], as_int=True),
        }
    status = "not_requested" if all(r["status"] == "not_requested" for r in records) else "unavailable"
    return {
        "status": status,
        "scope": None,
        "handler_time_ns": None,
        "max_handler_time_ns": None,
        "messages": None,
        "bytes": None,
        "handler_calls": None,
    }


def build_case_report(
    case: CaseSpec,
    warmup_ms: int,
    measure_ms: int,
    tail_ms: int,
    warmup_records: list[dict[str, Any]],
    measured_records: list[dict[str, Any]],
    last_ecu_summaries: dict[str, dict[str, Any]],
    *,
    ctx: ModuleContext | None = None,
) -> dict[str, Any]:
    """Assemble one case report and assert cross-iteration bit-exact determinism."""
    rt = ctx or default_runtime()
    all_records = [*warmup_records, *measured_records]
    if not measured_records:
        raise VerificationError(f"{case.case_id}: no measured iterations recorded")

    ref_out = all_records[0]["determinism"]["output_sha256"]
    ref_trace = all_records[0]["determinism"]["comm_trace_sha256"]
    for rec in all_records[1:]:
        if rec["determinism"]["output_sha256"] != ref_out:
            raise VerificationError(
                f"{case.case_id}: output_sha256 mismatch across iterations "
                f"({rec['phase']} #{rec['index']}: {rec['determinism']['output_sha256']} != {ref_out})"
            )
        if rec["determinism"]["comm_trace_sha256"] != ref_trace:
            raise VerificationError(
                f"{case.case_id}: comm_trace_sha256 mismatch across iterations "
                f"({rec['phase']} #{rec['index']}: {rec['determinism']['comm_trace_sha256']} != {ref_trace})"
            )

    ecus_topology = []
    control_samples_per_s = 0.0
    can_tx_per_s = 0.0
    for ecu in case.ecus:
        s = last_ecu_summaries[ecu.name]
        eff_sample_ms = int(s["effective_sample_period_ms"])
        control_samples_per_s += 1000.0 / eff_sample_ms
        if ecu.can_period_ms > 0:
            can_tx_per_s += (1000.0 / ecu.can_period_ms) * ecu.can_frames
        ecus_topology.append({
            "name": ecu.name,
            "step_ms": ecu.step_ms,
            "configured_sample_period_ms": int(s["configured_sample_period_ms"]),
            "effective_sample_period_ms": eff_sample_ms,
            "sample_every_step_active": bool(s["sample_every_step_active"]),
            "can_period_ms": ecu.can_period_ms,
            "can_offset_ms": ecu.can_offset_ms,
        })

    can_rx_per_s = can_tx_per_s * max(0, len(case.ecus) - 1)
    stop_at_ms = warmup_ms + measure_ms + tail_ms

    # Summary is computed strictly over measured_records (warmup_records excluded!).
    wall_vals = [float(r["steady_state"]["wall_ms"]) for r in measured_records]
    ratio_vals = [float(r["steady_state"]["virtual_to_realtime_ratio"]) for r in measured_records]
    ecu_cpu_recs = [r["process_cpu"]["ecu_steady_state"] for r in measured_records]
    tree_cpu_recs = [r["process_cpu"]["launcher_tree_total"] for r in measured_records]
    cm_recs = [r["control_transport_metrics"] for r in measured_records]

    return {
        "id": case.case_id,
        "description": case.description,
        "topology": {
            "ecu_count": len(case.ecus),
            "silkit_participant_count": len(case.ecus) + 1,
            "os_process_count": len(case.ecus) + 1,
            "silkit_registry_hosted_in": "vehicle_sil_launch",
            "controller_hosted_in": "vehicle_sil_launch",
            "ecus": ecus_topology,
        },
        "workload": {
            "speed": "max",
            "time_step_ms_configured": None,
            "time_step_ms_resolved": rt.case_time_step_ms(case),
            "warmup_sim_ms": warmup_ms,
            "measure_sim_ms": measure_ms,
            "tail_sim_ms": tail_ms,
            "stop_at_ms": stop_at_ms,
            "declared_vars_per_ecu": case.declared_vars,
            "wire_vars_per_ecu": case.declared_vars + rt.BUILTIN_PEER_VARS,
            "step_work": case.step_work,
            "scenario": "deterministic_probe" if case.with_scenario else None,
            "communication_load": {
                "can_network": rt.CAN_NETWORK_NAME,
                "can_simulation_mode": "silkit_trivial",
                "network_simulator": None,
                "can_tx_frames_per_sim_s": round(can_tx_per_s, 3),
                "can_rx_frames_per_sim_s": round(can_rx_per_s, 3),
                "control_samples_per_sim_s": round(control_samples_per_s, 3),
            },
        },
        "measurement_boundaries": {
            "steady_state_window_sim_ms": [warmup_ms, warmup_ms + measure_ms],
            "excluded_from_steady_state": [
                "setup",
                "warmup_iterations",
                f"in_run_warmup_0_to_{warmup_ms}ms",
                f"tail_{warmup_ms + measure_ms}_to_{stop_at_ms}ms",
                "hold_paused",
                "shutdown",
            ],
        },
        "warmup_iterations": warmup_records,
        "iterations": measured_records,
        "summary": {
            "iteration_count": len(measured_records),
            "steady_state_wall_ms": rt.summarize_with_iqr(wall_vals),
            "virtual_to_realtime_ratio": rt.summarize_triple(ratio_vals),
            "ecu_steady_state_cpu_ms": rt.summarize_optional_cpu(ecu_cpu_recs),
            "launcher_tree_cpu_ms": rt.summarize_optional_cpu(tree_cpu_recs),
            "control_transport_metrics": rt.summarize_control_metrics(cm_recs),
            "determinism": {
                "all_iterations_identical": True,
                "output_sha256": ref_out,
                "comm_trace_sha256": ref_trace,
            },
        },
    }


def _print_summary(report: dict[str, Any], out_path: Path, *, ctx: ModuleContext | None = None) -> None:
    rt = ctx or default_runtime()
    build = report["provenance"]["build"]
    launch_flags = build["targets"]["vehicle_sil_launch"]
    print(
        f"benchmark-vtime: {len(report['cases'])} case(s), profile={report['run_options']['profile']}, "
        f"flags_source={build['flags_source']}, opt={launch_flags['effective_opt_level'] or 'unknown'}"
    )
    if build["flags_warning"]:
        print(f"  warning: {build['flags_warning']}")
    for case in report["cases"]:
        s = case["summary"]
        wall = s["steady_state_wall_ms"]
        ratio = s["virtual_to_realtime_ratio"]
        ecu_cpu = s["ecu_steady_state_cpu_ms"]
        ecu_cpu_str = f"{ecu_cpu['median']:.1f} ms" if ecu_cpu["status"] == "available" else "unavailable"
        cm = s["control_transport_metrics"]
        cm_str = (
            f"handler={cm['handler_time_ns']['median'] / 1e6:.2f} ms"
            if cm["status"] == "available"
            else cm["status"]
        )
        print(
            f"  {case['id']}: median={wall['median']:.3f} ms (IQR {wall['iqr']:.3f} ms, "
            f"{ratio['median']:.1f}x RT), ecu_cpu={ecu_cpu_str}, control_metrics={cm_str}, "
            f"sha256={s['determinism']['output_sha256'][:12]}.. [verified]"
        )
    print(f"  report: {rt.verify_common.rel(out_path.resolve(), rt.ROOT)}")


def schema_ref_for_output(out_path: Path, *, ctx: ModuleContext | None = None) -> str:
    rt = ctx or default_runtime()
    schema_target = rt.ROOT / "schema" / "benchmark-report.schema.json"
    try:
        return rt.Path(rt.os.path.relpath(schema_target, out_path.parent)).as_posix()
    except ValueError:
        return schema_target.as_posix()


__all__ = [
    "_percentile",
    "_print_summary",
    "build_case_report",
    "schema_ref_for_output",
    "summarize_control_metrics",
    "summarize_optional_cpu",
    "summarize_triple",
    "summarize_with_iqr",
]
