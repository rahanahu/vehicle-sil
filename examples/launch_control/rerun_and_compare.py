# SPDX-License-Identifier: MIT
"""Rerun one failed case from `vehicle_sil_launch test --json` and/or compare timelines (`python3 -S` safe).

    # 1. Rerun one selected failed case into a fresh --out directory:
    PYTHONPATH=python python3 -S examples/launch_control/rerun_and_compare.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        --report original/report.json --case case-020 --record Engine.engine.speed --out replay-001

    # 2. Compare two timelines with R05 observation & failure-signature checks:
    PYTHONPATH=python python3 -S examples/launch_control/rerun_and_compare.py \\
        --compare-original orig.timeline.json --compare-rerun replay-001/record.timeline.json \\
        --require-var Hydraulic.pressure --check-at-ms 100 --expect Hydraulic.pressure>=150 --json

Note: matching signatures shows the same observed symptom, not a proof of identical root cause.
Product `timeline diff` CLI exit code (0 on completed comparison) is independent of this script's verdict exit code.
`--check-at-ms` evaluates Timeline zero-order-hold (held) values up to `last_ms`; when you need to prove
that a physical sample was produced at an exact timestamp, use `Control.sample(peer, at=...)` (see `docs/control-api.md`).
"""
from __future__ import annotations

import argparse
import json
import math
import pathlib
import subprocess
import sys
from typing import Any, Mapping, Sequence

_HERE = pathlib.Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from _observation_checks import (  # noqa: E402
    add_observation_args,
    derive_required_variables,
    format_time_key,
    has_reap_unconfirmed,
    parse_observation_args,
    time_ns_to_ms,
    values_equal,
    verify_sample_evidence,
    verify_timeline_observations,
    write_json_atomic,
)
from vehicle_sil_control import Timeline, TimelineError, diff_timelines  # noqa: E402
from vehicle_sil_control.timeline import is_wall_clock_variable  # noqa: E402


def build_rerun_command(
    launcher: str | pathlib.Path,
    rerun_args: Sequence[str],
    extra_options: Sequence[str],
) -> list[str]:
    """Insert extra options immediately after `rerun_args[0]` (`"run"`)."""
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
    """Select one failed run from a `vehicle_sil_launch test --json` report."""
    runs = report.get("runs")
    if not isinstance(runs, list) or not runs:
        raise ValueError("report has no 'runs' entries")

    if index is not None:
        if index < 0 or index >= len(runs):
            raise ValueError(f"index {index} out of range for {len(runs)} runs")
        selected_idx, entry = index, runs[index]
        if not isinstance(entry, dict):
            raise ValueError(f"run entry at index {index} is not an object")
        for field, want in (("case", case), ("variant", variant), ("scenario", scenario)):
            if want is not None and entry.get(field) != want:
                raise ValueError(f"run[{index}] {field}={entry.get(field)!r} does not match --{field} {want!r}")
    else:
        if case is None and variant is None and scenario is None:
            raise ValueError("specify --case / --variant / --scenario (or --index) to select a failed run")
        matches = [
            (idx, item)
            for idx, item in enumerate(runs)
            if isinstance(item, dict)
            and (case is None or item.get("case") == case)
            and (variant is None or item.get("variant") == variant)
            and (scenario is None or item.get("scenario") == scenario)
        ]
        if not matches:
            raise ValueError(f"no run matched selection (case={case!r}, variant={variant!r}, scenario={scenario!r})")
        if len(matches) > 1:
            raise ValueError(f"selection matched {len(matches)} runs; narrow with --case/--variant/--scenario or --index")
        selected_idx, entry = matches[0]

    if entry.get("result") != "failed":
        raise ValueError(f"selected run[{selected_idx}] has result={entry.get('result')!r}, expected 'failed'")
    rerun_args = entry.get("rerun_args")
    if not isinstance(rerun_args, list) or not rerun_args or rerun_args[0] != "run" or not all(isinstance(a, str) for a in rerun_args):
        raise ValueError(f"selected run[{selected_idx}] has missing or invalid rerun_args")
    return selected_idx, entry


def _non_empty_str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _proof_time_ns(proof: Mapping[str, Any] | None, expected_time_ns: int | None) -> int | None:
    if expected_time_ns is not None and not isinstance(expected_time_ns, bool) and expected_time_ns >= 0:
        return expected_time_ns
    if isinstance(proof, Mapping):
        raw = proof.get("time_ns") if proof.get("time_ns") is not None else proof.get("at_ns")
        if not isinstance(raw, bool) and isinstance(raw, int) and raw >= 0:
            return raw
    return None


def _verify_single_sample_proof(
    proof: Mapping[str, Any] | None,
    *,
    timeline: Timeline,
    required_proof_vars: Sequence[str],
    expected_run: str | None,
    expected_peer: str | None,
    expected_time_ns: int | None,
    expectations: Sequence[Mapping[str, Any]],
    expects_pass: bool,
    atol: float,
) -> dict[str, Any]:
    eff_peer = _non_empty_str(expected_peer) or (_non_empty_str(proof.get("peer")) if isinstance(proof, Mapping) else None) or ""
    prefix = f"{eff_peer}." if eff_peer else ""
    covered = [v for v in required_proof_vars if prefix and v.startswith(prefix) and len(v) > len(prefix)]
    uncovered = [v for v in required_proof_vars if v not in covered]

    tl_expected: dict[str, Any] = {}
    extra_issues: list[str] = []
    t_ns = _proof_time_ns(proof, expected_time_ns)
    if isinstance(proof, Mapping) and t_ns is not None and covered:
        t_ms = time_ns_to_ms(t_ns)
        if t_ms is None:
            extra_issues.append(f"invalid_time_ns: {t_ns!r}")
        else:
            rec_end = timeline.summary().get("recorded_to_ms")
            past_recorded = (
                isinstance(rec_end, bool)
                or not isinstance(rec_end, (int, float))
                or not math.isfinite(float(rec_end))
                or t_ms > float(rec_end)
            )
            win = timeline.window(
                from_ms=t_ms,
                to_ms=t_ms,
                variables=covered,
                include_events=False,
                include_can=False,
                limit=1,
            )
            sampled_by_var = {
                e["variable"]: e for e in win.get("series", ()) if e.get("source") == "sampled"
            }
            for var in covered:
                entry = sampled_by_var.get(var)
                has_dropped = bool(entry and entry.get("dropped_gaps"))
                tl_val = timeline.value_at(var, t_ms, kind="sampled")
                if past_recorded or entry is None or tl_val is None or has_dropped:
                    extra_issues.append(f"unobservable_proof_time: {var} at {format_time_key(t_ms)} ms")
                else:
                    tl_expected[var] = tl_val

    chk = verify_sample_evidence(
        proof,
        expected_run=expected_run or "",
        expected_peer=expected_peer or "",
        expected_time_ns=expected_time_ns,
        required_value_keys=covered,
        expected_values=tl_expected or None,
        expectations=expectations if (expectations and expects_pass) else (),
        atol=atol,
    )
    issues = list(chk["issues"])
    for msg in extra_issues:
        if msg not in issues:
            issues.append(msg)
    if required_proof_vars:
        if not covered:
            issues.append(f"empty_proof_coverage: peer {eff_peer!r} covers none of required variables {list(required_proof_vars)!r}")
        elif uncovered:
            issues.append(f"incomplete_proof_coverage: peer {eff_peer!r} leaves required variables uncovered: {uncovered!r}")
    return {"ok": not issues, "issues": issues}


def _verify_comparison_proofs(
    orig_side: tuple[Timeline, Mapping[str, Any], str | None, Any, Mapping[str, Any] | None, str | None, str | None],
    rerun_side: tuple[Timeline, Mapping[str, Any], str | None, Any, Mapping[str, Any] | None, str | None, str | None],
    *,
    required_proof_vars: Sequence[str],
    expectations: Sequence[Mapping[str, Any]],
    expected_sample_time_ns: int | None,
    atol: float,
) -> tuple[bool, dict[str, Any]]:
    orig_tl, obs_orig, orig_res, orig_scn, orig_proof, orig_run, orig_peer = orig_side
    rerun_tl, obs_rerun, rerun_res, rerun_scn, rerun_proof, rerun_run, rerun_peer = rerun_side
    if all(x is None for x in (expected_sample_time_ns, orig_proof, orig_run, orig_peer, rerun_proof, rerun_run, rerun_peer)):
        return True, {}

    proof_checks: dict[str, Any] = {}
    o_exp, r_exp = _non_empty_str(orig_run), _non_empty_str(rerun_run)
    o_act = _non_empty_str(orig_proof.get("run")) if isinstance(orig_proof, Mapping) else None
    r_act = _non_empty_str(rerun_proof.get("run")) if isinstance(rerun_proof, Mapping) else None
    cross_issues = [
        msg
        for cond, msg in (
            (o_exp and r_exp and o_exp == r_exp, f"duplicate_expected_run: original and rerun expected_run are identical ({o_exp!r})"),
            (o_act and r_act and o_act == r_act, f"duplicate_proof_run: original and rerun sample proofs share run {o_act!r}"),
            (o_exp and r_act and o_exp == r_act, f"duplicate_cross_run: rerun sample proof run {r_act!r} matches original expected_run"),
            (r_exp and o_act and r_exp == o_act, f"duplicate_cross_run: original sample proof run {o_act!r} matches rerun expected_run"),
        )
        if cond
    ]
    if cross_issues:
        proof_checks["cross_run"] = {"ok": False, "issues": cross_issues}

    for label, (tl, obs, explicit_res, scn_status, proof, exp_run, exp_peer) in (
        ("original", orig_side),
        ("rerun", rerun_side),
    ):
        expects_pass = explicit_res != "failed" and scn_status in (None, "passed") and obs["expectations_met"]
        proof_checks[label] = _verify_single_sample_proof(
            proof,
            timeline=tl,
            required_proof_vars=required_proof_vars,
            expected_run=exp_run,
            expected_peer=exp_peer,
            expected_time_ns=expected_sample_time_ns,
            expectations=expectations,
            expects_pass=expects_pass,
            atol=atol,
        )
    return all(item["ok"] for item in proof_checks.values()), proof_checks


def _effective_outcome(explicit: str | None, obs: Mapping[str, Any], scn_status: Any, has_expectations: bool) -> str:
    if explicit is not None and explicit != "passed":
        return str(explicit)
    if scn_status not in (None, "passed"):
        return str(scn_status)
    if has_expectations:
        return "passed" if obs["expectations_met"] else "failed"
    return "passed" if (explicit == "passed" or scn_status == "passed") else "unknown"


def _decide_verdict(
    *,
    orig_outcome: str,
    rerun_outcome: str,
    obs_rerun: Mapping[str, Any],
    diff_identical: bool,
    sig_matched: bool,
) -> tuple[bool, str, str]:
    if orig_outcome == "error" and rerun_outcome == "error":
        return False, "ERROR", "both original and rerun outcomes are 'error'"
    if rerun_outcome == "error":
        return False, "ERROR", "rerun outcome is 'error'"
    if orig_outcome == "error":
        return False, "ERROR", "original outcome is 'error'"
    if rerun_outcome not in ("passed", "failed"):
        if rerun_outcome == "unknown":
            return False, "INCONCLUSIVE", "rerun outcome is 'unknown'; provide --expect or --rerun-result to judge pass/fail"
        return False, "INCONCLUSIVE", f"rerun outcome is {rerun_outcome!r}; cannot judge pass/fail"
    if orig_outcome not in ("passed", "failed"):
        if orig_outcome == "unknown":
            return False, "INCONCLUSIVE", "original outcome is 'unknown'; provide --expect or --original-result to judge pass/fail"
        return False, "INCONCLUSIVE", f"original outcome is {orig_outcome!r}; cannot judge pass/fail"
    if rerun_outcome == "passed":
        if orig_outcome == "failed":
            if obs_rerun["expectations_met"]:
                return True, "PASS", "rerun satisfied all required observations and passing criteria"
            return False, "INCONCLUSIVE", "rerun expectations were not confirmed"
        if diff_identical:
            return True, "PASS", "both runs passed with all required observations verified and matching traces"
        return False, "DIFF_DETECTED", "both runs passed expectations, but compared traces differed"
    if orig_outcome == "passed":
        return False, "REGRESSION_FAIL", "original run passed, but rerun failed (regression)"
    if sig_matched:
        return (
            False,
            "REPRODUCED_SIGNATURE_FAIL",
            "rerun failed with the same observed failure signature "
            "(matching observed signature does not by itself prove identical internal root cause)",
        )
    return False, "DIFFERENT_SIGNATURE_FAIL", "rerun failed, but with a different observed diagnostic signature"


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
    all_required = list(dict.fromkeys([*required, *sig_vars])) if required else []

    with Timeline.load(original_path) as orig_tl, Timeline.load(rerun_path) as rerun_tl:
        obs_kwargs: dict[str, Any] = {
            "check_at_ms": check_at_ms, "from_ms": from_ms, "to_ms": to_ms,
            "require_active": require_active, "min_samples": min_samples, "expectations": expectations,
        }
        obs_orig = verify_timeline_observations(orig_tl, all_required, **obs_kwargs)
        obs_rerun = verify_timeline_observations(rerun_tl, all_required, **obs_kwargs)
        orig_scn = (orig_tl.to_dict().get("scenario") or {}).get("status")
        rerun_scn = (rerun_tl.to_dict().get("scenario") or {}).get("status")

        diff_vars = derive_required_variables(
            all_required, require_active=require_active, min_samples=min_samples, expectations=expectations
        )
        effective_compared_vars = [v for v in diff_vars if not (exclude_wall_clock and is_wall_clock_variable(v))]

        proof_ok, proof_checks = _verify_comparison_proofs(
            (orig_tl, obs_orig, original_result, orig_scn, original_sample_proof, original_expected_run, original_expected_peer),
            (rerun_tl, obs_rerun, rerun_result, rerun_scn, rerun_sample_proof, rerun_expected_run, rerun_expected_peer),
            required_proof_vars=effective_compared_vars,
            expectations=expectations,
            expected_sample_time_ns=expected_sample_time_ns,
            atol=atol,
        )

        if not obs_orig["observable"] or not obs_rerun["observable"] or not proof_ok:
            return {
                "ok": False, "verdict": "INCONCLUSIVE",
                "note": "required observation or exact sample evidence is missing or invalid",
                "original": obs_orig, "rerun": obs_rerun, "sample_proofs": proof_checks,
                "effective_compared_variables": effective_compared_vars, "diff": None, "signature_comparison": None,
            }
        if not effective_compared_vars:
            return {
                "ok": False, "verdict": "INCONCLUSIVE",
                "note": "zero effective comparison targets after wall-clock exclusion (add deterministic variables or pass --no-exclude-wall-clock)",
                "original": obs_orig, "rerun": obs_rerun, "sample_proofs": proof_checks,
                "effective_compared_variables": [], "diff": None, "signature_comparison": None,
            }

        diff = diff_timelines(orig_tl, rerun_tl, variables=diff_vars, exclude_wall_clock=exclude_wall_clock, atol=atol)

    orig_outcome = _effective_outcome(original_result, obs_orig, orig_scn, bool(expectations))
    rerun_outcome = _effective_outcome(rerun_result, obs_rerun, rerun_scn, bool(expectations))

    compare_vars = sig_vars or list(effective_compared_vars)
    sig_diffs = [
        {"at_ms": at_key, "variable": var, "original": ov, "rerun": rv}
        for at_key in dict.fromkeys([*obs_orig["values"].keys(), *obs_rerun["values"].keys()])
        for var in compare_vars
        for ov, rv in [(obs_orig["values"].get(at_key, {}).get(var), obs_rerun["values"].get(at_key, {}).get(var))]
        if not values_equal(ov, rv, atol=atol)
    ]
    sig_comparison = {"variables": compare_vars, "matched": not sig_diffs, "differences": sig_diffs}
    ok, verdict, note = _decide_verdict(
        orig_outcome=orig_outcome, rerun_outcome=rerun_outcome, obs_rerun=obs_rerun,
        diff_identical=diff["identical"], sig_matched=sig_comparison["matched"],
    )
    return {
        "ok": ok, "verdict": verdict, "note": note,
        "original_passed": orig_outcome == "passed", "rerun_passed": rerun_outcome == "passed",
        "original_outcome": orig_outcome, "rerun_outcome": rerun_outcome,
        "original": obs_orig, "rerun": obs_rerun, "sample_proofs": proof_checks,
        "effective_compared_variables": effective_compared_vars,
        "diff": {"identical": diff["identical"], "variables_total": diff["variables"]["total"], "events_total": diff["events"]["total"]},
        "signature_comparison": sig_comparison,
    }


def _classify_rerun_process(
    proc: subprocess.CompletedProcess[bytes],
    *,
    selected_idx: int,
    selected: Mapping[str, Any],
    cmd: list[str],
    cwd: pathlib.Path,
    out_dir: pathlib.Path,
    timeline_path: pathlib.Path,
) -> tuple[str, bool, str | None, dict[str, Any]]:
    (out_dir / "result.json").write_bytes(proc.stdout)
    (out_dir / "stderr.log").write_bytes(proc.stderr)

    parsed_run, parse_error = None, None
    try:
        loaded = json.loads(proc.stdout.decode("utf-8"))
        if isinstance(loaded, dict):
            parsed_run = loaded
        else:
            parse_error = "rerun stdout JSON was not an object"
    except (UnicodeDecodeError, ValueError) as exc:
        parse_error = f"could not parse rerun result.json: {exc}"

    findings = (parsed_run or {}).get("findings")
    timeline_write_error = isinstance(findings, list) and any(
        isinstance(f, Mapping) and f.get("code") == "timeline-write" for f in findings
    )
    reap_bad, reap_issues = has_reap_unconfirmed(parsed_run)
    run_status = (parsed_run or {}).get("result")
    run_ok_flag = (parsed_run or {}).get("ok") is True
    timeline_exists = timeline_path.is_file()

    fatal_reason = (
        parse_error
        or ("timeline-write error reported" if timeline_write_error else None)
        or ("; ".join(reap_issues) if reap_bad else None)
        or ("timeline missing" if not timeline_exists else None)
    )
    if fatal_reason is not None:
        derived = "error"
    elif run_status == "passed" and proc.returncode == 0 and run_ok_flag:
        derived = "passed"
    elif run_status == "failed" and proc.returncode == 1 and not run_ok_flag:
        derived = "failed"
    else:
        derived = "error"

    summary = {
        "selected_index": selected_idx, "case": selected.get("case"), "variant": selected.get("variant"),
        "scenario": selected.get("scenario"), "command": cmd, "cwd": str(cwd), "out": str(out_dir),
        "returncode": proc.returncode, "run_result": run_status, "reap_unconfirmed": reap_bad,
        "timeline": str(timeline_path), "timeline_exists": timeline_exists,
        "timeline_write_error": timeline_write_error, "parse_error": parse_error,
    }
    write_json_atomic(out_dir / "rerun_summary.json", summary)
    return derived, (derived == "passed"), fatal_reason, summary


def _emit_output(payload: Mapping[str, Any], *, as_json: bool, text: str, err: bool = False) -> int:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(text, file=sys.stderr if err else sys.stdout)
    return 0 if payload.get("ok") is True else 1


def _load_optional_json(path_str: str | None) -> Mapping[str, Any] | None:
    if path_str is None:
        return None
    data = json.loads(pathlib.Path(path_str).read_text(encoding="utf-8"))
    if not isinstance(data, Mapping):
        raise ValueError(f"JSON file must contain an object: {path_str}")
    return data


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Rerun one failed case from a report and/or compare timelines with R05 checks.")
    parser.add_argument("--report", default=None, help="path to vehicle_sil_launch test --json report")
    parser.add_argument("--launch", default=None, help="path to vehicle_sil_launch executable (with --report)")
    parser.add_argument("--out", default=None, help="brand-new output directory for rerun artifacts")
    parser.add_argument("--cwd", default=None, help="working directory for rerun (defaults to report's parent)")
    parser.add_argument("--case", default=None, help="failed case name to select from report")
    parser.add_argument("--variant", default=None, help="variant name filter for report selection")
    parser.add_argument("--scenario", default=None, help="scenario name filter for report selection")
    parser.add_argument("--index", type=int, default=None, help="0-based fallback index into report['runs']")
    parser.add_argument("--record", action="append", default=[], help="variable to record on rerun")
    parser.add_argument("--record-events", action="store_true", default=False)
    parser.add_argument("--record-can", action="store_true", default=False)
    parser.add_argument("--record-after-fail-ms", type=int, default=None)
    parser.add_argument("--compare-original", default=None, help="original *.timeline.json to compare against")
    parser.add_argument("--compare-rerun", default=None, help="rerun *.timeline.json to compare")
    add_observation_args(parser)
    parser.add_argument("--signature-var", action="append", default=[], help="diagnostic variable for failure signature")
    parser.add_argument("--original-result", choices=("passed", "failed", "error"), default=None)
    parser.add_argument("--rerun-result", choices=("passed", "failed", "error"), default=None)
    parser.add_argument("--original-sample-proof", default=None, help="original sample proof JSON (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--original-run-id", default=None, help="expected original run ID (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--original-peer", default=None, help="expected original peer name (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--rerun-sample-proof", default=None, help="rerun sample proof JSON (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--rerun-run-id", default=None, help="expected rerun run ID (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--rerun-peer", default=None, help="expected rerun peer name (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--expected-sample-time-ns", type=int, default=None, help="expected sample timestamp in ns (saved-timeline comparison only; not allowed with --report)")
    parser.add_argument("--no-exclude-wall-clock", action="store_true", default=False)
    parser.add_argument("--json", action="store_true", default=False)
    return parser.parse_args(argv)


def _validate_cli_mode(args: argparse.Namespace) -> str | None:
    if args.report is None and (args.compare_original is None or args.compare_rerun is None):
        return "specify --report (with --launch and --out) and/or both --compare-original and --compare-rerun"
    if args.report is not None and args.compare_rerun is not None:
        return "--compare-rerun cannot be combined with --report (the rerun timeline is written under --out)"
    if args.report is not None:
        proof_flags = [
            flag
            for flag, present in (
                ("--original-sample-proof", args.original_sample_proof is not None),
                ("--original-run-id", args.original_run_id is not None),
                ("--original-peer", args.original_peer is not None),
                ("--rerun-sample-proof", args.rerun_sample_proof is not None),
                ("--rerun-run-id", args.rerun_run_id is not None),
                ("--rerun-peer", args.rerun_peer is not None),
                ("--expected-sample-time-ns", args.expected_sample_time_ns is not None),
            )
            if present
        ]
        if proof_flags:
            return (
                f"{', '.join(proof_flags)} cannot be combined with --report "
                "(pre-generated sample proofs cannot validate a new rerun; capture proof during the run via A6 "
                "and compare saved timelines with --compare-original and --compare-rerun)"
            )
    if args.compare_original is None:
        unsupported = [
            flag
            for flag, present in (
                ("--original-result", args.original_result is not None),
                ("--rerun-result", args.rerun_result is not None),
                ("--signature-var", bool(args.signature_var)),
            )
            if present
        ]
        if unsupported:
            return f"{', '.join(unsupported)} require --compare-original (comparison mode)"
    return None


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    mode_err = _validate_cli_mode(args)
    if mode_err is not None:
        print(f"error: {mode_err}", file=sys.stderr)
        return 1

    try:
        obs_cfg = parse_observation_args(args)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    effective_required = obs_cfg["required"]
    if args.compare_original is None and not effective_required and obs_cfg["has_time_flags"]:
        msg = "--check-at-ms / --from-ms / --to-ms require at least one observation variable (--require-var, --require-active-var, --min-samples, or --expect)"
        return _emit_output({"ok": False, "verdict": "INCONCLUSIVE", "note": msg}, as_json=args.json, text=f"error: {msg}", err=True)

    orig_proof = None
    rerun_proof = None
    if args.report is None:
        try:
            orig_proof = _load_optional_json(args.original_sample_proof)
            rerun_proof = _load_optional_json(args.rerun_sample_proof)
        except (OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

    output_payload: dict[str, Any] = {}
    rerun_timeline_path = pathlib.Path(args.compare_rerun) if args.compare_rerun is not None else None
    inferred_rerun_result, derived_rerun_result, rerun_ok = args.rerun_result, None, False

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
            selected_idx, selected = select_failed_run(report_data, case=args.case, variant=args.variant, scenario=args.scenario, index=args.index)
            out_dir.mkdir(parents=True, exist_ok=False)
        except (OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

        rerun_timeline_path = out_dir / "record.timeline.json"
        extra = ["--json", "--timeline", str(rerun_timeline_path)]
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
        derived_rerun_result, rerun_ok, fatal_reason, rerun_summary = _classify_rerun_process(
            proc, selected_idx=selected_idx, selected=selected, cmd=cmd, cwd=cwd, out_dir=out_dir, timeline_path=rerun_timeline_path
        )
        output_payload["rerun"] = rerun_summary
        if inferred_rerun_result is None or derived_rerun_result != "passed":
            inferred_rerun_result = derived_rerun_result
        if fatal_reason is not None or (args.compare_original is not None and derived_rerun_result == "error"):
            reason = fatal_reason or f"run_result={rerun_summary['run_result']!r}, returncode={rerun_summary['returncode']}"
            output_payload.update(ok=False, verdict="ERROR", note=f"rerun failed ({reason})")
            return _emit_output(output_payload, as_json=args.json, text=f"ERROR rerun failed ({reason})")

    if args.compare_original is not None:
        if rerun_timeline_path is None or not rerun_timeline_path.is_file():
            output_payload.update(ok=False, verdict="INCONCLUSIVE", note="rerun timeline is missing")
            return _emit_output(output_payload, as_json=args.json, text="INCONCLUSIVE rerun timeline is missing", err=True)
        try:
            comp = compare_timelines_with_checks(
                args.compare_original, rerun_timeline_path,
                required=effective_required, check_at_ms=obs_cfg["check_at_ms"] or None,
                from_ms=obs_cfg["from_ms"], to_ms=obs_cfg["to_ms"],
                require_active=obs_cfg["require_active"], min_samples=obs_cfg["min_samples"] or None,
                expectations=obs_cfg["expectations"], signature_vars=args.signature_var,
                original_result=args.original_result, rerun_result=inferred_rerun_result,
                original_sample_proof=orig_proof, original_expected_run=args.original_run_id, original_expected_peer=args.original_peer,
                rerun_sample_proof=rerun_proof, rerun_expected_run=args.rerun_run_id, rerun_expected_peer=args.rerun_peer,
                expected_sample_time_ns=args.expected_sample_time_ns, exclude_wall_clock=not args.no_exclude_wall_clock,
            )
        except (TimelineError, OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        output_payload.update(comparison=comp, ok=comp["ok"], verdict=comp["verdict"])
        return _emit_output(output_payload, as_json=args.json, text=f"{comp['verdict']}: {comp['note']}")

    # Rerun-only mode: verify observations, prioritizing ERROR > INCONCLUSIVE.
    obs: dict[str, Any] | None = None
    if effective_required:
        try:
            with Timeline.load(rerun_timeline_path) as tl:
                obs = verify_timeline_observations(
                    tl, effective_required, check_at_ms=obs_cfg["check_at_ms"] or None,
                    from_ms=obs_cfg["from_ms"], to_ms=obs_cfg["to_ms"],
                    require_active=obs_cfg["require_active"], min_samples=obs_cfg["min_samples"] or None,
                    expectations=obs_cfg["expectations"],
                )
                output_payload["observations"] = obs
        except (TimelineError, OSError, ValueError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

    if derived_rerun_result == "error":
        ok, verdict = False, "ERROR"
    elif obs is not None and not obs["observable"]:
        ok, verdict = False, "INCONCLUSIVE"
    elif rerun_ok and (obs is None or obs["expectations_met"]):
        ok, verdict = True, "PASS"
    else:
        ok, verdict = False, "FAIL"

    output_payload.update(ok=ok, verdict=verdict)
    return _emit_output(output_payload, as_json=args.json, text=f"{verdict} rerun returncode={output_payload['rerun']['returncode']}")


if __name__ == "__main__":
    raise SystemExit(main())
