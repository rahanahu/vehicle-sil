"""Pure protocol parsing, eligibility, sequence tracking, and status projection for ServeRuntime.

Contains only deterministic data structures and functions with no asyncio, lock, or subprocess I/O.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
import copy
from dataclasses import dataclass
import os
from pathlib import Path

from vehicle_sil_control.protocol import EVENTS_FORMAT

from .contracts import parse_strict_json
from .refusal import Refused

_UNSET = object()

_EXECUTION_STATUS_KEYS = (
    "instance",
    "status_rev",
    "launcher_state",
    "config",
    "eligibility",
    "launcher_allowed",
    "active_run_id",
    "last_run_id",
    "run_state",
)


@dataclass(frozen=True)
class HotDecision:
    """Whether a run or configuration is eligible for persistent serve execution."""

    hot: bool
    reason: str | None = None
    message: str | None = None


@dataclass(frozen=True)
class ConfigInspection:
    """Metadata and hot-eligibility returned by C++ `check --file-only --json` or `serve prepare`."""

    hot: HotDecision
    participants: list[str] | None = None
    networks: list[str] | None = None
    file_sha256: str | None = None
    result: str | None = None
    peer_files: tuple[dict[str, object], ...] = ()
    inputs_sha256: str | None = None


@dataclass(frozen=True)
class RunSpec:
    """Parameters needed to start one run in a runtime."""

    config: str
    request: Path
    credentials: Path | None = None  # the run's control server credentials (required by ServeRuntime)
    timeline: Path | None = None
    variant: str | None = None
    disable: tuple[str, ...] = ()
    enable: tuple[str, ...] = ()
    manual: tuple[str, ...] = ()
    hot_decision: HotDecision | None = None
    peer: str | None = None
    initial_inputs: Mapping[str, bool | int | float] | None = None
    requires_expect_xl: bool = False  # the request pins the selected XL channels
    on_run_write: Callable[[], None] | None = None  # fired immediately before writing `run` to stdin


def pre_launch_hot_guard(
    *,
    manual: tuple[str, ...] = (),
    trace_env: str | None | object = _UNSET,
) -> HotDecision | None:
    """Synchronous pre-launch guard evaluated before using a persistent `serve` resident."""
    trace = os.environ.get("VEHICLE_SIL_TRACE") if trace_env is _UNSET else trace_env
    if trace:
        return HotDecision(
            False,
            "trace-enabled",
            "VEHICLE_SIL_TRACE is set: persistent serve refuses tracing so trace buffers do not accumulate",
        )
    if manual:
        return HotDecision(
            False,
            "manual-participants",
            "manual participants were requested: running each simulation in its own launcher",
        )
    return None


def parse_file_only_check(doc: object) -> ConfigInspection:
    """Parses `vehicle_sil_launch check --file-only --json` stdout into fail-closed metadata and HotDecision."""
    if (
        not isinstance(doc, dict)
        or not isinstance(doc.get("result"), str)
        or not isinstance(doc.get("participants"), list)
        or not isinstance(doc.get("hot_eligibility"), dict)
    ):
        raise Refused(502, "launcher-output", "check --file-only --json did not write a valid check object")
    result = doc["result"]
    he = doc["hot_eligibility"]
    hot = HotDecision(
        bool(he.get("eligible")),
        he.get("reason") if isinstance(he.get("reason"), str) else None,
        he.get("message") if isinstance(he.get("message"), str) else None,
    )
    if result in ("usage", "unreadable"):
        participants: list[str] | None = None
    else:
        participants = [
            p["name"] for p in doc["participants"] if isinstance(p, dict) and isinstance(p.get("name"), str)
        ]
    if result != "passed" or not isinstance(doc.get("networks"), list):
        networks: list[str] | None = None
    else:
        networks = [
            n["name"] for n in doc["networks"] if isinstance(n, dict) and isinstance(n.get("name"), str)
        ]
    raw_sha = doc.get("file_sha256")
    file_sha256 = raw_sha if isinstance(raw_sha, str) and len(raw_sha) == 64 else None
    raw_inputs_sha = doc.get("inputs_sha256")
    inputs_sha256 = raw_inputs_sha if isinstance(raw_inputs_sha, str) and len(raw_inputs_sha) == 64 else None
    raw_peers = doc.get("peer_files")
    peer_files = (
        tuple(dict(p) for p in raw_peers if isinstance(p, dict))
        if isinstance(raw_peers, list)
        else ()
    )
    return ConfigInspection(
        hot=hot,
        participants=participants,
        networks=networks,
        file_sha256=file_sha256,
        result=result,
        peer_files=peer_files,
        inputs_sha256=inputs_sha256,
    )


def parse_prepare_event(ev: dict) -> ConfigInspection | None:
    """Parses one `serve` `prepare` event into fail-closed metadata and HotDecision, or None if refused."""
    if ev.get("accepted") is not True:
        return None
    status = ev.get("status")
    elig = status.get("eligibility") if isinstance(status, dict) else None
    meta = ev.get("metadata")
    if not isinstance(elig, dict) or not isinstance(meta, dict):
        return None
    reason = elig.get("reason") if isinstance(elig.get("reason"), str) else None
    message = elig.get("message") if isinstance(elig.get("message"), str) else None
    hot = HotDecision(bool(elig.get("eligible")), reason, message)
    findings = ev.get("findings")
    has_errors = isinstance(findings, list) and any(
        isinstance(f, dict) and f.get("severity") == "error" for f in findings
    )
    if reason in ("usage", "config-unreadable") or not isinstance(meta.get("participants"), list):
        participants: list[str] | None = None
        networks: list[str] | None = None
    else:
        participants = [p for p in meta["participants"] if isinstance(p, str)]
        if has_errors or not isinstance(meta.get("networks"), list):
            networks = None
        else:
            networks = [n for n in meta["networks"] if isinstance(n, str)]
    raw_sha = meta.get("file_sha256")
    file_sha256 = raw_sha if isinstance(raw_sha, str) and len(raw_sha) == 64 else None
    result = (
        "usage" if reason == "usage"
        else "unreadable" if reason == "config-unreadable"
        else "failed" if has_errors
        else "passed"
    )
    return ConfigInspection(
        hot=hot,
        participants=participants,
        networks=networks,
        file_sha256=file_sha256,
        result=result,
    )


def extract_execution_status(raw: dict) -> dict:
    """Copies the known C++ ExecutionStatus fields from a raw event/status dictionary."""
    return {k: copy.deepcopy(raw[k]) for k in _EXECUTION_STATUS_KEYS if k in raw}


def status_dict(
    mode: str,
    state: str,
    config: str | None = None,
    reason: str | None = None,
    message: str | None = None,
) -> dict:
    return {"mode": mode, "state": state, "config": config, "reason": reason, "message": message}


def project_resident_status(execution_status: dict | None, config: str) -> dict:
    """Projects a live resident's C++ ExecutionStatus into the GUI runtime status payload."""
    if not isinstance(execution_status, dict):
        return status_dict("hot", "ready", config) if config else status_dict("hot", "idle")
    lstate = execution_status.get("launcher_state")
    raw_cfg = execution_status.get("config")
    cfg = raw_cfg if isinstance(raw_cfg, str) and raw_cfg else config
    if lstate in ("preparing", "running", "ready"):
        return status_dict("hot", lstate, cfg)
    if lstate == "unprepared":
        return status_dict("hot", "ready", cfg) if cfg else status_dict("hot", "idle")
    if lstate == "cold_only":
        elig = execution_status.get("eligibility")
        elig_dict = elig if isinstance(elig, dict) else {}
        raw_reason = elig_dict.get("reason")
        reason = raw_reason if isinstance(raw_reason, str) and raw_reason else None
        raw_msg = elig_dict.get("message")
        message = raw_msg if isinstance(raw_msg, str) and raw_msg else None
        return status_dict("cold", "cold", cfg, reason, message)
    return status_dict("hot", "idle")


def project_runtime_status(
    *,
    resetting: bool,
    resetting_config: str | None,
    spawning_config: str | None,
    preparing_config: str | None,
    resident_active: bool,
    resident_execution_status: dict | None,
    resident_config: str,
    cold_status: tuple[str | None, str | None, str | None] | None,
) -> dict:
    """Projects ServeRuntime's transient flags, active resident, or cold fallback into a status payload."""
    if resetting:
        return status_dict("hot", "resetting", resetting_config)
    if spawning_config is not None or preparing_config is not None:
        cfg = spawning_config if spawning_config is not None else preparing_config
        return status_dict("hot", "preparing", cfg)
    if resident_active:
        return project_resident_status(resident_execution_status, resident_config)
    if cold_status is not None:
        cfg, reason, message = cold_status
        return status_dict("cold", "cold", cfg, reason, message)
    return status_dict("hot", "idle")


def accept_execution_status(
    raw: dict,
    *,
    expected_instance: object,
    current_rev: int,
    active_run_id: str | None,
    settled: bool = False,
) -> tuple[int, dict] | None:
    """Validates an incoming C++ ExecutionStatus snapshot against instance, monotonic rev, and active-run guards."""
    if not isinstance(raw, dict) or not isinstance(raw.get("launcher_state"), str):
        return None
    incoming_instance = raw.get("instance")
    if isinstance(expected_instance, str) and expected_instance:
        if not isinstance(incoming_instance, str) or incoming_instance != expected_instance:
            return None
    rev = raw.get("status_rev")
    if type(rev) is not int or rev < current_rev:
        return None
    if not settled and active_run_id is not None:
        lstate = raw.get("launcher_state")
        if lstate != "running" and raw.get("last_run_id") != active_run_id:
            return None
        active_id = raw.get("active_run_id")
        if isinstance(active_id, str) and active_id and active_id != active_run_id:
            return None
    return rev, extract_execution_status(raw)


def next_run_state(execution_status: dict | None, ev: dict) -> dict | None:
    """Returns the updated `run_state` payload for a `state` event, or None if stale or inapplicable."""
    if not isinstance(execution_status, dict):
        return None
    ev_rev = ev.get("rev")
    if type(ev_rev) is not int:
        return None
    cur_rs = execution_status.get("run_state")
    cur_rev = cur_rs.get("rev") if isinstance(cur_rs, dict) else None
    if type(cur_rev) is not int or ev_rev >= cur_rev:
        return {k: v for k, v in ev.items() if k not in ("event", "seq", "t_ms", "run")}
    return None


def track_event_seq(
    last_seq: int | None,
    ev: dict,
    *,
    has_current_run: bool,
) -> tuple[int | None, tuple[str, str, str, dict] | None]:
    """Advances the monotonic launcher event sequence counter and returns an optional `seq-gap` problem tuple."""
    ev_seq = ev.get("seq")
    if type(ev_seq) is not int or ev_seq < 0:
        return last_seq, None
    problem: tuple[str, str, str, dict] | None = None
    if last_seq is not None and has_current_run and ev_seq > last_seq + 1:
        expected = last_seq + 1
        missing = f"seq {expected}" if ev_seq == expected + 1 else f"seq {expected} to {ev_seq - 1}"
        problem = (
            "problem",
            "seq-gap",
            f"events are missing: {missing} never came from the launcher",
            {"expected": expected, "got": ev_seq},
        )
    new_last = ev_seq if last_seq is None or ev_seq > last_seq else last_seq
    return new_last, problem


def events_format_problem(hello: dict | None) -> tuple[str, str, str, dict] | None:
    """Returns an `events-format` problem tuple if `hello` declares an unsupported event format."""
    if hello is None:
        return None
    version = hello.get("vehicle_sil_events")
    if version == EVENTS_FORMAT:
        return None
    return (
        "problem",
        "events-format",
        f"the launcher writes events in format {version!r}, and this GUI reads format "
        f"{EVENTS_FORMAT}: what it shows may be wrong; use a GUI of the same vehicle-sil "
        "version as the launcher",
        {"vehicle_sil_events": version if type(version) is int else None},
    )


def extract_startup_error(ev: dict) -> str:
    """Extracts the primary error message from an unscoped startup `result` event."""
    res_obj = ev.get("result")
    msg = None
    if isinstance(res_obj, dict):
        findings = res_obj.get("findings")
        if isinstance(findings, list) and findings and isinstance(findings[0], dict):
            msg = findings[0].get("message")
    return msg if isinstance(msg, str) else "serve refused startup"


def decode_stdout_event(line: str) -> tuple[dict, int] | None:
    """Parses one non-blank stdout line as a strict JSON launcher event with its UTF-8 byte size."""
    size = len(line.encode("utf-8", "surrogatepass"))
    try:
        ev = parse_strict_json(line)
    except ValueError:
        return None
    if not isinstance(ev, dict) or not isinstance(ev.get("event"), str):
        return None
    return ev, size
