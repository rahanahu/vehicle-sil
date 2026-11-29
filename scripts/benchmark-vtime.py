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
import os
import shutil
import subprocess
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
from _benchmark_vtime import ModuleContext, bind_context  # noqa: E402
from _benchmark_vtime import cases as _cases  # noqa: E402
from _benchmark_vtime import compile_flags as _compile_flags  # noqa: E402
from _benchmark_vtime import provenance as _provenance  # noqa: E402
from _benchmark_vtime import report as _report  # noqa: E402
from _benchmark_vtime import runner as _runner  # noqa: E402
from _benchmark_vtime import verification as _verification  # noqa: E402

# Re-exported constants, dataclasses, and exceptions (bound live via _CTX for monkeypatching compatibility).
ROOT = _cases.ROOT
DEFAULT_OUT = _cases.DEFAULT_OUT
BENCHMARK_FORMAT_VERSION = _cases.BENCHMARK_FORMAT_VERSION
DECLARED_VARS_PER_ECU = _cases.DECLARED_VARS_PER_ECU
BUILTIN_PEER_VARS = _cases.BUILTIN_PEER_VARS
CAN_BASE_ID = _cases.CAN_BASE_ID
CAN_NETWORK_NAME = _cases.CAN_NETWORK_NAME
ISSUE1_UNAVAILABLE_REASONS = _cases.ISSUE1_UNAVAILABLE_REASONS
INTERPRETATION_NOTES = _cases.INTERPRETATION_NOTES
TARGET_TU_SUFFIXES = _cases.TARGET_TU_SUFFIXES
COMPILER_WRAPPERS = _cases.COMPILER_WRAPPERS
ALL_CASES = _cases.ALL_CASES
CANONICAL_CASE_IDS = _cases.CANONICAL_CASE_IDS

_COMPILER_BASENAME_RE = _compile_flags._COMPILER_BASENAME_RE
_CCACHE_VALUE_FLAGS = _compile_flags._CCACHE_VALUE_FLAGS
_GIT_DISCOVERY_ENV_VARS = _provenance._GIT_DISCOVERY_ENV_VARS
_MSYS_DRIVE_PATH_RE = _provenance._MSYS_DRIVE_PATH_RE

UsageError = _cases.UsageError
VerificationError = _cases.VerificationError
EcuSpec = _cases.EcuSpec
CaseSpec = _cases.CaseSpec
TraceEvent = _cases.TraceEvent

_CTX = ModuleContext(globals())

# Case configuration and alignment
case_alignment_ms = bind_context(_cases.case_alignment_ms, _CTX)
case_time_step_ms = bind_context(_cases.case_time_step_ms, _CTX)
case_tail_sim_ms = bind_context(_cases.case_tail_sim_ms, _CTX)
validate_window_alignment = bind_context(_cases.validate_window_alignment, _CTX)
resolve_cases = bind_context(_cases.resolve_cases, _CTX)
write_case_files = bind_context(_cases.write_case_files, _CTX)

# Compile-command tokenization and compiler flag parsing
_empty_target_flags = bind_context(_compile_flags._empty_target_flags, _CTX)
_strip_matching_quotes = bind_context(_compile_flags._strip_matching_quotes, _CTX)
_split_windows_cmd_tokens = bind_context(_compile_flags._split_windows_cmd_tokens, _CTX)
_split_cmd_tokens = bind_context(_compile_flags._split_cmd_tokens, _CTX)
_validate_posix_shell_command = bind_context(_compile_flags._validate_posix_shell_command, _CTX)
_split_cc_command = bind_context(_compile_flags._split_cc_command, _CTX)
_is_existing_dir = bind_context(_compile_flags._is_existing_dir, _CTX)
_resolve_path_in_dir = bind_context(_compile_flags._resolve_path_in_dir, _CTX)
_validate_entry_dir = bind_context(_compile_flags._validate_entry_dir, _CTX)
_read_response_file_text = bind_context(_compile_flags._read_response_file_text, _CTX)
_uses_windows_rsp_quoting = bind_context(_compile_flags._uses_windows_rsp_quoting, _CTX)
_is_literal_at_argument = bind_context(_compile_flags._is_literal_at_argument, _CTX)
_expand_response_files = bind_context(_compile_flags._expand_response_files, _CTX)
parse_flag_tokens = bind_context(_compile_flags.parse_flag_tokens, _CTX)
_is_plausible_compiler_token = bind_context(_compile_flags._is_plausible_compiler_token, _CTX)
_resolve_compiler_path = bind_context(_compile_flags._resolve_compiler_path, _CTX)
_compiler_identity_key = bind_context(_compile_flags._compiler_identity_key, _CTX)
_parse_env_args = bind_context(_compile_flags._parse_env_args, _CTX)
_parse_cmake_env_args = bind_context(_compile_flags._parse_cmake_env_args, _CTX)
_resolve_compiler_invocation = bind_context(_compile_flags._resolve_compiler_invocation, _CTX)
_compiler_banner = bind_context(_compile_flags._compiler_banner, _CTX)
_read_cmake_cxx_compiler_info = bind_context(_compile_flags._read_cmake_cxx_compiler_info, _CTX)

# Build, repo, dependency, and host provenance
parse_cmake_cache = bind_context(_provenance.parse_cmake_cache, _CTX)
_cache_bool = bind_context(_provenance._cache_bool, _CTX)
_is_path_within = bind_context(_provenance._is_path_within, _CTX)
_compute_flags_warning = bind_context(_provenance._compute_flags_warning, _CTX)
extract_build_provenance = bind_context(_provenance.extract_build_provenance, _CTX)
_sanitized_git_env = bind_context(_provenance._sanitized_git_env, _CTX)
_git_output = bind_context(_provenance._git_output, _CTX)
_msys_to_windows_path = bind_context(_provenance._msys_to_windows_path, _CTX)
_cygpath_to_windows = bind_context(_provenance._cygpath_to_windows, _CTX)
_normalize_git_path = bind_context(_provenance._normalize_git_path, _CTX)
_path_compare_key = bind_context(_provenance._path_compare_key, _CTX)
_same_path = bind_context(_provenance._same_path, _CTX)
_resolved_git_path = bind_context(_provenance._resolved_git_path, _CTX)
_resolved_git_dir = bind_context(_provenance._resolved_git_dir, _CTX)
_resolved_git_common_dir = bind_context(_provenance._resolved_git_common_dir, _CTX)
_collect_repo_and_dependency_provenance = bind_context(_provenance._collect_repo_and_dependency_provenance, _CTX)
_collect_host_provenance = bind_context(_provenance._collect_host_provenance, _CTX)
_os_load1 = bind_context(_provenance._os_load1, _CTX)

# Trace, control metrics, and launcher report verification
parse_comm_tsv = bind_context(_verification.parse_comm_tsv, _CTX)
_require_int = bind_context(_verification._require_int, _CTX)
_payload_u64_le = bind_context(_verification._payload_u64_le, _CTX)
verify_iteration_traces = bind_context(_verification.verify_iteration_traces, _CTX)
parse_and_validate_control_metrics = bind_context(_verification.parse_and_validate_control_metrics, _CTX)
launcher_supports_control_metrics = bind_context(_verification.launcher_supports_control_metrics, _CTX)
validate_launcher_report = bind_context(_verification.validate_launcher_report, _CTX)

# Binary discovery, process execution, and single-iteration runner
_exe_name = bind_context(_runner._exe_name, _CTX)
resolve_binaries = bind_context(_runner.resolve_binaries, _CTX)
probe_launcher_version = bind_context(_runner.probe_launcher_version, _CTX)
probe_bench_ecu_build_info = bind_context(_runner.probe_bench_ecu_build_info, _CTX)
_popen_group_kwargs = bind_context(_runner._popen_group_kwargs, _CTX)
run_launcher_with_rusage = bind_context(_runner.run_launcher_with_rusage, _CTX)
run_single_iteration = bind_context(_runner.run_single_iteration, _CTX)

# Summary statistics and report assembly
_percentile = bind_context(_report._percentile, _CTX)
summarize_triple = bind_context(_report.summarize_triple, _CTX)
summarize_with_iqr = bind_context(_report.summarize_with_iqr, _CTX)
summarize_optional_cpu = bind_context(_report.summarize_optional_cpu, _CTX)
summarize_control_metrics = bind_context(_report.summarize_control_metrics, _CTX)
build_case_report = bind_context(_report.build_case_report, _CTX)
_print_summary = bind_context(_report._print_summary, _CTX)
schema_ref_for_output = bind_context(_report.schema_ref_for_output, _CTX)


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
        cases = resolve_cases(args.cases)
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

        validate_window_alignment(cases, warmup_ms, measure_ms)
        build_dir, launcher_path, bench_ecu_path = resolve_binaries(
            args.preset, args.build_dir, args.launcher, args.bench_ecu
        )
        version_info = probe_launcher_version(launcher_path)
        has_cm = launcher_supports_control_metrics(version_info)
        if args.control_metrics == "on" and not has_cm:
            raise UsageError(
                f"--control-metrics on requested, but {launcher_path} does not advertise "
                f"'control-metrics' feature (formats.control_metrics == 1)"
            )
    except UsageError as exc:
        print(f"benchmark-vtime: {exc}", file=sys.stderr)
        return 2

    bench_ecu_build_info = probe_bench_ecu_build_info(bench_ecu_path)
    build_prov, cache_vals = extract_build_provenance(
        build_dir,
        bench_ecu_build_info,
        launcher_path=launcher_path,
        bench_ecu_path=bench_ecu_path,
    )
    repo_prov, deps_prov = _collect_repo_and_dependency_provenance(version_info, cache_vals)
    host_prov = _collect_host_provenance()

    out_path = Path(args.out)
    if not out_path.is_absolute():
        out_path = (Path.cwd() / out_path).resolve()

    work_root = Path(tempfile.mkdtemp(prefix="vehicle-sil-bench-"))
    try:
        case_reports: list[dict[str, Any]] = []
        for case in cases:
            tail_ms = case_tail_sim_ms(case)
            warmup_records: list[dict[str, Any]] = []
            measured_records: list[dict[str, Any]] = []
            last_summaries: dict[str, dict[str, Any]] = {}

            for w_idx in range(warmup_iters):
                rec, summaries = run_single_iteration(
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
                rec, summaries = run_single_iteration(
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
                build_case_report(
                    case, warmup_ms, measure_ms, tail_ms, warmup_records, measured_records, last_summaries
                )
            )

        report = {
            "$schema": schema_ref_for_output(out_path),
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
        _print_summary(report, out_path)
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
