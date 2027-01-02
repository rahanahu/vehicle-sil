"""Shared metadata, request parsing, stdout JSON emission, and allowed/result builders for `stub_launcher`."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import stat
import sys

from vehicle_sil_gui import __version__

DEFAULT_FEATURES = [
    "events", "stdin-commands", "request", "check-variables", "speed", "start-paused",
    "time-commands", "stdin-run-until", "state", "control-links", "scenario",
    "manual-participants", "control-server", "initial-control-v1", "timeline", "run-stop-at", "scenario-end-ms", "scenario-handover",
    "scenario-cases", "scenario-templates",
    "connections", "connect", "check-text", "compare-commands", "serve", "check-file-only",
    "serve-prepare", "control-metrics", "external-registry", "record-signals", "record-after-fail",
    "manual-timeline", "record-events", "record-can", "can-live", "can-monitor", "check-scenario-only",
]


def peer_variables(name: str) -> list[dict]:
    base = "engine" if name in ("Engine", "-name") else name.lower()
    vars_list = [
        {"name": "ecu.connected", "type": "bool", "causality": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on",
         "items": [], "builtin": True},
        {"name": f"{base}.demand", "type": "real", "causality": "input", "unit": "%", "min": 0, "max": 100,
         "step": None, "description": "requested level", "items": [], "builtin": False},
        {"name": f"{base}.speed", "type": "integer", "causality": "output", "unit": "rpm", "min": None,
         "max": None, "step": None, "description": "", "items": [], "builtin": False},
        {"name": f"{base}.mode", "type": "enum", "causality": "parameter", "unit": "", "min": None, "max": None,
         "step": None, "description": "operating mode",
         "items": [{"name": "off", "value": 0}, {"name": "on", "value": 1}], "builtin": False},
    ]
    if os.environ.get("REPLAY_VARIABLES") == "more":
        vars_list += [
            {"name": f"{base}.enabled", "type": "bool", "causality": "input", "unit": "", "min": None, "max": None,
             "step": None, "description": "switched on", "items": [], "builtin": False},
            {"name": f"{base}.warning", "type": "bool", "causality": "output", "unit": "", "min": None, "max": None,
             "step": None, "description": "the demand is above 50", "items": [], "builtin": False},
            {"name": f"{base}.offset", "type": "real", "causality": "input", "unit": "rpm", "min": None, "max": None,
             "step": None, "description": "added to the speed", "items": [], "builtin": False},
        ]
    return vars_list


def version() -> str:
    return os.environ.get("REPLAY_VERSION") or __version__


def external_network_kind(text: str) -> str:
    """Follow the kind of the ETH_EXT fixture when it is edited during a GUI test."""
    match = re.search(r"(?m)^\s*- name: ETH_EXT\n[ \t]+kind: (can|ethernet)\s*$", text)
    return match[1] if match else "ethernet"


def features() -> list[str]:
    if "REPLAY_FEATURES" in os.environ:
        return [f for f in os.environ["REPLAY_FEATURES"].split(",") if f]
    return list(DEFAULT_FEATURES)


def fault_of(text: str) -> str | None:
    if env_fault := os.environ.get("REPLAY_FAULT"):
        return env_fault
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("# replay-fault:"):
            return s.split(":", 1)[1].strip()
    if "failing_dashboard" in text:
        return "participant-crash"
    return None


def record_seen_request(argv: list[str], req_path: str | None) -> None:
    seen_dir = os.environ.get("REPLAY_SEEN_REQUESTS")
    if not seen_dir or not req_path:
        return
    try:
        d = Path(seen_dir)
        idx = len(list(d.iterdir()))
        st_mode = stat.S_IMODE(os.stat(req_path).st_mode)
        txt = Path(req_path).read_text(encoding="utf-8")
        (d / f"{idx}.json").write_text(
            json.dumps({"argv": argv, "path": req_path, "mode": st_mode, "text": txt}),
            encoding="utf-8",
        )
    except OSError:
        pass


def read_request(argv: list[str]) -> tuple[dict, str | None]:
    req: dict = {}
    req_path: str | None = None
    if "--request" in argv:
        idx = argv.index("--request")
        if idx + 1 < len(argv):
            req_path = argv[idx + 1]
            record_seen_request(argv, req_path)
            try:
                req = json.loads(Path(req_path).read_text(encoding="utf-8"))
            except Exception:
                req = {}
    dis = list(req.get("disable", []))
    ena = list(req.get("enable", []))
    man = list(req.get("manual", []))
    rec = list(req.get("record", []))
    variant = req.get("variant")
    scenario = req.get("scenario")
    scenario_case = req.get("case")
    record_after_fail_ms = req.get("record_after_fail_ms")
    record_events = bool(req.get("record_events"))
    record_can = bool(req.get("record_can"))
    i = 0
    while i < len(argv):
        if argv[i] == "--disable" and i + 1 < len(argv):
            dis.append(argv[i + 1]); i += 2
        elif argv[i] == "--enable" and i + 1 < len(argv):
            ena.append(argv[i + 1]); i += 2
        elif argv[i] == "--manual" and i + 1 < len(argv):
            man.append(argv[i + 1]); i += 2
        elif argv[i] == "--record" and i + 1 < len(argv):
            rec.append(argv[i + 1]); i += 2
        elif argv[i] == "--record-after-fail-ms" and i + 1 < len(argv):
            try:
                record_after_fail_ms = int(argv[i + 1])
            except ValueError:
                record_after_fail_ms = argv[i + 1]
            i += 2
        elif argv[i] == "--variant" and i + 1 < len(argv):
            variant = argv[i + 1]; i += 2
        elif argv[i] == "--scenario" and i + 1 < len(argv):
            scenario = argv[i + 1]; i += 2
        elif argv[i] == "--case" and i + 1 < len(argv):
            scenario_case = argv[i + 1]; i += 2
        elif argv[i] == "--record-events":
            record_events = True; i += 1
        elif argv[i] == "--record-can":
            record_can = True; i += 1
        else:
            i += 1
    if dis:
        req["disable"] = dis
    if ena:
        req["enable"] = ena
    if man:
        req["manual"] = man
    if rec:
        req["record"] = list(dict.fromkeys(rec))
    if variant is not None:
        req["variant"] = variant
    if scenario is not None:
        req["scenario"] = scenario
    if scenario_case is not None:
        req["case"] = scenario_case
    if record_after_fail_ms is not None:
        req["record_after_fail_ms"] = record_after_fail_ms
    if record_events:
        req["record_events"] = True
    if record_can:
        req["record_can"] = True
    return req, req_path


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def outside_time_refusal(command: str) -> str:
    return (
        "this run is connected outside the simulation and uses --time-policy realtime: "
        f"{command} is refused because external devices continue while virtual time stands still"
    )


def allowed_map(
    paused: bool,
    running: bool = True,
    scenario: bool = False,
    has_control: bool = True,
    outside_locked: bool = False,
    handed_over: bool = False,
    outside_connected: bool = False,
) -> dict:
    if not running:
        nr = {"ok": False, "reason": "not-running", "message": "the simulation is not running", "caution": None}
        return {"pause": nr, "resume": nr, "step": nr, "speed": nr, "run_until": nr, "stop": nr, "write": nr}
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    not_paused_step = {
        "ok": False, "reason": "not-paused",
        "message": "step works while the simulation is paused: pause it first",
        "caution": None, "min_ms": 1, "max_ms": 1000000000000,
    }
    ok_step = {"ok": True, "reason": None, "message": None, "caution": None, "min_ms": 1, "max_ms": 1000000000000}
    if scenario and not handed_over:
        wr = {
            "ok": False, "reason": "scenario-running",
            "message": "this run plays a scenario: variables cannot be written while it runs",
            "caution": None,
        }
    elif not has_control:
        wr = {
            "ok": False, "reason": "no-control-server",
            "message": "this run has no control server",
            "caution": None,
        }
    else:
        wr = ok
    speed = {**ok, "min": 1e-6, "max": 1000000.0}
    if outside_connected:
        speed["caution"] = {
            "code": "outside-not-real-time",
            "message": "External devices stay on wall-clock time when the simulation runs at another speed.",
        }
    if outside_locked:
        def refusal(command: str) -> dict:
            return {**ok, "ok": False, "reason": "outside-real-time", "message": outside_time_refusal(command)}

        return {
            "pause": refusal("pause"),
            "resume": ok,
            "step": {**refusal("step"), "min_ms": 1, "max_ms": 1000000000000},
            "speed": speed,
            "run_until": refusal("run_until"),
            "stop": ok,
            "write": wr,
        }

    def with_outside_caution(command: str, allowed: dict) -> dict:
        if not outside_connected or not allowed["ok"]:
            return allowed
        return {**allowed, "caution": {
            "code": "outside-not-real-time",
            "message": "this run is connected outside the simulation and its time is left to you: "
                       f"{command} is taken, but what is connected does not wait for the virtual time and its bridge still carries "
                       "frames both ways (frames from outside pile up while the simulation stands still); the run then ends "
                       "with the note outside-time-changed",
        }}

    return {
        "pause": with_outside_caution("pause", ok),
        "resume": ok,
        "step": with_outside_caution("step", ok_step if paused else not_paused_step),
        "speed": speed,
        "run_until": with_outside_caution("run_until", ok),
        "stop": ok,
        "write": wr,
    }


def run_check(chk_doc: dict) -> dict:
    """The check of a run result: the check without participants and networks (the check event carries those)."""
    return {k: v for k, v in chk_doc.items() if k not in ("participants", "networks")}


def result_participants(started_parts: list[dict]) -> list[dict]:
    out: list[dict] = []
    for sp in started_parts:
        st = sp["state"]
        is_man = bool(sp.get("manual", False))
        ended = (
            "not_started"
            if is_man or st in ("disabled", "manual", "not_started")
            else ("killed" if st == "killed" else ("stopped" if sp.get("signal") else "exited"))
        )
        out.append({
            "name": sp["name"],
            "required": sp.get("required", True),
            "enabled": sp.get("enabled", st != "disabled"),
            "manual": is_man,
            "for_network": None,
            "ended": ended,
            "exit_code": None if is_man else sp.get("exit_code"),
            "signal": sp.get("signal"),
            "left_processes": False,
            "log": None,
            "control_link": sp.get("control_link", {
                "state": "none", "variables": None, "version": None, "late_messages": 0,
            }),
        })
    return out
