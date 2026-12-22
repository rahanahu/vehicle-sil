# SPDX-License-Identifier: MIT
"""Rerun one failed case from a `vehicle_sil_launch test --json` report and/or compare timelines.

Standard-library and offline `vehicle_sil_control` only (`python3 -S` safe, zero gRPC imports):

1. Rerun one selected failed case into a fresh `--out` directory (original files untouched):

    PYTHONPATH=python python3 -S examples/launch_control/rerun_and_compare.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        --report original/report.json --case case-020 \\
        --record Engine.engine.throttle --record Engine.engine.speed \\
        --out replay-001

2. Compare two timelines with R05 required-observation checks and observation-signature verdicts:

    PYTHONPATH=python python3 -S examples/launch_control/rerun_and_compare.py \\
        --compare-original original/record.timeline.json \\
        --compare-rerun replay-001/record.timeline.json \\
        --require-var Hydraulic.pressure --require-var Hydraulic.command \\
        --require-var Hydraulic.valve_current --require-var Hydraulic.pump_speed \\
        --check-at-ms 100 --expect Hydraulic.pressure>=150 \\
        --signature-var Hydraulic.command --signature-var Hydraulic.valve_current \\
        --signature-var Hydraulic.pump_speed --json

Note: matching observed waveforms or signatures shows the same observed symptom, not a mathematical
proof of an identical internal root cause. Product `timeline diff` CLI exit code (0 on completed
comparison) is independent of this example's pass/fail verdict exit code.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
from typing import Any, Mapping, Sequence

_HERE = pathlib.Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from _observation_checks import (  # noqa: E402
    parse_expectation,
    parse_min_samples,
    values_equal,
    verify_sample_evidence,
    verify_timeline_observations,
)
from vehicle_sil_control import Timeline, TimelineError, diff_timelines  # noqa: E402


def _write_json_atomic(path: pathlib.Path, payload: Any) -> None:
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def build_rerun_command(
    launcher: str | pathlib.Path,
    rerun_args: Sequence[str],
    extra_options: Sequence[str],
) -> list[str]:
    """Insert extra options immediately after `rerun_args[0]` (`"run"`).

    Works for both new `./-config.yaml` placement and legacy `-- -config.yaml` placement.
    """
    if not rerun_args or rerun_args[0] != "run":
        raise ValueError(f"rerun_args must start with 'run', got {list(rerun_args)!r}")
    return [str(pathlib.Path(launcher).resolve()), rerun_args[0], *extra_options, *rerun_args[1:]]


def select_failed_run(
    report: Mapping[str, Any],
    *,
    case: str | None = None,
    variant: str | None = None,
    scenario: str | None = None,
    index: int | None = None,
) -> tuple[int, dict[str, Any]]:
    """Select one failed run from a `vehicle_sil_launch test --json` report.

    Prefers stable identity (`case`, `variant`, `scenario`) and falls back to explicit 0-based
    `index` only when provided. Rejects ambiguous matches, non-failed runs, and missing rerun_args.
    """
    runs = report.get("runs")
    if not isinstance(runs, list) or not runs:
        raise ValueError("report has no 'runs' entries")

    if index is not None:
        if index < 0 or index >= len(runs):
            raise ValueError(f"index {index} out of range for {len(runs)} runs")
        selected_idx = index
        entry = runs[index]
        if not isinstance(entry, dict):
            raise ValueError(f"run entry at index {index} is not an object")
        if case is not None and entry.get("case") != case:
            raise ValueError(f"run[{index}] case={entry.get('case')!r} does not match --case {case!r}")
        if variant is not None and entry.get("variant") != variant:
            raise ValueError(
                f"run[{index}] variant={entry.get('variant')!r} does not match --variant {variant!r}"
            )
        if scenario is not None and entry.get("scenario") != scenario:
            raise ValueError(
                f"run[{index}] scenario={entry.get('scenario')!r} does not match --scenario {scenario!r}"
            )
    else:
        if case is None and variant is None and scenario is None:
            raise ValueError("specify --case / --variant / --scenario (or --index) to select a failed run")
        matches: list[tuple[int, dict[str, Any]]] = []
        for idx, item in enumerate(runs):
            if not isinstance(item, dict):
                continue
            if case is not None and item.get("case") != case:
                continue
            if variant is not None and item.get("variant") != variant:
                continue
            if scenario is not None and item.get("scenario") != scenario:
                continue
            matches.append((idx, item))
        if not matches:
            raise ValueError(
                f"no run matched selection (case={case!r}, variant={variant!r}, scenario={scenario!r})"
            )
        if len(matches) > 1:
            raise ValueError(
                f"selection matched {len(matches)} runs; narrow with --case/--variant/--scenario or --index"
            )
        selected_idx, entry = matches[0]

    if entry.get("result") != "failed":
        raise ValueError(
            f"selected run[{selected_idx}] has result={entry.get('result')!r}, expected 'failed'"
        )
    rerun_args = entry.get("rerun_args")
    if not isinstance(rerun_args, list) or not rerun_args or rerun_args[0] != "run":
        raise ValueError(f"selected run[{selected_idx}] has missing or invalid rerun_args")
    if not all(isinstance(arg, str) for arg in rerun_args):
        raise ValueError(f"selected run[{selected_idx}] rerun_args must be strings")
    return selected_idx, entry


def compare_timelines_with_checks(
    original_path: str | pathlib.Path,
    rerun_path: str | pathlib.Path,
    *,
    required: Sequence[str],
    check_at_ms: Sequence[float] | float | None = None,
    from_ms: float | None = None,
    to_ms: float | None = None,
    require_active: Sequence[str] = (),
    min_samples: Mapping[str, int] | None = None,
    expectations: Sequence[Mapping[str, Any]] = (),
    signature_vars: Sequence[str] = (),
    original_result: str | None = None,
    rerun_result: str | None = None,
    original_sample_proof: Mapping[str, Any] | None = None,
    original_expected_run: str | None = None,
    original_expected_peer: str | None = None,
    rerun_sample_proof: Mapping[str, Any] | None = None,
    rerun_expected_run: str | None = None,
    rerun_expected_peer: str | None = None,
    expected_sample_time_ns: int | None = None,
    exclude_wall_clock: bool = True,
    atol: float = 1e-9,
) -> dict[str, Any]:
    """Compare original and rerun timelines with full R05 observation & signature verification."""
    sig_vars = list(dict.fromkeys(signature_vars))
    all_required = list(dict.fromkeys([*required, *sig_vars]))
    if not required:
        # Preserve empty-required rejection even when signature_vars is populated.
        all_required = []

    with Timeline.load(original_path) as orig_tl, Timeline.load(rerun_path) as rerun_tl:
        obs_orig = verify_timeline_observations(
            orig_tl,
            all_required,
            check_at_ms=check_at_ms,
            from_ms=from_ms,
            to_ms=to_ms,
            require_active=require_active,
            min_samples=min_samples,
            expectations=expectations,
        )
        obs_rerun = verify_timeline_observations(
            rerun_tl,
            all_required,
            check_at_ms=check_at_ms,
            from_ms=from_ms,
            to_ms=to_ms,
            require_active=require_active,
            min_samples=min_samples,
            expectations=expectations,
        )

        proof_checks: dict[str, Any] = {}
        proof_ok = True
        if original_expected_run is not None or original_sample_proof is not None:
            chk = verify_sample_evidence(
                original_sample_proof,
                expected_run=original_expected_run or "",
                expected_peer=original_expected_peer or "",
                expected_time_ns=expected_sample_time_ns,
            )
            proof_checks["original"] = chk
            if not chk["ok"]:
                proof_ok = False
        if rerun_expected_run is not None or rerun_sample_proof is not None:
            chk = verify_sample_evidence(
                rerun_sample_proof,
                expected_run=rerun_expected_run or "",
                expected_peer=rerun_expected_peer or "",
                expected_time_ns=expected_sample_time_ns,
            )
            proof_checks["rerun"] = chk
            if not chk["ok"]:
                proof_ok = False

        if not obs_orig["observable"] or not obs_rerun["observable"] or not proof_ok:
            return {
                "ok": False,
                "verdict": "INCONCLUSIVE",
                "note": "required observation or exact sample evidence is missing or invalid",
                "original": obs_orig,
                "rerun": obs_rerun,
                "sample_proofs": proof_checks,
                "diff": None,
                "signature_comparison": None,
            }

        diff_vars = list(dict.fromkeys([*all_required, *require_active]))
        diff = diff_timelines(
            orig_tl,
            rerun_tl,
            variables=diff_vars,
            exclude_wall_clock=exclude_wall_clock,
            atol=atol,
        )

        orig_scenario_status = (orig_tl.to_dict().get("scenario") or {}).get("status")
        rerun_scenario_status = (rerun_tl.to_dict().get("scenario") or {}).get("status")

    def _effective_outcome(explicit: str | None, obs: Mapping[str, Any], scn_status: Any) -> str:
        if explicit is not None:
            if explicit != "passed":
                return explicit
            return "passed" if (obs["expectations_met"] if expectations else True) else "failed"
        if expectations:
            return "passed" if obs["expectations_met"] else "failed"
        if scn_status in ("passed", "failed"):
            return str(scn_status)
        return "unknown"

    orig_outcome = _effective_outcome(original_result, obs_orig, orig_scenario_status)
    rerun_outcome = _effective_outcome(rerun_result, obs_rerun, rerun_scenario_status)

    compare_vars = sig_vars if sig_vars else list(all_required)
    sig_diffs: list[dict[str, Any]] = []
    for at_key, orig_at in obs_orig["values"].items():
        rerun_at = obs_rerun["values"].get(at_key, {})
        for var in compare_vars:
            ov = orig_at.get(var)
            rv = rerun_at.get(var)
            if not values_equal(ov, rv, atol=atol):
                sig_diffs.append({"at_ms": at_key, "variable": var, "original": ov, "rerun": rv})

    sig_comparison = {
        "variables": compare_vars,
        "matched": len(sig_diffs) == 0,
        "differences": sig_diffs,
    }

    if rerun_outcome in ("unknown", "error"):
        verdict = "INCONCLUSIVE"
        ok = False
        note = f"rerun outcome is {rerun_outcome!r}; provide --expect or --rerun-result to judge pass/fail"
    elif rerun_outcome == "passed":
        if orig_outcome == "failed":
            verdict = "PASS"
            ok = True
            note = "rerun satisfied all required observations and passing criteria"
        elif orig_outcome == "passed" and diff["identical"]:
            verdict = "PASS"
            ok = True
            note = "both runs passed with all required observations verified and matching traces"
        elif orig_outcome == "passed":
            verdict = "DIFF_DETECTED"
            ok = False
            note = "both runs passed expectations, but compared traces differed"
        else:
            verdict = "PASS"
            ok = True
            note = "rerun satisfied all required observations and passing criteria"
    else:
        ok = False
        if sig_comparison["matched"]:
            verdict = "REPRODUCED_SIGNATURE_FAIL"
            note = (
                "rerun failed with the same observed failure signature "
                "(matching observed signature does not by itself prove identical internal root cause)"
            )
        else:
            verdict = "DIFFERENT_SIGNATURE_FAIL"
            note = "rerun failed, but with a different observed diagnostic signature"

    return {
        "ok": ok,
        "verdict": verdict,
        "note": note,
        "original_passed": orig_outcome == "passed",
        "rerun_passed": rerun_outcome == "passed",
        "original_outcome": orig_outcome,
        "rerun_outcome": rerun_outcome,
        "original": obs_orig,
        "rerun": obs_rerun,
        "sample_proofs": proof_checks,
        "diff": {
            "identical": diff["identical"],
            "variables_total": diff["variables"]["total"],
            "events_total": diff["events"]["total"],
        },
        "signature_comparison": sig_comparison,
    }


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Rerun one failed test case from a report and/or compare timelines with R05 checks."
    )
    # Rerun options
    parser.add_argument("--report", default=None, help="path to vehicle_sil_launch test --json report")
    parser.add_argument("--launch", default=None, help="path to vehicle_sil_launch executable (with --report)")
    parser.add_argument("--out", default=None, help="brand-new output directory for rerun artifacts")
    parser.add_argument("--cwd", default=None, help="working directory for rerun (defaults to report's parent)")
    parser.add_argument("--case", default=None, help="failed case name to select from report")
    parser.add_argument("--variant", default=None, help="variant name filter for report selection")
    parser.add_argument("--scenario", default=None, help="scenario name filter for report selection")
    parser.add_argument("--index", type=int, default=None, help="0-based fallback index into report['runs']")
    parser.add_argument("--record", action="append", default=[], help="variable to record on rerun (repeatable)")
    parser.add_argument("--record-events", action="store_true", default=False, help="pass --record-events on rerun")
    parser.add_argument("--record-can", action="store_true", default=False, help="pass --record-can on rerun")
    parser.add_argument(
        "--record-after-fail-ms",
        type=int,
        default=None,
        help="pass --record-after-fail-ms on rerun",
    )

    # Compare / R05 verification options
    parser.add_argument("--compare-original", default=None, help="original *.timeline.json to compare against")
    parser.add_argument("--compare-rerun", default=None, help="rerun *.timeline.json to compare")
    parser.add_argument(
        "--require-var",
        action="append",
        default=[],
        help="pre-declared required sampled variable (repeatable)",
    )
    parser.add_argument(
        "--require-active-var",
        action="append",
        default=[],
        help="variable explicitly requiring availability_at == 'active' (repeatable)",
    )
    parser.add_argument(
        "--check-at-ms",
        action="append",
        type=float,
        default=[],
        help="virtual timestamp in ms for observation checks (repeatable)",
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
        help="passing value/tolerance expectation (e.g. Hydraulic.pressure>=150; repeatable)",
    )
    parser.add_argument(
        "--signature-var",
        action="append",
        default=[],
        help="diagnostic variable included in failure signature comparison (repeatable)",
    )
    parser.add_argument(
        "--original-result",
        choices=("passed", "failed", "error"),
        default=None,
        help="explicit original run outcome when comparing standalone timelines",
    )
    parser.add_argument(
        "--rerun-result",
        choices=("passed", "failed", "error"),
        default=None,
        help="explicit rerun outcome when comparing standalone timelines",
    )
    parser.add_argument("--original-sample-proof", default=None, help="JSON file with original exact Sample proof")
    parser.add_argument("--original-run-id", default=None, help="expected Run ID for original exact Sample proof")
    parser.add_argument("--original-peer", default=None, help="expected peer for original exact Sample proof")
    parser.add_argument("--rerun-sample-proof", default=None, help="JSON file with rerun exact Sample proof")
    parser.add_argument("--rerun-run-id", default=None, help="expected Run ID for rerun exact Sample proof")
    parser.add_argument("--rerun-peer", default=None, help="expected peer for rerun exact Sample proof")
    parser.add_argument(
        "--expected-sample-time-ns",
        type=int,
        default=None,
        help="expected exact Sample timestamp in ns",
    )
    parser.add_argument(
        "--no-exclude-wall-clock",
        action="store_true",
        default=False,
        help="disable wall-clock exclusion in diff_timelines",
    )
    parser.add_argument("--json", action="store_true", default=False, help="print structured JSON result")
    return parser.parse_args(argv)


def _load_optional_json(path_str: str | None) -> Mapping[str, Any] | None:
    if path_str is None:
        return None
    data = json.loads(pathlib.Path(path_str).read_text(encoding="utf-8"))
    if not isinstance(data, Mapping):
        raise ValueError(f"JSON file must contain an object: {path_str}")
    return data


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)

    if args.report is None and (args.compare_original is None or args.compare_rerun is None):
        print(
            "error: specify --report (with --launch and --out) and/or "
            "both --compare-original and --compare-rerun",
            file=sys.stderr,
        )
        return 1

    try:
        min_samples: dict[str, int] = {}
        for spec in args.min_samples:
            var, count = parse_min_samples(spec)
            min_samples[var] = count
        expectations = [parse_expectation(spec) for spec in args.expect]
        orig_proof = _load_optional_json(args.original_sample_proof)
        rerun_proof = _load_optional_json(args.rerun_sample_proof)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    output_payload: dict[str, Any] = {}
    rerun_timeline_path: pathlib.Path | None = (
        pathlib.Path(args.compare_rerun) if args.compare_rerun is not None else None
    )
    inferred_rerun_result: str | None = args.rerun_result
    rerun_ok: bool | None = None

    if args.report is not None:
        if not args.launch or not args.out:
            print("error: --report requires both --launch and --out", file=sys.stderr)
            return 1
        report_path = pathlib.Path(args.report).resolve()
        cwd = pathlib.Path(args.cwd).resolve() if args.cwd is not None else report_path.parent
        out_dir = pathlib.Path(args.out).resolve()
        try:
            report_data = json.loads(report_path.read_text(encoding="utf-8"))
            if not isinstance(report_data, Mapping):
                raise ValueError("report JSON must be an object")
            selected_idx, selected = select_failed_run(
                report_data,
                case=args.case,
                variant=args.variant,
                scenario=args.scenario,
                index=args.index,
            )
            out_dir.mkdir(parents=True, exist_ok=False)
        except (OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

        rerun_timeline_path = out_dir / "record.timeline.json"
        extra: list[str] = ["--json", "--timeline", str(rerun_timeline_path)]
        for var in args.record:
            extra.extend(["--record", var])
        if args.record_events:
            extra.append("--record-events")
        if args.record_can:
            extra.append("--record-can")
        if args.record_after_fail_ms is not None:
            extra.extend(["--record-after-fail-ms", str(args.record_after_fail_ms)])

        cmd = build_rerun_command(args.launch, selected["rerun_args"], extra)
        proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, check=False)
        (out_dir / "result.json").write_bytes(proc.stdout)
        (out_dir / "stderr.log").write_bytes(proc.stderr)

        parsed_run: dict[str, Any] | None = None
        parse_error: str | None = None
        try:
            loaded = json.loads(proc.stdout.decode("utf-8"))
            if isinstance(loaded, dict):
                parsed_run = loaded
            else:
                parse_error = "rerun stdout JSON was not an object"
        except (UnicodeDecodeError, ValueError) as exc:
            parse_error = f"could not parse rerun result.json: {exc}"

        findings = (parsed_run or {}).get("findings") or []
        timeline_write_error = any(
            isinstance(f, Mapping) and f.get("code") == "timeline-write" for f in findings
        )
        run_status = (parsed_run or {}).get("result")
        if inferred_rerun_result is None and run_status in ("passed", "failed"):
            inferred_rerun_result = run_status

        rerun_summary = {
            "selected_index": selected_idx,
            "case": selected.get("case"),
            "variant": selected.get("variant"),
            "scenario": selected.get("scenario"),
            "command": cmd,
            "cwd": str(cwd),
            "out": str(out_dir),
            "returncode": proc.returncode,
            "run_result": run_status,
            "timeline": str(rerun_timeline_path),
            "timeline_exists": rerun_timeline_path.is_file(),
            "timeline_write_error": timeline_write_error,
            "parse_error": parse_error,
        }
        _write_json_atomic(out_dir / "rerun_summary.json", rerun_summary)
        output_payload["rerun"] = rerun_summary
        rerun_ok = (
            proc.returncode == 0
            and parse_error is None
            and not timeline_write_error
            and run_status == "passed"
            and (parsed_run or {}).get("ok") is True
            and rerun_timeline_path.is_file()
        )
        if timeline_write_error or parse_error is not None or not rerun_timeline_path.is_file():
            if args.compare_original is None:
                output_payload["ok"] = False
                output_payload["verdict"] = "ERROR"
                if args.json:
                    print(json.dumps(output_payload, ensure_ascii=False, indent=2))
                else:
                    print(f"ERROR rerun failed to produce a valid timeline ({parse_error or 'timeline missing'})")
                return 1

    if args.compare_original is not None:
        if rerun_timeline_path is None or not rerun_timeline_path.is_file():
            output_payload["ok"] = False
            output_payload["verdict"] = "INCONCLUSIVE"
            output_payload["note"] = "rerun timeline is missing"
            if args.json:
                print(json.dumps(output_payload, ensure_ascii=False, indent=2))
            else:
                print("INCONCLUSIVE rerun timeline is missing", file=sys.stderr)
            return 1
        try:
            comp = compare_timelines_with_checks(
                args.compare_original,
                rerun_timeline_path,
                required=args.require_var,
                check_at_ms=args.check_at_ms if args.check_at_ms else None,
                from_ms=args.from_ms,
                to_ms=args.to_ms,
                require_active=args.require_active_var,
                min_samples=min_samples or None,
                expectations=expectations,
                signature_vars=args.signature_var,
                original_result=args.original_result,
                rerun_result=inferred_rerun_result,
                original_sample_proof=orig_proof,
                original_expected_run=args.original_run_id,
                original_expected_peer=args.original_peer,
                rerun_sample_proof=rerun_proof,
                rerun_expected_run=args.rerun_run_id,
                rerun_expected_peer=args.rerun_peer,
                expected_sample_time_ns=args.expected_sample_time_ns,
                exclude_wall_clock=not args.no_exclude_wall_clock,
            )
        except (TimelineError, OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

        output_payload["comparison"] = comp
        output_payload["ok"] = comp["ok"]
        output_payload["verdict"] = comp["verdict"]
        if args.json:
            print(json.dumps(output_payload, ensure_ascii=False, indent=2))
        else:
            print(f"{comp['verdict']}: {comp['note']}")
        return 0 if comp["ok"] else 1

    # Rerun-only mode (no --compare-original): verify observations if requested, then return verdict.
    if args.require_var or args.require_active_var or min_samples or expectations:
        try:
            with Timeline.load(rerun_timeline_path) as tl:
                obs = verify_timeline_observations(
                    tl,
                    args.require_var,
                    check_at_ms=args.check_at_ms if args.check_at_ms else None,
                    from_ms=args.from_ms,
                    to_ms=args.to_ms,
                    require_active=args.require_active_var,
                    min_samples=min_samples or None,
                    expectations=expectations,
                )
        except (TimelineError, OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        output_payload["observations"] = obs
        if not obs["observable"]:
            verdict = "INCONCLUSIVE"
            ok = False
        elif rerun_ok and obs["expectations_met"]:
            verdict = "PASS"
            ok = True
        else:
            verdict = "FAIL"
            ok = False
    else:
        ok = bool(rerun_ok)
        verdict = "PASS" if ok else "FAIL"

    output_payload["ok"] = ok
    output_payload["verdict"] = verdict
    if args.json:
        print(json.dumps(output_payload, ensure_ascii=False, indent=2))
    else:
        print(f"{verdict} rerun returncode={output_payload['rerun']['returncode']}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
