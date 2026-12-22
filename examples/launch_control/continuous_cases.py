# SPDX-License-Identifier: MIT
"""Run a planned list of named scenario cases sequentially in one resident `Serve` launcher.

Standard-library and offline `vehicle_sil_control` only (`python3 -S` safe, zero gRPC imports):

    PYTHONPATH=python python3 -S examples/launch_control/continuous_cases.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        build/<preset>/examples/ecu_main/simulation.yaml \\
        --scenario build/<preset>/examples/ecu_main/scenarios/throttle_cases.yaml \\
        --case 無負荷 --case 定格 --case 上限直前 \\
        --record Engine.engine.throttle --record Engine.engine.speed \\
        --require-var Engine.engine.speed --check-at-ms 200 \\
        --out batch-001

Single failed-case rerun (new `--out` directory; original results and recordings stay untouched):

    PYTHONPATH=python python3 -S examples/launch_control/continuous_cases.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        build/<preset>/examples/ecu_main/simulation.yaml \\
        --scenario cases.yaml --case case-020 --out replay-case-020

Exit codes:
  0  Planned cases were non-empty, all planned cases ran, every required observation and
     cleanup/readiness check succeeded, and every case was PASS.
  1  Any case was FAIL, ERROR, or INCONCLUSIVE; planned cases were empty; any case was
     unstarted; cleanup/readiness was unconfirmed; or the launcher exited non-zero.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
from typing import Any, Sequence

_HERE = pathlib.Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from _observation_checks import (  # noqa: E402
    confirm_run_reusable,
    derive_required_variables,
    parse_expectation,
    parse_min_samples,
    verify_timeline_observations,
)
from vehicle_sil_control import Serve, ServeError, TimelineError  # noqa: E402

_UNSAFE_PATH_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def _write_json_atomic(path: pathlib.Path, payload: Any) -> None:
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _timeline_path_for_case(
    out_dir: pathlib.Path,
    index: int,
    case_name: str,
    used_names: set[str],
) -> pathlib.Path:
    cleaned = _UNSAFE_PATH_CHARS.sub("_", case_name).strip(". ")
    if not cleaned or cleaned in (".", ".."):
        cleaned = f"case-{index + 1:03d}"
    stem = cleaned
    if stem in used_names:
        stem = f"{index + 1:03d}-{cleaned}"
    while stem in used_names:
        stem = f"{stem}_dup"
    used_names.add(stem)
    return out_dir / f"{stem}.timeline.json"


def _load_cases_file(path: pathlib.Path) -> list[str]:
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return []
    if text.startswith("["):
        parsed = json.loads(text)
        if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
            raise ValueError(f"--cases-file JSON must be a list of case-name strings: {path}")
        return list(parsed)
    return [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]


def _build_summary(
    *,
    planned_cases: Sequence[str],
    rows: Sequence[dict[str, Any]],
    fail_fast: bool,
    out_dir: pathlib.Path,
    variant: str | None,
    scenario: str,
    interrupted: bool = False,
    launcher_returncode: int | None = None,
    fatal_error: str | None = None,
) -> dict[str, Any]:
    counts = {"PASS": 0, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 0}
    for row in rows:
        st = row.get("status")
        if st in counts:
            counts[st] += 1
        else:
            counts["ERROR"] += 1
    planned = len(planned_cases)
    executed = len(rows)
    unstarted = max(0, planned - executed)
    overall = (
        planned > 0
        and executed == planned
        and unstarted == 0
        and not interrupted
        and fatal_error is None
        and (launcher_returncode is None or launcher_returncode == 0)
        and all(row.get("status") == "PASS" and row.get("reap_confirmed") is True for row in rows)
    )
    return {
        "overall": overall,
        "planned": planned,
        "executed": executed,
        "unstarted": unstarted,
        "counts": counts,
        "fail_fast": fail_fast,
        "interrupted": interrupted,
        "launcher_returncode": launcher_returncode,
        "fatal_error": fatal_error,
        "variant": variant,
        "scenario": scenario,
        "out": str(out_dir),
        "cases": list(rows),
    }


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run named scenario cases sequentially in one resident Serve launcher."
    )
    parser.add_argument("--launch", required=True, help="path to the vehicle_sil_launch executable")
    parser.add_argument("config", help="path to simulation.yaml")
    parser.add_argument("--scenario", required=True, help="scenario YAML file containing the cases")
    parser.add_argument("--out", required=True, help="brand-new output directory (must not exist)")
    parser.add_argument(
        "--case",
        action="append",
        default=[],
        help="case name to run (repeatable; preserves order)",
    )
    parser.add_argument(
        "--cases-file",
        default=None,
        help="optional file listing case names (JSON array of strings or one name per line)",
    )
    parser.add_argument("--variant", default=None, help="optional simulation variant name")
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        default=False,
        help="stop immediately after the first non-PASS case",
    )
    parser.add_argument(
        "--record",
        action="append",
        default=[],
        help="variable name to record in each run's timeline (repeatable)",
    )
    parser.add_argument(
        "--require-var",
        action="append",
        default=[],
        help="required sampled variable verified before PASS (repeatable)",
    )
    parser.add_argument(
        "--require-active-var",
        action="append",
        default=[],
        help="variable requiring availability_at == 'active' before PASS (repeatable)",
    )
    parser.add_argument(
        "--check-at-ms",
        action="append",
        type=float,
        default=[],
        help="virtual timestamp in ms for required observation checks (repeatable)",
    )
    parser.add_argument("--from-ms", type=float, default=None, help="required observation window start (ms)")
    parser.add_argument("--to-ms", type=float, default=None, help="required observation window end (ms)")
    parser.add_argument(
        "--min-samples",
        action="append",
        default=[],
        help="pre-declared minimum whole-run sample count as VAR=N (repeatable)",
    )
    parser.add_argument(
        "--expect",
        action="append",
        default=[],
        help="value/tolerance expectation checked before PASS (e.g. Engine.engine.speed>=1200; repeatable)",
    )
    parser.add_argument("--stop-at-ms", type=int, default=None, help="optional stop_at_ms per run")
    parser.add_argument("--speed", default=None, help="optional speed policy (e.g. 'max' or float)")
    parser.add_argument("--cwd", default=None, help="optional working directory for vehicle_sil_launch")
    parser.add_argument("--run-timeout", type=float, default=120.0, help="per-run wait timeout in seconds")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)

    try:
        planned_cases = list(args.case)
        if args.cases_file is not None:
            planned_cases.extend(_load_cases_file(pathlib.Path(args.cases_file)))
        min_samples: dict[str, int] = {}
        for spec in args.min_samples:
            var, count = parse_min_samples(spec)
            min_samples[var] = count
        expectations = [parse_expectation(spec) for spec in args.expect]
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    effective_required = derive_required_variables(
        args.require_var,
        require_active=args.require_active_var,
        min_samples=min_samples,
        expectations=expectations,
    )
    has_time_obs_flags = bool(args.check_at_ms or args.from_ms is not None or args.to_ms is not None)
    if has_time_obs_flags and not effective_required:
        print(
            "error: --check-at-ms / --from-ms / --to-ms require at least one observation variable "
            "(--require-var, --require-active-var, --min-samples, or --expect)",
            file=sys.stderr,
        )
        return 1

    out_dir = pathlib.Path(args.out)
    try:
        out_dir.mkdir(parents=True, exist_ok=False)
    except OSError as exc:
        print(f"error: could not create fresh output directory {out_dir}: {exc}", file=sys.stderr)
        return 1

    results_path = out_dir / "results.json"
    rows: list[dict[str, Any]] = []

    if not planned_cases:
        summary = _build_summary(
            planned_cases=planned_cases,
            rows=rows,
            fail_fast=args.fail_fast,
            out_dir=out_dir,
            variant=args.variant,
            scenario=args.scenario,
            fatal_error="no cases planned (planned count is 0)",
        )
        _write_json_atomic(results_path, summary)
        print("FAIL planned=0 executed=0 unstarted=0 (no cases planned)", file=sys.stderr)
        return 1

    need_obs_check = bool(effective_required)
    record_vars = list(dict.fromkeys(args.record))
    speed_arg: Any = args.speed
    if isinstance(speed_arg, str) and speed_arg != "max":
        try:
            speed_arg = float(speed_arg)
        except ValueError:
            pass

    used_names: set[str] = set()
    interrupted = False
    fatal_error: str | None = None
    launcher_returncode: int | None = None

    try:
        with Serve(args.launch, args.config, cwd=args.cwd) as runner:
            for idx, case_name in enumerate(planned_cases):
                timeline_path = _timeline_path_for_case(out_dir, idx, case_name, used_names)
                row: dict[str, Any] = {
                    "case": case_name,
                    "variant": args.variant,
                    "scenario": args.scenario,
                    "run": None,
                    "status": "ERROR",
                    "reap_confirmed": False,
                    "reusable": False,
                    "launcher_result": None,
                    "timeline": str(timeline_path),
                    "error": None,
                }
                rows.append(row)
                reusable = False
                try:
                    start_kwargs: dict[str, Any] = {
                        "scenario": args.scenario,
                        "case": case_name,
                        "timeline": timeline_path,
                    }
                    if args.variant is not None:
                        start_kwargs["variant"] = args.variant
                    if record_vars:
                        start_kwargs["record"] = record_vars
                    if args.stop_at_ms is not None:
                        start_kwargs["stop_at_ms"] = args.stop_at_ms
                    if speed_arg is not None:
                        start_kwargs["speed"] = speed_arg

                    with runner.start(**start_kwargs) as run:
                        row["run"] = run.id
                        result = run.wait(timeout=args.run_timeout)
                        row["launcher_result"] = result.get("result")

                        reusable, cleanup_issues = confirm_run_reusable(run, result)
                        row["reusable"] = reusable
                        row["reap_confirmed"] = result.get("reap_unconfirmed") is not True and reusable

                        tl = run.timeline()
                        try:
                            provisional = {"passed": "PASS", "failed": "FAIL"}.get(
                                result.get("result"), "ERROR"
                            )
                            if provisional == "PASS" and result.get("ok") is not True:
                                provisional = "ERROR"

                            if need_obs_check:
                                obs = verify_timeline_observations(
                                    tl,
                                    effective_required,
                                    check_at_ms=args.check_at_ms if args.check_at_ms else None,
                                    from_ms=args.from_ms,
                                    to_ms=args.to_ms,
                                    require_active=args.require_active_var,
                                    min_samples=min_samples or None,
                                    expectations=expectations,
                                )
                                row["observations"] = obs
                                if provisional == "PASS":
                                    provisional = obs["status"]
                        finally:
                            tl.close()

                        if not reusable:
                            row["status"] = "ERROR"
                            row["error"] = "; ".join(cleanup_issues)
                        else:
                            row["status"] = provisional
                            if provisional == "INCONCLUSIVE":
                                row["error"] = "; ".join(row.get("observations", {}).get("missing_issues", []))
                            elif provisional == "FAIL" and row["launcher_result"] == "passed":
                                row["error"] = "; ".join(row.get("observations", {}).get("value_failures", []))
                except KeyboardInterrupt:
                    interrupted = True
                    row["status"] = "ERROR"
                    row["error"] = "interrupted by KeyboardInterrupt"
                    reusable = False
                    summary = _build_summary(
                        planned_cases=planned_cases,
                        rows=rows,
                        fail_fast=args.fail_fast,
                        out_dir=out_dir,
                        variant=args.variant,
                        scenario=args.scenario,
                        interrupted=True,
                    )
                    _write_json_atomic(results_path, summary)
                    break
                except (ServeError, TimelineError, OSError, ValueError, RuntimeError) as exc:
                    row["status"] = "ERROR"
                    row["error"] = str(exc)
                    row["reusable"] = False
                    reusable = False

                summary = _build_summary(
                    planned_cases=planned_cases,
                    rows=rows,
                    fail_fast=args.fail_fast,
                    out_dir=out_dir,
                    variant=args.variant,
                    scenario=args.scenario,
                    interrupted=interrupted,
                )
                _write_json_atomic(results_path, summary)

                # Stop immediately if cleanup/readiness is unconfirmed, an ERROR occurred,
                # or fail-fast is active on any non-PASS result.
                if (
                    interrupted
                    or not reusable
                    or row["status"] == "ERROR"
                    or (args.fail_fast and row["status"] != "PASS")
                ):
                    break
        launcher_returncode = runner.returncode
    except KeyboardInterrupt:
        interrupted = True
    except (ServeError, OSError, ValueError, RuntimeError) as exc:
        fatal_error = str(exc)

    final_summary = _build_summary(
        planned_cases=planned_cases,
        rows=rows,
        fail_fast=args.fail_fast,
        out_dir=out_dir,
        variant=args.variant,
        scenario=args.scenario,
        interrupted=interrupted,
        launcher_returncode=launcher_returncode,
        fatal_error=fatal_error,
    )
    _write_json_atomic(results_path, final_summary)

    counts = final_summary["counts"]
    status_label = "PASS" if final_summary["overall"] else "FAIL"
    print(
        f"{status_label} planned={final_summary['planned']} executed={final_summary['executed']} "
        f"unstarted={final_summary['unstarted']} "
        f"PASS={counts['PASS']} FAIL={counts['FAIL']} ERROR={counts['ERROR']} "
        f"INCONCLUSIVE={counts['INCONCLUSIVE']}"
    )
    if fatal_error is not None:
        print(f"error: {fatal_error}", file=sys.stderr)
    return 0 if final_summary["overall"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
