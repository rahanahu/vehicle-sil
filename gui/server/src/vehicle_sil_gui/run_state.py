"""Pure run-state, intent, validation, and payload projection helpers for RunManager.

Contains only deterministic data structures and functions with no asyncio, lock, or subprocess I/O.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from . import __version__, control
from .allowed import RunFacts
from .can_trace import CAN_LIMITS, CanLimits
from .contracts import (
    PROTOCOL,
    SERVER_FEATURES,
    RunStartCondition,
    StopSessionRequest,
    parse_time_command_request,
    parse_time_command_request_with_options,
)
from .contracts.connect import ConnectValue, connect_endpoints
from .launcher import (
    SPEED_MAX,
    SPEED_MIN,
    STEP_MS_MAX,
)
from .paths import ConfigFile
from .recording import Recording
from .refusal import Refused
from .runtime_protocol import HotDecision
from .session import Limits, Session, now_iso
from .variables import AT_MS_MAX, Limits as VariableLimits

# The speed of a run that the GUI protocol starts without one: real time. The launcher's own default (`max`) is for
# the command line; this is the only place that decides the GUI's (it is also told to clients in `limits.speed_default`).
SPEED_DEFAULT = 1


@dataclass(frozen=True)
class _ResolvedRun:
    config: ConfigFile
    scenario: str | None
    intent: dict
    disable: list[str]
    manual: list[str]
    hot_decision: HotDecision
    known_networks: list[str] | None
    checked_stamp: tuple
    checked_sha256: str | None
    checked_version: object | None = None
    peer: str | None = None
    initial_inputs: dict[str, bool | int | float] | None = None
    expect_xl: dict[str, tuple[int, int, int, int]] | None = None


def variables_ending(session: Session) -> bool:
    return (
        session.phase in ("stopping", "ended")
        or session.stop != "none"
        or session.result is not None
        or not session.launcher_running
    )


def is_failed_run(session: Session) -> bool:
    if session.scenario_status == "failed":
        return True
    res = session.result
    if not isinstance(res, dict):
        return False
    if res.get("result") == "failed":
        return True
    scenario = res.get("scenario")
    return isinstance(scenario, dict) and scenario.get("status") == "failed"


def retained_timeline_status(session: Session) -> Literal["passed", "failed", "ended"]:
    if is_failed_run(session):
        return "failed"
    if session.scenario is not None and session.scenario_status == "passed":
        return "passed"
    return "ended"


def build_retained_timeline_summary(session: Session, *, timeline_url: str) -> dict[str, Any]:
    raw_variant = session.intent.get("variant")
    variant = raw_variant if isinstance(raw_variant, str) and raw_variant else None
    raw_params = session.intent.get("params")
    params = dict(raw_params) if isinstance(raw_params, dict) and raw_params else None
    return {
        "run_id": session.id,
        "timeline_url": timeline_url,
        "file": session.file,
        "variant": variant,
        "scenario": session.scenario,
        "scenario_name": session.scenario_name,
        "case": session.scenario_case,
        "params": params,
        "status": retained_timeline_status(session),
        "started_at": session.started_at,
        "ended_at": session.ended_at if session.ended_at is not None else now_iso(),
        "ended_sim_ms": session.ended_sim_ms,
        "has_can_log": False,
    }


def expected_peers(check: object) -> int:
    if not isinstance(check, dict):
        return 0
    participants = check.get("participants")
    if not isinstance(participants, list):
        return 0
    return sum(
        1 for p in participants
        if isinstance(p, dict)
        and p.get("status") == "described"
        and not p.get("manual")
        and isinstance(p.get("variables"), list)
        and len(p["variables"]) > 0
    )


def first_finding_summary(findings: object) -> str:
    if not isinstance(findings, list):
        return ""
    valid = [f for f in findings if isinstance(f, dict) and isinstance(f.get("message"), str) and f["message"].strip()]
    if not valid:
        return ""
    errors = [f for f in valid if f.get("severity") == "error"]
    warnings = [f for f in valid if f.get("severity") == "warning"]
    group = errors or warnings or valid
    first = group[0]
    file = first.get("file")
    line = first.get("line")
    loc = ""
    if isinstance(file, str) and file:
        loc = f"{file}:{line}: " if isinstance(line, int) and not isinstance(line, bool) and line > 0 else f"{file}: "
    elif isinstance(line, int) and not isinstance(line, bool) and line > 0:
        loc = f"line {line}: "
    msg = " ".join(first["message"].split())
    if len(msg) > 240:
        msg = msg[:237].rstrip() + "..."
    more = f" (+{len(group) - 1} more)" if len(group) > 1 else ""
    return f"{loc}{msg}{more}"


def check_failed_message(relative: str, result: dict) -> str:
    errors = result.get("errors")
    what = f"{errors} error(s)" if isinstance(errors, int) and errors else f"the result {result.get('result')!r}"
    summary = first_finding_summary(result.get("findings"))
    if summary:
        return f"the check of {relative} found {what}, so no run was started: {summary}"
    return (f"the check of {relative} found {what}, so no run was started: fix what detail.findings lists "
            "(the same findings as POST api/check), then start again")


def launcher_refusal(launcher_state: dict | None, name: str) -> tuple[str, str] | None:
    item = launcher_state["allowed"].get(name) if launcher_state else None
    if not isinstance(item, dict) or item.get("ok") is not False or not isinstance(item.get("reason"), str):
        return None
    message = item.get("message")
    return item["reason"], message if isinstance(message, str) else f"the launcher does not accept {name} now"


def build_app_payload(
    *,
    instance: str,
    root: Path,
    initial_file: str | None,
    launcher_info: dict,
    limits: Limits,
    check_timeout_s: float,
    variable_limits: VariableLimits,
    can_limits: CanLimits = CAN_LIMITS,
) -> dict:
    v = variable_limits
    return {
        "vehicle_sil_gui": PROTOCOL, "version": __version__, "instance": instance,
        "root": str(root), "initial_file": initial_file,
        "launcher": launcher_info,
        "limits": {"log_lines_per_source": limits.log_lines_per_source,
                   "check_timeout_s": check_timeout_s, "speed_min": SPEED_MIN, "speed_max": SPEED_MAX,
                   "speed_default": SPEED_DEFAULT,
                   "step_ms_max": STEP_MS_MAX,
                   "watches": v.watches, "watch_variables": v.watch_variables,
                   "watch_period_ms_min": v.period_ms_min, "watch_period_ms_max": v.period_ms_max,
                   "writes_per_request": v.writes_per_request, "write_at_ms_max": AT_MS_MAX,
                   "write_timeout_s": v.write_timeout_s,
                   "can": can_limits.to_dict()},
        "features": list(SERVER_FEATURES),
    }


def build_recording_payload(
    *,
    run_id: str,
    file: str,
    state: str,
    peers: dict,
    recording: Recording,
    ended_sim_ms: int | None,
    directory: str | None = None,
    kept_inputs: dict[str, dict[str, dict[str, object]]] | None = None,
) -> dict:
    enums = {
        (peer, name): entry["enum"]
        for peer, p in peers.items()
        for name, entry in p.index.items()
        if entry.get("enum")
    }
    return {
        "recording": recording.to_json(
            run_id,
            file,
            state,
            enums,
            ended_sim_ms,
            directory=directory,
            kept_inputs=kept_inputs,
        )
    }


def no_timeline_refusal(run_id: str, kept: int) -> Refused:
    return Refused(
        404,
        "no-timeline",
        f"run {run_id} has no timeline file on this server: a scenario run or a manual run with "
        "recorded signals, events, or CAN frames records one, and it can be read once the run "
        f"has ended; the server keeps the files of the last {kept} such runs until "
        "it stops",
        {"run_id": run_id},
    )


def needs_run_metadata(disable: list[str], manual: list[str], connect: dict[str, ConnectValue]) -> bool:
    has_external_connect = next(connect_endpoints(connect), None) is not None
    return bool(disable or manual or has_external_connect)


def should_record_timeline(scenario: str | None, intent: dict) -> bool:
    if scenario is not None:
        return True
    return bool(intent.get("record")) or bool(intent.get("record_events")) or bool(intent.get("record_can"))


def build_session_intent(intent: dict, scenario: str | None) -> dict:
    session_intent: dict = {}
    for k, v in intent.items():
        if k == "scenario":
            continue
        session_intent[k] = list(v) if isinstance(v, list) else dict(v) if isinstance(v, dict) else v
    if scenario is not None:
        session_intent["scenario"] = scenario
    return session_intent


def extract_preflight_timing(intent: dict) -> dict:
    return {k: intent[k] for k in ("stop_at_ms", "late_tolerance_ms") if k in intent}


def build_recording_for_run(scenario: str | None) -> Recording:
    if scenario is None:
        return Recording()
    return Recording(available=False, reason="this run plays a scenario: its writes are the scenario's own")


def extract_passed_check_names(passed_check: dict) -> list[str] | None:
    participants = passed_check.get("participants")
    if not isinstance(participants, list):
        return None  # the check of a run result (no check event came) carries no participants: it cannot say
    names = [
        p["name"] for p in participants
        if isinstance(p, dict) and isinstance(p.get("name"), str)
    ]
    if names or passed_check.get("result") not in ("usage",):
        return names
    return None


def validate_run_start_condition(
    if_current: RunStartCondition | None,
    *,
    instance: str,
    current_run_id: str | None,
) -> None:
    """Validates `POST /api/run`'s optional `if_current` precondition against `(instance, current_run_id)`."""
    if if_current is None:
        return
    if if_current.instance != instance:
        raise Refused(
            409,
            "session-changed",
            f"instance {if_current.instance!r} does not match this server instance ({instance!r}): no run was started",
        )
    if if_current.run_id != current_run_id:
        raise Refused(
            409,
            "session-changed",
            "the current run has changed: no run was started",
        )


def validate_stop_target(
    req: StopSessionRequest,
    *,
    instance: str,
    starting: bool,
    current_run_id: str | None,
) -> None:
    if req.instance != instance or starting or current_run_id is None or current_run_id != req.run_id:
        raise Refused(409, "session-changed", "the run has changed: no stop was sent")


def can_request_stop(run_facts: RunFacts, *, force: bool) -> bool:
    return run_facts.stoppable and run_facts.stop != "forced" and (force or run_facts.stop == "none")


def validate_time_command_with_options(
    body: dict,
    *,
    instance: str,
    starting: bool,
    current_run_id: str | None,
    session_state: str | None,
    launcher_running: bool,
    can_send: bool,
    launcher_state: dict | None,
) -> tuple[dict, bool, int | None]:
    try:
        command, run_id, req_instance, wait, wait_timeout_ms = parse_time_command_request_with_options(body)
    except ValueError as exc:
        raise Refused(400, "invalid-field", str(exc)) from None
    pre_detail = {"mutated": False} if wait else None
    if req_instance != instance or starting or current_run_id is None or run_id != current_run_id:
        raise Refused(409, "session-changed", "the run has changed: no time command was sent", pre_detail)
    if session_state != "running" or not launcher_running or not can_send:
        raise Refused(409, "not-running", "no simulation is running: time commands go to the run that is "
                                          "running", pre_detail)
    said = launcher_refusal(launcher_state, command["command"])
    if said is not None and said[0] == "not-running":
        raise Refused(409, "not-running", said[1], pre_detail)
    return command, wait, wait_timeout_ms


def validate_time_command(
    body: dict,
    *,
    instance: str,
    starting: bool,
    current_run_id: str | None,
    session_state: str | None,
    launcher_running: bool,
    can_send: bool,
    launcher_state: dict | None,
) -> dict:
    command, _, _ = validate_time_command_with_options(
        body,
        instance=instance,
        starting=starting,
        current_run_id=current_run_id,
        session_state=session_state,
        launcher_running=launcher_running,
        can_send=can_send,
        launcher_state=launcher_state,
    )
    return command


def validate_write_target(
    body: dict,
    *,
    instance: str,
    starting: bool,
    current_run_id: str | None,
    session_state: str | None,
    launcher_running: bool,
    launcher_state: dict | None,
    scenario: str | None,
    scenario_handed_over: bool,
) -> None:
    meant = body.get("run_id") if isinstance(body, dict) else None
    if not isinstance(meant, str) or not meant:
        raise Refused(400, "invalid-field", "a write needs run_id: the id of the run it is meant for (the "
                                            "id of the summary of GET api/session, or of hello)")
    inst = body.get("instance") if isinstance(body, dict) else None
    if not isinstance(inst, str) or not inst:
        raise Refused(400, "invalid-field",
                      "instance must be the server instance from the run or session answer")
    if inst != instance or starting or current_run_id is None or meant != current_run_id:
        raise Refused(409, "session-changed",
                      "the run has changed: nothing was written; look at the variables of "
                      "this run before writing to it")
    if session_state != "running" or not launcher_running:
        raise Refused(409, "not-running", "no simulation is running: variables are written to the run that "
                                          "is running")
    said = launcher_refusal(launcher_state, "write")
    if said is not None and said[0] == "scenario-running" and scenario_handed_over:
        said = None
    if said is None and launcher_state is None and scenario is not None and not scenario_handed_over:
        said = ("scenario-running", f"the run {current_run_id} plays the scenario {scenario}: "
                                    "variables cannot be written while it runs (the scenario must give the "
                                    "same result every time); read them, or start a run without a scenario "
                                    "to write")
    if said is not None:
        raise Refused(409, said[0], said[1])


def validate_control_started(event: dict, *, run_id: str | None = None, token: str | None = None) -> str:
    """The address of the run's control server from its control_server event: of this run, on 127.0.0.1, without
    TLS, asking for the credentials this GUI server gave it (token). ValueError says what is wrong."""
    if run_id is not None and event.get("run") != run_id:
        raise ValueError(f"the launcher's control_server event is of another run ({event.get('run')!r}, not "
                         f"{run_id!r})")
    address = control.check_address(event.get("address"))
    if event.get("tls") is True:
        raise ValueError("the launcher's control server asks for TLS, which this GUI server did not ask for")
    if token and event.get("credentials") is not True:
        raise ValueError("the launcher's control server does not ask for the credentials this GUI server gave it")
    return address
