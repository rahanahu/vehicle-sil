# SPDX-License-Identifier: MIT
"""`vehicle_sil_launch serve` as a resident child process speaking Events v4 (standard library only).

    with Serve("build/.../vehicle_sil_launch", "simulation.yaml", control=True) as runner:
        prep = runner.prepare()
        with runner.start(start_paused=True) as run:
            with run.control() as c:   # bound to run.id, prepared at initial hold
                c.sim.resume()
            print(run.wait()["result"])
        with runner.start(scenario="scenarios/smoke.yaml") as run2:
            print(run2.wait()["result"])

`Serve` and `RunHandle` use only the standard library; gRPC is imported lazily when
`RunHandle.control()` is called. See docs/control-api.md.
"""
from __future__ import annotations

import collections
import copy
import hashlib
import json
import math
import os
import pathlib
import shlex
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, List, Literal, Optional, Union

from .protocol import (
    MAX_COMMAND_ID,
    MAX_COMMAND_LINE,
    REASON_REAP_UNCONFIRMED,
    REASON_REPLY_TIMEOUT_UNKNOWN,
    REASON_RUN_CHANGED,
    REASON_SEND_TIMEOUT_UNKNOWN,
    REASON_SEND_TIMEOUT_UNSENT,
    REASON_STOP_UNKNOWN,
    REASON_STREAM_POISONED,
    REASON_TIMEOUT,
    REASON_TRACE_ENABLED,
    STEP_MS_MAX,
    encode_ndjson,
    serve_prepare_command,
    serve_run_command,
    serve_run_scenario_payload,
    stop_command_line,
    validate_command_id,
    validate_initial_inputs,
    validate_ms_int,
    validate_ms_or_sim_time,
    validate_name_sequence,
    validate_peer_name,
    validate_record_after_fail_ms,
    validate_samples,
    write_request_file,
    write_scenario_file,
)
from .sim_time import SimTime

if TYPE_CHECKING:
    from .client import Control
    from .timeline import Timeline

_MAX_BAD_LINES = 64
_MAX_FINDING_DETAIL_CHARS = 500
_MAX_STDERR_CHARS = 64 * 1024
_STATUS_ENVELOPE_KEYS = frozenset(("event", "seq", "t_ms", "id"))
_CAN_MAX_BYTES_MIN = 65_536
_CAN_MAX_BYTES_MAX = 4_294_967_296
_SHA256_HEX_CHARS = frozenset("0123456789abcdef")
_PRE_START_RESULTS = frozenset(("check_failed", "usage", "unreadable"))
_POST_KILL_WAIT_S = 5.0
_CLEANUP_TIMEOUT_S = 10.0
_BLOCKED_WRITER_GRACE_S = 0.25


def execution_status(reply_or_event: Mapping[str, Any]) -> Dict[str, Any]:
    """Return the normalized `ExecutionStatus` dict from a `Serve.prepare()` / `Serve.status()`
    reply, an Events v4 `status` / `prepare` / `result` event, or an existing `ExecutionStatus` mapping."""
    if not isinstance(reply_or_event, Mapping):
        raise TypeError(f"reply_or_event must be a mapping, got {type(reply_or_event).__name__}")
    nested = reply_or_event.get("status")
    if isinstance(nested, Mapping):
        return dict(nested)
    if reply_or_event.get("event") in ("prepare", "result"):
        return {}
    return {k: v for k, v in reply_or_event.items() if k not in _STATUS_ENVELOPE_KEYS}


class ServeReply(dict):
    """`dict` subclass returned by `Serve.prepare()` and `Serve.status()`.

    100% compatible with plain `dict` indexing (`prep["status"]["launcher_state"]`,
    `st["launcher_state"]`), `isinstance(..., dict)`, equality, and `json.dumps()`, while
    exposing normalized status helpers across both reply shapes.
    """

    @property
    def execution_status(self) -> Dict[str, Any]:
        """Normalized `ExecutionStatus` dict (`launcher_state`, `eligibility`, `active_run_id`, ...)."""
        return execution_status(self)

    @property
    def launcher_state(self) -> Optional[str]:
        """Launcher lifecycle state string (e.g. `"unprepared"`, `"ready"`, `"running"`), or `None`."""
        state = self.execution_status.get("launcher_state")
        return state if isinstance(state, str) else None

    @property
    def prepared(self) -> bool:
        """Whether the launcher holds a prepared, hot-eligible configuration."""
        st = self.execution_status
        state = st.get("launcher_state")
        if state == "ready":
            elig = st.get("eligibility")
            if isinstance(elig, Mapping) and "eligible" in elig:
                return bool(elig.get("eligible"))
            return True
        if state == "running":
            elig = st.get("eligibility")
            return isinstance(elig, Mapping) and bool(elig.get("eligible"))
        return False

    @property
    def active_run_id(self) -> Optional[str]:
        """Active run ID when a run is in progress, or `None` when idle."""
        run_id = self.execution_status.get("active_run_id")
        return run_id if isinstance(run_id, str) and run_id else None


class LaunchError(Exception):
    """The launcher did not get as far as asked (the message says what it wrote)."""


def _format_finding(finding: Mapping) -> str:
    msg = str(finding.get("message") or "")
    raw_detail = finding.get("detail")
    if isinstance(raw_detail, str):
        detail = raw_detail.strip()
        if detail:
            if len(detail) > _MAX_FINDING_DETAIL_CHARS:
                head_len = _MAX_FINDING_DETAIL_CHARS * 2 // 5
                tail_len = _MAX_FINDING_DETAIL_CHARS - head_len
                detail = f"{detail[:head_len]} ... {detail[-tail_len:]}"
            return f"{msg} ({detail})" if msg else detail
    return msg


def _why(result_event: Mapping) -> str:
    result = result_event.get("result") or {}
    findings = list(result.get("findings") or []) + list((result.get("check") or {}).get("findings") or [])
    errors = [text for f in findings if f.get("severity") == "error" for text in (_format_finding(f),) if text]
    return f"result {result.get('result')!r}" + (": " + "; ".join(errors) if errors else "")


def _participant_pids(events: Iterable[Mapping[str, Any]]) -> Dict[str, int]:
    """Participant name -> PID from Events v4 `participant`/`started` events seen so far."""
    pids: Dict[str, int] = {}
    for e in events:
        if e.get("event") == "participant" and e.get("state") == "started":
            name = e.get("name")
            pid = e.get("pid")
            if isinstance(name, str) and isinstance(pid, int) and not isinstance(pid, bool):
                pids[name] = pid
    return pids


def _validate_params_require_scenario(
    params: Any,
    *,
    scenario: Any,
    allow_scenarios: Optional[bool],
) -> None:
    if params is None:
        return
    if not isinstance(params, Mapping):
        raise TypeError("params must be a mapping")
    if params and not scenario and not allow_scenarios:
        raise ValueError(
            "params overrides scenario `${name}` template variables and requires `scenario=...` "
            "(or `allow_scenarios=True` for dynamic scenarios); to set ECU `role: parameter` variables "
            "at Step 0, pass `start_paused=True` and write via `run.control()` "
            "(`c.write(updates=..., until=ms(0))`)"
        )


ConnectSelection = Union[str, Mapping[str, str]]


def _connect_intent(connect: Mapping[str, ConnectSelection]) -> dict[str, str | dict[str, str]]:
    if not isinstance(connect, Mapping):
        raise TypeError("connect must be a mapping")
    out: dict[str, str | dict[str, str]] = {}
    for network, selection in connect.items():
        if not isinstance(network, str) or not network:
            raise ValueError("each connect network must be a non-empty string")
        if isinstance(selection, str):
            out[network] = selection
        elif isinstance(selection, Mapping):
            fields = dict(selection)
            if any(side not in ("physical", "virtual") for side in fields):
                raise ValueError(f"connect[{network!r}] accepts physical and virtual fields")
            if any(not isinstance(target, str) for target in fields.values()):
                raise TypeError(f"connect[{network!r}] interface targets must be strings")
            if any(not target or target == "none" for target in fields.values()):
                raise ValueError(f"connect[{network!r}] must omit the field for an unconnected NIC")
            out[network] = fields
        else:
            raise TypeError(f"connect[{network!r}] must be a string or a mapping")
    return out


def _build_run_intent(
    *,
    request: Optional[Union[str, os.PathLike]] = None,
    intent: Optional[Mapping[str, Any]] = None,
    variant: Optional[str] = None,
    params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
    scenario: Optional[Union[str, os.PathLike]] = None,
    case: Optional[str] = None,
    disable: Sequence[str] = (),
    enable: Sequence[str] = (),
    manual: Sequence[str] = (),
    record: Sequence[str] = (),
    record_after_fail_ms: Optional[Union[int, SimTime]] = None,
    record_events: Optional[bool] = None,
    record_can: Optional[bool] = None,
    can_max_bytes: Optional[int] = None,
    connect: Optional[Mapping[str, ConnectSelection]] = None,
    time_policy: Optional[str] = None,
    speed: Optional[Union[float, int, str]] = None,
    start_paused: Optional[bool] = None,
    strict: Optional[bool] = None,
    stop_at: Optional[Union[int, SimTime]] = None,
    stop_at_ms: Optional[Union[int, SimTime]] = None,
    late_tolerance_ms: Optional[Union[int, SimTime]] = None,
    after_scenario: Optional[str] = None,
    allow_scenarios: Optional[bool] = None,
    samples: Optional[Union[Literal["every_step"], Sequence[str]]] = None,
) -> Optional[Dict[str, Any]]:
    """Validates execution-condition arguments and builds the inline `intent` dict (or `None`)."""
    disable_list = validate_name_sequence(disable, "disable")
    enable_list = validate_name_sequence(enable, "enable")
    manual_list = validate_name_sequence(manual, "manual")
    record_list = list(dict.fromkeys(validate_name_sequence(record, "record", kind="signal names")))

    has_request = request is not None
    has_intent = intent is not None
    has_kwargs = (
        any(
            v is not None
            for v in (
                variant,
                params,
                scenario,
                case,
                connect,
                time_policy,
                speed,
                start_paused,
                strict,
                stop_at,
                stop_at_ms,
                late_tolerance_ms,
                after_scenario,
                allow_scenarios,
                samples,
                record_after_fail_ms,
                record_events,
                record_can,
                can_max_bytes,
            )
        )
        or bool(disable_list or enable_list or manual_list or record_list)
    )
    if int(has_request) + int(has_intent) + int(has_kwargs) > 1:
        raise ValueError("pass at most one of request, intent, or intent keyword arguments (variant, scenario, ...)")
    if stop_at is not None and stop_at_ms is not None:
        raise ValueError("pass at most one of stop_at and stop_at_ms")

    if has_intent:
        if not isinstance(intent, Mapping):
            raise TypeError("intent must be a mapping")
        intent_dict = dict(intent)
        _validate_params_require_scenario(
            intent_dict.get("params"),
            scenario=intent_dict.get("scenario"),
            allow_scenarios=bool(intent_dict.get("allow_scenarios")),
        )
        if "samples" in intent_dict:
            intent_dict["samples"] = validate_samples(intent_dict["samples"], "samples")
        if "connect" in intent_dict:
            intent_dict["connect"] = _connect_intent(intent_dict["connect"])
        return intent_dict
    if not has_kwargs:
        return None

    intent_dict: Dict[str, Any] = {}
    if variant is not None:
        intent_dict["variant"] = variant
    if scenario is not None:
        intent_dict["scenario"] = os.fspath(scenario)
    if case is not None:
        if not isinstance(case, str):
            raise TypeError("case must be a str")
        intent_dict["case"] = case
    if params is not None:
        _validate_params_require_scenario(params, scenario=scenario, allow_scenarios=allow_scenarios)
        intent_dict["params"] = dict(params)
    if disable_list:
        intent_dict["disable"] = disable_list
    if enable_list:
        intent_dict["enable"] = enable_list
    if manual_list:
        intent_dict["manual"] = manual_list
    if record_list:
        intent_dict["record"] = record_list
    if record_after_fail_ms is not None:
        intent_dict["record_after_fail_ms"] = validate_record_after_fail_ms(record_after_fail_ms)
    if record_events is not None:
        if not isinstance(record_events, bool):
            raise TypeError("record_events must be a bool")
        intent_dict["record_events"] = record_events
    if record_can is not None:
        if not isinstance(record_can, bool):
            raise TypeError("record_can must be a bool")
        intent_dict["record_can"] = record_can
    if can_max_bytes is not None:
        if isinstance(can_max_bytes, bool) or not isinstance(can_max_bytes, int):
            raise TypeError("can_max_bytes must be an int")
        if can_max_bytes < _CAN_MAX_BYTES_MIN or can_max_bytes > _CAN_MAX_BYTES_MAX:
            raise ValueError(
                f"can_max_bytes must be between {_CAN_MAX_BYTES_MIN} and {_CAN_MAX_BYTES_MAX}, got {can_max_bytes}"
            )
        intent_dict["can_max_bytes"] = can_max_bytes
    if connect is not None:
        intent_dict["connect"] = _connect_intent(connect)
    if time_policy is not None:
        intent_dict["time_policy"] = time_policy
    if speed is not None:
        if isinstance(speed, bool):
            raise TypeError("speed cannot be a bool")
        intent_dict["speed"] = speed
    if start_paused is not None:
        if not isinstance(start_paused, bool):
            raise TypeError("start_paused must be a bool")
        intent_dict["start_paused"] = start_paused
    if strict is not None:
        if not isinstance(strict, bool):
            raise TypeError("strict must be a bool")
        intent_dict["strict"] = strict
    if stop_at is not None:
        intent_dict["stop_at_ms"] = validate_ms_or_sim_time(stop_at, "stop_at", min_ms=1, max_ms=STEP_MS_MAX)
    elif stop_at_ms is not None:
        intent_dict["stop_at_ms"] = validate_ms_or_sim_time(stop_at_ms, "stop_at_ms", min_ms=1, max_ms=STEP_MS_MAX)
    if late_tolerance_ms is not None:
        intent_dict["late_tolerance_ms"] = validate_ms_or_sim_time(
            late_tolerance_ms, "late_tolerance_ms", min_ms=0, max_ms=STEP_MS_MAX
        )
    if after_scenario is not None:
        if not isinstance(after_scenario, str):
            raise TypeError("after_scenario must be a str")
        intent_dict["after_scenario"] = after_scenario
    if allow_scenarios is not None:
        if not isinstance(allow_scenarios, bool):
            raise TypeError("allow_scenarios must be a bool")
        intent_dict["allow_scenarios"] = allow_scenarios
    if samples is not None:
        intent_dict["samples"] = validate_samples(samples, "samples")
    return intent_dict


class _PendingCommand:
    __slots__ = ("kind", "run_id", "reply", "refusal")

    def __init__(self, kind: str, run_id: Optional[str] = None) -> None:
        self.kind = kind
        self.run_id = run_id
        self.reply: Any = None
        self.refusal: Optional[dict] = None


class _SendOp:
    """One complete NDJSON frame submitted to `Serve`'s single lazy writer thread."""

    __slots__ = ("wire", "state", "error", "poisoned")

    def __init__(self, wire: bytes) -> None:
        self.wire = wire
        self.state = "queued"  # "queued" | "writing" | "flushed" | "failed" | "cancelled"
        self.error: Optional[BaseException] = None
        self.poisoned = False


def _validate_timeout(timeout: Any, name: str = "timeout") -> float:
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        raise TypeError(f"{name} must be a number")
    value = float(timeout)
    if math.isnan(value):
        raise ValueError(f"{name} must not be NaN")
    if value < 0.0:
        raise ValueError(f"{name} must be >= 0")
    return value


def _make_deadline(timeout: Any, name: str = "timeout") -> tuple[float, float]:
    value = _validate_timeout(timeout, name=name)
    if math.isinf(value):
        return value, math.inf
    return value, time.monotonic() + value


def _remaining(deadline: float) -> float:
    if math.isinf(deadline):
        return math.inf
    return deadline - time.monotonic()


def _wait_arg(left: float) -> Optional[float]:
    if math.isinf(left) or left >= threading.TIMEOUT_MAX:
        return None
    return left


class ServeError(LaunchError):
    """The resident launcher (`vehicle_sil_launch serve`) failed, timed out, or refused a command."""

    def __init__(
        self,
        message: str,
        *,
        reason: Optional[str] = None,
        command_id: Optional[int] = None,
        unsent: Optional[bool] = None,
        findings: Optional[Sequence[Mapping[str, Any]]] = None,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.command_id = command_id
        self.unsent = unsent
        self.findings: List[dict] = [copy.deepcopy(dict(f)) for f in findings] if findings else []


def _copy_serve_error(exc: ServeError) -> ServeError:
    """Return a fresh `ServeError` copy preserving structured fields for cross-thread / repeated raises."""
    return ServeError(
        str(exc),
        reason=exc.reason,
        command_id=exc.command_id,
        unsent=exc.unsent,
        findings=exc.findings,
    )


def _event_with_copied_findings(event: dict) -> dict:
    copied = dict(event)
    if "findings" in copied:
        copied["findings"] = copy.deepcopy(copied["findings"])
    return copied


def _refusal_findings(event: Mapping[str, Any]) -> Optional[List[Mapping[str, Any]]]:
    raw = event.get("findings")
    if isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)):
        return [f for f in raw if isinstance(f, Mapping)]
    return None


def _encode_ndjson(payload: Mapping[str, Any]) -> bytes:
    try:
        return encode_ndjson(payload)
    except (TypeError, ValueError) as exc:
        raise ServeError(f"invalid command payload: {exc}") from exc


def _startup_failure_reason(result_event: Mapping[str, Any]) -> Optional[str]:
    res = result_event.get("result") or {}
    findings = list(res.get("findings") or []) + list((res.get("check") or {}).get("findings") or [])
    for finding in findings:
        if finding.get("code") == REASON_TRACE_ENABLED:
            return REASON_TRACE_ENABLED
    reason = res.get("result")
    return reason if isinstance(reason, str) else None


def _iter_result_findings(result_obj: Mapping[str, Any]) -> List[Mapping[str, Any]]:
    out: List[Mapping[str, Any]] = []
    raw_findings = result_obj.get("findings")
    if isinstance(raw_findings, Sequence) and not isinstance(raw_findings, (str, bytes)):
        for f in raw_findings:
            if isinstance(f, Mapping):
                out.append(f)
    check_obj = result_obj.get("check")
    if isinstance(check_obj, Mapping):
        raw_check_findings = check_obj.get("findings")
        if isinstance(raw_check_findings, Sequence) and not isinstance(raw_check_findings, (str, bytes)):
            for f in raw_check_findings:
                if isinstance(f, Mapping):
                    out.append(f)
    return out


def _is_timeline_setup_failure(finding: Mapping[str, Any]) -> bool:
    code = finding.get("code")
    if code is not None and code != "setup":
        return False
    msg = _format_finding(finding).lower().strip()
    if not msg:
        return False
    setup_prefix = "cannot set up the simulation: "
    if msg.startswith(setup_prefix):
        msg = msg[len(setup_prefix):]
    return msg.startswith("cannot write the timeline ") or msg.startswith("cannot write the can log ")


def _exact_str(value: str) -> str:
    return value if type(value) is str else str.__str__(value)


def _exact_int(value: int) -> int:
    return value if type(value) is int else int.__int__(value)


@dataclass(frozen=True, slots=True)
class _TimelineAttribution:
    """Immutable primitive-only snapshot of settled `result` timeline attribution facts."""

    valid_payload: bool
    run_status_repr: str = "None"
    write_error_detail: Optional[str] = None
    setup_error_detail: Optional[str] = None
    timeline_missing: bool = False
    timeline_raw: Optional[str] = None
    timeline_invalid_repr: Optional[str] = None
    content_state: str = "missing"
    content_type_name: Optional[str] = None
    invalid_bytes_repr: Optional[str] = None
    invalid_sha256_repr: Optional[str] = None
    expected_bytes: Optional[int] = None
    expected_sha256: Optional[str] = None


def _capture_timeline_attribution(result_obj: Any) -> _TimelineAttribution:
    """Extract immutable timeline attribution facts from a settled `result` payload."""
    if not isinstance(result_obj, Mapping):
        return _TimelineAttribution(valid_payload=False)

    findings = _iter_result_findings(result_obj)
    for finding in findings:
        if finding.get("code") == "timeline-write":
            detail = _exact_str(_format_finding(finding) or "timeline-write")
            return _TimelineAttribution(valid_payload=True, write_error_detail=detail)

    run_status = result_obj.get("result")
    if run_status == "setup_failed":
        for finding in findings:
            if _is_timeline_setup_failure(finding):
                detail = _exact_str(_format_finding(finding) or "setup failed while opening timeline")
                return _TimelineAttribution(valid_payload=True, setup_error_detail=detail)

    res_tl = result_obj.get("timeline")
    if res_tl is None or (isinstance(res_tl, str) and _exact_str(res_tl) == ""):
        return _TimelineAttribution(
            valid_payload=True,
            run_status_repr=_exact_str(repr(run_status)),
            timeline_missing=True,
        )
    if not isinstance(res_tl, str):
        return _TimelineAttribution(
            valid_payload=True,
            timeline_invalid_repr=_exact_str(repr(res_tl)),
        )
    tl_exact = _exact_str(res_tl)
    if "\x00" in tl_exact:
        return _TimelineAttribution(
            valid_payload=True,
            timeline_invalid_repr=_exact_str(repr(tl_exact)),
        )

    content_meta = result_obj.get("timeline_content")
    if content_meta is None:
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="missing",
        )
    if not isinstance(content_meta, Mapping):
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="not_mapping",
            content_type_name=_exact_str(type(content_meta).__name__),
        )

    expected_bytes = content_meta.get("bytes")
    if isinstance(expected_bytes, bool) or not isinstance(expected_bytes, int):
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="invalid_bytes",
            invalid_bytes_repr=_exact_str(repr(expected_bytes)),
        )
    bytes_exact = _exact_int(expected_bytes)
    if bytes_exact <= 0:
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="invalid_bytes",
            invalid_bytes_repr=_exact_str(repr(bytes_exact)),
        )

    expected_sha256 = content_meta.get("sha256")
    if not isinstance(expected_sha256, str):
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="invalid_sha256",
            invalid_sha256_repr=_exact_str(repr(expected_sha256)),
        )
    sha_exact = _exact_str(expected_sha256)
    if len(sha_exact) != 64 or not all(ch in _SHA256_HEX_CHARS for ch in sha_exact):
        return _TimelineAttribution(
            valid_payload=True,
            timeline_raw=tl_exact,
            content_state="invalid_sha256",
            invalid_sha256_repr=_exact_str(repr(sha_exact)),
        )

    return _TimelineAttribution(
        valid_payload=True,
        timeline_raw=tl_exact,
        content_state="ok",
        expected_bytes=bytes_exact,
        expected_sha256=sha_exact,
    )


@dataclass(frozen=True, slots=True)
class _ReapEvidence:
    """Immutable primitive-only snapshot of owned-process reaping verification at `result` receipt."""

    confirmed: bool
    detail: str = ""


class _StopAlreadySettled(Exception):
    """Internal sentinel: the run settled with a `result` event before a queued stop began writing."""


def _capture_reap_evidence(result_obj: Any, started_names: frozenset[str]) -> _ReapEvidence:
    """Verify authoritative owned-participant termination and reaping evidence from a settled `result`."""
    if not isinstance(result_obj, Mapping):
        return _ReapEvidence(False, "result event has no valid result payload")

    top_reap_unconfirmed = result_obj.get("reap_unconfirmed")
    if top_reap_unconfirmed is True:
        return _ReapEvidence(
            False,
            "launcher reported unconfirmed child reaping (managed fault simulator or child tree remained active)",
        )
    if top_reap_unconfirmed is not None and top_reap_unconfirmed is not False:
        return _ReapEvidence(
            False,
            f"result payload has invalid 'reap_unconfirmed' flag {top_reap_unconfirmed!r}",
        )

    result_status = result_obj.get("result")
    if not isinstance(result_status, str) or not _exact_str(result_status):
        return _ReapEvidence(False, f"result payload has invalid 'result' status {result_status!r}")
    status_exact = _exact_str(result_status)

    raw_participants = result_obj.get("participants")
    if (
        raw_participants is None
        or isinstance(raw_participants, (str, bytes))
        or not isinstance(raw_participants, Sequence)
    ):
        return _ReapEvidence(False, "result payload is missing 'participants' termination report")

    simulation = result_obj.get("simulation")
    end = result_obj.get("end")
    if simulation is None and end is None:
        if status_exact in _PRE_START_RESULTS:
            for finding in _iter_result_findings(result_obj):
                if finding.get("code") == "internal":
                    return _ReapEvidence(
                        False,
                        f"run result {status_exact!r} reported an internal error finding "
                        f"with missing execution termination state",
                    )
            if started_names:
                return _ReapEvidence(
                    False,
                    f"pre-start result {status_exact!r} conflicts with started participants {sorted(started_names)}",
                )
            if len(raw_participants) == 0:
                return _ReapEvidence(True)
        else:
            return _ReapEvidence(
                False,
                f"run result {status_exact!r} is missing execution termination state "
                f"(simulation/end null; internal error or truncated report)",
            )
    elif not isinstance(simulation, str) or not _exact_str(simulation):
        return _ReapEvidence(False, f"result payload has invalid 'simulation' state {simulation!r}")
    elif not isinstance(end, str) or not _exact_str(end):
        return _ReapEvidence(False, f"result payload has invalid 'end' state {end!r}")

    seen_names: set[str] = set()
    problems: List[str] = []
    for idx, entry in enumerate(raw_participants):
        if not isinstance(entry, Mapping):
            problems.append(f"participants[{idx}] is not a mapping")
            continue
        name = entry.get("name")
        enabled = entry.get("enabled")
        manual = entry.get("manual")
        ended = entry.get("ended")
        left_processes = entry.get("left_processes")
        if not isinstance(name, str) or not _exact_str(name):
            problems.append(f"participants[{idx}] has invalid name {name!r}")
            continue
        name_exact = _exact_str(name)
        if name_exact in seen_names:
            problems.append(f"duplicate participant entry {name_exact!r}")
            continue
        seen_names.add(name_exact)
        if not isinstance(enabled, bool) or not isinstance(manual, bool):
            problems.append(f"participant {name_exact!r} has invalid enabled/manual flags")
            continue
        if not isinstance(ended, str) or not _exact_str(ended):
            problems.append(f"participant {name_exact!r} has invalid ended state {ended!r}")
            continue
        ended_exact = _exact_str(ended)
        if not isinstance(left_processes, bool):
            problems.append(f"participant {name_exact!r} is missing valid left_processes boolean")
            continue
        entry_reap_unconfirmed = entry.get("reap_unconfirmed")
        if entry_reap_unconfirmed is True:
            problems.append(
                f"participant {name_exact!r}: reap_unconfirmed=true "
                f"(process or descendants remained active after shutdown/kill)"
            )
            continue
        if entry_reap_unconfirmed is not None and entry_reap_unconfirmed is not False:
            problems.append(
                f"participant {name_exact!r} has invalid reap_unconfirmed flag {entry_reap_unconfirmed!r}"
            )
            continue
        if manual or not enabled:
            if name_exact in started_names:
                problems.append(
                    f"participant {name_exact!r} was reported started by launcher but marked "
                    f"enabled={enabled}, manual={manual}"
                )
            continue
        # Launcher-owned participant candidate (enabled=True, manual=False).
        if ended_exact == "not_started":
            if name_exact in started_names:
                problems.append(
                    f"participant {name_exact!r} was started by launcher but reported ended='not_started'"
                )
        elif ended_exact in ("exited", "stopped"):
            exit_code = entry.get("exit_code")
            sig = entry.get("signal")
            has_exit_code = isinstance(exit_code, int) and not isinstance(exit_code, bool)
            has_signal = isinstance(sig, str) and bool(_exact_str(sig))
            if not (has_exit_code or has_signal):
                problems.append(
                    f"participant {name_exact!r} reported ended={ended_exact!r} without exit_code or signal"
                )
        elif ended_exact == "killed":
            pass
        else:
            problems.append(f"participant {name_exact!r} has unrecognized ended state {ended_exact!r}")

    for started in sorted(started_names):
        if started not in seen_names:
            problems.append(f"started participant {started!r} is missing from result participants report")

    if problems:
        return _ReapEvidence(False, "; ".join(problems))
    return _ReapEvidence(True)


class RunHandle:
    """One run inside a resident `Serve` launcher (`run_id` bound).

    When running with `allow_scenarios=True`, call `run.wait_for_event("state", phase="running")`
    before `run.run_scenario()`. With `start_paused=True`, the run holds before step 0 in
    `phase="waiting"`: resume via `c.sim.resume()` (from `run.control()`) or
    `run.send({"command": "resume"})` **before** `run.wait_for_event("state", phase="running")`
    so the wait does not hang and the dynamic scenario can advance (calling `step()` leaves
    step-0 hold but keeps the simulation paused).
    """

    def __init__(self, serve: "Serve", run_id: str, run_start_event: dict) -> None:
        self._serve = serve
        self._id = run_id
        self.start_event: dict = run_start_event
        self._events: List[dict] = [run_start_event]
        self._result_event: Optional[dict] = None
        self._timeline_attribution: Optional[_TimelineAttribution] = None
        self._started_participants: Dict[str, Optional[int]] = {}
        self._reap_evidence: Optional[_ReapEvidence] = None
        self._reap_error_reported: bool = False
        self._stop_state: str = "idle"  # "idle" | "pending" | "accepted" | "unknown"
        self._stop_force: bool = False
        self._stop_reply: Optional[dict] = None
        self._stop_error: Optional[ServeError] = None
        self._stop_generation: int = 0
        self._scenario_starts: Dict[int, dict] = {}
        self._scenario_results: Dict[int, dict] = {}
        self._unconsumed_scenario_results: collections.deque[int] = collections.deque()
        self.result: Optional[dict] = None
        self.status: Optional[dict] = None
        self.launcher_ends: Optional[bool] = None
        self._requested_timeline_raw: Optional[str] = None
        self._requested_timeline_abs: Optional[str] = None
        raw_sp = run_start_event.get("start_paused")
        self._start_paused: Optional[bool] = raw_sp if isinstance(raw_sp, bool) else None
        self._initial_prep_done: bool = False
        self._startup_cancels: List[Callable[[], None]] = []

    @property
    def id(self) -> str:
        """Unique ID of this run (as reported in `run_start` and used for `Control(run=...)`)."""
        return self._id

    @property
    def result_event(self) -> Optional[dict]:
        """The full Events v4 `result` event dict once the run finishes, or `None`."""
        with self._serve._changed:
            return self._result_event

    @property
    def events(self) -> List[dict]:
        """All Events v4 events recorded for this run so far, as dicts."""
        with self._serve._changed:
            return list(self._events)

    @property
    def participant_pids(self) -> Dict[str, int]:
        """Mapping of participant name -> PID from Events v4 `participant`/`started` events seen so far."""
        with self._serve._changed:
            return _participant_pids(self._events)

    def _append_event(self, event: dict, keep_logs: bool) -> None:
        if keep_logs or event.get("event") != "log":
            self._events.append(event)

    def _record_scenario_start(self, event: dict) -> None:
        sid = event.get("scenario_id")
        if isinstance(sid, int) and not isinstance(sid, bool):
            self._scenario_starts[sid] = _event_with_copied_findings(event)

    def _record_scenario_result(self, event: dict) -> None:
        sid = event.get("scenario_id")
        if isinstance(sid, int) and not isinstance(sid, bool) and sid >= 1:
            if sid not in self._scenario_results:
                self._unconsumed_scenario_results.append(sid)
            self._scenario_results[sid] = event

    def _scenario_result_with_findings(self, scenario_id: int) -> dict:
        result_ev = dict(self._scenario_results[scenario_id])
        start_ev = self._scenario_starts.get(scenario_id)
        raw_findings = start_ev.get("findings") if isinstance(start_ev, Mapping) else None
        if isinstance(raw_findings, Sequence) and not isinstance(raw_findings, (str, bytes)):
            result_ev["findings"] = [
                copy.deepcopy(dict(f)) if isinstance(f, Mapping) else copy.deepcopy(f)
                for f in raw_findings
            ]
        else:
            result_ev["findings"] = []
        return result_ev

    def run_scenario(
        self,
        *,
        scenario: Optional[Union[str, os.PathLike]] = None,
        yaml: Optional[str] = None,
        case: Optional[str] = None,
        params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
        cli_params: Optional[Mapping[str, str]] = None,
        files_beside: Optional[Union[str, os.PathLike]] = None,
        wait: bool = False,
        id: Optional[int] = None,
        timeout: float = 30.0,
    ) -> dict:
        """Start a dynamic scenario inside this run (`run_scenario` command).

        Call `wait_for_event("state", phase="running")` after starting a run with
        `allow_scenarios=True` before calling `run_scenario()`. With `start_paused=True`,
        the run holds before step 0 in `phase="waiting"`: resume via `c.sim.resume()` (from
        `control()`) or `send({"command": "resume"})` **before**
        `wait_for_event("state", phase="running")` so the wait does not hang and the dynamic
        scenario can advance (calling `step()` leaves step-0 hold but keeps the simulation
        paused).

        Returns the `scenario_start` event dict if `wait=False`, or waits for and
        returns the matching `scenario_result` event dict if `wait=True`.
        """
        self._serve._check_not_reader_thread("RunHandle.run_scenario()")
        if not isinstance(wait, bool):
            raise TypeError("wait must be a bool")
        timeout_val, deadline = _make_deadline(timeout)
        explicit_id = validate_command_id(id) if id is not None else None
        payload = serve_run_scenario_payload(
            run_id=self._id,
            command_id=explicit_id,
            scenario=scenario,
            yaml=yaml,
            case=case,
            params=params,
            cli_params=cli_params,
            files_beside=files_beside,
        )

        cmd_id: Optional[int] = explicit_id

        def _abort_if_run_ended_locked() -> None:
            if self._result_event is not None:
                raise ServeError(
                    f"run {self._id} has already ended: {_why(self._result_event)}",
                    reason="not-running",
                    command_id=cmd_id,
                    unsent=True,
                )
            if self._serve._ended:
                raise ServeError(
                    f"vehicle_sil_launch serve has ended{self._serve._exit_context_locked()}",
                    reason="not-running",
                    command_id=cmd_id,
                    unsent=True,
                )

        with self._serve._changed:
            _abort_if_run_ended_locked()
            if explicit_id is None:
                cmd_id = self._serve._claim_command_id_locked(None)
            else:
                self._serve._check_command_id_locked(explicit_id)
                cmd_id = explicit_id
        payload["id"] = cmd_id

        line_bytes = _encode_ndjson(payload)
        temp_scenario_path: Optional[str] = None
        if len(line_bytes) > MAX_COMMAND_LINE:
            if yaml is None:
                raise ServeError("run_scenario command exceeds 64 KiB line limit", reason="invalid-command")
            try:
                temp_scenario_path = str(write_scenario_file(yaml, prefix="vehicle-sil-serve-scenario-"))
            except (TypeError, ValueError) as exc:
                raise ServeError(f"invalid command payload: {exc}") from exc
            with self._serve._changed:
                self._serve._temp_files.add(temp_scenario_path)
            spilled_files_beside = files_beside if files_beside is not None else self._serve._config_dir
            try:
                spilled_payload = serve_run_scenario_payload(
                    run_id=self._id,
                    command_id=cmd_id,
                    scenario=temp_scenario_path,
                    case=case,
                    params=params,
                    cli_params=cli_params,
                    files_beside=spilled_files_beside,
                )
                line_bytes = _encode_ndjson(spilled_payload)
            except BaseException:
                self._serve._unlink_temp(temp_scenario_path)
                raise
            if len(line_bytes) > MAX_COMMAND_LINE:
                self._serve._unlink_temp(temp_scenario_path)
                raise ServeError("run_scenario command exceeds 64 KiB line limit", reason="invalid-command")

        try:
            with self._serve._changed:
                _abort_if_run_ended_locked()
                if explicit_id is not None:
                    self._serve._claim_command_id_locked(explicit_id)
                slot = self._serve._register_pending_locked(cmd_id, "run_scenario", run_id=self._id)
        except BaseException:
            self._serve._unlink_temp(temp_scenario_path)
            raise

        temp_to_delete: Optional[str] = None
        start_event: Optional[dict] = None
        write_started = [False]
        try:
            try:
                self._serve._send_frame(
                    line_bytes + b"\n",
                    deadline=deadline,
                    timeout_label=timeout_val,
                    op_name=f"run {self._id}: run_scenario",
                    command_id=cmd_id,
                    abort_check_locked=_abort_if_run_ended_locked,
                    write_started_out=write_started,
                )
            except ServeError as exc:
                if exc.unsent is True:
                    temp_to_delete = temp_scenario_path
                    temp_scenario_path = None
                raise
            except BaseException:
                if not write_started[0]:
                    temp_to_delete = temp_scenario_path
                    temp_scenario_path = None
                raise

            with self._serve._changed:
                while True:
                    if slot.reply is not None:
                        start_event = _event_with_copied_findings(slot.reply) if not wait else slot.reply
                        temp_to_delete = temp_scenario_path
                        temp_scenario_path = None
                        break
                    if slot.refusal is not None:
                        ev = slot.refusal
                        temp_to_delete = temp_scenario_path
                        temp_scenario_path = None
                        raise ServeError(
                            ev.get("message") or f"run_scenario refused ({ev.get('reason')})",
                            reason=ev.get("reason"),
                            command_id=cmd_id,
                            findings=_refusal_findings(ev),
                        )
                    if self._result_event is not None:
                        temp_to_delete = temp_scenario_path
                        temp_scenario_path = None
                        raise ServeError(
                            f"run {self._id} ended before starting scenario: {_why(self._result_event)}",
                            reason="not-running",
                            command_id=cmd_id,
                        )
                    if self._serve._ended:
                        temp_to_delete = temp_scenario_path
                        temp_scenario_path = None
                        raise ServeError(
                            f"vehicle_sil_launch serve ended before answering run_scenario"
                            f"{self._serve._exit_context_locked()}",
                            command_id=cmd_id,
                        )
                    left = _remaining(deadline)
                    if left <= 0:
                        raise ServeError(
                            f"run {self._id}: run_scenario did not answer within {timeout_val} s "
                            f"(command id {cmd_id}; outcome unknown)",
                            reason=REASON_REPLY_TIMEOUT_UNKNOWN,
                            command_id=cmd_id,
                            unsent=False,
                        )
                    self._serve._changed.wait(_wait_arg(left))
        finally:
            with self._serve._changed:
                if self._serve._pending.get(cmd_id) is slot:
                    self._serve._pending.pop(cmd_id, None)
            self._serve._unlink_temp(temp_to_delete)

        assert start_event is not None
        if not wait:
            return start_event
        scenario_id = start_event.get("scenario_id")
        if isinstance(scenario_id, bool) or not isinstance(scenario_id, int) or scenario_id < 1:
            raise ServeError(f"run {self._id}: scenario_start event missing valid scenario_id", command_id=cmd_id)
        return self._wait_scenario_until(scenario_id, deadline=deadline, timeout_label=timeout_val)

    def _wait_scenario_until(
        self,
        scenario_id: Optional[int],
        *,
        deadline: float,
        timeout_label: float,
    ) -> dict:
        with self._serve._changed:
            while True:
                if scenario_id is not None:
                    if scenario_id in self._scenario_results:
                        try:
                            self._unconsumed_scenario_results.remove(scenario_id)
                        except ValueError:
                            pass
                        return self._scenario_result_with_findings(scenario_id)
                elif self._unconsumed_scenario_results:
                    sid = self._unconsumed_scenario_results.popleft()
                    return self._scenario_result_with_findings(sid)
                if self._result_event is not None or self._serve._ended:
                    target = f"scenario #{scenario_id}" if scenario_id is not None else "next scenario"
                    if self._result_event is not None:
                        why = _why(self._result_event)
                    else:
                        why = f"its events ended{self._serve._exit_context_locked()}"
                    raise ServeError(f"run {self._id} ended without a scenario_result for {target}: {why}")
                left = _remaining(deadline)
                if left <= 0:
                    target = f"scenario #{scenario_id}" if scenario_id is not None else "next scenario"
                    raise ServeError(
                        f"run {self._id}: no scenario_result for {target} within {timeout_label} s",
                        reason=REASON_TIMEOUT,
                    )
                self._serve._changed.wait(_wait_arg(left))

    def wait_scenario(self, scenario_id: Optional[int] = None, timeout: float = 60.0) -> dict:
        """Wait for a dynamic scenario's `scenario_result` event (buffered per `scenario_id`)."""
        self._serve._check_not_reader_thread("RunHandle.wait_scenario()")
        if scenario_id is not None:
            if isinstance(scenario_id, bool) or not isinstance(scenario_id, int):
                raise TypeError("scenario_id must be an int or None")
            if scenario_id < 1:
                raise ValueError("scenario_id must be >= 1")
        timeout_val, deadline = _make_deadline(timeout)
        return self._wait_scenario_until(scenario_id, deadline=deadline, timeout_label=timeout_val)

    def _wait_for_event_until(
        self,
        event: str,
        *,
        deadline: float,
        timeout_label: float,
        after: Optional[Mapping] = None,
        **keys,
    ) -> dict:
        after_seq = -1 if after is None else after["seq"]
        with self._serve._changed:
            while True:
                for e in self._events:
                    if (
                        e.get("seq", -1) > after_seq
                        and e.get("event") == event
                        and all(e.get(k) == v for k, v in keys.items())
                    ):
                        return e
                keys_suffix = f" {keys}" if keys else ""
                if self._result_event is not None or self._serve._ended:
                    if self._result_event is not None:
                        why = _why(self._result_event)
                    else:
                        why = f"its events ended{self._serve._exit_context_locked()}"
                    raise ServeError(f"run {self._id} wrote no {event} event{keys_suffix}: {why}")
                self._serve._check_not_reader_thread(f"RunHandle.wait_for_event({event!r})")
                left = _remaining(deadline)
                if left <= 0:
                    raise ServeError(
                        f"run {self._id}: no {event} event{keys_suffix} within {timeout_label} s",
                        reason=REASON_TIMEOUT,
                    )
                self._serve._changed.wait(_wait_arg(left))

    def wait_for_event(self, event: str, timeout: float = 60.0, after: Optional[Mapping] = None, **keys) -> dict:
        """The first event of this run named `event` whose keys have the values in `keys`."""
        timeout_val, deadline = _make_deadline(timeout)
        return self._wait_for_event_until(
            event,
            deadline=deadline,
            timeout_label=timeout_val,
            after=after,
            **keys,
        )

    def _startup_run_ended_reason_locked(self) -> Optional[str]:
        if self._result_event is not None:
            return f"run {self._id} ended ({_why(self._result_event)})"
        if self._serve._ended:
            return f"vehicle_sil_launch serve ended{self._serve._exit_context_locked()}"
        return None

    def _startup_run_ended_reason(self) -> Optional[str]:
        with self._serve._changed:
            return self._startup_run_ended_reason_locked()

    def _register_startup_cancel(self, cancel_fn: Callable[[], None]) -> Callable[[], None]:
        already_ended = False
        with self._serve._changed:
            if self._result_event is not None or self._serve._ended:
                already_ended = True
            else:
                self._startup_cancels.append(cancel_fn)
        if already_ended:
            try:
                cancel_fn()
            except Exception:
                pass
            return lambda: None

        def _unregister() -> None:
            with self._serve._changed:
                try:
                    self._startup_cancels.remove(cancel_fn)
                except ValueError:
                    pass

        return _unregister

    @property
    def address(self) -> str:
        """Where this run's Control Server listens (waits for the `control_server` event)."""
        return self.wait_for_event("control_server")["address"]

    def control(self, *, timeout: Optional[float] = None, **options: Any) -> "Control":
        """Connect a prepared gRPC `Control` client bound to this run (`run=self.id`).

        Uses one shared monotonic deadline (`timeout`, default 60.0 s) across waiting for the
        `control_server` event, Ping protocol/release/run verification, a single short-lived
        Watch (confirming `StartCatalog`, `initial_done`, live matching `PeerInfo` definitions,
        and on the first `control()` of an authoritative `run_start.start_paused=True` run,
        actual initial pre-step-0 holding), definition freezing, and final readiness commit.
        On any failure or timeout, the newly created channel is closed before raising.
        """
        if "run" in options:
            raise TypeError("control() binds to this run itself: do not pass run=...")
        self._serve._check_not_reader_thread("RunHandle.control()")
        prep_timeout = 60.0 if timeout is None else timeout
        timeout_val, deadline = _make_deadline(prep_timeout)
        with self._serve._changed:
            pre_ended = self._startup_run_ended_reason_locked()
            pre_prep_done = self._initial_prep_done
            pre_start_paused = self._start_paused
        if pre_ended is None and not pre_prep_done and pre_start_paused is None:
            raise ServeError(
                f"run {self._id}: run_start event did not report a boolean 'start_paused' state",
                reason="unknown-start-paused",
            )
        ev = self._wait_for_event_until("control_server", deadline=deadline, timeout_label=timeout_val)
        addr = ev["address"]
        with self._serve._changed:
            ended_reason = self._startup_run_ended_reason_locked()
            initial_prep_done = self._initial_prep_done
            start_paused = self._start_paused
        if ended_reason is not None:
            raise ServeError(f"run {self._id} ended before control startup preparation: {ended_reason}")
        if initial_prep_done:
            require_initial_hold = False
        else:
            assert start_paused is not None
            require_initial_hold = start_paused
        from .client import Control

        ctrl_options = dict(options)
        if timeout is not None and not math.isinf(timeout_val) and timeout_val > 0:
            ctrl_options["timeout"] = timeout_val
        ctrl = Control(addr, run=self._id, **ctrl_options)
        try:
            ctrl._prepare_startup(
                deadline=deadline,
                timeout_label=timeout_val,
                require_initial_hold=require_initial_hold,
                check_run_ended=self._startup_run_ended_reason,
                register_cancel=self._register_startup_cancel,
            )
            with self._serve._changed:
                ended_reason = self._startup_run_ended_reason_locked()
                if ended_reason is not None:
                    raise ServeError(
                        f"run {self._id} ended during control startup preparation: {ended_reason}"
                    )
                if _remaining(deadline) <= 0:
                    from .client import ControlError
                    import grpc

                    raise ControlError(
                        grpc.StatusCode.DEADLINE_EXCEEDED,
                        f"control startup preparation timed out after {timeout_val} s",
                    )
                self._initial_prep_done = True
            return ctrl
        except BaseException:
            ctrl.close()
            raise

    def timeline(self) -> "Timeline":
        """Load and verify the recorded `Timeline` attributed to this run.

        Verifies both that this run settled with a successful timeline recording (R1) and that the
        opened file bytes match the settled `result["timeline_content"]` `bytes` and `sha256`
        digest from a single open file descriptor with zero path re-opens (R2). Attribution facts
        are captured immutably from the settled `result` event before `on_event` runs, so later
        mutations to public result or event dicts cannot alter verification. If the timeline
        declares a sibling `.canlog` sidecar, lazy CAN reads also require `can_log.bytes` and
        `can_log.sha256` verification.

        Raises `ServeError` (a subclass of `LaunchError`) with a structured `reason`
        (`"run-not-finished"`, `"no-result"`, `"timeline-write"`, `"no-timeline"`,
        `"timeline-path-mismatch"`, `"unverified-timeline"`, `"timeline-missing"`,
        `"timeline-read"`, or `"record-replaced"`), or `TimelineError` if the verified bytes are
        not valid UTF-8 / timeline JSON.
        """
        with self._serve._changed:
            attr = self._timeline_attribution
            serve_ended = self._serve._ended
            exit_context = self._serve._exit_context_locked() if serve_ended and attr is None else ""
            req_raw = self._requested_timeline_raw
            req_abs = self._requested_timeline_abs

        if attr is None:
            if not serve_ended:
                hint = f" (timeline file {req_abs!r} is not ready)" if req_abs is not None else ""
                raise ServeError(
                    f"run {self._id} has not finished yet{hint}: call wait() first",
                    reason="run-not-finished",
                )
            raise ServeError(
                f"run {self._id} ended without a settled result event{exit_context}",
                reason="no-result",
            )

        if not attr.valid_payload:
            raise ServeError(
                f"run {self._id} result event has no valid result payload",
                reason="no-result",
            )

        if attr.write_error_detail is not None:
            raise ServeError(
                f"run {self._id} failed to write its timeline: {attr.write_error_detail}",
                reason="timeline-write",
            )
        if attr.setup_error_detail is not None:
            raise ServeError(
                f"run {self._id} failed to open/write its timeline during setup: {attr.setup_error_detail}",
                reason="timeline-write",
            )

        if attr.timeline_missing:
            if req_raw is None:
                raise ServeError(
                    f"run {self._id} has no timeline: pass timeline=<path> to start() / Launch() to record one",
                    reason="no-timeline",
                )
            raise ServeError(
                f"run {self._id} wrote no timeline (result {attr.run_status_repr}; requested {req_raw!r})",
                reason="no-timeline",
            )
        if attr.timeline_raw is None:
            raise ServeError(
                f"run {self._id} reported an invalid timeline path {attr.timeline_invalid_repr}",
                reason="unverified-timeline",
            )

        try:
            actual_abs = self._serve._resolve_child_path(attr.timeline_raw)
        except ValueError as exc:
            raise ServeError(
                f"run {self._id} reported an invalid timeline path {attr.timeline_raw!r}: {exc}",
                reason="unverified-timeline",
            ) from exc

        if req_abs is not None and os.path.normcase(actual_abs) != os.path.normcase(req_abs):
            raise ServeError(
                f"run {self._id} reported timeline path {actual_abs!r}, which does not match "
                f"requested path {req_abs!r}",
                reason="timeline-path-mismatch",
            )

        if attr.content_state == "missing":
            raise ServeError(
                f"run {self._id} result is missing 'timeline_content' verification digest for {actual_abs!r}; "
                f"use Timeline.load(path) explicitly to read unverified offline files",
                reason="unverified-timeline",
            )
        if attr.content_state == "not_mapping":
            raise ServeError(
                f"run {self._id} result has invalid 'timeline_content' metadata "
                f"(expected mapping, got {attr.content_type_name})",
                reason="unverified-timeline",
            )
        if attr.content_state == "invalid_bytes":
            raise ServeError(
                f"run {self._id} result has invalid 'timeline_content.bytes': {attr.invalid_bytes_repr}",
                reason="unverified-timeline",
            )
        if attr.content_state == "invalid_sha256":
            raise ServeError(
                f"run {self._id} result has invalid 'timeline_content.sha256': {attr.invalid_sha256_repr}",
                reason="unverified-timeline",
            )

        assert attr.expected_bytes is not None and attr.expected_sha256 is not None
        expected_bytes = attr.expected_bytes
        expected_sha256 = attr.expected_sha256

        open_flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(actual_abs, open_flags)
        except FileNotFoundError as exc:
            raise ServeError(
                f"timeline file {actual_abs!r} for run {self._id} is missing: {exc}",
                reason="timeline-missing",
            ) from exc
        except OSError as exc:
            raise ServeError(
                f"cannot open timeline file {actual_abs!r} for run {self._id}: {exc}",
                reason="timeline-read",
            ) from exc

        try:
            fh = os.fdopen(fd, "rb", buffering=0)
        except OSError as exc:
            try:
                os.close(fd)
            except OSError:
                pass
            raise ServeError(
                f"cannot open timeline file {actual_abs!r} for run {self._id}: {exc}",
                reason="timeline-read",
            ) from exc
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise

        with fh:
            try:
                st = os.fstat(fh.fileno())
            except OSError as exc:
                raise ServeError(
                    f"cannot stat timeline file {actual_abs!r} for run {self._id}: {exc}",
                    reason="timeline-read",
                ) from exc
            if not stat.S_ISREG(st.st_mode):
                raise ServeError(
                    f"timeline path {actual_abs!r} for run {self._id} is not a regular file",
                    reason="timeline-read",
                )
            if st.st_size != expected_bytes:
                raise ServeError(
                    f"timeline file {actual_abs!r} for run {self._id} was replaced or modified "
                    f"(expected {expected_bytes} bytes, found {st.st_size} bytes)",
                    reason="record-replaced",
                )
            buf = bytearray(expected_bytes + 1)
            mv = memoryview(buf)
            total = 0
            try:
                while total <= expected_bytes:
                    n = fh.readinto(mv[total:])
                    if n is None:
                        raise ServeError(
                            f"non-blocking read returned EAGAIN for timeline file {actual_abs!r} of run {self._id}",
                            reason="timeline-read",
                        )
                    if n == 0:
                        break
                    total += n
            except OSError as exc:
                raise ServeError(
                    f"cannot read timeline file {actual_abs!r} for run {self._id}: {exc}",
                    reason="timeline-read",
                ) from exc
            finally:
                mv.release()
            if total != expected_bytes:
                raise ServeError(
                    f"timeline file {actual_abs!r} for run {self._id} was replaced or modified while reading "
                    f"(expected {expected_bytes} bytes, read {total} bytes)",
                    reason="record-replaced",
                )
            try:
                st_after = os.fstat(fh.fileno())
            except OSError as exc:
                raise ServeError(
                    f"cannot stat timeline file {actual_abs!r} for run {self._id}: {exc}",
                    reason="timeline-read",
                ) from exc
            if st_after.st_size != expected_bytes:
                raise ServeError(
                    f"timeline file {actual_abs!r} for run {self._id} changed size while reading "
                    f"(expected {expected_bytes} bytes, found {st_after.st_size} bytes)",
                    reason="record-replaced",
                )

        del buf[expected_bytes:]
        actual_sha = hashlib.sha256(buf).hexdigest()
        if actual_sha != expected_sha256:
            raise ServeError(
                f"timeline file {actual_abs!r} for run {self._id} was replaced or modified "
                f"(sha256 mismatch: expected {expected_sha256}, found {actual_sha})",
                reason="record-replaced",
            )

        from .timeline import Timeline

        return Timeline._from_verified_bytes(
            buf,
            source_path=pathlib.Path(actual_abs),
            require_sidecar_hash=True,
        )

    def send(self, command: Mapping[str, Any], *, timeout: float = 30.0) -> None:
        """Send one stdin command targeted at this run."""
        self._serve._check_not_reader_thread("RunHandle.send()")
        timeout_val, deadline = _make_deadline(timeout)
        if not isinstance(command, Mapping):
            raise TypeError("command must be a mapping")
        payload = dict(command)
        if "run" in payload and payload["run"] != self._id:
            raise ValueError(f"command names run {payload['run']!r}, expected {self._id!r}")
        if "id" in payload:
            explicit_id: Optional[int] = validate_command_id(payload["id"])
        else:
            explicit_id = None
        payload["run"] = self._id
        if explicit_id is not None:
            payload["id"] = explicit_id
        line_bytes = _encode_ndjson(payload)
        if len(line_bytes) > MAX_COMMAND_LINE:
            raise ServeError("command exceeds 64 KiB line limit", reason="invalid-command")
        with self._serve._changed:
            if explicit_id is not None:
                self._serve._claim_command_id_locked(explicit_id)
            else:
                self._serve._raise_if_not_sendable_locked()
        self._serve._send_frame(
            line_bytes + b"\n",
            deadline=deadline,
            timeout_label=timeout_val,
            op_name=f"run {self._id} send",
            command_id=explicit_id,
        )

    def _ensure_reap_confirmed_locked(self) -> dict:
        """Verify immutable owned-process reaping evidence (caller holds `self._serve._changed`)."""
        assert self._result_event is not None
        evidence = self._reap_evidence
        if evidence is None:
            evidence = _capture_reap_evidence(
                self._result_event.get("result"),
                frozenset(self._started_participants.keys()),
            )
            self._reap_evidence = evidence
        if not evidence.confirmed:
            self._reap_error_reported = True
            self._serve._unreported_reap_errors.pop(self._id, None)
            raise ServeError(
                f"run {self._id}: owned process reaping unconfirmed: {evidence.detail}",
                reason=REASON_REAP_UNCONFIRMED,
            )
        return self._result_event["result"]

    def _ensure_reap_confirmed(self) -> dict:
        with self._serve._changed:
            if self._result_event is None:
                self._reap_error_reported = True
                self._serve._unreported_reap_errors.pop(self._id, None)
                raise ServeError(
                    f"run {self._id} ended without writing a result{self._serve._exit_context_locked()}",
                    reason=REASON_REAP_UNCONFIRMED,
                )
            return self._ensure_reap_confirmed_locked()

    def _request_stop_until(
        self,
        force: Optional[bool],
        *,
        explicit_id: Optional[int],
        deadline: float,
        timeout_label: float,
    ) -> Optional[dict]:
        req_force = bool(force)
        while True:
            with self._serve._changed:
                if self._result_event is not None:
                    return None
                if self._stop_state == "pending":
                    gen = self._stop_generation
                    while self._stop_generation == gen and self._result_event is None and not self._serve._ended:
                        left = _remaining(deadline)
                        if left <= 0:
                            raise ServeError(
                                f"run {self._id}: in-flight stop request did not finish within {timeout_label} s",
                                reason=REASON_TIMEOUT,
                                unsent=True,
                            )
                        self._serve._changed.wait(_wait_arg(left))
                    if self._result_event is not None:
                        return None
                    if self._stop_state == "accepted":
                        if not req_force or self._stop_force:
                            return dict(self._stop_reply) if self._stop_reply is not None else None
                        if self._stop_error is not None:
                            raise _copy_serve_error(self._stop_error)
                        # Escalate from confirmed graceful stop to force=True on next loop iteration.
                        continue
                    if self._stop_state == "unknown":
                        raise ServeError(
                            f"run {self._id}: earlier stop request outcome is unknown; not stacking another stop",
                            reason=REASON_STOP_UNKNOWN,
                            unsent=True,
                        )
                    if self._stop_error is not None:
                        raise _copy_serve_error(self._stop_error)
                    if self._serve._ended:
                        self._reap_error_reported = True
                        self._serve._unreported_reap_errors.pop(self._id, None)
                        raise ServeError(
                            f"run {self._id} ended without writing a result{self._serve._exit_context_locked()}",
                            reason=REASON_REAP_UNCONFIRMED,
                            unsent=True,
                        )
                    continue

                if self._stop_state == "accepted":
                    if not req_force or self._stop_force:
                        return dict(self._stop_reply) if self._stop_reply is not None else None
                elif self._stop_state == "unknown":
                    raise ServeError(
                        f"run {self._id}: earlier stop request outcome is unknown; not stacking another stop",
                        reason=REASON_STOP_UNKNOWN,
                        unsent=True,
                    )

                if self._serve._ended:
                    self._reap_error_reported = True
                    self._serve._unreported_reap_errors.pop(self._id, None)
                    raise ServeError(
                        f"run {self._id} ended without writing a result{self._serve._exit_context_locked()}",
                        reason=REASON_REAP_UNCONFIRMED,
                        unsent=True,
                    )

                prev_state = self._stop_state
                prev_force = self._stop_force
                prev_reply = self._stop_reply
                cmd_id = self._serve._claim_command_id_locked(explicit_id)
                try:
                    wire = stop_command_line(self._id, force=force, command_id=cmd_id)
                except (TypeError, ValueError) as exc:
                    raise ServeError(f"invalid command payload: {exc}", unsent=True) from exc
                if len(wire) - 1 > MAX_COMMAND_LINE:
                    raise ServeError("stop command exceeds 64 KiB line limit", reason="invalid-command", unsent=True)
                slot = self._serve._register_pending_locked(cmd_id, "stop", run_id=self._id)
                self._stop_state = "pending"
                self._stop_force = req_force
                self._stop_error = None
                break

        def _abort_if_result_locked() -> None:
            if self._result_event is not None:
                raise _StopAlreadySettled()

        write_started = [False]
        sent_to_wire = False
        settled_stop = False
        try:
            try:
                self._serve._send_frame(
                    wire,
                    deadline=deadline,
                    timeout_label=timeout_label,
                    op_name=f"run {self._id} stop",
                    command_id=cmd_id,
                    abort_check_locked=_abort_if_result_locked,
                    write_started_out=write_started,
                )
            except _StopAlreadySettled:
                with self._serve._changed:
                    self._stop_state = "accepted"
                    self._stop_error = None
                    self._stop_generation += 1
                    self._serve._changed.notify_all()
                settled_stop = True
                return None
            except ServeError as exc:
                with self._serve._changed:
                    if exc.unsent is True:
                        self._stop_state = prev_state
                        self._stop_force = prev_force
                        self._stop_reply = prev_reply
                        self._stop_error = None
                    else:
                        self._stop_state = "unknown"
                        self._stop_error = _copy_serve_error(exc)
                    self._stop_generation += 1
                    self._serve._changed.notify_all()
                settled_stop = True
                raise

            sent_to_wire = True
            with self._serve._changed:
                while True:
                    if slot.reply is not None:
                        reply = dict(slot.reply)
                        self._stop_state = "accepted"
                        self._stop_force = req_force
                        self._stop_reply = reply
                        self._stop_error = None
                        self._stop_generation += 1
                        self._serve._changed.notify_all()
                        settled_stop = True
                        return reply
                    if self._result_event is not None:
                        self._stop_state = "accepted"
                        self._stop_force = req_force
                        self._stop_error = None
                        self._stop_generation += 1
                        self._serve._changed.notify_all()
                        settled_stop = True
                        return None
                    if slot.refusal is not None:
                        ev = slot.refusal
                        self._stop_state = prev_state
                        self._stop_force = prev_force
                        self._stop_reply = prev_reply
                        err = ServeError(
                            ev.get("message") or f"stop refused ({ev.get('reason')})",
                            reason=ev.get("reason"),
                            command_id=cmd_id,
                            findings=_refusal_findings(ev),
                        )
                        self._stop_error = err
                        self._stop_generation += 1
                        self._serve._changed.notify_all()
                        settled_stop = True
                        raise _copy_serve_error(err)
                    if self._serve._ended:
                        self._stop_state = "unknown"
                        self._reap_error_reported = True
                        self._serve._unreported_reap_errors.pop(self._id, None)
                        err = ServeError(
                            f"vehicle_sil_launch serve ended before answering stop for run {self._id}"
                            f"{self._serve._exit_context_locked()}",
                            reason=REASON_REAP_UNCONFIRMED,
                            command_id=cmd_id,
                            unsent=False,
                        )
                        self._stop_error = err
                        self._stop_generation += 1
                        self._serve._changed.notify_all()
                        settled_stop = True
                        raise _copy_serve_error(err)
                    left = _remaining(deadline)
                    if left <= 0:
                        self._stop_state = "unknown"
                        err = ServeError(
                            f"run {self._id}: stop did not answer within {timeout_label} s "
                            f"(command id {cmd_id}; outcome unknown)",
                            reason=REASON_REPLY_TIMEOUT_UNKNOWN,
                            command_id=cmd_id,
                            unsent=False,
                        )
                        self._stop_error = err
                        self._stop_generation += 1
                        self._serve._changed.notify_all()
                        settled_stop = True
                        raise _copy_serve_error(err)
                    self._serve._changed.wait(_wait_arg(left))
        finally:
            with self._serve._changed:
                if self._serve._pending.get(cmd_id) is slot:
                    self._serve._pending.pop(cmd_id, None)
                if not settled_stop and self._stop_state == "pending":
                    if sent_to_wire or write_started[0]:
                        self._stop_state = "unknown"
                    else:
                        self._stop_state = prev_state
                        self._stop_force = prev_force
                        self._stop_reply = prev_reply
                    self._stop_error = None
                    self._stop_generation += 1
                    self._serve._changed.notify_all()

    def request_stop(
        self,
        force: Optional[bool] = None,
        *,
        id: Optional[int] = None,
        timeout: float = 30.0,
    ) -> Optional[dict]:
        """Request stopping this run without waiting for its final `result` event.

        Returns the accepted `command` event dict (or `None` if the run's result was already known
        or arrived before a `command` reply). Does not send if the result is already known, does not
        stack duplicate stop requests on an already-sent or unknown-outcome stop, and raises
        `ServeError` on refusal or unknown outcome.
        """
        self._serve._check_not_reader_thread("RunHandle.request_stop()")
        timeout_val, deadline = _make_deadline(timeout)
        if force is not None and not isinstance(force, bool):
            raise TypeError("force must be True, False, or None")
        explicit_id = validate_command_id(id) if id is not None else None
        return self._request_stop_until(
            force,
            explicit_id=explicit_id,
            deadline=deadline,
            timeout_label=timeout_val,
        )

    def _wait_until_deadline(self, deadline: float, timeout_label: float) -> dict:
        with self._serve._changed:
            while self._result_event is None and not self._serve._ended:
                self._serve._check_not_reader_thread("RunHandle.wait() before result is processed")
                left = _remaining(deadline)
                if left <= 0:
                    raise ServeError(
                        f"run {self._id} did not finish within {timeout_label} s",
                        reason=REASON_TIMEOUT,
                    )
                self._serve._changed.wait(_wait_arg(left))
            if self._result_event is None:
                self._reap_error_reported = True
                self._serve._unreported_reap_errors.pop(self._id, None)
                raise ServeError(
                    f"run {self._id} ended without writing a result{self._serve._exit_context_locked()}",
                    reason=REASON_REAP_UNCONFIRMED,
                )
            return self._ensure_reap_confirmed_locked()

    def _stop_until(
        self,
        force: Optional[bool],
        *,
        explicit_id: Optional[int],
        deadline: float,
        timeout_label: float,
    ) -> dict:
        refusal_exc: Optional[ServeError] = None
        try:
            self._request_stop_until(
                force,
                explicit_id=explicit_id,
                deadline=deadline,
                timeout_label=timeout_label,
            )
        except ServeError as exc:
            if exc.reason in (REASON_RUN_CHANGED, "not-running"):
                refusal_exc = exc
            else:
                raise
        try:
            return self._wait_until_deadline(deadline, timeout_label)
        except ServeError as wait_exc:
            if refusal_exc is not None:
                raise wait_exc from refusal_exc
            raise

    def stop(
        self,
        force: Optional[bool] = None,
        *,
        id: Optional[int] = None,
        timeout: float = 120.0,
    ) -> dict:
        """Request stop and wait for this run's verified `result` dict within one shared deadline.

        Concurrent calls share an in-flight stop request or terminal result without stacking
        duplicate stop commands. Raises `ServeError` on timeout, refusal, unknown stop outcome, or
        unconfirmed owned-process reaping.
        """
        self._serve._check_not_reader_thread("RunHandle.stop()")
        timeout_val, deadline = _make_deadline(timeout)
        if force is not None and not isinstance(force, bool):
            raise TypeError("force must be True, False, or None")
        explicit_id = validate_command_id(id) if id is not None else None
        return self._stop_until(
            force,
            explicit_id=explicit_id,
            deadline=deadline,
            timeout_label=timeout_val,
        )

    def wait(self, timeout: float = 120.0) -> dict:
        """Wait for this run's Events v4 `result` event, verify owned-process reaping, and return `result`.

        Does not kill the run or terminate the resident `Serve` launcher on timeout.
        """
        timeout_val, deadline = _make_deadline(timeout)
        return self._wait_until_deadline(deadline, timeout_val)

    def __enter__(self) -> "RunHandle":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        with self._serve._changed:
            settled = self._result_event is not None
            ended = self._serve._ended
            already_reported = self._reap_error_reported
        if (settled or ended) and already_reported:
            return
        try:
            if not settled and not ended:
                self.stop(force=False)
            else:
                self.wait(timeout=0.0)
        except ServeError as cleanup_exc:
            if exc_type is not None:
                if exc_val is not None:
                    exc_val.add_note(f"vehicle-sil stop/reap unconfirmed for run {self._id}: {cleanup_exc}")
            else:
                raise


class Serve:
    """`vehicle_sil_launch serve [--once] <config>` as a resident child process (standard library only).

    After `runner.start(..., allow_scenarios=True)`, call
    `run.wait_for_event("state", phase="running")` before `run.run_scenario()`. With
    `start_paused=True`, the run holds before step 0 in `phase="waiting"`: resume via
    `c.sim.resume()` (from `run.control()`) or `run.send({"command": "resume"})` **before**
    `run.wait_for_event("state", phase="running")` so the wait does not hang and the dynamic
    scenario can advance (calling `step()` leaves step-0 hold but keeps the simulation paused).
    """

    def __init__(
        self,
        launcher: Union[str, os.PathLike],
        config: Union[str, os.PathLike],
        *,
        once: bool = False,
        control: bool = False,
        address: str = "0",
        credentials: Optional[Union[str, os.PathLike]] = None,
        tls_cert: Optional[Union[str, os.PathLike]] = None,
        tls_key: Optional[Union[str, os.PathLike]] = None,
        audit_log: Optional[Union[str, os.PathLike]] = None,
        log_dir: Optional[Union[str, os.PathLike]] = None,
        timeout_ms: Optional[int] = None,
        describe_timeout_ms: Optional[int] = None,
        participant_start_timeout_ms: Optional[int] = None,
        participant_stop_timeout_ms: Optional[int] = None,
        events_stall_ms: Optional[int] = None,
        arguments: Sequence[str] = (),
        cwd: Optional[Union[str, os.PathLike]] = None,
        env: Optional[Mapping[str, str]] = None,
        stdout: Optional[Any] = subprocess.PIPE,
        stderr: Optional[Any] = None,
        keep_logs: bool = True,
        on_event: Optional[Callable[[dict], None]] = None,
        start_new_session: bool = False,
        wait_ready: bool = True,
        startup_timeout: float = 30.0,
    ) -> None:
        startup_timeout_val, startup_deadline = _make_deadline(startup_timeout, name="startup_timeout")
        if not control:
            if any(x is not None for x in (credentials, tls_cert, tls_key, audit_log)):
                raise ValueError("credentials, tls_cert, tls_key, and audit_log require control=True")
            if address != "0":
                raise ValueError("address requires control=True")
        if isinstance(arguments, (str, bytes)):
            raise TypeError("arguments must be a sequence of strings, not str/bytes")
        if on_event is not None and not callable(on_event):
            raise TypeError("on_event must be callable or None")
        for opt_name, opt_val in (
            ("timeout_ms", timeout_ms),
            ("describe_timeout_ms", describe_timeout_ms),
            ("participant_start_timeout_ms", participant_start_timeout_ms),
            ("participant_stop_timeout_ms", participant_stop_timeout_ms),
            ("events_stall_ms", events_stall_ms),
        ):
            if opt_val is not None:
                validate_ms_int(opt_val, opt_name)

        command: List[str] = [os.fspath(launcher), "serve"]
        if once:
            command.append("--once")
        if control:
            command += ["--control", address]
            if credentials is not None:
                command += ["--control-credentials", os.fspath(credentials)]
            if tls_cert is not None:
                command += ["--control-tls-cert", os.fspath(tls_cert)]
            if tls_key is not None:
                command += ["--control-tls-key", os.fspath(tls_key)]
            if audit_log is not None:
                command += ["--control-audit-log", os.fspath(audit_log)]
        if log_dir is not None:
            command += ["--log-dir", os.fspath(log_dir)]
        if timeout_ms is not None:
            command += ["--timeout-ms", str(timeout_ms)]
        if describe_timeout_ms is not None:
            command += ["--describe-timeout-ms", str(describe_timeout_ms)]
        if participant_start_timeout_ms is not None:
            command += ["--participant-start-timeout-ms", str(participant_start_timeout_ms)]
        if participant_stop_timeout_ms is not None:
            command += ["--participant-stop-timeout-ms", str(participant_stop_timeout_ms)]
        if events_stall_ms is not None:
            command += ["--events-stall-ms", str(events_stall_ms)]
        command += list(arguments) + ["--", os.fspath(config)]

        raw_cwd: Optional[str] = os.fspath(cwd) if cwd is not None else None
        if raw_cwd is not None:
            if not isinstance(raw_cwd, str):
                raise TypeError("cwd must be a str or os.PathLike[str]")
            if "\x00" in raw_cwd:
                raise ValueError("cwd must not contain NUL bytes")
        self._cwd: Optional[str] = raw_cwd
        self._effective_cwd: str = (
            os.path.realpath(self._cwd) if self._cwd is not None else os.path.realpath(os.getcwd())
        )

        cfg_str = os.fspath(config)
        if os.path.isabs(cfg_str):
            self._config_dir = os.path.dirname(os.path.normpath(cfg_str))
        else:
            self._config_dir = os.path.dirname(os.path.abspath(os.path.join(self._effective_cwd, cfg_str)))

        self.command: List[str] = command
        self._bad_lines: collections.deque[bytes] = collections.deque(maxlen=_MAX_BAD_LINES)
        self._keep_logs = keep_logs
        self._on_event = on_event
        self._changed = threading.Condition()
        self._write_lock = threading.Lock()
        self._next_id = 1
        self._max_command_id = -1
        self._writer: Optional[threading.Thread] = None
        self._writer_writing = False
        self._active_send: Optional[_SendOp] = None
        self._stdin_closed = False
        self._stdin_close_done = False
        self._stdin_poisoned = False
        self._stdin_poison_detail = ""
        self._hello: Optional[dict] = None
        self._ready = False
        self._latest_status: Optional[dict] = None
        self._active_run: Optional[RunHandle] = None
        self._unreported_reap_errors: Dict[str, Optional[str]] = {}
        self._ended = False
        self._closed = False
        self._closing = False
        self._close_done = False
        self._close_error: Optional[ServeError] = None
        self._startup_result: Optional[dict] = None
        self._pending: Dict[int, _PendingCommand] = {}
        self._temp_files: set[str] = set()
        self._stderr_chunks: collections.deque[str] = collections.deque()
        self._stderr_len = 0

        popen_kwargs: Dict[str, Any] = {}
        if start_new_session:
            if os.name == "nt":
                popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            else:
                popen_kwargs["start_new_session"] = True

        try:
            self._process = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=stdout,
                stderr=stderr,
                cwd=self._cwd,
                env=None if env is None else dict(env),
                **popen_kwargs,
            )
        except OSError as exc:
            raise ServeError(f"cannot start {os.fspath(launcher)}: {exc}") from exc

        self._stderr_reader: Optional[threading.Thread] = None
        if stderr == subprocess.PIPE:
            self._stderr_reader = threading.Thread(
                target=self._read_stderr, name="vehicle_sil_launch serve stderr", daemon=True
            )
            self._stderr_reader.start()
        self._reader: Optional[threading.Thread] = None
        if stdout == subprocess.PIPE:
            self._reader = threading.Thread(target=self._read, name="vehicle_sil_launch serve events", daemon=True)
            self._reader.start()
        else:
            self._ended = True

        if not wait_ready:
            return

        timed_out = False
        with self._changed:
            while True:
                if self._hello is not None and self._ready:
                    return
                if self._startup_result is not None or self._ended:
                    break
                left = _remaining(startup_deadline)
                if left <= 0:
                    timed_out = True
                    break
                self._changed.wait(_wait_arg(left))

        close_note: Optional[str] = None
        try:
            self.close(timeout=max(0.0, _remaining(startup_deadline)))
        except ServeError as close_exc:
            close_note = f"vehicle-sil startup cleanup close unconfirmed: {close_exc}"
        with self._changed:
            startup_result = self._startup_result
            ended = self._ended
            exit_context = self._exit_context_locked()
        err: ServeError
        if startup_result is not None:
            reason = _startup_failure_reason(startup_result)
            err = ServeError(f"vehicle_sil_launch serve failed at startup: {_why(startup_result)}", reason=reason)
        elif timed_out:
            err = ServeError(
                f"vehicle_sil_launch serve did not become ready within {startup_timeout_val} s",
                reason=REASON_TIMEOUT,
            )
        elif ended:
            err = ServeError(f"vehicle_sil_launch serve ended during startup{exit_context}")
        else:
            err = ServeError(f"vehicle_sil_launch serve failed to start{exit_context}")
        if close_note is not None:
            err.add_note(close_note)
        raise err

    def _resolve_child_path(self, raw_path: str) -> str:
        """Resolve a child-relative or absolute path against the pinned effective child `cwd`.

        Resolves symlinks in parent directories physically (matching OS kernel traversal in
        the child process when `cwd` or an intermediate directory is a symlink followed by `..`)
        while preserving the final filename component (matching atomic replacement semantics).
        """
        if not isinstance(raw_path, str):
            raise TypeError(f"path must be a str, got {type(raw_path).__name__}")
        if "\x00" in raw_path:
            raise ValueError("path must not contain NUL bytes")
        raw_joined = os.path.join(self._effective_cwd, raw_path)
        if not os.path.isabs(raw_joined):
            raw_joined = os.path.abspath(raw_joined)
        base = os.path.basename(raw_joined)
        if base in ("", ".", ".."):
            return os.path.realpath(raw_joined)
        parent_raw = os.path.dirname(raw_joined) or self._effective_cwd
        return os.path.join(os.path.realpath(parent_raw), base)

    def _exit_context_locked(self) -> str:
        """Diagnostic suffix for abnormal process exit (caller holds `self._changed`)."""
        code = self._process.poll()
        stderr_tail = "".join(self._stderr_chunks).strip()
        code_part = f"exit code {code}" if code is not None else "exit code unknown"
        cmd_part = shlex.join(self.command)
        detail = f": {stderr_tail[-400:]}" if stderr_tail else ""
        return f" ({code_part}; command: {cmd_part}){detail}"

    def _dispatch_event(self, event: dict) -> None:
        settled_attribution: Optional[_TimelineAttribution] = None
        settled_reap: Optional[_ReapEvidence] = None
        if event.get("event") == "result" and event.get("run") is not None:
            result_payload = event.get("result")
            settled_attribution = _capture_timeline_attribution(result_payload)
            active = self._active_run
            started_names = (
                frozenset(active._started_participants.keys())
                if active is not None and active._id == event.get("run")
                else frozenset()
            )
            settled_reap = _capture_reap_evidence(result_payload, started_names)
        if self._on_event is not None:
            cb_event = (
                _event_with_copied_findings(event)
                if event.get("event") in ("scenario_start", "command", "prepare") and "findings" in event
                else dict(event)
            )
            try:
                self._on_event(cb_event)
            except Exception:
                sys.excepthook(*sys.exc_info())
        startup_cancels: List[Callable[[], None]] = []
        with self._changed:
            etype = event.get("event")
            run_id = event.get("run")
            if etype == "hello":
                self._hello = event
            elif etype == "status":
                self._ready = True
                self._latest_status = {k: v for k, v in event.items() if k not in _STATUS_ENVELOPE_KEYS}
                cmd_id = event.get("id")
                if run_id is None and isinstance(cmd_id, int) and not isinstance(cmd_id, bool):
                    slot = self._pending.get(cmd_id)
                    if (
                        slot is not None
                        and slot.kind == "status"
                        and slot.run_id is None
                        and slot.reply is None
                        and slot.refusal is None
                    ):
                        slot.reply = event
                        self._pending.pop(cmd_id, None)
                    slot = None
            elif etype == "prepare":
                self._ready = True
                if isinstance(event.get("status"), dict):
                    self._latest_status = event["status"]
                cmd_id = event.get("id")
                if run_id is None and isinstance(cmd_id, int) and not isinstance(cmd_id, bool):
                    slot = self._pending.get(cmd_id)
                    if (
                        slot is not None
                        and slot.kind == "prepare"
                        and slot.run_id is None
                        and slot.reply is None
                        and slot.refusal is None
                    ):
                        slot.reply = event
                        self._pending.pop(cmd_id, None)
                    slot = None
            elif etype == "run_start" and run_id:
                handle = RunHandle(self, run_id, event)
                self._active_run = handle
                cmd_id = event.get("id")
                if isinstance(cmd_id, int) and not isinstance(cmd_id, bool):
                    slot = self._pending.get(cmd_id)
                    if (
                        slot is not None
                        and slot.kind == "run"
                        and slot.run_id is None
                        and slot.reply is None
                        and slot.refusal is None
                    ):
                        slot.reply = handle
                        self._pending.pop(cmd_id, None)
                    slot = None
                handle = None
            elif etype == "command" and run_id is None and event.get("accepted") is False:
                cmd_id = event.get("id")
                if (
                    isinstance(cmd_id, int)
                    and not isinstance(cmd_id, bool)
                    and event.get("command") in ("run", "prepare", "status", "run_scenario", "stop", None)
                ):
                    slot = self._pending.get(cmd_id)
                    asked_run = event.get("asked_run")
                    if (
                        slot is not None
                        and slot.reply is None
                        and slot.refusal is None
                        and (event.get("command") is None or event.get("command") == slot.kind)
                        and (
                            (slot.run_id is None and asked_run is None)
                            or (slot.run_id is not None and (asked_run is None or asked_run == slot.run_id))
                        )
                    ):
                        slot.refusal = _event_with_copied_findings(event) if "findings" in event else event
                        self._pending.pop(cmd_id, None)
                    slot = None
            elif etype == "result" and run_id is None:
                self._startup_result = event
            if (
                run_id is not None
                and self._active_run is not None
                and self._active_run._id == run_id
            ):
                handle = self._active_run
                if etype != "run_start":
                    handle._append_event(event, self._keep_logs)
                if etype == "participant" and event.get("state") == "started":
                    p_name = event.get("name")
                    if isinstance(p_name, str) and p_name:
                        name_exact = _exact_str(p_name)
                        p_pid = event.get("pid")
                        if isinstance(p_pid, int) and not isinstance(p_pid, bool):
                            handle._started_participants[name_exact] = _exact_int(p_pid)
                        else:
                            handle._started_participants.setdefault(name_exact, None)
                if etype == "command" and event.get("accepted") is True and event.get("command") == "stop":
                    cmd_id = event.get("id")
                    if isinstance(cmd_id, int) and not isinstance(cmd_id, bool):
                        slot = self._pending.get(cmd_id)
                        if (
                            slot is not None
                            and slot.reply is None
                            and slot.refusal is None
                            and slot.kind == "stop"
                            and slot.run_id == run_id
                        ):
                            slot.reply = event
                            self._pending.pop(cmd_id, None)
                        slot = None
                elif etype == "command" and event.get("accepted") is False:
                    cmd_id = event.get("id")
                    if (
                        isinstance(cmd_id, int)
                        and not isinstance(cmd_id, bool)
                        and event.get("command") in ("run_scenario", "stop", None)
                    ):
                        slot = self._pending.get(cmd_id)
                        if (
                            slot is not None
                            and slot.reply is None
                            and slot.refusal is None
                            and slot.run_id == run_id
                            and (event.get("command") is None or event.get("command") == slot.kind)
                        ):
                            slot.refusal = _event_with_copied_findings(event) if "findings" in event else event
                            self._pending.pop(cmd_id, None)
                        slot = None
                elif etype == "scenario_start":
                    handle._record_scenario_start(event)
                    cmd_id = event.get("id")
                    if isinstance(cmd_id, int) and not isinstance(cmd_id, bool):
                        slot = self._pending.get(cmd_id)
                        if (
                            slot is not None
                            and slot.reply is None
                            and slot.refusal is None
                            and slot.kind == "run_scenario"
                            and slot.run_id == run_id
                        ):
                            slot.reply = event
                            self._pending.pop(cmd_id, None)
                        slot = None
                elif etype == "scenario_result":
                    handle._record_scenario_result(event)
                elif etype == "result":
                    if handle._timeline_attribution is None:
                        handle._timeline_attribution = (
                            settled_attribution
                            if settled_attribution is not None
                            else _capture_timeline_attribution(event.get("result"))
                        )
                    if handle._reap_evidence is None:
                        handle._reap_evidence = (
                            settled_reap
                            if settled_reap is not None
                            else _capture_reap_evidence(
                                event.get("result"),
                                frozenset(handle._started_participants.keys()),
                            )
                        )
                    if not handle._reap_evidence.confirmed:
                        self._unreported_reap_errors[handle._id] = (
                            f"run {handle._id}: owned process reaping unconfirmed: {handle._reap_evidence.detail}"
                        )
                    handle._result_event = event
                    handle.result = event.get("result")
                    handle.status = event.get("status")
                    handle.launcher_ends = event.get("launcher_ends")
                    if isinstance(handle.status, dict):
                        self._latest_status = handle.status
                    if handle._startup_cancels:
                        startup_cancels.extend(handle._startup_cancels)
                        handle._startup_cancels.clear()
                    self._active_run = None
                handle = None
            self._changed.notify_all()
        for cancel_fn in startup_cancels:
            try:
                cancel_fn()
            except Exception:
                pass

    def _read(self) -> None:
        try:
            assert self._process.stdout is not None
            for line in self._process.stdout:
                if not line.endswith(b"\n"):
                    line = b""
                    break
                try:
                    event = json.loads(line)
                except ValueError:
                    with self._changed:
                        self._bad_lines.append(line)
                    line = b""
                    continue
                if not isinstance(event, dict):
                    with self._changed:
                        self._bad_lines.append(line)
                    event = None
                    line = b""
                    continue
                line = b""
                self._dispatch_event(event)
                event = None
        except (OSError, ValueError):
            pass
        finally:
            if self._stderr_reader is not None:
                self._stderr_reader.join(0.2)
            startup_cancels: List[Callable[[], None]] = []
            with self._changed:
                active = self._active_run
                if active is not None:
                    if active._result_event is None:
                        self._unreported_reap_errors.setdefault(active._id, None)
                    if active._startup_cancels:
                        startup_cancels.extend(active._startup_cancels)
                        active._startup_cancels.clear()
                self._active_run = None
                self._ended = True
                self._changed.notify_all()
            for cancel_fn in startup_cancels:
                try:
                    cancel_fn()
                except Exception:
                    pass

    def _read_stderr(self) -> None:
        try:
            assert self._process.stderr is not None
            for line in self._process.stderr:
                text = line.decode("utf-8", "replace")
                line = b""
                with self._changed:
                    if len(text) >= _MAX_STDERR_CHARS:
                        self._stderr_chunks.clear()
                        self._stderr_chunks.append(text[-_MAX_STDERR_CHARS:])
                        self._stderr_len = _MAX_STDERR_CHARS
                    else:
                        self._stderr_chunks.append(text)
                        self._stderr_len += len(text)
                        while self._stderr_len > _MAX_STDERR_CHARS and self._stderr_chunks:
                            overflow = self._stderr_len - _MAX_STDERR_CHARS
                            head = self._stderr_chunks[0]
                            if len(head) <= overflow:
                                self._stderr_chunks.popleft()
                                self._stderr_len -= len(head)
                            else:
                                self._stderr_chunks[0] = head[overflow:]
                                self._stderr_len -= overflow
                text = ""
        except (OSError, ValueError):
            pass

    def _check_not_reader_thread(self, action: str) -> None:
        if self._reader is not None and threading.current_thread() is self._reader:
            raise ServeError(f"cannot call {action} from inside on_event")

    @property
    def process(self) -> subprocess.Popen:
        """The underlying `subprocess.Popen` child process."""
        return self._process

    @property
    def bad_lines(self) -> List[bytes]:
        """Raw non-JSON stdout lines skipped while reading Events v4."""
        with self._changed:
            return list(self._bad_lines)

    def _wait_hello(self, timeout: float = 30.0) -> dict:
        timeout_val, deadline = _make_deadline(timeout)
        with self._changed:
            while self._hello is None:
                if self._ended:
                    raise ServeError(f"vehicle_sil_launch serve events ended without hello{self._exit_context_locked()}")
                self._check_not_reader_thread("hello/instance before hello is processed")
                left = _remaining(deadline)
                if left <= 0:
                    raise ServeError(f"no hello within {timeout_val} s", reason=REASON_TIMEOUT)
                self._changed.wait(_wait_arg(left))
            return dict(self._hello)

    @property
    def hello(self) -> dict:
        """The initial Events v4 `hello` event dict (waits for it if `wait_ready=False`)."""
        return self._wait_hello(timeout=30.0)

    @property
    def instance(self) -> str:
        """The launcher instance ID from the `hello` event."""
        hello = self._wait_hello(timeout=30.0)
        if not hello or "launcher" not in hello:
            raise ServeError("hello event has no launcher instance ID")
        return hello["launcher"]

    @property
    def latest_status(self) -> Optional[dict]:
        """Most recent `ExecutionStatus` dict seen from the launcher, or `None`."""
        with self._changed:
            return dict(self._latest_status) if self._latest_status is not None else None

    @property
    def pid(self) -> int:
        """The child launcher process PID."""
        return self._process.pid

    @property
    def returncode(self) -> Optional[int]:
        """Launcher child process exit code, or `None` if still running."""
        return self._process.poll()

    @property
    def stderr_text(self) -> str:
        """Captured stderr output (when `stderr=subprocess.PIPE` was passed)."""
        with self._changed:
            return "".join(self._stderr_chunks)

    def _raise_if_not_sendable_locked(self, *, command_id: Optional[int] = None) -> None:
        """Raise `ServeError` if this `Serve` cannot accept new stdin writes (caller holds `self._changed`)."""
        if self._closed or self._ended:
            suffix = self._exit_context_locked() if self._ended and not self._closed else ""
            raise ServeError(
                f"vehicle_sil_launch serve has ended{suffix}",
                command_id=command_id,
                unsent=True,
            )
        if self._stdin_poisoned:
            suffix = self._exit_context_locked() if self._ended and not self._closed else ""
            raise ServeError(
                f"vehicle_sil_launch serve stdin is poisoned ({self._stdin_poison_detail}){suffix}",
                reason=REASON_STREAM_POISONED,
                command_id=command_id,
                unsent=True,
            )
        if self._stdin_closed or self._process.stdin is None or self._process.stdin.closed:
            raise ServeError(
                "vehicle_sil_launch serve stdin is closed",
                command_id=command_id,
                unsent=True,
            )

    def _check_command_id_locked(self, explicit_id: int) -> None:
        """Verify `explicit_id` is sendable and strictly monotonic without advancing state (caller holds `self._changed`)."""
        self._raise_if_not_sendable_locked(command_id=explicit_id)
        if explicit_id in self._pending:
            raise ServeError(
                f"command id {explicit_id} is already pending",
                reason="invalid-command",
                command_id=explicit_id,
                unsent=True,
            )
        if explicit_id <= self._max_command_id:
            raise ServeError(
                f"command id {explicit_id} must be greater than last used id {self._max_command_id}",
                reason="invalid-command",
                command_id=explicit_id,
                unsent=True,
            )

    def _claim_command_id_locked(self, explicit_id: Optional[int]) -> int:
        """Allocate or validate a strictly monotonic non-reusable command ID (caller holds `self._changed`)."""
        if explicit_id is None:
            self._raise_if_not_sendable_locked()
            cmd_id = max(self._next_id, self._max_command_id + 1)
            if cmd_id > MAX_COMMAND_ID:
                raise ServeError(
                    f"command id space exhausted (exceeded MAX_COMMAND_ID={MAX_COMMAND_ID})",
                    reason="invalid-command",
                    unsent=True,
                )
            self._max_command_id = cmd_id
            self._next_id = cmd_id + 1
            return cmd_id

        cmd_id = validate_command_id(explicit_id)
        self._check_command_id_locked(cmd_id)
        self._max_command_id = cmd_id
        if cmd_id >= self._next_id:
            self._next_id = cmd_id + 1
        return cmd_id

    def _register_pending_locked(
        self,
        cmd_id: int,
        kind: str,
        *,
        run_id: Optional[str] = None,
    ) -> _PendingCommand:
        cmd_id = validate_command_id(cmd_id)
        if cmd_id in self._pending:
            raise ServeError(
                f"command id {cmd_id} is already pending",
                reason="invalid-command",
                command_id=cmd_id,
            )
        slot = _PendingCommand(kind, run_id=run_id)
        self._pending[cmd_id] = slot
        return slot

    def _register_pending(
        self,
        cmd_id: int,
        kind: str,
        *,
        run_id: Optional[str] = None,
    ) -> _PendingCommand:
        cmd_id = validate_command_id(cmd_id)
        with self._changed:
            return self._register_pending_locked(cmd_id, kind, run_id=run_id)

    def _ensure_writer_started_locked(self) -> None:
        """Lazily start the single writer thread for this `Serve` (caller holds `self._changed`)."""
        if self._writer is not None:
            return
        writer = threading.Thread(target=self._writer_loop, name="vehicle_sil_launch serve writer", daemon=True)
        try:
            writer.start()
        except Exception as exc:
            raise ServeError(
                f"cannot start writer thread for vehicle_sil_launch serve: {exc}",
                unsent=True,
            ) from exc
        self._writer = writer

    def _writer_loop(self) -> None:
        while True:
            op: Optional[_SendOp] = None
            wire = b""
            do_close_stdin = False
            with self._changed:
                while True:
                    if self._stdin_closed or self._closed:
                        if self._active_send is not None and self._active_send.state == "queued":
                            self._active_send.state = "cancelled"
                            self._active_send = None
                        if not self._stdin_close_done:
                            self._stdin_close_done = True
                            do_close_stdin = True
                        self._changed.notify_all()
                        break
                    if self._ended:
                        if self._active_send is not None and self._active_send.state == "queued":
                            self._active_send.state = "cancelled"
                            self._active_send = None
                            self._changed.notify_all()
                        break
                    if self._active_send is not None and self._active_send.state == "queued":
                        if self._stdin_poisoned:
                            self._active_send.state = "cancelled"
                            self._active_send = None
                            self._changed.notify_all()
                            continue
                        op = self._active_send
                        op.state = "writing"
                        wire = op.wire
                        self._writer_writing = True
                        break
                    self._changed.wait()

            if do_close_stdin:
                self._finish_stdin_close(True)
            if op is None:
                return

            write_error: Optional[BaseException] = None
            poison_detail: Optional[str] = None
            try:
                with self._write_lock:
                    stdin = self._process.stdin
                    if stdin is None or stdin.closed:
                        write_error = ValueError("vehicle_sil_launch serve stdin is closed")
                    else:
                        written = stdin.write(wire)
                        if written is None or not isinstance(written, int) or written != len(wire):
                            poison_detail = f"partial write ({written} of {len(wire)} bytes)"
                            write_error = OSError(poison_detail)
                        else:
                            stdin.flush()
            except (BrokenPipeError, ValueError, OSError) as exc:
                write_error = exc
                poison_detail = str(exc) or type(exc).__name__
            except BaseException as exc:
                write_error = exc
                poison_detail = str(exc) or type(exc).__name__

            do_close_after = False
            with self._changed:
                self._writer_writing = False
                if write_error is not None:
                    op.error = write_error
                    op.state = "failed"
                    if poison_detail is not None:
                        op.poisoned = True
                        self._stdin_poisoned = True
                        self._stdin_poison_detail = poison_detail
                else:
                    op.state = "flushed"
                if self._active_send is op:
                    self._active_send = None
                if self._stdin_closed or self._closed:
                    if not self._stdin_close_done:
                        self._stdin_close_done = True
                        do_close_after = True
                self._changed.notify_all()

            op = None
            wire = b""
            if do_close_after:
                self._finish_stdin_close(True)
                return
            if poison_detail is not None:
                return

    def _send_frame(
        self,
        wire: bytes,
        *,
        deadline: float,
        timeout_label: float,
        op_name: str,
        command_id: Optional[int] = None,
        abort_check_locked: Optional[Callable[[], None]] = None,
        write_started_out: Optional[List[bool]] = None,
    ) -> None:
        """Send one complete NDJSON frame through the single lazy writer within `deadline`.

        Synchronization points under `self._changed`:
        - Expiry before writer starts: atomically cancelled as `REASON_SEND_TIMEOUT_UNSENT` (never written).
        - Expiry after writer starts, before flush: raises `REASON_SEND_TIMEOUT_UNKNOWN` while writer keeps
          the send slot until write/flush finishes (preventing interleaved partial frames).
        - On flush: send slot is already released (`self._active_send = None`) before returning.
        - On partial write or stream exception: stream is poisoned (`REASON_STREAM_POISONED`) so subsequent
          frames cannot merge with a partial line.
        """
        id_note = f"command id {command_id}; " if command_id is not None else ""
        with self._changed:
            while self._active_send is not None:
                if abort_check_locked is not None:
                    abort_check_locked()
                self._raise_if_not_sendable_locked(command_id=command_id)
                left = _remaining(deadline)
                if left <= 0:
                    raise ServeError(
                        f"{op_name} timed out waiting for send slot within {timeout_label} s ({id_note}unsent)",
                        reason=REASON_SEND_TIMEOUT_UNSENT,
                        command_id=command_id,
                        unsent=True,
                    )
                self._changed.wait(_wait_arg(left))

            if abort_check_locked is not None:
                abort_check_locked()
            self._raise_if_not_sendable_locked(command_id=command_id)
            if _remaining(deadline) <= 0:
                raise ServeError(
                    f"{op_name} timed out before send within {timeout_label} s ({id_note}unsent)",
                    reason=REASON_SEND_TIMEOUT_UNSENT,
                    command_id=command_id,
                    unsent=True,
                )

            self._ensure_writer_started_locked()
            op = _SendOp(wire)
            self._active_send = op
            self._changed.notify_all()

            try:
                while op.state in ("queued", "writing"):
                    if op.state == "queued":
                        if abort_check_locked is not None:
                            abort_check_locked()
                        if self._closed or self._ended or self._stdin_closed or self._stdin_poisoned:
                            self._raise_if_not_sendable_locked(command_id=command_id)
                    left = _remaining(deadline)
                    if left <= 0:
                        if op.state == "queued":
                            raise ServeError(
                                f"{op_name} timed out before write started within {timeout_label} s ({id_note}unsent)",
                                reason=REASON_SEND_TIMEOUT_UNSENT,
                                command_id=command_id,
                                unsent=True,
                            )
                        raise ServeError(
                            f"{op_name} timed out while writing/flushing within {timeout_label} s "
                            f"({id_note}outcome unknown)",
                            reason=REASON_SEND_TIMEOUT_UNKNOWN,
                            command_id=command_id,
                            unsent=False,
                        )
                    self._changed.wait(_wait_arg(left))
            except BaseException:
                if op.state == "queued":
                    op.state = "cancelled"
                    if self._active_send is op:
                        self._active_send = None
                    self._changed.notify_all()
                elif op.state != "cancelled" and write_started_out is not None:
                    write_started_out[0] = True
                raise

            if op.state == "flushed":
                if write_started_out is not None:
                    write_started_out[0] = True
                return
            if op.state == "cancelled":
                if abort_check_locked is not None:
                    abort_check_locked()
                self._raise_if_not_sendable_locked(command_id=command_id)
                raise ServeError(
                    f"{op_name} was cancelled before write started ({id_note}unsent)",
                    reason=REASON_SEND_TIMEOUT_UNSENT,
                    command_id=command_id,
                    unsent=True,
                )
            write_exc = op.error
            poisoned = op.poisoned
            if poisoned and write_started_out is not None:
                write_started_out[0] = True

        if self._stderr_reader is not None and not self._closed and self._stderr_reader.is_alive():
            join_left = _remaining(deadline)
            if join_left > 0:
                self._stderr_reader.join(min(0.2, join_left))
        with self._changed:
            suffix = self._exit_context_locked() if not self._closed else ""
        reason = REASON_STREAM_POISONED if poisoned else None
        raise ServeError(
            f"cannot write command to vehicle_sil_launch serve: {write_exc}{suffix}",
            reason=reason,
            command_id=command_id,
            unsent=not poisoned,
        ) from write_exc

    def _begin_stdin_close_locked(self) -> bool:
        """Stop admitting new sends, cancel queued unsent work, and claim stdin.close() if writer is not writing.

        Caller holds `self._changed`. Returns True iff the caller should invoke `_finish_stdin_close(True)`
        outside `self._changed`. If the writer thread is currently blocked inside `write()`/`flush()`,
        closing stdin is deferred to the writer upon return so `close()` never deadlocks on `BufferedWriter`.
        """
        self._stdin_closed = True
        if self._active_send is not None and self._active_send.state == "queued":
            self._active_send.state = "cancelled"
            self._active_send = None
        do_close = not self._writer_writing and not self._stdin_close_done
        if do_close:
            self._stdin_close_done = True
        self._changed.notify_all()
        return do_close

    def _finish_stdin_close(self, do_close: bool) -> None:
        """Close `self._process.stdin` outside `self._changed` when claimed by `_begin_stdin_close_locked`."""
        if not do_close:
            return
        stdin = self._process.stdin
        if stdin is not None and not stdin.closed:
            try:
                stdin.close()
            except (OSError, ValueError):
                pass

    def _is_writer_writing(self) -> bool:
        """Return True iff the lazy writer thread is currently inside `stdin.write()`/`flush()`."""
        with self._changed:
            return self._writer_writing

    def _join_writer(self, timeout: Optional[float] = 10.0) -> bool:
        """Join the lazy writer thread if it was started; returns True if not alive."""
        with self._changed:
            writer = self._writer
        if writer is None:
            return True
        writer.join(timeout)
        return not writer.is_alive()

    def _unlink_temp(self, path: Optional[str]) -> None:
        if path is None:
            return
        with self._changed:
            self._temp_files.discard(path)
        try:
            os.unlink(path)
        except OSError:
            pass

    def prepare(
        self,
        *,
        variant: Optional[str] = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
        id: Optional[int] = None,
        timeout: float = 30.0,
    ) -> ServeReply:
        """Prepare the configuration (`prepare` command) and return the `prepare` reply as a `ServeReply`."""
        self._check_not_reader_thread("prepare()")
        timeout_val, deadline = _make_deadline(timeout)
        if variant is not None and (not isinstance(variant, str) or not variant):
            raise ValueError("variant must be a non-empty string")
        disable_list = validate_name_sequence(disable, "disable")
        enable_list = validate_name_sequence(enable, "enable")
        manual_list = validate_name_sequence(manual, "manual")
        explicit_id = validate_command_id(id) if id is not None else None

        with self._changed:
            if explicit_id is None:
                cmd_id = self._claim_command_id_locked(None)
            else:
                self._check_command_id_locked(explicit_id)
                cmd_id = explicit_id

        try:
            wire = serve_prepare_command(
                variant=variant,
                disable=disable_list,
                enable=enable_list,
                manual=manual_list,
                command_id=cmd_id,
            )
        except (TypeError, ValueError) as exc:
            raise ServeError(f"invalid command payload: {exc}") from exc
        if len(wire) - 1 > MAX_COMMAND_LINE:
            raise ServeError("prepare command exceeds 64 KiB line limit", reason="invalid-command")

        with self._changed:
            if explicit_id is not None:
                self._claim_command_id_locked(explicit_id)
            slot = self._register_pending_locked(cmd_id, "prepare")
        try:
            self._send_frame(
                wire,
                deadline=deadline,
                timeout_label=timeout_val,
                op_name="prepare",
                command_id=cmd_id,
            )
            with self._changed:
                while True:
                    if slot.reply is not None:
                        return ServeReply(slot.reply)
                    if slot.refusal is not None:
                        ev = slot.refusal
                        raise ServeError(
                            ev.get("message") or "prepare refused",
                            reason=ev.get("reason"),
                            command_id=cmd_id,
                            findings=_refusal_findings(ev),
                        )
                    if self._ended:
                        raise ServeError(
                            f"vehicle_sil_launch serve ended before answering prepare{self._exit_context_locked()}",
                            command_id=cmd_id,
                        )
                    left = _remaining(deadline)
                    if left <= 0:
                        raise ServeError(
                            f"prepare did not answer within {timeout_val} s "
                            f"(command id {cmd_id}; outcome unknown)",
                            reason=REASON_REPLY_TIMEOUT_UNKNOWN,
                            command_id=cmd_id,
                            unsent=False,
                        )
                    self._changed.wait(_wait_arg(left))
        finally:
            with self._changed:
                if self._pending.get(cmd_id) is slot:
                    self._pending.pop(cmd_id, None)

    def status(self, timeout: float = 30.0, *, id: Optional[int] = None) -> ServeReply:
        """Query the current `ExecutionStatus` (`status` command) and return the `status` event as a `ServeReply`."""
        self._check_not_reader_thread("status()")
        timeout_val, deadline = _make_deadline(timeout)
        explicit_id = validate_command_id(id) if id is not None else None
        with self._changed:
            cmd_id = self._claim_command_id_locked(explicit_id)
            slot = self._register_pending_locked(cmd_id, "status")

        try:
            line_bytes = _encode_ndjson({"command": "status", "id": cmd_id})
            self._send_frame(
                line_bytes + b"\n",
                deadline=deadline,
                timeout_label=timeout_val,
                op_name="status",
                command_id=cmd_id,
            )
            with self._changed:
                while True:
                    if slot.reply is not None:
                        return ServeReply(slot.reply)
                    if slot.refusal is not None:
                        ev = slot.refusal
                        raise ServeError(
                            ev.get("message") or "status refused",
                            reason=ev.get("reason"),
                            command_id=cmd_id,
                            findings=_refusal_findings(ev),
                        )
                    if self._ended:
                        raise ServeError(
                            f"vehicle_sil_launch serve ended before answering status{self._exit_context_locked()}",
                            command_id=cmd_id,
                        )
                    left = _remaining(deadline)
                    if left <= 0:
                        raise ServeError(
                            f"status did not answer within {timeout_val} s "
                            f"(command id {cmd_id}; outcome unknown)",
                            reason=REASON_REPLY_TIMEOUT_UNKNOWN,
                            command_id=cmd_id,
                            unsent=False,
                        )
                    self._changed.wait(_wait_arg(left))
        finally:
            with self._changed:
                if self._pending.get(cmd_id) is slot:
                    self._pending.pop(cmd_id, None)

    def start(
        self,
        *,
        request: Optional[Union[str, os.PathLike]] = None,
        intent: Optional[Mapping[str, Any]] = None,
        variant: Optional[str] = None,
        params: Optional[Mapping[str, Union[bool, int, float, str]]] = None,
        scenario: Optional[Union[str, os.PathLike]] = None,
        case: Optional[str] = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
        record: Sequence[str] = (),
        record_after_fail_ms: Optional[Union[int, SimTime]] = None,
        record_events: Optional[bool] = None,
        record_can: Optional[bool] = None,
        can_max_bytes: Optional[int] = None,
        connect: Optional[Mapping[str, ConnectSelection]] = None,
        time_policy: Optional[str] = None,
        speed: Optional[Union[float, int, str]] = None,
        start_paused: Optional[bool] = None,
        strict: Optional[bool] = None,
        stop_at: Optional[Union[int, SimTime]] = None,
        stop_at_ms: Optional[Union[int, SimTime]] = None,
        late_tolerance_ms: Optional[Union[int, SimTime]] = None,
        after_scenario: Optional[str] = None,
        allow_scenarios: Optional[bool] = None,
        samples: Optional[Union[Literal["every_step"], Sequence[str]]] = None,
        timeline: Optional[Union[str, os.PathLike]] = None,
        peer: Optional[str] = None,
        initial_inputs: Optional[Mapping[str, Union[bool, int, float]]] = None,
        id: Optional[int] = None,
        timeout: float = 60.0,
    ) -> RunHandle:
        """Start one simulation run (`run` command) and return its `RunHandle`.

        `params` overrides scenario `${name}` template variables and requires `scenario=...`
        (or `allow_scenarios=True` as fallback parameters for dynamic scenarios). To set ECU
        `role: parameter` variables at Step 0, pass `start_paused=True` and apply values via
        `run.control()` (for example `c.write(updates=..., until=ms(0))`).
        """
        self._check_not_reader_thread("start()")
        timeout_val, deadline = _make_deadline(timeout)
        explicit_id = validate_command_id(id) if id is not None else None
        if initial_inputs is not None and peer is None:
            raise ValueError("initial_inputs requires peer")
        valid_peer = validate_peer_name(peer) if peer is not None else None
        valid_initial_inputs = (
            validate_initial_inputs(initial_inputs) if initial_inputs is not None else None
        )
        has_request = request is not None
        intent_dict = _build_run_intent(
            request=request,
            intent=intent,
            variant=variant,
            params=params,
            scenario=scenario,
            case=case,
            disable=disable,
            enable=enable,
            manual=manual,
            record=record,
            record_after_fail_ms=record_after_fail_ms,
            record_events=record_events,
            record_can=record_can,
            can_max_bytes=can_max_bytes,
            connect=connect,
            time_policy=time_policy,
            speed=speed,
            start_paused=start_paused,
            strict=strict,
            stop_at=stop_at,
            stop_at_ms=stop_at_ms,
            late_tolerance_ms=late_tolerance_ms,
            after_scenario=after_scenario,
            allow_scenarios=allow_scenarios,
            samples=samples,
        )

        requested_timeline_raw: Optional[str] = None
        requested_timeline_abs: Optional[str] = None
        if timeline is not None:
            raw_tl = os.fspath(timeline)
            if not isinstance(raw_tl, str):
                raise TypeError("timeline must be a str or os.PathLike[str]")
            if "\x00" in raw_tl:
                raise ValueError("timeline must not contain NUL bytes")
            if raw_tl:
                requested_timeline_raw = _exact_str(raw_tl)
                requested_timeline_abs = _exact_str(self._resolve_child_path(requested_timeline_raw))

        with self._changed:
            if explicit_id is None:
                cmd_id = self._claim_command_id_locked(None)
            else:
                self._check_command_id_locked(explicit_id)
                cmd_id = explicit_id

        temp_request_path: Optional[str] = None
        if has_request:
            try:
                wire = serve_run_command(
                    request=request,
                    timeline=timeline,
                    command_id=cmd_id,
                    peer=valid_peer,
                    initial_inputs=valid_initial_inputs,
                )
            except (TypeError, ValueError) as exc:
                raise ServeError(f"invalid command payload: {exc}") from exc
            if len(wire) - 1 > MAX_COMMAND_LINE:
                raise ServeError("run command exceeds 64 KiB line limit", reason="invalid-command")
        elif intent_dict is not None:
            try:
                wire = serve_run_command(
                    timeline=timeline,
                    command_id=cmd_id,
                    intent=intent_dict,
                    peer=valid_peer,
                    initial_inputs=valid_initial_inputs,
                )
            except (TypeError, ValueError) as exc:
                raise ServeError(f"invalid command payload: {exc}") from exc
            if len(wire) - 1 > MAX_COMMAND_LINE:
                if "cli_params" in intent_dict:
                    raise ServeError("run command exceeds 64 KiB line limit", reason="invalid-command")
                try:
                    temp_request_path = str(write_request_file(intent_dict, prefix="vehicle-sil-serve-request-"))
                except (TypeError, ValueError) as exc:
                    raise ServeError(f"invalid command payload: {exc}") from exc
                with self._changed:
                    self._temp_files.add(temp_request_path)
                try:
                    wire = serve_run_command(
                        request=temp_request_path,
                        timeline=timeline,
                        command_id=cmd_id,
                        peer=valid_peer,
                        initial_inputs=valid_initial_inputs,
                    )
                except (TypeError, ValueError) as exc:
                    self._unlink_temp(temp_request_path)
                    raise ServeError(f"invalid command payload: {exc}") from exc
                if len(wire) - 1 > MAX_COMMAND_LINE:
                    self._unlink_temp(temp_request_path)
                    raise ServeError("run command exceeds 64 KiB line limit", reason="invalid-command")
        else:
            try:
                wire = serve_run_command(
                    timeline=timeline,
                    command_id=cmd_id,
                    peer=valid_peer,
                    initial_inputs=valid_initial_inputs,
                )
            except (TypeError, ValueError) as exc:
                raise ServeError(f"invalid command payload: {exc}") from exc
            if len(wire) - 1 > MAX_COMMAND_LINE:
                raise ServeError("run command exceeds 64 KiB line limit", reason="invalid-command")

        try:
            with self._changed:
                if explicit_id is not None:
                    self._claim_command_id_locked(explicit_id)
                slot = self._register_pending_locked(cmd_id, "run")
        except BaseException:
            self._unlink_temp(temp_request_path)
            raise

        temp_to_delete: Optional[str] = None
        write_started = [False]
        try:
            try:
                self._send_frame(
                    wire,
                    deadline=deadline,
                    timeout_label=timeout_val,
                    op_name="run",
                    command_id=cmd_id,
                    write_started_out=write_started,
                )
            except ServeError as exc:
                if exc.unsent is True:
                    temp_to_delete = temp_request_path
                    temp_request_path = None
                raise
            except BaseException:
                if not write_started[0]:
                    temp_to_delete = temp_request_path
                    temp_request_path = None
                raise

            with self._changed:
                while True:
                    if slot.reply is not None:
                        run_handle = slot.reply
                        run_handle._requested_timeline_raw = requested_timeline_raw
                        run_handle._requested_timeline_abs = requested_timeline_abs
                        temp_to_delete = temp_request_path
                        temp_request_path = None
                        break
                    if slot.refusal is not None:
                        ev = slot.refusal
                        temp_to_delete = temp_request_path
                        temp_request_path = None
                        raise ServeError(
                            ev.get("message") or f"run refused ({ev.get('reason')})",
                            reason=ev.get("reason"),
                            command_id=cmd_id,
                            findings=_refusal_findings(ev),
                        )
                    if self._ended:
                        temp_to_delete = temp_request_path
                        temp_request_path = None
                        raise ServeError(
                            f"vehicle_sil_launch serve ended before starting the run{self._exit_context_locked()}",
                            command_id=cmd_id,
                        )
                    left = _remaining(deadline)
                    if left <= 0:
                        raise ServeError(
                            f"run did not start within {timeout_val} s "
                            f"(command id {cmd_id}; outcome unknown)",
                            reason=REASON_REPLY_TIMEOUT_UNKNOWN,
                            command_id=cmd_id,
                            unsent=False,
                        )
                    self._changed.wait(_wait_arg(left))
        finally:
            with self._changed:
                if self._pending.get(cmd_id) is slot:
                    self._pending.pop(cmd_id, None)
            self._unlink_temp(temp_to_delete)

        return run_handle

    def close_input(self) -> None:
        """Close stdin (EOF shutdown) without waiting for the child process."""
        with self._changed:
            do_close = self._begin_stdin_close_locked()
        self._finish_stdin_close(do_close)

    def _wait_blocked_writer_grace(self, max_grace: float) -> bool:
        """Wait briefly for an in-progress write to finish and deliver stdin EOF."""
        if max_grace > 0:
            grace_deadline = time.monotonic() + max_grace
            with self._changed:
                while self._writer_writing:
                    grace_left = grace_deadline - time.monotonic()
                    if grace_left <= 0:
                        break
                    self._changed.wait(grace_left)
                return self._writer_writing
        with self._changed:
            return self._writer_writing

    def _drain_unreported_reap_errors_locked(self) -> List[str]:
        """Consume and format unreported owned-run reaping failures (caller holds `self._changed`)."""
        active = self._active_run
        if active is not None and active._result_event is None:
            self._unreported_reap_errors.setdefault(active._id, None)
        if not self._unreported_reap_errors:
            return []
        exit_ctx: Optional[str] = None
        messages: List[str] = []
        for run_id, detail in self._unreported_reap_errors.items():
            if detail is None:
                if exit_ctx is None:
                    exit_ctx = self._exit_context_locked()
                messages.append(f"run {run_id} ended without writing a result{exit_ctx}")
            else:
                messages.append(detail)
        self._unreported_reap_errors.clear()
        return messages

    def wait(self, timeout: float = 60.0) -> int:
        """Wait for the launcher child process to exit and return its exit code."""
        self._check_not_reader_thread("wait()")
        timeout_val, deadline = _make_deadline(timeout)
        left = _remaining(deadline)
        timed_out = False
        was_killed = False
        try:
            self._process.wait(0.0 if left <= 0 else _wait_arg(left))
        except subprocess.TimeoutExpired:
            timed_out = True
            with self._changed:
                has_active_run = self._active_run is not None and self._active_run._result_event is None
                do_close = self._begin_stdin_close_locked()
                writer_stuck = not do_close and self._writer_writing
            self._finish_stdin_close(do_close)
            if has_active_run:
                if writer_stuck:
                    writer_stuck = self._wait_blocked_writer_grace(_BLOCKED_WRITER_GRACE_S)
                if not writer_stuck:
                    try:
                        self._process.wait(timeout=_CLEANUP_TIMEOUT_S)
                    except subprocess.TimeoutExpired:
                        pass
            if self._process.poll() is None:
                was_killed = True
                try:
                    self._process.kill()
                except OSError:
                    pass
                try:
                    self._process.wait(timeout=_POST_KILL_WAIT_S)
                except subprocess.TimeoutExpired:
                    pass

        if not timed_out:
            with self._changed:
                do_close = self._begin_stdin_close_locked()
            self._finish_stdin_close(do_close)

        writer_joined = self._join_writer(_POST_KILL_WAIT_S)
        reader_joined = True
        if self._reader is not None:
            self._reader.join(_POST_KILL_WAIT_S)
            reader_joined = not self._reader.is_alive()
        stderr_joined = True
        if self._stderr_reader is not None:
            self._stderr_reader.join(_POST_KILL_WAIT_S)
            stderr_joined = not self._stderr_reader.is_alive()

        rc = self._process.poll()
        unconfirmed: List[str] = []
        if rc is None:
            unconfirmed.append(f"child process pid {self._process.pid} did not exit")
        if not writer_joined:
            unconfirmed.append("writer thread did not exit")
        if not reader_joined:
            unconfirmed.append("stdout reader thread did not exit")
        if not stderr_joined:
            unconfirmed.append("stderr reader thread did not exit")
        with self._changed:
            unconfirmed.extend(self._drain_unreported_reap_errors_locked())

        if timed_out:
            action = "it was killed" if was_killed else "stopped on timeout"
            err = ServeError(
                f"vehicle_sil_launch serve did not end within {timeout_val} s: {action}",
                reason=REASON_REAP_UNCONFIRMED if unconfirmed else REASON_TIMEOUT,
            )
            if unconfirmed:
                err.add_note(f"child/thread shutdown unconfirmed: {'; '.join(unconfirmed)}")
            raise err from None
        if unconfirmed:
            raise ServeError(
                f"vehicle_sil_launch serve exit verification unconfirmed: {'; '.join(unconfirmed)}",
                reason=REASON_REAP_UNCONFIRMED,
            )
        assert rc is not None
        return rc

    def __enter__(self) -> "Serve":
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        if exc_type is not None:
            try:
                self.close()
            except ServeError as close_exc:
                if exc_val is not None:
                    close_msg = str(close_exc)
                    existing_notes = getattr(exc_val, "__notes__", ())
                    if close_msg != str(exc_val) and not any(close_msg in note for note in existing_notes):
                        exc_val.add_note(f"vehicle-sil serve close unconfirmed: {close_exc}")
        else:
            self.close()

    def close(self, timeout: float = 60.0) -> Optional[int]:
        """Close admissions, end stdin safely, verify child exit, join I/O threads, and clean temp files."""
        self._check_not_reader_thread("close()")
        timeout_val, deadline = _make_deadline(timeout)
        with self._changed:
            while True:
                if self._close_done:
                    if self._close_error is not None:
                        raise _copy_serve_error(self._close_error)
                    return self._process.poll()
                if not self._closing:
                    self._closing = True
                    self._closed = True
                    do_close = self._begin_stdin_close_locked()
                    writer_stuck = not do_close and self._writer_writing
                    break
                left = _remaining(deadline)
                if left <= 0:
                    raise ServeError(
                        f"vehicle_sil_launch serve close did not finish within {timeout_val} s",
                        reason=REASON_TIMEOUT,
                    )
                self._changed.wait(_wait_arg(left))

        try:
            self._finish_stdin_close(do_close)
            if writer_stuck:
                # Writer holds BufferedWriter lock in a blocking write; wait up to a brief grace
                # window for a normal write to complete and deliver stdin EOF before treating the
                # pipe as wedged and escalating straight to kill().
                writer_stuck = self._wait_blocked_writer_grace(min(_remaining(deadline), _BLOCKED_WRITER_GRACE_S))
            if not writer_stuck:
                left = _remaining(deadline)
                try:
                    self._process.wait(0.0 if left <= 0 else _wait_arg(left))
                except subprocess.TimeoutExpired:
                    pass

            if self._process.poll() is None:
                try:
                    self._process.kill()
                except OSError:
                    pass
                try:
                    self._process.wait(timeout=_POST_KILL_WAIT_S)
                except subprocess.TimeoutExpired:
                    pass

            writer_joined = self._join_writer(_POST_KILL_WAIT_S)
            reader_joined = True
            if self._reader is not None:
                self._reader.join(_POST_KILL_WAIT_S)
                reader_joined = not self._reader.is_alive()
                if reader_joined and self._process.stdout is not None:
                    try:
                        self._process.stdout.close()
                    except OSError:
                        pass
            stderr_joined = True
            if self._stderr_reader is not None:
                self._stderr_reader.join(_POST_KILL_WAIT_S)
                stderr_joined = not self._stderr_reader.is_alive()
                if stderr_joined and self._process.stderr is not None:
                    try:
                        self._process.stderr.close()
                    except OSError:
                        pass

            with self._changed:
                paths = list(self._temp_files)
                self._temp_files.clear()
            for path in paths:
                try:
                    os.unlink(path)
                except OSError:
                    pass

            rc = self._process.poll()
            unconfirmed: List[str] = []
            if rc is None:
                unconfirmed.append(f"child process pid {self._process.pid} did not exit after kill")
            if not writer_joined:
                unconfirmed.append("writer thread did not exit")
            if not reader_joined:
                unconfirmed.append("stdout reader thread did not exit")
            if not stderr_joined:
                unconfirmed.append("stderr reader thread did not exit")

            with self._changed:
                unconfirmed.extend(self._drain_unreported_reap_errors_locked())
                close_error: Optional[ServeError] = None
                if unconfirmed:
                    close_error = ServeError(
                        f"vehicle_sil_launch serve shutdown unconfirmed: {'; '.join(unconfirmed)}",
                        reason=REASON_REAP_UNCONFIRMED,
                    )
                self._close_error = close_error
                self._close_done = True
                self._changed.notify_all()
            if close_error is not None:
                raise _copy_serve_error(close_error)
            return rc
        except BaseException:
            with self._changed:
                if not self._close_done:
                    self._closing = False
                    self._changed.notify_all()
            raise
