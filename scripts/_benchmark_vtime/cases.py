# SPDX-License-Identifier: MIT
"""Benchmark constants, case definitions, alignment validation, and simulation/scenario generation."""

from __future__ import annotations

import dataclasses
import json
import math
from pathlib import Path

import verify_common

from . import ModuleContext, default_runtime

ROOT = verify_common.ROOT
DEFAULT_OUT = ROOT / "build" / "logs" / "benchmark-vtime.json"

BENCHMARK_FORMAT_VERSION = 1
DECLARED_VARS_PER_ECU = 250
BUILTIN_PEER_VARS = 4
CAN_BASE_ID = 0x100
CAN_NETWORK_NAME = "BENCH_CAN"

ISSUE1_UNAVAILABLE_REASONS = frozenset({
    "unreadable",
    "check_failed",
    "interrupted_before_setup",
    "stopped_before_setup",
    "setup_failed",
    "internal_error",
})

INTERPRETATION_NOTES = [
    "Coordinated SIL Kit multi-process results cannot be substituted by LocalBench or in-process microbenchmarks.",
    "ecu_count, silkit_participant_count (includes SimulationController), and os_process_count are distinct quantities.",
    (
        "steady_state.wall_ms (elapsed wall time), process_cpu.* (cumulative multi-core CPU), and "
        "control_transport_metrics.counters.handler_time_ns (controller SIL Kit thread cumulative handler time across "
        "HubTransport lifetime) are orthogonal and must never be summed."
    ),
    (
        "Canonical cases use SIL Kit's built-in trivial CAN bus (can_simulation_mode: silkit_trivial, "
        "network_simulator: null); do not conflate with runs that include a NetworkSimulator participant "
        "(vehicle_sil_can_bus_simulator / sil-kit-net-sim), which adds +1 participant/process on the step barrier "
        "and alters CAN delivery timestamps."
    ),
]

TARGET_TU_SUFFIXES = {
    "vehicle_sil_launch": "tools/launch/main.cpp",
    "vehicle_sil_core": "libs/core/src/participant_runtime.cpp",
    "vehicle_sil_bench_ecu": "tools/bench_ecu/main.cpp",
}

COMPILER_WRAPPERS = frozenset({"ccache", "sccache", "distcc", "icecc"})


class UsageError(Exception):
    """Invalid CLI usage or unmet preconditions (exit code 2)."""


class VerificationError(Exception):
    """Simulation, determinism, causal trace, or invariant failure (exit code 1)."""


@dataclasses.dataclass(frozen=True)
class EcuSpec:
    ecu_id: int
    name: str
    step_ms: int
    sample_ms: int = 10
    can_period_ms: int = 10
    can_offset_ms: int = 0
    can_frames: int = 1


@dataclasses.dataclass(frozen=True)
class CaseSpec:
    case_id: str
    description: str
    ecus: tuple[EcuSpec, ...]
    with_scenario: bool = False
    declared_vars: int = DECLARED_VARS_PER_ECU
    step_work: int = 0


@dataclasses.dataclass(frozen=True)
class TraceEvent:
    direction: str  # "T" or "R"
    tx_ms: int
    rx_ms: int | None
    can_id: int
    seq: int
    payload_hex: str


ALL_CASES: dict[str, CaseSpec] = {
    "case_a_1ecu_1ms": CaseSpec(
        case_id="case_a_1ecu_1ms",
        description="1 ECU (1 ms), coordinated SIL Kit, 100 Hz CAN TX (0 RX)",
        ecus=(EcuSpec(ecu_id=0, name="ecu0", step_ms=1, can_period_ms=10, can_offset_ms=0),),
    ),
    "case_b_5ecu_1ms": CaseSpec(
        case_id="case_b_5ecu_1ms",
        description="5 ECUs (1 ms x 5), coordinated SIL Kit, 100 Hz staggered CAN/ECU",
        ecus=tuple(
            EcuSpec(ecu_id=i, name=f"ecu{i}", step_ms=1, can_period_ms=10, can_offset_ms=i)
            for i in range(5)
        ),
    ),
    "case_c_5ecu_mixed": CaseSpec(
        case_id="case_c_5ecu_mixed",
        description="5 ECUs mixed rates (10 ms x 1 + 1 ms x 4), coordinated SIL Kit, 100 Hz staggered CAN/ECU",
        ecus=(
            EcuSpec(ecu_id=0, name="ecu0", step_ms=10, can_period_ms=10, can_offset_ms=0),
            *(
                EcuSpec(ecu_id=i, name=f"ecu{i}", step_ms=1, can_period_ms=10, can_offset_ms=i)
                for i in range(1, 5)
            ),
        ),
    ),
    "case_d_5ecu_1ms_scenario": CaseSpec(
        case_id="case_d_5ecu_1ms_scenario",
        description="5 ECUs (1 ms x 5) + deterministic scenario (L-03 per-step sampling), coordinated SIL Kit",
        ecus=tuple(
            EcuSpec(ecu_id=i, name=f"ecu{i}", step_ms=1, can_period_ms=10, can_offset_ms=i)
            for i in range(5)
        ),
        with_scenario=True,
    ),
}

CANONICAL_CASE_IDS = ("case_a_1ecu_1ms", "case_b_5ecu_1ms", "case_c_5ecu_mixed")


def case_alignment_ms(case: CaseSpec, *, ctx: ModuleContext | None = None) -> int:
    _ = ctx
    periods = [e.step_ms for e in case.ecus]
    periods.extend(e.can_period_ms for e in case.ecus if e.can_period_ms > 0)
    return math.lcm(*periods)


def case_time_step_ms(case: CaseSpec, *, ctx: ModuleContext | None = None) -> int:
    _ = ctx
    return math.gcd(*(e.step_ms for e in case.ecus))


def case_tail_sim_ms(case: CaseSpec, *, ctx: ModuleContext | None = None) -> int:
    _ = ctx
    return max(10, max(e.step_ms for e in case.ecus))


def validate_window_alignment(
    cases: list[CaseSpec],
    warmup_ms: int,
    measure_ms: int,
    *,
    ctx: ModuleContext | None = None,
) -> None:
    rt = ctx or default_runtime()
    if warmup_ms < 0:
        raise UsageError(f"--warmup-ms must be >= 0 (got {warmup_ms})")
    if measure_ms <= 0:
        raise UsageError(f"--measure-ms must be > 0 (got {measure_ms})")
    for case in cases:
        align_ms = rt.case_alignment_ms(case)
        if warmup_ms % align_ms != 0:
            raise UsageError(
                f"{case.case_id}: --warmup-ms ({warmup_ms}) must be a multiple of "
                f"lcm(step_ms, can_period_ms) = {align_ms}"
            )
        if measure_ms % align_ms != 0:
            raise UsageError(
                f"{case.case_id}: --measure-ms ({measure_ms}) must be a multiple of "
                f"lcm(step_ms, can_period_ms) = {align_ms}"
            )
        tail_ms = rt.case_tail_sim_ms(case)
        max_step = max(e.step_ms for e in case.ecus)
        if tail_ms < max_step:
            raise UsageError(f"{case.case_id}: tail_sim_ms ({tail_ms}) must be >= max(step_ms) ({max_step})")
        step_gcd = rt.case_time_step_ms(case)
        stop_at_ms = warmup_ms + measure_ms + tail_ms
        if stop_at_ms % step_gcd != 0:
            raise UsageError(f"{case.case_id}: stop_at_ms ({stop_at_ms}) must be a multiple of time_step_ms ({step_gcd})")
        if case.with_scenario and measure_ms < 40:
            raise UsageError(f"{case.case_id}: --measure-ms must be >= 40 when running the scenario case")


def resolve_cases(selector: str, *, ctx: ModuleContext | None = None) -> list[CaseSpec]:
    rt = ctx or default_runtime()
    token = selector.strip()
    if token == "canonical":
        return [rt.ALL_CASES[cid] for cid in rt.CANONICAL_CASE_IDS]
    if token == "all":
        return [rt.ALL_CASES[cid] for cid in (*rt.CANONICAL_CASE_IDS, "case_d_5ecu_1ms_scenario")]
    chosen: list[CaseSpec] = []
    seen: set[str] = set()
    for part in token.split(","):
        cid = part.strip()
        if not cid:
            continue
        if cid not in rt.ALL_CASES:
            valid = ", ".join(["canonical", "all", *rt.ALL_CASES.keys()])
            raise UsageError(f"unknown case {cid!r} (valid: {valid})")
        if cid not in seen:
            seen.add(cid)
            chosen.append(rt.ALL_CASES[cid])
    if not chosen:
        raise UsageError("--cases must select at least one case")
    return chosen


def write_case_files(
    work_dir: Path,
    case: CaseSpec,
    bench_ecu_path: Path,
    warmup_ms: int,
    measure_ms: int,
    tail_ms: int,
    ecu_out_dir: Path,
    *,
    ctx: ModuleContext | None = None,
) -> tuple[Path, Path | None]:
    """Generate simulation.yaml (format 2) and optional deterministic scenario.yaml."""
    rt = ctx or default_runtime()
    sim_path = work_dir / "simulation.yaml"
    participants = []
    for ecu in case.ecus:
        cmd = [
            str(bench_ecu_path),
            "--bench-id", str(ecu.ecu_id),
            "--bench-step-ms", str(ecu.step_ms),
            "--bench-vars", str(case.declared_vars),
            "--bench-sample-ms", str(ecu.sample_ms),
            "--bench-can-period-ms", str(ecu.can_period_ms),
            "--bench-can-offset-ms", str(ecu.can_offset_ms),
            "--bench-can-frames", str(ecu.can_frames),
            "--bench-step-work", str(case.step_work),
            "--bench-warmup-ms", str(warmup_ms),
            "--bench-measure-ms", str(measure_ms),
            "--bench-tail-ms", str(tail_ms),
            "--bench-out-dir", str(ecu_out_dir),
        ]
        participants.append({"name": ecu.name, "command": cmd})

    # Format 2 YAML is a superset of JSON; writing JSON syntax keeps stdlib-only YAML emission exact.
    sim_doc = {
        "vehicle_sil_simulation": 2,
        "networks": [{"name": rt.CAN_NETWORK_NAME, "kind": "can"}],
        "participants": participants,
    }
    sim_path.write_text(json.dumps(sim_doc, indent=2) + "\n", encoding="utf-8", newline="\n")

    scenario_path: Path | None = None
    if case.with_scenario:
        scenario_path = work_dir / "scenario.yaml"
        t1 = warmup_ms + 10
        t2 = warmup_ms + (measure_ms // 2)
        t3 = warmup_ms + measure_ms - 10
        t_end = warmup_ms + measure_ms + tail_ms - rt.case_time_step_ms(case)
        steps = [
            {
                "at_ms": t1,
                "set": {f"{e.name}.probe.cmd": float(10 + e.ecu_id) for e in case.ecus},
            },
            {
                "at_ms": t1 + 5,
                "expect": {f"{e.name}.probe.echo": float(10 + e.ecu_id) for e in case.ecus},
            },
            {
                "at_ms": t2,
                "set": {f"{e.name}.probe.cmd": float(20 + e.ecu_id) for e in case.ecus},
            },
            {
                "at_ms": t2 + 5,
                "expect": {f"{e.name}.probe.echo": float(20 + e.ecu_id) for e in case.ecus},
            },
            {
                "at_ms": t3,
                "set": {f"{e.name}.probe.cmd": float(30 + e.ecu_id) for e in case.ecus},
            },
            {
                "at_ms": t_end,
                "expect": {f"{e.name}.probe.echo": float(30 + e.ecu_id) for e in case.ecus},
            },
        ]
        scenario_doc = {
            "vehicle_sil_scenario": 1,
            "name": case.case_id,
            "steps": steps,
        }
        scenario_path.write_text(json.dumps(scenario_doc, indent=2) + "\n", encoding="utf-8", newline="\n")

    return sim_path, scenario_path


__all__ = [
    "ALL_CASES",
    "BENCHMARK_FORMAT_VERSION",
    "BUILTIN_PEER_VARS",
    "CANONICAL_CASE_IDS",
    "CAN_BASE_ID",
    "CAN_NETWORK_NAME",
    "COMPILER_WRAPPERS",
    "CaseSpec",
    "DECLARED_VARS_PER_ECU",
    "DEFAULT_OUT",
    "EcuSpec",
    "INTERPRETATION_NOTES",
    "ISSUE1_UNAVAILABLE_REASONS",
    "ROOT",
    "TARGET_TU_SUFFIXES",
    "TraceEvent",
    "UsageError",
    "VerificationError",
    "case_alignment_ms",
    "case_tail_sim_ms",
    "case_time_step_ms",
    "resolve_cases",
    "validate_window_alignment",
    "write_case_files",
]
