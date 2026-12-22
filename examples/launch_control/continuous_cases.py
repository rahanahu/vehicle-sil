# SPDX-License-Identifier: MIT
"""Run named scenario cases sequentially in one resident `Serve` launcher (`python3 -S` safe).

    PYTHONPATH=python python3 -S examples/launch_control/continuous_cases.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        build/<preset>/examples/ecu_main/simulation.yaml \\
        --scenario build/<preset>/examples/ecu_main/scenarios/throttle_cases.yaml \\
        --case 無負荷 --case 定格 --case 上限直前 \\
        --record Engine.engine.throttle --record Engine.engine.speed \\
        --require-var Engine.engine.speed --check-at-ms 200 --out batch-001

Exit codes:
  0  Planned cases non-empty, all executed, cleanup/readiness & required checks confirmed, all PASS,
     and resident launcher exited cleanly (returncode == 0).
  1  Any FAIL/ERROR/INCONCLUSIVE, empty plan, unstarted cases, unconfirmed cleanup, or non-zero launcher exit.

Note: `--check-at-ms` evaluates Timeline zero-order-hold (held) values up to `last_ms`. To prove
that an ECU produced a physical sample at an exact timestamp (rejecting older held values), use
`Control.sample(peer, at=...)` (see `parallel_and_control.py` and `docs/control-api.md`).
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys
from typing import Any, Sequence

_HERE = pathlib.Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from _observation_checks import (  # noqa: E402
    add_observation_args,
    confirm_run_reusable,
    has_reap_unconfirmed,
    parse_observation_args,
    verify_timeline_observations,
    write_json_atomic,
)
from vehicle_sil_control import Serve, ServeError, TimelineError  # noqa: E402

_UNSAFE_PATH_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WINDOWS_RESERVED_STEMS = frozenset(
    {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
)


def _run_case_in_serve(
    runner: Serve,
    args: argparse.Namespace,
    obs_cfg: dict[str, Any],
    record_vars: list[str],
    speed_arg: Any,
    case_name: str,
    timeline_path: pathlib.Path,
    row: dict[str, Any],
) -> bool:
    """Start one case in `Serve`, confirm cleanup/readiness, and run optional R05 checks."""
    start_kwargs: dict[str, Any] = {"scenario": args.scenario, "case": case_name, "timeline": timeline_path}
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

        reap_bad, _ = has_reap_unconfirmed(result)
        reusable, cleanup_issues = confirm_run_reusable(run, result)
        row["reap_confirmed"] = not reap_bad
        row["reusable"] = reusable

        with run.timeline() as tl:
            provisional = {"passed": "PASS", "failed": "FAIL"}.get(result.get("result"), "ERROR")
            if provisional == "PASS" and result.get("ok") is not True:
                provisional = "ERROR"
            if obs_cfg["required"]:
                obs = verify_timeline_observations(
                    tl,
                    obs_cfg["required"],
                    check_at_ms=obs_cfg["check_at_ms"] or None,
                    from_ms=obs_cfg["from_ms"],
                    to_ms=obs_cfg["to_ms"],
                    require_active=obs_cfg["require_active"],
                    min_samples=obs_cfg["min_samples"] or None,
                    expectations=obs_cfg["expectations"],
                )
                row["observations"] = obs
                if provisional == "PASS":
                    provisional = obs["status"]

        if not reusable:
            row["status"], row["error"] = "ERROR", "; ".join(cleanup_issues)
        else:
            row["status"] = provisional
            if provisional == "INCONCLUSIVE":
                row["error"] = "; ".join(row.get("observations", {}).get("missing_issues", []))
            elif provisional == "FAIL" and row["launcher_result"] == "passed":
                row["error"] = "; ".join(row.get("observations", {}).get("value_failures", []))
        return reusable


def _timeline_path_for_case(out_dir: pathlib.Path, index: int, case_name: str, used_names: set[str]) -> pathlib.Path:
    cleaned = _UNSAFE_PATH_CHARS.sub("_", case_name).strip(". ")
    if not cleaned or cleaned in (".", ".."):
        cleaned = f"case-{index + 1:03d}"
    elif cleaned.split(".", 1)[0].casefold() in _WINDOWS_RESERVED_STEMS:
        cleaned = f"case-{index + 1:03d}-{cleaned}"
    stem = cleaned if cleaned.casefold() not in used_names else f"{index + 1:03d}-{cleaned}"
    while stem.casefold() in used_names:
        stem = f"{stem}_dup"
    used_names.add(stem.casefold())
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
        counts[row.get("status") if row.get("status") in counts else "ERROR"] += 1
    planned, executed = len(planned_cases), len(rows)
    unstarted = max(0, planned - executed)
    overall = (
        planned > 0
        and executed == planned
        and not interrupted
        and fatal_error is None
        and not isinstance(launcher_returncode, bool)
        and launcher_returncode == 0
        and all(row.get("status") == "PASS" and row.get("reap_confirmed") is True and row.get("reusable") is True for row in rows)
    )
    return {
        "overall": overall, "planned": planned, "executed": executed, "unstarted": unstarted,
        "counts": counts, "fail_fast": fail_fast, "interrupted": interrupted,
        "launcher_returncode": launcher_returncode, "fatal_error": fatal_error,
        "variant": variant, "scenario": scenario, "out": str(out_dir), "cases": list(rows),
    }


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run named scenario cases sequentially in one resident Serve launcher.")
    parser.add_argument("--launch", required=True, help="path to the vehicle_sil_launch executable")
    parser.add_argument("config", help="path to simulation.yaml")
    parser.add_argument("--scenario", required=True, help="scenario YAML file containing the cases")
    parser.add_argument("--out", required=True, help="brand-new output directory (must not exist)")
    parser.add_argument("--case", action="append", default=[], help="case name to run (repeatable)")
    parser.add_argument("--cases-file", default=None, help="JSON array or newline-delimited file of case names")
    parser.add_argument("--variant", default=None, help="optional simulation variant name")
    parser.add_argument("--fail-fast", action="store_true", default=False, help="stop after first non-PASS case")
    parser.add_argument("--record", action="append", default=[], help="variable to record in each timeline")
    add_observation_args(parser)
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
        obs_cfg = parse_observation_args(args)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if obs_cfg["has_time_flags"] and not obs_cfg["required"]:
        print(
            "error: --check-at-ms / --from-ms / --to-ms require at least one observation variable "
            "(--require-var, --require-active-var, --min-samples, or --expect)",
            file=sys.stderr,
        )
        return 1

    try:
        out_dir = pathlib.Path(args.out).resolve()
    except (OSError, ValueError) as exc:
        print(f"error: invalid output directory {args.out!r}: {exc}", file=sys.stderr)
        return 1
    try:
        out_dir.mkdir(parents=True, exist_ok=False)
    except OSError as exc:
        print(f"error: could not create fresh output directory {out_dir}: {exc}", file=sys.stderr)
        return 1

    results_path = out_dir / "results.json"
    rows: list[dict[str, Any]] = []

    def _save(**extra: Any) -> dict[str, Any]:
        summary = _build_summary(
            planned_cases=planned_cases, rows=rows, fail_fast=args.fail_fast,
            out_dir=out_dir, variant=args.variant, scenario=args.scenario, **extra,
        )
        write_json_atomic(results_path, summary)
        return summary

    if not planned_cases:
        _save(fatal_error="no cases planned (planned count is 0)")
        print("FAIL planned=0 executed=0 unstarted=0 (no cases planned)", file=sys.stderr)
        return 1

    record_vars = list(dict.fromkeys(args.record))
    speed_arg: Any = args.speed
    if isinstance(speed_arg, str) and speed_arg != "max":
        try:
            speed_arg = float(speed_arg)
        except ValueError:
            pass

    used_names: set[str] = set()
    interrupted, fatal_error, launcher_returncode = False, None, None

    try:
        with Serve(args.launch, args.config, cwd=args.cwd) as runner:
            for idx, case_name in enumerate(planned_cases):
                timeline_path = _timeline_path_for_case(out_dir, idx, case_name, used_names)
                row: dict[str, Any] = {
                    "case": case_name, "variant": args.variant, "scenario": args.scenario,
                    "run": None, "status": "ERROR", "reap_confirmed": False, "reusable": False,
                    "launcher_result": None, "timeline": str(timeline_path), "error": None,
                }
                rows.append(row)
                reusable = False
                try:
                    reusable = _run_case_in_serve(runner, args, obs_cfg, record_vars, speed_arg, case_name, timeline_path, row)
                except KeyboardInterrupt:
                    interrupted = True
                    row["status"], row["error"] = "ERROR", "interrupted by KeyboardInterrupt"
                    _save(interrupted=True)
                    break
                except (ServeError, TimelineError, OSError, ValueError, RuntimeError) as exc:
                    row["status"], row["error"], row["reusable"] = "ERROR", str(exc), False

                _save(interrupted=interrupted)
                if interrupted or not reusable or row["status"] == "ERROR" or (args.fail_fast and row["status"] != "PASS"):
                    break
        launcher_returncode = runner.returncode
    except KeyboardInterrupt:
        interrupted = True
    except (ServeError, OSError, ValueError, RuntimeError) as exc:
        fatal_error = str(exc)

    final_summary = _save(interrupted=interrupted, launcher_returncode=launcher_returncode, fatal_error=fatal_error)
    c = final_summary["counts"]
    print(
        f"{'PASS' if final_summary['overall'] else 'FAIL'} "
        f"planned={final_summary['planned']} executed={final_summary['executed']} unstarted={final_summary['unstarted']} "
        f"PASS={c['PASS']} FAIL={c['FAIL']} ERROR={c['ERROR']} INCONCLUSIVE={c['INCONCLUSIVE']}"
    )
    if fatal_error is not None:
        print(f"error: {fatal_error}", file=sys.stderr)
    return 0 if final_summary["overall"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
