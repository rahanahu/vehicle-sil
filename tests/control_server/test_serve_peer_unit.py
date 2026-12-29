# SPDX-License-Identifier: MIT
"""Unit tests for initial single-peer `serve run` fields (`peer`, `initial_inputs`).

Standard library only (`python -S` safe, zero gRPC imports, no C++ build).
"""
from __future__ import annotations

import collections
import json
import math
import os
import pathlib
import subprocess
import sys
import threading
import unittest
from unittest import mock

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import (  # noqa: E402
    Launch,
    RunHandle,
    Serve,
    ServeError,
    __version__,
    protocol,
)
from vehicle_sil_control.protocol import (  # noqa: E402
    INITIAL_INPUTS_MAX_ENTRIES,
    INT64_MAX,
    INT64_MIN,
    MAX_COMMAND_LINE,
    PEER_NAME_MAX_BYTES,
    serve_run_command,
    serve_run_payload,
    validate_initial_input_scalar,
    validate_initial_inputs,
    validate_peer_name,
)


class _SpoofStr(str):
    def __str__(self) -> str:
        return "SPOOFED"


class _DupStr(str):
    def __hash__(self) -> int:
        return object.__hash__(self)

    def __eq__(self, other: object) -> bool:
        return self is other


class _SpoofInt(int):
    def __int__(self) -> int:
        return 999999


class _SpoofFloat(float):
    def __float__(self) -> float:
        return 999999.0


class _FakeStdout:
    """Thread-safe line queue mocking subprocess stdout."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._lines: collections.deque[bytes] = collections.deque()
        self._closed = False

    def push_event(self, payload: dict) -> None:
        raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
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
    """Line-buffered stdin mock recording written NDJSON commands."""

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
    """Minimal mock Popen process speaking Events v4 NDJSON."""

    def __init__(self, command: list[str], handler=None) -> None:
        self.command = list(command)
        self.pid = 43434
        self.returncode: int | None = None
        self._done = threading.Event()
        self.stdout = _FakeStdout()
        self.stderr = None
        self._handler = handler
        self.stdin = _FakeStdin(self._handle_line, self._handle_eof)
        self.stdout.push_event({
            "event": "hello",
            "seq": 0,
            "t_ms": 0,
            "vehicle_sil_events": 4,
            "vehicle_sil": __version__,
            "pid": self.pid,
            "file": command[-1],
            "arguments": [],
            "launcher": "fedcba9876543210",
        })
        self.stdout.push_event({
            "event": "status",
            "seq": 1,
            "t_ms": 1,
            "id": None,
            "instance": "fedcba9876543210",
            "status_rev": 0,
            "launcher_state": "unprepared",
        })

    def _handle_line(self, cmd: dict) -> None:
        if self._handler is not None:
            self._handler(self, cmd)

    def _handle_eof(self) -> None:
        if self.returncode is None:
            self.finish(0)

    def finish(self, code: int = 0) -> None:
        self.returncode = code
        self.stdout.close()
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


def _stopped_result_event(seq: int, run_id: str) -> dict:
    return {
        "event": "result",
        "seq": seq,
        "t_ms": seq,
        "run": run_id,
        "launcher_ends": False,
        "status": {"launcher_state": "ready", "active_run_id": None, "last_run_id": run_id},
        "result": {
            "result": "stopped",
            "simulation": "interrupted",
            "end": "stopped",
            "participants": [],
        },
    }


def _make_run_handler(seq: list[int], *, refuse_reason: str | None = None, refuse_message: str | None = None):
    def next_seq() -> int:
        val = seq[0]
        seq[0] += 1
        return val

    def handler(proc: _FakeProcess, cmd: dict) -> None:
        name = cmd["command"]
        if name == "run":
            if refuse_reason is not None:
                proc.stdout.push_event({
                    "event": "command",
                    "seq": next_seq(),
                    "t_ms": 2,
                    "command": "run",
                    "id": cmd["id"],
                    "accepted": False,
                    "reason": refuse_reason,
                    "message": refuse_message or f"refused: {refuse_reason}",
                })
                return
            run_id = "fedcba9876543210-1"
            proc.stdout.push_event({
                "event": "run_start",
                "seq": next_seq(),
                "t_ms": 2,
                "run": run_id,
                "id": cmd["id"],
            })
        elif name == "stop":
            proc.stdout.push_event(_stopped_result_event(next_seq(), cmd["run"]))

    return handler


class ServePeerUnitTest(unittest.TestCase):
    def test_stdlib_only_import_under_python_dash_s(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        code = (
            "import sys; "
            "from vehicle_sil_control import Serve, RunHandle, Launch, protocol, grpc_helpers; "
            "assert 'grpc' not in sys.modules; "
            "assert 'vehicle_sil_control.client' not in sys.modules; "
            "assert protocol.PEER_NAME_MAX_BYTES == 256; "
            "assert protocol.INITIAL_INPUTS_MAX_ENTRIES == 4096; "
            "assert grpc_helpers.PEER_CONTROL_FEATURE == 'peer-control-v1'; "
            "assert grpc_helpers.LOCAL_PEER_START_FEATURE == 'local-peer-start-v1'; "
            "assert grpc_helpers.LOCAL_PEER_PREPARE_FEATURE == 'local-peer-prepare-v1'"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("grpc", sys.modules)
        self.assertNotIn("vehicle_sil_control.client", sys.modules)
        self.assertIs(protocol.validate_peer_name, validate_peer_name)
        self.assertIs(protocol.validate_initial_input_scalar, validate_initial_input_scalar)
        self.assertIs(protocol.validate_initial_inputs, validate_initial_inputs)
        self.assertIs(RunHandle, __import__("vehicle_sil_control.serve", fromlist=["RunHandle"]).RunHandle)

    def test_validate_peer_name_valid_and_invalid(self) -> None:
        self.assertEqual(validate_peer_name("ecu_a"), "ecu_a")
        self.assertEqual(validate_peer_name("a" * PEER_NAME_MAX_BYTES), "a" * PEER_NAME_MAX_BYTES)
        # 85 * 3 = 255 UTF-8 bytes; + 1 ASCII byte = 256 (ok), + 2-byte UTF-8 = 257 (rejected)
        utf8_ok = "\u3042" * 85
        self.assertEqual(len(utf8_ok.encode("utf-8")), 255)
        self.assertEqual(validate_peer_name(utf8_ok), utf8_ok)
        utf8_256 = utf8_ok + "a"
        self.assertEqual(len(utf8_256.encode("utf-8")), 256)
        self.assertEqual(validate_peer_name(utf8_256), utf8_256)
        utf8_257 = utf8_ok + "\u00e9"
        self.assertEqual(len(utf8_257.encode("utf-8")), 257)
        with self.assertRaises(ValueError):
            validate_peer_name(utf8_257)

        normalized = validate_peer_name(_SpoofStr("ecu_real"))
        self.assertIs(type(normalized), str)
        self.assertEqual(normalized, "ecu_real")

        for bad_type in (123, None, b"ecu", ["ecu"], True):
            with self.subTest(bad_type=bad_type):
                with self.assertRaises(TypeError):
                    validate_peer_name(bad_type)

        for bad_val in (
            "",
            "a\nb",
            "a\rb",
            "a\tb",
            "a\x00b",
            "a\x1fb",
            "a\x7fb",
            "\ud800",
            "a" * (PEER_NAME_MAX_BYTES + 1),
            "\u3042" * 86,  # 258 UTF-8 bytes
        ):
            with self.subTest(bad_val=bad_val):
                with self.assertRaises(ValueError):
                    validate_peer_name(bad_val)

    def test_validate_initial_input_scalar_valid_and_invalid(self) -> None:
        self.assertIs(validate_initial_input_scalar(True, key="flag"), True)
        self.assertIs(validate_initial_input_scalar(False, key="flag"), False)
        self.assertIs(type(validate_initial_input_scalar(True, key="flag")), bool)
        self.assertEqual(validate_initial_input_scalar(INT64_MIN, key="i"), INT64_MIN)
        self.assertEqual(validate_initial_input_scalar(INT64_MAX, key="i"), INT64_MAX)
        sub_int = validate_initial_input_scalar(_SpoofInt(42), key="i")
        self.assertIs(type(sub_int), int)
        self.assertEqual(sub_int, 42)
        sub_float = validate_initial_input_scalar(_SpoofFloat(2.5), key="f")
        self.assertIs(type(sub_float), float)
        self.assertEqual(sub_float, 2.5)
        for bad_val in (INT64_MIN - 1, INT64_MAX + 1, math.nan, math.inf, -math.inf, _SpoofFloat(math.nan)):
            with self.subTest(bad_val=bad_val):
                with self.assertRaises(ValueError):
                    validate_initial_input_scalar(bad_val, key="x")
        for bad_type in ("on", None, [1], {"a": 1}):
            with self.subTest(bad_type=bad_type):
                with self.assertRaises(TypeError):
                    validate_initial_input_scalar(bad_type, key="x")

    def test_validate_initial_inputs_valid_and_invalid(self) -> None:
        self.assertEqual(validate_initial_inputs({}), {})

        valid = validate_initial_inputs({
            "flag_t": True,
            "flag_f": False,
            "i_min": INT64_MIN,
            "i_max": INT64_MAX,
            "i_sub": _SpoofInt(42),
            "f_val": 1.5,
            "f_neg_zero": -0.0,
            "f_sub": _SpoofFloat(2.25),
            _SpoofStr("k_sub"): 7,
        })
        self.assertIs(type(valid["flag_t"]), bool)
        self.assertIs(valid["flag_t"], True)
        self.assertIs(type(valid["flag_f"]), bool)
        self.assertIs(valid["flag_f"], False)
        self.assertIs(type(valid["i_min"]), int)
        self.assertEqual(valid["i_min"], INT64_MIN)
        self.assertIs(type(valid["i_max"]), int)
        self.assertEqual(valid["i_max"], INT64_MAX)
        self.assertIs(type(valid["i_sub"]), int)
        self.assertEqual(valid["i_sub"], 42)
        self.assertIs(type(valid["f_val"]), float)
        self.assertEqual(valid["f_val"], 1.5)
        self.assertIs(type(valid["f_neg_zero"]), float)
        self.assertEqual(valid["f_neg_zero"], 0.0)
        self.assertIs(type(valid["f_sub"]), float)
        self.assertEqual(valid["f_sub"], 2.25)
        self.assertIn("k_sub", valid)
        self.assertEqual(valid["k_sub"], 7)

        max_ok = {f"k{i}": i for i in range(INITIAL_INPUTS_MAX_ENTRIES)}
        self.assertEqual(len(validate_initial_inputs(max_ok)), INITIAL_INPUTS_MAX_ENTRIES)

        for bad_container in ([], "x", None, 123, [("a", 1)]):
            with self.subTest(bad_container=bad_container):
                with self.assertRaises(TypeError):
                    validate_initial_inputs(bad_container)

        for bad_type_map in ({1: True}, {None: 1}, {"a": "str"}, {"a": None}, {"a": [1]}, {"a": {"b": 1}}):
            with self.subTest(bad_type_map=bad_type_map):
                with self.assertRaises(TypeError):
                    validate_initial_inputs(bad_type_map)

        for bad_val_map in (
            {"": 1},
            {"a\nb": 1},
            {"a\x00b": 1},
            {"a\x7fb": 1},
            {"\ud800": 1},
            {"a" * (PEER_NAME_MAX_BYTES + 1): 1},
            {"a": INT64_MIN - 1},
            {"a": INT64_MAX + 1},
            {"a": math.nan},
            {"a": math.inf},
            {"a": -math.inf},
            {_DupStr("dup"): 1, _DupStr("dup"): 2},
            {f"k{i}": i for i in range(INITIAL_INPUTS_MAX_ENTRIES + 1)},
        ):
            with self.subTest(bad_val_map=list(bad_val_map.keys())[:2]):
                with self.assertRaises(ValueError):
                    validate_initial_inputs(bad_val_map)

        for non_finite_sub in (_SpoofFloat(math.nan), _SpoofFloat(math.inf), _SpoofFloat(-math.inf)):
            with self.subTest(non_finite_sub=non_finite_sub):
                with self.assertRaisesRegex(ValueError, "must be finite"):
                    validate_initial_inputs({"x": non_finite_sub})

    def test_serve_run_payload_and_command_compatibility(self) -> None:
        self.assertEqual(serve_run_payload(), {"command": "run"})
        self.assertEqual(serve_run_command(), b'{"command":"run"}\n')
        self.assertEqual(
            serve_run_payload(request="req.json", timeline="tl.json", command_id=5),
            {"command": "run", "id": 5, "request": "req.json", "timeline": "tl.json"},
        )

        with self.assertRaisesRegex(ValueError, "initial_inputs requires peer"):
            serve_run_payload(initial_inputs={"a": 1})
        with self.assertRaisesRegex(ValueError, "initial_inputs requires peer"):
            serve_run_payload(initial_inputs={})
        with self.assertRaisesRegex(ValueError, "initial_inputs requires peer"):
            serve_run_command(initial_inputs={"a": True})

        payload = serve_run_payload(
            intent={"start_paused": True},
            timeline="tl.json",
            command_id=9,
            peer="ecu_a",
            initial_inputs={"enable": True, "count": 3, "gain": 0.5},
        )
        self.assertEqual(
            payload,
            {
                "command": "run",
                "id": 9,
                "intent": {"start_paused": True},
                "timeline": "tl.json",
                "peer": "ecu_a",
                "initial_inputs": {"enable": True, "count": 3, "gain": 0.5},
            },
        )
        self.assertNotIn("peer", payload["intent"])
        self.assertNotIn("initial_inputs", payload["intent"])

        line = serve_run_command(
            request="req.json",
            timeline="tl.json",
            command_id=10,
            peer="ecu_b",
            initial_inputs={},
        )
        self.assertTrue(line.endswith(b"\n"))
        self.assertEqual(
            json.loads(line.decode("ascii")),
            {
                "command": "run",
                "id": 10,
                "request": "req.json",
                "timeline": "tl.json",
                "peer": "ecu_b",
                "initial_inputs": {},
            },
        )

    def test_gui_operator_is_confined_to_one_run_envelope(self) -> None:
        from vehicle_sil_control.grpc_helpers import ROLE_LINE

        payload = serve_run_payload(intent={"start_paused": True}, command_id=9)
        ordinary = b'{"command":"run","id":9,"intent":{"start_paused":true}}\n'
        self.assertEqual(serve_run_command(intent={"start_paused": True}, command_id=9), ordinary)
        designated = json.loads(protocol._encode_serve_run(payload, designate_gui=True))
        self.assertEqual(designated, {**json.loads(ordinary), "gui_operator": "vehicle-sil-gui"})
        self.assertEqual(ROLE_LINE, f"operator {designated['gui_operator']} {{token}}\n")
        self.assertEqual(protocol._encode_serve_run(payload), ordinary)

    def test_invalid_gui_designation_leaves_ordinary_run_unchanged(self) -> None:
        payload = serve_run_payload("req.json", peer="ecu_a", initial_inputs={"on": True})
        for invalid in (1, 0, None, "vehicle-sil-gui", "other"):
            with self.subTest(invalid=invalid), self.assertRaises(TypeError):
                protocol._encode_serve_run(payload, designate_gui=invalid)
        with self.assertRaises(ValueError):
            protocol._encode_serve_run({**payload, "gui_operator": "other"})
        with self.assertRaises(ValueError):
            protocol._encode_serve_run({"command": "stop"}, designate_gui=True)
        for helper in (serve_run_payload, serve_run_command):
            with self.assertRaises(TypeError):
                helper(gui_operator="vehicle-sil-gui")
        self.assertEqual(
            serve_run_command("req.json", peer="ecu_a", initial_inputs={"on": True}),
            b'{"command":"run","request":"req.json","peer":"ecu_a","initial_inputs":{"on":true}}\n',
        )

    def test_gui_designation_respects_encoded_run_size(self) -> None:
        inputs = {f"v{i:026}": 0 for i in range(2041)}
        field = b',"gui_operator":"vehicle-sil-gui"'
        # The launcher counts the encoded bytes before LF. An already oversized
        # command still takes the existing rejection path.
        for n, size, omit in (
            (83, MAX_COMMAND_LINE - len(field), False),
            (84, MAX_COMMAND_LINE - len(field) + 1, True),
            (116, MAX_COMMAND_LINE, True),
            (117, MAX_COMMAND_LINE + 1, False),
        ):
            with self.subTest(size=size):
                payload = serve_run_payload("/tmp/r.json", "/tmp/t", 1, peer="Engine",
                                            initial_inputs={**inputs, "x" * n: 0})
                plain = protocol.encode_ndjson(payload)
                self.assertEqual(len(plain), size)
                expected = plain if omit else plain[:-1] + field + b"}"
                self.assertEqual(protocol._encode_serve_run(payload, designate_gui=True), expected + b"\n")
                self.assertEqual(protocol._encode_serve_run(payload), plain + b"\n")

    def test_serve_start_validates_and_preserves_mutual_exclusion_before_sending(self) -> None:
        procs: list[_FakeProcess] = []
        handler = _make_run_handler([2])

        def fake_popen(cmd, **kw):
            proc = _FakeProcess(cmd, handler)
            procs.append(proc)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen):
            with Serve("/fake/vehicle_sil_launch", "sim.yaml", control=True) as runner:
                proc = procs[0]
                with self.assertRaisesRegex(ValueError, "initial_inputs requires peer"):
                    runner.start(initial_inputs={"x": 1})
                with self.assertRaises(ValueError):
                    runner.start(peer="")
                with self.assertRaises(TypeError):
                    runner.start(peer="ecu_a", initial_inputs={"x": "bad"})
                with self.assertRaises(ValueError):
                    runner.start(request="req.json", intent={"start_paused": True}, peer="ecu_a")
                with self.assertRaises(ValueError):
                    runner.start(intent={"start_paused": True}, start_paused=True, peer="ecu_a")
                self.assertEqual(proc.stdin.commands, [])

                run = runner.start(
                    start_paused=True,
                    allow_scenarios=True,
                    timeline="tl.json",
                    peer="ecu_a",
                    initial_inputs={"flag": True, "n": 2, "r": 1.25},
                )
                self.assertEqual(len(proc.stdin.commands), 1)
                cmd = proc.stdin.commands[0]
                self.assertEqual(cmd["id"], 1)  # no command_id consumed by rejected calls
                self.assertEqual(cmd["peer"], "ecu_a")
                self.assertEqual(cmd["initial_inputs"], {"flag": True, "n": 2, "r": 1.25})
                self.assertEqual(cmd["intent"], {"start_paused": True, "allow_scenarios": True})
                self.assertEqual(cmd["timeline"], "tl.json")
                self.assertNotIn("peer", cmd["intent"])
                self.assertNotIn("initial_inputs", cmd["intent"])
                run.stop()
                run.wait()

    def test_launch_rejects_invalid_peer_before_spawning(self) -> None:
        with mock.patch("vehicle_sil_control.serve.subprocess.Popen") as popen_mock:
            with self.assertRaisesRegex(ValueError, "initial_inputs requires peer"):
                Launch("/fake/vehicle_sil_launch", "sim.yaml", initial_inputs={"a": 1})
            with self.assertRaises(ValueError):
                Launch("/fake/vehicle_sil_launch", "sim.yaml", peer="bad\npeer")
            with self.assertRaises(TypeError):
                Launch("/fake/vehicle_sil_launch", "sim.yaml", peer="ecu_a", initial_inputs={"a": None})
            popen_mock.assert_not_called()

    def test_launch_forwards_peer_and_initial_inputs(self) -> None:
        procs: list[_FakeProcess] = []
        handler = _make_run_handler([2])

        def fake_popen(cmd, **kw):
            proc = _FakeProcess(cmd, handler)
            procs.append(proc)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen):
            with Launch(
                "/fake/vehicle_sil_launch",
                "sim.yaml",
                start_paused=True,
                peer="ecu_a",
                initial_inputs={"ready": True, "mode": 1},
            ) as launch:
                self.assertEqual(len(procs), 1)
                cmd = procs[0].stdin.commands[0]
                self.assertEqual(cmd["command"], "run")
                self.assertEqual(cmd["peer"], "ecu_a")
                self.assertEqual(cmd["initial_inputs"], {"ready": True, "mode": 1})
                self.assertEqual(cmd["intent"], {"start_paused": True})
                launch.stop()

    def test_serve_start_intent_spillover_keeps_peer_and_cleans_up_if_still_oversized(self) -> None:
        captured_temp_content: list[dict] = []
        captured_temp_paths: list[str] = []
        procs: list[_FakeProcess] = []
        seq = [2]

        def handler(proc: _FakeProcess, cmd: dict) -> None:
            if cmd["command"] == "run":
                req_path = cmd.get("request")
                if req_path is not None:
                    captured_temp_paths.append(req_path)
                    captured_temp_content.append(json.loads(pathlib.Path(req_path).read_text(encoding="utf-8")))
                seq[0] += 1
                proc.stdout.push_event({
                    "event": "run_start",
                    "seq": seq[0],
                    "t_ms": 2,
                    "run": "fedcba9876543210-1",
                    "id": cmd["id"],
                })
            elif cmd["command"] == "stop":
                seq[0] += 1
                proc.stdout.push_event(_stopped_result_event(seq[0], cmd["run"]))

        def fake_popen(cmd, **kw):
            proc = _FakeProcess(cmd, handler)
            procs.append(proc)
            return proc

        large_intent = {
            "start_paused": True,
            "record": [f"ecu.sig_{i:04d}" for i in range(4500)],
        }
        large_inputs = {f"v_{i:04d}_" + "x" * 16: i for i in range(4000)}
        created_paths: list[pathlib.Path] = []
        real_write_request_file = protocol.write_request_file

        def spy_write_request_file(*args, **kwargs):
            path = real_write_request_file(*args, **kwargs)
            created_paths.append(path)
            return path

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen), \
             mock.patch("vehicle_sil_control.serve.write_request_file", side_effect=spy_write_request_file):
            with Serve("/fake/vehicle_sil_launch", "sim.yaml", control=True) as runner:
                # Case 1: oversized intent spills to temp request file; peer & initial_inputs stay top-level.
                run = runner.start(
                    intent=large_intent,
                    peer="ecu_a",
                    initial_inputs={"x": 1, "ok": True},
                )
                cmd = procs[0].stdin.commands[0]
                self.assertIn("request", cmd)
                self.assertNotIn("intent", cmd)
                self.assertEqual(cmd["peer"], "ecu_a")
                self.assertEqual(cmd["initial_inputs"], {"x": 1, "ok": True})
                self.assertEqual(len(captured_temp_content), 1)
                self.assertNotIn("peer", captured_temp_content[0])
                self.assertNotIn("initial_inputs", captured_temp_content[0])
                self.assertLessEqual(len(procs[0].stdin.raw_lines[0]), MAX_COMMAND_LINE)
                run.stop()
                run.wait()
                for path in captured_temp_paths:
                    self.assertFalse(pathlib.Path(path).exists())

                # Case 2: even after spillover, large initial_inputs exceeds 64 KiB -> unlink temp + invalid-command.
                created_paths.clear()
                with self.assertRaises(ServeError) as ctx:
                    runner.start(intent=large_intent, peer="ecu_a", initial_inputs=large_inputs)
                self.assertEqual(ctx.exception.reason, "invalid-command")
                self.assertEqual(len(created_paths), 1)
                self.assertFalse(created_paths[0].exists())
                self.assertEqual(len(procs[0].stdin.commands), 2)  # only Case 1 run + stop

    def test_serve_start_peer_with_static_scenario_usage_refusal(self) -> None:
        procs: list[_FakeProcess] = []
        handler = _make_run_handler(
            [2],
            refuse_reason="usage",
            refuse_message="cannot combine peer with scenario",
        )

        def fake_popen(cmd, **kw):
            proc = _FakeProcess(cmd, handler)
            procs.append(proc)
            return proc

        with mock.patch("vehicle_sil_control.serve.subprocess.Popen", side_effect=fake_popen):
            with Serve("/fake/vehicle_sil_launch", "sim.yaml", control=True) as runner:
                with self.assertRaises(ServeError) as ctx:
                    runner.start(peer="ecu_a", scenario="smoke.yaml")
                self.assertEqual(ctx.exception.reason, "usage")
                self.assertEqual(len(procs[0].stdin.commands), 1)
                cmd = procs[0].stdin.commands[0]
                self.assertEqual(cmd["peer"], "ecu_a")
                self.assertEqual(cmd["intent"], {"scenario": "smoke.yaml"})


if __name__ == "__main__":
    unittest.main()
