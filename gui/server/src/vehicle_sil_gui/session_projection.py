"""Pure event projection, sanitization, field-budgeting, and scenario summary helpers for Session.

Contains only deterministic data structures and functions with no asyncio or I/O.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
import json
import math
from typing import Any, Literal

from .launcher import CONTROL_SUMMARY_FIELD, STEP_MS_MAX

ENVELOPE = ("event", "seq", "t_ms", "run")  # what is removed from an event when its fields are kept in the summary
MAX_COUNT = 2 ** 53  # seq and t_ms: integers that JavaScript reads exactly
# The fields of a small event that the summary keeps however large the event is (the others are left out of
# the summary when the event is larger than Limits.small_bytes, and named in `omitted_fields`).
ESSENTIAL = {
    "participant": ("name", "state", "pid", "exit_code", "signal", "reason", "stop_requested", CONTROL_SUMMARY_FIELD),
    "time": ("event", "seq", "t_ms", "sim_ms", "late_steps", "max_late_ms", "slipped_ms", "late_ms"),
    "registry": ("uri",),
    "command": ("seq", "command", "accepted", "ms", "at_ms", "reason", "id"),
}
# Problems that the server notices about the run, as opposed to what the launcher wrote: each has its own room
# in the summary, so that a launcher that writes junk cannot push them out.
SERVER_PROBLEMS = frozenset({"kept-limit", "no-result", "output-left-open", "stop-not-delivered",
                             "stop-escalated", "launcher-silent"})
# The launcher writes a line (a heartbeat if nothing else) at least once a second from run_start to its result; this
# long without any line while its process runs, and it is reported as silent (it may hang).
SILENT_AFTER_S = 5.0
STDERR = "launcher-stderr"
STOP_NONE, STOP_REQUESTED, STOP_FORCED = "none", "requested", "forced"
StopMode = Literal["graceful", "force"]
# The fields of a scenario step that the summary keeps (the launcher's scenario_step event and result.scenario.steps[])
SCENARIO_STEP_FIELDS = (
    "index", "file", "line", "failed_line", "kind", "name", "text", "status",
    "start_ms", "at_ms", "end_ms", "code", "message", "call_stack",
)
MAX_CALL_STACK_FRAMES = 64
MAX_CALL_STACK_PARAMS = 256
MAX_SCENARIO_PARAMS = 256
MAX_PARAM_VALUES = 256
# The summary's `variables` of a run without any (variables.Variables.summary makes the others).
NO_VARIABLES = {"state": "off", "reason": None, "peers": [], "peers_omitted": 0, "variables_omitted": 0,
                "operations": [], "operations_from_seq": 0, "operations_open_omitted": 0}


@dataclass(frozen=True)
class Limits:
    log_lines_per_source: int = 2000  # log lines kept per source for a reconnecting screen
    log_bytes_per_source: int = 1024 * 1024
    log_bytes: int = 16 * 1024 * 1024  # all sources together
    log_line_bytes: int = 64 * 1024  # a longer log event is passed on but not kept
    log_sources: int = 64  # sources with their own log; later sources share one
    dropped_seqs: int = 10_000  # per source: the seqs of the last dropped lines, to count what a screen missed
    object_bytes: int = 4 * 1024 * 1024  # the check and the result in the summary
    state_bytes: int = 64 * 1024  # the launcher's last state in the summary (about 2 KiB now)
    small_bytes: int = 4 * 1024  # phase, time, registry, command, and one participant's entry
    findings: int = 1000
    findings_bytes: int = 1024 * 1024
    participants: int = 256
    problems: int = 100  # problems from what the launcher wrote (not its standard error)
    server_problems: int = 50  # problems the server noticed itself (SERVER_PROBLEMS)
    stderr_first: int = 20  # the launcher's standard error: the first lines, sent at once
    stderr_last: int = 30  # and the last lines, sent when the run ends
    detail_chars: int = 300  # the part of a bad line shown in a problem
    message_chars: int = 1000  # the part of a launcher's stderr line shown in a problem
    scenario_steps: int = 1000  # steps of a scenario kept (by index); text and message are cut at message_chars


def copy_intent(intent: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in intent.items():
        if isinstance(v, list):
            out[k] = list(v)
        elif isinstance(v, dict):
            out[k] = dict(v)
        else:
            out[k] = v
    return out


def check_timing(check: dict) -> dict:
    """The bounded timing fields that survive losing a full check."""
    if "stop_at_ms" in check:
        stop_at = check["stop_at_ms"]
        if stop_at is None or (type(stop_at) is int and 1 <= stop_at <= STEP_MS_MAX):
            return {"stop_at_ms": stop_at}
    return {}


def json_size(value: object) -> int:
    return len(json.dumps(value))


def now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_count(value: object) -> bool:
    return is_int(value) and 0 <= value <= MAX_COUNT


def clean_utf8(text: str) -> str:
    try:
        text.encode("utf-8")
        return text
    except UnicodeEncodeError:
        return text.encode("utf-8", "replace").decode("utf-8")


def cut_text(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + f"... ({len(text) - limit} more characters)"


def classify_check_decision(ev: object, file_name: str) -> tuple[str, dict | None] | None:
    """Classifies whether a pre-start launcher event settles staging as passed, failed, or non-check settled."""
    if not isinstance(ev, dict):
        return None
    kind = ev.get("event")
    if kind == "check" and isinstance(ev.get("check"), dict):
        chk = ev["check"]
        return ("passed", chk) if chk.get("result") == "passed" else ("failed", chk)
    if kind == "result" and isinstance(ev.get("result"), dict):
        res, chk = ev["result"], ev["result"].get("check")
        if isinstance(chk, dict) and chk.get("result") != "passed":
            return ("failed", chk)
        if res.get("result") in ("check_failed", "usage"):
            return ("failed", {
                "result": res["result"],
                "errors": res.get("errors") if isinstance(res.get("errors"), int) else 1,
                "findings": res.get("findings") if isinstance(res.get("findings"), list) and res.get("findings") else [{
                    "severity": "error", "code": res["result"], "file": file_name, "line": None,
                    "participant": None, "network": None, "message": res.get("message") or "check failed",
                }],
            })
        return ("passed", chk if isinstance(chk, dict) else None)
    if (kind == "phase" and ev.get("phase") not in ("checking", "ended")) or kind in (
        "registry", "control_server", "participant", "time"
    ):
        return ("settled", None)
    return None


def extract_ended_sim_ms(res: dict) -> int | None:
    if res.get("simulation") == "not_started":
        return None
    timing = res.get("timing")
    if isinstance(timing, dict):
        sim_ms = timing.get("sim_ms")
        if is_int(sim_ms) and 0 <= sim_ms <= STEP_MS_MAX:
            return sim_ms
    return None


def summarize_oversized_result(res: dict) -> dict:
    return {
        k: v for k, v in res.items()
        if not isinstance(v, (dict, list)) and not (isinstance(v, str) and len(v) > 1024)
    }


def fit_small_event(kind: str, fields: dict, old: dict | None, limit: int) -> tuple[dict | None, str | None]:
    """Fits a small event's fields (laid over `old`) within `limit` bytes.

    Returns `(kept, limit_message)` where `kept` is None if even essential fields exceed `limit`.
    """
    omitted = [k for k in (old or {}).get("omitted_fields", []) if k not in fields]  # still not known
    entry = {k: v for k, v in (old or {}).items() if k != "omitted_fields"}
    entry.update(fields)
    if not omitted and json_size(entry) <= limit:
        return entry, None
    essential = ESSENTIAL[kind]
    kept = {k: entry[k] for k in essential if k in entry}
    if json_size(kept) > limit:
        return None, (
            f"the launcher wrote a '{kind}' event whose {', '.join(essential)} are longer than {limit} bytes: "
            "it is shown now, but not kept for a screen opened later"
        )
    room = limit - json_size(kept) - json_size({"omitted_fields": [*omitted, *entry]})
    for k, v in entry.items():
        if k in kept:
            continue
        size = json_size({k: v})
        if size <= room:
            kept[k] = v
            room -= size
        elif k not in omitted:
            omitted.append(k)
    if omitted:
        kept["omitted_fields"] = omitted
        return kept, (
            f"the launcher wrote a '{kind}' event larger than {limit} bytes: only its {', '.join(essential)} "
            "and the fields that fit are kept for a screen opened later (the others are named in omitted_fields)"
        )
    return kept, None


def sanitize_call_stack(raw: object, message_chars: int) -> list[dict] | None:
    if not isinstance(raw, list):
        return None
    frames: list[dict] = []
    # Scan beyond MAX_CALL_STACK_FRAMES so malformed non-dict prefix items cannot hide valid frames,
    # while capping total scanned elements to bound adversarial inputs.
    for frame in raw[: MAX_CALL_STACK_FRAMES * 16]:
        if not isinstance(frame, dict):
            continue
        file_val = frame.get("file")
        line_val = frame.get("line")
        name_val = frame.get("name")
        raw_params = frame.get("params")
        params: dict[str, bool | int | float | str] = {}
        if isinstance(raw_params, dict):
            for pk, pv in raw_params.items():
                if len(params) >= MAX_CALL_STACK_PARAMS:
                    break
                if not isinstance(pk, str):
                    continue
                if isinstance(pv, bool):
                    kept_pv: bool | int | float | str = pv
                elif is_int(pv):
                    kept_pv = pv
                elif isinstance(pv, float):
                    if not math.isfinite(pv):
                        continue
                    kept_pv = pv
                elif isinstance(pv, str):
                    kept_pv = cut_text(clean_utf8(pv), message_chars)
                else:
                    continue
                params[cut_text(clean_utf8(pk), message_chars)] = kept_pv
        frames.append({
            "file": cut_text(clean_utf8(file_val), message_chars) if isinstance(file_val, str) else None,
            "line": line_val if is_int(line_val) and line_val >= 0 else None,
            "name": cut_text(clean_utf8(name_val), message_chars) if isinstance(name_val, str) else None,
            "params": params,
        })
        if len(frames) >= MAX_CALL_STACK_FRAMES:
            break
    return frames


def sanitize_scenario_step(step: dict, prev: dict | None, message_chars: int) -> dict[str, Any]:
    index = step["index"]
    kept: dict[str, Any] = {}
    for k in SCENARIO_STEP_FIELDS:
        v = step.get(k)
        if k == "call_stack":
            kept[k] = prev[k] if k not in step and prev is not None else sanitize_call_stack(v, message_chars)
        elif k == "index":
            kept[k] = index
        elif k == "line":
            kept[k] = v if is_int(v) and v >= 0 else None
        elif k == "failed_line":
            if k not in step:
                kept[k] = (
                    prev[k]
                    if prev is not None and prev.get(k) is not None and step.get("status") == "failed"
                    else None
                )
            else:
                kept[k] = v if is_int(v) and v > 0 else None
        elif k in ("start_ms", "at_ms", "end_ms"):
            kept[k] = v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None
        else:
            kept_str = cut_text(clean_utf8(v), message_chars) if isinstance(v, str) else None
            if k in ("file", "name") and k not in step and prev is not None:
                kept[k] = prev[k]
            else:
                kept[k] = kept_str
    return kept


def sanitize_scenario_params(raw: object, message_chars: int) -> list[dict[str, Any]] | None:
    if not isinstance(raw, list):
        return None
    kept: list[dict[str, Any]] = []
    for item in raw[: MAX_SCENARIO_PARAMS * 4]:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        from_val = item.get("from")
        val = item.get("value")
        if not isinstance(name, str) or not isinstance(from_val, str):
            continue
        if isinstance(val, bool):
            kept_val: bool | int | float | str = val
        elif is_int(val):
            kept_val = val
        elif isinstance(val, float):
            if not math.isfinite(val):
                continue
            kept_val = val
        elif isinstance(val, str):
            kept_val = cut_text(clean_utf8(val), message_chars)
        else:
            continue
        entry: dict[str, Any] = {
            "name": cut_text(clean_utf8(name), message_chars),
            "value": kept_val,
            "from": cut_text(clean_utf8(from_val), message_chars),
        }
        if isinstance(item.get("type"), str):
            entry["type"] = cut_text(clean_utf8(item["type"]), message_chars)
        if isinstance(item.get("values"), list):
            vals = [
                cut_text(clean_utf8(v), message_chars)
                for v in item["values"][: MAX_PARAM_VALUES]
                if isinstance(v, str)
            ]
            if vals:
                entry["values"] = vals
        if isinstance(item.get("description"), str):
            entry["description"] = cut_text(clean_utf8(item["description"]), message_chars)
        kept.append(entry)
        if len(kept) >= MAX_SCENARIO_PARAMS:
            break
    return kept


def merge_scenario_params(
    current: list[dict[str, Any]] | None,
    incoming: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not current:
        return incoming
    prev_by_name = {p["name"]: p for p in current}
    merged: list[dict[str, Any]] = []
    for entry in incoming:
        prev = prev_by_name.get(entry["name"])
        if prev is None:
            merged.append(entry)
            continue
        out = dict(entry)
        for meta_key in ("type", "values", "description"):
            if meta_key not in out and meta_key in prev:
                out[meta_key] = prev[meta_key]
        merged.append(out)
    return merged


def build_scenario_summary(
    *,
    scenario: str | None,
    name: str | None,
    case: str | None,
    step_count: int | None,
    steps: dict[int, dict],
    steps_omitted: int,
    status: str | None,
    over_at_ms: float | None,
    timeline_url: str | None,
    handed_over: bool,
    params: list[dict[str, Any]] | None,
) -> dict | None:
    if scenario is None:
        return None
    out: dict[str, Any] = {
        "file": scenario, "name": name, "case": case,
        "step_count": step_count,
        "steps": [steps[i] for i in sorted(steps)],
        "steps_omitted": steps_omitted, "status": status,
        "over_at_ms": over_at_ms, "timeline_url": timeline_url,
        "handed_over": handed_over,
    }
    if params is not None:
        out["params"] = [
            {**p, "values": list(p["values"])} if isinstance(p.get("values"), list) else dict(p)
            for p in params
        ]
    return out
