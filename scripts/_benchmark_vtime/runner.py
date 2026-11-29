# SPDX-License-Identifier: MIT
"""Binary discovery, subprocess reaping with cross-platform process CPU, and iteration execution."""

from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path
from typing import Any

from . import ModuleContext, default_runtime
from .cases import CaseSpec, TraceEvent, UsageError, VerificationError


def _exe_name(stem: str, *, ctx: ModuleContext | None = None) -> str:
    rt = ctx or default_runtime()
    return f"{stem}.exe" if rt.os.name == "nt" else stem


def resolve_binaries(
    preset: str | None,
    build_dir_arg: str | None,
    launcher_arg: str | None,
    bench_ecu_arg: str | None,
    *,
    ctx: ModuleContext | None = None,
) -> tuple[Path | None, Path, Path]:
    rt = ctx or default_runtime()
    if preset and build_dir_arg:
        raise UsageError("give either --preset or --build-dir, not both")
    build_dir: Path | None = None
    if preset:
        build_dir = rt.ROOT / "build" / preset
    elif build_dir_arg:
        build_dir = rt.Path(build_dir_arg)
        if not build_dir.is_absolute():
            build_dir = (rt.Path.cwd() / build_dir).resolve()
    elif not (launcher_arg and bench_ecu_arg):
        default_preset = "windows-mingw-release" if rt.os.name == "nt" else "linux-gcc-release"
        build_dir = rt.ROOT / "build" / default_preset

    launcher_path = (
        rt.Path(launcher_arg).resolve()
        if launcher_arg
        else (build_dir / "tools" / "launch" / rt._exe_name("vehicle_sil_launch"))  # type: ignore[operator]
    )
    bench_ecu_path = (
        rt.Path(bench_ecu_arg).resolve()
        if bench_ecu_arg
        else (build_dir / "tools" / "bench_ecu" / rt._exe_name("vehicle_sil_bench_ecu"))  # type: ignore[operator]
    )

    if not launcher_path.is_file():
        raise UsageError(
            f"vehicle_sil_launch not found at {launcher_path}; build it with "
            f"`cmake --build <build-dir> --target vehicle_sil_launch vehicle_sil_bench_ecu`"
        )
    if not bench_ecu_path.is_file():
        raise UsageError(
            f"vehicle_sil_bench_ecu not found at {bench_ecu_path}; build it with "
            f"`cmake --build <build-dir> --target vehicle_sil_launch vehicle_sil_bench_ecu` "
            f"(with VEHICLE_SIL_BUILD_BENCHMARKS=ON)"
        )
    return build_dir, launcher_path, bench_ecu_path


def probe_launcher_version(launcher_path: Path, *, ctx: ModuleContext | None = None) -> dict[str, Any]:
    rt = ctx or default_runtime()
    try:
        proc = rt.subprocess.run(
            [str(launcher_path), "version", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise UsageError(f"failed to run {launcher_path} version --json: {exc}") from exc
    if proc.returncode != 0:
        raise UsageError(f"{launcher_path} version --json failed (exit {proc.returncode}): {proc.stderr.strip()}")
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise UsageError(f"invalid JSON from {launcher_path} version --json: {exc}") from exc
    if not isinstance(data, dict):
        raise UsageError(f"unexpected JSON root from {launcher_path} version --json")
    return data


def probe_bench_ecu_build_info(bench_ecu_path: Path, *, ctx: ModuleContext | None = None) -> dict[str, Any] | None:
    rt = ctx or default_runtime()
    try:
        proc = rt.subprocess.run(
            [str(bench_ecu_path), "--bench-build-info"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=15,
        )
        if proc.returncode == 0:
            data = json.loads(proc.stdout)
            if isinstance(data, dict):
                return data
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        pass
    return None


def _popen_group_kwargs(*, ctx: ModuleContext | None = None) -> dict[str, Any]:
    rt = ctx or default_runtime()
    if rt.os.name == "nt" and not hasattr(rt.subprocess, "CREATE_NEW_PROCESS_GROUP"):
        return {}
    return rt.verify_common.process_group_kwargs()


def run_launcher_with_rusage(
    cmd: list[str],
    cwd: Path,
    stdout_path: Path,
    stderr_path: Path,
    *,
    ctx: ModuleContext | None = None,
) -> tuple[int, float, dict[str, Any]]:
    """Run vehicle_sil_launch, redirecting output to files and reaping directly with os.wait4 on POSIX.

    Returns (returncode, total_process_wall_ms, launcher_tree_total_dict).
    Never substitutes 0 when os.wait4 is unavailable (e.g. Windows): returns status="unavailable" and nulls.
    """
    rt = ctx or default_runtime()
    with (
        open(stdout_path, "wb") as out_f,
        open(stderr_path, "wb") as err_f,
    ):
        t0 = time.monotonic_ns()
        proc = rt.subprocess.Popen(
            cmd,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=out_f,
            stderr=err_f,
            **rt._popen_group_kwargs(),
        )
        try:
            if rt.os.name != "nt" and hasattr(rt.os, "wait4"):
                try:
                    _, status, ru = rt.os.wait4(proc.pid, 0)
                    wall_ms = (time.monotonic_ns() - t0) / 1e6
                    returncode = rt.os.waitstatus_to_exitcode(status)
                    proc.returncode = returncode
                    user_ms = round(max(0.0, float(ru.ru_utime) * 1000.0), 3)
                    sys_ms = round(max(0.0, float(ru.ru_stime) * 1000.0), 3)
                    total_ms = round(user_ms + sys_ms, 3)
                    raw_rss = int(ru.ru_maxrss)
                    max_rss_kb = raw_rss // 1024 if rt.sys.platform == "darwin" else raw_rss
                    tree_cpu: dict[str, Any] = {
                        "status": "available",
                        "reason": None,
                        "interval": "full_process_lifetime",
                        "includes_non_steady_state": True,
                        "target_processes": ["vehicle_sil_launch", "<reaped_children>"],
                        "user_ms": user_ms,
                        "sys_ms": sys_ms,
                        "total_ms": total_ms,
                        "max_rss_kb": max(0, max_rss_kb),
                    }
                    return returncode, wall_ms, tree_cpu
                except OSError as exc:
                    returncode = proc.wait()
                    wall_ms = (time.monotonic_ns() - t0) / 1e6
                    tree_cpu = {
                        "status": "unavailable",
                        "reason": f"os.wait4 failed: {exc}",
                        "interval": "full_process_lifetime",
                        "includes_non_steady_state": True,
                        "target_processes": ["vehicle_sil_launch", "<reaped_children>"],
                        "user_ms": None,
                        "sys_ms": None,
                        "total_ms": None,
                        "max_rss_kb": None,
                    }
                    return returncode, wall_ms, tree_cpu
            else:
                returncode = proc.wait()
                wall_ms = (time.monotonic_ns() - t0) / 1e6
                tree_cpu = {
                    "status": "unavailable",
                    "reason": "os.wait4 not available on this platform",
                    "interval": "full_process_lifetime",
                    "includes_non_steady_state": True,
                    "target_processes": ["vehicle_sil_launch", "<reaped_children>"],
                    "user_ms": None,
                    "sys_ms": None,
                    "total_ms": None,
                    "max_rss_kb": None,
                }
                return returncode, wall_ms, tree_cpu
        except BaseException:
            rt.verify_common.stop_group(proc)
            raise


def run_single_iteration(
    *,
    case: CaseSpec,
    phase: str,
    index: int,
    iter_dir: Path,
    launcher_path: Path,
    bench_ecu_path: Path,
    warmup_ms: int,
    measure_ms: int,
    tail_ms: int,
    control_metrics_mode: str,
    launcher_has_control_metrics: bool,
    wait_quiet: bool,
    wait_limit_s: float,
    ctx: ModuleContext | None = None,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    rt = ctx or default_runtime()
    iter_dir.mkdir(parents=True, exist_ok=True)
    ecu_out_dir = iter_dir / "ecu_out"
    ecu_out_dir.mkdir(parents=True, exist_ok=True)

    stop_at_ms = warmup_ms + measure_ms + tail_ms
    expected_time_step_ms = rt.case_time_step_ms(case)
    sim_path, scenario_path = rt.write_case_files(
        iter_dir, case, bench_ecu_path, warmup_ms, measure_ms, tail_ms, ecu_out_dir
    )

    launcher_stop_at_ms = stop_at_ms + 10 if scenario_path is not None else stop_at_ms
    cmd = [
        str(launcher_path),
        "run",
        "--json",
        "--speed", "max",
        "--stop-at-ms", str(launcher_stop_at_ms),
    ]
    if scenario_path is not None:
        cmd += ["--scenario", str(scenario_path)]

    cm_path: Path | None = None
    if control_metrics_mode == "on" or (control_metrics_mode == "auto" and launcher_has_control_metrics):
        cm_path = iter_dir / "control-metrics.json"
        cmd += ["--control-metrics", str(cm_path)]
    cmd.append(str(sim_path))

    waited_s = 0.0
    if wait_quiet:
        t_wait = time.monotonic()
        rt.busy_machine.wait_until_quiet("benchmark-vtime", limit_s=wait_limit_s)
        waited_s = round(time.monotonic() - t_wait, 3)

    others_before = rt.busy_machine.busy_processes()
    load1_before = rt._os_load1()

    stdout_path = iter_dir / "launcher.stdout.json"
    stderr_path = iter_dir / "launcher.stderr.log"
    rc, total_process_wall_ms, launcher_tree_cpu = rt.run_launcher_with_rusage(cmd, iter_dir, stdout_path, stderr_path)

    others_after = rt.busy_machine.busy_processes()
    load1_after = rt._os_load1()

    if rc != 0:
        stderr_tail = stderr_path.read_text(encoding="utf-8", errors="replace")[-1500:]
        stdout_tail = stdout_path.read_text(encoding="utf-8", errors="replace")[-1500:]
        raise VerificationError(
            f"{case.case_id} ({phase} #{index}): vehicle_sil_launch exited with {rc}\n"
            f"stdout: {stdout_tail}\nstderr: {stderr_tail}"
        )

    try:
        run_report = json.loads(stdout_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise VerificationError(f"{case.case_id} ({phase} #{index}): invalid launcher JSON output: {exc}") from exc

    launcher_run_wall_ms, paused_ms = rt.validate_launcher_report(
        case, run_report, stop_at_ms, expected_time_step_ms
    )

    ecu_summaries: dict[str, dict[str, Any]] = {}
    ecu_traces: dict[str, list[TraceEvent]] = {}
    for ecu in case.ecus:
        sum_path = ecu_out_dir / f"ecu_{ecu.name}.summary.json"
        if not sum_path.is_file():
            raise VerificationError(f"{case.case_id}/{ecu.name}: missing summary file {sum_path}")
        try:
            parsed_summary = json.loads(sum_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise VerificationError(f"{case.case_id}/{ecu.name}: invalid summary JSON {sum_path}: {exc}") from exc
        if not isinstance(parsed_summary, dict):
            raise VerificationError(f"{case.case_id}/{ecu.name}: summary JSON {sum_path} must be an object")
        ecu_summaries[ecu.name] = parsed_summary
        ecu_traces[ecu.name] = rt.parse_comm_tsv(ecu_out_dir / f"ecu_{ecu.name}.comm.tsv")

    trace_result = rt.verify_iteration_traces(case, warmup_ms, measure_ms, ecu_summaries, ecu_traces)

    # Cross-ECU steady-state wall time: max(t_end_i) - min(t_start_i).
    starts = [int(ecu_summaries[e.name]["steady_start_ns"]) for e in case.ecus]
    ends = [int(ecu_summaries[e.name]["steady_end_ns"]) for e in case.ecus]
    wall_ns = max(ends) - min(starts)
    if wall_ns <= 0:
        raise VerificationError(f"{case.case_id}: non-positive steady-state wall_ns={wall_ns}")
    window_skew_ns = (max(starts) - min(starts)) + (max(ends) - min(ends))
    wall_ms = round(wall_ns / 1e6, 3)
    vt_ratio = round((measure_ms * 1e6) / wall_ns, 3)

    # ECU steady-state CPU aggregation.
    per_process_cpu: list[dict[str, Any]] = []
    for ecu in case.ecus:
        c = ecu_summaries[ecu.name].get("cpu", {})
        if c.get("status") == "available":
            per_process_cpu.append({
                "name": ecu.name,
                "status": "available",
                "reason": None,
                "user_ms": round(float(c["user_ms"]), 3),
                "sys_ms": round(float(c["sys_ms"]), 3),
                "total_ms": round(float(c["total_ms"]), 3),
            })
        else:
            per_process_cpu.append({
                "name": ecu.name,
                "status": "unavailable",
                "reason": str(c.get("reason") or "ECU CPU unavailable"),
                "user_ms": None,
                "sys_ms": None,
                "total_ms": None,
            })

    if all(p["status"] == "available" for p in per_process_cpu):
        ecu_user = round(sum(float(p["user_ms"]) for p in per_process_cpu), 3)
        ecu_sys = round(sum(float(p["sys_ms"]) for p in per_process_cpu), 3)
        ecu_total = round(ecu_user + ecu_sys, 3)
        ecu_cpu_block: dict[str, Any] = {
            "status": "available",
            "reason": None,
            "interval": "steady_state_window",
            "window_sim_ms": [warmup_ms, warmup_ms + measure_ms],
            "target_processes": [e.name for e in case.ecus],
            "excludes": ["vehicle_sil_launch"],
            "user_ms": ecu_user,
            "sys_ms": ecu_sys,
            "total_ms": ecu_total,
            "per_process": per_process_cpu,
        }
    else:
        first_reason = next(p["reason"] for p in per_process_cpu if p["status"] != "available")
        ecu_cpu_block = {
            "status": "unavailable",
            "reason": first_reason,
            "interval": "steady_state_window",
            "window_sim_ms": [warmup_ms, warmup_ms + measure_ms],
            "target_processes": [e.name for e in case.ecus],
            "excludes": ["vehicle_sil_launch"],
            "user_ms": None,
            "sys_ms": None,
            "total_ms": None,
            "per_process": per_process_cpu,
        }

    # Optional Control transport metrics.
    if control_metrics_mode == "off":
        cm_record: dict[str, Any] = {
            "status": "not_requested",
            "unavailable_reason": None,
            "source": None,
            "counters": None,
        }
    elif cm_path is None:
        cm_record = {
            "status": "unavailable",
            "unavailable_reason": "launcher_feature_unsupported",
            "source": None,
            "counters": None,
        }
    else:
        cm_record = rt.parse_and_validate_control_metrics(
            cm_path, require_available=(control_metrics_mode == "on")
        )

    ecu_steps_by_p = {e.name: int(ecu_summaries[e.name]["window_steps"]) for e in case.ecus}
    total_wall_rounded = round(total_process_wall_ms, 3)
    launcher_wall_rounded = round(float(launcher_run_wall_ms), 3)
    setup_shutdown_ms = round(max(0.0, total_wall_rounded - launcher_wall_rounded), 3)

    record = {
        "index": index,
        "phase": phase,
        "steady_state": {
            "wall_ns": wall_ns,
            "wall_ms": wall_ms,
            "window_skew_ns": window_skew_ns,
            "virtual_to_realtime_ratio": vt_ratio,
            "completed_steps": {
                "controller_window_steps": measure_ms // expected_time_step_ms,
                "ecu_window_steps_total": sum(ecu_steps_by_p.values()),
                "ecu_window_steps_by_participant": ecu_steps_by_p,
            },
            "app_messages": {
                "tx_in_window": trace_result["tx_in_window"],
                "rx_in_window": trace_result["rx_in_window"],
                "tx_total": trace_result["tx_total"],
                "rx_total": trace_result["rx_total"],
                "tx_dropped": 0,
                "rx_dropped": 0,
            },
        },
        "non_steady_state": {
            "total_process_wall_ms": total_wall_rounded,
            "launcher_run_wall_ms": launcher_wall_rounded,
            "setup_and_shutdown_wall_ms": setup_shutdown_ms,
            "paused_ms": paused_ms,
        },
        "process_cpu": {
            "ecu_steady_state": ecu_cpu_block,
            "launcher_tree_total": launcher_tree_cpu,
        },
        "control_transport_metrics": cm_record,
        "determinism": {
            "verified": True,
            "output_sha256": trace_result["output_sha256"],
            "comm_trace_sha256": trace_result["comm_trace_sha256"],
            "comm_events_verified": trace_result["comm_events_verified"],
        },
        "environment_noise": {
            "waited_s": waited_s,
            "others_before": others_before,
            "others_after": others_after,
            "load1_before": load1_before,
            "load1_after": load1_after,
        },
    }
    return record, ecu_summaries


__all__ = [
    "_exe_name",
    "_popen_group_kwargs",
    "probe_bench_ecu_build_info",
    "probe_launcher_version",
    "resolve_binaries",
    "run_launcher_with_rusage",
    "run_single_iteration",
]
