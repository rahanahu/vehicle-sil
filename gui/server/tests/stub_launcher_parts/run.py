"""Simulated run execution (participants, control server, faults, scenarios, interactive loop) for `stub_launcher`."""

from __future__ import annotations

import atexit
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import time
from typing import Any, Callable

from .common import allowed_map, emit, features, outside_time_refusal, result_participants, run_check, version
from .timeline import write_manual_timeline, write_scenario_timeline


class _SleeperPool:
    def __init__(self, *, use_sleepers: bool) -> None:
        self._use_sleepers = use_sleepers
        self._procs: list[subprocess.Popen] = []
        atexit.register(self.cleanup)

    def spawn(self, *, ignore_sig: bool = False) -> int:
        if not self._use_sleepers:
            return os.getpid() + len(self._procs) + 10
        ppid = os.getpid()
        code = "import os, signal, time\n"
        if ignore_sig:
            code += "signal.signal(signal.SIGTERM, signal.SIG_IGN)\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\n"
        code += f"while os.getppid() == {ppid}:\n    time.sleep(0.05)\n"
        proc = subprocess.Popen(
            [sys.executable, "-c", code],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self._procs.append(proc)
        return proc.pid

    def cleanup(self, force_kill: bool = True) -> None:
        for proc in self._procs:
            if proc.poll() is None:
                try:
                    if force_kill:
                        proc.kill()
                    else:
                        proc.terminate()
                except OSError:
                    pass
        for proc in self._procs:
            try:
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except OSError:
                    pass


@dataclass
class _RunContext:
    cfg: str
    name: str
    run_id: str
    once: bool
    want_control: bool
    req_dict: dict
    timeline_file: str | None
    chk_doc: dict
    fault: str | None
    cmd_queue: queue.Queue[dict | None]
    next_ev: Callable[..., dict]
    settle_run_status: Callable[..., dict]
    sleepers: _SleeperPool
    ctrl_server: Any
    started_parts: list[dict]
    dashboard_running: bool
    outside_eth: dict | None
    outside_locked: bool
    is_control_trouble: bool
    trouble: str | None
    tick_s: float
    time_step_ms: int
    scenario: str | None
    has_scenario: bool
    speed: float | str
    stop_at_ms: int | None
    paused: bool
    holding: bool
    state_rev: int = 1
    time_epoch: int = 0
    sim_ms: int = 0
    stop_reqs: int = 0
    paused_ms_total: int = 0
    handed_over: bool = False
    scenario_over_at_ms: int | None = None
    can_networks: list[str] | None = None
    can_started: bool = False
    can_recording: bool = False

    def emit_can_start(self) -> None:
        if self.can_started or not self.req_dict.get("record_can") or "can-live" not in features():
            return
        self.can_started = True
        nets = [
            n["name"]
            for n in self.chk_doc.get("networks", [])
            if isinstance(n, dict) and n.get("kind") == "can" and isinstance(n.get("name"), str)
        ]
        self.can_networks = nets
        if not nets:
            emit(self.next_ev("can_status", run=self.run_id, state="no_can_networks", networks=[]))
            return
        self.can_recording = True
        extra: dict[str, Any] = {"max_bytes": 67_108_864} if os.environ.get("REPLAY_WRITE_CANLOG") == "1" else {}
        emit(self.next_ev("can_status", run=self.run_id, state="recording", networks=nets, **extra))

    def emit_can_sample(self) -> None:
        if not self.can_recording or not self.can_networks:
            return
        nets = self.can_networks
        emit(self.next_ev(
            "can_batch",
            run=self.run_id,
            networks=nets,
            frames=[
                [0.0, 0, 0x123, 0, 4, "11223344"],
                [5.0, 0, 0x0CF00400, 1, 8, "0000001027000000"],
                [10.0, 0, 0x18EAFF17, 1, 3, "04F000"],
            ],
        ))
        if self.fault == "can-dropped":
            emit(self.next_ev(
                "can_dropped",
                run=self.run_id,
                count=7,
                queue={nets[0]: 3},
                stream={nets[0]: 2},
                untimed={nets[0]: 2},
            ))

    def emit_can_end(self) -> None:
        if self.can_recording:
            self.can_recording = False
            extra: dict[str, Any] = {"max_bytes": 67_108_864} if os.environ.get("REPLAY_WRITE_CANLOG") == "1" else {}
            emit(
                self.next_ev(
                    "can_status", run=self.run_id, state="ended", networks=self.can_networks or [], **extra
                )
            )

    def emit_accepted_command(self, command: str, cmd_id: object, **extra) -> None:
        if command != "speed":
            self.time_epoch += 1
        emit(self.next_ev(
            "command", run=self.run_id, command=command, source="stdin",
            accepted=True, message=None, reason=None, id=cmd_id,
            time_epoch=self.time_epoch, **extra,
        ))

    def refuse_outside_time_command(self, cmd: dict) -> bool:
        command = cmd.get("command")
        if self.outside_locked and command in ("pause", "step", "run_until"):
            emit(self.next_ev("command", run=self.run_id, command=command, source="stdin", accepted=False,
                              reason="outside-real-time", id=cmd.get("id"), time_epoch=self.time_epoch,
                              message=outside_time_refusal(command)))
            return True
        return False

    def emit_state(self, phase_name: str) -> None:
        self.state_rev += 1
        outside_rows = (
            [{
                "network": "ETH_EXT",
                **self.outside_eth,
                "participant": "bridge.ETH_EXT",
                "link": "unknown",
                "bus": None,
                "nothing_received": False,
                "condition": "ok",
                "reasons": [],
            }]
            if self.outside_eth and phase_name in ("starting", "waiting", "running", "stopping")
            else []
        )
        paused_at_ms = (0 if self.holding else self.sim_ms) if (self.paused and phase_name in ("waiting", "running")) else None
        emit(self.next_ev(
            "state", run=self.run_id, rev=self.state_rev, phase=phase_name,
            paused=self.paused if phase_name in ("waiting", "running") else False,
            paused_at_ms=paused_at_ms,
            paused_at_ns=None if paused_at_ms is None else paused_at_ms * 1_000_000,
            holding=self.holding if phase_name == "waiting" else False,
            time_epoch=self.time_epoch,
            speed=self.speed,
            pacing="not-paced" if self.speed == "max" else "on-time",
            stop={"requests": self.stop_reqs, "by": "stop command" if self.stop_reqs else None},
            scenario=self.has_scenario,
            handed_over=self.handed_over,
            scenario_over_at_ms=self.scenario_over_at_ms,
            allowed=allowed_map(
                self.paused,
                phase_name in ("waiting", "running"),
                self.has_scenario,
                self.want_control,
                outside_locked=self.outside_locked,
                handed_over=self.handed_over,
                outside_connected=self.outside_eth is not None,
            ),
            outside=outside_rows,
        ))

    def ctrl_step_to(self, target_ms: int, *, is_paused: bool) -> None:
        if self.ctrl_server is None:
            return
        if self.ctrl_server.steps == 0:
            self.ctrl_server.step(0)
        if target_ms > 0 and self.ctrl_server.last_step_ms != target_ms:
            self.ctrl_server.step(target_ms)
        self.ctrl_server.set_time(target_ms, is_paused, time_epoch=self.time_epoch)

    def write_manual_timeline(self, recorded_to_ms: int | None) -> bool:
        return write_manual_timeline(
            timeline_file=self.timeline_file,
            cfg=self.cfg,
            req_dict=self.req_dict,
            chk_doc=self.chk_doc,
            time_step_ms=self.time_step_ms,
            recorded_to_ms=recorded_to_ms,
        )

    def end_started_participants(self) -> None:
        for sp in self.started_parts:
            if sp["state"] == "started":
                emit(self.next_ev("participant", run=self.run_id, name=sp["name"], state="ended", exit_code=0, signal=None))
                sp["state"] = "ended"
                sp["exit_code"] = 0


def _start_control_server(
    *,
    run_id: str,
    once: bool,
    want_control: bool,
    cred_path: Path | None,
    chk_doc: dict,
    has_scenario: bool,
    trouble: str | None,
    availability_mode: bool,
    next_ev: Callable[..., dict],
) -> Any:
    if not (want_control and cred_path is not None):
        return None
    token: str | None = None
    if cred_path.exists():
        try:
            for ln in cred_path.read_text(encoding="utf-8").splitlines():
                parts = ln.strip().split()
                if len(parts) >= 2 and parts[0] == "operator":
                    token = parts[-1]
        except OSError:
            pass
        if once:
            try:
                cred_path.unlink()
            except OSError:
                pass
    if trouble == "bad-address":
        emit(next_ev("control_server", run=run_id, address="0.0.0.0:9999", tls=False, credentials=True))
        return None
    if trouble == "unreachable":
        emit(next_ev("control_server", run=run_id, address="127.0.0.1:1", tls=False, credentials=True))
        return None
    import fake_control
    peers_map = {
        pt["name"]: fake_control.variables(pt["name"])
        for pt in chk_doc["participants"]
        if pt["enabled"] and pt["name"] in ("Engine", "Dashboard")
    }
    avail_map = (
        {pname: fake_control.availability(pname) for pname in peers_map}
        if availability_mode
        else None
    )
    srv_token = "wrong-token" if trouble == "wrong-token" else token
    ctrl_server = fake_control.FakeControl(peers_map, token=srv_token, availability=avail_map)
    if has_scenario:
        ctrl_server.refuse_writes = "this run plays a scenario: variables cannot be written while it runs"
    addr = ctrl_server.start()
    emit(next_ev("control_server", run=run_id, address=addr, tls=False, credentials=True))
    return ctrl_server


def _start_participants(
    *,
    cfg: str,
    name: str,
    run_id: str,
    reg_uri: str,
    req_dict: dict,
    chk_doc: dict,
    fault: str | None,
    is_control_trouble: bool,
    sleepers: _SleeperPool,
    next_ev: Callable[..., dict],
) -> tuple[list[dict], bool, bool]:
    started_parts: list[dict] = []
    has_manual_wait = False
    dashboard_running = False
    for pt in chk_doc["participants"]:
        pname = pt["name"]
        req_flag = bool(pt.get("required", True))
        if not pt["enabled"]:
            emit(next_ev("participant", run=run_id, name=pname, state="disabled"))
            started_parts.append({
                "name": pname, "state": "disabled", "manual": False,
                "required": req_flag, "enabled": False,
            })
        elif pt["manual"]:
            env_map = {"VEHICLE_SIL_LISTEN_ON_NETWORK": "1"} if name == "network.yaml" else None
            ev_data = {
                "name": pname, "state": "manual", "command": pt["command"],
                "command_line": f"{pt['command'][0]} --name {pname} --registry-uri {reg_uri}",
                "working_directory": str(Path(cfg).resolve().parent),
            }
            if env_map is not None:
                ev_data["environment"] = env_map
            emit(next_ev("participant", run=run_id, **ev_data))
            if name == "manual.yaml" and not req_dict.get("manual"):
                emit(next_ev("participant", run=run_id, name=pname, state="joined"))
                started_parts.append({
                    "name": pname, "state": "joined", "manual": True,
                    "required": req_flag, "enabled": True, "exit_code": 0,
                })
            else:
                has_manual_wait = True
                started_parts.append({
                    "name": pname, "state": "manual", "manual": True,
                    "required": req_flag, "enabled": True,
                })
        else:
            pid = sleepers.spawn(ignore_sig=(fault == "ignore-stop" and pname == "Logger"))
            cmd_list = pt["command"]
            if fault == "large-fields" and pname == "Engine":
                cmd_list = [f"--arg-{i}-" + ("x" * 100) for i in range(45)]
            if fault not in ("flood", "participant-crash"):
                emit(next_ev("log", run=run_id, source="vehicle_sil_launch", line=f"starting {pname}"))
            emit(next_ev("participant", run=run_id, name=pname, state="started", pid=pid,
                         command=cmd_list, log=None))
            cl_info = {"state": "none", "variables": None, "version": None, "late_messages": 0}
            if pt.get("describe"):
                emit(next_ev("participant", run=run_id, name=pname, state="joined"))
                if pname == "Dashboard":
                    dashboard_running = True
                if is_control_trouble:
                    if pname == "Engine":
                        emit(next_ev("control_link", run=run_id, name="Engine", state="no_hello"))
                        cl_info = {"state": "no_hello", "variables": None, "version": None, "late_messages": 0}
                    elif pname == "Dashboard":
                        emit(next_ev("control_link", run=run_id, name="Dashboard", state="version_mismatch", version=1))
                        cl_info = {"state": "version_mismatch", "variables": None, "version": 1, "late_messages": 0}
                    elif pname == "Gauge":
                        emit(next_ev("control_link", run=run_id, name="Gauge", state="not_offered"))
                        cl_info = {"state": "not_offered", "variables": None, "version": None, "late_messages": 0}
                else:
                    vcount = len(pt.get("variables") or ()) or 4
                    emit(next_ev("control_link", run=run_id, name=pname, state="connected", variables=vcount))
                    cl_info = {"state": "connected", "variables": vcount, "version": None, "late_messages": 0}
            else:
                emit(next_ev("control_link", run=run_id, name=pname, state="none"))
            started_parts.append({
                "name": pname, "state": "started", "pid": pid, "manual": False,
                "required": req_flag, "enabled": True, "control_link": cl_info,
            })
    return started_parts, has_manual_wait, dashboard_running


def _wait_before_running(ctx: _RunContext, *, has_manual_wait: bool) -> tuple[bool, int | None]:
    if ctx.holding and not has_manual_wait:
        ctx.emit_can_start()
    emit(ctx.next_ev("phase", run=ctx.run_id, phase="waiting"))
    if ctx.holding:
        emit(ctx.next_ev("log", run=ctx.run_id, source="vehicle_sil_launch",
                         line="standing still before the first step (start-paused)"))
        if ctx.ctrl_server is not None:
            ctx.ctrl_server.set_time(0, True, time_epoch=ctx.time_epoch)
    ctx.emit_state("waiting")

    while has_manual_wait or ctx.holding:
        cmd = ctx.cmd_queue.get()
        if cmd is None:
            ctx.sleepers.cleanup()
            if ctx.ctrl_server is not None:
                ctx.ctrl_server.stop()
            return True, 0
        cname = cmd.get("command")
        asked_run = cmd.get("run")
        if asked_run is not None and asked_run != ctx.run_id:
            emit(ctx.next_ev("command", command=cname, source="stdin", accepted=False,
                             reason="run-changed", asked_run=asked_run, id=cmd.get("id"), message="not current run"))
            continue
        if cname == "stop":
            ctx.stop_reqs = max(ctx.stop_reqs, 2 if cmd.get("force") is True else 1)
            ctx.emit_accepted_command("stop", cmd.get("id"))
            ctx.emit_can_end()
            emit(ctx.next_ev("phase", run=ctx.run_id, phase="stopping"))
            ctx.emit_state("stopping")
            ctx.end_started_participants()
            emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
            ctx.emit_state("ended")
            ctx.sleepers.cleanup()
            if ctx.ctrl_server is not None:
                ctx.ctrl_server.set_time(ctx.sim_ms, False, running=False, ended=True, time_epoch=ctx.time_epoch)
                ctx.ctrl_server.stop()
            wrote_manual_tl = ctx.write_manual_timeline(None if has_manual_wait else ctx.sim_ms)
            res_hold: dict = {
                "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
                "result": "stopped", "end": "stopped", "ok": True,
                "simulation": "not_started" if has_manual_wait else "ended",
                "interrupted_by": "stop command", "message": "stopped by command",
                "errors": 0, "warnings": 0, "notes": 0, "check": run_check(ctx.chk_doc),
                "participants": result_participants(ctx.started_parts), "findings": [],
                "timing": {"speed": ctx.speed, "time_step_ms": ctx.time_step_ms, "wall_ms": 100, "paused_ms": 50,
                           "late_steps": 0, "max_late_ms": 0, "slipped_ms": 0, "sim_ms": ctx.sim_ms},
                "timeline": ctx.timeline_file if wrote_manual_tl else None,
            }
            emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result=res_hold))
            return True, (0 if ctx.once else None)
        if ctx.holding and cname == "pause":
            ctx.emit_accepted_command("pause", cmd.get("id"), at_ms=0)
            if ctx.ctrl_server is not None:
                ctx.ctrl_server.set_time(0, True, time_epoch=ctx.time_epoch)
        elif ctx.holding and cname == "speed":
            ctx.speed = cmd.get("value", ctx.speed)
            ctx.emit_accepted_command("speed", cmd.get("id"))
            ctx.emit_state("waiting")
        elif ctx.holding and cname == "step":
            raw_ms = int(cmd.get("ms", ctx.time_step_ms))
            rem = raw_ms % ctx.time_step_ms
            step_ms = raw_ms if rem == 0 else raw_ms + (ctx.time_step_ms - rem)
            ctx.holding = False
            ctx.paused = True
            ctx.paused_ms_total += 50
            ctx.emit_accepted_command("step", cmd.get("id"), ms=step_ms, at_ms=step_ms)
            emit(ctx.next_ev("phase", run=ctx.run_id, phase="running"))
            ctx.sim_ms = step_ms
            ctx.ctrl_step_to(ctx.sim_ms, is_paused=True)
            emit(ctx.next_ev("time", run=ctx.run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
            ctx.emit_state("running")
        elif ctx.holding and cname == "run_until":
            target_ms = int(cmd.get("at_ms", 0))
            ctx.holding = False
            ctx.paused = True
            ctx.paused_ms_total += 50
            ctx.sim_ms = max(0, target_ms)
            ctx.emit_accepted_command("run_until", cmd.get("id"), at_ms=ctx.sim_ms)
            emit(ctx.next_ev("phase", run=ctx.run_id, phase="running"))
            ctx.ctrl_step_to(ctx.sim_ms, is_paused=True)
            emit(ctx.next_ev("time", run=ctx.run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
            ctx.emit_state("running")
        elif ctx.holding and cname == "resume":
            ctx.holding = False
            ctx.paused = False
            ctx.paused_ms_total += 50
            ctx.emit_accepted_command("resume", cmd.get("id"))
            emit(ctx.next_ev("phase", run=ctx.run_id, phase="running"))
            ctx.ctrl_step_to(0, is_paused=False)
            emit(ctx.next_ev("time", run=ctx.run_id, sim_ms=0, actual_speed=1.0,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
            ctx.emit_state("running")
    return False, None


def _apply_running_fault(ctx: _RunContext) -> tuple[bool, int | None]:
    fault = ctx.fault
    if fault == "silent":
        time.sleep(float(os.environ.get("REPLAY_SILENT_S", "4")))
    elif fault == "log-dropped":
        emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line="before drop"))
        emit(ctx.next_ev("log_dropped", run=ctx.run_id, count=125, sources={"Engine": 120, "vehicle_sil_launch": 5}))
        emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line="after drop"))
    elif fault == "launcher-crash":
        if ctx.paused and ctx.ctrl_server is not None:
            # Wait for resume before crashing (used by test_the_launcher_dying_ends_the_variables_and_the_open_operations)
            while ctx.paused:
                cmd = ctx.cmd_queue.get()
                if cmd is None or cmd.get("command") in ("resume", "step", "stop"):
                    break
        sys.stderr.write("replay_launcher: dying on purpose (fault launcher-crash)\n")
        sys.stderr.flush()
        ctx.sleepers.cleanup()
        if ctx.ctrl_server is not None:
            ctx.ctrl_server.stop()
        os._exit(70)
    elif fault == "participant-crash":
        emit(ctx.next_ev("log", run=ctx.run_id, source="Dashboard", line="error: something went wrong, exiting with code 3"))
        emit(ctx.next_ev("participant", run=ctx.run_id, name="Dashboard", state="ended", exit_code=3, signal=None))
        emit(ctx.next_ev("participant", run=ctx.run_id, name="Dashboard", state="failed",
                         reason="process_ended", message="Dashboard exited with code 3"))
        for sp in ctx.started_parts:
            if sp["name"] == "Dashboard":
                sp["state"] = "ended"
                sp["exit_code"] = 3
            elif sp["state"] == "started":
                emit(ctx.next_ev("participant", run=ctx.run_id, name=sp["name"], state="ended", exit_code=0, signal=None))
                sp["state"] = "ended"
                sp["exit_code"] = 0
        f_err = {
            "severity": "error", "code": "participant-failed", "file": ctx.cfg, "line": None,
            "participant": "Dashboard", "network": None, "message": "Dashboard exited with code 3",
        }
        emit(ctx.next_ev("finding", run=ctx.run_id, **f_err))
        ctx.emit_can_end()
        emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
        ctx.emit_state("ended")
        ctx.sleepers.cleanup()
        if ctx.ctrl_server is not None:
            ctx.ctrl_server.stop()
        emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result={
            "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
            "result": "failed", "end": "failed", "ok": False, "simulation": "ended",
            "interrupted_by": None, "message": "The run failed: Dashboard exited with code 3",
            "errors": 1, "warnings": 0, "notes": 0, "check": run_check(ctx.chk_doc),
            "participants": result_participants(ctx.started_parts), "findings": [f_err],
            "timeline": None,
        }))
        return True, (1 if ctx.once else None)
    elif fault == "bad-lines":
        sys.stdout.write("not json at all\n")
        sys.stdout.write("[1, 2, 3]\n")
        sys.stdout.flush()
        ctx.next_ev("skipped_gap")  # increments seq by 1 without emitting, creating seq-gap
        emit(ctx.next_ev("mystery", run=ctx.run_id, colour="blue"))
        emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line="hello", colour="blue"))
    elif fault == "bad-types":
        for bad_ev in (
            {"event": "check", "check": {"participants": 5}},
            {"event": "phase", "phase": 5},
            {"event": "registry", "uri": 5},
            {"event": "participant", "name": 5, "state": "started"},
            {"event": "control_link", "name": 5, "state": "connected"},
            {"event": "log", "source": None, "line": "x"},
            {"event": "finding", "severity": 5, "message": "x"},
            {"event": "time", "sim_ms": "x"},
            {"event": "state", "rev": "x", "allowed": {}},
        ):
            ev = ctx.next_ev(bad_ev["event"], run=ctx.run_id, **{k: v for k, v in bad_ev.items() if k != "event"})
            emit(ev)
    elif fault == "non-finite":
        ev1 = ctx.next_ev("time", run=ctx.run_id, sim_ms=100, actual_speed=1.0)
        sys.stdout.write(json.dumps(ev1).replace("1.0", "NaN") + "\n")
        ev2 = ctx.next_ev("time", run=ctx.run_id, sim_ms=200, actual_speed=1.0)
        sys.stdout.write(json.dumps(ev2).replace("1.0", "1e999") + "\n")
        sys.stdout.flush()
    elif fault == "flood":
        emit(ctx.next_ev("log", run=ctx.run_id, source="Dashboard", line="t=0 ms engine speed 0 rpm (0 messages)"))
        count = int(os.environ.get("REPLAY_FLOOD", "2500"))
        for i in range(count):
            emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line=f"flood line {i}"))
    elif fault == "finding-flood":
        count = int(os.environ.get("REPLAY_FLOOD", "2500"))
        for i in range(count):
            emit(ctx.next_ev("finding", run=ctx.run_id, severity="note", code="flood", message=f"finding {i}"))
    elif fault == "large-result":
        count = min(int(os.environ.get("REPLAY_FLOOD", "1500")), 1500)
        for i in range(count):
            emit(ctx.next_ev("finding", run=ctx.run_id, severity="note", code="flood", message=f"finding {i}"))
    elif fault == "loose-fields":
        emit(ctx.next_ev("finding", run=ctx.run_id, severity="note", message="plain finding"))
        emit(ctx.next_ev("registry", run=ctx.run_id, uri=None))
        emit(ctx.next_ev("participant", run=ctx.run_id, name="Engine", state="started", signal=9, message=123))
        ev_log = ctx.next_ev("log", run=ctx.run_id, source="Engine", line="no t_ms")
        ev_log.pop("t_ms", None)
        emit(ev_log)
    elif fault == "orphan":
        orphan_s = float(os.environ.get("REPLAY_ORPHAN_S", "30"))
        child = subprocess.Popen(
            [sys.executable, "-c", f"import time; time.sleep({orphan_s})"],
            start_new_session=True,
        )
        emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line=f"left a process behind: pid {child.pid}"))
        ctx.emit_can_end()
        ctx.end_started_participants()
        emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
        ctx.emit_state("ended")
        ctx.sleepers.cleanup()
        emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=True, status=ctx.settle_run_status(ends=True), result={
            "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
            "result": "passed", "end": "completed", "ok": True, "simulation": "ended",
            "interrupted_by": None, "message": "The run reached its end without errors",
            "errors": 0, "warnings": 0, "notes": 0, "check": run_check(ctx.chk_doc),
            "participants": result_participants(ctx.started_parts), "findings": [],
            "timeline": None,
        }))
        os._exit(0)
    elif fault == "result-then-wait":
        ctx.emit_can_end()
        ctx.end_started_participants()
        emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
        ctx.emit_state("ended")
        emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=True, status=ctx.settle_run_status(ends=True), result={
            "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
            "result": "passed", "end": "completed", "ok": True, "simulation": "ended",
            "interrupted_by": None, "message": "The run reached its end without errors",
            "errors": 0, "warnings": 0, "notes": 0, "check": run_check(ctx.chk_doc),
            "participants": result_participants(ctx.started_parts), "findings": [],
            "timeline": None,
        }))
        while True:
            cmd = ctx.cmd_queue.get()
            if cmd is None or cmd.get("command") == "stop":
                ctx.sleepers.cleanup()
                os._exit(0)
    return False, None


def _scenario_step_meta(is_fail_sc: bool) -> list[dict[str, object]]:
    if is_fail_sc:
        return [
            {"index": 1, "line": 5, "kind": "set", "name": "step 1", "text": "set Engine.engine.throttle = 50"},
            {"index": 2, "line": 7, "kind": "expect", "name": "step 2", "text": "expect Engine.engine.speed ge 5000"},
            {"index": 3, "line": 9, "kind": "expect", "name": "step 3", "text": "expect Engine.engine.speed eq 0"},
        ]
    return [
        {"index": 1, "line": 5, "kind": "set", "name": "step 1", "text": "set Engine.engine.throttle = 50"},
        {"index": 2, "line": 7, "kind": "wait_until", "name": "step 2", "text": "wait_until Engine.engine.speed ge 1700"},
        {"index": 3, "line": 9, "kind": "expect", "name": "step 3", "text": "expect Engine.engine.speed le 4000"},
    ]


def _run_scenario_phase(ctx: _RunContext) -> tuple[bool, int | None]:
    scenario = ctx.scenario
    assert scenario is not None
    is_fail_sc = "fails" in str(scenario)
    sc_title = "speed too high" if is_fail_sc else "throttle up"
    s1, s2, s3 = _scenario_step_meta(is_fail_sc)
    if ctx.timeline_file:
        write_scenario_timeline(
            timeline_file=ctx.timeline_file,
            cfg=ctx.cfg,
            scenario=scenario,
            sc_title=sc_title,
            is_fail_sc=is_fail_sc,
            req_dict=ctx.req_dict,
            chk_doc=ctx.chk_doc,
            time_step_ms=ctx.time_step_ms,
        )
    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s1, status="running", start_ms=0, at_ms=None, end_ms=0, code=None, message=None))
    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s1, status="passed", start_ms=0, at_ms=0, end_ms=0, code=None, message=None))
    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s2, status="running", start_ms=500, at_ms=None, end_ms=500, code=None, message=None))
    if isinstance(ctx.speed, (int, float)) and ctx.speed <= 0.01:
        # Slow scenario: wait for commands until stopped
        while True:
            cmd = ctx.cmd_queue.get()
            if cmd is None:
                ctx.sleepers.cleanup()
                if ctx.ctrl_server is not None:
                    ctx.ctrl_server.stop()
                return True, 0
            if ctx.refuse_outside_time_command(cmd):
                continue
            cname = cmd.get("command")
            if cname == "stop":
                ctx.stop_reqs = max(ctx.stop_reqs, 2 if cmd.get("force") is True else 1)
                ctx.emit_accepted_command("stop", cmd.get("id"))
                ctx.emit_can_end()
                ctx.end_started_participants()
                emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
                ctx.emit_state("ended")
                ctx.sleepers.cleanup()
                if ctx.ctrl_server is not None:
                    ctx.ctrl_server.stop()
                sc_res: dict = {
                    "file": scenario, "name": sc_title, "status": "incomplete",
                    "over_at_ms": None, "end_ms": None,
                    "steps": [
                        {**s1, "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None},
                        {**s2, "status": "incomplete", "start_ms": 500, "at_ms": None, "end_ms": 500, "code": None, "message": None},
                        {**s3, "status": "not_run", "start_ms": None, "at_ms": None, "end_ms": None, "code": None, "message": None},
                    ],
                }
                emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result={
                    "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
                    "result": "stopped", "end": "stopped", "ok": True, "simulation": "ended",
                    "interrupted_by": "stop command", "message": "stopped by command",
                    "errors": 0, "warnings": 0, "notes": 0,
                    "check": run_check(ctx.chk_doc), "participants": result_participants(ctx.started_parts), "findings": [],
                    "scenario": sc_res, "timeline": ctx.timeline_file,
                }))
                return True, (0 if ctx.once else None)
            if cname in ("pause", "resume", "step", "speed", "run_until"):
                if cname == "pause":
                    ctx.paused = True
                elif cname == "resume":
                    ctx.paused = False
                elif cname == "speed":
                    ctx.speed = cmd.get("value", ctx.speed)
                extra: dict = {}
                if cname == "step":
                    raw_ms = int(cmd.get("ms", ctx.time_step_ms))
                    extra = {"ms": raw_ms, "at_ms": ctx.sim_ms + raw_ms}
                elif cname == "run_until":
                    extra = {"at_ms": int(cmd.get("at_ms", ctx.sim_ms))}
                ctx.emit_accepted_command(cname, cmd.get("id"), **extra)
                ctx.emit_state("running")
    if is_fail_sc:
        msg = f"{scenario}, line 7: expected Engine.engine.speed == 9999"
        emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s2, status="failed", start_ms=500, at_ms=500, end_ms=500,
                         code="scenario-failed", message=msg))
        f_sc = {"severity": "error", "code": "scenario-failed", "file": scenario, "line": 7,
                "participant": "Engine", "network": None, "message": msg}
        emit(ctx.next_ev("finding", run=ctx.run_id, **f_sc))
        ctx.emit_can_end()
        ctx.end_started_participants()
        emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
        ctx.emit_state("ended")
        ctx.sleepers.cleanup()
        if ctx.ctrl_server is not None:
            ctx.ctrl_server.stop()
        sc_res = {
            "file": scenario, "name": sc_title, "status": "failed",
            "over_at_ms": 500, "end_ms": None,
            "steps": [
                {**s1, "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None},
                {**s2, "status": "failed", "start_ms": 500, "at_ms": 500, "end_ms": 500, "code": "scenario-failed", "message": msg},
                {**s3, "status": "not_run", "start_ms": None, "at_ms": None, "end_ms": None, "code": None, "message": None},
            ],
        }
        if ctx.req_dict.get("case"):
            sc_res["case"] = ctx.req_dict["case"]
        if ctx.chk_doc.get("scenario", {}).get("params"):
            sc_res["params"] = ctx.chk_doc["scenario"]["params"]
        emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result={
            "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
            "result": "failed", "end": "failed", "ok": False, "simulation": "ended",
            "interrupted_by": None, "message": f"The run failed: {msg}",
            "errors": 1, "warnings": 0, "notes": 0,
            "check": run_check(ctx.chk_doc), "participants": result_participants(ctx.started_parts), "findings": [f_sc],
            "scenario": sc_res, "timeline": ctx.timeline_file,
        }))
        return True, (1 if ctx.once else None)

    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s2, status="passed", start_ms=500, at_ms=500, end_ms=500, code=None, message=None))
    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s3, status="running", start_ms=1000, at_ms=None, end_ms=1000, code=None, message=None))
    emit(ctx.next_ev("scenario_step", run=ctx.run_id, **s3, status="passed", start_ms=1000, at_ms=1000, end_ms=1000, code=None, message=None))
    ctx.sim_ms = 1000
    if ctx.req_dict.get("after_scenario") == "pause":
        ctx.time_epoch += 1
        ctx.handed_over = True
        ctx.scenario_over_at_ms = ctx.sim_ms
        ctx.paused = True
        ctx.stop_at_ms = None
        if ctx.ctrl_server is not None:
            ctx.ctrl_server.refuse_writes = None
        ctx.ctrl_step_to(ctx.sim_ms, is_paused=True)
        emit(ctx.next_ev("time", run=ctx.run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                         late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
        ctx.emit_state("running")
    else:
        ctx.stop_at_ms = 1000
    return False, None


def _finish_stopped_run(ctx: _RunContext) -> int | None:
    ctx.emit_can_end()
    emit(ctx.next_ev("phase", run=ctx.run_id, phase="stopping"))
    ctx.emit_state("stopping")
    for sp in ctx.started_parts:
        if sp["state"] == "started":
            if ctx.fault == "ignore-stop" and sp["name"] == "Logger":
                emit(ctx.next_ev("participant", run=ctx.run_id, name="Logger", state="killed"))
                sp["state"] = "killed"
                sp["signal"] = "SIGKILL"
            else:
                emit(ctx.next_ev("participant", run=ctx.run_id, name=sp["name"], state="ended", exit_code=0, signal=None))
                sp["state"] = "ended"
                sp["exit_code"] = 0
    res_findings: list[dict] = []
    if ctx.fault == "late":
        w_late = {"severity": "warning", "code": "behind-real-time", "file": ctx.cfg, "line": None,
                  "participant": None, "network": None, "message": "behind real time (1 late step, max 200 ms)"}
        emit(ctx.next_ev("finding", run=ctx.run_id, **w_late))
        res_findings.append(w_late)
    if ctx.fault in ("late", "jitter"):
        n_stop = {"severity": "note", "code": "stopped", "file": ctx.cfg, "line": None,
                  "participant": None, "network": None, "message": "stopped by command"}
        emit(ctx.next_ev("finding", run=ctx.run_id, **n_stop))
        res_findings.append(n_stop)
    emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
    ctx.paused = False
    ctx.emit_state("ended")
    ctx.sleepers.cleanup()
    if ctx.ctrl_server is not None:
        ctx.ctrl_server.set_time(ctx.sim_ms, False, running=False, ended=True, time_epoch=ctx.time_epoch)
        ctx.ctrl_server.stop()
    res_stop: dict = {
        "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
        "result": "stopped", "end": "stopped", "ok": True, "simulation": "ended",
        "interrupted_by": "stop command", "message": "stopped by command",
        "errors": 0, "warnings": len([f for f in res_findings if f["severity"] == "warning"]),
        "notes": len([f for f in res_findings if f["severity"] == "note"]),
        "check": run_check(ctx.chk_doc), "participants": result_participants(ctx.started_parts), "findings": res_findings,
        "timing": {
            "speed": ctx.speed, "time_step_ms": ctx.time_step_ms, "wall_ms": 1000,
            "paused_ms": ctx.paused_ms_total,
            "late_steps": 1 if ctx.fault == "late" else 0,
            "max_late_ms": 200 if ctx.fault == "late" else 0,
            "slipped_ms": 200 if ctx.fault == "late" else 0,
            "sim_ms": ctx.sim_ms,
        },
        "timeline": None,
    }
    if ctx.has_scenario:
        s1, s2, s3 = _scenario_step_meta("fails" in str(ctx.scenario or ""))
        res_stop["scenario"] = {
            "file": ctx.scenario, "name": ctx.chk_doc.get("scenario", {}).get("name") or "throttle up",
            "status": "passed" if ctx.handed_over else "incomplete",
            "over_at_ms": ctx.scenario_over_at_ms if ctx.handed_over else None,
            "end_ms": None,
            "steps": [
                {**s1, "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None},
                {**s2, "status": "passed", "start_ms": 500, "at_ms": 500, "end_ms": 500, "code": None, "message": None},
                {**s3, "status": "passed", "start_ms": 1000, "at_ms": 1000, "end_ms": 1000, "code": None, "message": None},
            ],
        }
        if ctx.req_dict.get("case"):
            res_stop["scenario"]["case"] = ctx.req_dict["case"]
        if ctx.chk_doc.get("scenario", {}).get("params"):
            res_stop["scenario"]["params"] = ctx.chk_doc["scenario"]["params"]
        res_stop["timeline"] = ctx.timeline_file
    elif ctx.write_manual_timeline(ctx.sim_ms):
        res_stop["timeline"] = ctx.timeline_file
    emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result=res_stop))
    return 0 if ctx.once else None


def _finish_completed_run(ctx: _RunContext) -> int | None:
    emit(ctx.next_ev("log", run=ctx.run_id, source="Engine", line="simulation completed"))
    end_findings: list[dict] = []
    if ctx.is_control_trouble:
        w1 = {
            "severity": "warning", "code": "control-link-no-hello", "file": ctx.cfg, "line": None,
            "participant": "Engine", "network": None,
            "message": "participant 'Engine': it describes variables (--describe), but its control agent did not say hello",
        }
        w2 = {
            "severity": "warning", "code": "control-link-version", "file": ctx.cfg, "line": None,
            "participant": "Dashboard", "network": None,
            "message": "participant 'Dashboard': its control agent speaks version 1 of the control messages",
        }
        emit(ctx.next_ev("finding", run=ctx.run_id, **w1))
        emit(ctx.next_ev("finding", run=ctx.run_id, **w2))
        end_findings.extend([w1, w2])
    ctx.emit_can_end()
    emit(ctx.next_ev("phase", run=ctx.run_id, phase="stopping"))
    ctx.emit_state("stopping")
    for sp in ctx.started_parts:
        if sp["state"] in ("started", "joined") and not sp.get("manual"):
            emit(ctx.next_ev("participant", run=ctx.run_id, name=sp["name"], state="ended", exit_code=0, signal=None))
            sp["state"] = "ended"
            sp["exit_code"] = 0
        elif sp.get("manual") and sp["state"] == "joined" and (ctx.fault == "manual-stay" or ctx.name == "manual.yaml"):
            emit(ctx.next_ev(
                "log", run=ctx.run_id, source="vehicle_sil_launch",
                line=f"{sp['name']} (started by you, manual) has not left the simulation 10000 ms after it ended: the launcher cannot end it, so end it yourself",
            ))
    emit(ctx.next_ev("phase", run=ctx.run_id, phase="ended"))
    ctx.paused = False
    ctx.emit_state("ended")
    ctx.sleepers.cleanup()
    if ctx.ctrl_server is not None:
        ctx.ctrl_server.set_time(ctx.sim_ms, False, running=False, ended=True, time_epoch=ctx.time_epoch)
        ctx.ctrl_server.stop()
    res_obj: dict = {
        "vehicle_sil_run": 3, "vehicle_sil": version(), "file": ctx.cfg,
        "result": "passed", "end": "completed", "ok": True, "simulation": "ended",
        "interrupted_by": None, "message": "The run reached its end without errors",
        "errors": 0, "warnings": len(end_findings), "notes": 0,
        "check": run_check(ctx.chk_doc), "participants": result_participants(ctx.started_parts), "findings": end_findings,
        "timing": {
            "speed": ctx.speed, "time_step_ms": ctx.time_step_ms, "wall_ms": 1000,
            "paused_ms": ctx.paused_ms_total, "late_steps": 0, "max_late_ms": 0, "slipped_ms": 0, "sim_ms": ctx.sim_ms,
        },
        "timeline": None,
    }
    if ctx.has_scenario:
        s1, s2, s3 = _scenario_step_meta("fails" in str(ctx.scenario or ""))
        sc_pass: dict = {
            "file": ctx.scenario, "name": ctx.chk_doc.get("scenario", {}).get("name") or "throttle up", "status": "passed",
            "over_at_ms": ctx.scenario_over_at_ms if ctx.handed_over else ctx.sim_ms,
            "end_ms": None,
            "steps": [
                {**s1, "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None},
                {**s2, "status": "passed", "start_ms": 500, "at_ms": 500, "end_ms": 500, "code": None, "message": None},
                {**s3, "status": "passed", "start_ms": 1000, "at_ms": 1000, "end_ms": 1000, "code": None, "message": None},
            ],
        }
        if ctx.req_dict.get("case"):
            sc_pass["case"] = ctx.req_dict["case"]
        if ctx.chk_doc.get("scenario", {}).get("params"):
            sc_pass["params"] = ctx.chk_doc["scenario"]["params"]
        res_obj["scenario"] = sc_pass
        res_obj["timeline"] = ctx.timeline_file
    elif ctx.write_manual_timeline(ctx.sim_ms):
        res_obj["timeline"] = ctx.timeline_file
    if ctx.fault == "large-result":
        res_obj["blob"] = "z" * (5 * 1024 * 1024)
    emit(ctx.next_ev("result", run=ctx.run_id, launcher_ends=ctx.once, status=ctx.settle_run_status(), result=res_obj))
    return 0 if ctx.once else None


def execute_run(
    *,
    cfg: str,
    run_id: str,
    once: bool,
    want_control: bool,
    cred_path: Path | None,
    ext_reg_uri: str | None = None,
    req_dict: dict,
    timeline_file: str | None,
    chk_doc: dict,
    fault: str | None,
    cmd_queue: queue.Queue[dict | None],
    next_ev: Callable[..., dict],
    settle_run_status: Callable[..., dict],
) -> int | None:
    name = Path(cfg).name
    start_paused = bool(req_dict.get("start_paused", False))
    speed: float | str = req_dict.get("speed") if req_dict.get("speed") is not None else 1
    stop_at_ms = chk_doc.get("stop_at_ms")
    time_step_ms = chk_doc.get("time_step_ms") or 5
    scenario = req_dict.get("scenario")
    has_scenario = bool(scenario)
    tick_s = int(os.environ.get("REPLAY_TICK_MS", "20")) / 1000.0
    use_sleepers = os.environ.get("REPLAY_NO_SLEEPERS", "1") == "0"
    trouble = os.environ.get("REPLAY_CONTROL")
    availability_mode = os.environ.get("REPLAY_AVAILABILITY") == "1"
    outside_eth = next((net["outside"] for net in chk_doc.get("networks", []) if net["name"] == "ETH_EXT"), None)
    outside_locked = outside_eth is not None and req_dict.get("time_policy") != "free"
    is_control_trouble = fault == "control-trouble" or name == "control-trouble.yaml"

    if fault == "ignore-stop":
        for sig_name in ("SIGTERM", "SIGINT", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, signal.SIG_IGN)
                except Exception:
                    pass

    sleepers = _SleeperPool(use_sleepers=use_sleepers)

    emit(next_ev("phase", run=run_id, phase="starting"))
    if ext_reg_uri is not None:
        suffix = hashlib.sha256(run_id.encode("utf-8")).hexdigest()[:16]
        reg_uri = f"{ext_reg_uri}/vsil-{suffix}"
    else:
        reg_uri = "tcp://0.0.0.0:28500" if name == "network.yaml" else "silkit://localhost:8500"
    emit(next_ev("registry", run=run_id, uri=reg_uri))
    if fault != "flood":
        emit(next_ev("log", run=run_id, source="vehicle_sil_launch", line=f"registry at {reg_uri}"))

    ctrl_server = _start_control_server(
        run_id=run_id,
        once=once,
        want_control=want_control,
        cred_path=cred_path,
        chk_doc=chk_doc,
        has_scenario=has_scenario,
        trouble=trouble,
        availability_mode=availability_mode,
        next_ev=next_ev,
    )

    started_parts, has_manual_wait, dashboard_running = _start_participants(
        cfg=cfg,
        name=name,
        run_id=run_id,
        reg_uri=reg_uri,
        req_dict=req_dict,
        chk_doc=chk_doc,
        fault=fault,
        is_control_trouble=is_control_trouble,
        sleepers=sleepers,
        next_ev=next_ev,
    )

    if outside_eth:
        emit(next_ev("outside", run=run_id, network="ETH_EXT", to_outside=1, from_outside=1))

    if dashboard_running and fault not in ("flood", "participant-crash"):
        emit(next_ev("log", run=run_id, source="Dashboard", line="t=0 ms engine speed 0 rpm (0 messages)"))

    ctx = _RunContext(
        cfg=cfg,
        name=name,
        run_id=run_id,
        once=once,
        want_control=want_control,
        req_dict=req_dict,
        timeline_file=timeline_file,
        chk_doc=chk_doc,
        fault=fault,
        cmd_queue=cmd_queue,
        next_ev=next_ev,
        settle_run_status=settle_run_status,
        sleepers=sleepers,
        ctrl_server=ctrl_server,
        started_parts=started_parts,
        dashboard_running=dashboard_running,
        outside_eth=outside_eth,
        outside_locked=outside_locked,
        is_control_trouble=is_control_trouble,
        trouble=trouble,
        tick_s=tick_s,
        time_step_ms=time_step_ms,
        scenario=scenario,
        has_scenario=has_scenario,
        speed=speed,
        stop_at_ms=stop_at_ms,
        paused=start_paused,
        holding=start_paused and want_control,
    )

    # If waiting for manual participant or holding before step 0 with control server:
    if has_manual_wait or ctx.holding:
        done, rc = _wait_before_running(ctx, has_manual_wait=has_manual_wait)
        if done:
            return rc
    else:
        ctx.emit_can_start()
        emit(next_ev("phase", run=run_id, phase="running"))
        if fault not in ("flood", "participant-crash"):
            emit(next_ev("log", run=run_id, source="vehicle_sil_launch", line="simulation running"))
        ctx.ctrl_step_to(0, is_paused=ctx.paused)
        emit(next_ev("time", run=run_id, sim_ms=0, actual_speed=None if ctx.paused else 1.0,
                     late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
        ctx.emit_state("running")

    # Fault injections during running phase
    ctx.emit_can_sample()
    done, rc = _apply_running_fault(ctx)
    if done:
        return rc

    # Scenario execution
    if ctx.has_scenario:
        done, rc = _run_scenario_phase(ctx)
        if done:
            return rc

    # Interactive / finite simulation loop
    ignoring_first_stop = False
    late_emitted = False
    while True:
        if not ctx.paused and not ignoring_first_stop and ctx.stop_at_ms is not None and ctx.sim_ms >= ctx.stop_at_ms:
            if ctx.sim_ms == 0 and ctx.stop_at_ms > 0:
                ctx.sim_ms = ctx.stop_at_ms
                ctx.ctrl_step_to(ctx.sim_ms, is_paused=False)
                emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=1.5,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
            break

        if fault == "late" and not late_emitted:
            late_emitted = True
            emit(next_ev("time", run=run_id, sim_ms=10, actual_speed=1.0,
                         late_steps=0, max_late_ms=200, slipped_ms=200, late_ms=200))
            emit(next_ev("time", run=run_id, sim_ms=20, actual_speed=1.0,
                         late_steps=1, max_late_ms=200, slipped_ms=200, late_ms=0))
            ctx.sim_ms = 20
        elif fault == "jitter" and ctx.sim_ms < 1000:
            for j_ms, l_ms in ((200, 0), (400, 3), (600, 0), (800, 3), (1000, 0)):
                ctx.sim_ms = j_ms
                emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=1.0,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=l_ms))

        try:
            no_run_on = os.environ.get("REPLAY_RUN_ON") == "0" and ctx.stop_at_ms is None
            timeout = None if (ctx.paused or ignoring_first_stop or no_run_on) else ctx.tick_s
            cmd = cmd_queue.get(timeout=timeout)
        except queue.Empty:
            if fault == "deaf":
                emit(next_ev("log", run=run_id, source="Engine", line=f"deaf tick at {ctx.sim_ms}"))
            ctx.sim_ms += 100
            if ctx.stop_at_ms is not None and ctx.sim_ms > ctx.stop_at_ms:
                ctx.sim_ms = ctx.stop_at_ms
            ctx.ctrl_step_to(ctx.sim_ms, is_paused=False)
            if ctx.ctrl_server is not None and ctx.trouble == "closes" and ctx.sim_ms >= 300:
                ctx.ctrl_server.stop()
            emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=1.5,
                         late_steps=1 if fault == "late" else 0,
                         max_late_ms=200 if fault == "late" else 0,
                         slipped_ms=200 if fault == "late" else 0,
                         late_ms=0))
            if ctx.dashboard_running and fault not in ("flood", "participant-crash") and ctx.sim_ms > 0 and ctx.sim_ms % 500 == 0:
                emit(next_ev("log", run=run_id, source="Dashboard",
                             line=f"t={ctx.sim_ms} ms engine speed 1200 rpm ({ctx.sim_ms // 100} messages)"))
            if ctx.stop_at_ms is not None and ctx.sim_ms >= ctx.stop_at_ms:
                break
            continue

        if cmd is None:
            if fault == "ignore-stop":
                while True:
                    time.sleep(10)
            ctx.sleepers.cleanup()
            if ctx.ctrl_server is not None:
                ctx.ctrl_server.stop()
            return 0

        cname = cmd.get("command")
        asked_run = cmd.get("run")
        if asked_run is not None and asked_run != run_id:
            emit(next_ev("command", command=cname, source="stdin", accepted=False,
                         reason="run-changed", asked_run=asked_run, id=cmd.get("id"), message="not current run"))
            continue

        if ctx.refuse_outside_time_command(cmd):
            continue

        if cname == "stop":
            ctx.stop_reqs = max(ctx.stop_reqs, 2 if cmd.get("force") is True else 1)
            ctx.emit_accepted_command("stop", cmd.get("id"))
            if fault == "ignore-stop" and ctx.stop_reqs < 2:
                ignoring_first_stop = True
                emit(next_ev("phase", run=run_id, phase="stopping"))
                ctx.emit_state("stopping")
                emit(next_ev("participant", run=run_id, name="Logger", state="stop_requested"))
                continue
            return _finish_stopped_run(ctx)
        elif cname == "pause":
            if ctx.paused:
                emit(next_ev("command", run=run_id, command="pause", source="stdin", accepted=False,
                             reason="already-paused", id=cmd.get("id"), time_epoch=ctx.time_epoch,
                             message="the simulation is already paused"))
            else:
                ctx.paused = True
                ctx.paused_ms_total += 50
                ctx.emit_accepted_command("pause", cmd.get("id"), at_ms=ctx.sim_ms)
                if ctx.ctrl_server is not None:
                    ctx.ctrl_server.set_time(ctx.sim_ms, True, time_epoch=ctx.time_epoch)
                emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
                ctx.emit_state("running")
        elif cname == "resume":
            if not ctx.paused:
                emit(next_ev("command", run=run_id, command="resume", source="stdin", accepted=False,
                             reason="not-paused", id=cmd.get("id"), time_epoch=ctx.time_epoch,
                             message="the simulation is not paused"))
            else:
                ctx.paused = False
                ctx.paused_ms_total += 50
                ctx.emit_accepted_command("resume", cmd.get("id"))
                if ctx.ctrl_server is not None:
                    ctx.ctrl_server.set_time(ctx.sim_ms, False, time_epoch=ctx.time_epoch)
                ctx.emit_state("running")
        elif cname == "step":
            if not ctx.paused:
                emit(next_ev("command", run=run_id, command="step", source="stdin", accepted=False,
                             reason="not-paused", id=cmd.get("id"), time_epoch=ctx.time_epoch,
                             message="step works while the simulation is paused: pause it first"))
            else:
                raw_ms = int(cmd.get("ms", ctx.time_step_ms))
                rem = raw_ms % ctx.time_step_ms
                step_ms = raw_ms if rem == 0 else raw_ms + (ctx.time_step_ms - rem)
                ctx.sim_ms += step_ms
                ctx.paused_ms_total += 50
                ctx.emit_accepted_command("step", cmd.get("id"), ms=step_ms, at_ms=ctx.sim_ms)
                ctx.ctrl_step_to(ctx.sim_ms, is_paused=True)
                emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                             late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
                ctx.emit_state("running")
        elif cname == "speed":
            ctx.speed = cmd.get("value", ctx.speed)
            ctx.emit_accepted_command("speed", cmd.get("id"))
            ctx.emit_state("running")
        elif cname == "run_until":
            target_ms = int(cmd.get("at_ms", ctx.sim_ms))
            if target_ms > ctx.sim_ms:
                ctx.sim_ms = target_ms
            ctx.paused = True
            ctx.emit_accepted_command("run_until", cmd.get("id"), at_ms=ctx.sim_ms)
            ctx.ctrl_step_to(ctx.sim_ms, is_paused=True)
            emit(next_ev("time", run=run_id, sim_ms=ctx.sim_ms, actual_speed=None,
                         late_steps=0, max_late_ms=0, slipped_ms=0, late_ms=0))
            ctx.emit_state("running")

    # Natural completion (stop_at_ms or scenario passed)
    return _finish_completed_run(ctx)
