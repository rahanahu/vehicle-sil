# SPDX-License-Identifier: MIT
"""Unit tests for python/vehicle_sil_control/serve.py (standard library only, no C++ build)."""
from __future__ import annotations

import ast
import collections
import gc
import hashlib
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import weakref
from unittest import mock

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))
_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled  # noqa: E402

from vehicle_sil_control import (  # noqa: E402
    Launch,
    LaunchError,
    RunHandle,
    Serve,
    ServeError,
    ServeReply,
    __version__,
    control_address,
    execution_status,
)
from vehicle_sil_control.launcher import _MAX_FINDING_DETAIL_CHARS, _why  # noqa: E402
from vehicle_sil_control.serve import MAX_COMMAND_ID, MAX_COMMAND_LINE, _MAX_BAD_LINES, _MAX_STDERR_CHARS  # noqa: E402


class _FakeStdout:
    """Thread-safe line queue mocking subprocess stdout."""

    def __init__(self, *, normalize_result: bool = True) -> None:
        self._cond = threading.Condition()
        self._lines: collections.deque[bytes] = collections.deque()
        self._closed = False
        self._normalize_result = normalize_result
        self._started_by_run: dict[str, list[str]] = {}

    def push_event(self, payload: dict, *, raw: bool = False) -> None:
        if not raw and self._normalize_result:
            etype = payload.get("event")
            run_id = payload.get("run")
            if etype == "participant" and payload.get("state") == "started" and isinstance(run_id, str):
                name = payload.get("name")
                if isinstance(name, str) and name:
                    names = self._started_by_run.setdefault(run_id, [])
                    if name not in names:
                        names.append(name)
            elif etype == "result" and isinstance(run_id, str) and isinstance(payload.get("result"), dict):
                res = dict(payload["result"])
                status = res.get("result")
                if "participants" not in res:
                    started = self._started_by_run.pop(run_id, [])
                    res["participants"] = [
                        {
                            "name": name,
                            "enabled": True,
                            "manual": False,
                            "ended": "exited",
                            "exit_code": 0,
                            "signal": None,
                            "left_processes": False,
                        }
                        for name in started
                    ]
                if "simulation" not in res and "end" not in res:
                    if status in ("check_failed", "usage", "unreadable"):
                        res["simulation"] = None
                        res["end"] = None
                    elif status == "stopped":
                        res["simulation"] = "interrupted"
                        res["end"] = "stopped"
                    elif status == "interrupted":
                        res["simulation"] = "interrupted"
                        res["end"] = "interrupted"
                    elif status == "failed":
                        res["simulation"] = "aborted"
                        res["end"] = "failed"
                    else:
                        res["simulation"] = "reached_stop_at"
                        res["end"] = "completed"
                payload = {**payload, "result": res}
        self.push_raw((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"))

    def push_raw(self, raw: bytes) -> None:
        with self._cond:
            if not self._closed:
                self._lines.append(raw)
                self._cond.notify_all()

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()

    def __iter__(self):
        return self

    def __next__(self) -> bytes:
        with self._cond:
            while not self._lines and not self._closed:
                self._cond.wait()
            if self._lines:
                return self._lines.popleft()
            raise StopIteration


class _FakeStdin:
    """Line-buffered stdin mock calling `on_line` on newline and `on_eof` on close."""

    def __init__(self, on_line, on_eof) -> None:
        self._on_line = on_line
        self._on_eof = on_eof
        self._buf = bytearray()
        self.closed = False
        self.raw_lines: list[bytes] = []
        self.commands: list[dict] = []

    def write(self, data: bytes) -> int:
        if self.closed:
            raise ValueError("I/O operation on closed file")
        self._buf.extend(data)
        while b"\n" in self._buf:
            idx = self._buf.index(b"\n")
            line = bytes(self._buf[:idx])
            del self._buf[: idx + 1]
            self.raw_lines.append(line)
            cmd = json.loads(line.decode("ascii"))
            self.commands.append(cmd)
            self._on_line(cmd)
        return len(data)

    def flush(self) -> None:
        if self.closed:
            raise ValueError("I/O operation on closed file")

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self._on_eof()


class _FakeProcess:
    """Mock Popen process speaking Events v4 NDJSON."""

    def __init__(self, command: list[str], handler=None, *, auto_hello: bool = True,
                 stderr_pipe: bool = False, on_eof=None) -> None:
        self.command = list(command)
        self.pid = 42424
        self.returncode: int | None = None
        self._done = threading.Event()
        self.stdout = _FakeStdout()
        self.stderr = _FakeStdout() if stderr_pipe else None
        self._handler = handler
        self._on_eof = on_eof
        self.stdin = _FakeStdin(self._handle_line, self._handle_eof)
        if auto_hello:
            self.stdout.push_event({
                "event": "hello",
                "seq": 0,
                "t_ms": 0,
                "vehicle_sil_events": 4,
                "vehicle_sil": __version__,
                "pid": self.pid,
                "file": command[-1],
                "arguments": [],
                "launcher": "0123456789abcdef",
            })
            self.stdout.push_event({
                "event": "status",
                "seq": 1,
                "t_ms": 1,
                "id": None,
                "instance": "0123456789abcdef",
                "status_rev": 0,
                "launcher_state": "unprepared",
            })

    def _handle_line(self, cmd: dict) -> None:
        if self._handler is not None:
            self._handler(self, cmd)

    def _handle_eof(self) -> None:
        if self._on_eof is not None:
            self._on_eof(self)
        elif self.returncode is None:
            self.finish(0)

    def finish(self, code: int = 0) -> None:
        self.returncode = code
        self.stdout.close()
        if self.stderr is not None:
            self.stderr.close()
        self._done.set()

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        if not self._done.wait(timeout):
            raise subprocess.TimeoutExpired(self.command, timeout or 0)
        assert self.returncode is not None
        return self.returncode

    def kill(self) -> None:
        self.finish(-9)


class ServeUnitTest(unittest.TestCase):
    def test_stdlib_only_import_without_site_packages(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        code = (
            "import sys, vehicle_sil_control as c, vehicle_sil_control.launcher, vehicle_sil_control.serve, "
            "vehicle_sil_control.timeline, vehicle_sil_control.sim_time, vehicle_sil_control.check, "
            "vehicle_sil_control.__main__; "
            "from vehicle_sil_control import Serve, RunHandle, ServeError, Launch, LaunchError, control_address, "
            "Timeline, TimelineError, decode_j1939_id, diff_timelines, "
            "SimTime, ms, ns, s, check_config, CheckResult; "
            "assert {'Serve', 'RunHandle', 'ServeError', 'Launch', 'LaunchError', 'control_address', "
            "'Timeline', 'TimelineError', 'decode_j1939_id', 'diff_timelines', "
            "'SimTime', 'ms', 'ns', 's', 'check_config', 'CheckResult'} <= set(c.__all__); "
            "assert issubclass(ServeError, LaunchError); "
            "assert issubclass(TimelineError, ValueError); "
            "assert not issubclass(SimTime, int); "
            "assert ms(500) == s(0.5) == ns(500_000_000); "
            "assert dir(c) == sorted(dir(c)) and 'Control' in dir(c); "
            "assert 'grpc' not in sys.modules; "
            "assert 'vehicle_sil_control.client' not in sys.modules"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_ast_isolation_and_launch_compatibility(self) -> None:
        import vehicle_sil_control as pkg

        self.assertTrue({
            "Launch", "LaunchError", "control_address",
            "Serve", "RunHandle", "ServeError",
            "Timeline", "TimelineError", "decode_j1939_id", "diff_timelines",
            "SimTime", "ms", "ns", "s",
            "check_config", "CheckResult",
            "Sample", "StepUntilResult", "WriteError",
        } <= set(pkg.__all__))
        self.assertTrue(issubclass(ServeError, LaunchError))

        for mod_name in ("launcher.py", "serve.py", "timeline.py", "sim_time.py", "check.py", "__main__.py"):
            tree = ast.parse((_PYTHON_DIR / "vehicle_sil_control" / mod_name).read_text(encoding="utf-8"))
            for node in tree.body:
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertNotIn("grpc", alias.name)
                        self.assertFalse(alias.name.startswith("tests"))
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    self.assertNotIn("grpc", mod)
                    self.assertNotEqual(mod, "client")
                    self.assertNotEqual(mod, "_stubs")
                    self.assertFalse(mod.startswith("tests"))

        support_path = _REPO_ROOT / "tests" / "serve" / "serve_support.py"
        support_tree = ast.parse(support_path.read_text(encoding="utf-8"))
        imports_control = False
        for node in ast.walk(support_tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn("grpc", alias.name)
                    if alias.name.startswith("vehicle_sil_control"):
                        imports_control = True
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                self.assertNotIn("grpc", mod)
                if mod.startswith("vehicle_sil_control"):
                    imports_control = True
        self.assertTrue(imports_control)

    def test_sys_modules_poisoned_lifecycle(self) -> None:
        seq = [2]

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "prepare":
                proc.stdout.push_event({
                    "event": "prepare",
                    "seq": next_seq(),
                    "t_ms": 2,
                    "id": cmd["id"],
                    "accepted": True,
                    "reason": None,
                    "message": None,
                    "status": {"launcher_state": "ready", "eligibility": {"eligible": True}},
                    "metadata": {"participants": ["Engine"], "networks": ["CAN1"], "variants": [], "file_sha256": "abc"},
                    "findings": [],
                })
            elif name == "status":
                proc.stdout.push_event({
                    "event": "status",
                    "seq": next_seq(),
                    "t_ms": 3,
                    "id": cmd["id"],
                    "launcher_state": "ready",
                })
            elif name == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 4, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({"event": "phase", "seq": next_seq(), "t_ms": 5, "run": run_id, "phase": "running"})
            elif name == "stop":
                run_id = cmd["run"]
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 6,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready", "active_run_id": None, "last_run_id": run_id},
                    "result": {"result": "stopped"},
                })

        poisoned = {
            "grpc": None,
            "vehicle_sil_control.client": None,
            "vehicle_sil_control._stubs": None,
        }
        with mock.patch.dict(sys.modules, poisoned), \
             mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/vehicle_sil_launch", "sim.yaml", control=True) as runner:
                self.assertEqual(runner.instance, "0123456789abcdef")
                prep = runner.prepare()
                self.assertTrue(prep["accepted"])
                st = runner.status()
                self.assertEqual(st["launcher_state"], "ready")
                run = runner.start(start_paused=True)
                self.assertEqual(run.id, "0123456789abcdef-1")
                run.stop(force=False)
                res = run.wait()
                self.assertEqual(res["result"], "stopped")
                self.assertFalse(run.launcher_ends)
            self.assertEqual(runner.returncode, 0)

    def test_constructor_flags_and_validation(self) -> None:
        with self.assertRaises(ValueError):
            Serve("/fake/launch", "sim.yaml", address="127.0.0.1:9000")
        with self.assertRaises(ValueError):
            Serve("/fake/launch", "sim.yaml", credentials="creds.txt")
        with self.assertRaises(TypeError):
            Serve("/fake/launch", "sim.yaml", arguments="--bad")
        with self.assertRaises(TypeError):
            Serve("/fake/launch", "sim.yaml", timeout_ms=True)

        seen_cmd: list[str] = []
        seen_cwd: list[str | None] = []

        def fake_popen(cmd, **kw):
            seen_cmd.extend(cmd)
            seen_cwd.append(kw.get("cwd"))
            return _FakeProcess(cmd)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen):
            with Serve(
                pathlib.Path("/fake/launch"),
                pathlib.Path("sim.yaml"),
                control=True,
                address="127.0.0.1:8510",
                credentials=pathlib.Path("c.txt"),
                tls_cert="cert.pem",
                tls_key="key.pem",
                audit_log="audit.log",
                log_dir="logs",
                timeout_ms=5000,
                describe_timeout_ms=1000,
                participant_start_timeout_ms=2000,
                participant_stop_timeout_ms=3000,
                events_stall_ms=4000,
                arguments=("--extra",),
                cwd=pathlib.Path("/work"),
            ) as runner:
                self.assertEqual(runner.pid, 42424)
                self.assertEqual(runner.hello["launcher"], "0123456789abcdef")

        self.assertEqual(seen_cwd, ["/work"])
        self.assertEqual(
            seen_cmd,
            [
                "/fake/launch",
                "serve",
                "--control",
                "127.0.0.1:8510",
                "--control-credentials",
                "c.txt",
                "--control-tls-cert",
                "cert.pem",
                "--control-tls-key",
                "key.pem",
                "--control-audit-log",
                "audit.log",
                "--log-dir",
                "logs",
                "--timeout-ms",
                "5000",
                "--describe-timeout-ms",
                "1000",
                "--participant-start-timeout-ms",
                "2000",
                "--participant-stop-timeout-ms",
                "3000",
                "--events-stall-ms",
                "4000",
                "--extra",
                "--",
                "sim.yaml",
            ],
        )

    def test_startup_fast_fail_trace_early_eof_and_timeout(self) -> None:
        def trace_popen(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False)
            proc.stdout.push_event({"event": "hello", "seq": 0, "t_ms": 0, "vehicle_sil_events": 4, "launcher": "0123456789abcdef"})
            proc.stdout.push_event({
                "event": "result",
                "seq": 1,
                "t_ms": 1,
                "launcher_ends": True,
                "result": {
                    "result": "usage",
                    "findings": [{"severity": "error", "code": "trace-enabled", "message": "serve does not run with VEHICLE_SIL_TRACE set"}],
                },
            })
            proc.finish(4)
            return proc

        t0 = time.monotonic()
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=trace_popen):
            with self.assertRaises(ServeError) as ctx:
                Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(30.0))
        self.assertLess(time.monotonic() - t0, scaled(2.0))
        self.assertEqual(ctx.exception.reason, "trace-enabled")
        self.assertIn("VEHICLE_SIL_TRACE", str(ctx.exception))

        def crash_popen(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False, stderr_pipe=True)
            assert proc.stderr is not None
            proc.stderr.push_raw(b"fatal startup failure\n")
            proc.finish(3)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=crash_popen):
            with self.assertRaises(ServeError) as ctx2:
                Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE, startup_timeout=30.0)
        self.assertIn("exit code 3", str(ctx2.exception))
        self.assertIn("fatal startup failure", str(ctx2.exception))

        def stall_popen(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False)
            proc.stdout.push_event({"event": "hello", "seq": 0, "t_ms": 0, "vehicle_sil_events": 3, "launcher": "0123456789abcdef"})
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=stall_popen):
            with self.assertRaises(ServeError) as ctx3:
                Serve("/fake/launch", "sim.yaml", startup_timeout=0.05)
        self.assertIn("did not become ready", str(ctx3.exception))

    def test_prepare_and_status_replies_and_refusal(self) -> None:
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "prepare":
                if cmd.get("variant") == "refuse":
                    proc.stdout.push_event({
                        "event": "command",
                        "seq": 10,
                        "t_ms": 2,
                        "command": "prepare",
                        "source": "stdin",
                        "accepted": False,
                        "reason": "invalid-argument",
                        "message": "bad prepare",
                        "id": cmd["id"],
                        "asked_run": None,
                    })
                else:
                    proc.stdout.push_event({
                        "event": "prepare",
                        "seq": 10,
                        "t_ms": 2,
                        "id": cmd["id"],
                        "accepted": cmd.get("variant") != "busy",
                        "reason": "busy" if cmd.get("variant") == "busy" else None,
                        "message": "busy" if cmd.get("variant") == "busy" else None,
                        "status": {"launcher_state": "ready"},
                        "metadata": None,
                        "findings": [],
                    })
            elif cmd["command"] == "status":
                proc.stdout.push_event({"event": "status", "seq": 11, "t_ms": 3, "id": cmd["id"], "launcher_state": "idle"})

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                p1 = runner.prepare(variant="v1", disable=["D"], enable=["E"], manual=["M"])
                self.assertTrue(p1["accepted"])
                p2 = runner.prepare(variant="busy")
                self.assertFalse(p2["accepted"])
                self.assertEqual(p2["reason"], "busy")
                st = runner.status()
                self.assertEqual(st["launcher_state"], "idle")
                with self.assertRaises(ServeError) as ctx:
                    runner.prepare(variant="refuse")
                self.assertEqual(ctx.exception.reason, "invalid-argument")

                sent = [c for c in procs[0].stdin.commands if c["command"] == "prepare"]
                self.assertEqual(sent[0], {
                    "command": "prepare",
                    "id": 1,
                    "variant": "v1",
                    "disable": ["D"],
                    "enable": ["E"],
                    "manual": ["M"],
                })

    def test_start_inline_intent_and_oversized_fallback_cleanup(self) -> None:
        procs: list[_FakeProcess] = []
        captured_files: list[dict] = []
        seen_paths: list[str] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                if "request" in cmd:
                    p = pathlib.Path(cmd["request"])
                    seen_paths.append(str(p))
                    captured_files.append(json.loads(p.read_text(encoding="utf-8")))
                if cmd.get("intent", {}).get("variant") == "refuse" or (
                    captured_files and captured_files[-1].get("variant") == "refuse"
                ):
                    proc.stdout.push_event({
                        "event": "command",
                        "seq": 20,
                        "t_ms": 2,
                        "command": "run",
                        "source": "stdin",
                        "accepted": False,
                        "reason": "busy",
                        "message": "a run is under way",
                        "id": cmd["id"],
                        "asked_run": None,
                    })
                    return
                if cmd.get("intent", {}).get("variant") == "timeout" or (
                    captured_files and captured_files[-1].get("variant") == "timeout"
                ):
                    return
                run_id = f"0123456789abcdef-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": 20, "t_ms": 2, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 21,
                    "t_ms": 3,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "passed"},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with self.assertRaises(ValueError):
                    runner.start(request="req.json", start_paused=True)
                with self.assertRaises(ValueError):
                    runner.start(intent={"start_paused": True}, variant="v1")

                # Small inline kwargs -> sent inline.
                r1 = runner.start(scenario="s.yaml", start_paused=True, params={"k": 1}, stop_at_ms=200)
                self.assertEqual(r1.wait()["result"], "passed")
                self.assertIn("intent", procs[0].stdin.commands[0])
                self.assertEqual(procs[0].stdin.commands[0]["intent"]["scenario"], "s.yaml")

                # Oversized inline intent -> temp file "request" fallback, cleaned immediately after run_start.
                big = "x" * (MAX_COMMAND_LINE + 4096)
                r2 = runner.start(scenario="s.yaml", params={"pad": big}, stop_at_ms=200)
                self.assertEqual(r2.wait()["result"], "passed")
                self.assertIn("request", procs[0].stdin.commands[1])
                self.assertLessEqual(len(procs[0].stdin.raw_lines[1]), MAX_COMMAND_LINE)
                self.assertEqual(captured_files[0]["vehicle_sil_run_request"], 1)
                self.assertEqual(captured_files[0]["params"]["pad"], big)
                self.assertFalse(pathlib.Path(seen_paths[0]).exists())

                # Oversized intent refused -> temp file still cleaned immediately.
                with self.assertRaises(ServeError) as refused:
                    runner.start(intent={"variant": "refuse", "scenario": "s.yaml", "params": {"pad": big}})
                self.assertEqual(refused.exception.reason, "busy")
                self.assertFalse(pathlib.Path(seen_paths[1]).exists())

                # Oversized intent times out -> temp file kept until Serve.close().
                with self.assertRaises(ServeError):
                    runner.start(intent={"variant": "timeout", "scenario": "s.yaml", "params": {"pad": big}}, timeout=0.05)
                self.assertTrue(pathlib.Path(seen_paths[2]).exists())
            self.assertFalse(pathlib.Path(seen_paths[2]).exists())

    def test_stop_modes_early_exit_and_exception_propagation(self) -> None:
        procs: list[_FakeProcess] = []
        run_counter = [0]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_counter[0] += 1
                run_id = f"0123456789abcdef-{run_counter[0]}"
                proc.stdout.push_event({"event": "run_start", "seq": 30, "t_ms": 2, "run": run_id, "id": cmd["id"]})
            elif cmd["command"] == "stop":
                run_id = cmd["run"]
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 31,
                    "t_ms": 3,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r1 = runner.start()
                self.assertEqual(r1.stop()["result"], "stopped")
                self.assertEqual(r1.wait()["result"], "stopped")
                self.assertEqual(r1.stop(force=True)["result"], "stopped")  # no-op after result
                with self.assertRaises(TypeError):
                    r1.stop(force="yes")  # type: ignore[arg-type]

                with runner.start() as r2:
                    self.assertEqual(r2.stop(force=True)["result"], "stopped")
                    r2.wait()

                # Early normal exit sends graceful stop(force=False) and keeps Serve alive.
                with runner.start() as r3:
                    pass
                assert r3.result is not None
                self.assertEqual(r3.result["result"], "stopped")
                self.assertIsNone(runner.returncode)

                # Exception inside `with` still sends graceful stop and propagates original exception.
                with self.assertRaises(RuntimeError):
                    with runner.start() as r4:
                        raise RuntimeError("user body error")
                assert r4.result is not None
                self.assertEqual(r4.result["result"], "stopped")

                stop_cmds = [c for c in procs[0].stdin.commands if c["command"] == "stop"]
                self.assertEqual(
                    [{k: v for k, v in c.items() if k != "id"} for c in stop_cmds],
                    [
                        {"command": "stop", "run": "0123456789abcdef-1"},
                        {"command": "stop", "run": "0123456789abcdef-2", "force": True},
                        {"command": "stop", "run": "0123456789abcdef-3", "force": False},
                        {"command": "stop", "run": "0123456789abcdef-4", "force": False},
                    ],
                )
                stop_ids = [c["id"] for c in stop_cmds]
                self.assertEqual(stop_ids, sorted(stop_ids))
                self.assertEqual(len(set(stop_ids)), len(stop_ids))

    def test_run_control_lazy_import_and_run_id_binding(self) -> None:
        calls: list[tuple[tuple, dict]] = []

        prep_calls: list[dict] = []

        class _FakeControl:
            def __init__(self, address: str, **kwargs) -> None:
                calls.append(((address,), kwargs))
                self.closed = False

            def _prepare_startup(self, **kwargs) -> None:
                prep_calls.append(kwargs)

            def close(self) -> None:
                self.closed = True

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = f"0123456789abcdef-{cmd['id']}"
                proc.stdout.push_event({
                    "event": "run_start",
                    "seq": 40,
                    "t_ms": 2,
                    "run": run_id,
                    "id": cmd["id"],
                    "start_paused": False,
                })
                if cmd["id"] == 1:
                    proc.stdout.push_event({
                        "event": "control_server",
                        "seq": 41,
                        "t_ms": 3,
                        "run": run_id,
                        "address": "127.0.0.1:45678",
                    })
                else:
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 42,
                        "t_ms": 4,
                        "run": run_id,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {"result": "passed"},
                    })
            elif cmd["command"] == "stop":
                run_id = cmd["run"]
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 44,
                    "t_ms": 6,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}), \
             mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as r1:
                    ctrl = r1.control(token="secret", timeout=5.0)
                    self.assertIsInstance(ctrl, _FakeControl)
                    self.assertEqual(calls, [(("127.0.0.1:45678",), {"run": r1.id, "token": "secret", "timeout": 5.0})])
                    self.assertEqual(len(prep_calls), 1)
                    self.assertFalse(prep_calls[0]["require_initial_hold"])
                    with self.assertRaises(TypeError):
                        r1.control(run="other")

                # Run 2 has no control_server event; must not pick up Run 1's address.
                with runner.start() as r2:
                    r2.wait()
                    with self.assertRaises(ServeError):
                        _ = r2.address

    def test_command_id_monotonic_exhaustion_send_and_bad_lines(self) -> None:
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                proc.stdout.push_raw(b"{not-json\n")
                proc.stdout.push_event({"event": "status", "seq": 50, "t_ms": 1, "id": cmd["id"], "launcher_state": "idle"})
            elif cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": 51, "t_ms": 2, "run": run_id, "id": cmd["id"]})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 52,
                    "t_ms": 3,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        # 1. Reaching MAX_COMMAND_ID never wraps around to 1; subsequent sends are refused before writing.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                runner._next_id = MAX_COMMAND_ID
                st1 = runner.status()
                self.assertEqual(st1["id"], MAX_COMMAND_ID)
                sent_before = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as exhausted:
                    runner.status()
                self.assertEqual(exhausted.exception.reason, "invalid-command")
                with self.assertRaises(ServeError) as reuse_max:
                    runner.status(id=MAX_COMMAND_ID)
                self.assertEqual(reuse_max.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_before)
                self.assertEqual(runner.bad_lines, [b"{not-json\n"])

        # 2. RunHandle.send validation and bad_lines recording on a normal Serve instance.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                st = runner.status()
                self.assertEqual(st["id"], 1)
                self.assertEqual(runner.bad_lines, [b"{not-json\n"])
                with runner.start() as run:
                    run.send({"command": "pause"})
                    with self.assertRaises(ValueError):
                        run.send({"command": "pause", "run": "wrong"})
                    with self.assertRaises(ServeError) as too_big:
                        run.send({"command": "pause", "pad": "x" * MAX_COMMAND_LINE})
                    self.assertEqual(too_big.exception.reason, "invalid-command")
                    with self.assertRaises(ServeError) as bad_id:
                        run.send({"command": "pause", "id": 1})
                    self.assertEqual(bad_id.exception.reason, "invalid-command")
                self.assertEqual(procs[1].stdin.commands[2], {"command": "pause", "run": run.id})

    def test_removed_stream_history_api_and_run_handle_gc(self) -> None:
        with self.assertRaises(TypeError):
            Serve("/fake/launch", "sim.yaml", keep_log_skeleton=True)  # type: ignore[call-arg]
        with self.assertRaises(TypeError):
            Serve("/fake/launch", "sim.yaml", on_event="not-callable")  # type: ignore[arg-type]

        seq = [2]
        procs: list[_FakeProcess] = []

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = f"0123456789abcdef-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 2, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({"event": "phase", "seq": next_seq(), "t_ms": 3, "run": run_id, "phase": "running"})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 4,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready", "last_run_id": run_id},
                    "result": {"result": "passed", "payload": "x" * 4096},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                for removed in ("events", "snapshot", "window", "wait_for", "wait_event", "ready"):
                    self.assertFalse(hasattr(runner, removed), f"Serve should not expose {removed}")

                refs: list[weakref.ref[RunHandle]] = []
                for _ in range(5):
                    run = runner.start()
                    refs.append(weakref.ref(run))
                    res = run.wait()
                    self.assertEqual(res["result"], "passed")
                    self.assertIsNone(runner._active_run)
                    del run
                    gc.collect()
                    self.assertIsNone(refs[-1]())

                # No further events arrive while Serve is idle; all completed handles stay collected.
                self.assertTrue(all(ref() is None for ref in refs))

        # EOF without a result event also releases _active_run so the handle can be GC'd.
        def crash_mid_run_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 2, "run": "0123456789abcdef-1", "id": cmd["id"]})
                proc.finish(1)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, crash_mid_run_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                ref = weakref.ref(run)
                with self.assertRaises(ServeError):
                    run.wait()
                self.assertIsNone(runner._active_run)
                del run
                gc.collect()
                self.assertIsNone(ref())

    def test_rapid_run_start_result_and_immediate_eof_race_free(self) -> None:
        # Simulate once=True or ultra-fast run where run_start, result, and EOF arrive before start() waits.
        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({"event": "phase", "seq": 3, "t_ms": 3, "run": run_id, "phase": "running"})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 4,
                    "t_ms": 4,
                    "run": run_id,
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended", "last_run_id": run_id},
                    "result": {"result": "passed"},
                })
                proc.finish(0)
                # Give the reader thread a chance to consume all events and EOF before start() enters wait().
                time.sleep(0.02)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml", once=True) as runner:
                run = runner.start()
                ref = weakref.ref(run)
                self.assertEqual(run.id, "0123456789abcdef-1")
                self.assertEqual(run.wait()["result"], "passed")
                self.assertTrue(run.launcher_ends)
                self.assertEqual([e["event"] for e in run.events], ["run_start", "phase", "result"])
                self.assertIsNone(runner._active_run)
                self.assertEqual(runner._pending, {})
                del run
                gc.collect()
                self.assertIsNone(ref())

    def test_on_event_order_happens_before_logs_isolation_lockfree_and_exceptions(self) -> None:
        seq = [2]

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "prepare":
                proc.stdout.push_event({
                    "event": "prepare",
                    "seq": next_seq(),
                    "t_ms": 2,
                    "id": cmd["id"],
                    "accepted": True,
                    "status": {"launcher_state": "ready"},
                    "findings": [],
                })
            elif cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 3, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({"event": "log", "seq": next_seq(), "t_ms": 4, "run": run_id, "text": "hello log"})
                proc.stdout.push_event({"event": "heartbeat", "seq": next_seq(), "t_ms": 5})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 6,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready", "last_run_id": run_id},
                    "result": {"result": "passed"},
                })

        seen: list[tuple[str, int]] = []
        hook_calls: list[tuple[type, BaseException]] = []
        in_callback = threading.Event()
        release_callback = threading.Event()

        def on_event(ev: dict) -> None:
            etype = ev.get("event")
            seen.append((etype, ev.get("seq")))
            # Mutate the delivered shallow copy aggressively; Serve and RunHandle must not be affected.
            ev["event"] = "corrupted"
            ev["run"] = "wrong-run"
            ev.clear()
            if etype == "log":
                in_callback.set()
                release_callback.wait(timeout=scaled(5.0))
                raise RuntimeError("callback failure on log")

        def fake_excepthook(exc_type, exc_val, exc_tb) -> None:
            hook_calls.append((exc_type, exc_val))

        with mock.patch.object(sys, "excepthook", side_effect=fake_excepthook), \
             mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml", keep_logs=False, on_event=on_event) as runner:
                # Happens-before: hello and initial status are already delivered before __init__ returns.
                self.assertEqual([e for e, _ in seen[:2]], ["hello", "status"])
                self.assertEqual(runner.instance, "0123456789abcdef")

                prep = runner.prepare()
                self.assertTrue(prep["accepted"])
                self.assertIn("prepare", [e for e, _ in seen])

                run = runner.start()
                # Verify on_event runs outside self._changed: while on_event is paused inside "log",
                # reading runner.latest_status / runner.bad_lines from the main thread must not deadlock.
                self.assertTrue(in_callback.wait(timeout=scaled(5.0)))
                self.assertIsNotNone(runner.latest_status)
                self.assertEqual(runner.bad_lines, [])
                release_callback.set()

                res = run.wait()
                self.assertEqual(res["result"], "passed")
                # Happens-before: result was already delivered to on_event before run.wait() returned.
                self.assertEqual(
                    [e for e, _ in seen],
                    ["hello", "status", "prepare", "run_start", "log", "heartbeat", "result"],
                )
                self.assertEqual([s for _, s in seen], [0, 1, 2, 3, 4, 5, 6])
                # keep_logs=False suppresses "log" from RunHandle.events, not from on_event.
                self.assertEqual([e["event"] for e in run.events], ["run_start", "result"])
                self.assertEqual(run.start_event["event"], "run_start")

        self.assertEqual(len(hook_calls), 1)
        self.assertIs(hook_calls[0][0], RuntimeError)
        self.assertEqual(str(hook_calls[0][1]), "callback failure on log")

    def test_pending_non_leak_unmatched_replies_duplicate_id_and_wait_hello(self) -> None:
        from vehicle_sil_control.protocol import REASON_REPLY_TIMEOUT_UNKNOWN

        procs: list[_FakeProcess] = []
        block_status = threading.Event()
        cmd_577_written = threading.Event()

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status" and cmd["id"] == 500:
                return  # timeout; delayed reply pushed later
            if cmd["command"] == "status" and cmd["id"] == 577:
                cmd_577_written.set()
                return  # held open to test duplicate in-flight id

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                # 1. Timeout cleans up _pending, reports reply-timeout-unknown with command_id,
                #    and a late reply does not repopulate _pending or satisfy later commands.
                with self.assertRaises(ServeError) as to_500:
                    runner.status(timeout=0.05, id=500)
                self.assertEqual(to_500.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertEqual(to_500.exception.command_id, 500)
                self.assertIn("500", str(to_500.exception))
                self.assertEqual(runner._pending, {})

                # Reusing 500 or passing smaller 77 is refused before sending.
                sent_before = len(procs[0].stdin.commands)
                for bad_id in (500, 77):
                    with self.assertRaises(ServeError) as non_mono:
                        runner.status(timeout=1.0, id=bad_id)
                    self.assertEqual(non_mono.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_before)

                procs[0].stdout.push_event({"event": "status", "seq": 10, "t_ms": 2, "id": 500, "launcher_state": "idle"})

                # 2. Unmatched replies from raw stdin commands do not leak into _pending.
                procs[0].stdout.push_event({"event": "prepare", "seq": 11, "t_ms": 3, "id": 901, "accepted": True})
                procs[0].stdout.push_event({
                    "event": "command",
                    "seq": 12,
                    "t_ms": 4,
                    "command": "run",
                    "accepted": False,
                    "reason": "busy",
                    "id": 902,
                })
                procs[0].stdout.push_event({"event": "status", "seq": 13, "t_ms": 5, "id": 903, "launcher_state": "ready"})

                # 3. Duplicate in-flight explicit id raises without disturbing the original waiter.
                first_result: list[dict] = []

                def first_call() -> None:
                    block_status.set()
                    first_result.append(runner.status(timeout=5.0, id=577))

                t = threading.Thread(target=first_call)
                t.start()
                self.assertTrue(block_status.wait(timeout=scaled(2.0)))
                self.assertTrue(cmd_577_written.wait(timeout=scaled(2.0)))
                self.assertIn(577, runner._pending)
                with self.assertRaises(ServeError) as dup:
                    runner.status(timeout=1.0, id=577)
                self.assertEqual(dup.exception.reason, "invalid-command")
                procs[0].stdout.push_event({"event": "status", "seq": 14, "t_ms": 6, "id": 577, "launcher_state": "ready"})
                t.join(timeout=scaled(5.0))
                self.assertFalse(t.is_alive())
                self.assertEqual(first_result[0]["id"], 577)
                self.assertEqual(runner._pending, {})

        # 4. _wait_hello() works with wait_ready=False and fails cleanly on EOF without hello.
        def delayed_hello(cmd, **kw):
            p = _FakeProcess(cmd, auto_hello=False)
            def push() -> None:
                time.sleep(0.02)
                p.stdout.push_event({"event": "hello", "seq": 0, "t_ms": 0, "vehicle_sil_events": 4, "launcher": "fedcba9876543210"})
            threading.Thread(target=push, daemon=True).start()
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=delayed_hello):
            with Serve("/fake/launch", "sim.yaml", wait_ready=False) as runner:
                self.assertEqual(runner.instance, "fedcba9876543210")
                self.assertEqual(runner.hello["launcher"], "fedcba9876543210")

        def no_hello_eof(cmd, **kw):
            p = _FakeProcess(cmd, auto_hello=False)
            p.finish(0)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=no_hello_eof):
            with Serve("/fake/launch", "sim.yaml", wait_ready=False) as runner:
                with self.assertRaises(ServeError):
                    _ = runner.hello

    def test_bad_lines_and_stderr_text_are_bounded(self) -> None:
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                proc.stdout.push_event({"event": "status", "seq": 999, "t_ms": 10, "id": cmd["id"], "launcher_state": "ready"})

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler, stderr_pipe=True)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as runner:
                assert procs[0].stderr is not None
                for i in range(_MAX_BAD_LINES + 20):
                    procs[0].stdout.push_raw(f"{{bad-{i}\n".encode("ascii"))
                procs[0].stdout.push_raw(b"123\n")
                procs[0].stdout.push_raw(b"[1, 2]\n")
                # Sync reader thread via status().
                runner.status()

                bad = runner.bad_lines
                self.assertEqual(len(bad), _MAX_BAD_LINES)
                self.assertEqual(bad[-2:], [b"123\n", b"[1, 2]\n"])
                # Mutating the returned copy must not affect internal storage.
                bad.clear()
                self.assertEqual(len(runner.bad_lines), _MAX_BAD_LINES)

                # Push > 64 KiB of stderr across many chunks (verifies multi-chunk tail trimming).
                multi_chunks: list[str] = []
                for i in range(100):
                    chunk = f"line-{i:04d}-" + ("a" * 1000) + "\n"
                    multi_chunks.append(chunk)
                    procs[0].stderr.push_raw(chunk.encode("ascii"))
                multi_full = "".join(multi_chunks)
                deadline = time.monotonic() + scaled(2.0)
                while not runner.stderr_text.endswith("line-0099-" + ("a" * 1000) + "\n") and time.monotonic() < deadline:
                    time.sleep(0.005)
                self.assertEqual(len(runner.stderr_text), _MAX_STDERR_CHARS)
                self.assertEqual(runner.stderr_text, multi_full[-_MAX_STDERR_CHARS:])

                # Then push a single line exceeding 64 KiB (verifies single-chunk cap).
                oversized = "Z" * (_MAX_STDERR_CHARS + 500) + "\n"
                procs[0].stderr.push_raw(oversized.encode("ascii"))

            self.assertEqual(len(runner.stderr_text), _MAX_STDERR_CHARS)
            self.assertEqual(runner.stderr_text, oversized[-_MAX_STDERR_CHARS:])

    def test_on_event_reentrancy_fails_fast_and_preserves_cleanup(self) -> None:
        procs: list[_FakeProcess] = []
        seq = [2]

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                if "request" in cmd:
                    # Leave oversized start pending so it times out and leaves a temp file to clean on close().
                    return
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 2, "run": run_id, "id": cmd["id"]})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 9,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready", "last_run_id": cmd["run"]},
                    "result": {"result": "stopped"},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        results: dict[str, object] = {}
        active_run_holder: list[RunHandle] = []
        run_ready = threading.Event()
        checked_phase = threading.Event()
        checked_after_cs = threading.Event()
        checked_close_event = threading.Event()

        class _ReentryServe(Serve):
            def __init__(self) -> None:
                super().__init__("/fake/launch", "sim.yaml", on_event=self._cb)

            def _cb(self, ev: dict) -> None:
                etype = ev.get("event")
                if etype == "hello":
                    for name, fn in (("hello", lambda: self.hello), ("instance", lambda: self.instance)):
                        try:
                            fn()
                            results[f"on_hello_{name}"] = "unexpected-ok"
                        except ServeError as exc:
                            results[f"on_hello_{name}"] = str(exc)
                elif etype == "status":
                    # After "hello" has been processed, reading hello/instance inside on_event succeeds.
                    results["on_status_instance"] = self.instance
                    results["on_status_hello"] = self.hello["launcher"]
                    for name, fn in (
                        ("prepare", lambda: self.prepare(timeout=5.0)),
                        ("status", lambda: self.status(timeout=5.0)),
                        ("start", lambda: self.start(timeout=5.0)),
                        ("wait", lambda: self.wait(timeout=5.0)),
                    ):
                        try:
                            fn()
                            results[f"on_status_{name}"] = "unexpected-ok"
                        except ServeError as exc:
                            results[f"on_status_{name}"] = str(exc)
                elif etype == "phase":
                    run_ready.wait(timeout=scaled(5.0))
                    run = active_run_holder[0]
                    for name, fn in (
                        ("address", lambda: run.address),
                        ("wait", lambda: run.wait(timeout=5.0)),
                        ("wait_for_event", lambda: run.wait_for_event("control_server", timeout=5.0)),
                    ):
                        try:
                            fn()
                            results[f"on_phase_{name}"] = "unexpected-ok"
                        except ServeError as exc:
                            results[f"on_phase_{name}"] = str(exc)
                    checked_phase.set()
                elif etype == "log":
                    # control_server has already been processed; run.address must succeed without blocking.
                    results["on_log_address"] = active_run_holder[0].address
                    checked_after_cs.set()
                elif etype == "heartbeat":
                    try:
                        self.close(timeout=5.0)
                        results["on_heartbeat_close"] = "unexpected-ok"
                    except ServeError as exc:
                        results["on_heartbeat_close"] = str(exc)
                    checked_close_event.set()

        t0 = time.monotonic()
        temp_paths: list[str] = []
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with _ReentryServe() as runner:
                # Create a timed-out oversized intent so a temp file is tracked in runner._temp_files.
                big = "x" * (MAX_COMMAND_LINE + 4096)
                with self.assertRaises(ServeError):
                    runner.start(scenario="s.yaml", params={"pad": big}, timeout=0.05)
                temp_paths = list(runner._temp_files)
                self.assertEqual(len(temp_paths), 1)
                self.assertTrue(pathlib.Path(temp_paths[0]).exists())

                # Trigger close() from inside on_event; must fail fast and NOT poison _closed.
                procs[0].stdout.push_event({"event": "heartbeat", "seq": next_seq(), "t_ms": 3})
                self.assertTrue(checked_close_event.wait(timeout=scaled(5.0)))
                self.assertFalse(runner._closed)

                # Start a real run and verify RunHandle fail-fast before control_server/result,
                # and immediate success for run.address once control_server has been processed.
                run = runner.start()
                active_run_holder.append(run)
                run_ready.set()
                procs[0].stdout.push_event({"event": "phase", "seq": next_seq(), "t_ms": 4, "run": run.id, "phase": "running"})
                self.assertTrue(checked_phase.wait(timeout=scaled(5.0)))
                procs[0].stdout.push_event({
                    "event": "control_server",
                    "seq": next_seq(),
                    "t_ms": 5,
                    "run": run.id,
                    "address": "127.0.0.1:41234",
                })
                procs[0].stdout.push_event({"event": "log", "seq": next_seq(), "t_ms": 6, "run": run.id, "text": "after cs"})
                self.assertTrue(checked_after_cs.wait(timeout=scaled(5.0)))
                run.stop()
                self.assertEqual(run.wait()["result"], "stopped")

            # Outer close() must still run and delete the temp file.
            self.assertTrue(runner._closed)
            self.assertFalse(pathlib.Path(temp_paths[0]).exists())

        self.assertLess(time.monotonic() - t0, scaled(2.0))
        for key in (
            "on_hello_hello",
            "on_hello_instance",
            "on_status_prepare",
            "on_status_status",
            "on_status_start",
            "on_status_wait",
            "on_phase_address",
            "on_phase_wait",
            "on_phase_wait_for_event",
            "on_heartbeat_close",
        ):
            self.assertIn("on_event", str(results.get(key)), f"{key}: {results.get(key)!r}")
        self.assertEqual(results["on_status_instance"], "0123456789abcdef")
        self.assertEqual(results["on_status_hello"], "0123456789abcdef")
        self.assertEqual(results["on_log_address"], "127.0.0.1:41234")

    def test_latest_status_schema_consistent_across_status_prepare_and_result(self) -> None:
        seq = [2]

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "prepare":
                proc.stdout.push_event({
                    "event": "prepare",
                    "seq": next_seq(),
                    "t_ms": 2,
                    "id": cmd["id"],
                    "accepted": True,
                    "status": {"instance": "0123456789abcdef", "status_rev": 1, "launcher_state": "ready"},
                    "findings": [],
                })
            elif cmd["command"] == "status":
                proc.stdout.push_event({
                    "event": "status",
                    "seq": next_seq(),
                    "t_ms": 3,
                    "id": cmd["id"],
                    "instance": "0123456789abcdef",
                    "status_rev": 2,
                    "launcher_state": "ready",
                    "active_run_id": None,
                })
            elif cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 4, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 5,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {
                        "instance": "0123456789abcdef",
                        "status_rev": 3,
                        "launcher_state": "ready",
                        "last_run_id": run_id,
                    },
                    "result": {"result": "passed"},
                })

        envelope_keys = {"event", "seq", "t_ms", "id"}
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                st_init = runner.latest_status
                self.assertIsNotNone(st_init)
                assert st_init is not None
                self.assertEqual(st_init["launcher_state"], "unprepared")
                self.assertEqual(st_init["status_rev"], 0)
                self.assertTrue(envelope_keys.isdisjoint(st_init.keys()))

                runner.prepare()
                st_prep = runner.latest_status
                assert st_prep is not None
                self.assertEqual(st_prep["launcher_state"], "ready")
                self.assertEqual(st_prep["status_rev"], 1)
                self.assertTrue(envelope_keys.isdisjoint(st_prep.keys()))

                ev_status = runner.status()
                self.assertEqual(ev_status["event"], "status")
                self.assertIn("seq", ev_status)
                st_query = runner.latest_status
                assert st_query is not None
                self.assertEqual(st_query["status_rev"], 2)
                self.assertTrue(envelope_keys.isdisjoint(st_query.keys()))

                run = runner.start()
                run.wait()
                st_done = runner.latest_status
                assert st_done is not None
                self.assertEqual(st_done["status_rev"], 3)
                self.assertEqual(st_done["last_run_id"], "0123456789abcdef-1")
                self.assertTrue(envelope_keys.isdisjoint(st_done.keys()))

    def test_why_includes_finding_detail_with_cap(self) -> None:
        short_detail = "the end of its standard error:\nmissing libfoo.so.1"
        ev = {
            "event": "result",
            "result": {
                "result": "failed",
                "findings": [],
                "check": {
                    "findings": [
                        {"severity": "warning", "message": "ignored warning", "detail": "ignored detail"},
                        {"severity": "error", "message": "describe failed", "detail": short_detail},
                        {"severity": "error", "message": "second error", "detail": None},
                        {"severity": "error", "message": "blank detail", "detail": "   \n  "},
                    ],
                },
            },
        }
        why = _why(ev)
        self.assertIn("describe failed", why)
        self.assertIn("missing libfoo.so.1", why)
        self.assertIn("second error", why)
        self.assertIn("blank detail", why)
        self.assertNotIn("ignored warning", why)
        self.assertNotIn("ignored detail", why)
        self.assertNotIn("second error (", why)
        self.assertNotIn("blank detail (", why)

        with self.assertRaises(LaunchError) as ctx:
            control_address([ev])
        self.assertIn("missing libfoo.so.1", str(ctx.exception))

        # Long detail keeps both leading context (head) and final error line (tail), bounded.
        head_marker = "the end of its standard error:\nTraceback (most recent call last):"
        tail_marker = "ModuleNotFoundError: No module named 'missing_dep'"
        long_detail = f"{head_marker}\n" + ("middle line\n" * 60) + tail_marker
        self.assertGreater(len(long_detail), _MAX_FINDING_DETAIL_CHARS)
        long_ev = {
            "event": "result",
            "result": {
                "result": "failed",
                "findings": [{"severity": "error", "message": "boom", "detail": long_detail}],
            },
        }
        long_why = _why(long_ev)
        self.assertIn(head_marker, long_why)
        self.assertIn(" ... ", long_why)
        self.assertIn(tail_marker, long_why)
        self.assertLess(len(long_why), _MAX_FINDING_DETAIL_CHARS + 64)

    def test_abnormal_exit_includes_command_returncode_and_stderr_tail(self) -> None:
        # 1. Serve startup crash includes command, exit code, and stderr tail.
        def crash_startup(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False, stderr_pipe=True)
            assert proc.stderr is not None
            proc.stderr.push_raw(b"startup boom on stderr\n")
            proc.finish(7)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=crash_startup):
            with self.assertRaises(ServeError) as ctx:
                Serve("/fake/launch", "sim.yaml", control=True, stderr=subprocess.PIPE, startup_timeout=5.0)
        msg = str(ctx.exception)
        self.assertIn("exit code 7", msg)
        self.assertIn("/fake/launch serve --control 0 -- sim.yaml", msg)
        self.assertIn("startup boom on stderr", msg)

        # 2. Serve mid-run crash includes command, exit code, and stderr tail in RunHandle.wait() and wait_for_event().
        def crash_mid_run(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 2, "run": "0123456789abcdef-1", "id": cmd["id"]})
                assert proc.stderr is not None
                proc.stderr.push_raw(b"mid-run segfault detail\n")
                proc.finish(139)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, crash_mid_run, stderr_pipe=True)):
            with Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as runner:
                run = runner.start()
                with self.assertRaises(ServeError) as wait_ctx:
                    run.wait()
                self.assertIn("exit code 139", str(wait_ctx.exception))
                self.assertIn("/fake/launch serve -- sim.yaml", str(wait_ctx.exception))
                self.assertIn("mid-run segfault detail", str(wait_ctx.exception))
                with self.assertRaises(ServeError) as ev_ctx:
                    run.wait_for_event("control_server")
                self.assertIn("exit code 139", str(ev_ctx.exception))
                self.assertIn("mid-run segfault detail", str(ev_ctx.exception))

        # 3. Serve crashes while answering prepare().
        def crash_on_prepare(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "prepare":
                assert proc.stderr is not None
                proc.stderr.push_raw(b"prepare crashed\n")
                proc.finish(2)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, crash_on_prepare, stderr_pipe=True)):
            with Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as runner:
                with self.assertRaises(ServeError) as prep_ctx:
                    runner.prepare()
                self.assertIn("exit code 2", str(prep_ctx.exception))
                self.assertIn("/fake/launch serve -- sim.yaml", str(prep_ctx.exception))
                self.assertIn("prepare crashed", str(prep_ctx.exception))

        # 4a. Launch startup crash without hello/result includes command, exit code, and stderr tail.
        def crash_launch_startup(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False, stderr_pipe=True)
            assert proc.stderr is not None
            proc.stderr.push_raw(b"launch fatal stderr\n")
            proc.finish(5)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=crash_launch_startup):
            with self.assertRaises(LaunchError) as l_ctx:
                Launch("/fake/launch", "sim.yaml", stderr=subprocess.PIPE)
            self.assertIn("exit code 5", str(l_ctx.exception))
            self.assertIn("/fake/launch serve --once --control 0 -- sim.yaml", str(l_ctx.exception))
            self.assertIn("launch fatal stderr", str(l_ctx.exception))

        # 4b. Launch mid-run crash without result includes command, exit code, and stderr tail.
        def crash_launch_mid_run(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-crash", "id": cmd["id"]})
                assert proc.stderr is not None
                proc.stderr.push_raw(b"launch mid-run crash\n")
                proc.finish(7)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, crash_launch_mid_run, stderr_pipe=True)):
            with Launch("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as launch:
                with self.assertRaises(LaunchError) as m_ctx:
                    launch.wait()
                self.assertIn("exit code 7", str(m_ctx.exception))
                self.assertIn("/fake/launch serve --once --control 0 -- sim.yaml", str(m_ctx.exception))
                self.assertIn("launch mid-run crash", str(m_ctx.exception))

    def test_idle_crash_between_commands_and_broken_pipe_include_exit_context(self) -> None:
        procs: list[_FakeProcess] = []

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, stderr_pipe=True)
            procs.append(p)
            return p

        # 1. Idle crash between commands: _next_command_id() reports exit code, command, and stderr tail.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as runner:
                assert procs[0].stderr is not None
                procs[0].stderr.push_raw(b"idle crash fatal stderr\n")
                procs[0].finish(134)
                deadline = time.monotonic() + scaled(2.0)
                while not runner._ended and time.monotonic() < deadline:
                    time.sleep(0.005)
                self.assertTrue(runner._ended)
                for call in (runner.prepare, runner.status, runner.start):
                    with self.assertRaises(ServeError) as ctx:
                        call()
                    msg = str(ctx.exception)
                    self.assertIn("exit code 134", msg)
                    self.assertIn("/fake/launch serve -- sim.yaml", msg)
                    self.assertIn("idle crash fatal stderr", msg)

                # Explicit id= bypasses _next_command_id() and hits _write_line() BrokenPipeError.
                def broken_write(_data: bytes) -> int:
                    raise BrokenPipeError("broken pipe")

                procs[0].stdin.write = broken_write  # type: ignore[method-assign]
                for call in (
                    lambda: runner.prepare(id=41),
                    lambda: runner.status(id=42),
                    lambda: runner.start(id=43),
                ):
                    with self.assertRaises(ServeError) as w_ctx:
                        call()
                    msg = str(w_ctx.exception)
                    self.assertIn("exit code 134", msg)
                    self.assertIn("/fake/launch serve -- sim.yaml", msg)
                    self.assertIn("idle crash fatal stderr", msg)

        # 2. Normal close() does NOT attach abnormal-exit context on post-close calls.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, stderr_pipe=True)):
            runner = Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE)
            runner.close()
            with self.assertRaises(ServeError) as closed_ctx:
                runner.status()
            self.assertEqual(str(closed_ctx.exception), "vehicle_sil_launch serve has ended")

    def test_launch_pid_and_participant_pids(self) -> None:
        # 1. Launch.pid, Launch.participant_pids, and Launch.events (stream-wide).
        def launch_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({"event": "control_server", "seq": 3, "run": run_id, "address": "127.0.0.1:5000"})
                proc.stdout.push_event({"event": "participant", "seq": 4, "run": run_id, "name": "Engine", "state": "started", "pid": 8001})
                proc.stdout.push_event({"event": "participant", "seq": 5, "run": run_id, "name": "Dashboard", "state": "started", "pid": 8002})
                proc.stdout.push_event({"event": "participant", "seq": 6, "run": run_id, "name": "Engine", "state": "joined"})
                proc.stdout.push_event({"event": "participant", "seq": 7, "run": run_id, "name": "Disabled", "state": "disabled"})
                proc.stdout.push_event({"event": "participant", "seq": 8, "run": run_id, "name": "BadPid", "state": "started", "pid": True})
                proc.stdout.push_event({"event": "log", "seq": 9, "run": run_id, "source": "Engine", "line": "hi"})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 10,
                    "run": run_id,
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "passed"},
                })
                proc.finish(0)

        def launch_popen(cmd, **kw):
            proc = _FakeProcess(cmd, launch_handler)
            proc.pid = 7777
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_popen):
            with Launch("/fake/launch", "sim.yaml") as launch:
                self.assertEqual(launch.pid, 7777)
                self.assertEqual(launch.address, "127.0.0.1:5000")
                self.assertEqual(launch.wait_for_event("hello")["launcher"], "0123456789abcdef")
                self.assertEqual(launch.wait()["result"], "passed")
                assert launch.result is not None
                self.assertEqual(launch.result["result"], "passed")
                self.assertEqual(launch.returncode, 0)
                pids = launch.participant_pids
                self.assertEqual(pids, {"Engine": 8001, "Dashboard": 8002})
                # Mutating the returned copy must not affect subsequent calls.
                pids["Engine"] = 0
                self.assertEqual(launch.participant_pids, {"Engine": 8001, "Dashboard": 8002})
                # Launch.events includes stream-level events (hello, status) as well as run events.
                event_names = [e["event"] for e in launch.events]
                self.assertEqual(event_names[:4], ["hello", "status", "run_start", "control_server"])
                self.assertIn("log", event_names)
                self.assertEqual(event_names[-1], "result")

        # keep_logs=False omits log events from Launch.events.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_popen):
            with Launch("/fake/launch", "sim.yaml", keep_logs=False) as launch_no_logs:
                self.assertEqual(launch_no_logs.wait()["result"], "passed")
                self.assertNotIn("log", [e["event"] for e in launch_no_logs.events])

        # 2. RunHandle.participant_pids is isolated per run.
        run_num = [0]

        def serve_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_num[0] += 1
                n = run_num[0]
                run_id = f"0123456789abcdef-{n}"
                proc.stdout.push_event({"event": "run_start", "seq": n * 10, "t_ms": 1, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "participant",
                    "seq": n * 10 + 1,
                    "t_ms": 2,
                    "run": run_id,
                    "name": "Engine",
                    "state": "started",
                    "pid": 9000 + n,
                })
                proc.stdout.push_event({
                    "event": "result",
                    "seq": n * 10 + 2,
                    "t_ms": 3,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "passed"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, serve_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r1 = runner.start()
                r1.wait()
                self.assertEqual(r1.participant_pids, {"Engine": 9001})
                r2 = runner.start()
                r2.wait()
                self.assertEqual(r2.participant_pids, {"Engine": 9002})
                self.assertEqual(r1.participant_pids, {"Engine": 9001})

    def test_serve_start_case_params_and_after_scenario(self) -> None:
        sent: list[dict] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            sent.append(cmd)
            if cmd["command"] == "run":
                run_id = f"0123456789abcdef-{len(sent)}"
                proc.stdout.push_event({"event": "run_start", "seq": len(sent) * 10, "t_ms": 1, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": len(sent) * 10 + 1,
                    "t_ms": 2,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "passed"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r = runner.start(
                    scenario="scenarios/cases.yaml",
                    case="-10C",
                    params={"lvl": 50, "tag": "0123", "flag": True, "gain": 1.5},
                    after_scenario="pause",
                )
                self.assertEqual(r.wait()["result"], "passed")
                self.assertEqual(
                    sent[0]["intent"],
                    {
                        "scenario": "scenarios/cases.yaml",
                        "case": "-10C",
                        "params": {"lvl": 50, "tag": "0123", "flag": True, "gain": 1.5},
                        "after_scenario": "pause",
                    },
                )

                with self.assertRaises(TypeError):
                    runner.start(scenario="s.yaml", case=123)  # type: ignore[arg-type]
                with self.assertRaises(TypeError):
                    runner.start(scenario="s.yaml", after_scenario=True)  # type: ignore[arg-type]
                with self.assertRaises(ServeError) as big_ctx:
                    runner.start(intent={"scenario": "s.yaml", "cli_params": {"pad": "x" * 70000}})
                self.assertEqual(big_ctx.exception.reason, "invalid-command")

    def test_launch_kwargs_host_flags_and_legacy_argument_rejection(self) -> None:
        captured: list[_FakeProcess] = []

        def launch_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = "0123456789abcdef-1"
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 3,
                    "run": run_id,
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "passed"},
                })
                proc.finish(0)

        def launch_popen(argv, **kw):
            proc = _FakeProcess(argv, launch_handler)
            captured.append(proc)
            return proc

        # 1. All execution-condition kwargs and host-config kwargs are forwarded via Serve(once=True, control=True).
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_popen):
            with Launch(
                pathlib.Path("/fake/launch"),
                pathlib.Path("sim.yaml"),
                address="127.0.0.1:8510",
                credentials=pathlib.Path("c.txt"),
                tls_cert="cert.pem",
                tls_key="key.pem",
                audit_log="audit.log",
                log_dir="logs",
                timeout_ms=5000,
                describe_timeout_ms=1000,
                participant_start_timeout_ms=2000,
                participant_stop_timeout_ms=3000,
                events_stall_ms=4000,
                variant="hil",
                params={"keep": 7, "code": "0123", "flag": True},
                scenario=pathlib.Path("scn.yaml"),
                case="nominal",
                disable=["Aux"],
                enable=["Extra"],
                manual=["Bench"],
                connect={"CAN1": "vcan0", "ETH": {"physical": "eth3", "virtual": "tap:vsil0"}},
                time_policy="free",
                speed=0.5,
                start_paused=True,
                strict=True,
                stop_at_ms=2500,
                late_tolerance_ms=25,
                after_scenario="pause",
                record=["Engine.mode", "Engine.throttle", "Engine.mode"],
                record_after_fail_ms=300,
                record_events=True,
                record_can=True,
                timeline=pathlib.Path("out.json"),
                arguments=("--extra-host-flag",),
                cwd=pathlib.Path("/work"),
            ) as launch:
                self.assertEqual(launch.wait()["result"], "passed")
        self.assertEqual(
            captured[0].command,
            [
                "/fake/launch",
                "serve",
                "--once",
                "--control",
                "127.0.0.1:8510",
                "--control-credentials",
                "c.txt",
                "--control-tls-cert",
                "cert.pem",
                "--control-tls-key",
                "key.pem",
                "--control-audit-log",
                "audit.log",
                "--log-dir",
                "logs",
                "--timeout-ms",
                "5000",
                "--describe-timeout-ms",
                "1000",
                "--participant-start-timeout-ms",
                "2000",
                "--participant-stop-timeout-ms",
                "3000",
                "--events-stall-ms",
                "4000",
                "--extra-host-flag",
                "--",
                "sim.yaml",
            ],
        )
        self.assertEqual(
            captured[0].stdin.commands[0],
            {
                "command": "run",
                "id": 1,
                "timeline": "out.json",
                "intent": {
                    "variant": "hil",
                    "scenario": "scn.yaml",
                    "case": "nominal",
                    "params": {"keep": 7, "code": "0123", "flag": True},
                    "disable": ["Aux"],
                    "enable": ["Extra"],
                    "manual": ["Bench"],
                    "record": ["Engine.mode", "Engine.throttle"],
                    "record_after_fail_ms": 300,
                    "record_events": True,
                    "record_can": True,
                    "connect": {"CAN1": "vcan0", "ETH": {"physical": "eth3", "virtual": "tap:vsil0"}},
                    "time_policy": "free",
                    "speed": 0.5,
                    "start_paused": True,
                    "strict": True,
                    "stop_at_ms": 2500,
                    "late_tolerance_ms": 25,
                    "after_scenario": "pause",
                },
            },
        )

        # 2. request + timeline + host arguments work together; no intent is sent when only request is passed.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_popen):
            with Launch(
                "/fake/launch",
                "sim.yaml",
                request="bench.json",
                timeline="out.json",
                arguments=["--log-dir", "logs"],
            ) as launch:
                self.assertEqual(launch.wait()["result"], "passed")
        self.assertEqual(
            captured[1].command,
            ["/fake/launch", "serve", "--once", "--control", "0", "--log-dir", "logs", "--", "sim.yaml"],
        )
        self.assertEqual(
            captured[1].stdin.commands[0],
            {"command": "run", "id": 1, "request": "bench.json", "timeline": "out.json"},
        )

        # 3. Raw intent kwarg (including inline cli_params) forwards verbatim.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_popen):
            with Launch(
                "/fake/launch",
                "sim.yaml",
                intent={"scenario": "scn.yaml", "params": {"keep": 7}, "cli_params": {"code": "0123"}},
            ) as launch:
                self.assertEqual(launch.wait()["result"], "passed")
        self.assertEqual(
            captured[2].stdin.commands[0],
            {
                "command": "run",
                "id": 1,
                "intent": {"scenario": "scn.yaml", "params": {"keep": 7}, "cli_params": {"code": "0123"}},
            },
        )

        # 4. Validation errors (legacy per-run flags in arguments, request + inline conflicts, bad types)
        #    fail before spawning any child process.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
            for bad_args, expected_kw in [
                (["--speed", "0.25"], "speed="),
                (["--speed=0.25"], "speed="),
                (["--stop-at-ms", "1000"], "stop_at_ms="),
                (["--scenario", "scn.yaml"], "scenario="),
                (["--case", "cold"], "case="),
                (["--variant", "v1"], "variant="),
                (["--param", "code=0123"], "params="),
                (["--disable", "Engine"], "disable="),
                (["--enable", "Engine"], "enable="),
                (["--manual", "Engine"], "manual="),
                (["--connect", "CAN=vcan0"], "connect="),
                (["--connect-virtual", "ETH=tap:vsil0"], "connect="),
                (["--time-policy", "free"], "time_policy="),
                (["--start-paused"], "start_paused="),
                (["--strict"], "strict="),
                (["--late-tolerance-ms", "25"], "late_tolerance_ms="),
                (["--after-scenario", "pause"], "after_scenario="),
                (["--record", "Engine.speed"], "record="),
                (["--record-after-fail-ms", "300"], "record_after_fail_ms="),
                (["--record-events"], "record_events="),
                (["--record-can"], "record_can="),
                (["--request", "bench.json"], "request="),
                (["--timeline", "out.json"], "timeline="),
            ]:
                with self.assertRaises(ValueError) as err:
                    Launch("/fake/launch", "sim.yaml", arguments=bad_args)
                self.assertIn(expected_kw, str(err.exception))

            with self.assertRaises(TypeError):
                Launch("/fake/launch", "sim.yaml", arguments="--log-dir logs")  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                Launch("/fake/launch", "sim.yaml", arguments=[123])  # type: ignore[list-item]
            with self.assertRaises(TypeError):
                Launch("/fake/launch", "sim.yaml", case=1)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                Launch("/fake/launch", "sim.yaml", params=["a=1"])  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                Launch("/fake/launch", "sim.yaml", after_scenario=1)  # type: ignore[arg-type]
            for bad_kwargs in [
                {"request": "bench.json", "case": "c1"},
                {"request": "bench.json", "params": {"k": 1}},
                {"request": "bench.json", "after_scenario": "pause"},
                {"request": "bench.json", "variant": "v1"},
                {"request": "bench.json", "start_paused": True},
                {"request": "bench.json", "intent": {"scenario": "scn.yaml"}},
                {"intent": {"scenario": "scn.yaml"}, "start_paused": True},
            ]:
                with self.assertRaises(ValueError):
                    Launch("/fake/launch", "sim.yaml", **bad_kwargs)
            popen_mock.assert_not_called()

        # 5. If Serve.start() refuses the run, Launch closes the Serve process cleanly and raises LaunchError.
        refused_procs: list[_FakeProcess] = []

        def refuse_run(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "command",
                    "seq": 2,
                    "t_ms": 2,
                    "id": cmd["id"],
                    "command": "run",
                    "accepted": False,
                    "reason": "invalid-command",
                    "message": "bad run request",
                })

        def refuse_popen(argv, **kw):
            proc = _FakeProcess(argv, refuse_run)
            refused_procs.append(proc)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=refuse_popen):
            with self.assertRaises(LaunchError) as ref_ctx:
                Launch("/fake/launch", "sim.yaml")
            self.assertIn("bad run request", str(ref_ctx.exception))
        self.assertTrue(refused_procs[0].stdin.closed)
        self.assertEqual(refused_procs[0].returncode, 0)

        # 6. Launch.send() targets the active run; Launch.wait() timeout uses cooperative EOF
        #    before escalating to kill on unresponsive launchers.
        sent_to_run: list[dict] = []

        def hang_handler(proc: _FakeProcess, cmd: dict) -> None:
            sent_to_run.append(cmd)
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-hang", "id": cmd["id"]})

        # 6a. Cooperative launcher: EOF emits confirmed result & exits 0 -> still raises LaunchError (timeout).
        def coop_eof(proc: _FakeProcess) -> None:
            proc.stdout.push_event({
                "event": "result",
                "seq": 3,
                "t_ms": 3,
                "run": "r-hang",
                "launcher_ends": True,
                "status": {"launcher_state": "ending"},
                "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
            }, raw=True)
            proc.finish(0)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, hang_handler, on_eof=coop_eof)):
            with Launch("/fake/launch", "sim.yaml") as launch:
                launch.send({"command": "pause"})
                self.assertEqual(sent_to_run[-1], {"command": "pause", "run": "r-hang"})
                with self.assertRaises(LaunchError) as to_ctx:
                    launch.wait(timeout=0.05)
                self.assertNotIsInstance(to_ctx.exception, ServeError)
                self.assertIn("stopped on timeout", str(to_ctx.exception))
                self.assertEqual(getattr(to_ctx.exception, "__notes__", []), [])
            self.assertEqual(launch.returncode, 0)

        # 6b. Unresponsive launcher (ignores EOF): escalates to kill within cleanup budget, attaches
        #     reap-unconfirmed note, and subsequent close()/with-exit reports reap-unconfirmed.
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        with mock.patch("vehicle_sil_control.launcher._CLEANUP_TIMEOUT_S", 0.05):
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                            side_effect=lambda argv, **kw: _FakeProcess(argv, hang_handler, on_eof=lambda _p: None)):
                with self.assertRaises(ServeError) as close_ctx:
                    with Launch("/fake/launch", "sim.yaml") as launch_u:
                        with self.assertRaises(LaunchError) as to_u_ctx:
                            launch_u.wait(timeout=0.05)
                        self.assertNotIsInstance(to_u_ctx.exception, ServeError)
                        self.assertIn("killed", str(to_u_ctx.exception))
                        notes = getattr(to_u_ctx.exception, "__notes__", [])
                        self.assertTrue(any("ended without writing a result" in n for n in notes), notes)
                self.assertEqual(close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                self.assertEqual(launch_u.returncode, -9)

    def test_launch_events_participant_pids_and_result_atomic_visibility(self) -> None:
        # Even in the window after Serve invokes on_event (Launch._record_event) and before
        # Serve._dispatch_event acquires _changed to update RunHandle, Launch.events,
        # Launch.participant_pids, and Launch.result must agree atomically.
        pause_after_participant = threading.Event()
        resume_participant = threading.Event()
        pause_after_result = threading.Event()
        resume_result = threading.Event()
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-vis", "id": cmd["id"]})

        def make_proc(argv, **kw):
            proc = _FakeProcess(argv, handler)
            procs.append(proc)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Launch("/fake/launch", "sim.yaml") as launch:
                orig_on_event = launch._serve._on_event
                assert orig_on_event is not None

                def gated_on_event(ev: dict) -> None:
                    orig_on_event(ev)
                    if ev.get("event") == "participant":
                        pause_after_participant.set()
                        resume_participant.wait(timeout=scaled(5.0))
                    elif ev.get("event") == "result":
                        pause_after_result.set()
                        resume_result.wait(timeout=scaled(5.0))

                launch._serve._on_event = gated_on_event
                procs[0].stdout.push_event({
                    "event": "participant",
                    "seq": 3,
                    "t_ms": 3,
                    "run": "r-vis",
                    "name": "Engine",
                    "state": "started",
                    "pid": 4321,
                })
                self.assertTrue(pause_after_participant.wait(timeout=scaled(5.0)))
                try:
                    # RunHandle has not processed this event yet, yet Launch.events and
                    # Launch.participant_pids must already agree.
                    self.assertTrue(any(e.get("event") == "participant" for e in launch.events))
                    self.assertEqual(launch.participant_pids, {"Engine": 4321})
                finally:
                    resume_participant.set()

                procs[0].stdout.push_event({
                    "event": "result",
                    "seq": 4,
                    "t_ms": 4,
                    "run": "r-vis",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "passed"},
                })
                self.assertTrue(pause_after_result.wait(timeout=scaled(5.0)))
                try:
                    # RunHandle has not processed result yet, yet Launch.events and Launch.result must agree.
                    self.assertTrue(any(e.get("event") == "result" for e in launch.events))
                    assert launch.result is not None
                    self.assertEqual(launch.result["result"], "passed")
                finally:
                    resume_result.set()

                procs[0].finish(0)
                self.assertEqual(launch.wait(timeout=5.0)["result"], "passed")

    def test_launch_wait_timeout_vs_result_race_and_post_result_hang_cleanup(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED, REASON_TIMEOUT

        # 1a. Normal results within deadline (`passed` and confirmed `failed`) and repeat `Launch.wait()`
        #     after settled result all return cleanly.
        for expected_status in ("passed", "failed"):
            with self.subTest(normal_result=expected_status):
                def normal_handler(proc: _FakeProcess, cmd: dict, _st=expected_status) -> None:
                    if cmd["command"] == "run":
                        proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-norm", "id": cmd["id"]})
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 3,
                            "t_ms": 2,
                            "run": "r-norm",
                            "launcher_ends": True,
                            "status": {"launcher_state": "ending"},
                            "result": {
                                "result": _st,
                                "simulation": "reached_stop_at" if _st == "passed" else "aborted",
                                "end": "completed" if _st == "passed" else "failed",
                                "participants": [],
                            },
                        }, raw=True)
                        proc.finish(0)

                with mock.patch(
                    "vehicle_sil_control.serve.subprocess.Popen",
                    side_effect=lambda argv, **kw: _FakeProcess(argv, normal_handler),
                ):
                    with Launch("/fake/launch", "sim.yaml") as launch_ok:
                        self.assertEqual(launch_ok.wait(timeout=scaled(5.0))["result"], expected_status)
                        self.assertEqual(launch_ok.returncode, 0)
                        # Repeat wait() on settled result is idempotent.
                        self.assertEqual(launch_ok.wait(timeout=scaled(5.0))["result"], expected_status)

        # 1b. Confirmed REASON_TIMEOUT immediately followed by late `result = passed` + `rc = 0` MUST NOT
        #     convert timeout into `passed`: raises LaunchError ("stopped on timeout") with zero
        #     reap-unconfirmed notes, confirms returncode == 0, and exits `with Launch:` cleanly.
        # 1c. Confirmed REASON_TIMEOUT immediately followed by late `reap_unconfirmed: true` OR late EOF
        #     without result MUST raise LaunchError with a single unconfirmed-reaping note (no duplicate
        #     on `with Launch:` exit), and subsequent explicit close() / normal `with Launch:` exit raises
        #     ServeError(reason="reap-unconfirmed").
        for late_kind in ("late_passed", "late_reap_unconfirmed", "late_eof_no_result"):
            with self.subTest(late_kind=late_kind):
                def _run_only(proc: _FakeProcess, cmd: dict) -> None:
                    if cmd["command"] == "run":
                        proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-race", "id": cmd["id"]})
                        proc.stdout.push_event({"event": "participant", "seq": 3, "t_ms": 2, "run": "r-race", "name": "ECU1", "state": "started", "pid": 4321})

                def _inject_late(proc: _FakeProcess, launch_obj: Launch, _kind=late_kind) -> None:
                    if _kind == "late_passed":
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 4,
                            "t_ms": 3,
                            "run": "r-race",
                            "launcher_ends": True,
                            "status": {"launcher_state": "ending"},
                            "result": {
                                "result": "passed",
                                "simulation": "reached_stop_at",
                                "end": "completed",
                                "participants": [{
                                    "name": "ECU1", "enabled": True, "manual": False,
                                    "ended": "exited", "exit_code": 0, "signal": None, "left_processes": False,
                                }],
                            },
                        }, raw=True)
                        proc.finish(0)
                    elif _kind == "late_reap_unconfirmed":
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 4,
                            "t_ms": 3,
                            "run": "r-race",
                            "launcher_ends": True,
                            "status": {"launcher_state": "ending"},
                            "result": {
                                "result": "stopped",
                                "simulation": "interrupted",
                                "end": "stopped",
                                "participants": [{
                                    "name": "ECU1", "enabled": True, "manual": False,
                                    "ended": "killed", "exit_code": None, "signal": None,
                                    "left_processes": False, "reap_unconfirmed": True,
                                }],
                            },
                        }, raw=True)
                        proc.finish(0)
                    else:
                        proc.finish(0)
                    with launch_obj._serve._changed:
                        dl = time.monotonic() + scaled(5.0)
                        while not launch_obj._serve._ended and time.monotonic() < dl:
                            launch_obj._serve._changed.wait(0.05)

                def _run_with_trace(proc_box: list[_FakeProcess], launch_obj: Launch) -> None:
                    injected = [False]
                    seen_timeout = [False]

                    def tracer(frame, event, arg):
                        if (
                            event == "exception"
                            and frame.f_code.co_name == "wait"
                            and frame.f_code.co_filename.endswith("launcher.py")
                            and isinstance(arg[1], ServeError)
                            and arg[1].reason == REASON_TIMEOUT
                            and not injected[0]
                        ):
                            seen_timeout[0] = True
                            injected[0] = True
                            _inject_late(proc_box[0], launch_obj)
                        return tracer

                    sys.settrace(tracer)
                    try:
                        launch_obj.wait(timeout=0.02)
                    finally:
                        sys.settrace(None)
                        self.assertTrue(seen_timeout[0])

                # Unhandled propagation out of `with Launch:`
                procs_prop: list[_FakeProcess] = []

                def make_prop(argv, **kw):
                    p = _FakeProcess(argv, _run_only)
                    procs_prop.append(p)
                    return p

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_prop):
                    with self.assertRaises(LaunchError) as prop_ctx:
                        with Launch("/fake/launch", "sim.yaml") as launch_p:
                            launch_p.wait_for_event("participant", state="started", timeout=scaled(5.0))
                            _run_with_trace(procs_prop, launch_p)
                    self.assertNotIsInstance(prop_ctx.exception, ServeError)
                    self.assertIn("stopped on timeout", str(prop_ctx.exception))
                    self.assertEqual(launch_p.returncode, 0)
                    prop_notes = getattr(prop_ctx.exception, "__notes__", [])
                    if late_kind == "late_passed":
                        self.assertEqual(prop_notes, [])
                    else:
                        self.assertEqual(len(prop_notes), 1, prop_notes)
                        expected_frag = (
                            "reap_unconfirmed=true"
                            if late_kind == "late_reap_unconfirmed"
                            else "ended without writing a result"
                        )
                        self.assertIn(expected_frag, prop_notes[0])

                # Caught LaunchError -> check explicit close() & normal `with Launch:` exit
                if late_kind != "late_passed":
                    for check_mode in ("explicit_close", "normal_with_exit"):
                        procs_c: list[_FakeProcess] = []

                        def make_c(argv, **kw):
                            p = _FakeProcess(argv, _run_only)
                            procs_c.append(p)
                            return p

                        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_c):
                            if check_mode == "explicit_close":
                                l_exp = Launch("/fake/launch", "sim.yaml")
                                l_exp.wait_for_event("participant", state="started", timeout=scaled(5.0))
                                with self.assertRaises(LaunchError):
                                    _run_with_trace(procs_c, l_exp)
                                with self.assertRaises(ServeError) as exp_ctx:
                                    l_exp.close(timeout=scaled(5.0))
                                self.assertEqual(exp_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                            else:
                                with self.assertRaises(ServeError) as norm_ctx:
                                    with Launch("/fake/launch", "sim.yaml") as l_norm:
                                        l_norm.wait_for_event("participant", state="started", timeout=scaled(5.0))
                                        with self.assertRaises(LaunchError):
                                            _run_with_trace(procs_c, l_norm)
                                self.assertEqual(norm_ctx.exception.reason, REASON_REAP_UNCONFIRMED)

        # 2. Post-result process-exit hang: Serve.wait() joins reader threads on kill, and Launch.wait()
        #    closes pipes and raises LaunchError ("did not end within ... s: it was killed").
        def hang_after_result(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-post", "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 3,
                    "run": "r-post",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "passed"},
                })

        # Ignore EOF so the fake child stays alive past the wait timeout until killed.
        hung_proc = _FakeProcess(
            ["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"],
            handler=hang_after_result,
            stderr_pipe=True,
            on_eof=lambda _p: None,
        )
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=hung_proc):
            launch = Launch("/fake/launch", "sim.yaml", stderr=subprocess.PIPE)
            with self.assertRaises(LaunchError) as post_ctx:
                launch.wait(timeout=0.05)
            self.assertNotIsInstance(post_ctx.exception, ServeError)
            self.assertIn("did not end within 0.05 s: it was killed", str(post_ctx.exception))
            self.assertEqual(launch.returncode, -9)
            self.assertFalse(launch._serve._reader is not None and launch._serve._reader.is_alive())
            self.assertFalse(launch._serve._stderr_reader is not None and launch._serve._stderr_reader.is_alive())
            self.assertTrue(hung_proc.stdout._closed)
            assert hung_proc.stderr is not None
            self.assertTrue(hung_proc.stderr._closed)
            self.assertTrue(hung_proc.stdin.closed)

        # 3. Serve.wait() itself also joins both reader threads when killing a hung child on timeout.
        serve_hung = _FakeProcess(
            ["/fake/launch", "serve", "--", "sim.yaml"],
            stderr_pipe=True,
            on_eof=lambda _p: None,
        )
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=serve_hung):
            srv = Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE)
            try:
                with self.assertRaises(ServeError) as srv_ctx:
                    srv.wait(timeout=0.05)
                self.assertIn("killed", str(srv_ctx.exception))
                self.assertEqual(srv.returncode, -9)
                self.assertFalse(srv._reader is not None and srv._reader.is_alive())
                self.assertFalse(srv._stderr_reader is not None and srv._stderr_reader.is_alive())
            finally:
                srv.close()

    def test_record_and_allow_scenarios_arguments_and_validation(self) -> None:
        # Launch(...) and Serve.start(...) validate & forward record, record_after_fail_ms, record_events, record_can, allow_scenarios.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
            with self.assertRaises(TypeError) as str_err:
                Launch("/fake/launch", "sim.yaml", record="Engine.speed")  # type: ignore[arg-type]
            self.assertIn("signal names", str(str_err.exception))
            for bad_kw in (
                {"record": [""]},
                {"request": "bench.json", "record": ["Engine.speed"]},
                {"record_after_fail_ms": 0},
                {"record_after_fail_ms": -1},
                {"record_after_fail_ms": 600001},
                {"request": "bench.json", "record_after_fail_ms": 300},
                {"request": "bench.json", "record_events": True},
                {"request": "bench.json", "record_can": True},
                {"request": "bench.json", "allow_scenarios": True},
                {"intent": {"speed": 1}, "allow_scenarios": True},
            ):
                with self.assertRaises(ValueError, msg=str(bad_kw)):
                    Launch("/fake/launch", "sim.yaml", **bad_kw)
            for key, bad_types in (
                ("record_after_fail_ms", (True, False, 100.0, "100")),
                ("record_events", (1, 0, "true")),
                ("record_can", (1, 0, "true")),
                ("allow_scenarios", (1, 0, "true", [])),
            ):
                for bad in bad_types:
                    with self.assertRaises(TypeError, msg=f"{key}={bad!r}"):
                        Launch("/fake/launch", "sim.yaml", **{key: bad})  # type: ignore[arg-type]
            with self.assertRaises(ValueError) as flag_ctx:
                Launch("/fake/launch", "sim.yaml", arguments=["--allow-scenarios"])
            self.assertIn("allow_scenarios=True", str(flag_ctx.exception))
            popen_mock.assert_not_called()

        def handler(proc: _FakeProcess, c: dict) -> None:
            if c.get("command") == "run":
                run_id = f"r-{c['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": run_id, "id": c["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 3,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"instance": "0123456789abcdef", "status_rev": 1, "launcher_state": "ready"},
                    "result": {"result": "passed", "ok": True},
                })

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], handler=handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Serve("/fake/launch", "sim.yaml") as srv:
                with self.assertRaises(TypeError) as serve_str_err:
                    srv.start(record="Engine.speed")  # type: ignore[arg-type]
                self.assertIn("signal names", str(serve_str_err.exception))
                with self.assertRaises(ValueError):
                    srv.start(record=[""])
                for key, bad_types in (
                    ("record_after_fail_ms", (True, False, 50.5, "50")),
                    ("record_events", (1, 0, "true")),
                    ("record_can", (1, 0, "true")),
                    ("allow_scenarios", (1, 0, "true")),
                ):
                    for bad in bad_types:
                        with self.assertRaises(TypeError, msg=f"{key}={bad!r}"):
                            srv.start(**{key: bad})  # type: ignore[arg-type]
                for bad_val in (0, -5, 600001):
                    with self.assertRaises(ValueError):
                        srv.start(record_after_fail_ms=bad_val)
                cases = [
                    ({"record": ["Dashboard.speed", "Engine.mode", "Dashboard.speed"]}, {"record": ["Dashboard.speed", "Engine.mode"]}),
                    ({"scenario": "scn.yaml", "record_after_fail_ms": 300}, {"scenario": "scn.yaml", "record_after_fail_ms": 300}),
                    ({"record_events": True}, {"record_events": True}),
                    ({"record_events": False}, {"record_events": False}),
                    ({"record_can": True}, {"record_can": True}),
                    ({"record_can": False}, {"record_can": False}),
                    ({"allow_scenarios": True}, {"allow_scenarios": True}),
                    ({"allow_scenarios": False}, {"allow_scenarios": False}),
                ]
                for kwargs, _ in cases:
                    self.assertEqual(srv.start(**kwargs).wait()["result"], "passed")
        run_cmds = [c["intent"] for c in fake_proc.stdin.commands if c.get("command") == "run"]
        self.assertEqual(run_cmds, [exp for _, exp in cases])

    def test_shared_constants_match_schemas_and_manifest(self) -> None:
        from vehicle_sil_control import grpc_helpers, protocol

        schema_dir = _REPO_ROOT / "schema"
        sim_schema = json.loads((schema_dir / "simulation.schema.json").read_text(encoding="utf-8"))
        req_schema = json.loads((schema_dir / "run-request.schema.json").read_text(encoding="utf-8"))
        scn_schema = json.loads((schema_dir / "scenario.schema.json").read_text(encoding="utf-8"))
        manifest = json.loads((schema_dir / "shared-constants.json").read_text(encoding="utf-8"))

        # Validate shared-constants.json structure and types.
        self.assertIsInstance(manifest, dict)
        self.assertEqual(set(manifest.keys()), {"exit_codes", "manual_stays_line", "scenario_client"})
        exit_codes = manifest["exit_codes"]
        self.assertIsInstance(exit_codes, dict)
        self.assertEqual(
            set(exit_codes.keys()),
            {"ok", "failed", "setup_failed", "usage", "incomplete", "contaminated", "interrupted"},
        )
        for name, code in exit_codes.items():
            self.assertIsInstance(code, int, f"exit_codes.{name} must be int")
            self.assertNotIsInstance(code, bool, f"exit_codes.{name} must not be bool")
        self.assertIsInstance(manifest["manual_stays_line"], str)
        self.assertTrue(manifest["manual_stays_line"])
        self.assertIsInstance(manifest["scenario_client"], str)
        self.assertTrue(manifest["scenario_client"])

        # Cross-schema parity for MAX_MILLIS.
        max_millis = sim_schema["definitions"]["millis"]["maximum"]
        self.assertEqual(req_schema["properties"]["stop_at_ms"]["maximum"], max_millis)
        self.assertEqual(req_schema["properties"]["late_tolerance_ms"]["maximum"], max_millis)
        self.assertEqual(scn_schema["properties"]["end_ms"]["maximum"], max_millis)

        # Compare vehicle_sil_control constants against schemas and manifest.
        speed_range = req_schema["properties"]["speed"]["oneOf"][0]
        raf = req_schema["properties"]["record_after_fail_ms"]
        self.assertEqual(protocol.SPEED_MIN, speed_range["minimum"])
        self.assertEqual(protocol.SPEED_MAX, speed_range["maximum"])
        self.assertEqual(protocol.STEP_MS_MAX, max_millis)
        self.assertEqual(protocol.RECORD_AFTER_FAIL_MS_MIN, raf["minimum"])
        self.assertEqual(protocol.RECORD_AFTER_FAIL_MS_MAX, raf["maximum"])
        self.assertEqual(protocol.EXIT_IDLE_EOF, exit_codes["ok"])
        self.assertEqual(protocol.EXIT_USAGE, exit_codes["usage"])
        self.assertEqual(protocol.EXIT_CONTAMINATED, exit_codes["contaminated"])
        self.assertEqual(protocol.EXIT_INTERRUPTED, exit_codes["interrupted"])
        self.assertEqual(grpc_helpers.SCENARIO_CLIENT, manifest["scenario_client"])
        self.assertFalse(hasattr(protocol, "REASON_LAUNCHER_ENDING"))
        self.assertEqual(protocol.MAX_ID, protocol.MAX_COMMAND_ID)
        self.assertEqual(protocol.REASON_RUN_CHANGED, "run-changed")
        self.assertEqual(grpc_helpers.REASON_METADATA, "vehicle-sil-reason")
        self.assertEqual(grpc_helpers.REASON_RUN_CHANGED, "run-changed")

    def test_removed_legacy_sdk_shims_and_cli_metadata(self) -> None:
        from vehicle_sil_control import launcher as launcher_mod

        # _split_once_arguments is removed; per-run flags in arguments raise ValueError guiding to kwargs.
        self.assertFalse(hasattr(launcher_mod, "_split_once_arguments"))
        with self.assertRaises(ValueError) as err:
            Launch("/fake/launch", "sim.yaml", arguments=["--late-tolerance-ms", "25"])
        self.assertIn("late_tolerance_ms=", str(err.exception))

        # RunHandle exposes .id without the removed .run_id alias.
        self.assertTrue(hasattr(RunHandle, "id"))
        self.assertFalse(hasattr(RunHandle, "run_id"))

        # __main__.py uses `python -m vehicle_sil_control` for prog and default stop reason.
        import importlib
        import io

        stopped_reasons: list[str] = []

        class _FakeSim:
            def stop(self, reason: str) -> Any:
                stopped_reasons.append(reason)
                return types.SimpleNamespace(available=False)

        class _FakeControl:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                self.sim = _FakeSim()

            def __enter__(self) -> "_FakeControl":
                return self

            def __exit__(self, *exc: Any) -> None:
                pass

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]
        fake_client.ControlError = RuntimeError  # type: ignore[attr-defined]
        fake_client.EventInfo = object  # type: ignore[attr-defined]
        fake_client.Operation = object  # type: ignore[attr-defined]
        fake_client.Peer = object  # type: ignore[attr-defined]
        fake_client.Values = object  # type: ignore[attr-defined]
        fake_client.ms = lambda x: int(round(x * 1_000_000))  # type: ignore[attr-defined]

        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}):
            sys.modules.pop("vehicle_sil_control.__main__", None)
            cli_mod = importlib.import_module("vehicle_sil_control.__main__")
            help_buf = io.StringIO()
            with mock.patch("sys.stdout", help_buf):
                with self.assertRaises(SystemExit) as help_exit:
                    cli_mod.main(["--help"])
            self.assertEqual(help_exit.exception.code, 0)
            self.assertIn("usage: python -m vehicle_sil_control", help_buf.getvalue())
            self.assertNotIn("vsil", help_buf.getvalue())

            out_buf = io.StringIO()
            with mock.patch("sys.stdout", out_buf):
                rc = cli_mod.main(["stop"])
            self.assertEqual(rc, 0)
            self.assertEqual(stopped_reasons, ["stopped from python -m vehicle_sil_control"])
            sys.modules.pop("vehicle_sil_control.__main__", None)

    def test_package_dir_lists_public_api_without_importing_grpc(self) -> None:
        import vehicle_sil_control as pkg

        names = dir(pkg)
        self.assertEqual(names, sorted(names))
        self.assertTrue(set(pkg.__all__) <= set(names))
        self.assertIn("Control", names)

        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        code = (
            "import sys, vehicle_sil_control as c; "
            "from vehicle_sil_control import SimTime, check_config, Launch, Serve, Timeline, diff_timelines, can_log; "
            "names = dir(c); "
            "assert names == sorted(names); "
            "assert set(c.__all__) <= set(names); "
            "assert 'Control' in names; "
            "assert not any(m.startswith(('grpc', 'google.protobuf')) for m in sys.modules); "
            "assert 'vehicle_sil_control.client' not in sys.modules"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_wait_for_event_message_spacing_with_and_without_keys(self) -> None:
        # 1. RunHandle.wait_for_event: ended run and timeout, both with and without keys.
        def ended_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = f"0123456789abcdef-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 2, "run": run_id, "id": cmd["id"]})
                if cmd["id"] == 1:
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 11,
                        "t_ms": 3,
                        "run": run_id,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {"result": "passed"},
                    })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 15,
                    "t_ms": 5,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, ended_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with runner.start() as r1:
                    r1.wait()
                    with self.assertRaises(ServeError) as no_keys_ended:
                        r1.wait_for_event("control_server")
                    msg = str(no_keys_ended.exception)
                    self.assertIn(f"run {r1.id} wrote no control_server event: ", msg)
                    self.assertNotIn(" : ", msg)
                    self.assertNotIn("  ", msg)

                    with self.assertRaises(ServeError) as with_keys_ended:
                        r1.wait_for_event("phase", phase="running")
                    msg2 = str(with_keys_ended.exception)
                    self.assertIn(f"run {r1.id} wrote no phase event {{'phase': 'running'}}: ", msg2)

                with runner.start() as r2:
                    with self.assertRaises(ServeError) as no_keys_timeout:
                        r2.wait_for_event("control_server", timeout=0.02)
                    msg3 = str(no_keys_timeout.exception)
                    self.assertIn(f"run {r2.id}: no control_server event within 0.02 s", msg3)
                    self.assertNotIn("  ", msg3)

                    with self.assertRaises(ServeError) as with_keys_timeout:
                        r2.wait_for_event("phase", timeout=0.02, phase="running")
                    msg4 = str(with_keys_timeout.exception)
                    self.assertIn(f"run {r2.id}: no phase event {{'phase': 'running'}} within 0.02 s", msg4)

        # 2. Launch.wait_for_event: ended run and timeout, both with and without keys.
        def launch_ended_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-l1", "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 3,
                    "run": "r-l1",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "passed"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, launch_ended_handler)):
            with Launch("/fake/launch", "sim.yaml") as launch:
                launch.wait()
                with self.assertRaises(LaunchError) as l_no_keys:
                    launch.wait_for_event("control_server")
                lmsg = str(l_no_keys.exception)
                self.assertIn("vehicle_sil_launch wrote no control_server event: ", lmsg)
                self.assertNotIn(" : ", lmsg)
                self.assertNotIn("  ", lmsg)

                with self.assertRaises(LaunchError) as l_with_keys:
                    launch.wait_for_event("phase", phase="running")
                self.assertIn("vehicle_sil_launch wrote no phase event {'phase': 'running'}: ", str(l_with_keys.exception))

        def launch_open_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 2, "run": "r-l2", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 3,
                    "run": "r-l2",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ended"},
                    "result": {"result": "stopped"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, launch_open_handler)):
            with Launch("/fake/launch", "sim.yaml") as launch:
                with self.assertRaises(LaunchError) as l_to_no_keys:
                    launch.wait_for_event("control_server", timeout=0.02)
                ltmsg = str(l_to_no_keys.exception)
                self.assertIn("no control_server event within 0.02 s", ltmsg)
                self.assertNotIn("  ", ltmsg)

                with self.assertRaises(LaunchError) as l_to_with_keys:
                    launch.wait_for_event("phase", timeout=0.02, phase="running")
                self.assertIn("no phase event {'phase': 'running'} within 0.02 s", str(l_to_with_keys.exception))

    def test_cli_numeric_value_errors_exit_nonzero_without_traceback(self) -> None:
        import importlib
        import io

        rpc_calls: list[tuple[str, Any]] = []

        class _FakePbValue:
            def __init__(self, **kwargs: Any) -> None:
                self._kwargs = kwargs

        class _FakePbPeerWrite:
            def __init__(self, peer: str, name: str, item: str | None = None, value: Any = None) -> None:
                self.peer = peer
                self.name = name
                self.item = item
                self.value = value

        class _FakePbWriteList(list):
            def add(self, peer: str, name: str, item: str | None = None, value: Any = None) -> _FakePbPeerWrite:
                row = _FakePbPeerWrite(peer=peer, name=name, item=item, value=value)
                self.append(row)
                return row

        class _FakePbWriteRequest:
            def __init__(self, late: int = 1) -> None:
                self.late = late
                self.writes = _FakePbWriteList()
                self.at_ns = 0

        class _FakePb:
            LATE_POLICY_REJECT = 1
            LATE_POLICY_APPLY_NEXT = 2
            Value = _FakePbValue
            WriteRequest = _FakePbWriteRequest

        class _FakeSim:
            def time(self) -> Any:
                rpc_calls.append(("time", None))
                return types.SimpleNamespace(available=False)

            def set_speed(self, factor: Any) -> Any:
                rpc_calls.append(("set_speed", factor))
                return types.SimpleNamespace(available=False)

            def pause(self, *, timeout: Any = None) -> Any:
                rpc_calls.append(("sim.pause", timeout))
                return types.SimpleNamespace(available=False)

            def step(self, duration: Any, *, timeout: Any = None) -> Any:
                rpc_calls.append(("step", duration))
                return types.SimpleNamespace(available=False)

            def run_until(self, at: Any, *, timeout: Any = None) -> Any:
                rpc_calls.append(("run_until", at))
                return types.SimpleNamespace(available=False)

        class _FakeLow:
            def pause(self, *, at: Any = None, timeout: Any = None) -> Any:
                rpc_calls.append(("low.pause", at))
                return types.SimpleNamespace(available=False)

        class _FakeControl:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                self.run = kwargs.get("run") or "R1"
                self.sim = _FakeSim()
                self.low = _FakeLow()

            def __enter__(self) -> "_FakeControl":
                return self

            def __exit__(self, *exc: Any) -> None:
                pass

            def _submit_write_request(self, request: Any, *, deadline: Any, check_peers: Any = None) -> int:
                rpc_calls.append((
                    "submit_write_request",
                    [(w.peer, w.name, w.item, w.value) for w in request.writes],
                ))
                return 1

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]
        fake_client.ControlError = RuntimeError  # type: ignore[attr-defined]
        fake_client.WriteError = RuntimeError  # type: ignore[attr-defined]
        fake_client.EventInfo = object  # type: ignore[attr-defined]
        fake_client.Operation = object  # type: ignore[attr-defined]
        fake_client.Peer = object  # type: ignore[attr-defined]
        fake_client.Values = object  # type: ignore[attr-defined]
        fake_client.pb = _FakePb  # type: ignore[attr-defined]
        fake_client.ms = lambda x: int(round(x * 1_000_000))  # type: ignore[attr-defined]

        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}):
            sys.modules.pop("vehicle_sil_control.__main__", None)
            cli_mod = importlib.import_module("vehicle_sil_control.__main__")
            try:
                # 1. Non-finite floats and out-of-range integers fail locally before any RPC.
                for bad_val, expected_word in (
                    ("NaN", "non-finite"),
                    ("inf", "non-finite"),
                    ("-inf", "non-finite"),
                    ("1e999", "non-finite"),
                    ("999999999999999999999999", "64-bit"),
                ):
                    err_buf = io.StringIO()
                    with mock.patch("sys.stderr", err_buf):
                        rc = cli_mod.main(["set", "Engine", f"engine.mode={bad_val}"])
                    self.assertEqual(rc, 2, bad_val)
                    stderr_text = err_buf.getvalue()
                    self.assertIn("error:", stderr_text)
                    self.assertIn("engine.mode", stderr_text)
                    self.assertIn(expected_word, stderr_text)
                    self.assertNotIn("Traceback", stderr_text)

                # 2. Invalid speed factor gives clean error without traceback.
                for bad_speed in ("fast", "nan", "inf"):
                    err_buf = io.StringIO()
                    with mock.patch("sys.stderr", err_buf):
                        rc = cli_mod.main(["speed", bad_speed])
                    self.assertNotEqual(rc, 0, bad_speed)
                    stderr_text = err_buf.getvalue()
                    self.assertIn("error:", stderr_text)
                    self.assertIn("max", stderr_text)
                    self.assertNotIn("Traceback", stderr_text)

                # 3. Non-finite or overflowing millisecond arguments in step, run-until, pause, and set --at-ms.
                for argv, expected_word in (
                    (["step", "nan"], "finite"),
                    (["step", "inf"], "finite"),
                    (["step", "1e305"], "out of range"),
                    (["run-until", "nan"], "finite"),
                    (["pause", "--at-ms", "nan"], "finite"),
                    (["set", "Engine", "engine.throttle=10", "--at-ms", "inf"], "finite"),
                    (["set", "Engine", "engine.throttle=10", "--at-ms", "1e305"], "out of range"),
                ):
                    err_buf = io.StringIO()
                    with mock.patch("sys.stderr", err_buf):
                        rc = cli_mod.main(argv)
                    self.assertNotEqual(rc, 0, argv)
                    stderr_text = err_buf.getvalue()
                    self.assertIn("error:", stderr_text)
                    self.assertIn(expected_word, stderr_text)
                    self.assertNotIn("Traceback", stderr_text)

                self.assertEqual(rpc_calls, [])

                # 4. Non-numeric, non-boolean set values are forwarded as enum item names (str).
                out_buf = io.StringIO()
                with mock.patch("sys.stdout", out_buf):
                    rc = cli_mod.main(["set", "Engine", "engine.mode=drive", "--wait", "none"])
                self.assertEqual(rc, 0)
                self.assertEqual(
                    rpc_calls,
                    [("submit_write_request", [("Engine", "engine.mode", "drive", None)])],
                )
            finally:
                sys.modules.pop("vehicle_sil_control.__main__", None)

    def test_launch_and_serve_public_methods_have_docstrings(self) -> None:
        from vehicle_sil_control import CheckResult, SimTime

        for cls in (Launch, Serve, RunHandle, SimTime, CheckResult):
            self.assertTrue(cls.__doc__, f"{cls.__name__} missing class docstring")
            for name, member in vars(cls).items():
                if name.startswith("_"):
                    continue
                if isinstance(member, property):
                    self.assertTrue(member.fget and member.fget.__doc__, f"{cls.__name__}.{name} missing docstring")
                elif callable(member):
                    self.assertTrue(member.__doc__, f"{cls.__name__}.{name} missing docstring")

    def test_protocol_run_scenario_payload_and_reasons_stdlib_only(self) -> None:
        from vehicle_sil_control import protocol

        self.assertEqual(protocol.REASON_SCENARIOS_NOT_ALLOWED, "scenarios-not-allowed")
        self.assertEqual(protocol.REASON_SCENARIO_BUSY, "scenario-busy")
        self.assertEqual(protocol.REASON_SCENARIO_CHECK_FAILED, "scenario-check-failed")

        # File mode with optional fields (run omitted for single-run / once=True).
        payload = protocol.serve_run_scenario_payload(
            command_id=7,
            scenario=pathlib.Path("scenarios/brake.yaml"),
            case="nominal",
            params={"v": 50, "flag": True},
            cli_params={"k": "1"},
            files_beside=pathlib.Path("scenarios"),
        )
        self.assertEqual(
            payload,
            {
                "command": "run_scenario",
                "id": 7,
                "scenario": os.fspath(pathlib.Path("scenarios/brake.yaml")),
                "case": "nominal",
                "params": {"v": 50, "flag": True},
                "cli_params": {"k": "1"},
                "files_beside": "scenarios",
            },
        )
        self.assertNotIn("run", payload)

        # Inline YAML mode with run_id.
        wire = protocol.serve_run_scenario_command(
            run_id="abc-1",
            command_id=8,
            yaml="vehicle_sil_scenario: 2\nsteps: []\n",
        )
        self.assertTrue(wire.endswith(b"\n"))
        self.assertEqual(
            json.loads(wire.decode("ascii")),
            {
                "command": "run_scenario",
                "run": "abc-1",
                "id": 8,
                "yaml": "vehicle_sil_scenario: 2\nsteps: []\n",
            },
        )

        # Validation errors: mutual exclusion, empty values, wrong types.
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload()
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", yaml="steps: []")
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="")
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(yaml="")
        with self.assertRaises(TypeError):
            protocol.serve_run_scenario_payload(yaml=123)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", command_id=True)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", command_id=-1)
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", command_id=protocol.MAX_COMMAND_ID + 1)
        self.assertEqual(protocol.serve_run_scenario_payload(scenario="a.yaml", command_id=0)["id"], 0)
        self.assertEqual(
            protocol.serve_run_scenario_payload(scenario="a.yaml", command_id=protocol.MAX_COMMAND_ID)["id"],
            protocol.MAX_COMMAND_ID,
        )
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", run_id="")
        with self.assertRaises(TypeError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", case=1)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", case="")
        with self.assertRaises(TypeError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", params=[("a", 1)])  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", cli_params={"a": 1})  # type: ignore[dict-item]
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", cli_params={"": "1"})
        with self.assertRaises(ValueError):
            protocol.serve_run_scenario_payload(scenario="a.yaml", files_beside="")

        # python -S stdlib-only check for new protocol helpers & constants.
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        code = (
            "import sys; "
            "from vehicle_sil_control.protocol import ("
            "REASON_SCENARIOS_NOT_ALLOWED, REASON_SCENARIO_BUSY, REASON_SCENARIO_CHECK_FAILED, "
            "serve_run_scenario_payload, serve_run_scenario_command); "
            "from vehicle_sil_control import Serve, RunHandle, Launch; "
            "assert REASON_SCENARIOS_NOT_ALLOWED == 'scenarios-not-allowed'; "
            "assert REASON_SCENARIO_BUSY == 'scenario-busy'; "
            "assert REASON_SCENARIO_CHECK_FAILED == 'scenario-check-failed'; "
            "b = serve_run_scenario_command(yaml='vehicle_sil_scenario: 2\\nsteps: []\\n'); "
            "assert b.endswith(b'\\n'); "
            "assert 'grpc' not in sys.modules"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_run_scenario_correlation_wait_and_fast_finish_buffering(self) -> None:
        seq = [2]
        next_sid = [1]
        sent_scenarios: list[dict] = []

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-dyn", "id": cmd["id"],
                })
            elif name == "run_scenario":
                sent_scenarios.append(cmd)
                sid = next_sid[0]
                next_sid[0] += 1
                proc.stdout.push_event({
                    "event": "command",
                    "seq": next_seq(),
                    "t_ms": 10,
                    "run": cmd["run"],
                    "command": "run_scenario",
                    "source": "stdin",
                    "accepted": True,
                    "reason": None,
                    "message": None,
                    "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "scenario_start",
                    "seq": next_seq(),
                    "t_ms": 10,
                    "run": cmd["run"],
                    "id": cmd["id"],
                    "scenario_id": sid,
                    "scenario": {
                        "file": cmd.get("scenario", "<inline>"),
                        "name": f"scn-{sid}",
                        "case": cmd.get("case"),
                        "steps": 1,
                        "params": [],
                        "end_ms": None,
                    },
                })
                # Scenarios 1 and 2 finish immediately (fast-finish before wait_scenario() is called).
                # Scenario 3 finishes asynchronously after a short delay.
                result_ev = {
                    "event": "scenario_result",
                    "seq": next_seq(),
                    "t_ms": 20 + sid,
                    "run": cmd["run"],
                    "scenario_id": sid,
                    "scenario": {"status": "passed", "start_ms": 10 * sid, "over_at_ms": 20 * sid},
                }
                if sid in (1, 2):
                    proc.stdout.push_event(result_ev)
                else:
                    threading.Timer(0.05, proc.stdout.push_event, args=(result_ev,)).start()
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 100,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with runner.start(allow_scenarios=True) as run:
                    # 1. wait=False returns scenario_start, and fast-finished scenario_result is buffered.
                    started1 = run.run_scenario(
                        scenario="scenarios/one.yaml",
                        case="fast",
                        params={"x": 10},
                        cli_params={"tag": "01"},
                        files_beside="scenarios",
                        wait=False,
                    )
                    self.assertEqual(started1["event"], "scenario_start")
                    self.assertEqual(started1["scenario_id"], 1)
                    res1 = run.wait_scenario(1, timeout=5.0)
                    self.assertEqual(res1["event"], "scenario_result")
                    self.assertEqual(res1["scenario_id"], 1)
                    self.assertEqual(res1["scenario"]["status"], "passed")
                    # Calling wait_scenario(1) again returns the cached result idempotently.
                    self.assertEqual(run.wait_scenario(1, timeout=0.1)["scenario_id"], 1)

                    # 2. wait=True returns scenario_result directly and consumes it from FIFO queue.
                    res2 = run.run_scenario(
                        yaml="vehicle_sil_scenario: 2\nsteps: []\n",
                        wait=True,
                        timeout=5.0,
                    )
                    self.assertEqual(res2["event"], "scenario_result")
                    self.assertEqual(res2["scenario_id"], 2)

                    # 3. Async finish + wait_scenario(None) waits for and returns #3 (not #1 or #2).
                    started3 = run.run_scenario(yaml="vehicle_sil_scenario: 2\nsteps: []\n", wait=False)
                    self.assertEqual(started3["scenario_id"], 3)
                    res3 = run.wait_scenario(timeout=5.0)
                    self.assertEqual(res3["scenario_id"], 3)

                    # Invalid wait_scenario / run_scenario args raise TypeError/ValueError.
                    with self.assertRaises(TypeError):
                        run.run_scenario(yaml="steps: []", wait="yes")  # type: ignore[arg-type]
                    with self.assertRaises(TypeError):
                        run.wait_scenario(True)  # type: ignore[arg-type]
                    with self.assertRaises(ValueError):
                        run.wait_scenario(0)

                    run.stop()
                    self.assertEqual(run.wait()["result"], "stopped")

        self.assertEqual(sent_scenarios[0]["scenario"], "scenarios/one.yaml")
        self.assertEqual(sent_scenarios[0]["case"], "fast")
        self.assertEqual(sent_scenarios[0]["params"], {"x": 10})
        self.assertEqual(sent_scenarios[0]["cli_params"], {"tag": "01"})
        self.assertEqual(sent_scenarios[0]["files_beside"], "scenarios")
        self.assertEqual(sent_scenarios[1]["yaml"], "vehicle_sil_scenario: 2\nsteps: []\n")

    def test_run_scenario_oversized_yaml_temp_file_spillover_and_cleanup(self) -> None:
        seq = [2]
        captured_cmds: list[dict] = []
        observed_contents: list[str] = []
        mode = ["accept"]

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-spill", "id": cmd["id"],
                })
            elif name == "run_scenario":
                captured_cmds.append(cmd)
                if "scenario" in cmd and pathlib.Path(cmd["scenario"]).exists():
                    observed_contents.append(pathlib.Path(cmd["scenario"]).read_text(encoding="utf-8"))
                if mode[0] == "accept":
                    proc.stdout.push_event({
                        "event": "scenario_start",
                        "seq": next_seq(),
                        "t_ms": 5,
                        "run": cmd["run"],
                        "id": cmd["id"],
                        "scenario_id": len(captured_cmds),
                        "scenario": {"file": cmd.get("scenario", "<inline>"), "steps": 1},
                    })
                elif mode[0] == "refuse":
                    proc.stdout.push_event({
                        "event": "command",
                        "seq": next_seq(),
                        "t_ms": 6,
                        "run": cmd["run"],
                        "command": "run_scenario",
                        "source": "stdin",
                        "accepted": False,
                        "reason": "scenario-check-failed",
                        "message": "bad yaml",
                        "id": cmd["id"],
                    })
                elif mode[0] == "timeout":
                    # Leave unanswered so run_scenario times out and Serve.close() cleans the temp file.
                    return
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": next_seq(),
                    "t_ms": 50,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })

        big_yaml = "vehicle_sil_scenario: 2\nname: \"" + ("a" * (MAX_COMMAND_LINE + 1024)) + "\"\nsteps: []\n"
        with tempfile.TemporaryDirectory() as td:
            cfg_dir = pathlib.Path(td) / "proj"
            cfg_dir.mkdir()
            cfg_path = cfg_dir / "simulation.yaml"

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                            side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
                with Serve("/fake/launch", cfg_path) as runner:
                    with runner.start(allow_scenarios=True) as run:
                        # 1. Spillover defaults files_beside to config parent dir and cleans temp file on scenario_start.
                        mode[0] = "accept"
                        started = run.run_scenario(yaml=big_yaml, timeout=5.0)
                        self.assertEqual(started["scenario_id"], 1)
                        spilled_path_1 = captured_cmds[0]["scenario"]
                        self.assertNotIn("yaml", captured_cmds[0])
                        self.assertEqual(captured_cmds[0]["files_beside"], str(cfg_dir))
                        self.assertEqual(observed_contents[0], big_yaml)
                        self.assertFalse(pathlib.Path(spilled_path_1).exists())
                        self.assertEqual(runner._temp_files, set())

                        # 2. Explicit files_beside is preserved and temp file is cleaned on refusal.
                        mode[0] = "refuse"
                        with self.assertRaises(ServeError) as ref_ctx:
                            run.run_scenario(yaml=big_yaml, files_beside="custom_dir", timeout=5.0)
                        self.assertEqual(ref_ctx.exception.reason, "scenario-check-failed")
                        spilled_path_2 = captured_cmds[1]["scenario"]
                        self.assertEqual(captured_cmds[1]["files_beside"], "custom_dir")
                        self.assertFalse(pathlib.Path(spilled_path_2).exists())
                        self.assertEqual(runner._temp_files, set())

                        # 3. Non-yaml oversized command fails fast with invalid-command.
                        with self.assertRaises(ServeError) as big_ctx:
                            run.run_scenario(scenario="s.yaml", params={"pad": "x" * (MAX_COMMAND_LINE + 10)})
                        self.assertEqual(big_ctx.exception.reason, "invalid-command")

                        # 4. Timeout leaves temp file tracked until Serve.close() cleans it up.
                        mode[0] = "timeout"
                        with self.assertRaises(ServeError):
                            run.run_scenario(yaml=big_yaml, timeout=0.05)
                        spilled_path_3 = captured_cmds[2]["scenario"]
                        self.assertIn(spilled_path_3, runner._temp_files)
                        self.assertTrue(pathlib.Path(spilled_path_3).exists())

                        run.stop()
                        run.wait()
                # Serve.close() unlinks the remaining temp file.
                self.assertFalse(pathlib.Path(spilled_path_3).exists())

    def test_run_scenario_refusals_run_ended_and_on_event_reentrancy(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_SCENARIO_BUSY,
            REASON_SCENARIO_CHECK_FAILED,
            REASON_SCENARIOS_NOT_ALLOWED,
        )

        seq = [2]
        action = ["refuse_not_allowed"]
        procs: list[_FakeProcess] = []

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-err", "id": cmd["id"],
                })
            elif name == "run_scenario":
                act = action[0]
                if act == "refuse_not_allowed":
                    # Interleave an unrelated refused step command first; must not affect pending run_scenario.
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 2, "run": cmd["run"],
                        "command": "step", "source": "stdin", "accepted": False,
                        "reason": "not-paused", "message": "not paused", "id": cmd["id"],
                    })
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 3, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIOS_NOT_ALLOWED, "message": "not allowed", "id": cmd["id"],
                    })
                elif act == "refuse_busy":
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 4, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_BUSY, "message": "busy", "id": cmd["id"],
                    })
                elif act == "refuse_null_cmd":
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 5, "run": cmd["run"],
                        "command": None, "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_CHECK_FAILED, "message": "check failed", "id": cmd["id"],
                    })
                elif act == "start_no_result":
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": next_seq(), "t_ms": 6, "run": cmd["run"],
                        "id": cmd["id"], "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                    })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 50, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })

        reentry_errors: dict[str, str] = {}
        active_run_holder: list[RunHandle] = []
        run_ready = threading.Event()
        checked_reentry = threading.Event()

        def on_event(ev: dict) -> None:
            if ev.get("event") == "heartbeat":
                run_ready.wait(timeout=scaled(5.0))
                run = active_run_holder[0]
                for key, fn in (
                    ("run_scenario", lambda: run.run_scenario(yaml="steps: []", timeout=5.0)),
                    ("wait_scenario", lambda: run.wait_scenario(timeout=5.0)),
                ):
                    try:
                        fn()
                        reentry_errors[key] = "unexpected-ok"
                    except ServeError as exc:
                        reentry_errors[key] = str(exc)
                checked_reentry.set()

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml", on_event=on_event) as runner:
                run = runner.start(allow_scenarios=True)
                active_run_holder.append(run)
                run_ready.set()

                # 1. Refusal reason propagation (active run, command="run_scenario" and command=None).
                action[0] = "refuse_not_allowed"
                with self.assertRaises(ServeError) as c1:
                    run.run_scenario(yaml="steps: []", timeout=5.0)
                self.assertEqual(c1.exception.reason, REASON_SCENARIOS_NOT_ALLOWED)

                action[0] = "refuse_busy"
                with self.assertRaises(ServeError) as c2:
                    run.run_scenario(yaml="steps: []", timeout=5.0)
                self.assertEqual(c2.exception.reason, REASON_SCENARIO_BUSY)

                action[0] = "refuse_null_cmd"
                with self.assertRaises(ServeError) as c3:
                    run.run_scenario(yaml="steps: []", timeout=5.0)
                self.assertEqual(c3.exception.reason, REASON_SCENARIO_CHECK_FAILED)

                # 2. on_event reentrancy guard for both run_scenario and wait_scenario.
                procs[0].stdout.push_event({"event": "heartbeat", "seq": next_seq(), "t_ms": 7})
                self.assertTrue(checked_reentry.wait(timeout=scaled(5.0)))
                self.assertIn("on_event", reentry_errors["run_scenario"])
                self.assertIn("on_event", reentry_errors["wait_scenario"])

                # 3. Scenario starts, then wait_scenario times out, then run ends without scenario_result.
                action[0] = "start_no_result"
                started = run.run_scenario(yaml="steps: []", wait=False, timeout=5.0)
                self.assertEqual(started["scenario_id"], 1)
                with self.assertRaises(ServeError) as to_ctx:
                    run.wait_scenario(1, timeout=0.05)
                self.assertIn("within", str(to_ctx.exception))

                cmd_count = len(procs[0].stdin.commands)
                with self.assertRaises(ValueError):
                    run.run_scenario(yaml="steps: []", id=-1, timeout=5.0)
                with self.assertRaises(ValueError):
                    run.run_scenario(yaml="steps: []", id=MAX_COMMAND_ID + 1, timeout=5.0)
                with self.assertRaises(ValueError):
                    runner._register_pending(-1, "status")
                with self.assertRaises(ValueError):
                    runner._register_pending(MAX_COMMAND_ID + 1, "status")
                with self.assertRaises(ValueError) as nan_ctx:
                    run.run_scenario(yaml="steps: []", timeout=float("nan"))
                self.assertIn("must not be NaN", str(nan_ctx.exception))
                with self.assertRaises(ValueError) as wait_nan_ctx:
                    run.wait_scenario(timeout=float("nan"))
                self.assertIn("must not be NaN", str(wait_nan_ctx.exception))
                self.assertEqual(len(procs[0].stdin.commands), cmd_count)

                run.stop()
                self.assertEqual(run.wait()["result"], "stopped")
                with self.assertRaises(ServeError) as ended_ctx:
                    run.wait_scenario(1, timeout=5.0)
                self.assertIn("ended without a scenario_result", str(ended_ctx.exception))

                # 4. Calling run_scenario after run has ended raises ServeError(reason="not-running").
                with self.assertRaises(ServeError) as post_ctx:
                    run.run_scenario(yaml="steps: []", timeout=5.0)
                self.assertEqual(post_ctx.exception.reason, "not-running")

    def test_launch_delegates_allow_scenarios_and_run_wait_scenario(self) -> None:
        seq = [2]

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-launch", "id": cmd["id"],
                })
            elif cmd["command"] == "run_scenario":
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": next_seq(), "t_ms": 5, "run": cmd["run"],
                    "id": cmd["id"], "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": next_seq(), "t_ms": 10, "run": cmd["run"],
                    "scenario_id": 1, "scenario": {"status": "passed"},
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 20, "run": cmd["run"],
                    "launcher_ends": True, "status": {"launcher_state": "ended"},
                    "result": {"result": "stopped", "ok": True},
                })
                proc.finish(0)

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Launch("/fake/launch", "sim.yaml", allow_scenarios=True) as launch:
                started = launch.run_scenario(yaml="vehicle_sil_scenario: 2\nsteps: []\n")
                self.assertEqual(started["scenario_id"], 1)
                res = launch.wait_scenario(1, timeout=5.0)
                self.assertEqual(res["scenario"]["status"], "passed")
                launch.stop()
                self.assertEqual(launch.wait(timeout=5.0)["result"], "stopped")
        run_cmds = [c for c in fake_proc.stdin.commands if c.get("command") == "run"]
        self.assertEqual(run_cmds[0]["intent"], {"allow_scenarios": True})

    def test_wait_for_event_state_running_before_run_scenario(self) -> None:
        seq = [2]
        seq_lock = threading.Lock()
        events_order: list[str] = []
        running_gate = threading.Event()
        wait_started = threading.Event()

        def next_seq() -> int:
            with seq_lock:
                v = seq[0]
                seq[0] += 1
                return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-wait", "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "state", "seq": next_seq(), "t_ms": 2, "run": "r-wait",
                    "phase": "waiting", "paused": True,
                })
            elif cmd["command"] == "run_scenario":
                events_order.append("run_scenario")
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": next_seq(), "t_ms": 10, "run": cmd["run"],
                    "id": cmd["id"], "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": next_seq(), "t_ms": 15, "run": cmd["run"],
                    "scenario_id": 1, "scenario": {"status": "passed"},
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 20, "run": cmd["run"],
                    "launcher_ends": True, "status": {"launcher_state": "ended"},
                    "result": {"result": "stopped", "ok": True},
                })
                proc.finish(0)

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Launch("/fake/launch", "sim.yaml", allow_scenarios=True) as launch:
                def emit_running() -> None:
                    self.assertTrue(wait_started.wait(timeout=5.0))
                    events_order.append("state:running")
                    fake_proc.stdout.push_event({
                        "event": "state", "seq": next_seq(), "t_ms": 5, "run": "r-wait",
                        "phase": "running", "paused": False,
                    })
                    running_gate.set()

                emitter = threading.Thread(target=emit_running, daemon=True)
                emitter.start()
                wait_started.set()
                ev_running = launch.wait_for_event("state", phase="running", timeout=5.0)
                emitter.join(timeout=5.0)
                self.assertTrue(running_gate.is_set())
                self.assertEqual(ev_running["phase"], "running")
                self.assertEqual(ev_running["t_ms"], 5)

                res = launch.run_scenario(yaml="vehicle_sil_scenario: 2\nsteps: []\n", wait=True, timeout=5.0)
                self.assertEqual(res["scenario"]["status"], "passed")
                self.assertEqual(events_order, ["state:running", "run_scenario"])
                launch.stop()
                self.assertEqual(launch.wait(timeout=5.0)["result"], "stopped")

        # Confirm the same pattern on resident Serve / RunHandle.
        seq[0] = 2
        serve_events_order: list[str] = []
        serve_running_gate = threading.Event()
        serve_wait_started = threading.Event()

        def serve_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-serve", "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "state", "seq": next_seq(), "t_ms": 2, "run": "r-serve",
                    "phase": "waiting", "paused": True,
                })
            elif cmd["command"] == "run_scenario":
                serve_events_order.append("run_scenario")
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": next_seq(), "t_ms": 10, "run": cmd["run"],
                    "id": cmd["id"], "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": next_seq(), "t_ms": 15, "run": cmd["run"],
                    "scenario_id": 1, "scenario": {"status": "passed"},
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 20, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })
            elif cmd["command"] == "quit":
                proc.finish(0)

        fake_serve_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], serve_handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_serve_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with runner.start(allow_scenarios=True) as run:
                    def emit_serve_running() -> None:
                        self.assertTrue(serve_wait_started.wait(timeout=5.0))
                        serve_events_order.append("state:running")
                        fake_serve_proc.stdout.push_event({
                            "event": "state", "seq": next_seq(), "t_ms": 6, "run": "r-serve",
                            "phase": "running", "paused": False,
                        })
                        serve_running_gate.set()

                    emitter2 = threading.Thread(target=emit_serve_running, daemon=True)
                    emitter2.start()
                    serve_wait_started.set()
                    ev_s = run.wait_for_event("state", phase="running", timeout=5.0)
                    emitter2.join(timeout=5.0)
                    self.assertTrue(serve_running_gate.is_set())
                    self.assertEqual(ev_s["phase"], "running")
                    self.assertEqual(ev_s["t_ms"], 6)

                    res_s = run.run_scenario(yaml="vehicle_sil_scenario: 2\nsteps: []\n", wait=True, timeout=5.0)
                    self.assertEqual(res_s["scenario"]["status"], "passed")
                    self.assertEqual(serve_events_order, ["state:running", "run_scenario"])

    def test_run_scenario_findings_pass_through_and_strict_refusal(self) -> None:
        from vehicle_sil_control.protocol import REASON_SCENARIO_CHECK_FAILED

        finding = {
            "severity": "warning",
            "code": "scenario-mixed-absent",
            "file": "mixed.yaml",
            "line": 3,
            "participant": None,
            "network": None,
            "message": "the step is skipped",
            "detail": None,
        }
        seq = [2]

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-diag", "id": cmd["id"],
                })
            elif name == "run_scenario":
                yaml_text = cmd.get("yaml") or ""
                if "strict_refuse" in yaml_text:
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 4, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_CHECK_FAILED, "message": finding["message"],
                        "id": cmd["id"], "findings": [dict(finding)],
                    })
                elif "plain_refuse" in yaml_text:
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 4, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_CHECK_FAILED, "message": "cannot read file",
                        "id": cmd["id"],
                    })
                elif "no_findings_field" in yaml_text:
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": next_seq(), "t_ms": 5, "run": cmd["run"],
                        "id": cmd["id"], "scenario_id": 3, "file": "<inline>", "name": None,
                        "steps": 1, "end_ms": 10,
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": next_seq(), "t_ms": 6, "run": cmd["run"],
                        "scenario_id": 3, "scenario": {"file": "<inline>", "status": "passed", "start_ms": 10},
                    })
                else:
                    sid = 1 if "first" in yaml_text else 2
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": next_seq(), "t_ms": 5, "run": cmd["run"],
                        "id": cmd["id"], "scenario_id": sid, "file": "mixed.yaml", "name": None,
                        "steps": 2, "end_ms": 110, "findings": [dict(finding)],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": next_seq(), "t_ms": 6, "run": cmd["run"],
                        "scenario_id": sid, "scenario": {"file": "mixed.yaml", "status": "passed", "start_ms": 10},
                    })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 9, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with runner.start(allow_scenarios=True) as run:
                    # 1. wait=False returns scenario_start with findings; wait_scenario returns a shallow copy
                    #    with findings without mutating raw run._events or _scenario_results.
                    started = run.run_scenario(yaml="first", wait=False, timeout=5.0)
                    self.assertEqual(started["findings"], [finding])
                    res1 = run.wait_scenario(1, timeout=5.0)
                    self.assertEqual(res1["findings"], [finding])
                    raw_res1 = [e for e in run.events if e.get("event") == "scenario_result" and e.get("scenario_id") == 1][0]
                    self.assertNotIn("findings", raw_res1)
                    res1["findings"][0]["code"] = "mutated"
                    self.assertEqual(started["findings"][0]["code"], "scenario-mixed-absent")

                    # 2. wait=True returns scenario_result copy with correlated findings from scenario_start.
                    res2 = run.run_scenario(yaml="second", wait=True, timeout=5.0)
                    self.assertEqual(res2["scenario_id"], 2)
                    self.assertEqual(res2["findings"], [finding])

                    # 3. scenario_start without a findings key defaults wait_scenario()["findings"] to [].
                    res3 = run.run_scenario(yaml="no_findings_field", wait=True, timeout=5.0)
                    self.assertEqual(res3["scenario_id"], 3)
                    self.assertEqual(res3["findings"], [])

                    # 4. Strict refusal propagates structured findings onto ServeError.findings.
                    with self.assertRaises(ServeError) as strict_ctx:
                        run.run_scenario(yaml="strict_refuse", wait=True, timeout=5.0)
                    self.assertEqual(strict_ctx.exception.reason, REASON_SCENARIO_CHECK_FAILED)
                    self.assertEqual(strict_ctx.exception.findings, [finding])

                    # 5. Refusal without findings defaults ServeError.findings to [].
                    with self.assertRaises(ServeError) as plain_ctx:
                        run.run_scenario(yaml="plain_refuse", wait=True, timeout=5.0)
                    self.assertEqual(plain_ctx.exception.reason, REASON_SCENARIO_CHECK_FAILED)
                    self.assertEqual(plain_ctx.exception.findings, [])

                    run.stop()
                    run.wait(timeout=5.0)

        # 6. Launch delegates run_scenario(wait=True) and ServeError.findings automatically.
        def launch_handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": 1, "t_ms": 1, "run": "r-l-diag", "id": cmd["id"],
                })
            elif name == "run_scenario":
                if "strict_refuse" in (cmd.get("yaml") or ""):
                    proc.stdout.push_event({
                        "event": "command", "seq": 2, "t_ms": 2, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_CHECK_FAILED, "message": finding["message"],
                        "id": cmd["id"], "findings": [dict(finding)],
                    })
                else:
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": 3, "t_ms": 3, "run": cmd["run"],
                        "id": cmd["id"], "scenario_id": 1, "file": "mixed.yaml", "name": None,
                        "steps": 1, "end_ms": 10, "findings": [dict(finding)],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": 4, "t_ms": 4, "run": cmd["run"],
                        "scenario_id": 1, "scenario": {"file": "mixed.yaml", "status": "passed", "start_ms": 10},
                    })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 5, "t_ms": 5, "run": cmd["run"],
                    "launcher_ends": True, "status": {"launcher_state": "ended"},
                    "result": {"result": "stopped", "ok": True},
                })
                proc.finish(0)

        fake_launch = _FakeProcess(["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"], launch_handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_launch):
            with Launch("/fake/launch", "sim.yaml", allow_scenarios=True) as launch:
                with self.assertRaises(ServeError) as l_ref:
                    launch.run_scenario(yaml="strict_refuse", wait=True, timeout=5.0)
                self.assertEqual(l_ref.exception.reason, REASON_SCENARIO_CHECK_FAILED)
                self.assertEqual(l_ref.exception.findings, [finding])
                l_res = launch.run_scenario(yaml="ok", wait=True, timeout=5.0)
                self.assertEqual(l_res["findings"], [finding])
                launch.stop()
                self.assertEqual(launch.wait(timeout=5.0)["result"], "stopped")

    def test_run_scenario_findings_mutation_isolation(self) -> None:
        import copy
        from vehicle_sil_control.protocol import REASON_SCENARIO_CHECK_FAILED

        expected_finding = {
            "severity": "warning",
            "code": "scenario-mixed-absent",
            "file": "tpl.yaml",
            "line": 7,
            "participant": None,
            "network": None,
            "message": "the step is skipped",
            "detail": None,
            "call_stack": [{"file": "call.yaml", "line": 3, "params": {"target": 50}}],
        }
        seq = [2]

        def next_seq() -> int:
            v = seq[0]
            seq[0] += 1
            return v

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            name = cmd["command"]
            if name == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": next_seq(), "t_ms": 1, "run": "r-iso", "id": cmd["id"],
                })
            elif name == "run_scenario":
                yaml_text = cmd.get("yaml") or ""
                if "strict_refuse" in yaml_text:
                    proc.stdout.push_event({
                        "event": "command", "seq": next_seq(), "t_ms": 4, "run": cmd["run"],
                        "command": "run_scenario", "source": "stdin", "accepted": False,
                        "reason": REASON_SCENARIO_CHECK_FAILED, "message": expected_finding["message"],
                        "id": cmd["id"], "findings": [copy.deepcopy(expected_finding)],
                    })
                else:
                    sid = int(yaml_text.split(":")[1])
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": next_seq(), "t_ms": 5, "run": cmd["run"],
                        "id": cmd["id"], "scenario_id": sid, "file": "call.yaml", "name": None,
                        "steps": 1, "end_ms": 10, "findings": [copy.deepcopy(expected_finding)],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": next_seq(), "t_ms": 6, "run": cmd["run"],
                        "scenario_id": sid, "scenario": {"file": "call.yaml", "status": "passed", "start_ms": 10},
                    })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": next_seq(), "t_ms": 9, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "ok": True},
                })

        # Probe 1: on_event mutating ev["findings"] (both nested call_stack mutation and .clear())
        # on scenario_start AND refused command cannot corrupt run.events, wait_scenario(), or ServeError.findings.
        def mutating_on_event(ev: dict) -> None:
            if ev.get("event") in ("scenario_start", "command") and isinstance(ev.get("findings"), list):
                if ev["findings"]:
                    ev["findings"][0]["call_stack"].append({"hacked_by": "on_event"})
                    ev["findings"][0]["call_stack"][0]["params"]["target"] = -999
                    ev["findings"][0]["code"] = "mutated-by-on-event"
                ev["findings"].clear()

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Serve("/fake/launch", "sim.yaml", on_event=mutating_on_event) as runner:
                with runner.start(allow_scenarios=True) as run:
                    # 1a. wait=True survives destructive on_event hook.
                    res1 = run.run_scenario(yaml="s:1", wait=True, timeout=5.0)
                    self.assertEqual(res1["findings"], [expected_finding])

                    # 1b. Strict refusal ServeError.findings survives destructive on_event hook,
                    #     and mutating ServeError.findings (including nested call_stack) does not touch run.events.
                    with self.assertRaises(ServeError) as ref_ctx:
                        run.run_scenario(yaml="strict_refuse", wait=True, timeout=5.0)
                    self.assertEqual(ref_ctx.exception.findings, [expected_finding])
                    ref_ctx.exception.findings[0]["call_stack"].append({"hacked_by": "error"})
                    ref_ctx.exception.findings[0]["call_stack"][0]["params"]["target"] = -1
                    ref_ctx.exception.findings.clear()
                    raw_ref = [
                        e for e in run.events
                        if e.get("event") == "command" and e.get("accepted") is False
                    ][0]
                    self.assertEqual(raw_ref["findings"], [expected_finding])

                    # Probe 2: wait=False caller mutating start["findings"] (nested + .clear())
                    # cannot corrupt wait_scenario() or run.events.
                    start2 = run.run_scenario(yaml="s:2", wait=False, timeout=5.0)
                    self.assertEqual(start2["findings"], [expected_finding])
                    start2["findings"][0]["call_stack"].append({"hacked_by": "wait_false"})
                    start2["findings"][0]["call_stack"][0]["params"]["target"] = -2
                    start2["findings"].clear()
                    res2 = run.wait_scenario(2, timeout=5.0)
                    self.assertEqual(res2["findings"], [expected_finding])
                    raw_start2 = [
                        e for e in run.events
                        if e.get("event") == "scenario_start" and e.get("scenario_id") == 2
                    ][0]
                    self.assertEqual(raw_start2["findings"], [expected_finding])

                    # Probe 3: mutating nested call_stack on wait=True / wait_scenario() result
                    # cannot corrupt run.events or repeated idempotent wait_scenario(sid) calls.
                    res3 = run.run_scenario(yaml="s:3", wait=True, timeout=5.0)
                    self.assertEqual(res3["findings"], [expected_finding])
                    res3["findings"][0]["call_stack"].append({"hacked_by": "wait_true"})
                    res3["findings"][0]["call_stack"][0]["params"]["target"] = -3
                    res3["findings"].clear()

                    raw_start3 = [
                        e for e in run.events
                        if e.get("event") == "scenario_start" and e.get("scenario_id") == 3
                    ][0]
                    self.assertEqual(raw_start3["findings"], [expected_finding])
                    res3_again = run.wait_scenario(3, timeout=5.0)
                    self.assertEqual(res3_again["findings"], [expected_finding])

                    run.stop()
                    run.wait(timeout=5.0)

    def test_can_max_bytes_forwarded_and_validated(self) -> None:
        from vehicle_sil_control.serve import _build_run_intent

        intent = _build_run_intent(record_can=True, can_max_bytes=131_072)
        self.assertEqual(intent, {"record_can": True, "can_max_bytes": 131_072})
        self.assertEqual(_build_run_intent(can_max_bytes=65_536), {"can_max_bytes": 65_536})
        self.assertEqual(_build_run_intent(can_max_bytes=4_294_967_296), {"can_max_bytes": 4_294_967_296})

        for bad_type in (True, False, "65536", 65536.5):
            with self.assertRaises(TypeError):
                _build_run_intent(can_max_bytes=bad_type)  # type: ignore[arg-type]
        for bad_val in (0, -1, 65_535, 4_294_967_297):
            with self.assertRaises(ValueError):
                _build_run_intent(can_max_bytes=bad_val)

        # Launch rejects --can-max-bytes in host arguments
        with self.assertRaises(ValueError) as ctx:
            Launch("/fake/launch", "sim.yaml", arguments=["--can-max-bytes=131072"])
        self.assertIn("can_max_bytes=", str(ctx.exception))

        # Launch forwards can_max_bytes into serve run intent
        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": 1, "t_ms": 1, "run": "r-can", "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "result", "seq": 2, "t_ms": 5, "run": "r-can",
                    "launcher_ends": True, "status": {"launcher_state": "ended"},
                    "result": {"result": "passed", "ok": True},
                })
                proc.finish(0)

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Launch("/fake/launch", "sim.yaml", record_can=True, can_max_bytes=131_072) as launch:
                self.assertEqual(launch.wait(timeout=5.0)["result"], "passed")
        run_cmds = [c for c in fake_proc.stdin.commands if c.get("command") == "run"]
        self.assertEqual(run_cmds[0]["intent"], {"record_can": True, "can_max_bytes": 131_072})

    def test_ms_arguments_sim_time_stop_at_and_validation(self) -> None:
        from vehicle_sil_control import ms, ns, s
        from vehicle_sil_control.protocol import STEP_MS_MAX
        from vehicle_sil_control.serve import _build_run_intent

        # Per-run timing arguments accept int ms and whole-millisecond SimTime, normalizing to int ms.
        self.assertEqual(
            _build_run_intent(stop_at_ms=ms(500), late_tolerance_ms=ms(25), record_after_fail_ms=s(1)),
            {"stop_at_ms": 500, "late_tolerance_ms": 25, "record_after_fail_ms": 1000},
        )
        self.assertEqual(
            _build_run_intent(stop_at=s(1.5), late_tolerance_ms=ms(0), record_after_fail_ms=ms(1)),
            {"stop_at_ms": 1500, "late_tolerance_ms": 0, "record_after_fail_ms": 1},
        )
        self.assertEqual(_build_run_intent(stop_at=250), {"stop_at_ms": 250})

        # Passing both stop_at and stop_at_ms raises ValueError.
        with self.assertRaises(ValueError):
            _build_run_intent(stop_at=ms(500), stop_at_ms=500)
        with self.assertRaises(ValueError):
            _build_run_intent(stop_at=500, stop_at_ms=ms(500))

        # Sub-millisecond SimTime values are rejected with ValueError (no silent truncation/rounding).
        for kw in ("stop_at", "stop_at_ms", "late_tolerance_ms", "record_after_fail_ms"):
            for sub_ms in (ns(1), ns(500), ms(0.5), ms(1.5), ns(-500)):
                with self.subTest(phase="sub_ms", kw=kw, sample=sub_ms):
                    with self.assertRaises(ValueError) as ctx:
                        _build_run_intent(**{kw: sub_ms})
                    self.assertIn("whole milliseconds", str(ctx.exception))

        # Out-of-range int and SimTime values raise ValueError.
        for kw in ("stop_at", "stop_at_ms"):
            for bad_val in (0, -1, ms(0), ms(-10), STEP_MS_MAX + 1, ms(STEP_MS_MAX + 1)):
                with self.subTest(phase="range_stop", kw=kw, bad_val=bad_val):
                    with self.assertRaises(ValueError):
                        _build_run_intent(**{kw: bad_val})
        for bad_val in (-1, ms(-1), STEP_MS_MAX + 1, ms(STEP_MS_MAX + 1)):
            with self.subTest(phase="range_late_tol", bad_val=bad_val):
                with self.assertRaises(ValueError):
                    _build_run_intent(late_tolerance_ms=bad_val)
        for bad_val in (0, -5, ms(0), ms(-5), 600_001, s(601)):
            with self.subTest(phase="range_raf", bad_val=bad_val):
                with self.assertRaises(ValueError):
                    _build_run_intent(record_after_fail_ms=bad_val)

        # Invalid types, conflicts, and host *_ms SimTime rejection fail before spawning subprocesses.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
            with self.assertRaises(ValueError):
                Launch("/fake/launch", "sim.yaml", stop_at=ms(500), stop_at_ms=500)
            with self.assertRaises(ValueError):
                Launch("/fake/launch", "sim.yaml", request="bench.json", stop_at=ms(500))
            with self.assertRaises(ValueError):
                Launch("/fake/launch", "sim.yaml", stop_at=ns(500))
            for kw in ("stop_at", "stop_at_ms", "late_tolerance_ms", "record_after_fail_ms"):
                for bad in (True, False, 500.0, "500"):
                    with self.assertRaises(TypeError) as ctx:
                        Launch("/fake/launch", "sim.yaml", **{kw: bad})  # type: ignore[arg-type]
                    self.assertIn(f"{kw} must be an int (milliseconds) or SimTime", str(ctx.exception))

            # Host wall-clock *_ms arguments on Serve and Launch still reject SimTime before spawn.
            for kw in (
                "timeout_ms",
                "describe_timeout_ms",
                "participant_start_timeout_ms",
                "participant_stop_timeout_ms",
                "events_stall_ms",
            ):
                with self.subTest(phase="host_ms_simtime", kw=kw):
                    for cls in (Serve, Launch):
                        with self.assertRaises(TypeError) as ctx:
                            cls("/fake/launch", "sim.yaml", **{kw: s(5)})  # type: ignore[arg-type]
                        msg = str(ctx.exception)
                        self.assertIn(f"{kw} must be an int (milliseconds)", msg)
                        self.assertIn("SimTime(5000 ms)", msg)
            popen_mock.assert_not_called()

        # Launch forwards SimTime stop_at / late_tolerance_ms / record_after_fail_ms as int ms.
        def launch_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": 2, "t_ms": 2, "run": "r-l-ms", "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "result", "seq": 3, "t_ms": 5, "run": "r-l-ms",
                    "launcher_ends": True,
                    "status": {"instance": "0123456789abcdef", "status_rev": 1, "launcher_state": "ending"},
                    "result": {"result": "passed", "ok": True},
                })
                proc.finish(0)

        fake_launch_proc = _FakeProcess(
            ["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"],
            launch_handler,
        )
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_launch_proc):
            with Launch(
                "/fake/launch",
                "sim.yaml",
                stop_at=s(2),
                late_tolerance_ms=ms(15),
                record_after_fail_ms=ms(400),
            ) as launch:
                self.assertEqual(launch.wait(timeout=5.0)["result"], "passed")
        launch_cmds = [c for c in fake_launch_proc.stdin.commands if c.get("command") == "run"]
        self.assertEqual(
            launch_cmds[0]["intent"],
            {"stop_at_ms": 2000, "late_tolerance_ms": 15, "record_after_fail_ms": 400},
        )

        # Serve.start() accepts both int ms and SimTime (and stop_at alias), rejecting sub-ms/conflicts.
        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start", "seq": 2, "t_ms": 2, "run": f"r-ms-{cmd['id']}", "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "result", "seq": 3, "t_ms": 5, "run": f"r-ms-{cmd['id']}",
                    "launcher_ends": False,
                    "status": {"instance": "0123456789abcdef", "status_rev": 1, "launcher_state": "ready"},
                    "result": {"result": "passed", "ok": True},
                })

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Serve("/fake/launch", "sim.yaml") as srv:
                with self.assertRaises(ValueError):
                    srv.start(stop_at=ms(500), stop_at_ms=500)
                with self.assertRaises(ValueError):
                    srv.start(stop_at=ns(500))
                with self.assertRaises(ValueError):
                    srv.start(late_tolerance_ms=ms(1.5))
                with self.assertRaises(ValueError):
                    srv.start(record_after_fail_ms=ns(100))

                run1 = srv.start(stop_at_ms=500, late_tolerance_ms=25, record_after_fail_ms=300)
                self.assertEqual(run1.wait(timeout=5.0)["result"], "passed")
                run2 = srv.start(stop_at=s(1), late_tolerance_ms=ms(25), record_after_fail_ms=ms(300))
                self.assertEqual(run2.wait(timeout=5.0)["result"], "passed")
                run3 = srv.start(stop_at_ms=ms(750))
                self.assertEqual(run3.wait(timeout=5.0)["result"], "passed")
        run_cmds = [c for c in fake_proc.stdin.commands if c.get("command") == "run"]
        self.assertEqual(
            [c["intent"] for c in run_cmds],
            [
                {"stop_at_ms": 500, "late_tolerance_ms": 25, "record_after_fail_ms": 300},
                {"stop_at_ms": 1000, "late_tolerance_ms": 25, "record_after_fail_ms": 300},
                {"stop_at_ms": 750},
            ],
        )

    def test_serve_reply_and_execution_status_symmetry(self) -> None:
        state_box = {
            "launcher_state": "unprepared",
            "eligibility": {"eligible": False},
            "active_run_id": None,
        }

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                proc.stdout.push_event({
                    "event": "status",
                    "seq": 10,
                    "t_ms": 2,
                    "id": cmd["id"],
                    "instance": "0123456789abcdef",
                    "status_rev": 2,
                    **state_box,
                })
            elif cmd["command"] == "prepare":
                state_box["launcher_state"] = "ready"
                state_box["eligibility"] = {"eligible": True}
                proc.stdout.push_event({
                    "event": "prepare",
                    "seq": 11,
                    "t_ms": 3,
                    "id": cmd["id"],
                    "accepted": True,
                    "status": {
                        "instance": "0123456789abcdef",
                        "status_rev": 3,
                        **state_box,
                    },
                    "metadata": {"participants": ["Engine"], "file_sha256": "abc"},
                    "findings": [],
                })

        fake_proc = _FakeProcess(["/fake/launch", "serve", "--", "sim.yaml"], handler)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=fake_proc):
            with Serve("/fake/launch", "sim.yaml") as srv:
                st0 = srv.status()
                self.assertIsInstance(st0, ServeReply)
                self.assertIsInstance(st0, dict)
                self.assertEqual(st0["launcher_state"], "unprepared")
                self.assertEqual(st0.launcher_state, "unprepared")
                self.assertFalse(st0.prepared)
                self.assertIsNone(st0.active_run_id)
                self.assertEqual(json.loads(json.dumps(st0)), dict(st0))
                self.assertNotIn("event", st0.execution_status)
                self.assertNotIn("seq", st0.execution_status)
                self.assertNotIn("t_ms", st0.execution_status)
                self.assertNotIn("id", st0.execution_status)
                self.assertEqual(execution_status(st0), st0.execution_status)

                prep = srv.prepare()
                self.assertIsInstance(prep, ServeReply)
                self.assertIsInstance(prep, dict)
                self.assertTrue(prep["accepted"])
                self.assertEqual(prep["status"]["launcher_state"], "ready")
                self.assertEqual(prep.launcher_state, "ready")
                self.assertTrue(prep.prepared)
                self.assertIsNone(prep.active_run_id)
                self.assertEqual(json.loads(json.dumps(prep)), dict(prep))
                self.assertEqual(prep.execution_status, prep["status"])
                self.assertEqual(execution_status(prep), prep.execution_status)

                # Mutating returned execution_status copy does not mutate ServeReply.
                copy_st = prep.execution_status
                copy_st["launcher_state"] = "mutated"
                self.assertEqual(prep.launcher_state, "ready")

                state_box["launcher_state"] = "running"
                state_box["active_run_id"] = "run-42"
                st_run = srv.status()
                self.assertEqual(st_run.launcher_state, "running")
                self.assertTrue(st_run.prepared)
                self.assertEqual(st_run.active_run_id, "run-42")
                self.assertEqual(st_run["active_run_id"], "run-42")

        # Direct ServeReply / execution_status edge cases across all LauncherStates & event shapes.
        self.assertFalse(ServeReply({"event": "status", "launcher_state": "cold_only", "eligibility": {"eligible": False}}).prepared)
        self.assertFalse(ServeReply({"event": "status", "launcher_state": "preparing", "eligibility": {"eligible": True}}).prepared)
        self.assertFalse(ServeReply({"event": "status", "launcher_state": "contaminated", "eligibility": {"eligible": True}}).prepared)
        self.assertFalse(ServeReply({"event": "status", "launcher_state": "ending", "eligibility": {"eligible": True}}).prepared)
        self.assertFalse(ServeReply({"event": "status", "launcher_state": "running", "eligibility": {"eligible": False}, "active_run_id": "r1"}).prepared)
        self.assertTrue(ServeReply({"event": "prepare", "accepted": True, "status": {"launcher_state": "ready"}}).prepared)
        self.assertEqual(
            execution_status({"event": "result", "seq": 9, "run": "r1", "status": {"launcher_state": "ready"}}),
            {"launcher_state": "ready"},
        )
        self.assertEqual(execution_status({"event": "prepare", "accepted": False}), {})
        self.assertEqual(execution_status({"launcher_state": "ready", "active_run_id": None}), {"launcher_state": "ready", "active_run_id": None})
        with self.assertRaises(TypeError):
            execution_status("not-a-mapping")  # type: ignore[arg-type]

    def test_params_require_scenario_or_allow_scenarios_guidance(self) -> None:
        from vehicle_sil_control.serve import _build_run_intent

        # Non-empty params without scenario or allow_scenarios fails early with clear guidance.
        for bad_call in (
            lambda: _build_run_intent(params={"k": 1}),
            lambda: _build_run_intent(intent={"params": {"k": 1}}),
        ):
            with self.assertRaises(ValueError) as ctx:
                bad_call()
            msg = str(ctx.exception)
            self.assertIn("${name}", msg)
            self.assertIn("scenario=", msg)
            self.assertIn("allow_scenarios=True", msg)
            self.assertIn("role: parameter", msg)
            self.assertIn("start_paused=True", msg)
            self.assertIn("run.control()", msg)

        # Serve.start and Launch fail before spawning a subprocess when params lack scenario/allow_scenarios.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
            with self.assertRaises(ValueError) as launch_ctx:
                Launch("/fake/launch", "sim.yaml", params={"k": 1})
            self.assertIn("role: parameter", str(launch_ctx.exception))
            popen_mock.assert_not_called()

        def _ready_handler(proc: _FakeProcess, cmd: dict) -> None:
            pass

        with mock.patch(
            "vehicle_sil_control.serve.subprocess.Popen",
            side_effect=lambda cmd, **kw: _FakeProcess(cmd, _ready_handler),
        ):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with self.assertRaises(ValueError) as serve_ctx:
                    runner.start(params={"k": 1})
                msg = str(serve_ctx.exception)
                self.assertIn("${name}", msg)
                self.assertIn("role: parameter", msg)
                self.assertIn("start_paused=True", msg)
                self.assertIn("run.control()", msg)

        # Empty params, params + scenario, params + allow_scenarios, and request= are all allowed.
        self.assertEqual(_build_run_intent(params={}), {"params": {}})
        self.assertEqual(_build_run_intent(scenario="s.yaml", params={"k": 1}), {"scenario": "s.yaml", "params": {"k": 1}})
        self.assertEqual(_build_run_intent(allow_scenarios=True, params={"k": 1}), {"params": {"k": 1}, "allow_scenarios": True})
        self.assertIsNone(_build_run_intent(request="req.json"))


def _make_valid_timeline_dict(
    *,
    tag: str = "run-A",
    value: float = 100.0,
    scenario_status: str = "passed",
    can_log: dict | None = None,
) -> dict:
    doc: dict = {
        "vehicle_sil_timeline": 3,
        "vehicle_sil": __version__,
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenario.yaml",
            "name": tag,
            "status": scenario_status,
            "over_at_ms": 50,
            "end_ms": None,
        },
        "recorded_to_ms": 50,
        "variables": [
            {
                "name": "Engine.rpm",
                "type": "f64",
                "unit": "rpm",
                "written": False,
                "watched": True,
                "recorded": True,
            }
        ],
        "steps": [],
        "series": [
            {
                "variable": "Engine.rpm",
                "source": "sampled",
                "encoding": "changes",
                "first_ms": 0,
                "last_ms": 50,
                "samples": 2,
                "points": [[0, value], [50, value]],
            }
        ],
        "lines": [],
        "findings": [],
        "events": [],
        "limits": {
            "points_per_series": 100000,
            "points_total": 1000000,
            "dropped": [],
        },
    }
    if can_log is not None:
        doc["can_log"] = can_log
    return doc


def _write_timeline_bytes(path: pathlib.Path, raw: bytes) -> dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


class TimelineAttributionUnitTest(unittest.TestCase):
    """R1 + R2 attribution verification unit tests for RunHandle.timeline() and Launch.timeline()."""

    def _run_with_result(
        self,
        result_payload: dict,
        *,
        use_launch: bool = False,
        hold_before_result: threading.Event | None = None,
        crash_without_result: bool = False,
    ):
        seq = [2]

        def next_seq() -> int:
            val = seq[0]
            seq[0] += 1
            return val

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = f"0123456789abcdef-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": next_seq(), "t_ms": 2, "run": run_id, "id": cmd["id"]})

                def emit() -> None:
                    if hold_before_result is not None:
                        hold_before_result.wait(timeout=scaled(10.0))
                    if crash_without_result:
                        if proc.stderr is not None:
                            proc.stderr.push_raw(b"child crashed mid-run\n")
                        proc.finish(7)
                        return
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": next_seq(),
                        "t_ms": 3,
                        "run": run_id,
                        "launcher_ends": use_launch,
                        "status": {"launcher_state": "ready", "active_run_id": None, "last_run_id": run_id},
                        "result": dict(result_payload),
                    })
                    if use_launch:
                        proc.finish(0)

                if hold_before_result is not None:
                    threading.Thread(target=emit, daemon=True).start()
                else:
                    emit()
            elif cmd["command"] == "stop" and hold_before_result is not None:
                hold_before_result.set()

        return handler

    def test_r1_active_eof_no_timeline_write_error_path_mismatch_and_scenario_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_a = tmp_dir / "shared.timeline.json"
            raw_a = json.dumps(_make_valid_timeline_dict(tag="run-A", value=111.0)).encode("utf-8")
            digest_a = _write_timeline_bytes(tl_a, raw_a)

            # 1. Active run before result -> run-not-finished (never reads stale Run A file).
            gate = threading.Event()
            res_ok = {"result": "passed", "timeline": str(tl_a), "timeline_content": digest_a}
            handler_hold = self._run_with_result(res_ok, hold_before_result=gate)
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler_hold)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=tl_a)
                    with self.assertRaises(ServeError) as active_ctx:
                        run.timeline()
                    self.assertEqual(active_ctx.exception.reason, "run-not-finished")
                    gate.set()
                    run.wait()
                    tl_loaded = run.timeline()
                    self.assertEqual(tl_loaded.scenario["name"], "run-A")  # type: ignore[index]
                # Still readable via RunHandle after Serve closes.
                self.assertEqual(run.timeline().scenario["name"], "run-A")  # type: ignore[index]

            # 2. Child EOF / crash without result (both Serve and Launch) -> no-result, Run A untouched.
            gate_eof = threading.Event()
            handler_eof = self._run_with_result({}, hold_before_result=gate_eof, crash_without_result=True)
            with mock.patch(
                "vehicle_sil_control.serve.subprocess.Popen",
                side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler_eof, stderr_pipe=True),
            ):
                with Serve("/fake/launch", "sim.yaml", stderr=subprocess.PIPE) as runner:
                    run = runner.start(timeline=tl_a)
                    gate_eof.set()
                    with self.assertRaises(ServeError):
                        run.wait()
                    with self.assertRaises(ServeError) as eof_ctx:
                        run.timeline()
                    self.assertEqual(eof_ctx.exception.reason, "no-result")
                    self.assertIn("exit code 7", str(eof_ctx.exception))
            self.assertEqual(tl_a.read_bytes(), raw_a)

            gate_eof_l = threading.Event()
            handler_eof_l = self._run_with_result({}, use_launch=True, hold_before_result=gate_eof_l, crash_without_result=True)
            with mock.patch(
                "vehicle_sil_control.serve.subprocess.Popen",
                side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler_eof_l, stderr_pipe=True),
            ):
                with Launch("/fake/launch", "sim.yaml", timeline=tl_a, stderr=subprocess.PIPE) as launch:
                    gate_eof_l.set()
                    with self.assertRaises(LaunchError):
                        launch.wait()
                    with self.assertRaises(LaunchError) as l_eof_ctx:
                        launch.timeline()
                    self.assertIsInstance(l_eof_ctx.exception, ServeError)
                    self.assertEqual(l_eof_ctx.exception.reason, "no-result")  # type: ignore[attr-defined]
            self.assertEqual(tl_a.read_bytes(), raw_a)

            # 3. Startup failure does not delete pre-existing Run A file.
            def fail_startup(cmd, **kw):
                proc = _FakeProcess(cmd, auto_hello=False)
                proc.finish(2)
                return proc

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fail_startup):
                with self.assertRaises(ServeError):
                    Launch("/fake/launch", "sim.yaml", timeline=tl_a)
            self.assertEqual(tl_a.read_bytes(), raw_a)

            # 4. Various R1 failure results with pre-existing Run A file on disk.
            r1_cases = [
                ("no_request", None, {"result": "passed", "timeline": None}, "no-timeline"),
                ("check_failed", tl_a, {"result": "check_failed", "timeline": None}, "no-timeline"),
                ("usage", tl_a, {"result": "usage", "timeline": None}, "no-timeline"),
                ("unreadable", tl_a, {"result": "unreadable", "timeline": None}, "no-timeline"),
                ("interrupted_empty", tl_a, {"result": "interrupted", "timeline": ""}, "no-timeline"),
                (
                    "setup_failed_unrelated",
                    tl_a,
                    {
                        "result": "setup_failed",
                        "timeline": None,
                        "findings": [{"severity": "error", "code": "setup", "message": "cannot set up the simulation: the control server cannot be started"}],
                    },
                    "no-timeline",
                ),
                (
                    "setup_failed_unrelated_path_mentions_timeline",
                    tl_a,
                    {
                        "result": "setup_failed",
                        "timeline": None,
                        "findings": [
                            {
                                "severity": "error",
                                "code": "setup",
                                "message": "cannot set up the simulation: cannot write the log /tmp/timeline_test/engine.log: check --log-dir",
                            }
                        ],
                    },
                    "no-timeline",
                ),
                (
                    "setup_failed_timeline_open",
                    tl_a,
                    {
                        "result": "setup_failed",
                        "timeline": None,
                        "findings": [{"severity": "error", "code": "setup", "message": f"cannot set up the simulation: cannot write the timeline {tl_a}"}],
                    },
                    "timeline-write",
                ),
                (
                    "setup_failed_canlog_open",
                    tl_a,
                    {
                        "result": "setup_failed",
                        "timeline": None,
                        "findings": [{"severity": "error", "code": "setup", "message": "cannot set up the simulation: cannot write the CAN log /ro/x.canlog"}],
                    },
                    "timeline-write",
                ),
                (
                    "timeline_write_with_file_present",
                    tl_a,
                    {
                        "result": "passed",
                        "timeline": str(tl_a),
                        "findings": [{"severity": "error", "code": "timeline-write", "message": "CAN sidecar write failed"}],
                    },
                    "timeline-write",
                ),
                (
                    "timeline_write_in_check_findings",
                    tl_a,
                    {
                        "result": "passed",
                        "timeline": str(tl_a),
                        "timeline_content": digest_a,
                        "check": {"findings": [{"severity": "error", "code": "timeline-write", "message": "disk full"}]},
                    },
                    "timeline-write",
                ),
                (
                    "path_mismatch",
                    tl_a,
                    {"result": "passed", "timeline": str(tmp_dir / "other.timeline.json"), "timeline_content": digest_a},
                    "timeline-path-mismatch",
                ),
                (
                    "invalid_timeline_type",
                    tl_a,
                    {"result": "passed", "timeline": 123, "timeline_content": digest_a},
                    "unverified-timeline",
                ),
                (
                    "invalid_timeline_nul",
                    tl_a,
                    {"result": "passed", "timeline": f"{tl_a}\x00evil", "timeline_content": digest_a},
                    "unverified-timeline",
                ),
            ]
            for label, tl_arg, payload, expected_reason in r1_cases:
                with self.subTest(case=label):
                    h = self._run_with_result(payload)
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h)):
                        with Serve("/fake/launch", "sim.yaml") as runner:
                            run = runner.start(timeline=tl_arg)
                            run.wait()
                            with self.assertRaises(ServeError) as ctx:
                                run.timeline()
                            self.assertEqual(ctx.exception.reason, expected_reason, str(ctx.exception))
                    self.assertEqual(tl_a.read_bytes(), raw_a)

            # 5. Scenario FAIL (result == "failed") where recording succeeded MUST succeed!
            tl_fail = tmp_dir / "failed_scenario.timeline.json"
            raw_fail = json.dumps(_make_valid_timeline_dict(tag="failed-case", value=42.0, scenario_status="failed")).encode("utf-8")
            digest_fail = _write_timeline_bytes(tl_fail, raw_fail)
            res_fail = {
                "result": "failed",
                "ok": False,
                "timeline": str(tl_fail),
                "timeline_content": digest_fail,
                "findings": [{"severity": "error", "code": "scenario-failed", "message": "step 1 failed"}],
            }
            for use_launch in (False, True):
                with self.subTest(scenario_fail_launch=use_launch):
                    h_fail = self._run_with_result(res_fail, use_launch=use_launch)
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_fail)):
                        if use_launch:
                            with Launch("/fake/launch", "sim.yaml", timeline=tl_fail) as launch:
                                self.assertEqual(launch.wait()["result"], "failed")
                                tl = launch.timeline()
                        else:
                            with Serve("/fake/launch", "sim.yaml") as runner:
                                run = runner.start(timeline=tl_fail)
                                self.assertEqual(run.wait()["result"], "failed")
                                tl = run.timeline()
                        self.assertEqual(tl.scenario["name"], "failed-case")  # type: ignore[index]
                        self.assertEqual(tl.scenario["status"], "failed")  # type: ignore[index]

    def test_effective_cwd_pinning_survives_parent_os_chdir(self) -> None:
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp).resolve()
            base_dir = tmp_dir / "base"
            sub_dir = base_dir / "sub"
            abs_dir = tmp_dir / "abs_work"
            decoy_dir = tmp_dir / "decoy"
            decoy_sub_dir = decoy_dir / "sub"
            ext_dir = tmp_dir / "external"
            for d in (base_dir, sub_dir, abs_dir, decoy_dir, decoy_sub_dir, ext_dir):
                d.mkdir(parents=True, exist_ok=True)

            # Put decoy files at the same relative names under decoy_dir and decoy_dir/sub.
            decoy_bytes = json.dumps(_make_valid_timeline_dict(tag="DECOY", value=999.0)).encode("utf-8")
            (decoy_dir / "out.timeline.json").write_bytes(decoy_bytes)
            (decoy_sub_dir / "out.timeline.json").write_bytes(decoy_bytes)

            modes = [
                ("cwd_none_rel_tl", None, base_dir, "out.timeline.json", "./out.timeline.json"),
                ("cwd_rel_rel_tl", "sub", sub_dir, "out.timeline.json", "nested/../out.timeline.json"),
                ("cwd_abs_rel_tl", str(abs_dir), abs_dir, "out.timeline.json", "out.timeline.json"),
                ("cwd_rel_abs_tl", "sub", ext_dir, str(ext_dir / "abs.timeline.json"), str(ext_dir / "abs.timeline.json")),
            ]
            try:
                for label, cwd_arg, target_dir, req_tl, res_tl in modes:
                    for chdir_stage in ("after_init", "after_start", "after_wait"):
                        with self.subTest(mode=label, stage=chdir_stage):
                            os.chdir(base_dir)
                            actual_file = target_dir / pathlib.Path(req_tl).name
                            raw = json.dumps(_make_valid_timeline_dict(tag=f"{label}-{chdir_stage}", value=12.5)).encode("utf-8")
                            digest = _write_timeline_bytes(actual_file, raw)
                            res_payload = {"result": "passed", "timeline": res_tl, "timeline_content": digest}

                            seen_popen_cwd: list[object] = []
                            h = self._run_with_result(res_payload)

                            def fake_popen(cmd, **kw):
                                seen_popen_cwd.append(kw.get("cwd"))
                                return _FakeProcess(cmd, h)

                            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen):
                                with Serve("/fake/launch", "sim.yaml", cwd=cwd_arg) as runner:
                                    if chdir_stage == "after_init":
                                        os.chdir(decoy_dir)
                                    run = runner.start(timeline=req_tl)
                                    if chdir_stage == "after_start":
                                        os.chdir(decoy_dir)
                                    run.wait()
                                    if chdir_stage == "after_wait":
                                        os.chdir(decoy_dir)
                                    tl = run.timeline()
                                    self.assertEqual(tl.scenario["name"], f"{label}-{chdir_stage}")  # type: ignore[index]
                                    self.assertEqual(tl.source_path, actual_file)
                            self.assertEqual(seen_popen_cwd, [cwd_arg])

                # Also verify Launch with relative cwd + chdir before timeline().
                os.chdir(base_dir)
                launch_file = sub_dir / "launch_rel.timeline.json"
                raw_l = json.dumps(_make_valid_timeline_dict(tag="launch-chdir")).encode("utf-8")
                digest_l = _write_timeline_bytes(launch_file, raw_l)
                (decoy_sub_dir / "launch_rel.timeline.json").write_bytes(decoy_bytes)
                h_l = self._run_with_result(
                    {"result": "passed", "timeline": "launch_rel.timeline.json", "timeline_content": digest_l},
                    use_launch=True,
                )
                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_l)):
                    with Launch("/fake/launch", "sim.yaml", cwd="sub", timeline="launch_rel.timeline.json") as launch:
                        os.chdir(decoy_dir)
                        launch.wait()
                        tl_l = launch.timeline()
                        self.assertEqual(tl_l.scenario["name"], "launch-chdir")  # type: ignore[index]
                        self.assertEqual(tl_l.source_path, launch_file)
            finally:
                os.chdir(orig_cwd)

    def test_r2_digest_verification_same_size_swap_malformed_and_strict_utf8(self) -> None:
        from vehicle_sil_control import TimelineError

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "shared.timeline.json"

            # Same-length JSON payloads for Run A and Run B (including matching valid can_log metadata).
            can_meta_a = {
                "format": 1, "max_bytes": 65536, "total_frames": 2, "retained_frames": 2,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 2,
                "oldest_ms": 10.0, "latest_ms": 20.0, "bytes": 128, "sha256": "a" * 64,
            }
            can_meta_b = dict(can_meta_a, sha256="b" * 64)
            raw_a = json.dumps(_make_valid_timeline_dict(tag="run-AAAA", value=100.0, can_log=can_meta_a)).encode("utf-8")
            raw_b = json.dumps(_make_valid_timeline_dict(tag="run-BBBB", value=200.0, can_log=can_meta_b)).encode("utf-8")
            self.assertEqual(len(raw_a), len(raw_b), "same-length fixture precondition")
            self.assertNotEqual(raw_a, raw_b)

            digest_a = _write_timeline_bytes(tl_path, raw_a)
            digest_b = {"bytes": len(raw_b), "sha256": hashlib.sha256(raw_b).hexdigest()}

            results_queue = [
                {"result": "passed", "timeline": str(tl_path), "timeline_content": digest_a},
                {"result": "passed", "timeline": str(tl_path), "timeline_content": digest_b},
                {"result": "passed", "timeline": str(tl_path), "timeline_content": digest_b},  # identical re-output
            ]
            run_idx = [0]

            def seq_handler(proc: _FakeProcess, cmd: dict) -> None:
                if cmd["command"] == "run":
                    idx = run_idx[0]
                    run_idx[0] += 1
                    rid = f"0123456789abcdef-{idx + 1}"
                    proc.stdout.push_event({"event": "run_start", "seq": 10 + idx * 2, "t_ms": 2, "run": rid, "id": cmd["id"]})
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 11 + idx * 2,
                        "t_ms": 3,
                        "run": rid,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": results_queue[idx],
                    })

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, seq_handler)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run_a = runner.start(timeline=tl_path)
                    run_a.wait()
                    self.assertEqual(run_a.timeline().scenario["name"], "run-AAAA")  # type: ignore[index]

                    # Overwrite with Run B of EXACT SAME BYTE LENGTH.
                    tl_path.write_bytes(raw_b)
                    run_b = runner.start(timeline=tl_path)
                    run_b.wait()

                    # Run A's handle MUST reject Run B's file (SHA-256 mismatch), while Run B succeeds.
                    with self.assertRaises(ServeError) as same_len_ctx:
                        run_a.timeline()
                    self.assertEqual(same_len_ctx.exception.reason, "record-replaced")
                    self.assertIn("sha256 mismatch", str(same_len_ctx.exception))
                    self.assertEqual(run_b.timeline().scenario["name"], "run-BBBB")  # type: ignore[index]

                    # Identical re-output (Run C has exact same bytes as Run B): both B and C succeed.
                    run_c = runner.start(timeline=tl_path)
                    run_c.wait()
                    self.assertEqual(run_b.timeline().scenario["name"], "run-BBBB")  # type: ignore[index]
                    self.assertEqual(run_c.timeline().scenario["name"], "run-BBBB")  # type: ignore[index]

                    # Overwrite with different size (larger, smaller, 0 bytes) -> record-replaced before read.
                    for bad_bytes in (raw_b + b" ", raw_b[:-1], b""):
                        tl_path.write_bytes(bad_bytes)
                        with self.assertRaises(ServeError) as size_ctx:
                            run_b.timeline()
                        self.assertEqual(size_ctx.exception.reason, "record-replaced")

                    # Missing file -> timeline-missing.
                    tl_path.unlink()
                    with self.assertRaises(ServeError) as miss_ctx:
                        run_b.timeline()
                    self.assertEqual(miss_ctx.exception.reason, "timeline-missing")

            # Missing or malformed timeline_content -> unverified-timeline.
            _write_timeline_bytes(tl_path, raw_a)
            bad_contents: list[tuple[str, object]] = [
                ("missing", None),
                ("not_mapping", "bad"),
                ("bool_bytes_true", {"bytes": True, "sha256": digest_a["sha256"]}),
                ("bool_bytes_false", {"bytes": False, "sha256": digest_a["sha256"]}),
                ("zero_bytes", {"bytes": 0, "sha256": digest_a["sha256"]}),
                ("neg_bytes", {"bytes": -10, "sha256": digest_a["sha256"]}),
                ("str_bytes", {"bytes": str(len(raw_a)), "sha256": digest_a["sha256"]}),
                ("upper_sha", {"bytes": len(raw_a), "sha256": digest_a["sha256"].upper()}),
                ("short_sha", {"bytes": len(raw_a), "sha256": digest_a["sha256"][:-1]}),
                ("long_sha", {"bytes": len(raw_a), "sha256": digest_a["sha256"] + "a"}),
                ("non_hex_sha", {"bytes": len(raw_a), "sha256": "g" * 64}),
                ("non_str_sha", {"bytes": len(raw_a), "sha256": 12345}),
            ]
            for label, bad_tc in bad_contents:
                with self.subTest(bad_timeline_content=label):
                    payload: dict = {"result": "passed", "timeline": str(tl_path)}
                    if bad_tc is not None:
                        payload["timeline_content"] = bad_tc
                    h = self._run_with_result(payload)
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h)):
                        with Serve("/fake/launch", "sim.yaml") as runner:
                            run = runner.start(timeline=tl_path)
                            run.wait()
                            with self.assertRaises(ServeError) as ctx:
                                run.timeline()
                            self.assertEqual(ctx.exception.reason, "unverified-timeline")
                            if label == "missing":
                                self.assertIn("Timeline.load", str(ctx.exception))

            # Directory and non-regular file (FIFO on POSIX) -> timeline-read.
            dir_target = tmp_dir / "dir_as_timeline"
            dir_target.mkdir()
            h_dir = self._run_with_result({"result": "passed", "timeline": str(dir_target), "timeline_content": digest_a})
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_dir)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=dir_target)
                    run.wait()
                    with self.assertRaises(ServeError) as dir_ctx:
                        run.timeline()
                    self.assertEqual(dir_ctx.exception.reason, "timeline-read")

            if hasattr(os, "mkfifo"):
                fifo_target = tmp_dir / "fifo_as_timeline"
                os.mkfifo(fifo_target)
                h_fifo = self._run_with_result({"result": "passed", "timeline": str(fifo_target), "timeline_content": digest_a})
                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_fifo)):
                    with Serve("/fake/launch", "sim.yaml") as runner:
                        run = runner.start(timeline=fifo_target)
                        run.wait()
                        with self.assertRaises(ServeError) as fifo_ctx:
                            run.timeline()
                        self.assertEqual(fifo_ctx.exception.reason, "timeline-read")

            # Strict UTF-8 / BOM / malformed JSON / NaN -> TimelineError (even when sha256 matches!).
            for label, bad_raw in (
                ("invalid_utf8", b"\xff\xfe{}"),
                ("utf8_bom", b"\xef\xbb\xbf" + raw_a),
                ("bad_json", b"{not valid json"),
                ("nan_constant", b'{"vehicle_sil_timeline": 3, "recorded_to_ms": NaN}'),
                ("bad_schema", b'{"not_a_timeline": true}'),
            ):
                with self.subTest(bad_verified_payload=label):
                    bad_file = tmp_dir / f"{label}.timeline.json"
                    bad_digest = _write_timeline_bytes(bad_file, bad_raw)
                    h_bad = self._run_with_result({"result": "passed", "timeline": str(bad_file), "timeline_content": bad_digest})
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_bad)):
                        with Serve("/fake/launch", "sim.yaml") as runner:
                            run = runner.start(timeline=bad_file)
                            run.wait()
                            with self.assertRaises(TimelineError):
                                run.timeline()

            # NUL bytes or bytes-typed cwd or timeline rejected before spawning/sending.
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
                with self.assertRaises(ValueError):
                    Serve("/fake/launch", "sim.yaml", cwd="bad\x00dir")
                with self.assertRaises(TypeError):
                    Serve("/fake/launch", "sim.yaml", cwd=b"/tmp")  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    Launch("/fake/launch", "sim.yaml", timeline="bad\x00.json")
                popen_mock.assert_not_called()

    def test_r2_single_open_zero_reopen_and_mid_read_swap_protection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp).resolve()
            tl_path = tmp_dir / "pinned.timeline.json"
            alt_path = tmp_dir / "replacement.tmp"
            raw_a = json.dumps(_make_valid_timeline_dict(tag="pinned-A", value=10.0)).encode("utf-8")
            raw_b = json.dumps(_make_valid_timeline_dict(tag="swappedB", value=20.0)).encode("utf-8")
            self.assertEqual(len(raw_a), len(raw_b))
            digest_a = _write_timeline_bytes(tl_path, raw_a)
            alt_path.write_bytes(raw_b)

            for simulated_os_name in (os.name, "nt"):
                with self.subTest(simulated_os_name=simulated_os_name):
                    _write_timeline_bytes(tl_path, raw_a)
                    alt_path.write_bytes(raw_b)
                    h = self._run_with_result({"result": "passed", "timeline": str(tl_path), "timeline_content": digest_a})
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h)):
                        with Serve("/fake/launch", "sim.yaml") as runner:
                            run = runner.start(timeline=tl_path)
                            run.wait()

                            real_os_open = os.open
                            real_builtins_open = open
                            real_path_open = pathlib.Path.open
                            os_open_hits: list[str] = []
                            target_norm = os.path.normcase(os.path.normpath(str(tl_path)))

                            def spy_os_open(path, flags, *args, **kwargs):
                                fd = real_os_open(path, flags, *args, **kwargs)
                                try:
                                    if (
                                        isinstance(path, (str, os.PathLike))
                                        and os.path.normcase(os.path.normpath(os.fspath(path))) == target_norm
                                    ):
                                        os_open_hits.append(os.fspath(path))
                                        # Immediately swap path on disk AFTER os.open on POSIX to prove zero path re-open.
                                        # Windows MSVCRT _wopen lacks FILE_SHARE_DELETE so os.replace while fd is open
                                        # raises PermissionError; swap right after run.timeline() returns on Windows.
                                        if simulated_os_name != "nt":
                                            os.replace(alt_path, tl_path)
                                except BaseException:
                                    os.close(fd)
                                    raise
                                return fd

                            def forbid_builtin_open(file, *args, **kwargs):
                                if isinstance(file, (str, os.PathLike)) and os.path.normcase(os.path.normpath(os.fspath(file))) == target_norm:
                                    raise AssertionError(f"unexpected builtins.open re-open of {file!r}")
                                return real_builtins_open(file, *args, **kwargs)

                            def forbid_path_open(self_p, *args, **kwargs):
                                if os.path.normcase(os.path.normpath(str(self_p))) == target_norm:
                                    raise AssertionError(f"unexpected Path.open re-open of {self_p!r}")
                                return real_path_open(self_p, *args, **kwargs)

                            with (
                                mock.patch("vehicle_sil_control.serve.os.open", side_effect=spy_os_open),
                                mock.patch("builtins.open", side_effect=forbid_builtin_open),
                                mock.patch.object(pathlib.Path, "open", forbid_path_open),
                            ):
                                tl = run.timeline()

                            if simulated_os_name == "nt":
                                os.replace(alt_path, tl_path)

                            self.assertEqual(len(os_open_hits), 1)
                            self.assertEqual(tl.scenario["name"], "pinned-A")  # type: ignore[index]
                            # On-disk file is now raw_b, so a subsequent call must detect replacement.
                            with self.assertRaises(ServeError) as after_swap:
                                run.timeline()
                            self.assertEqual(after_swap.exception.reason, "record-replaced")

            # Non-blocking readinto() returning None (EAGAIN) -> reason="timeline-read" (not record-replaced).
            _write_timeline_bytes(tl_path, raw_a)
            h_eagain = self._run_with_result({"result": "passed", "timeline": str(tl_path), "timeline_content": digest_a})
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_eagain)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=tl_path)
                    run.wait()
                    real_fdopen = os.fdopen

                    class _EagainReader:
                        def __init__(self, inner: Any) -> None:
                            self._inner = inner

                        def __enter__(self) -> "_EagainReader":
                            return self

                        def __exit__(self, *exc: object) -> None:
                            self._inner.close()

                        def fileno(self) -> int:
                            return self._inner.fileno()

                        def readinto(self, _buf: Any) -> None:
                            return None

                    with mock.patch(
                        "vehicle_sil_control.serve.os.fdopen",
                        side_effect=lambda fd, *a, **kw: _EagainReader(real_fdopen(fd, *a, **kw)),
                    ):
                        with self.assertRaises(ServeError) as eagain_ctx:
                            run.timeline()
                    self.assertEqual(eagain_ctx.exception.reason, "timeline-read")

            # Mid-read in-place file growth (same inode grows after initial fstat) -> record-replaced.
            _write_timeline_bytes(tl_path, raw_a)
            h = self._run_with_result({"result": "passed", "timeline": str(tl_path), "timeline_content": digest_a})
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=tl_path)
                    run.wait()
                    real_fstat = os.fstat
                    fstat_calls = [0]

                    def grow_after_first_fstat(fd):
                        st = real_fstat(fd)
                        fstat_calls[0] += 1
                        if fstat_calls[0] == 1 and stat.S_ISREG(st.st_mode):
                            with open(tl_path, "ab") as appender:
                                appender.write(b" ")
                        return st

                    with mock.patch("vehicle_sil_control.serve.os.fstat", side_effect=grow_after_first_fstat):
                        with self.assertRaises(ServeError) as grow_ctx:
                            run.timeline()
                        self.assertEqual(grow_ctx.exception.reason, "record-replaced")

    def test_sidecar_attribution_lazy_json_only_offline_compat_and_python_s(self) -> None:
        from vehicle_sil_control import Timeline, TimelineError, can_log as can_log_mod

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_no_sha = tmp_dir / "legacy_canlog.timeline.json"
            canlog_no_sha = tmp_dir / "legacy_canlog.timeline.canlog"
            canlog_no_sha.write_bytes(b"placeholder")
            legacy_can_meta = {
                "format": 1,
                "max_bytes": 65536,
                "total_frames": 1,
                "retained_frames": 1,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 1,
                "oldest_ms": 10.0,
                "latest_ms": 10.0,
                # Intentionally missing 'bytes' and 'sha256'
            }
            raw_legacy = json.dumps(_make_valid_timeline_dict(tag="legacy-can", can_log=legacy_can_meta)).encode("utf-8")
            digest_legacy = _write_timeline_bytes(tl_no_sha, raw_legacy)

            # 1. Run-attributed Timeline requires bytes+sha256 on CAN access, while non-CAN JSON queries work without loading native lib.
            h = self._run_with_result({"result": "passed", "timeline": str(tl_no_sha), "timeline_content": digest_legacy})
            with (
                mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h)),
                mock.patch.object(can_log_mod, "CanLogReader", side_effect=AssertionError("must not load native CanLogReader")),
            ):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=tl_no_sha)
                    run.wait()
                    with run.timeline() as tl:
                        # Non-CAN JSON queries succeed without native .canlog load.
                        self.assertEqual(tl.recorded_to_ms, 50.0)
                        self.assertEqual(tl.scenario["name"], "legacy-can")  # type: ignore[index]
                        self.assertEqual(tl.can_log["total_frames"], 1)  # type: ignore[index]
                        self.assertEqual(tl.value_at("Engine.rpm", 50.0), 100.0)
                        self.assertEqual(tl.stats()["total"], 1)
                        self.assertEqual(tl.events()["total"], 0)
                        self.assertEqual(len(tl.to_dict()["series"]), 1)
                        self.assertEqual(len(tl.window(from_ms=0, to_ms=50, include_can=False)["series"]), 1)

                        # CAN queries reject unverified sidecar BEFORE touching CanLogReader.
                        for call in (
                            lambda: tl.can_frames(),
                            lambda: tl.can_summary(),
                            lambda: tl.can_buckets(bucket_count=2),
                            lambda: tl.can_latest(),
                            lambda: tl.summary(),
                            lambda: tl.diff(tl),
                            lambda: tl.window(from_ms=0, to_ms=50, include_can=True),
                        ):
                            with self.assertRaisesRegex(TimelineError, "unverified CAN log sidecar"):
                                call()

            # 2. Missing only 'sha256' (has 'bytes') OR missing only 'bytes' (has 'sha256') also rejected on Run handle.
            for partial_meta in (
                dict(legacy_can_meta, bytes=11),
                dict(legacy_can_meta, sha256="a" * 64),
            ):
                with self.subTest(partial_can_log_keys=sorted(partial_meta.keys())):
                    raw_p = json.dumps(_make_valid_timeline_dict(tag="partial-can", can_log=partial_meta)).encode("utf-8")
                    tl_p = tmp_dir / "partial.timeline.json"
                    d_p = _write_timeline_bytes(tl_p, raw_p)
                    h_p = self._run_with_result({"result": "passed", "timeline": str(tl_p), "timeline_content": d_p})
                    with (
                        mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_p)),
                        mock.patch.object(can_log_mod, "CanLogReader", side_effect=AssertionError("must not open")),
                    ):
                        with Serve("/fake/launch", "sim.yaml") as runner:
                            run = runner.start(timeline=tl_p)
                            run.wait()
                            with run.timeline() as tl:
                                with self.assertRaisesRegex(TimelineError, "unverified CAN log sidecar"):
                                    tl.can_frames()

            # 3. Explicit offline Timeline.load(path) stays compatible with legacy files (no timeline_content, no can_log.sha256).
            with Timeline.load(tl_no_sha) as tl_off:
                self.assertFalse(tl_off._require_sidecar_hash)
                self.assertEqual(tl_off.scenario["name"], "legacy-can")  # type: ignore[index]
                # Proceeds to open_and_verify_can_log rather than raising "unverified CAN log sidecar".
                with mock.patch("vehicle_sil_control.timeline.open_and_verify_can_log") as open_mock:
                    open_mock.return_value = mock.MagicMock(
                        query=mock.Mock(return_value={"items": [], "has_more": False, "scan_limited": False, "cursor_seq": None, "retention": legacy_can_meta}),
                        close=mock.Mock(),
                    )
                    res = tl_off.can_frames()
                    self.assertEqual(res["items"], [])
                    open_mock.assert_called_once()

            # 4. Undeclared adjacent .canlog is never probed or opened by RunHandle.timeline().
            tl_undecl = tmp_dir / "undecl.timeline.json"
            (tmp_dir / "undecl.timeline.canlog").write_bytes(b"stale-canlog-bytes")
            raw_undecl = json.dumps(_make_valid_timeline_dict(tag="undecl")).encode("utf-8")
            digest_undecl = _write_timeline_bytes(tl_undecl, raw_undecl)
            h_u = self._run_with_result({"result": "passed", "timeline": str(tl_undecl), "timeline_content": digest_undecl})
            with (
                mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_u)),
                mock.patch.object(can_log_mod, "CanLogReader", side_effect=AssertionError("must not probe undeclared .canlog")),
            ):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start(timeline=tl_undecl)
                    run.wait()
                    with run.timeline() as tl:
                        self.assertIsNone(tl.can_log_path)
                        self.assertEqual(tl.can_frames()["items"], [])

            # 5. python -S stdlib-only execution of RunHandle.timeline() JSON-only path (zero grpc, zero native lib).
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PYTHON_DIR)
            script = (
                "import hashlib, json, pathlib, sys, tempfile; "
                "from unittest import mock; "
                "from vehicle_sil_control import Serve, Timeline; "
                f"doc = {json.dumps(_make_valid_timeline_dict(tag='py-s'))!r}; "
                "raw = doc.encode('utf-8'); "
                "sha = hashlib.sha256(raw).hexdigest(); "
                "tmp = tempfile.TemporaryDirectory(); "
                "p = pathlib.Path(tmp.name) / 's.timeline.json'; "
                "p.write_bytes(raw); "
                "tl = Timeline._from_verified_bytes(bytearray(raw), source_path=p, require_sidecar_hash=True); "
                "assert tl.stats()['total'] == 1; "
                "assert 'grpc' not in sys.modules; "
                "assert 'vehicle_sil_control._native_can_log' not in sys.modules; "
                "tmp.cleanup()"
            )
            proc = subprocess.run([sys.executable, "-S", "-c", script], env=env, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_symlink_cwd_and_intermediate_parent_dotdot_resolution(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX symlink resolution semantics")
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp).resolve()

            # (A) Symlink cwd -> real/sub/child with timeline="../out.timeline.json" on Serve and Launch.
            real_sub = tmp_dir / "real" / "sub"
            real_child = real_sub / "child"
            real_child.mkdir(parents=True)
            sym_cwd = tmp_dir / "sym_cwd"
            os.symlink(real_child, sym_cwd)
            out_a = real_sub / "out.timeline.json"
            raw_a = json.dumps(_make_valid_timeline_dict(tag="sym-a", value=1.0)).encode("utf-8")
            dig_a = _write_timeline_bytes(out_a, raw_a)

            h_a = self._run_with_result({"result": "passed", "timeline": "../out.timeline.json", "timeline_content": dig_a})
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_a)):
                with Serve("/fake/launch", "sim.yaml", cwd=sym_cwd) as runner:
                    run = runner.start(timeline="../out.timeline.json")
                    run.wait()
                    with run.timeline() as tl:
                        self.assertEqual(tl.scenario["name"], "sym-a")  # type: ignore[index]
                        self.assertEqual(tl.source_path, out_a)

            h_al = self._run_with_result(
                {"result": "passed", "timeline": "../out.timeline.json", "timeline_content": dig_a},
                use_launch=True,
            )
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_al)):
                with Launch("/fake/launch", "sim.yaml", cwd=sym_cwd, timeline="../out.timeline.json") as launch:
                    launch.wait()
                    with launch.timeline() as tl:
                        self.assertEqual(tl.scenario["name"], "sym-a")  # type: ignore[index]
                        self.assertEqual(tl.source_path, out_a)

            # (B) Symlink cwd repointed after Serve startup still resolves against startup physical dir_a.
            dir_a = tmp_dir / "dir_a"
            dir_b = tmp_dir / "dir_b"
            dir_a.mkdir()
            dir_b.mkdir()
            sym_repoint = tmp_dir / "sym_repoint"
            os.symlink(dir_a, sym_repoint)
            out_b = dir_a / "out.timeline.json"
            raw_b = json.dumps(_make_valid_timeline_dict(tag="repoint-a", value=2.0)).encode("utf-8")
            dig_b = _write_timeline_bytes(out_b, raw_b)
            (dir_b / "out.timeline.json").write_bytes(
                json.dumps(_make_valid_timeline_dict(tag="decoy-dir-b", value=9.0)).encode("utf-8")
            )
            h_b = self._run_with_result({"result": "passed", "timeline": "out.timeline.json", "timeline_content": dig_b})
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_b)):
                with Serve("/fake/launch", "sim.yaml", cwd=sym_repoint) as runner:
                    sym_repoint.unlink()
                    os.symlink(dir_b, sym_repoint)
                    run = runner.start(timeline="out.timeline.json")
                    run.wait()
                    with run.timeline() as tl:
                        self.assertEqual(tl.scenario["name"], "repoint-a")  # type: ignore[index]
                        self.assertEqual(tl.source_path, out_b)

            # (C) Symlink intermediate dir + ..: cwd=c_work, c_work/sublink -> c_other_parent/deep,
            # timeline="sublink/../can_out.timeline.json" resolves to c_other_parent/can_out.timeline.json.
            c_work = tmp_dir / "c_work"
            c_other_parent = tmp_dir / "c_other_parent"
            c_deep = c_other_parent / "deep"
            c_work.mkdir()
            c_deep.mkdir(parents=True)
            os.symlink(c_deep, c_work / "sublink")
            out_c = c_other_parent / "can_out.timeline.json"
            raw_c = json.dumps(_make_valid_timeline_dict(tag="sublink-c", value=3.0)).encode("utf-8")
            dig_c = _write_timeline_bytes(out_c, raw_c)
            h_c = self._run_with_result(
                {"result": "passed", "timeline": "sublink/../can_out.timeline.json", "timeline_content": dig_c}
            )
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_c)):
                with Serve("/fake/launch", "sim.yaml", cwd=c_work) as runner:
                    run = runner.start(timeline="sublink/../can_out.timeline.json")
                    run.wait()
                    with run.timeline() as tl:
                        self.assertEqual(tl.scenario["name"], "sublink-c")  # type: ignore[index]
                        self.assertEqual(tl.source_path, out_c)

                    # (D) Non-existent new child directory resolves identically before & after creation.
                    before = runner._resolve_child_path("new_dir/out.timeline.json")
                    (c_work / "new_dir").mkdir()
                    after = runner._resolve_child_path("new_dir/out.timeline.json")
                    self.assertEqual(before, str(c_work / "new_dir" / "out.timeline.json"))
                    self.assertEqual(before, after)

                    # Directory-like trailing/dot paths resolve physically via realpath.
                    self.assertEqual(runner._resolve_child_path("sublink/.."), str(c_other_parent))

                    # Windows cross-drive relative path fallback anchors via abspath when join is non-abs.
                    real_join = os.path.join
                    real_isabs = os.path.isabs
                    real_abspath = os.path.abspath
                    with (
                        mock.patch(
                            "vehicle_sil_control.serve.os.path.join",
                            side_effect=lambda *parts: (
                                "D:out.timeline.json"
                                if len(parts) == 2 and parts[1] == "D:out.timeline.json"
                                else real_join(*parts)
                            ),
                        ),
                        mock.patch(
                            "vehicle_sil_control.serve.os.path.isabs",
                            side_effect=lambda p: False if p == "D:out.timeline.json" else real_isabs(p),
                        ),
                        mock.patch(
                            "vehicle_sil_control.serve.os.path.abspath",
                            side_effect=lambda p: (
                                str(c_work / "anchored.timeline.json")
                                if p == "D:out.timeline.json"
                                else real_abspath(p)
                            ),
                        ) as abs_mock,
                    ):
                        resolved_xdrive = runner._resolve_child_path("D:out.timeline.json")
                    self.assertIn(mock.call("D:out.timeline.json"), abs_mock.call_args_list)
                    self.assertEqual(resolved_xdrive, str(c_work / "anchored.timeline.json"))

    def test_timeline_attribution_immutable_against_public_and_on_event_mutations(self) -> None:
        import copy
        from vehicle_sil_control import serve as serve_mod

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "shared.timeline.json"
            raw_a = json.dumps(_make_valid_timeline_dict(tag="mut-AAAA", value=100.0)).encode("utf-8")
            raw_b = json.dumps(_make_valid_timeline_dict(tag="mut-BBBB", value=200.0)).encode("utf-8")
            self.assertEqual(len(raw_a), len(raw_b))
            digest_a = _write_timeline_bytes(tl_path, raw_a)
            digest_b = {"bytes": len(raw_b), "sha256": hashlib.sha256(raw_b).hexdigest()}

            # 1. Run A & Run B share output path; mutating Run A via wait(), run_a.result (nested + attr
            #    reassignment), run_a.result_event, and run_a.events cannot bypass record-replaced.
            results_queue = [
                {"result": "passed", "timeline": str(tl_path), "timeline_content": dict(digest_a), "findings": [], "check": {"findings": []}},
                {"result": "passed", "timeline": str(tl_path), "timeline_content": dict(digest_b), "findings": [], "check": {"findings": []}},
            ]
            run_idx = [0]

            def seq_handler(proc: _FakeProcess, cmd: dict) -> None:
                if cmd["command"] == "run":
                    idx = run_idx[0]
                    run_idx[0] += 1
                    rid = f"0123456789abcdef-{idx + 1}"
                    proc.stdout.push_event({"event": "run_start", "seq": 10 + idx * 2, "t_ms": 2, "run": rid, "id": cmd["id"]})
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 11 + idx * 2,
                        "t_ms": 3,
                        "run": rid,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": results_queue[idx],
                    })

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, seq_handler)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run_a = runner.start(timeline=tl_path)
                    res_a = run_a.wait()
                    tl_path.write_bytes(raw_b)
                    run_b = runner.start(timeline=tl_path)
                    res_b = run_b.wait()

                    # Mutate Run A's public views in every possible way to point at Run B.
                    res_a["timeline_content"]["sha256"] = res_b["timeline_content"]["sha256"]
                    res_a["timeline_content"]["bytes"] = res_b["timeline_content"]["bytes"]
                    res_a.update(res_b)
                    assert run_a.result_event is not None
                    run_a.result_event["result"] = res_b
                    run_a.events[-1]["result"].update(res_b)
                    run_a.result = res_b

                    with self.assertRaises(ServeError) as replaced_ctx:
                        run_a.timeline()
                    self.assertEqual(replaced_ctx.exception.reason, "record-replaced")

                    # Mutate Run B's public nested fields (timeline_content, findings, check.findings) & clear result_event.
                    res_b["timeline_content"]["sha256"] = "0" * 64
                    res_b["timeline_content"]["bytes"] = 1
                    res_b["findings"].append({"severity": "error", "code": "timeline-write", "message": "forged"})
                    res_b["check"]["findings"].append({"severity": "error", "code": "timeline-write", "message": "forged2"})
                    res_b["timeline"] = None
                    assert run_b.result_event is not None
                    run_b.result_event.clear()
                    run_b.result = None

                    with run_b.timeline() as tl_b:
                        self.assertEqual(tl_b.scenario["name"], "mut-BBBB")  # type: ignore[index]

            # Launch public mutations (wait(), result, events, wait_for_event("result")).
            _write_timeline_bytes(tl_path, raw_a)
            h_la = self._run_with_result(
                {"result": "passed", "timeline": str(tl_path), "timeline_content": dict(digest_a), "findings": []},
                use_launch=True,
            )
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_la)):
                with Launch("/fake/launch", "sim.yaml", timeline=tl_path) as launch_a:
                    res_la = launch_a.wait()
            tl_path.write_bytes(raw_b)
            h_lb = self._run_with_result(
                {"result": "passed", "timeline": str(tl_path), "timeline_content": dict(digest_b), "findings": []},
                use_launch=True,
            )
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_lb)):
                with Launch("/fake/launch", "sim.yaml", timeline=tl_path) as launch_b:
                    res_lb = launch_b.wait()
            res_la.update(res_lb)
            assert launch_a.result is not None
            launch_a.result["timeline_content"] = dict(digest_b)
            launch_a.events[-1]["result"].update(res_lb)
            launch_a.wait_for_event("result")["result"].update(res_lb)
            with self.assertRaises(LaunchError) as la_ctx:
                launch_a.timeline()
            self.assertIsInstance(la_ctx.exception, ServeError)
            self.assertEqual(la_ctx.exception.reason, "record-replaced")  # type: ignore[attr-defined]
            res_lb["timeline_content"].clear()
            res_lb["findings"].append({"severity": "error", "code": "timeline-write", "message": "forged"})
            with launch_b.timeline() as tl_lb:
                self.assertEqual(tl_lb.scenario["name"], "mut-BBBB")  # type: ignore[index]

            # 2. Destructive mutations inside on_event (including event.clear() and findings injection)
            #    cannot break a valid recording or its lazy .canlog verification requirement.
            _write_timeline_bytes(tl_path, raw_a)
            destructive_cases = [
                ("pop_timeline_content", lambda ev: ev["result"].pop("timeline_content", None)),
                ("null_timeline", lambda ev: ev["result"].__setitem__("timeline", None)),
                ("corrupt_sha", lambda ev: ev["result"]["timeline_content"].__setitem__("sha256", "0" * 64)),
                ("inject_timeline_write", lambda ev: ev["result"]["findings"].append({"severity": "error", "code": "timeline-write", "message": "injected"})),
                ("clear_event_and_result", lambda ev: (ev["result"].clear(), ev.clear())),
            ]
            for label, mutator in destructive_cases:
                with self.subTest(on_event_destructive=label):
                    seen_reentry: list[str] = []
                    run_ref: list[Any] = []

                    def on_ev(ev: dict) -> None:
                        if ev.get("event") == "result" and isinstance(ev.get("result"), dict):
                            mutator(ev)
                            if run_ref:
                                try:
                                    run_ref[0].timeline()
                                except ServeError as exc:
                                    seen_reentry.append(str(exc.reason))

                    gate = threading.Event()
                    h_ok = self._run_with_result(
                        {
                            "result": "passed",
                            "timeline": str(tl_path),
                            "timeline_content": dict(digest_a),
                            "findings": [],
                        },
                        hold_before_result=gate,
                    )
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, h_ok)):
                        with Serve("/fake/launch", "sim.yaml", on_event=on_ev) as runner:
                            run = runner.start(timeline=tl_path)
                            run_ref.append(run)
                            gate.set()
                            run.wait()
                            with run.timeline() as tl:
                                self.assertEqual(tl.scenario["name"], "mut-AAAA")  # type: ignore[index]
                    self.assertEqual(seen_reentry, ["run-not-finished"])

            # 3. Forging a failed recording (check_failed, setup_failed, timeline-write) into a passing
            #    result pointing at Run A — both post-wait() AND inside on_event before _changed lock —
            #    still refuses to load Run A's file.
            _write_timeline_bytes(tl_path, raw_a)
            forged_pass = {
                "result": "passed",
                "timeline": str(tl_path),
                "timeline_content": dict(digest_a),
                "findings": [],
                "check": {"findings": []},
            }
            failed_cases = [
                ("check_failed", {"result": "check_failed", "timeline": None, "findings": []}, "no-timeline"),
                (
                    "setup_failed_timeline",
                    {
                        "result": "setup_failed",
                        "timeline": None,
                        "findings": [{"severity": "error", "code": "setup", "message": f"cannot set up the simulation: cannot write the timeline {tl_path}"}],
                    },
                    "timeline-write",
                ),
                (
                    "timeline_write_error",
                    {
                        "result": "passed",
                        "timeline": str(tl_path),
                        "timeline_content": dict(digest_a),
                        "findings": [{"severity": "error", "code": "timeline-write", "message": "flush failed"}],
                    },
                    "timeline-write",
                ),
                ("non_mapping_result_payload", None, "no-result"),
            ]
            for label, bad_payload, expected_reason in failed_cases:
                for stage in ("post_wait", "on_event"):
                    with self.subTest(forge_case=label, stage=stage):
                        def forge_cb(ev: dict) -> None:
                            if stage == "on_event" and ev.get("event") == "result":
                                if isinstance(ev.get("result"), dict):
                                    ev["result"].clear()
                                    ev["result"].update(forged_pass)
                                else:
                                    ev["result"] = dict(forged_pass)

                        def custom_handler(proc: _FakeProcess, cmd: dict) -> None:
                            if cmd["command"] == "run":
                                rid = f"0123456789abcdef-{cmd['id']}"
                                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 2, "run": rid, "id": cmd["id"]})
                                payload_copy = copy.deepcopy(bad_payload) if isinstance(bad_payload, dict) else bad_payload
                                proc.stdout.push_event({
                                    "event": "result",
                                    "seq": 11,
                                    "t_ms": 3,
                                    "run": rid,
                                    "launcher_ends": False,
                                    "status": {"launcher_state": "ready"},
                                    "result": payload_copy,
                                })

                        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, custom_handler)):
                            with Serve("/fake/launch", "sim.yaml", on_event=forge_cb) as runner:
                                run = runner.start(timeline=tl_path)
                                if not isinstance(bad_payload, dict):
                                    with self.assertRaises(ServeError) as wait_ctx:
                                        run.wait()
                                    self.assertEqual(wait_ctx.exception.reason, "reap-unconfirmed")
                                    res = run.result
                                else:
                                    res = run.wait()
                                if stage == "post_wait":
                                    if isinstance(res, dict):
                                        res.clear()
                                        res.update(forged_pass)
                                    run.result = dict(forged_pass)
                                    assert run.result_event is not None
                                    run.result_event["result"] = dict(forged_pass)
                                with self.assertRaises(ServeError) as ctx:
                                    run.timeline()
                                self.assertEqual(ctx.exception.reason, expected_reason)

            # 4. Mutable str/int subclasses cannot smuggle state into _TimelineAttribution.
            class _EvilStr(str):
                def __str__(self) -> "_EvilStr":
                    return self

            class _EvilInt(int):
                def __int__(self) -> "_EvilInt":
                    return self

            attr = serve_mod._capture_timeline_attribution({
                "result": _EvilStr("passed"),
                "timeline": _EvilStr(str(tl_path)),
                "timeline_content": {
                    "bytes": _EvilInt(digest_a["bytes"]),
                    "sha256": _EvilStr(digest_a["sha256"]),
                },
            })
            self.assertIs(type(attr.timeline_raw), str)
            self.assertIs(type(attr.expected_bytes), int)
            self.assertIs(type(attr.expected_sha256), str)
            with self.assertRaises(AttributeError):
                attr.expected_sha256 = "0" * 64  # type: ignore[misc]

            # 5. High-volume non-result event dispatch performs zero deepcopy and zero attribution captures.
            def flood_handler(proc: _FakeProcess, cmd: dict) -> None:
                if cmd["command"] == "run":
                    rid = f"0123456789abcdef-{cmd['id']}"
                    proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 2, "run": rid, "id": cmd["id"]})
                    for i in range(200):
                        proc.stdout.push_event({"event": "log", "seq": 11 + i, "t_ms": 2, "run": rid, "line": f"msg {i}"})
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 500,
                        "t_ms": 3,
                        "run": rid,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {"result": "passed", "timeline": str(tl_path), "timeline_content": dict(digest_a)},
                    })

            with (
                mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, flood_handler)),
                mock.patch.object(serve_mod, "_capture_timeline_attribution", wraps=serve_mod._capture_timeline_attribution) as cap_spy,
            ):
                with mock.patch.object(copy, "deepcopy", side_effect=AssertionError("must not deepcopy events")):
                    with Serve("/fake/launch", "sim.yaml", keep_logs=False) as runner:
                        run = runner.start(timeline=tl_path)
                        run.wait()
                with run.timeline() as tl:
                    self.assertEqual(tl.scenario["name"], "mut-AAAA")  # type: ignore[index]
            self.assertEqual(cap_spy.call_count, 1)


class SendAuthorityAndDeadlineUnitTest(unittest.TestCase):
    """§2 regression tests: single monotonic deadline, lazy writer, send slot, monotonic IDs, correlation."""

    def test_unused_serve_spawns_zero_writer_threads_and_single_lazy_writer_reused(self) -> None:
        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                proc.stdout.push_event({
                    "event": "status", "seq": 10 + cmd["id"], "t_ms": 1, "id": cmd["id"], "launcher_state": "ready",
                })

        # 1. Unused Serve spawns 0 writer threads across its entire lifecycle.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                self.assertIsNone(runner._writer)
            self.assertIsNone(runner._writer)

        # 2. Failed startup also spawns 0 writer threads.
        def fail_startup_popen(cmd, **kw):
            proc = _FakeProcess(cmd, auto_hello=False)
            proc.finish(3)
            return proc

        created_threads: list[str] = []
        real_thread = threading.Thread

        class _SpyThread(real_thread):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                created_threads.append(self.name)

        with (
            mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fail_startup_popen),
            mock.patch("vehicle_sil_control.serve.threading.Thread", _SpyThread),
        ):
            with self.assertRaises(ServeError):
                Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(5.0))
        self.assertNotIn("vehicle_sil_launch serve writer", created_threads)

        # 3. Single lazy writer thread starts on first send, is reused for all sends, and is joined on close().
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                self.assertIsNone(runner._writer)
                st1 = runner.status()
                self.assertEqual(st1["id"], 1)
                first_writer = runner._writer
                self.assertIsNotNone(first_writer)
                assert first_writer is not None
                self.assertTrue(first_writer.is_alive())
                for expected_id in range(2, 8):
                    st = runner.status()
                    self.assertEqual(st["id"], expected_id)
                    self.assertIs(runner._writer, first_writer)
            self.assertFalse(first_writer.is_alive())

    def test_timeout_validation_and_single_monotonic_deadline_budget(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_REPLY_TIMEOUT_UNKNOWN,
            REASON_SEND_TIMEOUT_UNSENT,
            REASON_TIMEOUT,
        )

        # 1. Serve constructor rejects bad startup_timeout BEFORE spawning Popen.
        popen_spy = mock.MagicMock()
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", popen_spy):
            for bad in (True, False, "5", None):
                with self.assertRaises(TypeError):
                    Serve("/fake/launch", "sim.yaml", startup_timeout=bad)  # type: ignore[arg-type]
            for bad_val in (float("nan"), -0.1, float("-inf")):
                with self.assertRaises(ValueError):
                    Serve("/fake/launch", "sim.yaml", startup_timeout=bad_val)
        popen_spy.assert_not_called()

        # 2. All public Serve and RunHandle methods validate timeout consistently.
        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-to", "id": cmd["id"]})
            elif cmd["command"] == "status":
                proc.stdout.push_event({"event": "status", "seq": 11, "t_ms": 2, "id": cmd["id"], "launcher_state": "ready"})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 99, "t_ms": 9, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                for call in (
                    lambda t: runner.prepare(timeout=t),
                    lambda t: runner.status(timeout=t),
                    lambda t: runner.start(timeout=t),
                    lambda t: runner.wait(timeout=t),
                    lambda t: runner.close(timeout=t),
                    lambda t: run.run_scenario(yaml="steps: []", timeout=t),
                    lambda t: run.wait_scenario(timeout=t),
                    lambda t: run.wait_for_event("phase", timeout=t),
                    lambda t: run.send({"command": "pause"}, timeout=t),
                    lambda t: run.stop(timeout=t),
                    lambda t: run.wait(timeout=t),
                ):
                    with self.assertRaises(TypeError):
                        call(True)
                    with self.assertRaises(TypeError):
                        call("1.0")
                    with self.assertRaises(ValueError):
                        call(float("nan"))
                    with self.assertRaises(ValueError):
                        call(-1.0)

                # timeout=0.0 on send path reports unsent immediately without writing.
                with self.assertRaises(ServeError) as zero_ctx:
                    runner.status(timeout=0.0)
                self.assertEqual(zero_ctx.exception.reason, REASON_SEND_TIMEOUT_UNSENT)
                # +inf is accepted without OverflowError.
                st_inf = runner.status(timeout=float("inf"))
                self.assertEqual(st_inf["launcher_state"], "ready")
                run.stop()
                run.wait()

        # 3. Single monotonic deadline across send -> scenario_start -> wait_scenario (no timeout reset).
        now = [100.0]

        def fake_monotonic() -> float:
            return now[0]

        def scenario_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-dl", "id": cmd["id"]})
            elif cmd["command"] == "run_scenario":
                # Simulate 8.0s elapsed during write/start; total timeout is 10.0s, leaving only 2.0s for result.
                now[0] = 108.0
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": 11, "t_ms": 2, "run": "r-dl",
                    "id": cmd["id"], "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 99, "t_ms": 9, "run": "r-dl",
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        observed_waits: list[float | None] = []

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, scenario_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                real_wait = runner._changed.wait

                def spy_wait(timeout: float | None = None) -> bool:
                    if threading.current_thread() is not runner._writer:
                        observed_waits.append(timeout)
                        if timeout is not None and now[0] >= 108.0 and not runner._pending:
                            # Advance clock past the single deadline (110.0) once in _wait_scenario_until.
                            now[0] = 110.5
                            return False
                    return real_wait(timeout)

                with (
                    mock.patch("vehicle_sil_control.serve.time.monotonic", side_effect=fake_monotonic),
                    mock.patch.object(runner._changed, "wait", side_effect=spy_wait),
                ):
                    with self.assertRaises(ServeError) as dl_ctx:
                        run.run_scenario(yaml="steps: []", wait=True, timeout=10.0)
                self.assertEqual(dl_ctx.exception.reason, REASON_TIMEOUT)
                # The wait_scenario wait received ONLY the remaining 2.0s (110.0 - 108.0), NOT a fresh 10.0s.
                self.assertIn(2.0, observed_waits)
                self.assertTrue(all(w is None or w <= 10.0 for w in observed_waits))

                # Also verify reply-wait after write uses remaining time (not fresh timeout).
                now[0] = 200.0
                observed_waits.clear()

                def slow_status_handler(proc: _FakeProcess, cmd: dict) -> None:
                    if cmd["command"] == "status":
                        now[0] = 207.0  # 7s consumed during write; only 3s left of 10s budget

                runner._process._handler = slow_status_handler  # type: ignore[attr-defined]

                def spy_wait_status(timeout: float | None = None) -> bool:
                    if threading.current_thread() is not runner._writer:
                        observed_waits.append(timeout)
                        if timeout is not None and now[0] >= 207.0:
                            now[0] = 210.5
                            return False
                    return real_wait(timeout)

                with (
                    mock.patch("vehicle_sil_control.serve.time.monotonic", side_effect=fake_monotonic),
                    mock.patch.object(runner._changed, "wait", side_effect=spy_wait_status),
                ):
                    with self.assertRaises(ServeError) as st_ctx:
                        runner.status(timeout=10.0)
                self.assertEqual(st_ctx.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertIsNotNone(st_ctx.exception.command_id)
                self.assertIn(3.0, observed_waits)

                runner._process._handler = scenario_handler  # type: ignore[attr-defined]
                run.stop()
                run.wait()

    def test_monotonic_ids_exhaustion_and_stale_reply_correlation(self) -> None:
        from vehicle_sil_control.protocol import REASON_REPLY_TIMEOUT_UNKNOWN

        procs: list[_FakeProcess] = []
        hold_ids: set[int] = set()
        written_events: dict[int, threading.Event] = {}

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            cid = cmd.get("id")
            if isinstance(cid, int) and cid in written_events:
                written_events[cid].set()
            if isinstance(cid, int) and cid in hold_ids:
                return
            name = cmd["command"]
            if name == "status":
                proc.stdout.push_event({"event": "status", "seq": 100 + cid, "t_ms": 1, "id": cid, "launcher_state": "ready"})
            elif name == "prepare":
                proc.stdout.push_event({
                    "event": "prepare", "seq": 100 + cid, "t_ms": 1, "id": cid,
                    "accepted": True, "status": {"launcher_state": "ready"}, "findings": [],
                })
            elif name == "run":
                rid = f"run-{cid}"
                proc.stdout.push_event({"event": "run_start", "seq": 100 + cid, "t_ms": 1, "run": rid, "id": cid})
            elif name == "run_scenario":
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": 100 + cid, "t_ms": 1, "run": cmd["run"],
                    "id": cid, "scenario_id": cid, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": 200 + cid, "t_ms": 2, "run": cmd["run"],
                    "scenario_id": cid, "scenario": {"status": "passed"},
                })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 999, "t_ms": 9, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped"},
                })

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                # 1. Explicit id=0 works once, then reuse id=0 is refused before sending.
                st0 = runner.status(id=0)
                self.assertEqual(st0["id"], 0)
                sent_n = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as reuse0:
                    runner.status(id=0)
                self.assertEqual(reuse0.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_n)

                # 2. Explicit id=10 jumps auto counter past 10; smaller/same IDs refused across all methods.
                p10 = runner.prepare(id=10)
                self.assertEqual(p10["id"], 10)
                st11 = runner.status()
                self.assertEqual(st11["id"], 11)
                sent_n = len(procs[0].stdin.commands)
                for bad_call in (
                    lambda: runner.status(id=11),
                    lambda: runner.status(id=5),
                    lambda: runner.prepare(id=10),
                    lambda: runner.start(id=11),
                    lambda: runner.status(id=True),  # type: ignore[arg-type]
                ):
                    with self.assertRaises((ServeError, TypeError)):
                        bad_call()
                self.assertEqual(len(procs[0].stdin.commands), sent_n)

                # 3. Delayed reply for timed-out command (id=20) NEVER satisfies later command (id=21).
                hold_ids.update({20, 21})
                written_events[21] = threading.Event()
                with self.assertRaises(ServeError) as to20:
                    runner.status(id=20, timeout=scaled(0.25))
                self.assertEqual(to20.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertEqual(to20.exception.command_id, 20)
                self.assertEqual(runner._pending, {})

                got21: list[dict] = []

                def call21() -> None:
                    got21.append(runner.status(id=21, timeout=scaled(5.0)))

                t21 = threading.Thread(target=call21)
                t21.start()
                self.assertTrue(written_events[21].wait(timeout=scaled(5.0)))
                # Push late reply for timed-out id=20 AND wrong-kind prepare reply for id=21.
                procs[0].stdout.push_event({"event": "status", "seq": 300, "t_ms": 3, "id": 20, "launcher_state": "stale"})
                procs[0].stdout.push_event({"event": "prepare", "seq": 301, "t_ms": 3, "id": 21, "accepted": True})
                # Now push the genuine status reply for id=21.
                procs[0].stdout.push_event({"event": "status", "seq": 302, "t_ms": 4, "id": 21, "launcher_state": "fresh"})
                t21.join(timeout=scaled(5.0))
                self.assertFalse(t21.is_alive())
                self.assertEqual(got21[0]["id"], 21)
                self.assertEqual(got21[0]["launcher_state"], "fresh")

                # 4. Stale scenario_start / scenario_result from timed-out run_scenario never satisfies next one.
                run = runner.start(id=30, allow_scenarios=True)
                hold_ids.add(31)
                with self.assertRaises(ServeError) as sc_to:
                    run.run_scenario(yaml="steps: []", wait=True, id=31, timeout=scaled(0.25))
                self.assertEqual(sc_to.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertEqual(sc_to.exception.command_id, 31)
                # Late scenario_start + scenario_result for timed-out id=31 (scenario_id=31) arrive.
                procs[0].stdout.push_event({
                    "event": "scenario_start", "seq": 400, "t_ms": 5, "run": run.id,
                    "id": 31, "scenario_id": 31, "scenario": {"file": "<inline>", "steps": 1},
                })
                procs[0].stdout.push_event({
                    "event": "scenario_result", "seq": 401, "t_ms": 6, "run": run.id,
                    "scenario_id": 31, "scenario": {"status": "stale"},
                })
                # Wrong-run refusal carrying id=32 / asked_run="other-run" must not fail id=32 on run.id.
                hold_ids.add(32)
                written_events[32] = threading.Event()
                got32: list[dict] = []

                def call32() -> None:
                    got32.append(run.run_scenario(yaml="steps: []", wait=True, id=32, timeout=scaled(5.0)))

                t32 = threading.Thread(target=call32)
                t32.start()
                self.assertTrue(written_events[32].wait(timeout=scaled(5.0)))
                procs[0].stdout.push_event({
                    "event": "command", "seq": 402, "t_ms": 6, "run": None, "command": "run_scenario",
                    "accepted": False, "reason": "run-changed", "id": 32, "asked_run": "wrong-run",
                })
                procs[0].stdout.push_event({
                    "event": "scenario_start", "seq": 403, "t_ms": 7, "run": run.id,
                    "id": 32, "scenario_id": 32, "scenario": {"file": "<inline>", "steps": 1},
                })
                procs[0].stdout.push_event({
                    "event": "scenario_result", "seq": 404, "t_ms": 8, "run": run.id,
                    "scenario_id": 32, "scenario": {"status": "passed-32"},
                })
                t32.join(timeout=scaled(5.0))
                self.assertFalse(t32.is_alive())
                self.assertEqual(got32[0]["scenario_id"], 32)
                self.assertEqual(got32[0]["scenario"]["status"], "passed-32")

                # Reusing explicit id on run.stop() is refused before sending.
                sent_n = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as stop_reuse:
                    run.stop(id=32)
                self.assertEqual(stop_reuse.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_n)
                run.stop(id=33)
                run.wait()

                # 5. Exhausting MAX_COMMAND_ID refuses further auto and explicit sends before writing.
                st_max = runner.status(id=MAX_COMMAND_ID)
                self.assertEqual(st_max["id"], MAX_COMMAND_ID)
                sent_n = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as ex_auto:
                    runner.status()
                self.assertEqual(ex_auto.exception.reason, "invalid-command")
                with self.assertRaises(ServeError) as ex_same:
                    runner.status(id=MAX_COMMAND_ID)
                self.assertEqual(ex_same.exception.reason, "invalid-command")
                with self.assertRaises(ValueError):
                    runner.status(id=MAX_COMMAND_ID + 1)
                self.assertEqual(len(procs[0].stdin.commands), sent_n)

    def test_send_slot_released_on_flush_before_first_reply(self) -> None:
        cmd1_written = threading.Event()
        cmd2_written = threading.Event()
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                if cmd["id"] == 1:
                    cmd1_written.set()
                elif cmd["id"] == 2:
                    cmd2_written.set()

        def make_proc(cmd, **kw):
            p = _FakeProcess(cmd, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r1: list[dict] = []
                r2: list[dict] = []

                t1 = threading.Thread(target=lambda: r1.append(runner.status(id=1, timeout=scaled(5.0))))
                t1.start()
                self.assertTrue(cmd1_written.wait(timeout=scaled(5.0)))

                # Command 1's reply has NOT arrived yet, but its send slot was released right after flush.
                t2 = threading.Thread(target=lambda: r2.append(runner.status(id=2, timeout=scaled(5.0))))
                t2.start()
                self.assertTrue(cmd2_written.wait(timeout=scaled(5.0)))

                # Reply out-of-order: command 2 settles first, then command 1.
                procs[0].stdout.push_event({"event": "status", "seq": 20, "t_ms": 2, "id": 2, "launcher_state": "two"})
                t2.join(timeout=scaled(5.0))
                self.assertFalse(t2.is_alive())
                self.assertEqual(r2[0]["id"], 2)
                self.assertEqual(r2[0]["launcher_state"], "two")
                self.assertTrue(t1.is_alive())

                procs[0].stdout.push_event({"event": "status", "seq": 21, "t_ms": 3, "id": 1, "launcher_state": "one"})
                t1.join(timeout=scaled(5.0))
                self.assertFalse(t1.is_alive())
                self.assertEqual(r1[0]["id"], 1)
                self.assertEqual(r1[0]["launcher_state"], "one")
                self.assertEqual(runner._pending, {})

    def test_writer_start_failure_and_partial_write_poisoning(self) -> None:
        from vehicle_sil_control.protocol import REASON_STREAM_POISONED

        # 1. Writer thread start failure leaves Serve clean; next valid send succeeds.
        def ok_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                proc.stdout.push_event({"event": "status", "seq": 10 + cmd["id"], "t_ms": 1, "id": cmd["id"], "launcher_state": "ok"})

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, ok_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                real_start = threading.Thread.start
                fail_once = [True]

                def flaky_start(self_t: threading.Thread) -> None:
                    if self_t.name == "vehicle_sil_launch serve writer" and fail_once[0]:
                        fail_once[0] = False
                        raise RuntimeError("can't start new thread")
                    real_start(self_t)

                with mock.patch.object(threading.Thread, "start", flaky_start):
                    with self.assertRaises(ServeError) as start_err:
                        runner.status(timeout=5.0)
                    self.assertIn("cannot start writer thread", str(start_err.exception))
                    self.assertIsNone(runner._writer)
                    self.assertIsNone(runner._active_send)
                    self.assertEqual(runner._pending, {})
                    self.assertFalse(runner._stdin_poisoned)

                    # Next valid operation starts the writer and succeeds.
                    st = runner.status(timeout=5.0)
                    self.assertEqual(st["launcher_state"], "ok")
                    self.assertIsNotNone(runner._writer)

        # 2. Partial write poisons the stream so a subsequent frame can NEVER merge with the partial line.
        written_raw: list[bytes] = []
        write_calls = [0]

        def partial_popen(cmd, **kw):
            proc = _FakeProcess(cmd, ok_handler)

            def partial_write(data: bytes) -> int:
                write_calls[0] += 1
                half = max(1, len(data) // 2)
                written_raw.append(data[:half])
                return half

            proc.stdin.write = partial_write  # type: ignore[method-assign]
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=partial_popen):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with self.assertRaises(ServeError) as p1:
                    runner.status(id=1, timeout=5.0)
                self.assertEqual(p1.exception.reason, REASON_STREAM_POISONED)
                self.assertEqual(p1.exception.command_id, 1)
                self.assertTrue(runner._stdin_poisoned)
                self.assertEqual(write_calls[0], 1)

                # Subsequent command is rejected BEFORE calling stdin.write() — never appended to partial line!
                with self.assertRaises(ServeError) as p2:
                    runner.status(id=2, timeout=5.0)
                self.assertEqual(p2.exception.reason, REASON_STREAM_POISONED)
                self.assertEqual(write_calls[0], 1)
                self.assertEqual(len(written_raw), 1)
                self.assertFalse(written_raw[0].endswith(b"\n"))

    def test_close_vs_send_slot_wait_race_and_oversized_temp_file_unsent_vs_unknown(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_SEND_TIMEOUT_UNKNOWN,
            REASON_SEND_TIMEOUT_UNSENT,
        )

        # 1. Close while writer is blocked in write() wakes send-slot waiter immediately without deadlocking.
        in_write = threading.Event()
        unblock_write = threading.Event()
        stdin_closed_during_write = [False]
        runner_ref: list[Serve] = []
        clock_offset = [0.0]
        real_monotonic = time.monotonic

        def fake_monotonic() -> float:
            return real_monotonic() + clock_offset[0]

        def blocking_popen(cmd, **kw):
            proc = _FakeProcess(cmd, on_eof=lambda _p: None)
            orig_close = proc.stdin.close
            orig_kill = proc.kill

            def blocking_write(data: bytes) -> int:
                in_write.set()
                clock_offset[0] += scaled(10.0)
                if runner_ref:
                    with runner_ref[0]._changed:
                        runner_ref[0]._changed.notify_all()
                unblock_write.wait(timeout=scaled(10.0))
                raise BrokenPipeError("pipe broken on kill")

            def guarded_close() -> None:
                if in_write.is_set() and not unblock_write.is_set():
                    stdin_closed_during_write[0] = True
                orig_close()

            def kill_unblocks() -> None:
                unblock_write.set()
                orig_kill()

            proc.stdin.write = blocking_write  # type: ignore[method-assign]
            proc.stdin.close = guarded_close  # type: ignore[method-assign]
            proc.kill = kill_unblocks  # type: ignore[method-assign]
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=blocking_popen):
            with mock.patch("vehicle_sil_control.serve.time.monotonic", side_effect=fake_monotonic):
                runner = Serve("/fake/launch", "sim.yaml")
                runner_ref.append(runner)
                writer_err: list[ServeError] = []
                waiter_err: list[ServeError] = []
                waiter_entered = threading.Event()

                def holder() -> None:
                    try:
                        runner.status(id=1, timeout=scaled(5.0))
                    except ServeError as exc:
                        writer_err.append(exc)

                t_hold = threading.Thread(target=holder)
                t_hold.start()
                self.assertTrue(in_write.wait(timeout=scaled(5.0)))
                t_hold.join(timeout=scaled(5.0))
                self.assertEqual(writer_err[0].reason, REASON_SEND_TIMEOUT_UNKNOWN)
                self.assertEqual(writer_err[0].command_id, 1)
                clock_offset[0] = 0.0

                def slot_waiter() -> None:
                    waiter_entered.set()
                    try:
                        runner.status(id=2, timeout=30.0)
                    except ServeError as exc:
                        waiter_err.append(exc)

                t_wait = threading.Thread(target=slot_waiter)
                t_wait.start()
                self.assertTrue(waiter_entered.wait(timeout=scaled(5.0)))

                # close() stops new sends, wakes waiter without waiting 30s, does NOT call stdin.close() while writing,
                # kills hung child which unblocks writer, and joins writer thread.
                runner.close(timeout=0.05)
                t_wait.join(timeout=scaled(5.0))
                self.assertFalse(t_wait.is_alive())
                self.assertEqual(len(waiter_err), 1)
                self.assertFalse(stdin_closed_during_write[0])
                self.assertIsNotNone(runner._writer)
                assert runner._writer is not None
                self.assertFalse(runner._writer.is_alive())
                self.assertTrue(runner._process.stdin.closed)

        # 2. Oversized start() temp file: kept on send-timeout-unknown, deleted immediately on send-timeout-unsent.
        in_write2 = threading.Event()
        unblock_write2 = threading.Event()
        spilled_paths: list[str] = []
        runner2_ref: list[Serve] = []
        clock_offset2 = [0.0]

        def fake_monotonic2() -> float:
            return real_monotonic() + clock_offset2[0]

        def blocking_popen2(cmd, **kw):
            proc = _FakeProcess(cmd, on_eof=lambda _p: None)
            orig_kill = proc.kill

            def blocking_write(data: bytes) -> int:
                in_write2.set()
                clock_offset2[0] += scaled(10.0)
                if runner2_ref:
                    with runner2_ref[0]._changed:
                        runner2_ref[0]._changed.notify_all()
                unblock_write2.wait(timeout=scaled(10.0))
                raise BrokenPipeError("broken")

            def kill_unblocks() -> None:
                unblock_write2.set()
                orig_kill()

            proc.stdin.write = blocking_write  # type: ignore[method-assign]
            proc.kill = kill_unblocks  # type: ignore[method-assign]
            return proc

        big = "x" * (MAX_COMMAND_LINE + 1024)
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=blocking_popen2):
            with mock.patch("vehicle_sil_control.serve.time.monotonic", side_effect=fake_monotonic2):
                runner = Serve("/fake/launch", "sim.yaml")
                runner2_ref.append(runner)
                try:
                    # First oversized start blocks mid-write -> outcome unknown -> temp file MUST remain until close().
                    with self.assertRaises(ServeError) as unk_ctx:
                        runner.start(intent={"scenario": "s.yaml", "params": {"pad": big}}, timeout=scaled(5.0))
                    self.assertEqual(unk_ctx.exception.reason, REASON_SEND_TIMEOUT_UNKNOWN)
                    self.assertTrue(in_write2.is_set())
                    self.assertEqual(len(runner._temp_files), 1)
                    unk_path = next(iter(runner._temp_files))
                    spilled_paths.append(unk_path)
                    self.assertTrue(pathlib.Path(unk_path).exists())
                    clock_offset2[0] = 0.0

                    # Second oversized start expires waiting for send slot -> unsent -> its temp file deleted immediately!
                    with self.assertRaises(ServeError) as unsent_ctx:
                        runner.start(intent={"scenario": "s.yaml", "params": {"pad": big}}, timeout=0.05)
                    self.assertEqual(unsent_ctx.exception.reason, REASON_SEND_TIMEOUT_UNSENT)
                    self.assertEqual(runner._temp_files, {unk_path})
                finally:
                    runner.close(timeout=0.05)
                self.assertFalse(pathlib.Path(spilled_paths[0]).exists())

    def test_real_subprocess_full_pipe_mid_write_unsent_and_recovery(self) -> None:
        """Real OS pipe + real child process:
        - Child pauses reading stdin behind a loopback TCP gate.
        - Fill OS pipe so command K blocks mid-write and expires (outcome unknown).
        - Command K+1 expires while waiting for send slot (unsent).
        - Release child to drain stdin, then send command K+2 (succeeds).
        - Assert child received K and K+2, NEVER K+1, with zero corrupted frames.
        - Also verify Serve.close() on a permanently-blocked real full pipe never deadlocks and joins writer.
        """
        import socket

        from vehicle_sil_control.protocol import (
            REASON_SEND_TIMEOUT_UNKNOWN,
            REASON_SEND_TIMEOUT_UNSENT,
        )

        child_script = """
import json, os, socket, sys

summary_path = sys.argv[1]
mode = sys.argv[2]  # "drain" or "hang"

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(1)
port = srv.getsockname()[1]

seq = 0
def emit(obj):
    global seq
    obj["seq"] = seq
    seq += 1
    sys.stdout.buffer.write((json.dumps(obj, separators=(",", ":")) + "\\n").encode("ascii"))
    sys.stdout.buffer.flush()

emit({"event": "hello", "t_ms": 0, "vehicle_sil_events": 4, "launcher": "realpipe00000001", "gate_port": port})
emit({"event": "status", "t_ms": 1, "id": None, "launcher_state": "ready"})

# Read exactly one initial `run` command so parent obtains a RunHandle to fill the pipe cleanly.
first_line = sys.stdin.buffer.readline()
first_cmd = json.loads(first_line.decode("ascii"))
received_ids = [first_cmd.get("id")]
bad_frames = 0
emit({"event": "run_start", "t_ms": 2, "run": "realpipe-1", "id": first_cmd.get("id")})

# Stop reading stdin until parent connects to the gate socket.
if mode == "hang":
    conn, _ = srv.accept()
    conn.close()
    srv.close()
    # Stay alive without reading stdin until killed.
    import time
    time.sleep(60)
    sys.exit(0)

conn, _ = srv.accept()
conn.close()
srv.close()

for raw in sys.stdin.buffer:
    if not raw.endswith(b"\\n"):
        bad_frames += 1
        continue
    try:
        cmd = json.loads(raw.decode("ascii"))
    except ValueError:
        bad_frames += 1
        continue
    cid = cmd.get("id")
    received_ids.append(cid)
    if cmd.get("command") == "status":
        emit({"event": "status", "t_ms": 10, "id": cid, "launcher_state": "ready"})
    elif cmd.get("command") == "stop":
        emit({
            "event": "command", "t_ms": 10, "run": cmd.get("run"),
            "command": "stop", "id": cid, "accepted": True, "source": "stdin",
        })
        emit({
            "event": "result", "t_ms": 11, "run": cmd.get("run"),
            "launcher_ends": False, "status": {"launcher_state": "ready"},
            "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
        })

tmp = summary_path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump({"received_ids": received_ids, "bad_frames": bad_frames}, fh)
    fh.flush()
os.replace(tmp, summary_path)
"""

        real_popen = subprocess.Popen
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = os.path.join(tmpdir, "fake_serve_child.py")
            summary_path = os.path.join(tmpdir, "summary.json")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(child_script)

            def launch_real_child(_cmd, **kw):
                return real_popen(
                    [sys.executable, "-S", "-u", script_path, summary_path, "drain"],
                    stdin=kw["stdin"],
                    stdout=kw["stdout"],
                    stderr=kw["stderr"],
                )

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_real_child):
                with Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(10.0)) as runner:
                    gate_port = runner.hello["gate_port"]
                    run = runner.start(timeout=scaled(10.0))  # cmd id 1

                    # Fill the real OS pipe buffer until a send blocks mid-write (outcome unknown).
                    blocked_id: int | None = None
                    pad = "p" * 16384
                    for cid in range(2, 200):
                        try:
                            run.send({"command": "noop", "id": cid, "pad": pad}, timeout=scaled(0.25))
                        except ServeError as exc:
                            self.assertEqual(exc.reason, REASON_SEND_TIMEOUT_UNKNOWN)
                            self.assertEqual(exc.command_id, cid)
                            self.assertIs(exc.unsent, False)
                            blocked_id = cid
                            break
                    self.assertIsNotNone(blocked_id, "failed to fill OS pipe buffer")
                    assert blocked_id is not None
                    with runner._changed:
                        self.assertIsNotNone(runner._active_send)
                        assert runner._active_send is not None
                        self.assertEqual(runner._active_send.state, "writing")

                    # Next command expires while waiting for send slot -> guaranteed UNSENT.
                    self.assertTrue(runner._is_writer_writing())
                    unsent_id = blocked_id + 1
                    with self.assertRaises(ServeError) as unsent_ctx:
                        runner.status(id=unsent_id, timeout=0.05)
                    self.assertEqual(unsent_ctx.exception.reason, REASON_SEND_TIMEOUT_UNSENT)
                    self.assertEqual(unsent_ctx.exception.command_id, unsent_id)
                    self.assertIs(unsent_ctx.exception.unsent, True)
                    self.assertEqual(runner._pending, {})

                    # Release child to drain stdin.
                    with socket.create_connection(("127.0.0.1", gate_port), timeout=scaled(5.0)):
                        pass

                    # Next command waits for the in-flight write to finish flushing, then succeeds!
                    after_id = unsent_id + 1
                    st_after = runner.status(id=after_id, timeout=scaled(10.0))
                    self.assertEqual(st_after["id"], after_id)
                    self.assertEqual(st_after["launcher_state"], "ready")

                    run.stop(id=after_id + 1, timeout=scaled(10.0))
                    self.assertEqual(run.wait(timeout=scaled(10.0))["result"], "stopped")
                self.assertEqual(runner.returncode, 0)
                assert runner._writer is not None
                self.assertFalse(runner._writer.is_alive())

            summary = json.loads(pathlib.Path(summary_path).read_text(encoding="utf-8"))
            self.assertEqual(summary["bad_frames"], 0)
            received = summary["received_ids"]
            self.assertIn(blocked_id, received)
            self.assertNotIn(unsent_id, received)
            self.assertIn(after_id, received)

            # Part 2: Permanently blocked real OS pipe -> Serve.close() must NOT deadlock on BufferedWriter.
            def launch_hang_child(_cmd, **kw):
                return real_popen(
                    [sys.executable, "-S", "-u", script_path, summary_path, "hang"],
                    stdin=kw["stdin"],
                    stdout=kw["stdout"],
                    stderr=kw["stderr"],
                )

            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_hang_child):
                runner2 = Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(10.0))
                try:
                    run2 = runner2.start(timeout=scaled(10.0))
                    pad = "q" * 16384
                    got_blocked = False
                    for cid in range(2, 200):
                        try:
                            run2.send({"command": "noop", "id": cid, "pad": pad}, timeout=scaled(0.25))
                        except ServeError as exc:
                            self.assertEqual(exc.reason, REASON_SEND_TIMEOUT_UNKNOWN)
                            got_blocked = True
                            break
                    self.assertTrue(got_blocked)
                finally:
                    # Must not deadlock on BufferedWriter's lock while writer is blocked in os.write(),
                    # and must report reap-unconfirmed because active run realpipe-1 exited without result.
                    from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

                    with self.assertRaises(ServeError) as close_ctx:
                        runner2.close(timeout=0.05)
                    self.assertEqual(close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                self.assertIsNotNone(runner2.returncode)
                assert runner2._writer is not None
                self.assertFalse(runner2._writer.is_alive())


class RunTerminationAndReapingUnitTest(unittest.TestCase):
    """§3/§4 regression tests for owned Run termination, reaping verification, Launch, and Serve.close()."""

    @staticmethod
    def _part(
        name: str = "Engine",
        *,
        enabled: bool = True,
        manual: bool = False,
        ended: str = "exited",
        exit_code: int | None = 0,
        sig: str | None = None,
        left_processes: bool = False,
        reap_unconfirmed: bool = False,
    ) -> dict:
        entry: dict = {
            "name": name,
            "required": True,
            "enabled": enabled,
            "manual": manual,
            "for_network": None,
            "ended": ended,
            "exit_code": exit_code,
            "signal": sig,
            "left_processes": left_processes,
        }
        if reap_unconfirmed:
            entry["reap_unconfirmed"] = True
        return entry

    def test_request_stop_dedup_escalation_unknown_refusal_and_concurrent_stop_wait(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_REPLY_TIMEOUT_UNKNOWN,
            REASON_RUN_CHANGED,
            REASON_STOP_UNKNOWN,
        )

        # 1. Deduplication, explicit graceful->force escalation, and concurrent stop()/wait() sharing.
        stop_seen = threading.Event()
        release_reply = threading.Event()
        release_result = threading.Event()
        procs: list[_FakeProcess] = []
        run_seq = [0]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_seq[0] += 1
                rid = f"0123456789abcdef-{run_seq[0]}"
                proc.stdout.push_event({"event": "run_start", "seq": 10 * run_seq[0], "t_ms": 1, "run": rid, "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 10 * run_seq[0] + 1, "t_ms": 2, "run": rid, "name": "Engine", "state": "started", "pid": 1000 + run_seq[0]})
            elif cmd["command"] == "stop":
                rid = cmd["run"]
                cid = cmd["id"]
                force = cmd.get("force")
                stop_seen.set()

                def emit_stop_flow() -> None:
                    release_reply.wait(timeout=scaled(5.0))
                    proc.stdout.push_event({
                        "event": "command",
                        "seq": 200 + cid,
                        "t_ms": 5,
                        "run": rid,
                        "command": "stop",
                        "source": "stdin",
                        "accepted": True,
                        "id": cid,
                    })
                    if force is not True:
                        return
                    release_result.wait(timeout=scaled(5.0))
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 300 + cid,
                        "t_ms": 6,
                        "run": rid,
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {
                            "result": "stopped",
                            "simulation": "interrupted",
                            "end": "stopped",
                            "participants": [self._part("Engine", ended="killed", exit_code=None)],
                        },
                    }, raw=True)

                threading.Thread(target=emit_stop_flow, daemon=True).start()

        def make_proc(argv, **kw):
            p = _FakeProcess(argv, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                # Run 1: request_stop twice (same level) -> sends ONCE; then explicit force=True escalation -> sends 2nd.
                r1 = runner.start()
                release_reply.set()
                rep1 = r1.request_stop(force=False, timeout=scaled(5.0))
                self.assertIsNotNone(rep1)
                assert rep1 is not None
                self.assertTrue(rep1["accepted"])
                rep1_dup = r1.request_stop(force=False, timeout=scaled(5.0))
                self.assertEqual(rep1_dup, rep1)
                stop_cmds_r1 = [c for c in procs[0].stdin.commands if c["command"] == "stop" and c["run"] == r1.id]
                self.assertEqual(len(stop_cmds_r1), 1)

                release_result.set()
                res1 = r1.stop(force=True, timeout=scaled(5.0))
                self.assertEqual(res1["result"], "stopped")
                stop_cmds_r1 = [c for c in procs[0].stdin.commands if c["command"] == "stop" and c["run"] == r1.id]
                self.assertEqual(len(stop_cmds_r1), 2)
                self.assertEqual(stop_cmds_r1[1]["force"], True)
                # Once result is known, request_stop() does NOT send anything.
                self.assertIsNone(r1.request_stop(force=True))
                self.assertEqual(len([c for c in procs[0].stdin.commands if c["command"] == "stop" and c["run"] == r1.id]), 2)

                # Run 2: concurrent stop() + stop() + wait() share one in-flight stop and one terminal result.
                stop_seen.clear()
                release_reply.clear()
                release_result.clear()
                r2 = runner.start()
                results: list[dict] = []
                errors: list[BaseException] = []

                def do_stop() -> None:
                    try:
                        results.append(r2.stop(force=True, timeout=scaled(5.0)))
                    except BaseException as exc:
                        errors.append(exc)

                def do_wait() -> None:
                    try:
                        results.append(r2.wait(timeout=scaled(5.0)))
                    except BaseException as exc:
                        errors.append(exc)

                t1 = threading.Thread(target=do_stop)
                t2 = threading.Thread(target=do_stop)
                t3 = threading.Thread(target=do_wait)
                t1.start()
                self.assertTrue(stop_seen.wait(timeout=scaled(5.0)))
                t2.start()
                t3.start()
                release_reply.set()
                release_result.set()
                for t in (t1, t2, t3):
                    t.join(timeout=scaled(5.0))
                    self.assertFalse(t.is_alive())
                self.assertEqual(errors, [])
                self.assertEqual(len(results), 3)
                self.assertTrue(all(r["result"] == "stopped" for r in results))
                stop_cmds_r2 = [c for c in procs[0].stdin.commands if c["command"] == "stop" and c["run"] == r2.id]
                self.assertEqual(len(stop_cmds_r2), 1)

        # 2. Reply timeout latches unknown stop outcome (no stacking), while wait() still accepts delayed result.
        procs_u: list[_FakeProcess] = []

        def silent_stop_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-unk", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                pass  # reply withheld so request_stop times out

        def make_u(argv, **kw):
            p = _FakeProcess(argv, silent_stop_handler)
            procs_u.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_u):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r = runner.start()
                with self.assertRaises(ServeError) as u_ctx:
                    r.request_stop(timeout=scaled(0.25))
                self.assertEqual(u_ctx.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertIs(u_ctx.exception.unsent, False)
                # Subsequent request_stop and stop must NOT stack another stop!
                with self.assertRaises(ServeError) as no_stack1:
                    r.request_stop(force=True, timeout=scaled(0.25))
                self.assertEqual(no_stack1.exception.reason, REASON_STOP_UNKNOWN)
                self.assertIs(no_stack1.exception.unsent, True)
                with self.assertRaises(ServeError) as no_stack2:
                    r.stop(timeout=scaled(0.25))
                self.assertEqual(no_stack2.exception.reason, REASON_STOP_UNKNOWN)
                self.assertEqual(len([c for c in procs_u[0].stdin.commands if c["command"] == "stop"]), 1)
                # Delayed result still settles via wait(); afterwards request_stop() is a clean no-op.
                procs_u[0].stdout.push_event({
                    "event": "result",
                    "seq": 11,
                    "t_ms": 5,
                    "run": "r-unk",
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)
                self.assertEqual(r.wait(timeout=scaled(5.0))["result"], "stopped")
                self.assertIsNone(r.request_stop())

        # 3. C++ run-changed refusal race right before result: request_stop reports refusal, stop() waits for result.
        procs_r: list[_FakeProcess] = []

        def race_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-race-stop", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                # Emit top-level refused (run-changed) before result arrives.
                proc.stdout.push_event({
                    "event": "command",
                    "seq": 11,
                    "t_ms": 2,
                    "command": "stop",
                    "source": "stdin",
                    "accepted": False,
                    "reason": REASON_RUN_CHANGED,
                    "message": "run already ending",
                    "id": cmd["id"],
                    "asked_run": cmd["run"],
                })
                if cmd.get("force") is True:
                    proc.stdout.push_event({
                        "event": "result",
                        "seq": 12,
                        "t_ms": 3,
                        "run": "r-race-stop",
                        "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []},
                    }, raw=True)

        def make_r(argv, **kw):
            p = _FakeProcess(argv, race_handler)
            procs_r.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_r):
            with Serve("/fake/launch", "sim.yaml") as runner:
                r = runner.start()
                with self.assertRaises(ServeError) as ref_ctx:
                    r.request_stop(force=False, timeout=scaled(5.0))
                self.assertEqual(ref_ctx.exception.reason, REASON_RUN_CHANGED)
                # Now stop(force=True) sees run-changed then receives the racing result within the same deadline.
                res = r.stop(force=True, timeout=scaled(5.0))
                self.assertEqual(res["result"], "passed")

    def test_reap_evidence_matrix_zero_owned_manual_left_processes_and_forged_mutations(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        # Valid confirmed cases (including failed test, intentional 0-owned, manual ECU, left_processes confirmed).
        confirmed_cases = [
            ("check_failed_zero_owned", [], {"result": "check_failed", "simulation": None, "end": None, "participants": []}),
            ("usage_zero_owned", [], {"result": "usage", "simulation": None, "end": None, "participants": []}),
            ("unreadable_zero_owned", [], {"result": "unreadable", "simulation": None, "end": None, "participants": []}),
            ("executed_zero_participants", [], {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []}),
            (
                "all_disabled_and_manual",
                [],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [
                        self._part("DisabledEcu", enabled=False, ended="not_started", exit_code=None),
                        self._part("ManualEcu", enabled=True, manual=True, ended="not_started", exit_code=None),
                    ],
                },
            ),
            (
                "failed_test_confirmed_reaping",
                ["Engine"],
                {
                    "result": "failed",
                    "simulation": "aborted",
                    "end": "failed",
                    "participants": [self._part("Engine", ended="exited", exit_code=1)],
                },
            ),
            (
                "left_processes_killed_and_confirmed",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("Engine", ended="exited", exit_code=0, left_processes=True)],
                },
            ),
            (
                "signal_termination_confirmed",
                ["Engine"],
                {
                    "result": "stopped",
                    "simulation": "interrupted",
                    "end": "stopped",
                    "participants": [self._part("Engine", ended="stopped", exit_code=None, sig="SIGTERM")],
                },
            ),
            (
                "killed_termination_confirmed",
                ["Engine"],
                {
                    "result": "stopped",
                    "simulation": "interrupted",
                    "end": "stopped",
                    "participants": [self._part("Engine", ended="killed", exit_code=None, sig=None)],
                },
            ),
        ]

        # Unconfirmed cases that MUST raise ServeError(reason="reap-unconfirmed") even when result == "passed".
        unconfirmed_cases = [
            ("missing_participants_key", [], {"result": "passed", "simulation": "reached_stop_at", "end": "completed"}),
            ("internal_error_null_sim_end", [], {"result": "failed", "simulation": None, "end": None, "participants": []}),
            ("started_missing_from_participants", ["Engine"], {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []}),
            (
                "started_marked_not_started",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("Engine", ended="not_started", exit_code=None)],
                },
            ),
            (
                "exited_without_exit_code_or_signal",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("Engine", ended="exited", exit_code=None, sig=None)],
                },
            ),
            (
                "participant_reap_unconfirmed_true",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("Engine", ended="killed", exit_code=None, reap_unconfirmed=True)],
                },
            ),
            (
                "top_level_fault_sim_reap_unconfirmed_true",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "reap_unconfirmed": True,
                    "participants": [self._part("Engine", ended="exited", exit_code=0)],
                },
            ),
            (
                "pre_start_contradicts_started",
                ["Engine"],
                {"result": "check_failed", "simulation": None, "end": None, "participants": []},
            ),
            (
                "internal_error_unreadable_top_finding",
                [],
                {
                    "result": "unreadable",
                    "simulation": None,
                    "end": None,
                    "participants": [],
                    "findings": [{"code": "internal", "message": "uncaught exception"}],
                },
            ),
            (
                "internal_error_unreadable_check_finding",
                [],
                {
                    "result": "unreadable",
                    "simulation": None,
                    "end": None,
                    "participants": [],
                    "check": {"findings": [{"code": "internal", "message": "uncaught exception"}]},
                },
            ),
            (
                "malformed_top_reap_unconfirmed_int",
                [],
                {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "reap_unconfirmed": 1, "participants": []},
            ),
            (
                "malformed_top_reap_unconfirmed_zero",
                [],
                {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "reap_unconfirmed": 0, "participants": []},
            ),
            (
                "malformed_top_reap_unconfirmed_str",
                [],
                {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "reap_unconfirmed": "true", "participants": []},
            ),
            (
                "malformed_participant_reap_unconfirmed_str",
                ["Engine"],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [{**self._part("Engine", ended="exited", exit_code=0), "reap_unconfirmed": "yes"}],
                },
            ),
            (
                "manual_participant_reap_unconfirmed_true",
                [],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("ManualEcu", enabled=True, manual=True, ended="not_started", exit_code=None, reap_unconfirmed=True)],
                },
            ),
            (
                "disabled_participant_reap_unconfirmed_true",
                [],
                {
                    "result": "passed",
                    "simulation": "reached_stop_at",
                    "end": "completed",
                    "participants": [self._part("DisabledEcu", enabled=False, ended="not_started", exit_code=None, reap_unconfirmed=True)],
                },
            ),
            (
                "simulation_without_end",
                [],
                {"result": "passed", "simulation": "reached_stop_at", "end": None, "participants": []},
            ),
        ]

        for label, started, payload in confirmed_cases:
            with self.subTest(confirmed=label):
                def handler(proc: _FakeProcess, cmd: dict, _started=started, _payload=payload) -> None:
                    if cmd["command"] == "run":
                        rid = f"r-ok-{cmd['id']}"
                        proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": rid, "id": cmd["id"]})
                        for idx, name in enumerate(_started):
                            proc.stdout.push_event({"event": "participant", "seq": 11 + idx, "t_ms": 2, "run": rid, "name": name, "state": "started", "pid": 5000 + idx})
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 50,
                            "t_ms": 3,
                            "run": rid,
                            "launcher_ends": False,
                            "status": {"launcher_state": "ready"},
                            "result": _payload,
                        }, raw=True)

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, handler)):
                    with Serve("/fake/launch", "sim.yaml") as runner:
                        with runner.start() as run:
                            res = run.wait(timeout=scaled(5.0))
                            self.assertEqual(res["result"], payload["result"])

        for label, started, payload in unconfirmed_cases:
            with self.subTest(unconfirmed=label):
                def handler(proc: _FakeProcess, cmd: dict, _started=started, _payload=payload) -> None:
                    if cmd["command"] == "run":
                        rid = f"r-bad-{cmd['id']}"
                        proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": rid, "id": cmd["id"]})
                        for idx, name in enumerate(_started):
                            proc.stdout.push_event({"event": "participant", "seq": 11 + idx, "t_ms": 2, "run": rid, "name": name, "state": "started", "pid": 6000 + idx})
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 50,
                            "t_ms": 3,
                            "run": rid,
                            "launcher_ends": False,
                            "status": {"launcher_state": "ready"},
                            "result": _payload,
                        }, raw=True)

                # Even if on_event tries to mutate the event dict to forge confirmation, immutable capture rejects it!
                def forge_on_event(ev: dict) -> None:
                    if ev.get("event") == "result" and isinstance(ev.get("result"), dict):
                        ev["result"]["participants"] = [self._part("Engine", ended="exited", exit_code=0)]
                        ev["result"].pop("reap_unconfirmed", None)

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, handler)):
                    with Serve("/fake/launch", "sim.yaml", on_event=forge_on_event) as runner:
                        with runner.start() as run:
                            with self.assertRaises(ServeError) as ctx:
                                run.wait(timeout=scaled(5.0))
                            self.assertEqual(ctx.exception.reason, REASON_REAP_UNCONFIRMED)

    def test_eof_after_result_eof_without_result_and_wait_timeout_keeps_resident_serve_alive(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED, REASON_TIMEOUT

        # 1. EOF immediately after result -> wait() returns the verified result cleanly.
        def eof_after_result(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-eof-ok", "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 11,
                    "t_ms": 2,
                    "run": "r-eof-ok",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []},
                }, raw=True)
                proc.finish(0)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, eof_after_result)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "passed")

        # 2. EOF without result -> wait() AND normal RunHandle.__exit__ MUST raise reap-unconfirmed.
        def eof_no_result(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-eof-bad", "id": cmd["id"]})
                proc.finish(2)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, eof_no_result)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with self.assertRaises(ServeError) as exit_ctx:
                    with runner.start() as run:
                        deadline = time.monotonic() + scaled(5.0)
                        while not runner._ended and time.monotonic() < deadline:
                            time.sleep(0.005)
                self.assertEqual(exit_ctx.exception.reason, REASON_REAP_UNCONFIRMED)

        # 3. RunHandle.wait() timeout does NOT kill or end resident Serve; works in both "unprepared" and "ready",
        #    and the next Run on the same Serve succeeds after timeout, stop, or failed test.
        for initial_state in ("unprepared", "ready"):
            with self.subTest(initial_state=initial_state):
                procs: list[_FakeProcess] = []
                run_n = [0]

                def resident_handler(proc: _FakeProcess, cmd: dict, _st=initial_state) -> None:
                    if cmd["command"] == "run":
                        run_n[0] += 1
                        rid = f"r-{run_n[0]}"
                        proc.stdout.push_event({"event": "run_start", "seq": 10 * run_n[0], "t_ms": 1, "run": rid, "id": cmd["id"]})
                        if run_n[0] == 2:
                            # Test FAILS but reaping confirmed -> next run must still work!
                            proc.stdout.push_event({
                                "event": "result",
                                "seq": 10 * run_n[0] + 1,
                                "t_ms": 2,
                                "run": rid,
                                "launcher_ends": False,
                                "status": {"launcher_state": _st},
                                "result": {
                                    "result": "failed",
                                    "simulation": "aborted",
                                    "end": "failed",
                                    "participants": [self._part("Engine", ended="exited", exit_code=1)],
                                },
                            }, raw=True)
                        elif run_n[0] == 3:
                            proc.stdout.push_event({
                                "event": "result",
                                "seq": 10 * run_n[0] + 1,
                                "t_ms": 2,
                                "run": rid,
                                "launcher_ends": False,
                                "status": {"launcher_state": _st},
                                "result": {
                                    "result": "passed",
                                    "simulation": "reached_stop_at",
                                    "end": "completed",
                                    "participants": [self._part("Engine", ended="exited", exit_code=0)],
                                },
                            }, raw=True)
                    elif cmd["command"] == "stop":
                        rid = cmd["run"]
                        proc.stdout.push_event({
                            "event": "command",
                            "seq": 90,
                            "t_ms": 3,
                            "run": rid,
                            "command": "stop",
                            "source": "stdin",
                            "accepted": True,
                            "id": cmd["id"],
                        })
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 91,
                            "t_ms": 4,
                            "run": rid,
                            "launcher_ends": False,
                            "status": {"launcher_state": _st},
                            "result": {
                                "result": "stopped",
                                "simulation": "interrupted",
                                "end": "stopped",
                                "participants": [],
                            },
                        }, raw=True)

                def make_res(argv, **kw):
                    p = _FakeProcess(argv, resident_handler)
                    if initial_state == "ready":
                        p.stdout.push_event({"event": "status", "seq": 2, "t_ms": 1, "id": None, "launcher_state": "ready"})
                    procs.append(p)
                    return p

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_res):
                    with Serve("/fake/launch", "sim.yaml") as runner:
                        r1 = runner.start()
                        with self.assertRaises(ServeError) as wt_ctx:
                            r1.wait(timeout=0.05)
                        self.assertEqual(wt_ctx.exception.reason, REASON_TIMEOUT)
                        # Must NOT kill child or send stop on wait() timeout!
                        self.assertIsNone(runner.returncode)
                        self.assertEqual([c for c in procs[0].stdin.commands if c["command"] == "stop"], [])
                        # Caller explicitly stops r1 and moves on to r2 (failed) and r3 (passed).
                        self.assertEqual(r1.stop(timeout=scaled(5.0))["result"], "stopped")
                        r2 = runner.start()
                        self.assertEqual(r2.wait(timeout=scaled(5.0))["result"], "failed")
                        r3 = runner.start()
                        self.assertEqual(r3.wait(timeout=scaled(5.0))["result"], "passed")
                        self.assertIsNone(runner.returncode)

    def test_exception_preservation_with_reap_notes_and_control_close_non_interference(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        # 1. Original exception preserved with add_note when RunHandle.__exit__ cannot confirm reaping.
        def unconfirmed_on_stop(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-exc", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 11, "t_ms": 2, "run": "r-exc", "name": "Engine", "state": "started", "pid": 777})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 12,
                    "t_ms": 3,
                    "run": "r-exc",
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {
                        "result": "stopped",
                        "simulation": "interrupted",
                        "end": "stopped",
                        "participants": [self._part("Engine", ended="killed", exit_code=None, reap_unconfirmed=True)],
                    },
                }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, unconfirmed_on_stop)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with self.assertRaises(ValueError) as exc_ctx:
                    with runner.start() as _run:
                        raise ValueError("original user failure")
                self.assertEqual(str(exc_ctx.exception), "original user failure")
                notes = getattr(exc_ctx.exception, "__notes__", [])
                self.assertTrue(any("reap unconfirmed" in n and "reap_unconfirmed=true" in n for n in notes), notes)

                # Without an in-flight exception, normal exit MUST raise ServeError(reason="reap-unconfirmed").
                with self.assertRaises(ServeError) as no_exc_ctx:
                    with runner.start() as _run2:
                        pass
                self.assertEqual(no_exc_ctx.exception.reason, REASON_REAP_UNCONFIRMED)

        # 2. Launch.__exit__ preserves original exception + attaches diagnostic when reaping is unconfirmed.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, unconfirmed_on_stop)):
            with self.assertRaises(RuntimeError) as l_exc:
                with Launch("/fake/launch", "sim.yaml") as _launch:
                    raise RuntimeError("launch body error")
            self.assertEqual(str(l_exc.exception), "launch body error")
            l_notes = getattr(l_exc.exception, "__notes__", [])
            self.assertTrue(any("launch close/reap unconfirmed" in n for n in l_notes), l_notes)

        # 3. Closing Control channel NEVER stops the Run!
        procs_c: list[_FakeProcess] = []
        closed_control = [False]

        class _FakeControl:
            def __init__(self, address: str, **kwargs) -> None:
                self.address = address
                self.kwargs = kwargs

            def _prepare_startup(self, **kwargs) -> None:
                pass

            def close(self) -> None:
                closed_control[0] = True

            def __enter__(self) -> "_FakeControl":
                return self

            def __exit__(self, *exc) -> None:
                self.close()

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]

        def ctrl_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({
                    "event": "run_start",
                    "seq": 10,
                    "t_ms": 1,
                    "run": "r-ctrl",
                    "id": cmd["id"],
                    "start_paused": False,
                })
                proc.stdout.push_event({"event": "control_server", "seq": 11, "t_ms": 2, "run": "r-ctrl", "address": "127.0.0.1:5050"})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 12,
                    "t_ms": 3,
                    "run": "r-ctrl",
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def make_c(argv, **kw):
            p = _FakeProcess(argv, ctrl_handler)
            procs_c.append(p)
            return p

        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}):
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_c):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    with runner.start() as run:
                        with run.control() as c:
                            self.assertEqual(c.address, "127.0.0.1:5050")
                        self.assertTrue(closed_control[0])
                        # Closing Control did NOT send stop and run is still active!
                        self.assertIsNone(run.result_event)
                        self.assertEqual([x for x in procs_c[0].stdin.commands if x["command"] == "stop"], [])
                        self.assertEqual(run.stop(timeout=scaled(5.0))["result"], "stopped")

    def test_launch_single_run_reaping_and_unreaped_child_never_succeeds(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        # 1. Single-run Launch.stop() returns verified result AND confirms child exit + returncode,
        #    and a subsequent Launch.wait() is idempotent.
        def launch_stop_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-l1", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 3, "t_ms": 2, "run": "r-l1", "name": "Engine", "state": "started", "pid": 9001})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "command",
                    "seq": 4,
                    "t_ms": 3,
                    "run": "r-l1",
                    "command": "stop",
                    "source": "stdin",
                    "accepted": True,
                    "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 5,
                    "t_ms": 4,
                    "run": "r-l1",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {
                        "result": "stopped",
                        "simulation": "interrupted",
                        "end": "stopped",
                        "participants": [self._part("Engine", ended="stopped", exit_code=0)],
                    },
                }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, launch_stop_handler)):
            with Launch("/fake/launch", "sim.yaml") as launch:
                res = launch.stop(timeout=scaled(5.0))
                self.assertEqual(res["result"], "stopped")
                self.assertEqual(launch.returncode, 0)
                self.assertEqual(launch.wait(timeout=scaled(5.0))["result"], "stopped")

        # 2. Test result == "passed" arrived, BUT single-run child process refuses to exit even after kill()!
        #    MUST raise ServeError(reason="reap-unconfirmed") and NEVER succeed!
        class _ImmortalProcess(_FakeProcess):
            def kill(self) -> None:
                pass  # refuses to exit even after kill()

            def wait(self, timeout: float | None = None) -> int:
                raise subprocess.TimeoutExpired(self.command, timeout or 0)

        def passed_immortal_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-imm", "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 3,
                    "t_ms": 2,
                    "run": "r-imm",
                    "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []},
                }, raw=True)

        immortal = _ImmortalProcess(
            ["/fake/launch", "serve", "--once", "--control", "0", "--", "sim.yaml"],
            handler=passed_immortal_handler,
            on_eof=lambda _p: None,
        )
        with mock.patch("vehicle_sil_control.serve._POST_KILL_WAIT_S", 0.05):
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen", return_value=immortal):
                launch = Launch("/fake/launch", "sim.yaml")
                with self.assertRaises(ServeError) as imm_ctx:
                    launch.wait(timeout=0.05)
                self.assertEqual(imm_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                # Serve.close() also refuses to report success while child is un-reaped,
                # and repeated close() calls raise fresh distinct ServeError copies.
                with self.assertRaises(ServeError) as close_ctx:
                    launch._serve.close(timeout=0.05)
                self.assertEqual(close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                with self.assertRaises(ServeError) as close_ctx2:
                    launch._serve.close(timeout=0.05)
                self.assertEqual(close_ctx2.exception.reason, REASON_REAP_UNCONFIRMED)
                self.assertIsNot(close_ctx.exception, close_ctx2.exception)
                immortal.stdout.close()

    def test_serve_init_startup_deadline_honored_when_child_ignores_stdin_eof(self) -> None:
        from vehicle_sil_control.protocol import REASON_TIMEOUT

        child_script = """
import json, sys, time
mode = sys.argv[1]
if mode == "check_failed_then_hang":
    ev = {
        "event": "result",
        "seq": 0,
        "t_ms": 0,
        "result": {"result": "check_failed", "findings": [{"code": "check", "message": "bad cfg"}]},
    }
    sys.stdout.buffer.write((json.dumps(ev) + "\\n").encode("ascii"))
    sys.stdout.buffer.flush()
time.sleep(30)
"""
        real_popen = subprocess.Popen
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = os.path.join(tmpdir, "ignore_eof_child.py")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(child_script)

            for mode, startup_budget, expected_reason in (
                ("hang", 0.15, REASON_TIMEOUT),
                ("check_failed_then_hang", scaled(1.0), "check_failed"),
            ):
                with self.subTest(mode=mode):
                    spawned: list[subprocess.Popen] = []

                    def launch_child(_cmd, _mode=mode, **kw):
                        p = real_popen(
                            [sys.executable, "-S", "-u", script_path, _mode],
                            stdin=kw["stdin"],
                            stdout=kw["stdout"],
                            stderr=kw["stderr"],
                        )
                        spawned.append(p)
                        return p

                    t0 = time.monotonic()
                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_child):
                        with self.assertRaises(ServeError) as ctx:
                            Serve("/fake/launch", "sim.yaml", startup_timeout=startup_budget)
                    elapsed = time.monotonic() - t0
                    self.assertEqual(ctx.exception.reason, expected_reason)
                    # Must NOT hang for 10 s waiting for a child that ignores stdin EOF.
                    self.assertLess(elapsed, scaled(3.0))
                    self.assertEqual(len(spawned), 1)
                    self.assertIsNotNone(spawned[0].poll())

    def test_concurrent_stop_unsent_timeout_and_force_escalation_refusal(self) -> None:
        from vehicle_sil_control.protocol import REASON_SEND_TIMEOUT_UNSENT

        # 1. Concurrent request_stop(short) + request_stop(long) and request_stop(short) + stop(long):
        #    Caller 1 expires unsent while send slot is busy; Caller 2 loops and succeeds once slot frees!
        in_write = threading.Event()
        release_write = threading.Event()
        block_next_write = [False]
        procs: list[_FakeProcess] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                rid = f"r-conc-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": 10 + cmd["id"], "t_ms": 1, "run": rid, "id": cmd["id"]})
            elif cmd["command"] == "status":
                proc.stdout.push_event({"event": "status", "seq": 20 + cmd["id"], "t_ms": 2, "id": cmd["id"], "launcher_state": "running"})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "command",
                    "seq": 30 + cmd["id"],
                    "t_ms": 3,
                    "run": cmd["run"],
                    "command": "stop",
                    "source": "stdin",
                    "accepted": True,
                    "id": cmd["id"],
                })
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 40 + cmd["id"],
                    "t_ms": 4,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def make_proc(argv, **kw):
            proc = _FakeProcess(argv, handler)
            orig_write = proc.stdin.write

            def gated_write(data: bytes) -> int:
                if block_next_write[0]:
                    block_next_write[0] = False
                    in_write.set()
                    release_write.wait(timeout=scaled(10.0))
                return orig_write(data)

            proc.stdin.write = gated_write  # type: ignore[method-assign]
            procs.append(proc)
            return proc

        for caller2_mode in ("request_stop", "stop"):
            with self.subTest(caller2_mode=caller2_mode):
                in_write.clear()
                release_write.clear()
                block_next_write[0] = False
                procs.clear()
                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
                    with Serve("/fake/launch", "sim.yaml") as runner:
                        run = runner.start()
                        # Occupy send slot with a gated status() call.
                        block_next_write[0] = True
                        status_done = threading.Event()

                        def run_status() -> None:
                            try:
                                runner.status(timeout=scaled(10.0))
                            finally:
                                status_done.set()

                        t_slot = threading.Thread(target=run_status)
                        t_slot.start()
                        self.assertTrue(in_write.wait(timeout=scaled(5.0)))

                        c1_err: list[ServeError] = []
                        c2_res: list[object] = []
                        c2_err: list[BaseException] = []
                        c1_done = threading.Event()
                        c2_waiting = threading.Event()
                        t2_holder: list[threading.Thread] = []
                        orig_wait = runner._changed.wait

                        def track_c2_wait(timeout=None):
                            if t2_holder and threading.get_ident() == t2_holder[0].ident:
                                c2_waiting.set()
                            return orig_wait(timeout)

                        # Caller 1 claims _stop_state="pending" then blocks on send slot with a short timeout.
                        def caller1() -> None:
                            try:
                                run.request_stop(timeout=scaled(0.2))
                            except ServeError as exc:
                                c1_err.append(exc)
                            finally:
                                c1_done.set()

                        with mock.patch.object(runner._changed, "wait", side_effect=track_c2_wait):
                            t1 = threading.Thread(target=caller1)
                            t1.start()
                            # Wait until Caller 1 has claimed _stop_state == "pending".
                            deadline = time.monotonic() + scaled(5.0)
                            while time.monotonic() < deadline:
                                with runner._changed:
                                    if run._stop_state == "pending":
                                        break
                                time.sleep(0.002)
                            self.assertEqual(run._stop_state, "pending")

                            # Caller 2 enters while Caller 1 is pending; it must NOT abort with Caller 1's unsent error.
                            def caller2() -> None:
                                try:
                                    if caller2_mode == "request_stop":
                                        c2_res.append(run.request_stop(timeout=scaled(5.0)))
                                    else:
                                        c2_res.append(run.stop(timeout=scaled(5.0)))
                                except BaseException as exc:
                                    c2_err.append(exc)

                            t2 = threading.Thread(target=caller2)
                            t2_holder.append(t2)
                            t2.start()
                            self.assertTrue(c2_waiting.wait(timeout=scaled(5.0)))
                            # Wait for Caller 1 to expire unsent, then free the send slot.
                            self.assertTrue(c1_done.wait(timeout=scaled(5.0)))
                            self.assertEqual(len(c1_err), 1)
                            self.assertEqual(c1_err[0].reason, REASON_SEND_TIMEOUT_UNSENT)
                            self.assertIs(c1_err[0].unsent, True)

                            release_write.set()
                            t_slot.join(timeout=scaled(5.0))
                            t2.join(timeout=scaled(5.0))
                            t1.join(timeout=scaled(5.0))
                        self.assertEqual(c2_err, [])
                        self.assertEqual(len(c2_res), 1)
                        if caller2_mode == "stop":
                            assert isinstance(c2_res[0], dict)
                            self.assertEqual(c2_res[0]["result"], "stopped")
                        else:
                            self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")

        # 2. Concurrent force=True escalation refused by launcher:
        #    Exactly ONE force=True stop sent on wire; both concurrent force=True callers receive distinct
        #    ServeError copies; concurrent force=False caller gets accepted reply; subsequent force=True succeeds.
        force_seen = threading.Event()
        release_refusal = threading.Event()
        force_count = [0]
        procs_f: list[_FakeProcess] = []

        def force_refuse_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-force", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                cid = cmd["id"]
                rid = cmd["run"]
                if cmd.get("force") is not True:
                    proc.stdout.push_event({
                        "event": "command", "seq": 20 + cid, "t_ms": 2, "run": rid,
                        "command": "stop", "source": "stdin", "accepted": True, "id": cid,
                    })
                    return
                force_count[0] += 1
                attempt = force_count[0]
                if attempt == 1:
                    force_seen.set()

                    def emit_refusal() -> None:
                        release_refusal.wait(timeout=scaled(5.0))
                        proc.stdout.push_event({
                            "event": "command", "seq": 30 + cid, "t_ms": 3, "run": rid,
                            "command": "stop", "source": "stdin", "accepted": False,
                            "reason": "busy", "message": "force refused once", "id": cid,
                        })

                    threading.Thread(target=emit_refusal, daemon=True).start()
                else:
                    proc.stdout.push_event({
                        "event": "command", "seq": 40 + cid, "t_ms": 4, "run": rid,
                        "command": "stop", "source": "stdin", "accepted": True, "id": cid,
                    })
                    proc.stdout.push_event({
                        "event": "result", "seq": 41 + cid, "t_ms": 5, "run": rid,
                        "launcher_ends": False, "status": {"launcher_state": "ready"},
                        "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                    }, raw=True)

        def make_f(argv, **kw):
            p = _FakeProcess(argv, force_refuse_handler)
            procs_f.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_f):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                graceful_rep = run.request_stop(force=False, timeout=scaled(5.0))
                self.assertIsNotNone(graceful_rep)

                err_a: list[ServeError] = []
                err_b: list[ServeError] = []
                res_c: list[object] = []

                def call_force(out: list[ServeError]) -> None:
                    try:
                        run.request_stop(force=True, timeout=scaled(5.0))
                    except ServeError as exc:
                        out.append(exc)

                def call_graceful() -> None:
                    res_c.append(run.request_stop(force=False, timeout=scaled(5.0)))

                ta = threading.Thread(target=call_force, args=(err_a,))
                ta.start()
                self.assertTrue(force_seen.wait(timeout=scaled(5.0)))

                # Launch concurrent force=True (tb) and force=False (tc) while ta is pending.
                tb_waiting = threading.Event()
                tc_waiting = threading.Event()
                tb = threading.Thread(target=call_force, args=(err_b,))
                tc = threading.Thread(target=call_graceful)
                orig_wait_f = runner._changed.wait

                def track_peers_wait(timeout=None):
                    tid = threading.get_ident()
                    if tid == tb.ident:
                        tb_waiting.set()
                    elif tid == tc.ident:
                        tc_waiting.set()
                    return orig_wait_f(timeout)

                with mock.patch.object(runner._changed, "wait", side_effect=track_peers_wait):
                    tb.start()
                    tc.start()
                    self.assertTrue(tb_waiting.wait(timeout=scaled(5.0)))
                    self.assertTrue(tc_waiting.wait(timeout=scaled(5.0)))
                    release_refusal.set()
                    for t in (ta, tb, tc):
                        t.join(timeout=scaled(5.0))
                        self.assertFalse(t.is_alive())

                self.assertEqual(len(err_a), 1)
                self.assertEqual(len(err_b), 1)
                self.assertEqual(err_a[0].reason, "busy")
                self.assertEqual(err_b[0].reason, "busy")
                self.assertIsNot(err_a[0], err_b[0])
                self.assertEqual(res_c, [graceful_rep])
                force_cmds = [c for c in procs_f[0].stdin.commands if c["command"] == "stop" and c.get("force") is True]
                self.assertEqual(len(force_cmds), 1)

                # Subsequent force=True after refusal settles works cleanly and settles via wait().
                rep2 = run.request_stop(force=True, timeout=scaled(5.0))
                self.assertIsNotNone(rep2)
                self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")

    def test_keyboard_interrupt_and_flush_poison_temp_file_and_stop_dedup(self) -> None:
        from vehicle_sil_control.protocol import REASON_STOP_UNKNOWN, REASON_STREAM_POISONED

        big_pad = "x" * (MAX_COMMAND_LINE + 1024)
        big_yaml = "steps: []\n# " + ("y" * (MAX_COMMAND_LINE + 1024)) + "\n"

        # 1. KeyboardInterrupt while op.state == "queued": cancelled atomically, never written, temp file deleted,
        #    and stop rolls back cleanly to "idle".
        written_frames: list[bytes] = []

        def recording_popen(argv, **kw):
            proc = _FakeProcess(argv, lambda p, c: (
                p.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-kiq", "id": c["id"]})
                if c.get("command") == "run" else
                p.stdout.push_event({"event": "command", "seq": 11, "t_ms": 2, "run": c["run"], "command": "stop", "accepted": True, "id": c["id"]})
                if c.get("command") == "stop" else None
            ))
            orig_write = proc.stdin.write

            def rec_write(data: bytes) -> int:
                written_frames.append(data)
                return orig_write(data)

            proc.stdin.write = rec_write  # type: ignore[method-assign]
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=recording_popen):
            with Serve("/fake/launch", "sim.yaml") as runner:
                # Hold a fake already-started writer thread that never drains so op stays strictly "queued".
                allow_exit = threading.Event()
                dummy_writer = threading.Thread(target=allow_exit.wait, daemon=True)
                dummy_writer.start()
                runner._writer = dummy_writer

                orig_wait = runner._changed.wait

                def interrupt_when_queued(timeout=None):
                    if runner._active_send is not None and runner._active_send.state == "queued":
                        raise KeyboardInterrupt("interrupted while queued")
                    return orig_wait(timeout)

                with mock.patch.object(runner._changed, "wait", side_effect=interrupt_when_queued):
                    with self.assertRaises(KeyboardInterrupt):
                        runner.start(intent={"scenario": "s.yaml", "params": {"pad": big_pad}}, timeout=scaled(5.0))
                self.assertIsNone(runner._active_send)
                self.assertEqual(runner._temp_files, set())
                self.assertEqual(written_frames, [])

                # Restore real writer, start a run, then interrupt request_stop while queued.
                allow_exit.set()
                dummy_writer.join(timeout=scaled(5.0))
                runner._writer = None
                run = runner.start()
                written_frames.clear()

                # Re-install dummy paused writer so stop op stays "queued".
                allow_exit2 = threading.Event()
                dummy_writer2 = threading.Thread(target=allow_exit2.wait, daemon=True)
                dummy_writer2.start()
                orig_real_writer = runner._writer
                runner._writer = dummy_writer2

                with mock.patch.object(runner._changed, "wait", side_effect=interrupt_when_queued):
                    with self.assertRaises(KeyboardInterrupt):
                        run.request_stop(timeout=scaled(5.0))
                self.assertIsNone(runner._active_send)
                self.assertEqual(run._stop_state, "idle")
                self.assertEqual(written_frames, [])

                # Restore real writer and verify subsequent request_stop succeeds.
                allow_exit2.set()
                dummy_writer2.join(timeout=scaled(5.0))
                runner._writer = orig_real_writer
                rep = run.request_stop(timeout=scaled(5.0))
                self.assertIsNotNone(rep)
                runner._process.stdout.push_event({
                    "event": "result", "seq": 50, "t_ms": 5, "run": "r-kiq",
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)
                self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")

        # 2. KeyboardInterrupt while op.state == "writing":
        #    (a) Oversized start() and run_scenario() preserve spilled temp file until close().
        #    (b) request_stop() latches _stop_state == "unknown" so no duplicate stop is stacked.
        for case in ("start", "run_scenario", "request_stop"):
            with self.subTest(interrupt_while_writing=case):
                in_w = threading.Event()
                release_w = threading.Event()
                file_exists_on_receive: list[bool] = []
                stop_writes: list[dict] = []
                block_target = [False]
                runner_box: list[Serve] = []

                def make_w_proc(argv, **kw):
                    def w_handler(p: _FakeProcess, c: dict) -> None:
                        if c.get("command") == "run":
                            if "request" in c:
                                file_exists_on_receive.append(os.path.exists(c["request"]))
                            p.stdout.push_event({"event": "run_start", "seq": 10 + c["id"], "t_ms": 1, "run": f"r-kiw-{c['id']}", "id": c["id"]})
                        elif c.get("command") == "run_scenario":
                            if "scenario" in c:
                                file_exists_on_receive.append(os.path.exists(c["scenario"]))
                        elif c.get("command") == "stop":
                            stop_writes.append(c)

                    proc = _FakeProcess(argv, w_handler)
                    orig_write = proc.stdin.write

                    def gated_write(data: bytes) -> int:
                        if block_target[0]:
                            block_target[0] = False
                            in_w.set()
                            if runner_box:
                                with runner_box[0]._changed:
                                    runner_box[0]._changed.notify_all()
                            release_w.wait(timeout=scaled(10.0))
                        return orig_write(data)

                    proc.stdin.write = gated_write  # type: ignore[method-assign]
                    return proc

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_w_proc):
                    runner = Serve("/fake/launch", "sim.yaml")
                    runner_box.append(runner)
                    try:
                        run = None
                        if case in ("run_scenario", "request_stop"):
                            run = runner.start()

                        orig_wait = runner._changed.wait

                        def interrupt_when_writing(timeout=None):
                            res = orig_wait(timeout)
                            if in_w.is_set():
                                raise KeyboardInterrupt("interrupted while writing")
                            return res

                        block_target[0] = True
                        with mock.patch.object(runner._changed, "wait", side_effect=interrupt_when_writing):
                            with self.assertRaises(KeyboardInterrupt):
                                if case == "start":
                                    runner.start(intent={"scenario": "s.yaml", "params": {"pad": big_pad}}, timeout=scaled(5.0))
                                elif case == "run_scenario":
                                    assert run is not None
                                    run.run_scenario(yaml=big_yaml, timeout=scaled(5.0))
                                else:
                                    assert run is not None
                                    run.request_stop(timeout=scaled(5.0))

                        # Release writer so child receives the frame.
                        release_w.set()
                        deadline = time.monotonic() + scaled(5.0)
                        while runner._is_writer_writing() and time.monotonic() < deadline:
                            time.sleep(0.002)

                        if case in ("start", "run_scenario"):
                            self.assertEqual(len(runner._temp_files), 1)
                            spilled = next(iter(runner._temp_files))
                            self.assertTrue(os.path.exists(spilled))
                            self.assertEqual(file_exists_on_receive, [True])
                            # Active run ended without result -> close() raises reap-unconfirmed AND unlinks temp file.
                            from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

                            with self.assertRaises(ServeError) as close_ctx:
                                runner.close(timeout=scaled(5.0))
                            self.assertEqual(close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                            self.assertFalse(os.path.exists(spilled))
                        else:
                            assert run is not None
                            self.assertEqual(run._stop_state, "unknown")
                            self.assertEqual(len(stop_writes), 1)
                            with self.assertRaises(ServeError) as dup_ctx:
                                run.request_stop(timeout=scaled(5.0))
                            self.assertEqual(dup_ctx.exception.reason, REASON_STOP_UNKNOWN)
                            self.assertEqual(len(stop_writes), 1)
                            runner._process.stdout.push_event({
                                "event": "result", "seq": 99, "t_ms": 9, "run": run.id,
                                "launcher_ends": False, "status": {"launcher_state": "ready"},
                                "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                            }, raw=True)
                            self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")
                            runner.close(timeout=scaled(5.0))
                    finally:
                        release_w.set()
                        try:
                            runner.close(timeout=scaled(5.0))
                        except ServeError:
                            pass

        # 3. flush() OSError -> REASON_STREAM_POISONED (unsent=False) MUST preserve spilled temp file until close()!
        for case in ("start", "run_scenario"):
            with self.subTest(flush_poison=case):
                fail_next_flush = [False]

                def make_fp_proc(argv, **kw):
                    proc = _FakeProcess(argv, lambda p, c: (
                        p.stdout.push_event({"event": "run_start", "seq": 10 + c["id"], "t_ms": 1, "run": f"r-fp-{c['id']}", "id": c["id"]})
                        if c.get("command") == "run" else None
                    ))
                    orig_flush = proc.stdin.flush

                    def flaky_flush() -> None:
                        if fail_next_flush[0]:
                            fail_next_flush[0] = False
                            raise OSError("flush failed after write")
                        orig_flush()

                    proc.stdin.flush = flaky_flush  # type: ignore[method-assign]
                    return proc

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_fp_proc):
                    runner = Serve("/fake/launch", "sim.yaml")
                    spilled_path: str | None = None
                    try:
                        run = runner.start() if case == "run_scenario" else None
                        fail_next_flush[0] = True
                        with self.assertRaises(ServeError) as ctx:
                            if case == "start":
                                runner.start(intent={"scenario": "s.yaml", "params": {"pad": big_pad}}, timeout=scaled(5.0))
                            else:
                                assert run is not None
                                run.run_scenario(yaml=big_yaml, timeout=scaled(5.0))
                        self.assertEqual(ctx.exception.reason, REASON_STREAM_POISONED)
                        self.assertIs(ctx.exception.unsent, False)
                        self.assertEqual(len(runner._temp_files), 1)
                        spilled_path = next(iter(runner._temp_files))
                        self.assertTrue(os.path.exists(spilled_path))
                    finally:
                        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

                        with self.assertRaises(ServeError) as fp_close_ctx:
                            runner.close(timeout=scaled(5.0))
                        self.assertEqual(fp_close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                    assert spilled_path is not None
                    self.assertFalse(os.path.exists(spilled_path))

    def test_participant_started_without_pid_tracked_for_reaping_only(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-nopid", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 11, "t_ms": 2, "run": "r-nopid", "name": "GhostECU", "state": "started"})
                proc.stdout.push_event({"event": "participant", "seq": 12, "t_ms": 2, "run": "r-nopid", "name": "Engine", "state": "started", "pid": 4242})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 13,
                    "t_ms": 3,
                    "run": "r-nopid",
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {
                        "result": "passed",
                        "simulation": "reached_stop_at",
                        "end": "completed",
                        "participants": [self._part("Engine", ended="exited", exit_code=0)],
                    },
                }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                with self.assertRaises(ServeError) as ctx:
                    run.wait(timeout=scaled(5.0))
                self.assertEqual(ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                self.assertIn("GhostECU", str(ctx.exception))
                # participant_pids still returns only valid int PIDs.
                self.assertEqual(run.participant_pids, {"Engine": 4242})

    def test_serve_close_racing_brief_write_allows_graceful_shutdown_and_takeover_on_interrupt(self) -> None:
        # 1. Serve.close(timeout=5.0) racing with a brief normal write MUST NOT SIGKILL at 0.25 s;
        #    both idle child and active run taking ~0.45 s after EOF exit cleanly (rc == 0).
        child_script = """
import json, sys, time

mode = sys.argv[1]  # "idle" or "active_run"
seq = 0
def emit(obj):
    global seq
    obj["seq"] = seq
    seq += 1
    sys.stdout.buffer.write((json.dumps(obj, separators=(",", ":")) + "\\n").encode("ascii"))
    sys.stdout.buffer.flush()

emit({"event": "hello", "t_ms": 0, "vehicle_sil_events": 4, "launcher": "grace00000000001"})
emit({"event": "status", "t_ms": 1, "id": None, "launcher_state": "ready"})

active_run = None
for raw in sys.stdin.buffer:
    cmd = json.loads(raw.decode("ascii"))
    cid = cmd.get("id")
    if cmd.get("command") == "run":
        active_run = "grace-run-1"
        emit({"event": "run_start", "t_ms": 2, "run": active_run, "id": cid})
        emit({"event": "participant", "t_ms": 3, "run": active_run, "name": "ECU1", "state": "started", "pid": 12345})
    elif cmd.get("command") == "status":
        emit({"event": "status", "t_ms": 4, "id": cid, "launcher_state": "running" if active_run else "ready"})

# Stdin EOF received: simulate 0.45 s clean teardown (> _BLOCKED_WRITER_GRACE_S = 0.25 s).
time.sleep(0.45)
if mode == "active_run" and active_run is not None:
    emit({
        "event": "result",
        "t_ms": 500,
        "run": active_run,
        "launcher_ends": True,
        "status": {"launcher_state": "ending"},
        "result": {
            "result": "stopped",
            "simulation": "interrupted",
            "end": "stopped",
            "participants": [{
                "name": "ECU1", "required": True, "enabled": True, "manual": False,
                "for_network": None, "ended": "stopped", "exit_code": 0, "signal": None,
                "left_processes": False,
            }],
        },
    })
sys.exit(0)
"""
        real_popen = subprocess.Popen
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = os.path.join(tmpdir, "graceful_child.py")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(child_script)

            for mode in ("idle", "active_run"):
                with self.subTest(mode=mode):
                    in_brief_write = threading.Event()
                    release_brief_write = threading.Event()
                    gate_next_write = [False]

                    def launch_graceful(_cmd, _mode=mode, **kw):
                        proc = real_popen(
                            [sys.executable, "-S", "-u", script_path, _mode],
                            stdin=kw["stdin"],
                            stdout=kw["stdout"],
                            stderr=kw["stderr"],
                        )
                        orig_stdin = proc.stdin
                        assert orig_stdin is not None

                        class _BriefDelayStdin:
                            def __getattr__(self, name: str):
                                return getattr(orig_stdin, name)

                            @property
                            def closed(self) -> bool:
                                return orig_stdin.closed

                            def write(self, data: bytes) -> int:
                                if gate_next_write[0]:
                                    gate_next_write[0] = False
                                    in_brief_write.set()
                                    release_brief_write.wait(timeout=scaled(5.0))
                                return orig_stdin.write(data)

                            def flush(self) -> None:
                                orig_stdin.flush()

                            def close(self) -> None:
                                orig_stdin.close()

                        proc.stdin = _BriefDelayStdin()  # type: ignore[assignment]
                        return proc

                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_graceful):
                        runner = Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(10.0))
                        run = runner.start(timeout=scaled(10.0)) if mode == "active_run" else None

                        gate_next_write[0] = True

                        def send_status_during_close() -> None:
                            try:
                                runner.status(timeout=scaled(5.0))
                            except ServeError:
                                pass

                        t_st = threading.Thread(target=send_status_during_close)
                        t_st.start()
                        self.assertTrue(in_brief_write.wait(timeout=scaled(5.0)))

                        # Release the brief write as soon as close() enters the blocked-writer grace wait,
                        # so close() observes writer_stuck=True initially, then writer finishes within grace
                        # window and delivers clean stdin EOF.
                        orig_grace_wait = runner._changed.wait

                        def release_on_grace_wait(timeout=None):
                            if runner._closing and runner._writer_writing:
                                release_brief_write.set()
                            return orig_grace_wait(timeout)

                        with mock.patch.object(runner._changed, "wait", side_effect=release_on_grace_wait):
                            rc = runner.close(timeout=scaled(5.0))
                        t_st.join(timeout=scaled(5.0))

                        self.assertEqual(rc, 0)
                        if run is not None:
                            self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")

        # 2. Concurrent Serve.close() takes over immediately if 1st closer aborts with KeyboardInterrupt.
        c1_in_wait = threading.Event()
        release_c1_interrupt = threading.Event()

        def interrupt_close_popen(argv, **kw):
            proc = _FakeProcess(argv, on_eof=lambda _p: None)
            orig_wait = proc.wait
            first_wait = [True]

            def wait_once_interrupted(timeout=None):
                if first_wait[0]:
                    first_wait[0] = False
                    c1_in_wait.set()
                    release_c1_interrupt.wait(timeout=scaled(5.0))
                    raise KeyboardInterrupt("simulated Ctrl-C during close")
                proc.finish(0)
                return orig_wait(timeout)

            proc.wait = wait_once_interrupted  # type: ignore[method-assign]
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=interrupt_close_popen):
            runner = Serve("/fake/launch", "sim.yaml")
            c1_exc: list[BaseException] = []
            c2_rc: list[int | None] = []
            c2_exc: list[BaseException] = []

            def closer1() -> None:
                try:
                    runner.close(timeout=scaled(5.0))
                except BaseException as exc:
                    c1_exc.append(exc)

            def closer2() -> None:
                try:
                    c2_rc.append(runner.close(timeout=scaled(5.0)))
                except BaseException as exc:
                    c2_exc.append(exc)

            t1 = threading.Thread(target=closer1)
            t1.start()
            self.assertTrue(c1_in_wait.wait(timeout=scaled(5.0)))

            c2_waiting = threading.Event()
            t2 = threading.Thread(target=closer2)
            orig_wait_c = runner._changed.wait

            def track_closer2_wait(timeout=None):
                if threading.get_ident() == t2.ident:
                    c2_waiting.set()
                return orig_wait_c(timeout)

            with mock.patch.object(runner._changed, "wait", side_effect=track_closer2_wait):
                t2.start()
                self.assertTrue(c2_waiting.wait(timeout=scaled(5.0)))
                release_c1_interrupt.set()

                t1.join(timeout=scaled(5.0))
                t2.join(timeout=scaled(5.0))
            self.assertEqual(len(c1_exc), 1)
            self.assertIsInstance(c1_exc[0], KeyboardInterrupt)
            self.assertEqual(c2_exc, [])
            self.assertEqual(c2_rc, [0])
            self.assertTrue(runner._close_done)

    def test_large_finite_timeout_asked_run_isolation_and_launch_validation(self) -> None:
        from vehicle_sil_control.serve import _wait_arg

        # 1. Huge finite floats clamp to None (no PyTime_t OverflowError).
        self.assertIsNone(_wait_arg(1e12))
        self.assertIsNone(_wait_arg(1e20))
        self.assertIsNone(_wait_arg(float("inf")))
        self.assertEqual(_wait_arg(5.0), 5.0)

        # 2. Non-run slot (status) ignores refusal carrying asked_run != None.
        def asked_run_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "status":
                # Forged refusal naming an unrelated run must NOT match a top-level status slot!
                proc.stdout.push_event({
                    "event": "command", "seq": 10, "t_ms": 1, "id": cmd["id"],
                    "accepted": False, "reason": "run-changed", "asked_run": "other-run",
                })
                proc.stdout.push_event({
                    "event": "status", "seq": 11, "t_ms": 2, "id": cmd["id"], "launcher_state": "ready",
                })

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda argv, **kw: _FakeProcess(argv, asked_run_handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                st = runner.status(timeout=1e20)
                self.assertEqual(st["launcher_state"], "ready")

        # 3. Launch.wait_for_event validates timeout via _make_deadline, and Launch.wait() checks reader thread.
        reentry_errors: list[BaseException] = []
        killed = [False]

        def launch_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-lv", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 3, "t_ms": 2, "run": "r-lv", "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def make_l_proc(argv, **kw):
            proc = _FakeProcess(argv, launch_handler)
            orig_kill = proc.kill

            def track_kill() -> None:
                killed[0] = True
                orig_kill()

            proc.kill = track_kill  # type: ignore[method-assign]
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_l_proc):
            with Launch("/fake/launch", "sim.yaml") as launch:
                with self.assertRaises(ValueError):
                    launch.wait_for_event("control_server", timeout=float("nan"))
                with self.assertRaises(ValueError):
                    launch.wait_for_event("control_server", timeout=-1.0)
                with self.assertRaises(TypeError):
                    launch.wait_for_event("control_server", timeout=True)  # type: ignore[arg-type]

                # Calling Launch.wait() on the reader thread fails fast with ServeError and does NOT kill child!
                orig_on_event = launch._serve._on_event
                checked = threading.Event()

                def reentry_on_event(ev: dict) -> None:
                    if orig_on_event is not None:
                        orig_on_event(ev)
                    if ev.get("event") == "note":
                        try:
                            launch.wait(timeout=scaled(5.0))
                        except BaseException as exc:
                            reentry_errors.append(exc)
                        finally:
                            checked.set()

                launch._serve._on_event = reentry_on_event
                launch._serve._process.stdout.push_event({"event": "note", "seq": 20, "t_ms": 2, "run": "r-lv"})
                self.assertTrue(checked.wait(timeout=scaled(5.0)))
                self.assertEqual(len(reentry_errors), 1)
                self.assertIsInstance(reentry_errors[0], ServeError)
                self.assertIn("on_event", str(reentry_errors[0]))
                self.assertFalse(killed[0])
                launch.stop(timeout=scaled(5.0))

    def test_p1_1_launch_wait_timeout_cooperative_eof_reaps_descendants_and_unresponsive_reports_unconfirmed(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED, REASON_TIMEOUT

        # 1. Real subprocess cooperative launcher: Launch.wait() timeout sends stdin EOF with a finite
        #    cleanup budget (NOT direct process.kill()), allowing the launcher to reap its child process
        #    tree cleanly and emit confirmed result, while Launch.wait() STILL raises LaunchError.
        child_script = """
import json, os, signal, subprocess, sys, time

pid_path = sys.argv[1]
reaped_path = sys.argv[2]
seq = 0
def emit(obj):
    global seq
    obj["seq"] = seq
    seq += 1
    sys.stdout.buffer.write((json.dumps(obj, separators=(",", ":")) + "\\n").encode("ascii"))
    sys.stdout.buffer.flush()

emit({"event": "hello", "t_ms": 0, "vehicle_sil_events": 4, "launcher": "p11coop000000001"})
emit({"event": "status", "t_ms": 1, "id": None, "launcher_state": "ready"})

child = None
run_id = None
for raw in sys.stdin.buffer:
    cmd = json.loads(raw.decode("ascii"))
    if cmd.get("command") == "run":
        run_id = "r-p11-coop"
        emit({"event": "run_start", "t_ms": 2, "run": run_id, "id": cmd.get("id")})
        popen_kw = {}
        if os.name == "nt":
            popen_kw["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        else:
            popen_kw["start_new_session"] = True
        child = subprocess.Popen(
            [sys.executable, "-S", "-c", "import time; time.sleep(30)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            **popen_kw,
        )
        tmp = pid_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(str(child.pid))
            fh.flush()
        os.replace(tmp, pid_path)
        emit({"event": "participant", "t_ms": 3, "run": run_id, "name": "ECU1", "state": "started", "pid": child.pid})

# Stdin EOF received: cooperatively terminate and reap owned child process tree.
if child is not None:
    child.terminate()
    try:
        child.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=2.0)
    tmp_r = reaped_path + ".tmp"
    with open(tmp_r, "w", encoding="utf-8") as fh:
        fh.write(str(child.returncode))
        fh.flush()
    os.replace(tmp_r, reaped_path)

emit({
    "event": "result",
    "t_ms": 100,
    "run": run_id,
    "launcher_ends": True,
    "status": {"launcher_state": "ending"},
    "result": {
        "result": "stopped",
        "simulation": "interrupted",
        "end": "stopped",
        "participants": [{
            "name": "ECU1",
            "enabled": True,
            "manual": False,
            "ended": "stopped",
            "exit_code": 0,
            "signal": None,
            "left_processes": False,
        }],
    },
})
sys.exit(0)
"""
        real_popen = subprocess.Popen
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = os.path.join(tmpdir, "coop_launcher.py")
            pid_path = os.path.join(tmpdir, "child.pid")
            reaped_path = os.path.join(tmpdir, "child.reaped")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(child_script)

            child_pid = 0
            try:
                def launch_coop(_cmd, **kw):
                    return real_popen(
                        [sys.executable, "-S", "-u", script_path, pid_path, reaped_path],
                        stdin=kw["stdin"],
                        stdout=kw["stdout"],
                        stderr=kw["stderr"],
                    )

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_coop):
                    with Launch("/fake/launch", "sim.yaml") as launch:
                        started = launch.wait_for_event("participant", state="started", timeout=scaled(5.0))
                        child_pid = started["pid"]
                        self.assertEqual(int(pathlib.Path(pid_path).read_text(encoding="utf-8")), child_pid)
                        with self.assertRaises(LaunchError) as to_ctx:
                            launch.wait(timeout=0.05)
                        self.assertNotIsInstance(to_ctx.exception, ServeError)
                        self.assertIn("stopped on timeout", str(to_ctx.exception))
                        self.assertEqual(getattr(to_ctx.exception, "__notes__", []), [])
                        self.assertEqual(launch.returncode, 0)
                        self.assertTrue(os.path.exists(reaped_path))
                        self.assertEqual(launch.close(timeout=scaled(5.0)), 0)
                    if os.name != "nt" and child_pid > 0:
                        with self.assertRaises(ProcessLookupError):
                            os.kill(child_pid, 0)
            finally:
                if os.name != "nt" and child_pid > 0:
                    try:
                        os.kill(child_pid, 9)
                    except OSError:
                        pass

        # 2. Unresponsive launcher (ignores EOF) & EOF result with reap_unconfirmed=True:
        #    - Unhandled timeout leaving `with Launch:` has exactly 1 reap-unconfirmed note (no duplicate).
        #    - Caught timeout -> subsequent explicit close() OR normal `with Launch:` exit raises
        #      ServeError(reason="reap-unconfirmed").
        for scenario in ("unresponsive_kill", "eof_reap_unconfirmed"):
            with self.subTest(scenario=scenario):
                def _run_handler(proc: _FakeProcess, cmd: dict) -> None:
                    if cmd["command"] == "run":
                        proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-p11", "id": cmd["id"]})
                        proc.stdout.push_event({"event": "participant", "seq": 3, "t_ms": 2, "run": "r-p11", "name": "ECU1", "state": "started", "pid": 5151})

                def _eof_handler(proc: _FakeProcess, _sc=scenario) -> None:
                    if _sc == "eof_reap_unconfirmed":
                        proc.stdout.push_event({
                            "event": "result",
                            "seq": 4,
                            "t_ms": 3,
                            "run": "r-p11",
                            "launcher_ends": True,
                            "status": {"launcher_state": "ending"},
                            "result": {
                                "result": "stopped",
                                "simulation": "interrupted",
                                "end": "stopped",
                                "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                            },
                        }, raw=True)
                        proc.finish(0)

                with mock.patch("vehicle_sil_control.launcher._CLEANUP_TIMEOUT_S", 0.05):
                    with mock.patch(
                        "vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, _run_handler, on_eof=_eof_handler),
                    ):
                        # 2a. Unhandled timeout propagating out of `with Launch:` -> single note, no duplicate.
                        with self.assertRaises(LaunchError) as un_ctx:
                            with Launch("/fake/launch", "sim.yaml") as l_unhandled:
                                l_unhandled.wait_for_event("participant", state="started", timeout=scaled(5.0))
                                l_unhandled.wait(timeout=0.05)
                        self.assertNotIsInstance(un_ctx.exception, ServeError)
                        un_notes = getattr(un_ctx.exception, "__notes__", [])
                        self.assertEqual(len(un_notes), 1, un_notes)
                        if scenario == "unresponsive_kill":
                            self.assertIn("killed", str(un_ctx.exception))
                            self.assertIn("ended without writing a result", un_notes[0])
                        else:
                            self.assertIn("stopped on timeout", str(un_ctx.exception))
                            self.assertIn("reap_unconfirmed=true", un_notes[0])

                        # 2b. Caught timeout -> explicit close() raises ServeError(reap-unconfirmed).
                        l_explicit = Launch("/fake/launch", "sim.yaml")
                        l_explicit.wait_for_event("participant", state="started", timeout=scaled(5.0))
                        with self.assertRaises(LaunchError):
                            l_explicit.wait(timeout=0.05)
                        with self.assertRaises(ServeError) as exp_close:
                            l_explicit.close(timeout=scaled(5.0))
                        self.assertEqual(exp_close.exception.reason, REASON_REAP_UNCONFIRMED)

                        # 2c. Caught timeout inside `with Launch:` -> normal exit raises ServeError(reap-unconfirmed).
                        with self.assertRaises(ServeError) as norm_exit:
                            with Launch("/fake/launch", "sim.yaml") as l_caught:
                                l_caught.wait_for_event("participant", state="started", timeout=scaled(5.0))
                                with self.assertRaises(LaunchError):
                                    l_caught.wait(timeout=0.05)
                        self.assertEqual(norm_exit.exception.reason, REASON_REAP_UNCONFIRMED)

        # 3. RunHandle.wait() timeout STILL never kills the run or ends resident Serve.
        procs_r: list[_FakeProcess] = []

        def _resident_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-res", "id": cmd["id"]})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 11,
                    "t_ms": 2,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def _make_res(argv, **kw):
            p = _FakeProcess(argv, _resident_handler)
            procs_r.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=_make_res):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                with self.assertRaises(ServeError) as rw_ctx:
                    run.wait(timeout=0.05)
                self.assertEqual(rw_ctx.exception.reason, REASON_TIMEOUT)
                self.assertIsNone(runner.returncode)
                self.assertFalse(procs_r[0].stdin.closed)
                self.assertEqual(run.stop(timeout=scaled(5.0))["result"], "stopped")
                self.assertIsNone(runner.returncode)

    def test_p1_2_serve_alone_reports_unconfirmed_reaping_across_matrix_timings_gc_and_next_run(self) -> None:
        from vehicle_sil_control.protocol import REASON_REAP_UNCONFIRMED

        # 1. Full 5-case table under `with Serve(...)` alone (without `with run:` / `run.wait()`),
        #    for BOTH normal exit AND in-flight `RuntimeError("original")` -> preserves original + add_note().
        table = [
            ("a_part_reap_unconfirmed", True, "reap_unconfirmed=true"),
            ("a_top_reap_unconfirmed", True, "launcher reported unconfirmed child reaping"),
            ("b_eof_no_result_rc0", True, "ended without writing a result (exit code 0"),
            ("c_abnormal_exit_no_result", True, "exit code 7"),
            ("d_confirmed_failed", False, ""),
            ("e_zero_owned", False, ""),
            ("e_manual_only", False, ""),
            ("e_no_run_started", False, ""),
        ]
        for case_name, expect_unconfirmed, expected_substr in table:
            for raise_orig in (False, True):
                with self.subTest(case=case_name, raise_orig=raise_orig):
                    def make_proc(argv, _case=case_name, **kw):
                        def handler(proc: _FakeProcess, cmd: dict) -> None:
                            if cmd["command"] != "run":
                                return
                            proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-m1", "id": cmd["id"]})
                            if _case not in ("e_zero_owned", "e_manual_only"):
                                proc.stdout.push_event({
                                    "event": "participant", "seq": 11, "t_ms": 2, "run": "r-m1",
                                    "name": "ECU1", "state": "started", "pid": 8888,
                                })
                            if _case == "c_abnormal_exit_no_result":
                                assert proc.stderr is not None
                                proc.stderr.push_raw(b"child crash detail\n")
                                proc.finish(7)
                            elif _case == "d_confirmed_failed":
                                proc.stdout.push_event({
                                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-m1", "launcher_ends": False,
                                    "status": {"launcher_state": "ready"},
                                    "result": {
                                        "result": "failed", "simulation": "aborted", "end": "failed",
                                        "participants": [self._part("ECU1", ended="exited", exit_code=1)],
                                    },
                                }, raw=True)
                            elif _case == "e_zero_owned":
                                proc.stdout.push_event({
                                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-m1", "launcher_ends": False,
                                    "status": {"launcher_state": "ready"},
                                    "result": {
                                        "result": "passed", "simulation": "reached_stop_at", "end": "completed",
                                        "participants": [],
                                    },
                                }, raw=True)
                            elif _case == "e_manual_only":
                                proc.stdout.push_event({
                                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-m1", "launcher_ends": False,
                                    "status": {"launcher_state": "ready"},
                                    "result": {
                                        "result": "passed", "simulation": "reached_stop_at", "end": "completed",
                                        "participants": [self._part("ExtECU", manual=True, ended="not_started", exit_code=None)],
                                    },
                                }, raw=True)

                        def on_eof(proc: _FakeProcess) -> None:
                            if _case == "a_part_reap_unconfirmed":
                                proc.stdout.push_event({
                                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-m1", "launcher_ends": True,
                                    "status": {"launcher_state": "ending"},
                                    "result": {
                                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                                        "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                                    },
                                }, raw=True)
                                proc.finish(0)
                            elif _case == "a_top_reap_unconfirmed":
                                proc.stdout.push_event({
                                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-m1", "launcher_ends": True,
                                    "status": {"launcher_state": "ending"},
                                    "result": {
                                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                                        "reap_unconfirmed": True,
                                        "participants": [self._part("ECU1", ended="stopped", exit_code=0)],
                                    },
                                }, raw=True)
                                proc.finish(0)
                            elif proc.returncode is None:
                                proc.finish(0)

                        return _FakeProcess(
                            argv,
                            handler,
                            stderr_pipe=(_case == "c_abnormal_exit_no_result"),
                            on_eof=on_eof,
                        )

                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
                        if raise_orig:
                            with self.assertRaises(RuntimeError) as r_ctx:
                                with Serve(
                                    "/fake/launch",
                                    "sim.yaml",
                                    stderr=subprocess.PIPE if case_name == "c_abnormal_exit_no_result" else None,
                                ) as runner:
                                    if case_name != "e_no_run_started":
                                        run = runner.start()
                                        if case_name not in ("e_zero_owned", "e_manual_only"):
                                            run.wait_for_event("participant", state="started", timeout=scaled(5.0))
                                        if case_name == "d_confirmed_failed":
                                            self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "failed")
                                        elif case_name in ("e_zero_owned", "e_manual_only"):
                                            self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "passed")
                                    raise RuntimeError("original")
                            self.assertEqual(str(r_ctx.exception), "original")
                            notes = getattr(r_ctx.exception, "__notes__", [])
                            if expect_unconfirmed:
                                self.assertEqual(len(notes), 1, notes)
                                self.assertIn(expected_substr, notes[0])
                                if case_name == "c_abnormal_exit_no_result":
                                    self.assertIn("child crash detail", notes[0])
                            else:
                                self.assertEqual(notes, [])
                        elif expect_unconfirmed:
                            with self.assertRaises(ServeError) as s_ctx:
                                with Serve(
                                    "/fake/launch",
                                    "sim.yaml",
                                    stderr=subprocess.PIPE if case_name == "c_abnormal_exit_no_result" else None,
                                ) as runner:
                                    run = runner.start()
                                    run.wait_for_event("participant", state="started", timeout=scaled(5.0))
                            self.assertEqual(s_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                            self.assertIn(expected_substr, str(s_ctx.exception))
                            if case_name == "c_abnormal_exit_no_result":
                                self.assertIn("child crash detail", str(s_ctx.exception))
                        else:
                            with Serve("/fake/launch", "sim.yaml") as runner:
                                if case_name != "e_no_run_started":
                                    run = runner.start()
                                    if case_name == "d_confirmed_failed":
                                        self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "failed")
                                    else:
                                        self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "passed")

        # 2. All 3 timing orders + pre-on_event immutability + RunHandle GC collectability + next valid Run:
        #    (a) result (unconfirmed) arrives BEFORE close(), on_event tries to mutate it to clean,
        #        RunHandle is GC'd before close(), next valid Run succeeds, yet Serve.close() STILL reports Run 1!
        run_counter = [0]
        r1_settled = threading.Event()

        def timing_before_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] != "run":
                return
            run_counter[0] += 1
            n = run_counter[0]
            rid = f"r-t{n}"
            proc.stdout.push_event({"event": "run_start", "seq": 10 * n, "t_ms": 1, "run": rid, "id": cmd["id"]})
            proc.stdout.push_event({"event": "participant", "seq": 10 * n + 1, "t_ms": 2, "run": rid, "name": "ECU1", "state": "started", "pid": 100 + n})
            if n == 1:
                proc.stdout.push_event({
                    "event": "result", "seq": 10 * n + 2, "t_ms": 3, "run": rid, "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {
                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                        "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                    },
                }, raw=True)
            else:
                proc.stdout.push_event({
                    "event": "result", "seq": 10 * n + 2, "t_ms": 3, "run": rid, "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {
                        "result": "passed", "simulation": "reached_stop_at", "end": "completed",
                        "participants": [self._part("ECU1", ended="exited", exit_code=0)],
                    },
                }, raw=True)

        def mutating_on_event(ev: dict) -> None:
            if ev.get("event") == "result" and ev.get("run") == "r-t1":
                # Attempt to forge clean reaping inside on_event; pre-on_event snapshot must win!
                res = ev.get("result")
                if isinstance(res, dict) and isinstance(res.get("participants"), list):
                    res["participants"][0]["reap_unconfirmed"] = False
                    res["participants"][0]["ended"] = "exited"
                    res["participants"][0]["exit_code"] = 0
                r1_settled.set()

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, timing_before_handler)):
            with self.assertRaises(ServeError) as gc_close_ctx:
                with Serve("/fake/launch", "sim.yaml", on_event=mutating_on_event) as runner:
                    run1 = runner.start()
                    ref1 = weakref.ref(run1)
                    self.assertTrue(r1_settled.wait(timeout=scaled(5.0)))
                    # Wait for _dispatch_event to finish updating state and drop _active_run.
                    with runner._changed:
                        deadline = time.monotonic() + scaled(5.0)
                        while runner._active_run is not None and time.monotonic() < deadline:
                            runner._changed.wait(0.05)
                    del run1
                    gc.collect()
                    # Serve MUST NOT retain strong ref to completed RunHandle even with unconfirmed reap!
                    self.assertIsNone(ref1())
                    # Next valid Run on the same Serve still works cleanly.
                    run2 = runner.start()
                    self.assertEqual(run2.wait(timeout=scaled(5.0))["result"], "passed")
            self.assertEqual(gc_close_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
            self.assertIn("r-t1", str(gc_close_ctx.exception))
            self.assertIn("reap_unconfirmed=true", str(gc_close_ctx.exception))

        #    (b) Reader exits WITHOUT result BEFORE close() is called -> close() still catches it.
        reader_done = threading.Event()

        def eof_before_close_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-early-eof", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 11, "t_ms": 2, "run": "r-early-eof", "name": "ECU1", "state": "started", "pid": 42})
                proc.finish(0)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, eof_before_close_handler)):
            with self.assertRaises(ServeError) as early_ctx:
                with Serve("/fake/launch", "sim.yaml") as runner:
                    runner.start()
                    with runner._changed:
                        deadline = time.monotonic() + scaled(5.0)
                        while not runner._ended and time.monotonic() < deadline:
                            runner._changed.wait(0.05)
                    self.assertTrue(runner._ended)
                    reader_done.set()
            self.assertTrue(reader_done.is_set())
            self.assertEqual(early_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
            self.assertIn("r-early-eof", str(early_ctx.exception))

        # 3. Inner `with run:` / `run.wait()` / `run.stop()` reporting reap-unconfirmed MUST NOT
        #    duplicate-report on outer `with Serve:`.
        def unconfirmed_stop_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-nodup", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 11, "t_ms": 2, "run": "r-nodup", "name": "ECU1", "state": "started", "pid": 333})
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 12, "t_ms": 3, "run": "r-nodup", "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {
                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                        "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                    },
                }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, unconfirmed_stop_handler)):
            # 3a. Inner `with run:` normal exit raises ServeError -> outer `with Serve:` adds 0 duplicate notes.
            with self.assertRaises(ServeError) as inner_norm:
                with Serve("/fake/launch", "sim.yaml") as runner:
                    with runner.start() as _r:
                        pass
            self.assertEqual(inner_norm.exception.reason, REASON_REAP_UNCONFIRMED)
            self.assertEqual(getattr(inner_norm.exception, "__notes__", []), [])

            # 3b. Inner `with run:` with in-flight RuntimeError -> exactly 1 note total (no outer duplicate).
            with self.assertRaises(RuntimeError) as inner_exc:
                with Serve("/fake/launch", "sim.yaml") as runner:
                    with runner.start() as _r:
                        raise RuntimeError("original")
            self.assertEqual(len(getattr(inner_exc.exception, "__notes__", [])), 1)

            # 3c. Explicit run.stop() / run.wait() caught inside `with Serve:` -> outer closes cleanly.
            with Serve("/fake/launch", "sim.yaml") as runner:
                r = runner.start()
                with self.assertRaises(ServeError) as caught_stop:
                    r.stop(timeout=scaled(5.0))
                self.assertEqual(caught_stop.exception.reason, REASON_REAP_UNCONFIRMED)
                # Next run after reported unconfirmed run works if launcher stays ready.
                ref_r = weakref.ref(r)
                del r
                gc.collect()
                self.assertIsNone(ref_r())

        # 3d. run.stop() hitting _serve._ended inside `with run:` inside `with Serve:` -> 0 duplicate notes.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, eof_before_close_handler)):
            with self.assertRaises(ServeError) as stop_ended_ctx:
                with Serve("/fake/launch", "sim.yaml") as runner:
                    with runner.start() as r:
                        with runner._changed:
                            deadline = time.monotonic() + scaled(5.0)
                            while not runner._ended and time.monotonic() < deadline:
                                runner._changed.wait(0.05)
                        r.stop(timeout=scaled(5.0))
            self.assertEqual(stop_ended_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
            self.assertEqual(getattr(stop_ended_ctx.exception, "__notes__", []), [])

    def test_sibling_audit_launch_close_and_serve_wait_cooperative_eof_and_repeat_close(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_REAP_UNCONFIRMED,
            REASON_REPLY_TIMEOUT_UNKNOWN,
            REASON_TIMEOUT,
        )

        # 1. Launch.close(timeout=0.05) when _stop_until times out on active run MUST give cooperative
        #    EOF a finite cleanup chance rather than immediately passing timeout=0.0 -> kill().
        def ignore_stop_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-lc", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 3, "t_ms": 2, "run": "r-lc", "name": "ECU1", "state": "started", "pid": 77})

        def coop_delayed_eof(proc: _FakeProcess) -> None:
            def _finish_soon() -> None:
                time.sleep(0.05)
                proc.stdout.push_event({
                    "event": "result", "seq": 4, "t_ms": 3, "run": "r-lc", "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {
                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                        "participants": [self._part("ECU1", ended="stopped", exit_code=0)],
                    },
                }, raw=True)
                proc.finish(0)
            threading.Thread(target=_finish_soon, daemon=True).start()

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, ignore_stop_handler, on_eof=coop_delayed_eof)):
            launch = Launch("/fake/launch", "sim.yaml")
            launch.wait_for_event("participant", state="started", timeout=scaled(5.0))
            with self.assertRaises(ServeError) as lc_ctx:
                launch.close(timeout=0.05)
            self.assertEqual(lc_ctx.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
            self.assertEqual(launch.returncode, 0)
            # Reaping was confirmed during cooperative EOF -> subsequent close() returns 0 cleanly.
            self.assertEqual(launch.close(timeout=scaled(5.0)), 0)

        # 2. 2nd explicit Launch.close() after reap-unconfirmed MUST NOT silently return 0!
        def settled_unconfirmed_handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 2, "t_ms": 1, "run": "r-lc2", "id": cmd["id"]})
                proc.stdout.push_event({"event": "participant", "seq": 3, "t_ms": 2, "run": "r-lc2", "name": "ECU1", "state": "started", "pid": 78})
                proc.stdout.push_event({
                    "event": "result", "seq": 4, "t_ms": 3, "run": "r-lc2", "launcher_ends": True,
                    "status": {"launcher_state": "ending"},
                    "result": {
                        "result": "stopped", "simulation": "interrupted", "end": "stopped",
                        "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                    },
                }, raw=True)
                proc.finish(0)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, settled_unconfirmed_handler)):
            launch2 = Launch("/fake/launch", "sim.yaml")
            with launch2._serve._changed:
                deadline = time.monotonic() + scaled(5.0)
                while launch2._run._result_event is None and time.monotonic() < deadline:
                    launch2._serve._changed.wait(0.05)
            with self.assertRaises(ServeError) as c1:
                launch2.close(timeout=scaled(5.0))
            self.assertEqual(c1.exception.reason, REASON_REAP_UNCONFIRMED)
            with self.assertRaises(ServeError) as c2:
                launch2.close(timeout=scaled(5.0))
            self.assertEqual(c2.exception.reason, REASON_REAP_UNCONFIRMED)
            self.assertIsNot(c1.exception, c2.exception)

        # 3. Serve.wait(timeout=...) with active run:
        #    3a. Cooperative EOF completes cleanly without kill, still raises REASON_TIMEOUT.
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, ignore_stop_handler, on_eof=coop_delayed_eof)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                run.wait_for_event("participant", state="started", timeout=scaled(5.0))
                with self.assertRaises(ServeError) as sw_ctx:
                    runner.wait(timeout=0.05)
                self.assertEqual(sw_ctx.exception.reason, REASON_TIMEOUT)
                self.assertIn("stopped on timeout", str(sw_ctx.exception))
                self.assertEqual(runner.returncode, 0)

        #    3b. Unresponsive active run escalates to kill and reports REASON_REAP_UNCONFIRMED.
        with mock.patch("vehicle_sil_control.serve._CLEANUP_TIMEOUT_S", 0.05):
            with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                            side_effect=lambda argv, **kw: _FakeProcess(argv, ignore_stop_handler, on_eof=lambda _p: None)):
                with Serve("/fake/launch", "sim.yaml") as runner:
                    run = runner.start()
                    run.wait_for_event("participant", state="started", timeout=scaled(5.0))
                    with self.assertRaises(ServeError) as sw_u_ctx:
                        runner.wait(timeout=0.05)
                    self.assertEqual(sw_u_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                    self.assertIn("killed", str(sw_u_ctx.exception))
                    self.assertEqual(runner.returncode, -9)

        #    3c. close_input() + wait() (no timeout) with EOF reap_unconfirmed=True raises REASON_REAP_UNCONFIRMED.
        def eof_unconfirmed(proc: _FakeProcess) -> None:
            proc.stdout.push_event({
                "event": "result", "seq": 4, "t_ms": 3, "run": "r-lc", "launcher_ends": True,
                "status": {"launcher_state": "ending"},
                "result": {
                    "result": "stopped", "simulation": "interrupted", "end": "stopped",
                    "participants": [self._part("ECU1", ended="killed", exit_code=None, reap_unconfirmed=True)],
                },
            }, raw=True)
            proc.finish(0)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, ignore_stop_handler, on_eof=eof_unconfirmed)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()
                run.wait_for_event("participant", state="started", timeout=scaled(5.0))
                runner.close_input()
                with self.assertRaises(ServeError) as sw_r_ctx:
                    runner.wait(timeout=scaled(5.0))
                self.assertEqual(sw_r_ctx.exception.reason, REASON_REAP_UNCONFIRMED)
                self.assertIn("reap_unconfirmed=true", str(sw_r_ctx.exception))


class ScenarioAttributionAndStopIdValidationUnitTest(unittest.TestCase):
    """T17 (dynamic scenario passed-result misattribution) and T18 (stop command ID validation) regression tests."""

    def test_t17_real_subprocess_scenario_repro_both_arrival_orders_and_recovery(self) -> None:
        from vehicle_sil_control.protocol import (
            REASON_REPLY_TIMEOUT_UNKNOWN,
            REASON_SCENARIO_CHECK_FAILED,
        )

        child_script = """
import json, os, sys

summary_path = sys.argv[1]
order = sys.argv[2]  # "late_passed_before_refusal" or "refusal_before_late_passed"

seq = 0
def emit(obj):
    global seq
    obj["seq"] = seq
    seq += 1
    sys.stdout.buffer.write((json.dumps(obj, separators=(",", ":")) + "\\n").encode("ascii"))
    sys.stdout.buffer.flush()

emit({"event": "hello", "t_ms": 0, "vehicle_sil_events": 4, "launcher": "t17child00000001"})
emit({"event": "status", "t_ms": 1, "id": None, "launcher_state": "ready"})

received_ids = []
bad_frames = 0
held_a = None
run_id = None

for raw in sys.stdin.buffer:
    if not raw.endswith(b"\\n"):
        bad_frames += 1
        continue
    try:
        cmd = json.loads(raw.decode("ascii"))
    except ValueError:
        bad_frames += 1
        continue
    cid = cmd.get("id")
    received_ids.append(cid)
    cname = cmd.get("command")
    if cname == "run":
        run_id = "t17-run-1"
        emit({"event": "run_start", "t_ms": 2, "run": run_id, "id": cid})
    elif cname == "run_scenario":
        yaml_text = cmd.get("yaml", "")
        if "scenario-A" in yaml_text:
            # Withhold reply so caller times out on explicit id=2.
            held_a = cid
        elif "invalid-B" in yaml_text:
            def emit_late_a():
                emit({
                    "event": "scenario_start", "t_ms": 10, "run": run_id,
                    "id": held_a, "scenario_id": 1, "scenario": {"file": "<inline-A>", "steps": 1},
                })
                emit({
                    "event": "scenario_result", "t_ms": 11, "run": run_id,
                    "scenario_id": 1, "scenario": {"status": "passed", "marker": "stale-A"},
                })

            def emit_refuse_b():
                emit({
                    "event": "command", "t_ms": 12, "run": run_id,
                    "command": "run_scenario", "source": "stdin",
                    "accepted": False, "reason": "scenario-check-failed",
                    "message": "invalid YAML in scenario B", "id": cid,
                })

            if order == "late_passed_before_refusal":
                emit_late_a()
                emit_refuse_b()
            else:
                emit_refuse_b()
                emit_late_a()
        elif "scenario-C" in yaml_text:
            emit({
                "event": "scenario_start", "t_ms": 20, "run": run_id,
                "id": cid, "scenario_id": 2, "scenario": {"file": "<inline-C>", "steps": 1},
            })
            emit({
                "event": "scenario_result", "t_ms": 21, "run": run_id,
                "scenario_id": 2, "scenario": {"status": "passed", "marker": "fresh-C"},
            })
    elif cname == "stop":
        emit({
            "event": "command", "t_ms": 30, "run": run_id,
            "command": "stop", "source": "stdin", "accepted": True, "id": cid,
        })
        emit({
            "event": "result", "t_ms": 31, "run": run_id,
            "launcher_ends": False, "status": {"launcher_state": "ready"},
            "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
        })

tmp = summary_path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump({"received_ids": received_ids, "bad_frames": bad_frames}, fh)
    fh.flush()
os.replace(tmp, summary_path)
"""

        real_popen = subprocess.Popen
        with tempfile.TemporaryDirectory() as tmpdir:
            script_path = os.path.join(tmpdir, "t17_child.py")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(child_script)

            for order in ("late_passed_before_refusal", "refusal_before_late_passed"):
                with self.subTest(order=order):
                    summary_path = os.path.join(tmpdir, f"summary_{order}.json")

                    def launch_child(_cmd, _order=order, _summary=summary_path, **kw):
                        return real_popen(
                            [sys.executable, "-S", "-u", script_path, _summary, _order],
                            stdin=kw["stdin"],
                            stdout=kw["stdout"],
                            stderr=kw["stderr"],
                        )

                    with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=launch_child):
                        with Serve("/fake/launch", "sim.yaml", startup_timeout=scaled(10.0)) as runner:
                            # Auto ID 1: start run.
                            run = runner.start(allow_scenarios=True, timeout=scaled(10.0))

                            # Explicit ID 2: scenario A times out waiting for scenario_start.
                            with self.assertRaises(ServeError) as to_a:
                                run.run_scenario(
                                    yaml="# scenario-A\nsteps: []\n",
                                    wait=True,
                                    id=2,
                                    timeout=scaled(0.25),
                                )
                            self.assertEqual(to_a.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                            self.assertEqual(to_a.exception.command_id, 2)

                            # Auto ID (MUST be 3, never 2): invalid YAML scenario B MUST raise refusal,
                            # NEVER returning scenario A's late 'passed' result in either arrival order!
                            with self.assertRaises(ServeError) as ref_b:
                                run.run_scenario(
                                    yaml="# invalid-B\nsteps: [\n",
                                    wait=True,
                                    timeout=scaled(10.0),
                                )
                            self.assertEqual(ref_b.exception.reason, REASON_SCENARIO_CHECK_FAILED)
                            self.assertEqual(ref_b.exception.command_id, 3)

                            # Immediately followed by valid scenario C (auto ID 4): returns C's own result!
                            res_c = run.run_scenario(
                                yaml="# scenario-C\nsteps: []\n",
                                wait=True,
                                timeout=scaled(10.0),
                            )
                            self.assertEqual(res_c["scenario_id"], 2)
                            self.assertEqual(res_c["scenario"]["status"], "passed")
                            self.assertEqual(res_c["scenario"]["marker"], "fresh-C")

                            self.assertEqual(run.stop(timeout=scaled(10.0))["result"], "stopped")
                        self.assertEqual(runner.returncode, 0)

                    summary = json.loads(pathlib.Path(summary_path).read_text(encoding="utf-8"))
                    self.assertEqual(summary["bad_frames"], 0)
                    self.assertEqual(summary["received_ids"], [1, 2, 3, 4, 5])

    def test_t17_id_transitions_stale_scenario_events_and_cross_run_isolation(self) -> None:
        from vehicle_sil_control.protocol import REASON_REPLY_TIMEOUT_UNKNOWN, REASON_TIMEOUT

        procs: list[_FakeProcess] = []
        hold_ids: set[int] = set()
        written_events: dict[int, threading.Event] = {}
        next_sid = [1]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            cid = cmd.get("id")
            if isinstance(cid, int) and cid in written_events:
                written_events[cid].set()
            if isinstance(cid, int) and cid in hold_ids:
                return
            name = cmd["command"]
            if name == "run":
                rid = f"t17-run-{cid}"
                proc.stdout.push_event({"event": "run_start", "seq": 100 + cid, "t_ms": 1, "run": rid, "id": cid})
            elif name == "run_scenario":
                sid = next_sid[0]
                next_sid[0] += 1
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": 200 + cid, "t_ms": 2, "run": cmd["run"],
                    "id": cid, "scenario_id": sid, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": 300 + cid, "t_ms": 3, "run": cmd["run"],
                    "scenario_id": sid, "scenario": {"status": "passed", "cmd_id": cid},
                })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "command", "seq": 400 + cid, "t_ms": 4, "run": cmd["run"],
                    "command": "stop", "source": "stdin", "accepted": True, "id": cid,
                })
                proc.stdout.push_event({
                    "event": "result", "seq": 401 + cid, "t_ms": 5, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def make_proc(argv, **kw):
            p = _FakeProcess(argv, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run1 = runner.start(allow_scenarios=True)  # auto id=1

                # (a) Explicit ID (5) -> timeout -> auto ID allocates 6 (never 5).
                hold_ids.add(5)
                with self.assertRaises(ServeError) as to5:
                    run1.run_scenario(yaml="steps: []", wait=True, id=5, timeout=scaled(0.25))
                self.assertEqual(to5.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertEqual(to5.exception.command_id, 5)
                res6 = run1.run_scenario(yaml="steps: []", wait=True, timeout=scaled(5.0))
                self.assertEqual(res6["scenario"]["cmd_id"], 6)

                # (b) Explicit ID (10) -> timeout -> same explicit ID reuse refused with 0 bytes.
                hold_ids.add(10)
                with self.assertRaises(ServeError) as to10:
                    run1.run_scenario(yaml="steps: []", wait=True, id=10, timeout=scaled(0.25))
                self.assertEqual(to10.exception.command_id, 10)
                sent_before = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as reuse10:
                    run1.run_scenario(yaml="steps: []", wait=True, id=10, timeout=scaled(5.0))
                self.assertEqual(reuse10.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_before)

                # (c) Explicit ID -> timeout -> higher valid explicit ID (12) succeeds.
                res12 = run1.run_scenario(yaml="steps: []", wait=True, id=12, timeout=scaled(5.0))
                self.assertEqual(res12["scenario"]["cmd_id"], 12)

                # (d) Auto ID (13) -> timeout -> auto ID allocates 14 (never reuses 13).
                hold_ids.add(13)
                with self.assertRaises(ServeError) as to13:
                    run1.run_scenario(yaml="steps: []", wait=True, timeout=scaled(0.25))
                self.assertEqual(to13.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                self.assertEqual(to13.exception.command_id, 13)
                res14 = run1.run_scenario(yaml="steps: []", wait=True, timeout=scaled(5.0))
                self.assertEqual(res14["scenario"]["cmd_id"], 14)

                # (e) Delayed old scenario_start + scenario_result never satisfy wait_scenario(scenario_id=99).
                procs[0].stdout.push_event({
                    "event": "scenario_start", "seq": 500, "t_ms": 6, "run": run1.id,
                    "id": 13, "scenario_id": 77, "scenario": {"file": "<stale>", "steps": 1},
                })
                procs[0].stdout.push_event({
                    "event": "scenario_result", "seq": 501, "t_ms": 7, "run": run1.id,
                    "scenario_id": 77, "scenario": {"status": "passed", "stale": True},
                })
                with self.assertRaises(ServeError) as ws_to:
                    run1.wait_scenario(scenario_id=99, timeout=scaled(0.15))
                self.assertEqual(ws_to.exception.reason, REASON_TIMEOUT)

                # (f) RunHandle.send({"id": None}) rejected before writing (never leaks "id": null).
                sent_before = len(procs[0].stdin.commands)
                with self.assertRaises(TypeError):
                    run1.send({"command": "pause", "id": None})  # type: ignore[dict-item]
                self.assertEqual(len(procs[0].stdin.commands), sent_before)

                # Stop Run 1 (auto id=15), start Run 2 (auto id=16) on same Serve.
                run1.stop(timeout=scaled(5.0))
                run2 = runner.start(allow_scenarios=True)  # auto id=16
                self.assertEqual(run2.id, "t17-run-16")

                # (g) Cross-run isolation: delayed scenario_start/scenario_result carrying run1.id
                #     MUST NEVER satisfy Run 2's active run_scenario (auto id=17)!
                hold_ids.add(17)
                written_events[17] = threading.Event()
                got_r2: list[dict] = []

                def run2_sc() -> None:
                    got_r2.append(run2.run_scenario(yaml="steps: []", wait=True, timeout=scaled(5.0)))

                t_r2 = threading.Thread(target=run2_sc)
                t_r2.start()
                self.assertTrue(written_events[17].wait(timeout=scaled(5.0)))
                # Inject stale events belonging to run1 with matching command id=17 and scenario_id=1!
                procs[0].stdout.push_event({
                    "event": "scenario_start", "seq": 600, "t_ms": 8, "run": run1.id,
                    "id": 17, "scenario_id": 1, "scenario": {"file": "<run1>", "steps": 1},
                })
                procs[0].stdout.push_event({
                    "event": "scenario_result", "seq": 601, "t_ms": 9, "run": run1.id,
                    "scenario_id": 1, "scenario": {"status": "passed", "from": "run1"},
                })
                # Now deliver genuine Run 2 scenario_start + scenario_result.
                procs[0].stdout.push_event({
                    "event": "scenario_start", "seq": 602, "t_ms": 10, "run": run2.id,
                    "id": 17, "scenario_id": 1, "scenario": {"file": "<run2>", "steps": 1},
                })
                procs[0].stdout.push_event({
                    "event": "scenario_result", "seq": 603, "t_ms": 11, "run": run2.id,
                    "scenario_id": 1, "scenario": {"status": "passed", "from": "run2"},
                })
                t_r2.join(timeout=scaled(5.0))
                self.assertFalse(t_r2.is_alive())
                self.assertEqual(len(got_r2), 1)
                self.assertEqual(got_r2[0]["scenario"]["from"], "run2")
                run2.stop(timeout=scaled(5.0))

    def test_t17_concurrent_mixed_id_allocation_and_max_command_id_boundary_preserving_pending(self) -> None:
        procs: list[_FakeProcess] = []
        hold_ids: set[int] = set()
        written_events: dict[int, threading.Event] = {}
        seen_ids: list[int] = []
        seen_lock = threading.Lock()

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            cid = cmd.get("id")
            if isinstance(cid, int):
                with seen_lock:
                    seen_ids.append(cid)
                if cid in written_events:
                    written_events[cid].set()
                if cid in hold_ids:
                    return
            name = cmd["command"]
            if name == "status":
                proc.stdout.push_event({"event": "status", "seq": 100 + cid, "t_ms": 1, "id": cid, "launcher_state": "ready"})
            elif name == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 100 + cid, "t_ms": 1, "run": f"r-conc-{cid}", "id": cid})
            elif name == "run_scenario":
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": 200 + cid, "t_ms": 2, "run": cmd["run"],
                    "id": cid, "scenario_id": cid, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": 300 + cid, "t_ms": 3, "run": cmd["run"],
                    "scenario_id": cid, "scenario": {"status": "passed", "cmd_id": cid},
                })
            elif name == "stop":
                proc.stdout.push_event({
                    "event": "result", "seq": 999, "t_ms": 9, "run": cmd["run"],
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        def make_proc(argv, **kw):
            p = _FakeProcess(argv, handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start(allow_scenarios=True)  # id=1

                # Keep an in-flight pending status (id=2) open throughout concurrent allocation + exhaustion!
                hold_ids.add(2)
                written_events[2] = threading.Event()
                in_flight_res: list[dict] = []

                def pending_status() -> None:
                    in_flight_res.append(runner.status(id=2, timeout=scaled(10.0)))

                t_pending = threading.Thread(target=pending_status)
                t_pending.start()
                self.assertTrue(written_events[2].wait(timeout=scaled(5.0)))

                # 1. Concurrent mixed auto + explicit allocation across 8 worker threads.
                barrier = threading.Barrier(8)
                worker_results: list[int] = []
                worker_errors: list[BaseException] = []
                res_lock = threading.Lock()

                def worker(idx: int) -> None:
                    try:
                        barrier.wait(timeout=scaled(5.0))
                        for step in range(4):
                            if idx % 2 == 0:
                                st = runner.status(timeout=scaled(10.0))
                                with res_lock:
                                    worker_results.append(st["id"])
                            else:
                                # Mix auto run_scenario calls; also test explicit jump from thread 1 step 0.
                                if idx == 1 and step == 0:
                                    sc = run.run_scenario(yaml="steps: []", wait=True, id=500, timeout=scaled(10.0))
                                    cid_got = sc["scenario"]["cmd_id"]
                                else:
                                    sc = run.run_scenario(yaml="steps: []", wait=True, timeout=scaled(10.0))
                                    cid_got = sc["scenario"]["cmd_id"]
                                with res_lock:
                                    worker_results.append(cid_got)
                    except BaseException as exc:
                        with res_lock:
                            worker_errors.append(exc)

                threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=scaled(10.0))
                    self.assertFalse(t.is_alive())
                self.assertEqual(worker_errors, [])
                self.assertEqual(len(worker_results), 32)
                self.assertEqual(len(set(worker_results)), 32)
                with seen_lock:
                    self.assertEqual(len(seen_ids), len(set(seen_ids)))

                # 2. Boundary MAX_COMMAND_ID (2**53) succeeds; subsequent auto/explicit calls refuse with 0 bytes
                #    while in-flight id=2 in _pending remains intact and settles cleanly!
                st_max = runner.status(id=MAX_COMMAND_ID, timeout=scaled(5.0))
                self.assertEqual(st_max["id"], MAX_COMMAND_ID)
                sent_before = len(procs[0].stdin.commands)

                for exhausted_call, expected_exc in (
                    (lambda: runner.status(), ServeError),
                    (lambda: runner.status(id=MAX_COMMAND_ID), ServeError),
                    (lambda: runner.status(id=MAX_COMMAND_ID + 1), ValueError),
                    (lambda: run.run_scenario(yaml="steps: []"), ServeError),
                    (lambda: run.request_stop(), ServeError),
                    (lambda: run.stop(), ServeError),
                ):
                    with self.assertRaises(expected_exc):
                        exhausted_call()
                self.assertEqual(len(procs[0].stdin.commands), sent_before)

                # Earlier in-flight id=2 is still in _pending and settles cleanly!
                self.assertIn(2, runner._pending)
                procs[0].stdout.push_event({"event": "status", "seq": 900, "t_ms": 8, "id": 2, "launcher_state": "intact"})
                t_pending.join(timeout=scaled(5.0))
                self.assertFalse(t_pending.is_alive())
                self.assertEqual(len(in_flight_res), 1)
                self.assertEqual(in_flight_res[0]["launcher_state"], "intact")

                # Finish run cleanly so context manager exits without error.
                procs[0].stdout.push_event({
                    "event": "result", "seq": 901, "t_ms": 9, "run": run.id,
                    "launcher_ends": False, "status": {"launcher_state": "ready"},
                    "result": {"result": "passed", "simulation": "reached_stop_at", "end": "completed", "participants": []},
                }, raw=True)
                self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "passed")

    def test_t18_protocol_builders_and_stop_id_validation_across_serve_run_and_launch(self) -> None:
        from vehicle_sil_control import protocol

        # 1. Direct protocol.validate_command_id and all 4 command builders validate consistently.
        class _IntSub(int):
            pass

        class _EvilInt(int):
            def __lt__(self, other: object) -> bool:
                return False

            def __gt__(self, other: object) -> bool:
                return False

        self.assertEqual(type(protocol.validate_command_id(_IntSub(7))), int)
        self.assertEqual(protocol.validate_command_id(0), 0)
        self.assertEqual(protocol.validate_command_id(MAX_COMMAND_ID), MAX_COMMAND_ID)
        self.assertEqual(protocol.validate_command_id(_EvilInt(0)), 0)
        self.assertEqual(protocol.validate_command_id(_EvilInt(MAX_COMMAND_ID)), MAX_COMMAND_ID)
        self.assertEqual(json.loads(protocol.stop_command_line("r1", command_id=0))["id"], 0)
        self.assertEqual(json.loads(protocol.stop_command_line("r1", command_id=MAX_COMMAND_ID))["id"], MAX_COMMAND_ID)
        self.assertEqual(protocol.serve_run_payload(command_id=0)["id"], 0)
        self.assertEqual(protocol.serve_run_payload(command_id=MAX_COMMAND_ID)["id"], MAX_COMMAND_ID)
        self.assertEqual(json.loads(protocol.serve_prepare_command(command_id=0))["id"], 0)
        self.assertEqual(json.loads(protocol.serve_prepare_command(command_id=MAX_COMMAND_ID))["id"], MAX_COMMAND_ID)
        self.assertEqual(protocol.serve_run_scenario_payload(yaml="steps: []", command_id=0)["id"], 0)
        self.assertEqual(
            protocol.serve_run_scenario_payload(yaml="steps: []", command_id=MAX_COMMAND_ID)["id"],
            MAX_COMMAND_ID,
        )

        invalid_type_ids: tuple[object, ...] = (True, False, "2", 1.5)
        invalid_value_ids: tuple[int, ...] = (-1, MAX_COMMAND_ID + 1, _EvilInt(-1), _EvilInt(MAX_COMMAND_ID + 1))
        for bad in invalid_type_ids:
            with self.assertRaises(TypeError):
                protocol.validate_command_id(bad)
            with self.assertRaises(TypeError):
                protocol.stop_command_line("r1", command_id=bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                protocol.serve_run_payload(command_id=bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                protocol.serve_prepare_command(command_id=bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                protocol.serve_run_scenario_payload(yaml="steps: []", command_id=bad)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            protocol.validate_command_id(None)
        for bad_v in invalid_value_ids:
            with self.assertRaises(ValueError):
                protocol.validate_command_id(bad_v)
            with self.assertRaises(ValueError):
                protocol.stop_command_line("r1", command_id=bad_v)
            with self.assertRaises(ValueError):
                protocol.serve_run_payload(command_id=bad_v)
            with self.assertRaises(ValueError):
                protocol.serve_prepare_command(command_id=bad_v)
            with self.assertRaises(ValueError):
                protocol.serve_run_scenario_payload(yaml="steps: []", command_id=bad_v)

        # 2. RunHandle.request_stop(), stop(), send() reject invalid IDs with 0 writes & 0 state transitions,
        #    preserve already-stop-requested and already-ended contracts, and allow subsequent valid stops.
        procs: list[_FakeProcess] = []

        def stop_handler(proc: _FakeProcess, cmd: dict) -> None:
            cid = cmd.get("id")
            if cmd["command"] == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10 + cid, "t_ms": 1, "run": f"r-t18-{cid}", "id": cid})
            elif cmd["command"] == "run_scenario":
                proc.stdout.push_event({
                    "event": "scenario_start", "seq": 20 + cid, "t_ms": 2, "run": cmd["run"],
                    "id": cid, "scenario_id": 1, "scenario": {"file": "<inline>", "steps": 1},
                })
                proc.stdout.push_event({
                    "event": "scenario_result", "seq": 21 + cid, "t_ms": 3, "run": cmd["run"],
                    "scenario_id": 1, "scenario": {"status": "passed"},
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "command", "seq": 30 + cid, "t_ms": 4, "run": cmd["run"],
                    "command": "stop", "source": "stdin", "accepted": True, "id": cid,
                })
                if cmd.get("force") is True:
                    proc.stdout.push_event({
                        "event": "result", "seq": 31 + cid, "t_ms": 5, "run": cmd["run"],
                        "launcher_ends": "--once" in proc.command,
                        "status": {"launcher_state": "ending" if "--once" in proc.command else "ready"},
                        "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                    }, raw=True)

        def make_proc(argv, **kw):
            p = _FakeProcess(argv, stop_handler)
            procs.append(p)
            return p

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Serve("/fake/launch", "sim.yaml") as runner:
                run = runner.start()  # id=1
                sent_before = len(procs[0].stdin.commands)
                for bad in invalid_type_ids:
                    with self.assertRaises(TypeError):
                        run.request_stop(id=bad)  # type: ignore[arg-type]
                    with self.assertRaises(TypeError):
                        run.stop(id=bad)  # type: ignore[arg-type]
                    with self.assertRaises(TypeError):
                        run.send({"command": "stop", "id": bad})  # type: ignore[dict-item]
                with self.assertRaises(TypeError):
                    run.send({"command": "stop", "id": None})  # type: ignore[dict-item]
                for bad_v in invalid_value_ids:
                    with self.assertRaises(ValueError):
                        run.request_stop(id=bad_v)
                    with self.assertRaises(ValueError):
                        run.stop(id=bad_v)
                    with self.assertRaises(ValueError):
                        run.send({"command": "stop", "id": bad_v})
                # Custom Mapping TOCTOU: mutating/changing "id" between reads cannot bypass validation!
                class _ToctouMapping(collections.abc.Mapping):
                    def __init__(self, bad_val: object) -> None:
                        self._bad_val = bad_val
                        self._reads = 0

                    def __contains__(self, key: object) -> bool:
                        return False if key == "id" else key == "command"

                    def __iter__(self):
                        self._reads += 1
                        yield "command"
                        yield "id"

                    def __len__(self) -> int:
                        return 2

                    def __getitem__(self, key: str) -> object:
                        if key == "command":
                            return "stop"
                        if key == "id":
                            return self._bad_val
                        raise KeyError(key)

                with self.assertRaises(ValueError):
                    run.send(_ToctouMapping(-1))
                with self.assertRaises(TypeError):
                    run.send(_ToctouMapping(None))
                with self.assertRaises(ValueError):
                    run.send(_ToctouMapping(_EvilInt(MAX_COMMAND_ID + 1)))

                # Zero bytes written, zero stop transitions, pending empty.
                self.assertEqual(len(procs[0].stdin.commands), sent_before)
                self.assertEqual(run._stop_state, "idle")
                self.assertEqual(runner._pending, {})

                # Reusing id=1 on stop is rejected before starting stop transition.
                with self.assertRaises(ServeError) as reuse_stop:
                    run.request_stop(id=1)
                self.assertEqual(reuse_stop.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_before)
                self.assertEqual(run._stop_state, "idle")

                # Subsequent valid graceful stop succeeds (explicit id=5).
                rep5 = run.request_stop(force=False, id=5, timeout=scaled(5.0))
                self.assertIsNotNone(rep5)
                assert rep5 is not None
                self.assertEqual(rep5["id"], 5)
                self.assertEqual(run._stop_state, "accepted")

                # Already-stop-requested Run: invalid ID (including _EvilInt) still rejected (0 writes),
                # valid ID returns cached reply.
                sent_after_graceful = len(procs[0].stdin.commands)
                with self.assertRaises(TypeError):
                    run.request_stop(id=True)  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    run.stop(id=-1)
                with self.assertRaises(ValueError):
                    run.request_stop(id=_EvilInt(-1))
                with self.assertRaises(ValueError):
                    run.stop(id=_EvilInt(MAX_COMMAND_ID + 1))
                self.assertEqual(run.request_stop(force=False, id=99), rep5)
                self.assertEqual(len(procs[0].stdin.commands), sent_after_graceful)

                # Valid force=True escalation settles the run with MAX_COMMAND_ID boundary!
                res = run.stop(force=True, id=MAX_COMMAND_ID, timeout=scaled(5.0))
                self.assertEqual(res["result"], "stopped")
                self.assertEqual(procs[0].stdin.commands[-1]["id"], MAX_COMMAND_ID)

                # Already-ended Run: invalid ID (including _EvilInt) still rejected (0 writes),
                # valid ID is a clean no-op.
                sent_after_end = len(procs[0].stdin.commands)
                with self.assertRaises(TypeError):
                    run.request_stop(id="2")  # type: ignore[arg-type]
                with self.assertRaises(ValueError):
                    run.stop(id=MAX_COMMAND_ID + 1)
                with self.assertRaises(ValueError):
                    run.request_stop(id=_EvilInt(-1))
                with self.assertRaises(ValueError):
                    run.stop(id=_EvilInt(MAX_COMMAND_ID + 1))
                self.assertIsNone(run.request_stop(id=0))
                self.assertEqual(run.stop(id=0)["result"], "stopped")
                self.assertEqual(len(procs[0].stdin.commands), sent_after_end)

        # 3. Launch.request_stop() / Launch.stop() reject invalid IDs (0 writes) and share unified ID pool.
        procs.clear()
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=make_proc):
            with Launch("/fake/launch", "sim.yaml", allow_scenarios=True) as launch:
                # Launch.__init__ claimed auto id=1 for initial `run`.
                sent_before = len(procs[0].stdin.commands)
                for bad in invalid_type_ids:
                    with self.assertRaises(TypeError):
                        launch.request_stop(id=bad)  # type: ignore[arg-type]
                    with self.assertRaises(TypeError):
                        launch.stop(id=bad)  # type: ignore[arg-type]
                for bad_v in invalid_value_ids:
                    with self.assertRaises(ValueError):
                        launch.request_stop(id=bad_v)
                    with self.assertRaises(ValueError):
                        launch.stop(id=bad_v)
                self.assertEqual(len(procs[0].stdin.commands), sent_before)
                self.assertEqual(launch._run._stop_state, "idle")

                # Unified explicit + auto ID pool across Launch.run_scenario, request_stop, and stop:
                launch.run_scenario(yaml="steps: []", wait=True, id=10, timeout=scaled(5.0))
                sent_after_sc = len(procs[0].stdin.commands)
                with self.assertRaises(ServeError) as l_reuse:
                    launch.request_stop(id=10)
                self.assertEqual(l_reuse.exception.reason, "invalid-command")
                self.assertEqual(len(procs[0].stdin.commands), sent_after_sc)
                self.assertEqual(launch._run._stop_state, "idle")

                # Auto request_stop allocates id=11; explicit stop(force=True, id=MAX_COMMAND_ID) succeeds!
                l_rep = launch.request_stop(force=False, timeout=scaled(5.0))
                self.assertIsNotNone(l_rep)
                assert l_rep is not None
                self.assertEqual(l_rep["id"], 11)
                l_res = launch.stop(force=True, id=MAX_COMMAND_ID, timeout=scaled(5.0))
                self.assertEqual(l_res["result"], "stopped")
                self.assertEqual(launch.returncode, 0)
                self.assertEqual(procs[0].stdin.commands[-1]["id"], MAX_COMMAND_ID)

    def test_a2_b1_combined_scenario_findings_refusal_and_delayed_reply_isolation(self) -> None:
        from vehicle_sil_control.protocol import REASON_REPLY_TIMEOUT_UNKNOWN
        from vehicle_sil_control.serve import _copy_serve_error

        delayed_gate = threading.Event()
        delayed_emitted = threading.Event()
        sc_call = [0]
        stop_call = [0]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            c = cmd["command"]
            cid = cmd.get("id")
            if c == "run":
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-a2b1", "id": cid})
            elif c == "run_scenario":
                sc_call[0] += 1
                n = sc_call[0]
                if n == 1:
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": 20, "t_ms": 2, "run": "r-a2b1", "id": cid,
                        "scenario_id": 1, "findings": [{"code": "absent-variable", "message": "warn-wait-true"}],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": 21, "t_ms": 3, "run": "r-a2b1",
                        "scenario_id": 1, "result": "passed",
                    })
                elif n == 2:
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": 22, "t_ms": 4, "run": "r-a2b1", "id": cid,
                        "scenario_id": 2, "findings": [{"code": "absent-variable", "message": "warn-wait-false"}],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": 23, "t_ms": 5, "run": "r-a2b1",
                        "scenario_id": 2, "result": "passed",
                    })
                elif n == 3:
                    proc.stdout.push_event({
                        "event": "command", "seq": 24, "t_ms": 6, "run": "r-a2b1", "id": cid,
                        "command": "run_scenario", "accepted": False, "reason": "scenario-check-failed",
                        "message": "strict refusal",
                        "findings": [{"code": "absent-variable", "message": "strict-refusal-finding"}],
                    })
                elif n == 4:
                    def emit_delayed(_cid=cid) -> None:
                        delayed_gate.wait(timeout=scaled(5.0))
                        proc.stdout.push_event({
                            "event": "scenario_start", "seq": 25, "t_ms": 7, "run": "r-a2b1", "id": _cid,
                            "scenario_id": 3, "findings": [{"code": "absent-variable", "message": "stale-delayed"}],
                        })
                        proc.stdout.push_event({
                            "event": "scenario_result", "seq": 26, "t_ms": 8, "run": "r-a2b1",
                            "scenario_id": 3, "result": "passed",
                        })
                        delayed_emitted.set()

                    threading.Thread(target=emit_delayed, daemon=True).start()
                elif n == 5:
                    proc.stdout.push_event({
                        "event": "scenario_start", "seq": 27, "t_ms": 9, "run": "r-a2b1", "id": cid,
                        "scenario_id": 4, "findings": [{"code": "absent-variable", "message": "fresh-next"}],
                    })
                    proc.stdout.push_event({
                        "event": "scenario_result", "seq": 28, "t_ms": 10, "run": "r-a2b1",
                        "scenario_id": 4, "result": "passed",
                    })
            elif c == "stop":
                stop_call[0] += 1
                if stop_call[0] == 1:
                    proc.stdout.push_event({
                        "event": "command", "seq": 29, "t_ms": 11, "run": "r-a2b1", "id": cid,
                        "command": "stop", "accepted": False, "reason": "busy",
                        "message": "stop busy",
                        "findings": [{"code": "stop-info", "message": "stop-refusal-finding"}],
                    })
                else:
                    proc.stdout.push_event({
                        "event": "command", "seq": 30, "t_ms": 12, "run": "r-a2b1", "id": cid,
                        "command": "stop", "accepted": True,
                    })
                    proc.stdout.push_event({
                        "event": "result", "seq": 31, "t_ms": 13, "run": "r-a2b1", "launcher_ends": False,
                        "status": {"launcher_state": "ready"},
                        "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                    }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                        side_effect=lambda argv, **kw: _FakeProcess(argv, handler)):
            with Serve("/fake/launch", "sim.yaml") as runner:
                with runner.start(allow_scenarios=True) as run:
                    # 1. wait=True and wait=False -> wait_scenario() preserve warning findings.
                    res1 = run.run_scenario(yaml="steps: []\n", wait=True, timeout=scaled(5.0))
                    self.assertEqual(res1["scenario_id"], 1)
                    self.assertEqual(res1["findings"], [{"code": "absent-variable", "message": "warn-wait-true"}])

                    st2 = run.run_scenario(yaml="steps: []\n", wait=False, timeout=scaled(5.0))
                    self.assertEqual(st2["scenario_id"], 2)
                    self.assertEqual(st2["findings"], [{"code": "absent-variable", "message": "warn-wait-false"}])
                    res2 = run.wait_scenario(2, timeout=scaled(5.0))
                    self.assertEqual(res2["scenario_id"], 2)
                    self.assertEqual(res2["findings"], [{"code": "absent-variable", "message": "warn-wait-false"}])

                    # 2. Refused run_scenario and request_stop carry BOTH command_id and findings.
                    with self.assertRaises(ServeError) as sc_ref:
                        run.run_scenario(yaml="steps: []\n", wait=False, timeout=scaled(5.0))
                    self.assertEqual(sc_ref.exception.reason, "scenario-check-failed")
                    self.assertIsNotNone(sc_ref.exception.command_id)
                    self.assertEqual(
                        sc_ref.exception.findings,
                        [{"code": "absent-variable", "message": "strict-refusal-finding"}],
                    )
                    copied = _copy_serve_error(sc_ref.exception)
                    self.assertEqual(copied.command_id, sc_ref.exception.command_id)
                    self.assertEqual(copied.findings, sc_ref.exception.findings)
                    copied.findings[0]["message"] = "mutated"
                    self.assertEqual(sc_ref.exception.findings[0]["message"], "strict-refusal-finding")

                    with self.assertRaises(ServeError) as stop_ref:
                        run.request_stop(force=False, timeout=scaled(5.0))
                    self.assertEqual(stop_ref.exception.reason, "busy")
                    self.assertIsNotNone(stop_ref.exception.command_id)
                    self.assertEqual(
                        stop_ref.exception.findings,
                        [{"code": "stop-info", "message": "stop-refusal-finding"}],
                    )

                    # 3. Delayed reply from timed-out scenario does NOT satisfy or leak findings
                    #    into the next valid request.
                    with self.assertRaises(ServeError) as to_ctx:
                        run.run_scenario(yaml="steps: []\n", wait=False, timeout=0.05)
                    self.assertEqual(to_ctx.exception.reason, REASON_REPLY_TIMEOUT_UNKNOWN)
                    delayed_gate.set()
                    self.assertTrue(delayed_emitted.wait(timeout=scaled(5.0)))

                    res4 = run.run_scenario(yaml="steps: []\n", wait=True, timeout=scaled(5.0))
                    self.assertEqual(res4["scenario_id"], 4)
                    self.assertEqual(res4["findings"], [{"code": "absent-variable", "message": "fresh-next"}])

        # 4. Concurrent request_stop(force=True) refusal findings isolation (both idle and escalate modes):
        #    leader mutating its caught ServeError.findings must NEVER corrupt a concurrent follower.
        for mode in ("idle", "escalate"):
            with self.subTest(concurrent_stop_refusal_mode=mode):
                stop_seen = threading.Event()
                release_refusal = threading.Event()
                leader_mutated = threading.Event()
                follower_waiting = threading.Event()
                follower_tid = [0]

                def conc_handler(proc: _FakeProcess, cmd: dict, _mode=mode) -> None:
                    c = cmd["command"]
                    cid = cmd.get("id")
                    if c == "run":
                        proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": "r-cstop", "id": cid})
                    elif c == "stop":
                        if _mode == "escalate" and not cmd.get("force"):
                            proc.stdout.push_event({
                                "event": "command", "seq": 11, "t_ms": 2, "run": "r-cstop", "id": cid,
                                "command": "stop", "accepted": True,
                            })
                        elif cmd.get("force"):
                            stop_seen.set()

                            def send_refusal(_cid=cid) -> None:
                                release_refusal.wait(timeout=scaled(5.0))
                                proc.stdout.push_event({
                                    "event": "command", "seq": 12, "t_ms": 3, "run": "r-cstop", "id": _cid,
                                    "command": "stop", "accepted": False, "reason": "busy",
                                    "message": "force stop refused",
                                    "findings": [{"code": "stop-info", "message": "orig", "nested": {"v": 1}}],
                                })

                            threading.Thread(target=send_refusal, daemon=True).start()
                        else:
                            proc.stdout.push_event({
                                "event": "result", "seq": 13, "t_ms": 4, "run": "r-cstop", "launcher_ends": False,
                                "status": {"launcher_state": "ready"},
                                "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                            }, raw=True)

                with mock.patch("vehicle_sil_control.serve.subprocess.Popen",
                                side_effect=lambda argv, **kw: _FakeProcess(argv, conc_handler)):
                    with Serve("/fake/launch", "sim.yaml") as runner:
                        run = runner.start()
                        if mode == "escalate":
                            run.request_stop(force=False, timeout=scaled(5.0))

                        leader_exc: list[ServeError] = []
                        follower_exc: list[ServeError] = []

                        def leader() -> None:
                            try:
                                run.request_stop(force=True, timeout=scaled(5.0))
                            except ServeError as exc:
                                leader_exc.append(exc)
                                exc.findings[0]["message"] = "CORRUPTED_BY_LEADER"
                                exc.findings[0]["nested"]["v"] = 999
                                exc.findings.append({"code": "injected", "message": "poison"})
                                with runner._changed:
                                    leader_mutated.set()
                                    runner._changed.notify_all()

                        def follower() -> None:
                            follower_tid[0] = threading.get_ident()
                            try:
                                run.request_stop(force=True, timeout=scaled(5.0))
                            except ServeError as exc:
                                follower_exc.append(exc)

                        orig_wait = runner._changed.wait

                        def gate_follower_wakeup(timeout=None):
                            if threading.get_ident() == follower_tid[0] and run._stop_state == "pending":
                                follower_waiting.set()
                                res = orig_wait(timeout)
                                # Release _changed while waiting so leader can exit finally: and mutate findings.
                                dl = time.monotonic() + scaled(5.0)
                                while not leader_mutated.is_set():
                                    left = dl - time.monotonic()
                                    if left <= 0:
                                        break
                                    orig_wait(left)
                                return res
                            return orig_wait(timeout)

                        with mock.patch.object(runner._changed, "wait", side_effect=gate_follower_wakeup):
                            t_lead = threading.Thread(target=leader)
                            t_lead.start()
                            self.assertTrue(stop_seen.wait(timeout=scaled(5.0)))
                            t_fol = threading.Thread(target=follower)
                            t_fol.start()
                            self.assertTrue(follower_waiting.wait(timeout=scaled(5.0)))
                            release_refusal.set()
                            t_lead.join(timeout=scaled(5.0))
                            t_fol.join(timeout=scaled(5.0))

                        self.assertEqual(len(leader_exc), 1)
                        self.assertEqual(len(follower_exc), 1)
                        self.assertIsNot(leader_exc[0], run._stop_error)
                        self.assertIsNot(follower_exc[0], run._stop_error)
                        self.assertIsNot(leader_exc[0], follower_exc[0])
                        self.assertEqual(
                            follower_exc[0].findings,
                            [{"code": "stop-info", "message": "orig", "nested": {"v": 1}}],
                        )
                        # Settle cleanly before closing Serve.
                        runner._process.stdout.push_event({
                            "event": "result", "seq": 14, "t_ms": 5, "run": "r-cstop", "launcher_ends": False,
                            "status": {"launcher_state": "ready"},
                            "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                        }, raw=True)
                        self.assertEqual(run.wait(timeout=scaled(5.0))["result"], "stopped")

    def test_samples_validation_in_protocol_serve_and_launch(self) -> None:
        from vehicle_sil_control.protocol import validate_name_sequence, validate_samples
        from vehicle_sil_control.serve import _build_run_intent

        # Direct validate_samples contract
        self.assertEqual(validate_samples("every_step"), "every_step")
        self.assertEqual(validate_samples(["Engine", "Dashboard"]), ["Engine", "Dashboard"])
        self.assertEqual(validate_samples(("Engine", "Dashboard", "Engine")), ["Engine", "Dashboard"])
        with self.assertRaises(ValueError) as bad_str:
            validate_samples("Hyd")
        self.assertIn("every_step", str(bad_str.exception))
        self.assertIn("['Hyd']", str(bad_str.exception))
        for bad_val in ("", [], (), [""], ["Engine", ""], [123], [None], [True]):
            with self.assertRaises(ValueError, msg=repr(bad_val)):
                validate_samples(bad_val)
        for bad_type in (None, 123, True, False, b"every_step", bytearray(b"x"), memoryview(b"abc"), {"Engine"}, {"a": 1}):
            with self.assertRaises(TypeError, msg=repr(bad_type)):
                validate_samples(bad_type)

        class _StrSub(str):
            pass

        norm_mode = validate_samples(_StrSub("every_step"))
        self.assertEqual(norm_mode, "every_step")
        self.assertIs(type(norm_mode), str)
        norm_list = validate_samples([_StrSub("Engine"), _StrSub("Dashboard")])
        self.assertEqual(norm_list, ["Engine", "Dashboard"])
        self.assertTrue(all(type(x) is str for x in norm_list))
        self.assertEqual(validate_samples(["every_step"]), ["every_step"])

        class _TruthyEmptyStr(str):
            def __bool__(self) -> bool:
                return True

        with self.assertRaises(ValueError):
            validate_name_sequence([_TruthyEmptyStr("")], "samples")
        with self.assertRaises(ValueError):
            validate_samples([_TruthyEmptyStr("")])
        with self.assertRaises(ValueError):
            validate_samples(_TruthyEmptyStr(""))

        # _build_run_intent omits samples when None, normalizes kwarg and raw intent dict
        self.assertIsNone(_build_run_intent())
        self.assertEqual(_build_run_intent(samples="every_step"), {"samples": "every_step"})
        self.assertEqual(_build_run_intent(samples=("Hyd", "Eng", "Hyd")), {"samples": ["Hyd", "Eng"]})
        self.assertEqual(_build_run_intent(intent={"samples": "every_step"}), {"samples": "every_step"})
        self.assertEqual(_build_run_intent(intent={"samples": ["A", "A", "B"]}), {"samples": ["A", "B"]})
        with self.assertRaises(ValueError):
            _build_run_intent(samples=[])
        with self.assertRaises(ValueError):
            _build_run_intent(samples="Hyd")
        with self.assertRaises(TypeError):
            _build_run_intent(samples=42)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            _build_run_intent(intent={"samples": None})
        with self.assertRaises(ValueError):
            _build_run_intent(intent={"samples": []})
        with self.assertRaises(ValueError):
            _build_run_intent(intent={"samples": "Hyd"})

        # Serve.start and Launch wire samples through intent and reject --samples in arguments=
        sent_cmds: list[dict] = []

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            sent_cmds.append(cmd)
            if cmd["command"] == "run":
                run_id = f"r-samp-{cmd['id']}"
                proc.stdout.push_event({"event": "run_start", "seq": 10, "t_ms": 1, "run": run_id, "id": cmd["id"]})
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 11,
                    "t_ms": 2,
                    "run": run_id,
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "passed", "simulation": "completed", "end": "stopped", "participants": []},
                }, raw=True)

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                with runner.start() as r_omitted:
                    r_omitted.wait(timeout=scaled(5.0))
                with runner.start(samples="every_step") as r_all:
                    r_all.wait(timeout=scaled(5.0))
                with runner.start(samples=["Engine", "Dashboard", "Engine"]) as r_list:
                    r_list.wait(timeout=scaled(5.0))

            with Launch("/fake/launch", "sim.yaml", samples=["Engine"]) as launch:
                launch.wait(timeout=scaled(5.0))

        run_cmds = [c for c in sent_cmds if c["command"] == "run"]
        self.assertEqual(len(run_cmds), 4)
        self.assertNotIn("intent", run_cmds[0])
        self.assertEqual(run_cmds[1]["intent"], {"samples": "every_step"})
        self.assertEqual(run_cmds[2]["intent"], {"samples": ["Engine", "Dashboard"]})
        self.assertEqual(run_cmds[3]["intent"], {"samples": ["Engine"]})

        with self.assertRaises(ValueError) as flag_exc:
            Launch("/fake/launch", "sim.yaml", arguments=["--samples=every_step"])
        self.assertIn("samples=...", str(flag_exc.exception))

    def test_run_handle_start_paused_from_run_start_and_control_failure_cleanup(self) -> None:
        prep_log: list[dict] = []
        created_ctrls: list[Any] = []
        fail_next = [False]
        next_start_paused: list[Any] = [True]
        _OMIT = object()

        class _FakeControl:
            def __init__(self, address: str, **kwargs: Any) -> None:
                self.address = address
                self.kwargs = kwargs
                self.closed = False
                created_ctrls.append(self)

            def _prepare_startup(self, **kwargs: Any) -> None:
                prep_log.append(kwargs)
                if fail_next[0]:
                    raise RuntimeError("simulated startup failure")

            def close(self) -> None:
                self.closed = True

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                run_id = f"r-sp-{cmd['id']}"
                ev: dict[str, Any] = {"event": "run_start", "seq": 10, "t_ms": 1, "run": run_id, "id": cmd["id"]}
                sp = next_start_paused[0]
                if sp is not _OMIT:
                    ev["start_paused"] = sp
                proc.stdout.push_event(ev)
                proc.stdout.push_event({
                    "event": "control_server",
                    "seq": 11,
                    "t_ms": 2,
                    "run": run_id,
                    "address": "127.0.0.1:45679",
                })
            elif cmd["command"] == "stop":
                proc.stdout.push_event({
                    "event": "result",
                    "seq": 12,
                    "t_ms": 3,
                    "run": cmd["run"],
                    "launcher_ends": False,
                    "status": {"launcher_state": "ready"},
                    "result": {"result": "stopped", "simulation": "interrupted", "end": "stopped", "participants": []},
                }, raw=True)

        # Verify Serve has no duplicate request-file parser helper.
        self.assertFalse(hasattr(Serve, "_detect_start_paused"))

        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}), \
             mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=lambda cmd, **kw: _FakeProcess(cmd, handler)):
            with Serve("/fake/launch", "sim.yaml", control=True) as runner:
                # 1. run_start start_paused=True: failed 1st control() closes channel & does NOT clear require_initial_hold;
                #    external mutation of run.start_event["start_paused"] cannot bypass initial-hold enforcement.
                next_start_paused[0] = True
                with runner.start(start_paused=True) as r1:
                    r1.start_event["start_paused"] = False
                    fail_next[0] = True
                    with self.assertRaisesRegex(RuntimeError, "simulated startup failure"):
                        r1.control(timeout=5.0)
                    self.assertTrue(created_ctrls[-1].closed)
                    self.assertTrue(prep_log[-1]["require_initial_hold"])

                    fail_next[0] = False
                    c1 = r1.control(timeout=5.0)
                    self.assertFalse(c1.closed)
                    self.assertTrue(prep_log[-1]["require_initial_hold"])

                    # 2nd control() after success does NOT require initial hold again
                    c2 = r1.control(timeout=5.0)
                    self.assertFalse(c2.closed)
                    self.assertFalse(prep_log[-1]["require_initial_hold"])
                    c1.close()
                    c2.close()

                # 2. run_start start_paused=False -> does NOT require initial hold even if request path isn't readable
                next_start_paused[0] = False
                with runner.start(request="/nonexistent/unopened.json") as r2:
                    c = r2.control(timeout=5.0)
                    self.assertFalse(prep_log[-1]["require_initial_hold"])
                    c.close()

                # 3. Missing or non-bool start_paused in run_start -> rejected BEFORE creating Control / gRPC!
                for bad_label, bad_val in (
                    ("omitted", _OMIT),
                    ("none", None),
                    ("str_true", "true"),
                    ("int_one", 1),
                    ("int_zero", 0),
                ):
                    with self.subTest(bad_start_paused=bad_label):
                        before_ctrls = len(created_ctrls)
                        next_start_paused[0] = bad_val
                        with runner.start() as r_bad:
                            with self.assertRaises(ServeError) as err:
                                r_bad.control(timeout=5.0)
                            self.assertEqual(err.exception.reason, "unknown-start-paused")
                            self.assertEqual(len(created_ctrls), before_ctrls)
                            self.assertFalse(r_bad._initial_prep_done)


if __name__ == "__main__":
    unittest.main()
