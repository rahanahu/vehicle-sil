"""Persistent `serve` / `serve --once` Events v4 protocol loop for `stub_launcher`."""

from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import sys
import threading
import time

from .common import allowed_map, emit, record_seen_request, run_check, version
from .inspect import inspect_config
from .run import execute_run


def serve_main(argv: list[str]) -> int:
    once = "--once" in argv
    cfg = argv[-1]
    cred_path: Path | None = None
    if "--control-credentials" in argv:
        cred_path = Path(argv[argv.index("--control-credentials") + 1])
    ext_reg_uri: str | None = None
    if "--external-registry" in argv:
        ext_reg_uri = argv[argv.index("--external-registry") + 1]
    want_control = "--control" in argv and cred_path is not None

    _, _, init_fault = inspect_config(cfg, file_only=True)
    if init_fault == "deaf" and sys.platform == "linux":
        import fcntl
        try:
            fcntl.fcntl(0, 1031, 4096)  # F_SETPIPE_SZ
        except OSError:
            pass

    instance = f"feed{os.getpid():012x}"[-16:]
    seq = 0
    t_ms = 0
    status_rev = 0
    run_counter = 0
    current_run: str | None = None
    last_run: str | None = None
    elig_state: dict = {"eligible": False, "reason": None, "message": None}
    launcher_state = "unprepared"

    def next_ev(kind: str, /, **fields) -> dict:
        nonlocal seq, t_ms
        ev = {"event": kind, "seq": seq, "t_ms": t_ms, **fields}
        seq += 1
        t_ms += 10
        return ev

    def _allowed_entry(ok: bool, reason: str | None = None, message: str | None = None) -> dict:
        return {"ok": ok, "reason": reason, "message": message, "caution": None}

    def status_payload(run_state: dict | None = None) -> dict:
        if launcher_state == "contaminated":
            msg = "the launcher is contaminated after an earlier run and cannot continue: start a new launcher"
            prep_allowed = _allowed_entry(False, "contaminated", msg)
            run_allowed = _allowed_entry(False, "contaminated", msg)
        elif launcher_state == "ending":
            msg = "the launcher has been asked to end and takes no run any more: start a new launcher for the next run"
            prep_allowed = _allowed_entry(False, "launcher-ending", msg)
            run_allowed = _allowed_entry(False, "launcher-ending", msg)
        elif launcher_state in ("preparing", "running"):
            suffix = f" ({current_run})" if current_run else ""
            msg = f"a run or prepare is under way{suffix}: wait for it to finish (nothing is queued)"
            prep_allowed = _allowed_entry(False, "busy", msg)
            run_allowed = _allowed_entry(False, "busy", msg)
        else:
            prep_allowed = _allowed_entry(True)
            if os.environ.get("VEHICLE_SIL_TRACE") and not once:
                run_allowed = _allowed_entry(False, "trace-enabled", "serve does not run with VEHICLE_SIL_TRACE set")
            elif launcher_state == "cold_only":
                run_allowed = _allowed_entry(
                    False,
                    elig_state.get("reason") or "not-prepared",
                    elig_state.get("message") or "configuration is not eligible for serve",
                )
            else:
                run_allowed = _allowed_entry(True)
        return {
            "instance": instance,
            "status_rev": status_rev,
            "launcher_state": launcher_state,
            "config": cfg,
            "eligibility": elig_state,
            "launcher_allowed": {
                "prepare": prep_allowed,
                "run": run_allowed,
            },
            "active_run_id": current_run,
            "last_run_id": last_run,
            "run_state": run_state,
        }

    events_ver = 99 if init_fault == "future-events" else 4
    emit(next_ev("hello", vehicle_sil_events=events_ver, vehicle_sil=version(), pid=os.getpid(),
                 file=cfg, arguments=["serve", *argv[1:]], launcher=instance))
    emit(next_ev("status", id=None, **status_payload()))

    cmd_queue: queue.Queue[dict | None] = queue.Queue()

    def stdin_reader() -> None:
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                    cmd_queue.put(obj)
                    if init_fault == "deaf" and isinstance(obj, dict) and obj.get("command") == "run":
                        while True:
                            time.sleep(10)
                except Exception:
                    pass
        except Exception:
            pass
        cmd_queue.put(None)

    threading.Thread(target=stdin_reader, daemon=True).start()

    while True:
        cmd = cmd_queue.get()
        if cmd is None:
            if launcher_state in ("unprepared", "cold_only", "ready"):
                launcher_state = "ending"
                status_rev += 1
                try:
                    emit(next_ev("status", id=None, **status_payload()))
                except BrokenPipeError:
                    pass
            return 0
        cname = cmd.get("command")
        if cname == "status":
            emit(next_ev("status", id=cmd.get("id"), **status_payload()))
        elif cname == "prepare":
            status_rev += 1
            launcher_state = "preparing"
            emit(next_ev("status", id=None, **status_payload()))
            _, pdoc, _ = inspect_config(cfg, cmd, file_only=True)
            elig_state = pdoc["hot_eligibility"]
            status_rev += 1
            launcher_state = "ready" if elig_state["eligible"] else "cold_only"
            emit(next_ev(
                "prepare",
                id=cmd.get("id"),
                accepted=True,
                reason=None,
                message=None,
                status=status_payload(),
                metadata={
                    "participants": [pt["name"] for pt in pdoc["participants"]],
                    "networks": [nt["name"] for nt in pdoc["networks"]],
                    "variants": ["small", "big", "quiet"] if Path(cfg).name == "variants.yaml" else [],
                    "file_sha256": pdoc["file_sha256"],
                },
                findings=pdoc["findings"],
            ))
        elif cname in ("stop", "pause", "resume", "step", "run_until", "speed"):
            emit(next_ev("command", command=cname, source="stdin", accepted=False,
                         reason="not-running", asked_run=cmd.get("run"), id=cmd.get("id"),
                         message="no simulation is running"))
        elif cname == "run":
            if os.environ.get("VEHICLE_SIL_TRACE") and not once:
                emit(next_ev(
                    "command", command="run", source="stdin", accepted=False,
                    reason="trace-enabled",
                    message="serve does not run with VEHICLE_SIL_TRACE set",
                    asked_run=None, id=cmd.get("id"),
                ))
                continue
            if launcher_state == "cold_only":
                emit(next_ev(
                    "command", command="run", source="stdin", accepted=False,
                    reason=elig_state.get("reason") or "not-prepared",
                    message=elig_state.get("message") or "configuration is not eligible for serve",
                    asked_run=None, id=cmd.get("id"),
                ))
                continue
            run_counter += 1
            run_id = f"{instance}-{run_counter}"
            current_run = run_id
            status_rev += 1
            launcher_state = "running"
            req_file = cmd.get("request")
            timeline_file = cmd.get("timeline")
            req_dict: dict = {}
            if isinstance(req_file, str) and req_file:
                record_seen_request(argv, req_file)
                try:
                    req_dict = json.loads(Path(req_file).read_text(encoding="utf-8-sig"))
                except Exception:
                    req_dict = {}
            elif isinstance(cmd.get("intent"), dict):
                req_dict = dict(cmd["intent"])

            state_rev = 1
            start_paused = req_dict.get("start_paused") is True
            emit(next_ev("run_start", run=run_id, id=cmd.get("id"), start_paused=start_paused))
            speed: float | str = req_dict.get("speed") if req_dict.get("speed") is not None else 1
            has_scenario = bool(req_dict.get("scenario"))
            cur_run_state = {
                "rev": state_rev, "phase": "checking", "paused": start_paused, "paused_at_ms": None,
                "paused_at_ns": None, "holding": False, "time_epoch": 0,
                "speed": speed, "pacing": "not-paced" if speed == "max" else "on-time",
                "stop": {"requests": 0, "by": None}, "scenario": has_scenario,
                "handed_over": False, "scenario_over_at_ms": None,
                "allowed": allowed_map(start_paused, False, has_scenario, want_control), "outside": [],
            }
            emit(next_ev("status", id=None, **status_payload(cur_run_state)))
            emit(next_ev("phase", run=run_id, phase="checking"))

            if delay_ms := int(os.environ.get("REPLAY_CHECK_DELAY_MS", "0")):
                time.sleep(delay_ms / 1000.0)

            def settle_run_status(*, ends: bool | None = None) -> dict:
                nonlocal last_run, current_run, status_rev, launcher_state
                will_end = once if ends is None else ends
                last_run = run_id
                current_run = None
                status_rev += 1
                if will_end:
                    launcher_state = "ending"
                else:
                    launcher_state = "ready" if elig_state.get("eligible") else "unprepared"
                return status_payload()

            chk_code, chk_doc, fault = inspect_config(cfg, req_dict, req_path=req_file, file_only=False)
            if fault == "overlong-check":
                huge = dict(chk_doc, test_padding="x" * (17 * 1024 * 1024))
                emit(next_ev("check", run=run_id, check=huge))
            else:
                emit(next_ev("check", run=run_id, check=chk_doc))

            if chk_doc["result"] != "passed":
                for f in chk_doc["findings"]:
                    emit(next_ev("finding", run=run_id, **f))
                emit(next_ev("phase", run=run_id, phase="ended"))
                res_kind = "usage" if chk_doc["result"] == "usage" else "check_failed"
                emit(next_ev("result", run=run_id, launcher_ends=once, status=settle_run_status(ends=once), result={
                    "vehicle_sil_run": 3, "vehicle_sil": version(), "file": cfg,
                    "result": res_kind, "end": res_kind, "ok": False, "simulation": "not_started",
                    "interrupted_by": None, "message": "check failed",
                    "errors": chk_doc["errors"], "warnings": chk_doc["warnings"],
                    "notes": chk_doc["notes"], "check": run_check(chk_doc), "participants": [], "findings": chk_doc["findings"],
                    "timeline": None,
                }))
                if once:
                    return chk_code or 1
                continue

            try:
                rc = execute_run(
                    cfg=cfg,
                    run_id=run_id,
                    once=once,
                    want_control=want_control,
                    cred_path=cred_path,
                    ext_reg_uri=ext_reg_uri,
                    req_dict=req_dict,
                    timeline_file=timeline_file,
                    chk_doc=chk_doc,
                    fault=fault,
                    cmd_queue=cmd_queue,
                    next_ev=next_ev,
                    settle_run_status=settle_run_status,
                )
            except BrokenPipeError:
                return 0
            if rc is not None:
                return rc
