#!/usr/bin/env python3
"""Run the reproducible coordinated virtual-time benchmark suite and verify deterministic outputs.

Executes canonical SIL Kit coordinated multi-process cases using vehicle_sil_launch and
vehicle_sil_bench_ecu, validates deterministic state digests and timestamped CAN TX/RX causal
traces over the exact cutoff {tx_ms < W + M, rx_ms <= W + M}, extracts actual compiler and
optimization flags from build metadata, collects explicitly scoped process CPU (recording
status="unavailable" and null instead of 0 when unsupported), and writes a schema-validated
JSON report (schema/benchmark-report.schema.json).

Exit codes:
  0  all selected cases passed and verified deterministically
  1  simulation, determinism, causal trace, or invariant failure
  2  usage error (missing binaries, invalid/unaligned arguments, unsupported --control-metrics on)

Requires Python 3.11+ (standard library only).
"""

from __future__ import annotations

import argparse
import datetime
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import busy_machine  # noqa: E402
import job_summary  # noqa: E402
import verify_common  # noqa: E402
from _benchmark_vtime import cases as _cases  # noqa: E402
from _benchmark_vtime import provenance as _provenance  # noqa: E402
from _benchmark_vtime import report as _report  # noqa: E402
from _benchmark_vtime import runner as _runner  # noqa: E402
from _benchmark_vtime import verification as _verification  # noqa: E402
from _benchmark_vtime.cases import (  # noqa: E402
    BENCHMARK_FORMAT_VERSION,
    DEFAULT_OUT,
    INTERPRETATION_NOTES,
    UsageError,
    VerificationError,
)


# ---------------------------------------------------------------------------
# CLI entry point
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scripts/benchmark-vtime.py",
        description=(
            "Run the reproducible coordinated virtual-time benchmark suite, verify deterministic "
            "state digests and timestamped CAN TX/RX causal traces, and write a JSON report."
        ),
        epilog=(
            "examples:\n"
            "  scripts/benchmark-vtime.py --preset linux-gcc-release\n"
            "  scripts/benchmark-vtime.py --preset linux-gcc-debug --smoke --no-wait\n"
            "  scripts/benchmark-vtime.py --preset linux-gcc-release --cases all --control-metrics auto\n"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--preset", help="CMake preset name (uses build/<preset>)")
    parser.add_argument("--build-dir", help="CMake build directory containing tools/ and compile_commands.json")
    parser.add_argument("--launcher", help="Explicit path to vehicle_sil_launch executable")
    parser.add_argument("--bench-ecu", help="Explicit path to vehicle_sil_bench_ecu executable")
    parser.add_argument(
        "--cases",
        default="canonical",
        help="Cases to run: canonical (A/B/C), all (A/B/C/D), or comma-separated case IDs (default: canonical)",
    )
    parser.add_argument(
        "--smoke",
        action="store_true",
        help="CI determinism smoke profile (0 warmup, 2 iterations, warmup_ms=50, measure_ms=200)",
    )
    parser.add_argument("--iterations", type=int, default=None, help="Measured iterations per case (default: 5; smoke: 2)")
    parser.add_argument("--warmup", type=int, default=None, help="Warm-up iterations per case (default: 1; smoke: 0)")
    parser.add_argument("--warmup-ms", type=int, default=None, help="In-run warm-up virtual ms W (default: 200; smoke: 50)")
    parser.add_argument("--measure-ms", type=int, default=None, help="Steady-state virtual ms M (default: 20000; smoke: 200)")
    parser.add_argument(
        "--control-metrics",
        choices=("auto", "on", "off"),
        default="auto",
        help="Optional Issue 1 Control transport metrics collection (default: auto)",
    )
    parser.add_argument("--no-wait", action="store_true", help="Do not wait for busy_machine processes")
    parser.add_argument(
        "--wait-limit",
        type=float,
        default=busy_machine.DEFAULT_LIMIT_S,
        help="Maximum seconds to wait for busy_machine (default: 1200)",
    )
    parser.add_argument("--keep-work-dir", action="store_true", help="Keep temporary work directory for inspection")
    parser.add_argument(
        "--out",
        default=str(DEFAULT_OUT),
        help="Output JSON report path (default: build/logs/benchmark-vtime.json)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    verify_common.reconfigure_stdio()
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        cases = _cases.resolve_cases(args.cases)
        if args.smoke:
            warmup_iters = 0 if args.warmup is None else args.warmup
            measured_iters = 2 if args.iterations is None else args.iterations
            warmup_ms = 50 if args.warmup_ms is None else args.warmup_ms
            measure_ms = 200 if args.measure_ms is None else args.measure_ms
            profile = "smoke" if (warmup_iters, measured_iters, warmup_ms, measure_ms) == (0, 2, 50, 200) else "custom"
        else:
            warmup_iters = 1 if args.warmup is None else args.warmup
            measured_iters = 5 if args.iterations is None else args.iterations
            warmup_ms = 200 if args.warmup_ms is None else args.warmup_ms
            measure_ms = 20000 if args.measure_ms is None else args.measure_ms
            profile = "default" if (warmup_iters, measured_iters, warmup_ms, measure_ms) == (1, 5, 200, 20000) else "custom"

        if warmup_iters < 0:
            raise UsageError(f"--warmup must be >= 0 (got {warmup_iters})")
        if measured_iters < 1:
            raise UsageError(f"--iterations must be >= 1 (got {measured_iters})")
        if args.wait_limit < 0:
            raise UsageError(f"--wait-limit must be >= 0 (got {args.wait_limit})")

        _cases.validate_window_alignment(cases, warmup_ms, measure_ms)
        build_dir, launcher_path, bench_ecu_path = _runner.resolve_binaries(
            args.preset, args.build_dir, args.launcher, args.bench_ecu
        )
        version_info = _runner.probe_launcher_version(launcher_path)
        has_cm = _verification.launcher_supports_control_metrics(version_info)
        if args.control_metrics == "on" and not has_cm:
            raise UsageError(
                f"--control-metrics on requested, but {launcher_path} does not advertise "
                f"'control-metrics' feature (formats.control_metrics == 1)"
            )
    except UsageError as exc:
        print(f"benchmark-vtime: {exc}", file=sys.stderr)
        return 2

    bench_ecu_build_info = _runner.probe_bench_ecu_build_info(bench_ecu_path)
    build_prov, cache_vals = _provenance.extract_build_provenance(
        build_dir,
        bench_ecu_build_info,
        launcher_path=launcher_path,
        bench_ecu_path=bench_ecu_path,
    )
    repo_prov, deps_prov = _provenance._collect_repo_and_dependency_provenance(version_info, cache_vals)
    host_prov = _provenance._collect_host_provenance()

    out_path = Path(args.out)
    if not out_path.is_absolute():
        out_path = (Path.cwd() / out_path).resolve()

    work_root = Path(tempfile.mkdtemp(prefix="vehicle-sil-bench-"))
    try:
        case_reports: list[dict[str, Any]] = []
        for case in cases:
            tail_ms = _cases.case_tail_sim_ms(case)
            warmup_records: list[dict[str, Any]] = []
            measured_records: list[dict[str, Any]] = []
            last_summaries: dict[str, dict[str, Any]] = {}

            for w_idx in range(warmup_iters):
                rec, summaries = _runner.run_single_iteration(
                    case=case,
                    phase="warmup",
                    index=w_idx,
                    iter_dir=work_root / case.case_id / f"warmup_{w_idx}",
                    launcher_path=launcher_path,
                    bench_ecu_path=bench_ecu_path,
                    warmup_ms=warmup_ms,
                    measure_ms=measure_ms,
                    tail_ms=tail_ms,
                    control_metrics_mode=args.control_metrics,
                    launcher_has_control_metrics=has_cm,
                    wait_quiet=not args.no_wait,
                    wait_limit_s=args.wait_limit,
                )
                warmup_records.append(rec)
                last_summaries = summaries

            for m_idx in range(measured_iters):
                rec, summaries = _runner.run_single_iteration(
                    case=case,
                    phase="measured",
                    index=m_idx,
                    iter_dir=work_root / case.case_id / f"iter_{m_idx}",
                    launcher_path=launcher_path,
                    bench_ecu_path=bench_ecu_path,
                    warmup_ms=warmup_ms,
                    measure_ms=measure_ms,
                    tail_ms=tail_ms,
                    control_metrics_mode=args.control_metrics,
                    launcher_has_control_metrics=has_cm,
                    wait_quiet=not args.no_wait,
                    wait_limit_s=args.wait_limit,
                )
                measured_records.append(rec)
                last_summaries = summaries

            case_reports.append(
                _report.build_case_report(
                    case, warmup_ms, measure_ms, tail_ms, warmup_records, measured_records, last_summaries
                )
            )

        report = {
            "$schema": _report.schema_ref_for_output(out_path),
            "vehicle_sil_benchmark": BENCHMARK_FORMAT_VERSION,
            "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "execution_backend": "silkit_coordinated_multiprocess",
            "interpretation_contract": {
                "local_bench_substitutable": False,
                "process_count_equals_participant_count_assumed": False,
                "wall_cpu_handler_summable": False,
                "notes": list(INTERPRETATION_NOTES),
            },
            "provenance": {
                "repo": repo_prov,
                "build": build_prov,
                "dependencies": deps_prov,
                "host": host_prov,
            },
            "run_options": {
                "profile": profile,
                "warmup_iterations": warmup_iters,
                "measured_iterations": measured_iters,
                "control_metrics_mode": args.control_metrics,
                "busy_machine_wait": not args.no_wait,
            },
            "cases": case_reports,
        }

        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8", newline="\n")
        _report._print_summary(report, out_path)
        if args.keep_work_dir:
            print(f"  work_dir: {work_root}")
        return 0
    except VerificationError as exc:
        print(f"benchmark-vtime: FAILED: {exc}", file=sys.stderr)
        if args.keep_work_dir:
            print(f"  work_dir: {work_root}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("benchmark-vtime: interrupted", file=sys.stderr)
        return 130
    finally:
        if not args.keep_work_dir:
            shutil.rmtree(work_root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(job_summary.run(main))
