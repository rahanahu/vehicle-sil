"""Deterministic tests for ServeRuntime, format 3 stream multiplexing, Hot/Cold auto-switch, and recovery."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import sys
import textwrap
import time

import aiohttp
import pytest

from conftest import BoundTestServer, Client, Gui, is_ended, scaled
from fake_runtime import DEFAULT_FEATURES, FakeLauncher, default_check_result
from vehicle_sil_gui import __version__, control
from vehicle_sil_gui.runtime import ServeRuntime
from vehicle_sil_gui.server import GuiServer, Options
from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, SourceError, TimeInfo


FAKE_SERVE_SCRIPT = textwrap.dedent("""\
    import hashlib
    import json
    import os
    from pathlib import Path
    import sys

    def emit(obj):
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\\n")
        sys.stdout.flush()

    mode_file = Path(os.environ["FAKE_SERVE_LOG"])
    mode = os.environ.get("FAKE_SERVE_BEHAVIOR", "normal")
    argv = sys.argv[1:]

    def log_event(entry):
        with mode_file.open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\\n")

    def inspect_cfg(cfg_path, disable=(), enable=(), manual=()):
        p = Path(cfg_path)
        try:
            raw = p.read_bytes()
            text = raw.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            return 3, {
                "vehicle_sil_check": 2, "vehicle_sil": "__VEHICLE_SIL_VERSION__",
                "file": cfg_path, "result": "unreadable", "strict": False,
                "errors": 1, "warnings": 0, "notes": 0,
                "participants": [], "networks": [], "findings": [],
                "file_sha256": None,
                "hot_eligibility": {"eligible": False, "reason": "config-unreadable", "message": "configuration could not be read"},
            }
        sha = hashlib.sha256(raw).hexdigest()
        known = []
        for line in text.splitlines():
            s = line.strip()
            if s.startswith("- name:"):
                known.append(s.split(":", 1)[1].strip())
        if not known and "Engine" in text:
            known = ["Engine"]
        unknown = [n for n in (*disable, *manual) if n not in known]
        conflict = set(disable) & set(manual)
        if unknown or conflict:
            return 4, {
                "vehicle_sil_check": 2, "vehicle_sil": "__VEHICLE_SIL_VERSION__",
                "file": cfg_path, "result": "usage", "strict": False,
                "errors": 1, "warnings": 0, "notes": 0,
                "participants": [], "networks": [],
                "findings": [{"severity": "error", "code": "usage", "message": "invalid overrides"}],
                "file_sha256": sha,
                "hot_eligibility": {"eligible": False, "reason": "usage", "message": "invalid overrides"},
            }
        participants = []
        for name in known:
            enabled = name not in disable or name in enable
            is_manual = ("manual: true" in text) or (name in manual)
            participants.append({"name": name, "enabled": enabled, "manual": is_manual, "variables": []})
        if "registry_uri:" in text:
            elig = {"eligible": False, "reason": "fixed-registry", "message": "configuration uses a fixed registry_uri"}
        elif any(p["enabled"] and p["manual"] for p in participants):
            elig = {"eligible": False, "reason": "manual-participants", "message": "configuration waits for manual participants"}
        elif os.environ.get("VEHICLE_SIL_TRACE"):
            elig = {"eligible": False, "reason": "trace-enabled", "message": "serve does not run with VEHICLE_SIL_TRACE set"}
        else:
            elig = {"eligible": True, "reason": None, "message": None}
        return 0, {
            "vehicle_sil_check": 2, "vehicle_sil": "__VEHICLE_SIL_VERSION__",
            "file": cfg_path, "result": "passed", "strict": False,
            "errors": 0, "warnings": 0, "notes": 0,
            "participants": participants, "networks": [], "findings": [],
            "file_sha256": sha,
            "hot_eligibility": elig,
        }

    if argv[:1] == ["check"] and "--file-only" in argv and "--json" in argv:
        cfg = argv[-1]
        dis, ena, man = [], [], []
        i = 0
        while i < len(argv):
            if argv[i] == "--disable" and i + 1 < len(argv):
                dis.append(argv[i + 1]); i += 2
            elif argv[i] == "--enable" and i + 1 < len(argv):
                ena.append(argv[i + 1]); i += 2
            elif argv[i] == "--manual" and i + 1 < len(argv):
                man.append(argv[i + 1]); i += 2
            else:
                i += 1
        log_event({"cmd": "check-file-only", "config": cfg, "argv": argv})
        code, doc = inspect_cfg(cfg, dis, ena, man)
        emit(doc)
        sys.exit(code)

    cred_path = None
    if "--control-credentials" in argv:
        cred_path = Path(argv[argv.index("--control-credentials") + 1])
    once_mode = "--once" in argv
    cfg = argv[-1]
    log_event({"cmd": "serve-spawn", "pid": os.getpid(), "config": cfg, "argv": argv, "once": once_mode})

    if mode == "startup-hang-ignore-eof":
        import time as _time
        _time.sleep(float(os.environ.get("FAKE_SERVE_HANG_S", "30.0")))
        sys.exit(0)

    if mode == "startup-refuse" or (mode == "resident-startup-refuse" and not once_mode):
        emit({
            "event": "hello", "seq": 0, "t_ms": 0, "vehicle_sil_events": 4,
            "vehicle_sil": "__VEHICLE_SIL_VERSION__", "pid": os.getpid(), "file": cfg,
            "arguments": argv, "launcher": "feed000000000001",
        })
        emit({
            "event": "result", "seq": 1, "t_ms": 1, "launcher_ends": True,
            "result": {"result": "failed", "findings": [{"severity": "error", "message": "serve refused startup"}]},
        })
        sys.exit(4)

    seq = 0
    t_ms = 10
    emit({
        "event": "hello", "seq": seq, "t_ms": 0, "vehicle_sil_events": 4,
        "vehicle_sil": "__VEHICLE_SIL_VERSION__", "pid": os.getpid(), "file": cfg,
        "arguments": argv, "launcher": "feed000000000001",
    })
    seq += 1
    run_counter = 0
    current_run = None
    last_run = None
    status_rev = 0
    launcher_state = "unprepared"
    elig_state = {"eligible": True, "reason": None, "message": None}
    stop_requests = 0
    pending_late_refusal = None

    def current_status_payload():
        busy = launcher_state in ("preparing", "running")
        prep_allowed = {"ok": not busy, "reason": "busy" if busy else None, "message": "busy" if busy else None}
        if busy:
            run_allowed = {"ok": False, "reason": "busy", "message": "busy"}
        elif not elig_state.get("eligible", True):
            run_allowed = {"ok": False, "reason": elig_state.get("reason"), "message": elig_state.get("message")}
        else:
            run_allowed = {"ok": True, "reason": None, "message": None}
        run_state = None
        if current_run is not None:
            run_state = {
                "rev": 1, "phase": "running", "paused": False, "paused_at_ms": None,
                "holding": False, "speed": 1.0, "pacing": "realtime",
                "stop": {"requests": stop_requests, "by": "stdin" if stop_requests else None},
                "scenario": None, "allowed": {}, "outside": {},
            }
        return {
            "instance": "feed000000000001",
            "status_rev": status_rev,
            "launcher_state": launcher_state,
            "config": cfg,
            "eligibility": elig_state,
            "launcher_allowed": {"prepare": prep_allowed, "run": run_allowed},
            "active_run_id": current_run,
            "last_run_id": last_run,
            "run_state": run_state,
        }

    emit({"event": "status", "seq": seq, "t_ms": t_ms, "id": None, **current_status_payload()})
    seq += 1

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        cmd = json.loads(line)
        name = cmd.get("command")
        log_event({"pid": os.getpid(), "config": cfg, "cmd": cmd, "argv": argv, "cred_exists": cred_path.exists() if cred_path else None})

        if name == "status":
            emit({"event": "status", "seq": seq, "t_ms": t_ms, "id": cmd.get("id"), **current_status_payload()})
            seq += 1
        elif name == "prepare":
            prior_prepares = 0
            if mode_file.exists():
                prior_prepares = sum(
                    1 for ln in mode_file.read_text(encoding="utf-8").splitlines()
                    if '"command": "prepare"' in ln or '"command":"prepare"' in ln
                )
            if mode in ("crash-first-prepare", "crash-second-prepare") and prior_prepares == (1 if mode == "crash-first-prepare" else 2):
                os._exit(9)
            if mode in ("refuse-first-prepare", "refuse-second-prepare") and prior_prepares == (1 if mode == "refuse-first-prepare" else 2):
                emit({
                    "event": "prepare", "seq": seq, "t_ms": t_ms, "id": cmd.get("id"),
                    "accepted": False, "reason": "busy", "message": "cannot prepare right now",
                    "status": current_status_payload(),
                })
                seq += 1
                continue
            if mode == "hang-second-prepare" and prior_prepares == 2:
                status_rev += 1
                launcher_state = "preparing"
                emit({"event": "status", "seq": seq, "t_ms": t_ms, "id": None, **current_status_payload()})
                seq += 1
                import time as _time
                _time.sleep(5.0)
                continue
            _, doc = inspect_cfg(cfg, cmd.get("disable", ()), cmd.get("enable", ()), cmd.get("manual", ()))
            elig_state = doc["hot_eligibility"]
            status_rev += 1
            launcher_state = "preparing"
            emit({
                "event": "status", "seq": seq, "t_ms": t_ms,
                "instance": "feed000000000001", "status_rev": status_rev,
                "launcher_state": "ready" if elig_state["eligible"] else "idle",
                "config": cfg, "eligibility": elig_state,
                "launcher_allowed": {}, "active_run_id": None, "last_run_id": last_run, "run_state": None,
            })
            seq += 1
            status_rev += 1
            launcher_state = "ready" if elig_state["eligible"] else "idle"
            emit({
                "event": "prepare", "seq": seq, "t_ms": t_ms, "id": cmd.get("id"),
                "accepted": True, "reason": None, "message": None,
                "status": current_status_payload(),
                "metadata": {
                    "participants": [p["name"] for p in doc["participants"]],
                    "networks": [], "variants": [], "file_sha256": doc["file_sha256"],
                },
                "findings": doc["findings"],
            })
            seq += 1
        elif name == "run":
            run_counter += 1
            run_id = f"feed-{run_counter}"
            current_run = run_id
            stop_requests = 0
            status_rev += 1
            launcher_state = "running"
            if mode == "hang-run-start":
                import time as _time
                _time.sleep(5.0)
                continue
            if mode == "resident-withhold-run-start" and not once_mode:
                marker = os.environ.get("FAKE_SERVE_RUN_MARKER")
                if marker:
                    tmp_marker = Path(marker + ".tmp")
                    tmp_marker.write_text(json.dumps({"pid": os.getpid(), "id": cmd.get("id")}), encoding="utf-8")
                    os.replace(tmp_marker, marker)
                for _ in sys.stdin:
                    pass
                sys.exit(0)
            if mode == "resident-exit-after-run" and not once_mode:
                os._exit(9)
            if mode == "once-exit-after-run" and once_mode:
                os._exit(9)
            if mode == "resident-refuse-run" and not once_mode:
                emit({
                    "event": "command", "seq": seq, "t_ms": t_ms, "id": cmd.get("id"),
                    "command": "run", "accepted": False, "asked_run": None,
                    "reason": "contaminated",
                    "message": "resident refused run: launcher is contaminated",
                })
                seq += 1
                current_run = None
                launcher_state = "contaminated"
                continue
            if mode == "late-time-collision" and pending_late_refusal is not None:
                emit({
                    "event": "command", "seq": seq, "t_ms": t_ms,
                    "id": pending_late_refusal["id"],
                    "command": pending_late_refusal["command"],
                    "accepted": False, "reason": "run-changed",
                    "asked_run": pending_late_refusal["asked_run"],
                    "message": "not current run",
                })
                seq += 1
                pending_late_refusal = None
            if mode == "resident-startup-result-after-run" and not once_mode:
                emit({
                    "event": "result", "seq": seq, "t_ms": t_ms, "launcher_ends": True,
                    "result": {"result": "failed", "findings": [{"severity": "error", "message": "resident failed after run"}]},
                })
                sys.exit(4)
            t_ms += 100
            emit({"event": "run_start", "seq": seq, "t_ms": t_ms, "run": run_id, "id": cmd.get("id")})
            seq += 1
            emit({"event": "status", "seq": seq, "t_ms": t_ms, "id": None, **current_status_payload()})
            seq += 1
            t_ms += 5
            emit({"event": "phase", "seq": seq, "t_ms": t_ms, "run": run_id, "phase": "checking"})
            seq += 1
            if mode == "check-hang" and run_counter == 1:
                import time as _time
                _time.sleep(5.0)
                continue
            if mode in ("check-fail-first", "check-fail-request") and run_counter == 1:
                req_file = cmd.get("request", cfg) if mode == "check-fail-request" else cfg
                emit({"event": "check", "seq": seq, "t_ms": t_ms, "run": run_id, "check": {
                    "vehicle_sil_check": 2, "result": "failed", "errors": 1, "warnings": 0, "notes": 0,
                    "participants": [], "networks": [],
                    "findings": [{"severity": "error", "code": "step-mismatch", "file": req_file, "line": 1,
                                  "participant": "Engine", "network": None,
                                  "message": f"{req_file}, line 1: step mismatch"}],
                }})
                seq += 1
                emit({"event": "phase", "seq": seq, "t_ms": t_ms + 1, "run": run_id, "phase": "ended"})
                seq += 1
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending" if once_mode else ("ready" if elig_state["eligible"] else "idle")
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 2, "run": run_id, "launcher_ends": once_mode,
                      "result": {"result": "check_failed", "errors": 1, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                if once_mode:
                    sys.exit(2)
                continue
            emit({"event": "check", "seq": seq, "t_ms": t_ms, "run": run_id, "check": {
                "vehicle_sil_check": 2, "result": "passed", "errors": 0, "warnings": 0, "notes": 0,
                "participants": [{"name": "Engine", "enabled": True, "manual": False, "variables": []}],
                "networks": [], "findings": [],
            }})
            seq += 1
            t_ms += 10
            emit({"event": "phase", "seq": seq, "t_ms": t_ms, "run": run_id, "phase": "running"})
            seq += 1
            if mode == "finding-with-request":
                req_path = cmd.get("request", "")
                emit({"event": "finding", "seq": seq, "t_ms": t_ms, "run": run_id,
                      "severity": "warning", "code": "note", "file": req_path, "line": 2,
                      "message": f"{req_path}, line 2: live warning"})
                seq += 1
            if cred_path is not None and mode != "no-control":
                if not cred_path.exists():
                    emit({"event": "finding", "seq": seq, "t_ms": t_ms, "run": run_id,
                          "severity": "error", "message": "resident credentials file missing on disk"})
                    seq += 1
                else:
                    emit({"event": "control_server", "seq": seq, "t_ms": t_ms, "run": run_id,
                          "address": f"127.0.0.1:{40000 + run_counter}", "tls": False})
                    seq += 1
            emit({"event": "time", "seq": seq, "t_ms": t_ms + 20, "run": run_id, "sim_ms": 0})
            seq += 1
            if mode == "crash-on-second" and run_counter == 2:
                os._exit(9)
            if mode == "crash-on-first" and run_counter == 1:
                os._exit(9)
            if mode == "contaminated-first" and run_counter == 1:
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending"
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 30, "run": run_id, "launcher_ends": True,
                      "result": {"result": "failed", "errors": 1, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                sys.exit(6)
            if mode == "fail-once" and run_counter == 1:
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending" if once_mode else ("ready" if elig_state["eligible"] else "idle")
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 30, "run": run_id, "launcher_ends": once_mode,
                      "result": {"result": "failed", "errors": 1, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                if once_mode:
                    sys.exit(1)
            elif mode == "heartbeat-until-stop":
                import time as _time
                # Emit heartbeats every 0.15s across 1.05s (> silent_after_s=0.6s) then go silent.
                for step in range(1, 8):
                    _time.sleep(0.15)
                    emit({"event": "heartbeat", "seq": seq, "t_ms": t_ms + 20 + step * 150, "run": run_id})
                    seq += 1
            elif mode not in ("wait-stop", "stop-ends", "natural-pass", "natural-ends") and not (
                mode == "late-time-collision" and run_counter == 1
            ):
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending" if once_mode else ("ready" if elig_state["eligible"] else "idle")
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 30, "run": run_id, "launcher_ends": once_mode,
                      "result": {"result": "passed", "errors": 0, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                if mode == "crash-before-idle":
                    os._exit(9)
                if once_mode:
                    sys.exit(0)
        elif name in ("stop", "pause", "resume", "step", "run_until", "speed"):
            asked_run = cmd.get("run")
            if mode == "late-time-collision" and name == "pause" and current_run is not None and asked_run == current_run:
                fin_run = current_run
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ready" if elig_state["eligible"] else "idle"
                pending_late_refusal = {"command": name, "id": cmd.get("id"), "asked_run": asked_run}
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 5, "run": fin_run,
                      "launcher_ends": False,
                      "result": {"result": "passed", "errors": 0, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                continue
            if current_run is None or asked_run != current_run:
                refusal = {
                    "event": "command", "seq": seq, "t_ms": t_ms + 1, "command": name,
                    "accepted": False, "reason": "run-changed", "asked_run": asked_run,
                    "message": "not current run",
                }
                if "id" in cmd:
                    refusal["id"] = cmd["id"]
                emit(refusal)
                seq += 1
            elif name == "stop":
                f = cmd.get("force")
                if f is True:
                    stop_requests = max(stop_requests, 2)
                elif f is False:
                    stop_requests = max(stop_requests, 1)
                else:
                    stop_requests = 1 if stop_requests < 1 else 2
                t_ms += 40
                emit({"event": "command", "seq": seq, "t_ms": t_ms, "run": current_run,
                      "command": "stop", "accepted": True, "ms": 0})
                seq += 1
                ends_now = (mode == "stop-ends") or once_mode
                fin_run = current_run
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending" if ends_now else ("ready" if elig_state["eligible"] else "idle")
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 5, "run": fin_run,
                      "launcher_ends": ends_now,
                      "result": {"result": "stopped", "errors": 0, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                if ends_now:
                    sys.exit(0)
            elif name == "resume" and mode in ("natural-pass", "natural-ends"):
                ends_now = (mode == "natural-ends") or once_mode
                t_ms += 40
                emit({"event": "command", "seq": seq, "t_ms": t_ms, "run": current_run,
                      "command": "resume", "accepted": True, "ms": 0})
                seq += 1
                fin_run = current_run
                last_run = current_run
                current_run = None
                status_rev += 1
                launcher_state = "ending" if ends_now else ("ready" if elig_state["eligible"] else "idle")
                emit({"event": "result", "seq": seq, "t_ms": t_ms + 5, "run": fin_run,
                      "launcher_ends": ends_now,
                      "result": {"result": "interrupted" if ends_now else "passed",
                                 "errors": 0, "warnings": 0, "notes": 0, "findings": []},
                      "status": current_status_payload()})
                seq += 1
                if ends_now:
                    sys.exit(0)
""").replace('"__VEHICLE_SIL_VERSION__"', json.dumps(__version__))


class _FakeControlSource:
    created: list[_FakeControlSource] = []

    def __init__(self, address: str, token: str):
        self.address = address
        self.token = token
        self.closed = False
        self.close_events: int = 0
        self._sink = None
        self.created.append(self)

    def start(self, sink) -> None:
        self._sink = sink
        sink.on_peers(
            [PeerInfo(
                name="Engine",
                incarnation="inc-1",
                connected=True,
                variables=[{"name": "rpm", "type": "real", "role": "input"}],
            )],
            [],
        )
        sink.on_samples({"Engine": ListSample("inc-1", 0, 1, [0.0])})
        sink.on_time(TimeInfo(now_ns=0, paused=False, running=True, ended=False))
        sink.on_synced()

    async def close(self) -> None:
        self.closed = True
        self.close_events += 1

    async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
        return []

    async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
        return SnapshotInfo(
            time=TimeInfo(now_ns=0, paused=False, running=True, ended=False),
            samples={},
            consistent=True,
        )

    async def read_operation(self, seq: int, timeout_s: float):
        return None

    async def wait_queued(self, seq: int, timeout_s: float):
        return None

    async def write(self, writes, at_ns: int | None, late: str, client_name: str, idempotency: str, timeout_s: float) -> int:
        raise SourceError("refused", "not needed")


def _write_configs(root: Path, launcher_script: Path) -> None:
    (root / "a.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (root / "b.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (root / "fixed.yaml").write_text(
        "vehicle_sil_simulation: 1\nregistry_uri: silkit://127.0.0.1:8500\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    (root / "manual.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n    manual: true\n",
        encoding="utf-8",
    )
    launcher_script.write_text(FAKE_SERVE_SCRIPT, encoding="utf-8")


@asynccontextmanager
async def _serve_gui(
    tmp_path: Path,
    *,
    features: Sequence[str] = DEFAULT_FEATURES,
    variables: bool = True,
    silent_after_s: float = 5.0,
    stop_timeout_s: float = 1.0,
    check_timeout_s: float = 120.0,
    external_registry_uri: str | None = None,
    source=None,
    env: dict[str, str] | None = None,
    check_runner=None,
):
    root = tmp_path / "cfg"
    root.mkdir(exist_ok=True)
    script = tmp_path / "fake_serve.py"
    log_path = tmp_path / "serve_calls.jsonl"
    _write_configs(root, script)

    prev = {}
    updates = {"FAKE_SERVE_LOG": str(log_path), **(env or {})}
    for k, v in updates.items():
        prev[k] = os.environ.get(k)
        os.environ[k] = v

    async def fake_check(argv: list[str], request: Path, descriptions: Path | None = None,
                         text: bytes | None = None) -> tuple[int, dict]:
        res = default_check_result(argv[-1])
        if "--compare-commands" in argv:
            res["commands"] = "same"
        return 0, res

    launcher = FakeLauncher(features=features, path=script)
    _FakeControlSource.created.clear()
    resolved_source = source if source is not None else ((lambda addr, tok: _FakeControlSource(addr, tok)) if variables else None)
    server = GuiServer(Options(
        root=root,
        launcher=launcher,
        port=0,
        token="test-token",
        stop_timeout_s=stop_timeout_s,
        silent_after_s=silent_after_s,
        check_timeout_s=check_timeout_s,
        external_registry_uri=external_registry_uri,
        variables=variables,
        source=resolved_source,
        check_runner=check_runner or fake_check,
    ))
    test_server = BoundTestServer(server)
    await test_server.start_server()
    port = test_server.port
    assert port is not None
    http = aiohttp.ClientSession()
    gui = Gui(proc=None, port=port, token="test-token", url=f"http://127.0.0.1:{port}/#token=test-token",
              stderr=tmp_path / ".err")
    try:
        yield server, Client(gui, http), log_path
    finally:
        await http.close()
        await server.shutdown()
        await test_server.close()
        for k, old in prev.items():
            if old is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = old


def test_serve_hot_scenario_aba_isolation_and_per_run_cleanup(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # Run A (#1)
            st, body = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200, body
            s1_id = body["run_id"]
            msgs = await sock.until(is_ended)
            end1 = msgs[-1]["session"]
            assert end1["state"] == "ended"
            assert end1["result"]["result"] == "passed"
            assert end1["launcher"]["mode"] == "hot"
            assert end1["launcher"]["running"] is False
            assert end1["launcher"]["process_alive"] is True
            assert rt.resident_starts == 1
            pid1 = rt.resident_pid
            assert pid1 is not None
            # Credentials remain on disk while resident is alive; control source closed on result
            assert len(_FakeControlSource.created) == 1
            assert _FakeControlSource.created[0].closed is True

            # Run A (#2) reuses the exact same resident PID
            st, body = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            msgs2 = await sock.until(is_ended)
            assert rt.resident_starts == 1
            assert rt.resident_pid == pid1
            run_starts2 = [m["event"] for m in msgs2 if m["type"] == "event" and m["event"]["event"] == "run_start"]
            assert run_starts2 and run_starts2[0]["run"] == "feed-2"
            assert len(_FakeControlSource.created) == 2
            assert _FakeControlSource.created[0].token == _FakeControlSource.created[1].token
            assert _FakeControlSource.created[1].closed is True

            # Switch to B -> restarts resident cleanly
            st, body = await c.post("api/run", {"file": "b.yaml"})
            assert st == 200
            await sock.until(is_ended)
            assert rt.resident_starts == 2
            pid_b = rt.resident_pid
            assert pid_b is not None and pid_b != pid1

            # Switch back to A -> starts fresh resident for A
            st, body = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(is_ended)
            assert rt.resident_starts == 3
            assert rt.resident_pid != pid_b
            entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert all(e["cred_exists"] is True for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "run")
            assert s1_id != body["run_id"]
            await sock.close()

    asyncio.run(run())


def test_serve_stop_stops_run_without_killing_resident_and_drops_stale_refusal(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            pid1 = rt.resident_pid
            assert pid1 is not None

            # Inject a stale launcher-level command refusal targeting a previous run id -> must not reach Run 1
            assert rt._resident is not None
            rt._handle_stdout_line(
                rt._resident,
                json.dumps({
                    "event": "command", "seq": 999, "t_ms": 999, "command": "stop",
                    "accepted": False, "reason": "run-changed", "asked_run": "feed-0", "message": "stale",
                }),
            )

            st, stop_body = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            assert st == 200
            msgs = await sock.until(is_ended)
            end_sess = msgs[-1]["session"]
            assert end_sess["result"]["result"] == "stopped"
            assert end_sess["last_command"] is not None and end_sess["last_command"]["command"] == "stop"
            assert end_sess["last_command"]["accepted"] is True
            # Resident process survived Stop!
            assert rt.resident_pid == pid1
            assert rt.status()["state"] == "ready"

            # Next run starts on the same resident without relaunch
            st, r2 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            assert rt.resident_starts == 1
            await c.post("api/stop-session", {"run_id": r2["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_serve_prepare_ready_and_config_save_releases_resident(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, body = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200 and body == {"instance": server.instance}
            assert rt.status()["mode"] == "hot" and rt.status()["state"] == "ready"
            assert rt.resident_starts == 1
            pid1 = rt.resident_pid
            ready_msgs = await sock.until(
                lambda m: m["type"] == "runtime" and m["runtime"]["state"] == "ready" and m["runtime"]["config"] == "a.yaml"
            )
            assert ready_msgs[-1]["runtime"]["mode"] == "hot"

            # Running prepared config reuses same resident (no second spawn)
            st, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(is_ended)
            assert rt.resident_starts == 1 and rt.resident_pid == pid1

            # Prepare during active run returns 409 already-running
            os.environ["FAKE_SERVE_BEHAVIOR"] = "wait-stop"
            await c.post("api/prepare", {"file": "b.yaml"})
            st, rb = await c.post("api/run", {"file": "b.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            st, err = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 409 and err["error"]["code"] == "already-running"
            await c.post("api/stop-session", {"run_id": rb["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)

            # Saving edited b.yaml releases idle resident so next run uses fresh resident
            old_pid = rt.resident_pid
            st, session_body = await c.get("api/config?file=b.yaml")
            assert st == 200
            st, save_body = await c.post("api/config", {
                "file": "b.yaml",
                "text": session_body["text"] + "# updated\n",
                "stamp": session_body["stamp"],
            })
            assert st == 200, save_body
            assert rt.resident_pid is None
            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st, _ = await c.post("api/run", {"file": "b.yaml"})
            assert st == 200
            await sock.until(is_ended)
            assert rt.resident_pid != old_pid
            await sock.close()

    asyncio.run(run())


def test_hot_cold_auto_switch_all_five_reasons(tmp_path: Path) -> None:
    async def run() -> None:
        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        try:
            # 1. trace-enabled (pre-launch Cold guard runs before spawning serve or check --file-only)
            with_file_only = FakeLauncher(features=DEFAULT_FEATURES, path=script)
            rt_check = ServeRuntime(with_file_only, cwd=root)
            os.environ["VEHICLE_SIL_TRACE"] = "/tmp/trace"
            try:
                assert (await rt_check.inspect_config("a.yaml", need_metadata=False)).hot.reason == "trace-enabled"
                assert not log_path.exists()
            finally:
                os.environ.pop("VEHICLE_SIL_TRACE", None)

            # 2. fixed-registry via check --file-only --json (never spawns serve)
            fixed_prep = await rt_check.prepare("fixed.yaml", want_control=False)
            assert fixed_prep["mode"] == "cold" and fixed_prep["reason"] == "fixed-registry"
            assert rt_check.resident_starts == 0

            # 3. manual-participants (YAML via check --file-only, request override pre-launch, disable override)
            assert (await rt_check.inspect_config("manual.yaml")).hot.reason == "manual-participants"
            assert (await rt_check.inspect_config("a.yaml", manual=("Engine",), need_metadata=False)).hot.reason == "manual-participants"
            assert (await rt_check.inspect_config("manual.yaml", disable=("Engine",))).hot.hot is True
            assert (await rt_check.inspect_config("missing.yaml")).hot.reason == "config-unreadable"
            assert (await rt_check.inspect_config("a.yaml", disable=("Nobody",))).hot.reason == "usage"
        finally:
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log

        # 4. resident-failed falls back to Cold on prepare
        async with _serve_gui(tmp_path, env={"FAKE_SERVE_BEHAVIOR": "startup-refuse"}) as (server, c, _):
            st, body = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200 and body == {"instance": server.instance}
            assert server.runs.runtime.status()["mode"] == "cold"
            assert server.runs.runtime.status()["reason"] == "resident-failed"
            st, body = await c.post("api/prepare", {"file": "fixed.yaml"})
            assert st == 200 and body == {"instance": server.instance}
            assert server.runs.runtime.status()["mode"] == "cold" and server.runs.runtime.status()["reason"] == "fixed-registry"

    asyncio.run(run())


@pytest.mark.parametrize("behavior,expected_result", [
    ("fail-once", "failed"),
    ("contaminated-first", "failed"),
    ("crash-on-first", None),
])
def test_serve_recovery_after_failure_contamination_and_crash_without_retry(
    tmp_path: Path, behavior: str, expected_result: str | None,
) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": behavior}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, body = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            first_id = body["run_id"]
            msgs1 = await sock.until(is_ended)
            end1 = msgs1[-1]["session"]
            assert end1["id"] == first_id
            if expected_result is None:
                assert end1["result"] is None
                assert any(p["code"] == "no-result" for p in end1["problems"])
                assert end1["launcher"]["process_alive"] is False
            else:
                assert end1["result"]["result"] == expected_result
                if behavior == "contaminated-first":
                    assert end1["launcher"]["process_alive"] is False
                else:
                    assert end1["launcher"]["process_alive"] is True

            # No automatic retry occurred: only 1 run session exists so far
            st, cur = await c.get("api/session")
            assert st == 200 and cur["session"]["id"] == first_id

            # Next Prepare + Run recovers cleanly (spawning fresh resident if exited)
            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st, prep = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200 and prep == {"instance": server.instance}
            assert rt.status()["state"] == "ready"
            st, body2 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200 and body2["run_id"] != first_id
            msgs2 = await sock.until(is_ended)
            assert msgs2[-1]["session"]["result"]["result"] == "passed"
            await sock.close()

    asyncio.run(run())


def test_serve_heartbeat_keeps_silence_clear(tmp_path: Path) -> None:
    async def run() -> None:
        silent_after_s = 0.6
        async with _serve_gui(
            tmp_path, variables=False, silent_after_s=silent_after_s,
            env={"FAKE_SERVE_BEHAVIOR": "heartbeat-until-stop"},
        ) as (server, c, _):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            time_msgs = await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            time_at = time.monotonic()
            time_t_ms = time_msgs[-1]["event"]["t_ms"]
            # Wait for heartbeat #6 (~0.90s after `time`, strictly past silent_after_s=0.6s + 0.15s poll cadence);
            # heartbeat #7 at ~1.05s keeps the silence timer clear while we check api/session.
            await sock.until(
                lambda m: (
                    m["type"] == "event"
                    and m["event"]["event"] == "heartbeat"
                    and m["event"]["t_ms"] >= time_t_ms + 900
                )
            )
            assert time.monotonic() - time_at > silent_after_s
            st, s_mid = await c.get("api/session")
            assert st == 200 and s_mid["session"]["launcher"]["silent_s"] is None
            assert not any(m["type"] == "error" and m.get("code") == "launcher-silent" for m in sock.received)
            # Wait past silent_after_s after heartbeats stop -> launcher-silent triggers
            silent_msg = await sock.until(lambda m: m["type"] == "error" and m.get("code") == "launcher-silent")
            assert silent_msg
            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_grpc_source_run_id_metadata_and_fatal_run_changed() -> None:
    class _FakeStatusCode:
        UNAUTHENTICATED = "UNAUTHENTICATED"
        PERMISSION_DENIED = "PERMISSION_DENIED"
        UNIMPLEMENTED = "UNIMPLEMENTED"
        INVALID_ARGUMENT = "INVALID_ARGUMENT"
        FAILED_PRECONDITION = "FAILED_PRECONDITION"
        UNAVAILABLE = "UNAVAILABLE"
        DEADLINE_EXCEEDED = "DEADLINE_EXCEEDED"
        CANCELLED = "CANCELLED"
        UNKNOWN = "UNKNOWN"
        INTERNAL = "INTERNAL"

    class _FakeRpcError(Exception):
        def __init__(self, code: str, details: str, trailing: tuple[tuple[str, str], ...]):
            super().__init__(details)
            self._code = code
            self._details = details
            self._trailing = trailing

        def code(self):
            return self._code

        def details(self):
            return self._details

        def trailing_metadata(self):
            return self._trailing

    class _FakeGrpc:
        StatusCode = _FakeStatusCode
        RpcError = _FakeRpcError

        def insecure_channel(self, address, options=None):
            return object()

    class _FakeDesc:
        fields_by_name: dict = {}

    class _FakePb:
        class WatchRequest:
            DESCRIPTOR = _FakeDesc()

            def __init__(self, **kwargs):
                pass

    class _FakeStub:
        def __init__(self, channel):
            pass

        def Watch(self, req, metadata=None):
            raise _FakeRpcError("FAILED_PRECONDITION", "stale run", ((control.REASON_METADATA, control.REASON_RUN_CHANGED),))

    class _FakeRpc:
        ControlServiceStub = _FakeStub

    class _FakeLib:
        grpc = _FakeGrpc()
        pb = _FakePb()
        rpc = _FakeRpc()

    src = control.GrpcSource(_FakeLib(), "127.0.0.1:5000", "tok", run_id="feed-1")  # type: ignore[arg-type]
    assert src._metadata == (("authorization", "Bearer tok"), (control.RUN_METADATA, "feed-1"))
    woke = asyncio.Event()
    src._loop = type("_L", (), {"call_soon_threadsafe": lambda self, fn: woke.set()})()  # type: ignore[assignment]
    src._read()
    assert src._lost is not None
    reason, fatal = src._lost
    assert fatal is True and "run-changed" in reason


def test_serve_release_config_during_run_recycles_resident_and_prepare_rejects_starting(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # Prepare is refused while _starting is True (simulated via _starting flag during await)
            server.runs._starting = True
            try:
                st, err = await c.post("api/prepare", {"file": "a.yaml"})
                assert st == 409 and err["error"]["code"] == "already-running"
            finally:
                server.runs._starting = False

            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            old_pid = rt.resident_pid
            assert old_pid is not None

            # Saving config during active run marks resident as ending so next run replaces it
            st, cfg = await c.get("api/config?file=a.yaml")
            assert st == 200
            st, saved = await c.post("api/config", {
                "file": "a.yaml",
                "text": cfg["text"] + "# edited mid-run\n",
                "stamp": cfg["stamp"],
            })
            assert st == 200, saved
            assert rt._resident is not None and rt._resident.ending is True

            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)

            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(is_ended)
            assert rt.resident_pid != old_pid
            assert rt.resident_starts == 2
            await sock.close()

    asyncio.run(run())


def test_serve_shutdown_during_spawn_leaks_nothing(tmp_path: Path) -> None:
    async def run() -> None:
        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root)

        import threading
        loop = asyncio.get_running_loop()
        th_gate = threading.Event()
        entered = asyncio.Event()

        def blocking_creds():
            loop.call_soon_threadsafe(entered.set)
            th_gate.wait(timeout=scaled(2.0))
            return orig_creds()

        orig_creds = control.credentials_file
        control.credentials_file = blocking_creds  # type: ignore[assignment]
        try:
            prep_task = asyncio.create_task(rt.prepare("a.yaml", want_control=True))
            await asyncio.wait_for(entered.wait(), timeout=scaled(5.0))
            hurry = asyncio.Event()
            shut_task = asyncio.create_task(rt.shutdown(hurry, 1.0))
            while not rt._closing:
                await asyncio.sleep(0)
            th_gate.set()
            await shut_task
            try:
                await prep_task
                raise AssertionError("expected Refused shutting-down")
            except Exception as e:
                assert getattr(e, "code", None) == "shutting-down"
            assert rt.active_pids() == []
            assert not rt._residents
        finally:
            control.credentials_file = orig_creds  # type: ignore[assignment]
            os.environ.pop("FAKE_SERVE_LOG", None)

    asyncio.run(run())


def test_serve_check_failed_keeps_resident_ready_without_advancing_session_id(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "check-fail-first"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, body = await c.post("api/run", {"file": "a.yaml"})
            assert st == 422 and body["error"]["code"] == "check-failed", body
            assert body["error"]["detail"]["result"] == "failed"
            assert body["error"]["detail"]["findings"][0]["code"] == "step-mismatch"

            # No session created, resident remains ready on a.yaml
            st_sess, cur = await c.get("api/session")
            assert st_sess == 200 and cur["session"] is None
            assert rt.status()["state"] == "ready"
            pid1 = rt.resident_pid
            assert pid1 is not None

            # Subsequent start succeeds on the same resident with first session id
            st_ok, run_body = await c.post("api/run", {"file": "a.yaml"})
            assert st_ok == 200 and run_body["run_id"] == f"{server.instance}-1"
            assert rt.resident_pid == pid1
            assert rt.resident_starts == 1
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_serve_check_timeout_aborts_hung_launcher_and_recovers(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False,
                              env={"FAKE_SERVE_BEHAVIOR": "check-hang"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # Scope the short fault-triggering timeout strictly to the hung staged-check call so neither
            # file-only inspection nor the subsequent recovery run shares a 0.2 s deadline.
            orig_check_timeout = server.runs._check_timeout_s
            orig_stop_timeout = server.runs._stop_timeout_s
            server.runs._check_timeout_s = 0.2
            server.runs._stop_timeout_s = 0.1
            try:
                st, err = await c.post("api/run", {"file": "a.yaml"})
            finally:
                server.runs._check_timeout_s = orig_check_timeout
                server.runs._stop_timeout_s = orig_stop_timeout
            assert st == 504 and err["error"]["code"] == "check-timeout", err
            assert rt.resident_starts == 1
            assert not server.runs._runs
            st_sess, cur = await c.get("api/session")
            assert st_sess == 200 and cur["session"] is None

            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st_ok, run_body = await c.post("api/run", {"file": "a.yaml"})
            assert st_ok == 200 and run_body["run_id"] == f"{server.instance}-1"
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_hot_single_parse_zero_intermediate_json_dumps_and_loads(tmp_path: Path, monkeypatch) -> None:
    import vehicle_sil_gui.runtime as runtime_mod
    import vehicle_sil_gui.session as session_mod

    dumps_in_handle = 0
    loads_in_feed_event = 0
    orig_dumps = runtime_mod.json.dumps
    orig_loads = session_mod.json.loads
    orig_handle = ServeRuntime._handle_stdout_line
    orig_feed_event = session_mod.Session.feed_event
    in_handle = False
    in_feed_event = False

    def spy_dumps(*args, **kwargs):
        nonlocal dumps_in_handle
        if in_handle:
            dumps_in_handle += 1
        return orig_dumps(*args, **kwargs)

    def spy_loads(*args, **kwargs):
        nonlocal loads_in_feed_event
        if in_feed_event:
            loads_in_feed_event += 1
        return orig_loads(*args, **kwargs)

    def wrapped_handle(self, resident, line):
        nonlocal in_handle
        in_handle = True
        try:
            return orig_handle(self, resident, line)
        finally:
            in_handle = False

    def wrapped_feed_event(self, event, size):
        nonlocal in_feed_event
        in_feed_event = True
        try:
            return orig_feed_event(self, event, size)
        finally:
            in_feed_event = False

    monkeypatch.setattr(runtime_mod.json, "dumps", spy_dumps)
    monkeypatch.setattr(session_mod.json, "loads", spy_loads)
    monkeypatch.setattr(ServeRuntime, "_handle_stdout_line", wrapped_handle)
    monkeypatch.setattr(session_mod.Session, "feed_event", wrapped_feed_event)

    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False) as (server, c, _):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert dumps_in_handle == 0
            assert loads_in_feed_event == 0
            await sock.close()

    asyncio.run(run())


def test_hot_non_finite_and_invalid_stdout_fallback_preserves_seq(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            before = await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            assert rt._resident is not None and rt._resident.current_run is not None
            run_id = rt._resident.current_run.run_id

            for bad_line in (
                json.dumps({"event": "time", "seq": 90, "t_ms": 10, "run": run_id, "sim_ms": 5}).replace("5}", "NaN}"),
                '{"event":"time","seq":91,"t_ms":10,"run":"' + str(run_id) + '","sim_ms":5,"x":1e999}',
                "not json at all",
                "[1, 2, 3]",
            ):
                rt._handle_stdout_line(rt._resident, bad_line)

            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            msgs = await sock.until(is_ended)
            end_sess = msgs[-1]["session"]
            assert end_sess["result"]["result"] == "stopped"
            output_problems = [p for p in end_sess["problems"] if p["code"] == "launcher-output"]
            assert len(output_problems) == 4
            seqs = [m["event"]["seq"] for m in (*before, *msgs) if m["type"] == "event"]
            assert seqs == sorted(seqs)
            await sock.close()

    asyncio.run(run())


def test_hot_prestart_gate_and_live_finding_redact_request_path(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "check-fail-request"}) as (server, c, _):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, bad = await c.post("api/run", {"file": "a.yaml"})
            assert st == 422 and bad["error"]["code"] == "check-failed"
            finding = bad["error"]["detail"]["findings"][0]
            assert finding["file"] == "the request"
            assert finding["line"] is None
            assert "vehicle-sil-gui-request-" not in finding["message"]

            os.environ["FAKE_SERVE_BEHAVIOR"] = "finding-with-request"
            st2, _ = await c.post("api/run", {"file": "b.yaml"})
            assert st2 == 200
            msgs = await sock.until(is_ended)
            live_findings = [m["event"] for m in msgs if m["type"] == "event" and m["event"]["event"] == "finding"]
            assert live_findings
            assert live_findings[0]["file"] == "the request"
            assert live_findings[0]["line"] is None
            assert "vehicle-sil-gui-request-" not in live_findings[0]["message"]
            await sock.close()

    asyncio.run(run())


def test_hot_file_only_single_call_serve_prepare_reuse_and_unknown_participant(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False) as (server, c, log_path):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # Run 1: check --file-only --json runs ONCE (never twice) before spawning serve
            st1, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st1 == 200
            await sock.until(is_ended)
            entries1 = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries1 if e.get("cmd") == "check-file-only") == 1

            # Run 2 on idle resident: uses serve prepare (0 new check --file-only calls!)
            st2, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st2 == 200
            await sock.until(is_ended)
            entries2 = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries2 if e.get("cmd") == "check-file-only") == 1
            assert sum(1 for e in entries2 if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare") == 1

            # Unknown participant triggers fallback --variant-only check --file-only and refuses 400 unknown-participant
            st3, err = await c.post("api/run", {"file": "a.yaml", "disable": ["Nobody"]})
            assert st3 == 400 and err["error"]["code"] == "unknown-participant"
            assert "Engine" in err["error"]["message"]
            await sock.close()

    asyncio.run(run())


def test_hot_inspect_waits_for_delayed_idle_after_result_and_reuses_prepare(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(
            tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "delayed-idle"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st1, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st1 == 200
            await sock.until(is_ended)

            # In Events v4, result embeds status directly, so resident.idle is immediately True upon result;
            # POST api/run reuses serve prepare without calling check --file-only.
            st2, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st2 == 200
            await sock.until(is_ended)

            entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries if e.get("cmd") == "check-file-only") == 1
            assert sum(1 for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare") == 1
            assert rt.resident_starts == 1
            await sock.close()

    asyncio.run(run())


def test_hot_inspect_wakes_immediately_if_resident_crashes_before_idle(tmp_path: Path) -> None:
    import time

    async def run() -> None:
        async with _serve_gui(
            tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "crash-before-idle"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st1, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st1 == 200
            await sock.until(is_ended)

            t0 = time.monotonic()
            inspection = await rt.inspect_config("a.yaml")
            elapsed = time.monotonic() - t0
            assert elapsed < scaled(5.0), elapsed
            assert inspection.hot.hot is True
            assert rt._resident is None
            entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries if e.get("cmd") == "check-file-only") == 2
            await sock.close()

    asyncio.run(run())


def test_hot_inspect_does_not_wait_for_idle_while_run_is_active(tmp_path: Path) -> None:
    import time

    async def run() -> None:
        async with _serve_gui(
            tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st1, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st1 == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")

            t0 = time.monotonic()
            inspection = await rt.inspect_config("a.yaml")
            elapsed = time.monotonic() - t0
            assert elapsed < scaled(5.0), elapsed
            assert inspection.hot.hot is True
            entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries if e.get("cmd") == "check-file-only") == 2

            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_hot_deep_nested_event_flows_through_drain_without_recursion_error(tmp_path: Path) -> None:
    def make_deep(leaf: object, depth: int = 1000) -> object:
        cur = leaf
        for i in range(depth):
            cur = [cur] if i % 2 else {"nested": cur}
        return cur

    def unwrap(obj: object, depth: int = 1000) -> dict:
        cur = obj
        for i in range(depth - 1, -1, -1):
            cur = cur[0] if i % 2 else cur["nested"]  # type: ignore[index]
        assert isinstance(cur, dict)
        return cur

    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            before = await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            assert rt._resident is not None and rt._resident.current_run is not None
            run_id = rt._resident.current_run.run_id
            active_run = server.runs.current
            assert active_run is not None and active_run.request is not None
            req_path = str(active_run.request)

            next_seq = (rt._resident.last_seq or 0) + 1
            ev_unrelated = {
                "event": "finding", "seq": next_seq, "t_ms": 20, "run": run_id,
                "severity": "note", "message": "deep unrelated",
                "payload": make_deep({"file": "a.yaml", "line": 3}),
            }
            ev_with_req = {
                "event": "finding", "seq": next_seq + 1, "t_ms": 21, "run": run_id,
                "severity": "warning", "message": "deep request",
                "payload": make_deep({"file": req_path, "line": 7, "message": f"{req_path}, line 7: deep"}),
            }
            rt._handle_stdout_line(rt._resident, json.dumps(ev_unrelated, separators=(",", ":")))
            rt._handle_stdout_line(rt._resident, json.dumps(ev_with_req, separators=(",", ":")))

            got_req = await sock.until(
                lambda m: m["type"] == "event" and m["event"].get("message") == "deep request"
            )
            assert any(
                m["type"] == "event" and m["event"].get("message") == "deep unrelated"
                for m in got_req
            )
            deep_msg = got_req[-1]["event"]
            assert unwrap(deep_msg["payload"]) == {
                "file": "the request", "line": None, "message": "the request: deep",
            }
            rt._resident.last_seq = next_seq - 1
            active_run.session.last_seq = next_seq - 1

            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["result"]["result"] == "stopped"
            assert msgs[-1]["session"]["problems"] == []
            await sock.close()

    asyncio.run(run())


@pytest.mark.parametrize("behavior", ["crash-second-prepare", "refuse-second-prepare"])
def test_prepare_sends_prepare_to_replacement_resident_after_prepare_failure(
    tmp_path: Path, behavior: str,
) -> None:
    async def run() -> None:
        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        prev_beh = os.environ.get("FAKE_SERVE_BEHAVIOR")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        os.environ["FAKE_SERVE_BEHAVIOR"] = behavior
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root)
        try:
            st1 = await rt.prepare("a.yaml")
            assert st1["state"] == "ready"
            pid1 = rt.resident_pid
            assert pid1 is not None

            st2 = await rt.prepare("a.yaml", variant="fast", disable=("Engine",))
            assert st2 == {"mode": "hot", "state": "ready", "config": "a.yaml", "reason": None, "message": None}
            pid2 = rt.resident_pid
            assert pid2 is not None and pid2 != pid1

            entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            pid2_prepares = [
                e for e in entries
                if e.get("pid") == pid2 and isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare"
            ]
            assert len(pid2_prepares) == 1
            assert pid2_prepares[0]["cmd"].get("variant") == "fast"
            assert pid2_prepares[0]["cmd"].get("disable") == ["Engine"]
        finally:
            await rt.shutdown(asyncio.Event(), 0.2)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log
            if prev_beh is None:
                os.environ.pop("FAKE_SERVE_BEHAVIOR", None)
            else:
                os.environ["FAKE_SERVE_BEHAVIOR"] = prev_beh

    asyncio.run(run())


def test_inspect_config_restores_idle_state_after_closing_failed_resident(tmp_path: Path) -> None:
    async def run() -> None:
        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        prev_beh = os.environ.get("FAKE_SERVE_BEHAVIOR")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        os.environ["FAKE_SERVE_BEHAVIOR"] = "crash-second-prepare"
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root)
        try:
            st1 = await rt.prepare("a.yaml")
            assert st1["state"] == "ready"
            inspection = await rt.inspect_config("a.yaml", variant="fast")
            assert inspection.hot.hot is True
            assert rt._resident is None
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}
        finally:
            await rt.shutdown(asyncio.Event(), 0.2)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log
            if prev_beh is None:
                os.environ.pop("FAKE_SERVE_BEHAVIOR", None)
            else:
                os.environ["FAKE_SERVE_BEHAVIOR"] = prev_beh

    asyncio.run(run())


def test_cancelling_prepare_mid_send_prepare_clears_pending_prepare(tmp_path: Path) -> None:
    async def run() -> None:
        from vehicle_sil_gui.runtime import HotDecision, RunSpec

        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        prev_beh = os.environ.get("FAKE_SERVE_BEHAVIOR")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        os.environ["FAKE_SERVE_BEHAVIOR"] = "hang-second-prepare"
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root, escalate_wait_s=0.1)
        req_file = tmp_path / "req.json"
        req_file.write_text('{"vehicle_sil_run_request":1}\n', encoding="utf-8")
        try:
            st1 = await rt.prepare("a.yaml")
            assert st1["state"] == "ready"
            res = rt._resident
            assert res is not None
            prepare_sent = asyncio.Event()
            orig_write = res.proc.stdin.write

            def track_write(data):
                result = orig_write(data)
                if res.pending_prepare is not None:
                    prepare_sent.set()
                return result

            res.proc.stdin.write = track_write  # type: ignore[method-assign]
            task = asyncio.create_task(rt.prepare("a.yaml", variant="fast"))
            await asyncio.wait_for(prepare_sent.wait(), timeout=scaled(5.0))
            assert res.pending_prepare is not None
            assert rt.status()["state"] == "preparing"
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert res.pending_prepare is None
            assert rt.active_pids() == []
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}

            # Subsequent Hot start_run spawns a clean resident and succeeds in Hot mode (never stuck "busy").
            class _NoopSink:
                def __init__(self) -> None:
                    self.events: list[dict] = []
                def on_stdout_line(self, line: str | None) -> None: pass
                def on_stdout_event(self, event: dict, size: int) -> None: self.events.append(event)
                def on_stderr_line(self, line: str) -> None: pass
                def on_problem(self, code: str, message: str, detail: object = None) -> None: pass
                def on_process_exited(self, returncode: int | None) -> None: pass
                async def on_run_finished(self, *, output_cut: bool = False, launcher_alive: bool = False) -> None: pass
                async def on_run_cleanup(self) -> None: pass

            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            handle = await rt.start_run(RunSpec(config="a.yaml", request=req_file, hot_decision=HotDecision(True)))
            assert handle.mode == "hot"
            sink = _NoopSink()
            handle.start(sink)
            await handle._drain_done.wait()
            assert any(e.get("event") == "result" and e["result"]["result"] == "passed" for e in sink.events)
        finally:
            await rt.shutdown(asyncio.Event(), 0.1)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log
            if prev_beh is None:
                os.environ.pop("FAKE_SERVE_BEHAVIOR", None)
            else:
                os.environ["FAKE_SERVE_BEHAVIOR"] = prev_beh

    asyncio.run(run())


def test_cancelling_prepare_mid_spawn_closes_resident_and_restores_idle(tmp_path: Path) -> None:
    async def run() -> None:
        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root, escalate_wait_s=0.1)

        import threading
        loop = asyncio.get_running_loop()
        th_gate = threading.Event()
        entered = asyncio.Event()
        removed = asyncio.Event()
        orig_creds = control.credentials_file
        orig_remove = control.remove
        created_creds: list[Path] = []

        def blocking_creds():
            loop.call_soon_threadsafe(entered.set)
            th_gate.wait(timeout=scaled(2.0))
            path, tok = orig_creds()
            created_creds.append(path)
            return path, tok

        def tracking_remove(path):
            ok = orig_remove(path)
            if path is not None and path in created_creds:
                loop.call_soon_threadsafe(removed.set)
            return ok

        control.credentials_file = blocking_creds  # type: ignore[assignment]
        control.remove = tracking_remove  # type: ignore[assignment]
        try:
            prep_task = asyncio.create_task(rt.prepare("a.yaml", want_control=True))
            await asyncio.wait_for(entered.wait(), timeout=scaled(5.0))
            assert rt.status()["state"] == "preparing"
            prep_task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await prep_task
            th_gate.set()
            await asyncio.wait_for(removed.wait(), timeout=scaled(5.0))
            assert created_creds and not created_creds[0].exists()
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}
            assert rt.active_pids() == []
            assert not rt._residents
        finally:
            control.remove = orig_remove  # type: ignore[assignment]
            for p in created_creds:
                control.remove(p)
            control.credentials_file = orig_creds  # type: ignore[assignment]
            await rt.shutdown(asyncio.Event(), 0.1)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log

    asyncio.run(run())


def test_cancelling_start_run_mid_wait_clears_pending_and_closes_resident(tmp_path: Path) -> None:
    async def run() -> None:
        from vehicle_sil_gui.runtime import RunSpec

        root = tmp_path / "cfg"
        root.mkdir()
        script = tmp_path / "fake_serve.py"
        log_path = tmp_path / "calls.jsonl"
        _write_configs(root, script)
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        prev_beh = os.environ.get("FAKE_SERVE_BEHAVIOR")
        os.environ["FAKE_SERVE_LOG"] = str(log_path)
        os.environ["FAKE_SERVE_BEHAVIOR"] = "hang-run-start"
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt = ServeRuntime(launcher, cwd=root, escalate_wait_s=0.1)
        req_file = tmp_path / "req.json"
        req_file.write_text('{"vehicle_sil_run_request":1}\n', encoding="utf-8")
        try:
            await rt.prepare("a.yaml", want_control=False)
            res = rt._resident
            assert res is not None
            run_sent = asyncio.Event()
            orig_write = res.proc.stdin.write

            def track_write(data):
                result = orig_write(data)
                if res.pending_run is not None:
                    run_sent.set()
                return result

            res.proc.stdin.write = track_write  # type: ignore[method-assign]
            task = asyncio.create_task(rt.start_run(RunSpec(config="a.yaml", request=req_file)))
            await asyncio.wait_for(run_sent.wait(), timeout=scaled(5.0))
            assert res.pending_run is not None
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert res.pending_run is None
            assert rt.resident_pid is None
            assert rt.active_pids() == []
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}
        finally:
            await rt.shutdown(asyncio.Event(), 0.1)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log
            if prev_beh is None:
                os.environ.pop("FAKE_SERVE_BEHAVIOR", None)
            else:
                os.environ["FAKE_SERVE_BEHAVIOR"] = prev_beh

    asyncio.run(run())


def test_serve_status_command_and_monotonic_execution_status_adoption(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200
            queried = rt.execution_status()
            assert queried is not None
            assert queried["launcher_state"] == "ready"
            assert queried["launcher_allowed"]["run"]["ok"] is True
            cur_rev = queried["status_rev"]

            res = rt._resident
            assert res is not None
            # Stale status_rev and mismatched instance are ignored.
            rt._handle_stdout_line(res, json.dumps({
                "event": "status", "seq": 900, "t_ms": 900,
                "instance": "feed000000000001", "status_rev": cur_rev - 1,
                "launcher_state": "contaminated", "config": "a.yaml",
            }))
            assert rt.status()["state"] == "ready"
            rt._handle_stdout_line(res, json.dumps({
                "event": "status", "seq": 901, "t_ms": 901,
                "instance": "wrong-instance", "status_rev": cur_rev + 10,
                "launcher_state": "contaminated", "config": "a.yaml",
            }))
            assert rt.status()["state"] == "ready"

            # Newer status_rev on matching instance updates runtime status via WS.
            rt._handle_stdout_line(res, json.dumps({
                "event": "status", "seq": 902, "t_ms": 902,
                "instance": "feed000000000001", "status_rev": cur_rev + 1,
                "launcher_state": "preparing", "config": "a.yaml",
                "eligibility": {"eligible": True, "reason": None, "message": None},
                "launcher_allowed": {"prepare": {"ok": False, "reason": "busy"}, "run": {"ok": False, "reason": "busy"}},
            }))
            prep_msg = await sock.until(lambda m: m["type"] == "runtime" and m["runtime"]["state"] == "preparing")
            assert prep_msg[-1]["runtime"]["config"] == "a.yaml"

            # Restore ready before run.
            rt._handle_stdout_line(res, json.dumps({
                "event": "status", "seq": 903, "t_ms": 903,
                "instance": "feed000000000001", "status_rev": cur_rev + 2,
                "launcher_state": "ready", "config": "a.yaml",
                "eligibility": {"eligible": True, "reason": None, "message": None},
                "launcher_allowed": {"prepare": {"ok": True, "reason": None}, "run": {"ok": True, "reason": None}},
            }))
            await sock.until(lambda m: m["type"] == "runtime" and m["runtime"]["state"] == "ready")
            await sock.close()

    asyncio.run(run())


def test_hot_allowed_projects_cpp_stop_requests_and_post_result_drain(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            res = rt._resident
            assert res is not None and res.current_run is not None
            run_id = res.current_run.run_id
            assert run_id is not None

            # C++ state event with stop.requests == 1 updates allowed.stop without Session.request_stop().
            rt._handle_stdout_line(res, json.dumps({
                "event": "state", "seq": 95, "t_ms": 200, "run": run_id,
                "rev": 5, "phase": "running", "paused": False,
                "stop": {"requests": 1, "by": "control_server"},
                "allowed": {},
            }))
            stopping_msg = await sock.until(
                lambda m: m["type"] == "allowed" and m["allowed"]["stop"]["reason"] == "already-stopping"
            )
            assert stopping_msg[-1]["allowed"]["force"]["ok"] is True

            # C++ state event with stop.requests == 2 updates allowed.force -> already-forced.
            rt._handle_stdout_line(res, json.dumps({
                "event": "state", "seq": 96, "t_ms": 205, "run": run_id,
                "rev": 6, "phase": "stopping", "paused": False,
                "stop": {"requests": 2, "by": "control_server"},
                "allowed": {},
            }))
            forced_msg = await sock.until(
                lambda m: m["type"] == "allowed" and m["allowed"]["force"]["reason"] == "already-forced"
            )
            assert forced_msg[-1]["allowed"]["start"]["reason"] == "already-running"

            # Check post-result drain window: while session is still running, stoppable drops to False.
            sess = server.runs.session
            assert sess is not None
            # Simulate result arriving on execution_status before session.ended() runs:
            assert res.execution_status is not None
            res.execution_status["launcher_state"] = "ready"
            drain_allowed = server.runs.allowed(sess)
            assert drain_allowed["start"]["reason"] == "already-running"
            assert drain_allowed["stop"]["reason"] == "not-running"
            assert drain_allowed["force"]["reason"] == "not-running"

            # Restore running so normal stop completes cleanly.
            res.execution_status["launcher_state"] = "running"
            res.execution_status["run_state"]["stop"]["requests"] = 0
            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": True})
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_prepare_early_returns_clear_preparing_config_without_spurious_ws_event(tmp_path: Path) -> None:
    async def run() -> None:
        (tmp_path / "case1").mkdir()
        (tmp_path / "case2").mkdir()
        # 1. parsed is None (_send_prepare refused/crashed on freshly spawned resident) -> returns cold, never preparing.
        async with _serve_gui(tmp_path / "case1", variables=False, env={"FAKE_SERVE_BEHAVIOR": "refuse-first-prepare"}) as (server, c, _):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, body = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200 and body == {"instance": server.instance}
            assert server.runs.runtime.status()["mode"] == "cold"
            assert server.runs.runtime.status()["state"] == "cold"
            assert server.runs.runtime.status()["reason"] == "resident-failed"
            assert server.runs.runtime._preparing_config is None  # type: ignore[attr-defined]
            await sock.close()

        # 2. not parsed.hot.hot (if _run_file_only_check returns hot=True, serve prepare returns eligible=False) -> returns cold, no preparing after resetting.
        async with _serve_gui(
            tmp_path / "case2",
            variables=False,
        ) as (server, c, _):
            from vehicle_sil_gui.runtime import ConfigInspection, HotDecision

            async def fake_file_only(*_a, **_kw):
                return ConfigInspection(hot=HotDecision(True))

            server.runs.runtime._run_file_only_check = fake_file_only  # type: ignore[attr-defined]
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, body = await c.post("api/prepare", {"file": "fixed.yaml"})
            assert st == 200 and body == {"instance": server.instance}
            assert server.runs.runtime.status() == {
                "mode": "cold",
                "state": "cold",
                "config": "fixed.yaml",
                "reason": "fixed-registry",
                "message": "configuration uses a fixed registry_uri",
            }
            cold_msgs = await sock.until(lambda m: m["type"] == "runtime" and m["runtime"]["state"] == "cold")
            states = [m["runtime"]["state"] for m in cold_msgs if m["type"] == "runtime"]
            reset_idx = states.index("resetting")
            assert "preparing" not in states[reset_idx:]
            await sock.close()

    asyncio.run(run())


def test_execution_status_validation_and_pre_run_equal_rev_protection(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, _):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st == 200
            res = rt._resident
            assert res is not None
            cur_rev = res.status_rev

            # Reject missing/non-int/bool status_rev and missing/None/non-str instance.
            for bad in (
                {"launcher_state": "contaminated", "instance": "feed000000000001", "status_rev": None},
                {"launcher_state": "contaminated", "instance": "feed000000000001"},
                {"launcher_state": "contaminated", "instance": "feed000000000001", "status_rev": False},
                {"launcher_state": "contaminated", "instance": "feed000000000001", "status_rev": "99"},
                {"launcher_state": "contaminated", "instance": "feed000000000001", "status_rev": float(cur_rev + 1)},
                {"launcher_state": "contaminated", "instance": None, "status_rev": cur_rev + 10},
                {"launcher_state": "contaminated", "status_rev": cur_rev + 10},
                {"launcher_state": "contaminated", "instance": 12345, "status_rev": cur_rev + 10},
                {"launcher_state": "contaminated", "instance": "", "status_rev": cur_rev + 10},
            ):
                assert rt._apply_execution_status(res, bad) is False

            # Foreign/mismatched prepare events with id=None do NOT resolve pending futures.
            loop = asyncio.get_running_loop()
            fut_prep: asyncio.Future[dict] = loop.create_future()
            res.pending_prepare = (998, fut_prep)
            rt._handle_stdout_line(res, json.dumps({
                "event": "prepare", "seq": 912, "t_ms": 912, "id": None, "accepted": True,
                "status": {
                    "instance": "feed000000000001", "status_rev": cur_rev, "launcher_state": "ready",
                    "config": "a.yaml", "eligibility": {"eligible": True, "reason": None, "message": None},
                },
                "metadata": {"participants": ["Engine"], "networks": [], "variants": []},
            }))
            rt._handle_stdout_line(res, json.dumps({
                "event": "prepare", "seq": 913, "t_ms": 913, "id": 998, "accepted": True,
                "status": {
                    "instance": "wrong-instance", "status_rev": cur_rev + 5, "launcher_state": "ready",
                    "config": "a.yaml", "eligibility": {"eligible": True, "reason": None, "message": None},
                },
                "metadata": {"participants": ["Engine"], "networks": [], "variants": []},
            }))
            assert not fut_prep.done()
            res.pending_prepare = None

            # Start run and verify equal-status_rev pre-run status cannot regress "running" -> "ready",
            # and bool run_state.rev cannot overwrite integer run_state.rev.
            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            assert res.current_run is not None
            run_id = res.current_run.run_id
            rt._handle_stdout_line(res, json.dumps({
                "event": "status", "seq": 914, "t_ms": 914,
                "instance": "feed000000000001", "status_rev": cur_rev,
                "launcher_state": "ready", "config": "a.yaml",
            }))
            assert res.execution_status is not None and res.execution_status["launcher_state"] == "running"

            rt._handle_stdout_line(res, json.dumps({
                "event": "state", "seq": 915, "t_ms": 915, "run": run_id,
                "rev": 3, "phase": "running", "paused": False,
                "stop": {"requests": 0, "by": None}, "allowed": {},
            }))
            rt._handle_stdout_line(res, json.dumps({
                "event": "state", "seq": 916, "t_ms": 916, "run": run_id,
                "rev": False, "phase": "stopping", "paused": False,
                "stop": {"requests": 2, "by": "bad"}, "allowed": {},
            }))
            assert res.execution_status["run_state"]["rev"] == 3

            await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


def test_hot_external_stop_does_not_escalate_on_graceful_api_stop_and_release_mid_run(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "wait-stop"}) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            res = rt._resident
            assert res is not None and res.current_run is not None
            run_id = res.current_run.run_id

            # release_config() mid-run marks resident ending while keeping rt.status() == "running".
            await rt.release_config("a.yaml")
            assert res.ending is True
            assert rt.status()["state"] == "running"

            # External C++ stop sets stop.requests == 1; POST api/stop-session {force: false} must NOT escalate.
            rt._handle_stdout_line(res, json.dumps({
                "event": "state", "seq": 95, "t_ms": 200, "run": run_id,
                "rev": 5, "phase": "stopping", "paused": False,
                "stop": {"requests": 1, "by": "control_server"}, "allowed": {},
            }))
            await sock.until(lambda m: m["type"] == "allowed" and m["allowed"]["stop"]["reason"] == "already-stopping")

            st_grace, grace_body = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            assert st_grace == 200 and grace_body == {"instance": server.instance, "run_id": r1["run_id"]}
            assert server.runs.session is not None
            assert server.runs.allowed()["stop"]["reason"] == "already-stopping"
            assert server.runs.allowed()["force"]["ok"] is True

            # Verify no unforced stop line was written while already stopping, and force=True sends {"force": true}.
            st_force, force_body = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": True})
            assert st_force == 200
            await sock.until(is_ended)
            assert rt.status()["state"] == "idle"

            entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            stop_cmds = [e["cmd"] for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "stop"]
            assert len(stop_cmds) == 1
            assert stop_cmds[0].get("force") is True
            await sock.close()

    asyncio.run(run())


def test_hot_launcher_ends_post_result_async_drain_keeps_stoppable_false(tmp_path: Path) -> None:
    async def run() -> None:
        class _SlowCloseSource(_FakeControlSource):
            def __init__(self, address: str, token: str):
                super().__init__(address, token)
                self.close_entered = asyncio.Event()
                self.close_gate = asyncio.Event()

            async def close(self) -> None:
                self.close_entered.set()
                await self.close_gate.wait()
                await super().close()

        sources: list[_SlowCloseSource] = []
        async with _serve_gui(
            tmp_path,
            variables=True,
            source=lambda addr, tok: sources.append(_SlowCloseSource(addr, tok)) or sources[-1],
            env={"FAKE_SERVE_BEHAVIOR": "stop-ends"},
        ) as (server, c, _):
            # Enable slow variables close via source hook so post-result async drain stays observable.
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")

            st_stop, _ = await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": server.instance, "force": False})
            assert st_stop == 200
            # Wait for result to clear current_run and set resident.ending while _SlowCloseSource.close() holds drain.
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            await asyncio.wait_for(sources[0].close_entered.wait(), timeout=scaled(5.0))
            assert server.runs.session is not None and server.runs.session.state == "running"
            assert rt.execution_status() is None

            st_sess, sess_body = await c.get("api/session")
            assert st_sess == 200
            al = sess_body["allowed"]
            assert al["start"]["reason"] == "already-running"
            assert al["stop"]["reason"] == "not-running"
            assert al["force"]["reason"] == "not-running"

            sources[0].close_gate.set()
            await sock.until(is_ended)
            await sock.close()

    asyncio.run(run())


@pytest.mark.parametrize("launcher_ends", [False, True])
def test_hot_post_result_async_drain_stop_is_noop_without_spurious_problem(
    tmp_path: Path, launcher_ends: bool,
) -> None:
    async def run() -> None:
        class _SlowCloseSource(_FakeControlSource):
            def __init__(self, address: str, token: str):
                super().__init__(address, token)
                self.close_entered = asyncio.Event()
                self.close_gate = asyncio.Event()

            async def close(self) -> None:
                self.close_entered.set()
                await self.close_gate.wait()
                await super().close()

        behavior = "natural-ends" if launcher_ends else "natural-pass"
        sources: list[_SlowCloseSource] = []
        async with _serve_gui(
            tmp_path,
            variables=True,
            source=lambda addr, tok: sources.append(_SlowCloseSource(addr, tok)) or sources[-1],
            env={"FAKE_SERVE_BEHAVIOR": behavior},
        ) as (server, c, log_path):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st, started = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200, started
            sid = started["run_id"]
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")

            st_res, _ = await c.post("api/time", {"run_id": sid, "instance": server.instance, "command": "resume"})
            assert st_res == 200

            await asyncio.wait_for(sources[0].close_entered.wait(), timeout=scaled(5.0))
            assert server.runs.session is not None and server.runs.session.state == "running"
            assert server.runs.session.launcher_running is True
            assert server.runs.session.result is not None

            st_sess, sess_body = await c.get("api/session")
            assert st_sess == 200
            assert sess_body["session"]["stop"] == "none"
            assert sess_body["session"]["problems"] == []
            assert sess_body["allowed"]["stop"]["ok"] is False
            assert sess_body["allowed"]["stop"]["reason"] == "not-running"
            assert sess_body["allowed"]["force"]["ok"] is False
            assert sess_body["allowed"]["force"]["reason"] == "not-running"

            for payload in (
                {"run_id": sid, "instance": server.instance, "force": False},
                {"run_id": sid, "instance": server.instance, "force": True},
            ):
                st_stop, stop_body = await c.post("api/stop-session", payload)
                assert st_stop == 200, (payload, stop_body)
                assert stop_body == {"instance": server.instance, "run_id": sid}
                assert server.runs.session.stop == "none"
                assert server.runs.session.problems == []
                assert server.runs.allowed()["stop"]["reason"] == "not-running"
                assert server.runs.allowed()["force"]["reason"] == "not-running"

            sources[0].close_gate.set()
            msgs = await sock.until(is_ended)
            end_sess = msgs[-1]["session"]
            expected_result = "interrupted" if launcher_ends else "passed"
            assert end_sess["state"] == "ended"
            assert end_sess["stop"] == "none"
            assert end_sess["problems"] == []
            assert end_sess["result"]["result"] == expected_result
            assert not any(m["type"] == "error" for m in msgs)

            entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert not [e for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "stop"]
            await sock.close()

    asyncio.run(run())


def test_shutdown_waits_for_in_flight_post_prepare(tmp_path: Path) -> None:
    async def run() -> None:
        async with _serve_gui(tmp_path, variables=True) as (server, c, _):
            import threading
            loop = asyncio.get_running_loop()
            th_gate = threading.Event()
            entered = asyncio.Event()
            orig_creds = control.credentials_file
            created_creds: list[Path] = []

            def blocking_creds():
                loop.call_soon_threadsafe(entered.set)
                th_gate.wait(timeout=scaled(2.0))
                path, tok = orig_creds()
                created_creds.append(path)
                return path, tok

            control.credentials_file = blocking_creds  # type: ignore[assignment]
            try:
                prep_task = asyncio.create_task(c.post("api/prepare", {"file": "a.yaml"}))
                await asyncio.wait_for(entered.wait(), timeout=scaled(5.0))
                shut_task = asyncio.create_task(server.shutdown())
                while not server.runs._closing:
                    await asyncio.sleep(0)
                await asyncio.sleep(0)
                assert not shut_task.done()
                th_gate.set()
                st, body = await prep_task
                await shut_task
                assert st == 503 and body["error"]["code"] == "shutting-down"
                assert server.runs.runtime.active_pids() == []
                assert created_creds and not created_creds[0].exists()
            finally:
                for p in created_creds:
                    control.remove(p)
                control.credentials_file = orig_creds  # type: ignore[assignment]

    asyncio.run(run())


def test_serve_runtime_forwards_external_registry_in_hot_and_cold_modes(tmp_path: Path) -> None:
    ext_uri = "silkit://127.0.0.1:18500"

    async def run() -> None:
        async with _serve_gui(tmp_path, external_registry_uri=ext_uri, env={"FAKE_SERVE_BEHAVIOR": "normal"}) as (
            server,
            c,
            log_path,
        ):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            # Hot Start on a.yaml
            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            st_run1, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st_run1 == 200
            await sock.until(is_ended)

            # Cold Start fallback on manual.yaml
            st_run2, _ = await c.post("api/run", {"file": "manual.yaml"})
            assert st_run2 == 200
            await sock.until(is_ended)

            entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            run_entries = [e for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "run"]
            assert len(run_entries) == 2, entries
            argv_hot, argv_cold = run_entries[0]["argv"], run_entries[1]["argv"]
            assert "--once" not in argv_hot
            assert "--external-registry" in argv_hot and argv_hot[argv_hot.index("--external-registry") + 1] == ext_uri
            assert "--once" in argv_cold
            assert "--external-registry" in argv_cold and argv_cold[argv_cold.index("--external-registry") + 1] == ext_uri
            assert server.runs.runtime.active_pids() == []
            await sock.close()

    asyncio.run(run())


def test_check_inspection_reuse_skips_file_only_check_and_keeps_resident_prepare(tmp_path: Path) -> None:
    """POST /api/check warms ConfigService inspection cache so initial/switched Starts skip check --file-only,
    while active resident Starts keep using serve prepare and stale/mismatched configs fall back cleanly."""
    from vehicle_sil_gui.config_service import file_sha256

    async def real_hash_check(
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        rel = argv[-1]
        res = default_check_result(rel)
        cfg_path = tmp_path / "cfg" / rel
        res["file_sha256"] = file_sha256(cfg_path)
        if "--compare-commands" in argv:
            res["commands"] = "same"
        return 0, res

    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, check_runner=real_hash_check) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # 1. POST /api/check -> initial Start on a.yaml (no resident yet): 0 check-file-only subprocesses!
            st_chk1, _ = await c.post("api/check", {"file": "a.yaml", "speed": 1})
            assert st_chk1 == 200
            st_run1, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st_run1 == 200
            await sock.until(is_ended)
            entries1 = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries1 if e.get("cmd") == "check-file-only") == 0
            assert rt.resident_starts == 1

            # 2. Run 2 on already-running resident for a.yaml: uses serve prepare (still 0 check-file-only).
            st_run2, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st_run2 == 200
            await sock.until(is_ended)
            entries2 = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries2 if e.get("cmd") == "check-file-only") == 0
            assert sum(1 for e in entries2 if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare") == 1
            assert rt.resident_starts == 1

            # 3. Config switch: POST /api/check on b.yaml -> Start b.yaml reuses cache (still 0 check-file-only).
            st_chk_b, _ = await c.post("api/check", {"file": "b.yaml"})
            assert st_chk_b == 200
            st_run_b, _ = await c.post("api/run", {"file": "b.yaml"})
            assert st_run_b == 200
            await sock.until(is_ended)
            entries3 = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries3 if e.get("cmd") == "check-file-only") == 0
            assert rt.resident_starts == 2

            # 4. Save b.yaml (invalidates inspection cache & releases resident) -> Start b.yaml falls back to check-file-only.
            st_get, got = await c.get("api/config?file=b.yaml")
            assert st_get == 200
            st_save, _ = await c.post(
                "api/config",
                {"file": "b.yaml", "text": got["text"] + "# edited\n", "stamp": got["stamp"]},
            )
            assert st_save == 200
            st_run_b2, _ = await c.post("api/run", {"file": "b.yaml"})
            assert st_run_b2 == 200
            await sock.until(is_ended)
            entries4 = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries4 if e.get("cmd") == "check-file-only") == 1

            # 5. Override mismatch on uncached config switch back to a.yaml (disable=["Engine"]) -> falls back to check-file-only.
            st_run_a_dis, _ = await c.post("api/run", {"file": "a.yaml", "disable": ["Engine"]})
            assert st_run_a_dis == 200
            await sock.until(is_ended)
            entries5 = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
            assert sum(1 for e in entries5 if e.get("cmd") == "check-file-only") == 2
            await sock.close()

    asyncio.run(run())


def test_prepare_reuses_check_inspection_cache_and_keeps_resident_prepare(tmp_path: Path) -> None:
    """A2: POST /api/prepare reuses cached ConfigInspection to skip check --file-only, while preserving
    fail-closed resident prepare validation and cache-miss fallback."""
    from vehicle_sil_gui.config_service import file_sha256
    from vehicle_sil_gui.runtime import HotDecision

    async def real_hash_check(
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        rel = argv[-1]
        res = default_check_result(rel)
        cfg_path = tmp_path / "cfg" / rel
        res["file_sha256"] = file_sha256(cfg_path)
        if rel == "fixed.yaml":
            res["hot_eligibility"] = {
                "eligible": False,
                "reason": "fixed-registry",
                "message": "configuration uses a fixed registry_uri",
            }
        if "--compare-commands" in argv:
            res["commands"] = "same"
        return 0, res

    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, check_runner=real_hash_check) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            def counts() -> tuple[int, int]:
                if not log_path.exists():
                    return 0, 0
                entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
                file_only = sum(1 for e in entries if e.get("cmd") == "check-file-only")
                prepares = sum(
                    1 for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare"
                )
                return file_only, prepares

            # 1. POST /api/check -> POST /api/prepare on a.yaml (no resident yet):
            #    skips check-file-only subprocess and still sends authoritative prepare to serve.
            st_chk, _ = await c.post("api/check", {"file": "a.yaml"})
            assert st_chk == 200
            st_prep, body = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200 and body == {"instance": server.instance}
            assert rt.status()["state"] == "ready"
            assert rt.resident_starts == 1
            assert counts() == (0, 1)

            # 2. Repeated POST /api/prepare on active reusable resident: uses resident prepare, 0 check-file-only.
            st_prep2, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep2 == 200
            assert rt.resident_starts == 1
            assert counts() == (0, 2)

            # 3. Direct rt.prepare(..., cached_hot_decision=...) while reusable resident exists:
            #    under _lock, skips callback and runs resident prepare (fail-closed) with 0 check-file-only.
            cb_calls = 0

            async def _hot_cb() -> HotDecision:
                nonlocal cb_calls
                cb_calls += 1
                return HotDecision(True)

            await rt.prepare("a.yaml", want_control=False, cached_hot_decision=_hot_cb)
            assert cb_calls == 0
            assert rt.resident_starts == 1
            assert counts() == (0, 3)

            # 4. Cached cold config (fixed.yaml): skips check-file-only, resets resident, reports cold.
            st_chk_fixed, _ = await c.post("api/check", {"file": "fixed.yaml"})
            assert st_chk_fixed == 200
            st_prep_fixed, _ = await c.post("api/prepare", {"file": "fixed.yaml"})
            assert st_prep_fixed == 200
            assert rt.status()["state"] == "cold"
            assert rt.status()["reason"] == "fixed-registry"
            assert rt.resident_pid is None
            assert counts() == (0, 3)

            # 5. Cache miss on b.yaml -> falls back to check-file-only subprocess, then prepares resident.
            st_prep_b, _ = await c.post("api/prepare", {"file": "b.yaml"})
            assert st_prep_b == 200
            assert rt.status()["state"] == "ready"
            assert rt.resident_starts == 2
            assert counts() == (1, 4)

            # 6. Save b.yaml (invalidates inspection cache & releases resident) -> prepare falls back to check-file-only.
            st_get, got = await c.get("api/config?file=b.yaml")
            assert st_get == 200
            st_save, _ = await c.post(
                "api/config",
                {"file": "b.yaml", "text": got["text"] + "# edited\n", "stamp": got["stamp"]},
            )
            assert st_save == 200
            st_prep_b2, _ = await c.post("api/prepare", {"file": "b.yaml"})
            assert st_prep_b2 == 200
            assert rt.status()["state"] == "ready"
            assert counts() == (2, 5)

            # 7. Fail-closed TOCTOU (hot -> cold): if cached_hot_decision returns hot=True for fixed.yaml,
            #    serve prepare rejects it and resets the resident cleanly without leaking preparing state.
            st_toctou = await rt.prepare("fixed.yaml", want_control=False, cached_hot_decision=_hot_cb)
            assert cb_calls == 1
            assert st_toctou["state"] == "cold" and st_toctou["reason"] == "fixed-registry"
            assert rt.resident_pid is None
            assert counts() == (2, 6)

            # 8. Pre-launch guard (manual override) short-circuits before invoking cached_hot_decision.
            st_manual = await rt.prepare(
                "a.yaml", manual=("Engine",), want_control=False, cached_hot_decision=_hot_cb,
            )
            assert cb_calls == 1
            assert st_manual["state"] == "cold" and st_manual["reason"] == "manual-participants"
            assert counts() == (2, 6)
            await sock.close()

    asyncio.run(run())


def test_prepare_revalidates_cold_to_hot_edit_under_runtime_lock(tmp_path: Path) -> None:
    """Concurrent cold -> hot edits while ServeRuntime._lock is held must not stick on stale cached cold status."""
    from vehicle_sil_gui.config_service import file_sha256

    async def real_hash_check(
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        rel = argv[-1]
        res = default_check_result(rel)
        cfg_path = tmp_path / "cfg" / rel
        raw_text = cfg_path.read_text(encoding="utf-8")
        res["file_sha256"] = file_sha256(cfg_path)
        if "registry_uri:" in raw_text:
            res["hot_eligibility"] = {
                "eligible": False,
                "reason": "fixed-registry",
                "message": "configuration uses a fixed registry_uri",
            }
        return 0, res

    async def run() -> None:
        async with _serve_gui(tmp_path, variables=False, check_runner=real_hash_check) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            fixed_path = tmp_path / "cfg" / "fixed.yaml"

            def counts() -> tuple[int, int]:
                if not log_path.exists():
                    return 0, 0
                entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines()]
                file_only = sum(1 for e in entries if e.get("cmd") == "check-file-only")
                prepares = sum(
                    1 for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "prepare"
                )
                return file_only, prepares

            # 1. Cache cold (fixed-registry) status for fixed.yaml and verify cache hit.
            st_chk, _ = await c.post("api/check", {"file": "fixed.yaml"})
            assert st_chk == 200
            st_prep0, _ = await c.post("api/prepare", {"file": "fixed.yaml"})
            assert st_prep0 == 200
            assert rt.status()["state"] == "cold" and rt.status()["reason"] == "fixed-registry"
            assert counts() == (0, 0)

            # 2. Hold ServeRuntime._lock while a new POST /api/prepare blocks on it, then edit fixed.yaml cold -> hot.
            async with rt._lock:
                prep_task = asyncio.create_task(c.post("api/prepare", {"file": "fixed.yaml"}))
                for _ in range(100):
                    if getattr(rt._lock, "_waiters", None):
                        break
                    await asyncio.sleep(0.01)
                assert getattr(rt._lock, "_waiters", None), "POST /api/prepare did not reach ServeRuntime._lock"
                fixed_path.write_text(
                    "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
                    encoding="utf-8",
                )

            st_prep1, _ = await prep_task
            assert st_prep1 == 200
            assert rt.status()["state"] == "ready"
            assert rt.status()["mode"] == "hot"
            assert rt.status()["config"] == "fixed.yaml"
            assert rt.resident_pid is not None
            assert counts() == (1, 1)

            # 3. Same-stamp in-place cold -> hot edit (identical mtime_ns and size) while ServeRuntime._lock is held:
            #    SHA-256 revalidation inside _lock must still invalidate the cached cold decision.
            cold_text = (
                "vehicle_sil_simulation: 1\n"
                "registry_uri: silkit://127.0.0.1:8500\n"
                "participants:\n  - name: Engine\n    command: [echo, ok]\n"
            )
            hot_same_len = (
                "vehicle_sil_simulation: 1\n"
                "# edited_uri: silkit://127.0.0.1:8500\n"
                "participants:\n  - name: Engine\n    command: [echo, ok]\n"
            )
            assert len(cold_text.encode("utf-8")) == len(hot_same_len.encode("utf-8"))
            await rt.release_config("fixed.yaml")
            fixed_path.write_text(cold_text, encoding="utf-8")
            st_chk2, _ = await c.post("api/check", {"file": "fixed.yaml"})
            assert st_chk2 == 200
            st_prep2, _ = await c.post("api/prepare", {"file": "fixed.yaml"})
            assert st_prep2 == 200
            assert rt.status()["state"] == "cold" and rt.status()["reason"] == "fixed-registry"
            assert counts() == (1, 1)

            st_before = fixed_path.stat()
            async with rt._lock:
                prep_task2 = asyncio.create_task(c.post("api/prepare", {"file": "fixed.yaml"}))
                for _ in range(100):
                    if getattr(rt._lock, "_waiters", None):
                        break
                    await asyncio.sleep(0.01)
                assert getattr(rt._lock, "_waiters", None), "POST /api/prepare did not reach ServeRuntime._lock"
                fixed_path.write_text(hot_same_len, encoding="utf-8")
                os.utime(fixed_path, ns=(st_before.st_atime_ns, st_before.st_mtime_ns))

            st_prep3, _ = await prep_task2
            assert st_prep3 == 200
            assert rt.status()["state"] == "ready"
            assert rt.status()["mode"] == "hot"
            assert rt.resident_pid is not None
            assert counts() == (2, 2)

    asyncio.run(run())


def _run_receive_counts(log_path: Path) -> tuple[int, int, int]:
    """Returns `(resident_runs, single_runs, total_runs)` recorded by FAKE_SERVE_SCRIPT."""
    if not log_path.exists():
        return 0, 0, 0
    entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    run_entries = [e for e in entries if isinstance(e.get("cmd"), dict) and e["cmd"].get("command") == "run"]
    resident = sum(1 for e in run_entries if "--once" not in e.get("argv", ()))
    single = sum(1 for e in run_entries if "--once" in e.get("argv", ()))
    return resident, single, len(run_entries)


def _serve_spawn_counts(log_path: Path) -> tuple[int, int, int]:
    """Returns `(resident_spawns, single_spawns, total_spawns)` recorded by FAKE_SERVE_SCRIPT."""
    if not log_path.exists():
        return 0, 0, 0
    entries = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    spawns = [e for e in entries if e.get("cmd") == "serve-spawn"]
    resident = sum(1 for e in spawns if not e.get("once"))
    single = sum(1 for e in spawns if e.get("once"))
    return resident, single, len(spawns)


class _RuntimeAsyncioTimeoutProxy:
    """Forwards `runtime.asyncio` while synchronizing a sentinel `RUN_START_TIMEOUT_S` on a receipt marker."""

    def __init__(self, marker_path: Path, sentinel: object, *, wait_limit_s: float = 10.0):
        self._marker_path = marker_path
        self._sentinel = sentinel
        self._wait_limit_s = wait_limit_s

    def __getattr__(self, name: str):
        return getattr(asyncio, name)

    @asynccontextmanager
    async def timeout(self, delay):
        if delay is self._sentinel:
            deadline = asyncio.get_running_loop().time() + scaled(self._wait_limit_s)
            while not self._marker_path.exists():
                if asyncio.get_running_loop().time() >= deadline:
                    raise AssertionError("resident never recorded receipt of run before timeout trigger")
                await asyncio.sleep(0.005)
            async with asyncio.timeout(0):
                yield
            return
        async with asyncio.timeout(delay):
            yield


def test_run_start_timeout_never_resends_to_single_run_and_recovers(tmp_path: Path, monkeypatch) -> None:
    """One HTTP POST /api/run must never resend `run` to single-run `--once` after resident received it."""
    import vehicle_sil_gui.runtime as runtime_mod

    marker = tmp_path / "resident_run_received.json"
    timeout_sentinel = object()

    async def run() -> None:
        async with _serve_gui(
            tmp_path,
            variables=False,
            env={
                "FAKE_SERVE_BEHAVIOR": "resident-withhold-run-start",
                "FAKE_SERVE_RUN_MARKER": str(marker),
            },
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            res = rt._resident
            assert res is not None

            # Trigger run_start timeout strictly after the child confirms receipt of `run`.
            with monkeypatch.context() as mp:
                mp.setattr(runtime_mod, "RUN_START_TIMEOUT_S", timeout_sentinel)
                mp.setattr(runtime_mod, "asyncio", _RuntimeAsyncioTimeoutProxy(marker, timeout_sentinel))
                st, body = await c.post("api/run", {"file": "a.yaml"})

            assert marker.exists(), "resident never recorded receipt of run before timeout"
            counts = _run_receive_counts(log_path)
            assert counts == (1, 0, 1), f"expected (resident=1, single=0, total=1), got {counts}; reply={(st, body)}"
            assert st == 504, body
            assert body["error"]["code"] == "command-timeout", body
            assert body["error"]["detail"] == {
                "mutated": True,
                "command": "run",
                "reason": "command-timeout",
            }
            msg = body["error"]["message"].lower()
            assert "could not be confirmed" in msg, body
            assert "did not run" not in msg and "before starting" not in msg, body

            # Zero leaked pending_run, starting flags, processes, or stale cold status.
            assert res.pending_run is None
            assert rt.resident_pid is None
            assert rt.active_pids() == []
            assert not rt._residents
            assert server.runs._starting is False
            assert server.runs._starts_in_flight == 0
            assert server.runs._started.is_set()
            assert not server.runs._runs
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}

            st_sess, sess = await c.get("api/session")
            assert st_sess == 200 and sess["session"] is None
            assert sess["allowed"]["start"]["ok"] is True

            # Subsequent explicit user start succeeds cleanly on a fresh resident.
            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st2, body2 = await c.post("api/run", {"file": "a.yaml"})
            assert st2 == 200, body2
            msgs2 = await sock.until(is_ended)
            assert msgs2[-1]["session"]["id"] == body2["run_id"]
            assert msgs2[-1]["session"]["launcher"]["mode"] == "hot"
            assert msgs2[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (2, 0, 2)

            # Post-reset start (`reset_from_current: true`) on a reused resident also never resends on timeout,
            # keeps `current` unchanged, and allows a subsequent explicit reset start after cleanup.
            marker.unlink()
            os.environ["FAKE_SERVE_BEHAVIOR"] = "resident-withhold-run-start"
            # Spawn a fresh resident whose env picks up resident-withhold-run-start by switching config or resetting,
            # wait: fake_serve reads FAKE_SERVE_BEHAVIOR at startup, so prepare b.yaml first.
            st_prep_b, _ = await c.post("api/prepare", {"file": "b.yaml"})
            assert st_prep_b == 200
            with monkeypatch.context() as mp:
                mp.setattr(runtime_mod, "RUN_START_TIMEOUT_S", timeout_sentinel)
                mp.setattr(runtime_mod, "asyncio", _RuntimeAsyncioTimeoutProxy(marker, timeout_sentinel))
                st3, body3 = await c.post("api/run", {
                    "file": "b.yaml",
                    "reset_from_current": True,
                    "if_current": {"instance": server.instance, "run_id": body2["run_id"]},
                })
            assert marker.exists()
            assert _run_receive_counts(log_path) == (3, 0, 3)
            assert st3 == 504 and body3["error"]["code"] == "command-timeout", body3
            assert body3["error"]["detail"]["mutated"] is True
            assert server.runs.session is not None and server.runs.session.id == body2["run_id"]
            assert server.runs._starting is False and server.runs._starts_in_flight == 0
            assert rt.active_pids() == []

            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st4, body4 = await c.post("api/run", {
                "file": "b.yaml",
                "reset_from_current": True,
                "if_current": {"instance": server.instance, "run_id": body2["run_id"]},
            })
            assert st4 == 200 and body4["run_id"] != body2["run_id"], body4
            msgs4 = await sock.until(is_ended)
            assert msgs4[-1]["session"]["id"] == body4["run_id"]
            assert msgs4[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (4, 0, 4)
            await sock.close()

    asyncio.run(run())


def test_post_send_exit_write_error_and_single_run_report_unknown_without_resend(tmp_path: Path) -> None:
    """Post-send exit, startup result, stdin.write exception, and single-run post-send exit report unknown outcome."""
    async def run() -> None:
        # 1. Resident exits immediately after receiving `run` before emitting `run_start`.
        case1 = tmp_path / "case1"
        case1.mkdir()
        async with _serve_gui(
            case1, variables=False, env={"FAKE_SERVE_BEHAVIOR": "resident-exit-after-run"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            res = rt._resident
            assert res is not None

            st, err = await c.post("api/run", {"file": "a.yaml"})
            assert _run_receive_counts(log_path) == (1, 0, 1)
            assert st == 502 and err["error"]["code"] == "launcher-output", err
            assert err["error"]["detail"] == {
                "mutated": True,
                "command": "run",
                "reason": "launcher-exited",
            }
            msg = err["error"]["message"].lower()
            assert "exit code 9" in msg and "could not be confirmed" in msg, err
            assert "before starting" not in msg and "did not run" not in msg, err
            assert res.pending_run is None
            assert rt.active_pids() == []
            assert server.runs._starting is False
            assert server.runs._starts_in_flight == 0
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}

            # Subsequent explicit start recovers cleanly.
            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st_ok, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st_ok == 200
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (2, 0, 2)
            await sock.close()

        # 2. Resident emits unscoped startup result after receiving `run` before `run_start`.
        case2 = tmp_path / "case2"
        case2.mkdir()
        async with _serve_gui(
            case2, variables=False, env={"FAKE_SERVE_BEHAVIOR": "resident-startup-result-after-run"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200

            st, err = await c.post("api/run", {"file": "a.yaml"})
            assert _run_receive_counts(log_path) == (1, 0, 1)
            assert st == 502 and err["error"]["code"] == "launcher-output", err
            assert err["error"]["detail"]["mutated"] is True
            assert "resident failed after run" in err["error"]["message"]
            assert "could not be confirmed" in err["error"]["message"].lower()
            assert rt.active_pids() == []

        # 3. `stdin.write(...)` exception on resident is treated as possibly delivered (no single-run resend).
        case3 = tmp_path / "case3"
        case3.mkdir()
        async with _serve_gui(case3, variables=False) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            res = rt._resident
            assert res is not None and res.proc.stdin is not None
            orig_ensure = rt._ensure_resident
            write_attempts = 0

            async def patch_write_once(config: str, *, want_control: bool):
                r = await orig_ensure(config, want_control=want_control)
                if r is res and r.proc.stdin is not None:
                    def fail_write(_data: bytes) -> None:
                        nonlocal write_attempts
                        write_attempts += 1
                        raise BrokenPipeError("broken pipe during run write")

                    r.proc.stdin.write = fail_write  # type: ignore[method-assign]
                return r

            rt._ensure_resident = patch_write_once  # type: ignore[method-assign]
            try:
                st, err = await c.post("api/run", {"file": "a.yaml"})
            finally:
                rt._ensure_resident = orig_ensure  # type: ignore[method-assign]

            assert write_attempts == 1
            assert _run_receive_counts(log_path) == (0, 0, 0)
            assert st == 502 and err["error"]["code"] == "launcher-output", err
            assert err["error"]["detail"] == {
                "mutated": True,
                "command": "run",
                "reason": "write-failed",
            }
            assert "could not be confirmed" in err["error"]["message"].lower()
            assert res.pending_run is None
            assert rt.active_pids() == []
            assert server.runs._starting is False
            assert server.runs._starts_in_flight == 0

            # Subsequent explicit start succeeds on a fresh resident.
            st_ok, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st_ok == 200
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (1, 0, 1)
            await sock.close()

        # 4. Single-run (`--once`) post-send exit also reports unknown outcome (never "before starting").
        case4 = tmp_path / "case4"
        case4.mkdir()
        async with _serve_gui(
            case4, variables=False, env={"FAKE_SERVE_BEHAVIOR": "once-exit-after-run"},
        ) as (server, c, log_path):
            st, err = await c.post("api/run", {"file": "fixed.yaml"})
            assert _run_receive_counts(log_path) == (0, 1, 1)
            assert st == 502 and err["error"]["code"] == "launcher-output", err
            assert err["error"]["detail"] == {
                "mutated": True,
                "command": "run",
                "reason": "launcher-exited",
            }
            msg = err["error"]["message"].lower()
            assert "exit code 9" in msg and "could not be confirmed" in msg, err
            assert "before starting" not in msg and "did not run" not in msg, err
            assert server.runs.runtime.active_pids() == []

    asyncio.run(run())


def test_resident_explicit_run_refusal_preserves_reason_without_single_run_bypass(tmp_path: Path) -> None:
    """Explicit matching-ID `command` refusal (`accepted=false`) preserves the reason and never bypasses via `--once`."""
    async def run() -> None:
        async with _serve_gui(
            tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "resident-refuse-run"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            res = rt._resident
            assert res is not None

            st, err = await c.post("api/run", {"file": "a.yaml"})
            assert _run_receive_counts(log_path) == (1, 0, 1)
            assert st == 502 and err["error"]["code"] == "launcher-output", err
            assert err["error"]["detail"] == {
                "mutated": False,
                "command": "run",
                "reason": "contaminated",
            }
            assert "resident refused run: launcher is contaminated" in err["error"]["message"]
            assert res.pending_run is None
            assert rt.resident_pid is None
            assert rt.active_pids() == []
            assert server.runs._starting is False
            assert server.runs._starts_in_flight == 0
            assert rt.status() == {"mode": "hot", "state": "idle", "config": None, "reason": None, "message": None}

            # Subsequent explicit start succeeds cleanly on a fresh resident.
            os.environ["FAKE_SERVE_BEHAVIOR"] = "normal"
            st_ok, body_ok = await c.post("api/run", {"file": "a.yaml"})
            assert st_ok == 200, body_ok
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["launcher"]["mode"] == "hot"
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (2, 0, 2)
            await sock.close()

    asyncio.run(run())


def test_pre_send_failures_preserve_single_run_fallback_and_block_during_shutdown(tmp_path: Path) -> None:
    """Legitimate pre-send failures fall back to `--once`; shutdown blocks spawning any replacement."""
    from vehicle_sil_gui.refusal import Refused
    from vehicle_sil_gui.runtime import HotDecision, RunSpec

    async def run() -> None:
        # 1. `_ensure_resident` returns None (resident failed during startup before `run` is ever sent).
        case1 = tmp_path / "case1"
        case1.mkdir()
        async with _serve_gui(
            case1, variables=False, env={"FAKE_SERVE_BEHAVIOR": "resident-startup-refuse"},
        ) as (server, c, log_path):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, _ = await c.post("api/run", {"file": "a.yaml"})
            assert st == 200
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["launcher"]["mode"] == "cold"
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == (0, 1, 1)
            await sock.close()

        # 2. Proven not sent before `stdin.write` (`can_accept_command()` is False) -> single-run fallback succeeds.
        case2 = tmp_path / "case2"
        case2.mkdir()
        async with _serve_gui(case2, variables=False) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            st_prep, _ = await c.post("api/prepare", {"file": "a.yaml"})
            assert st_prep == 200
            res = rt._resident
            assert res is not None and res.proc.stdin is not None
            orig_ensure = rt._ensure_resident
            resident_write_calls = 0

            async def close_stdin_before_send(config: str, *, want_control: bool):
                r = await orig_ensure(config, want_control=want_control)
                if r is res and r.proc.stdin is not None:
                    def spy_write(data: bytes) -> None:
                        nonlocal resident_write_calls
                        resident_write_calls += 1
                        raise AssertionError("stdin.write must not be called when can_accept_command() is False")

                    r.proc.stdin.close()
                    r.proc.stdin.write = spy_write  # type: ignore[method-assign]
                return r

            rt._ensure_resident = close_stdin_before_send  # type: ignore[method-assign]
            try:
                st, _ = await c.post("api/run", {"file": "a.yaml"})
            finally:
                rt._ensure_resident = orig_ensure  # type: ignore[method-assign]

            assert st == 200
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["launcher"]["mode"] == "cold"
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert resident_write_calls == 0
            assert _run_receive_counts(log_path) == (0, 1, 1)
            assert rt.status()["mode"] == "cold" and rt.status()["reason"] == "resident-failed"
            await sock.close()

        # 3. Shutdown starting during pre-send resident cleanup must never spawn `_start_once`.
        case3 = tmp_path / "case3"
        case3.mkdir()
        root = case3 / "cfg"
        root.mkdir()
        script = case3 / "fake_serve.py"
        log_path3 = case3 / "calls.jsonl"
        _write_configs(root, script)
        req_file = case3 / "req.json"
        req_file.write_text('{"vehicle_sil_run_request":1}\n', encoding="utf-8")
        prev_log = os.environ.get("FAKE_SERVE_LOG")
        os.environ["FAKE_SERVE_LOG"] = str(log_path3)
        launcher = FakeLauncher(features=DEFAULT_FEATURES, path=script)
        rt3 = ServeRuntime(launcher, cwd=root, escalate_wait_s=0.1)
        try:
            await rt3.prepare("a.yaml", want_control=False)
            res3 = rt3._resident
            assert res3 is not None and res3.proc.stdin is not None
            res3.proc.stdin.close()
            orig_close = rt3._close_resident_shielded
            once_called = False
            orig_once = rt3._start_once

            async def close_then_begin_shutdown(r):
                await orig_close(r)
                rt3.begin_shutdown()

            async def spy_once(spec):
                nonlocal once_called
                once_called = True
                return await orig_once(spec)

            rt3._close_resident_shielded = close_then_begin_shutdown  # type: ignore[method-assign]
            rt3._start_once = spy_once  # type: ignore[method-assign]
            with pytest.raises(Refused) as exc_info:
                await rt3.start_run(RunSpec(config="a.yaml", request=req_file, hot_decision=HotDecision(True)))
            assert exc_info.value.status == 503 and exc_info.value.code == "shutting-down"
            assert once_called is False
            assert _run_receive_counts(log_path3) == (0, 0, 0)
            assert _serve_spawn_counts(log_path3)[1] == 0
            assert rt3.active_pids() == []
        finally:
            await rt3.shutdown(asyncio.Event(), 0.1)
            if prev_log is None:
                os.environ.pop("FAKE_SERVE_LOG", None)
            else:
                os.environ["FAKE_SERVE_LOG"] = prev_log

    asyncio.run(run())


def test_stale_unscoped_time_refusal_collision_does_not_abort_reused_resident_run(tmp_path: Path) -> None:
    """A late POST /api/time refusal whose `id` collides with Run 2's `command_id` must not abort Run 2."""
    async def run() -> None:
        async with _serve_gui(
            tmp_path, variables=False, env={"FAKE_SERVE_BEHAVIOR": "late-time-collision"},
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")

            # Run 1 starts on a fresh persistent resident (`command_id == 1`).
            st1, r1 = await c.post("api/run", {"file": "a.yaml"})
            assert st1 == 200, r1
            await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
            pid1 = rt.resident_pid
            assert pid1 is not None
            assert rt._resident is not None and rt._resident.command_seq == 1

            # Send a late POST /api/time (`wait: false`) whose client `id` (3) collides with Run 2's `command_id`
            # (reused resident live inspect sends `prepare` as id=2, then `run` as id=3).
            st_t, time_body = await c.post("api/time", {
                "command": "pause",
                "id": 3,
                "run_id": r1["run_id"],
                "instance": server.instance,
                "wait": False,
            })
            assert st_t == 200, time_body
            await sock.until(is_ended)
            assert rt.resident_pid == pid1

            # Run 2 (`reset_from_current: true`) reuses the same resident; launcher emits the unscoped `pause`
            # refusal (`id=3`, `asked_run="feed-1"`, `reason="run-changed"`) immediately before Run 2's `run_start`.
            st2, r2 = await c.post("api/run", {
                "file": "a.yaml",
                "reset_from_current": True,
                "if_current": {"instance": server.instance, "run_id": r1["run_id"]},
            })
            assert st2 == 200, r2
            assert r2["run_id"] != r1["run_id"]
            msgs2 = await sock.until(is_ended)
            assert msgs2[-1]["session"]["id"] == r2["run_id"]
            assert msgs2[-1]["session"]["result"]["result"] == "passed"
            assert msgs2[-1]["session"]["launcher"]["mode"] == "hot"
            assert rt.resident_pid == pid1
            assert rt.resident_starts == 1
            assert _run_receive_counts(log_path) == (2, 0, 2)
            await sock.close()

    asyncio.run(run())


def test_resident_stdout_demux_strict_command_id_and_refusal_matching() -> None:
    """Boolean `id: True`, non-`run` commands, and non-None `asked_run` never collide with integer command IDs."""
    from types import SimpleNamespace
    from vehicle_sil_gui.runtime_handle import ServeRunHandle, _Resident, handle_resident_stdout_line

    async def run() -> None:
        fake_proc = SimpleNamespace(pid=1234, returncode=None, stdin=None)
        resident = _Resident(
            config="a.yaml",
            want_control=False,
            proc=fake_proc,  # type: ignore[arg-type]
            credentials=None,
            token=None,
        )

        # 1. `_on_unscoped_command`: ignore stale time/stop refusals, non-None `asked_run`, missing `command`, and bool `id: True`.
        pending_refuse = ServeRunHandle(resident, command_id=1, on_finished=lambda _h: None)
        resident.pending_run = pending_refuse
        for ignored in (
            {"event": "command", "seq": 1, "t_ms": 1, "id": 1, "command": "pause", "accepted": False, "asked_run": "feed-0", "reason": "run-changed"},
            {"event": "command", "seq": 2, "t_ms": 2, "id": 1, "command": "run", "accepted": False, "asked_run": "feed-0", "reason": "run-changed"},
            {"event": "command", "seq": 3, "t_ms": 3, "id": 1, "accepted": False, "asked_run": None, "reason": "bad"},
            {"event": "command", "seq": 4, "t_ms": 4, "id": True, "command": "run", "accepted": False, "asked_run": None, "reason": "bool-id"},
        ):
            handle_resident_stdout_line(resident, json.dumps(ignored))
            assert resident.pending_run is pending_refuse
            assert pending_refuse._startup_refused is False
            assert not pending_refuse._started_event.is_set()

        handle_resident_stdout_line(
            resident,
            json.dumps({
                "event": "command", "seq": 5, "t_ms": 5, "id": 1,
                "command": "run", "accepted": False, "asked_run": None,
                "reason": "contaminated", "message": "launcher is contaminated",
            }),
        )
        assert resident.pending_run is None
        assert pending_refuse._startup_refused is True
        assert pending_refuse._startup_refusal_reason == "contaminated"
        assert pending_refuse._startup_refusal_message == "launcher is contaminated"
        assert pending_refuse._started_event.is_set()

        # 2. `_on_run_start`: boolean `id: True` must not match `command_id == 1`; exact integer `1` matches.
        pending_start = ServeRunHandle(resident, command_id=1, on_finished=lambda _h: None)
        resident.pending_run = pending_start
        handle_resident_stdout_line(
            resident,
            json.dumps({"event": "run_start", "seq": 6, "t_ms": 6, "run": "feed-bool", "id": True}),
        )
        assert resident.pending_run is pending_start
        assert resident.current_run is None
        assert not pending_start._started_event.is_set()

        handle_resident_stdout_line(
            resident,
            json.dumps({"event": "run_start", "seq": 7, "t_ms": 7, "run": "feed-1", "id": 1}),
        )
        assert resident.pending_run is None
        assert resident.current_run is pending_start
        assert pending_start.run_id == "feed-1"
        assert pending_start._started_event.is_set()

        # 3. Adjacent `_on_prepare`: boolean `id: True` must not resolve `pending_prepare` for `req_id == 1`.
        fut: asyncio.Future[dict] = asyncio.get_running_loop().create_future()
        resident.pending_prepare = (1, fut)
        handle_resident_stdout_line(
            resident,
            json.dumps({"event": "prepare", "seq": 8, "t_ms": 8, "id": True, "accepted": True}),
        )
        assert resident.pending_prepare == (1, fut)
        assert not fut.done()

        handle_resident_stdout_line(
            resident,
            json.dumps({"event": "prepare", "seq": 9, "t_ms": 9, "id": 1, "accepted": True}),
        )
        assert resident.pending_prepare is None
        assert fut.done() and fut.result()["id"] == 1

    asyncio.run(run())


@pytest.mark.parametrize(
    ("config", "behavior", "control_counts"),
    [
        ("a.yaml", "resident-startup-refuse", (0, 1, 1)),
        ("a.yaml", "normal", (1, 0, 1)),
        ("manual.yaml", "normal", (0, 1, 1)),
    ],
)
def test_server_shutdown_during_launcher_startup_blocks_unsent_run_and_fallback(
    tmp_path: Path,
    config: str,
    behavior: str,
    control_counts: tuple[int, int, int],
) -> None:
    """Real `server.shutdown()` before startup readiness blocks unsent `run` and any `--once` fallback across all 3 routes."""
    async def run() -> None:
        # 1. Control: normal start without shutdown runs once via the expected route.
        ctrl_dir = tmp_path / "control"
        ctrl_dir.mkdir()
        async with _serve_gui(ctrl_dir, variables=False, env={"FAKE_SERVE_BEHAVIOR": behavior}) as (server, c, log_path):
            sock = await c.ws()
            await sock.until(lambda m: m["type"] == "synced")
            st, body = await c.post("api/run", {"file": config})
            assert st == 200, body
            msgs = await sock.until(is_ended)
            assert msgs[-1]["session"]["result"]["result"] == "passed"
            assert _run_receive_counts(log_path) == control_counts
            if behavior == "resident-startup-refuse":
                assert _serve_spawn_counts(log_path) == (1, 1, 2)
            await sock.close()

        # 2. Shutdown: real `server.shutdown()` after child registration and before readiness sends zero `run`
        #    commands, spawns zero `--once` replacements on resident failure, and reaps all child PIDs.
        shut_dir = tmp_path / "shutdown"
        shut_dir.mkdir()
        async with _serve_gui(shut_dir, variables=False, env={"FAKE_SERVE_BEHAVIOR": behavior}) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            req = asyncio.create_task(c.post("api/run", {"file": config}))
            async with asyncio.timeout(scaled(5.0)):
                while not rt._residents:
                    if req.done():
                        raise AssertionError(f"missed startup window: {await req}")
                    await asyncio.sleep(0)
            child, = rt._residents
            assert not child.ready_or_ended.is_set(), "missed pre-ready startup window"
            assert _run_receive_counts(log_path) == (0, 0, 0)

            await server.shutdown()
            st, body = await req
            assert st == 503 and body["error"]["code"] == "shutting-down", (st, body)
            assert _run_receive_counts(log_path) == (0, 0, 0)
            assert rt.active_pids() == []
            if behavior == "resident-startup-refuse":
                assert _serve_spawn_counts(log_path)[1] == 0
                if log_path.exists():
                    entries = [
                        json.loads(ln)
                        for ln in log_path.read_text(encoding="utf-8").splitlines()
                        if ln.strip()
                    ]
                    assert not any("--once" in e.get("argv", ()) for e in entries), entries

    asyncio.run(run())


def test_second_server_shutdown_hurries_unresponsive_startup_child(tmp_path: Path) -> None:
    """A second `server.shutdown()` (`hurry`) shortens closing an unresponsive startup child without sending `run`."""
    async def run() -> None:
        async with _serve_gui(
            tmp_path,
            variables=False,
            stop_timeout_s=scaled(30.0),
            env={
                "FAKE_SERVE_BEHAVIOR": "startup-hang-ignore-eof",
                "FAKE_SERVE_HANG_S": str(scaled(60.0)),
            },
        ) as (server, c, log_path):
            rt = server.runs.runtime
            assert isinstance(rt, ServeRuntime)
            rt._escalate_wait_s = scaled(30.0)

            req = asyncio.create_task(c.post("api/run", {"file": "a.yaml"}))
            async with asyncio.timeout(scaled(5.0)):
                while not rt._residents:
                    if req.done():
                        raise AssertionError(f"missed startup window: {await req}")
                    await asyncio.sleep(0)
            child, = rt._residents
            assert not child.ready_or_ended.is_set()
            assert _run_receive_counts(log_path) == (0, 0, 0)

            shutdown_task = asyncio.create_task(server.shutdown())
            async with asyncio.timeout(scaled(5.0)):
                while not (child.ending and child.proc.stdin is not None and child.proc.stdin.is_closing()):
                    await asyncio.sleep(0)
            assert not shutdown_task.done()
            assert child.proc.returncode is None
            assert not rt._hurry.is_set()

            # Second shutdown request escalates via `hurry`, shortening the 30s close wait immediately.
            await server.shutdown()
            await asyncio.wait_for(shutdown_task, timeout=scaled(5.0))
            st, body = await asyncio.wait_for(req, timeout=scaled(5.0))
            assert st == 503 and body["error"]["code"] == "shutting-down", (st, body)
            assert rt._hurry.is_set()
            assert _run_receive_counts(log_path) == (0, 0, 0)
            assert _serve_spawn_counts(log_path)[1] == 0
            assert rt.active_pids() == []

    asyncio.run(run())
