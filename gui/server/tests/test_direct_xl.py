"""Deterministic lifecycle, framing, race, and fault-recovery tests for DirectXlOwner."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
import contextlib
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field
import json
import os
from pathlib import Path
import signal
import sys
import time
from types import SimpleNamespace
from typing import Any

import pytest
from conftest import alive, scaled

from vehicle_sil_gui import process
from vehicle_sil_gui.contracts.errors import ErrorCode, HTTP_ERROR_CODES
from vehicle_sil_gui.direct_xl import (
    ChannelKey,
    DirectXlDiagnosticResult,
    DirectXlOwner,
    DirectXlRow,
    DirectXlSelection,
    DirectXlSnapshot,
    DirectXlStopHandle,
    DirectXlStopResult,
    MAX_SETTLED_HISTORY,
    MAX_STDERR_BYTES,
    MONITOR_UNAVAILABLE_CODE,
    READY_LINE,
    VIRTUAL_BUS_CROSSTALK_CODE,
    build_direct_xl_argv,
    validate_channel_key,
)
from vehicle_sil_gui.refusal import Refused

POSIX = sys.platform != "win32"


def _derive_stop_all_complete(results: tuple[DirectXlStopResult, ...] | list[DirectXlStopResult]) -> bool:
    """Canonical `stop-all` `complete` rule: confirmed termination and resource release across all targets."""
    return all(r.release == "released" for r in results)

# Canonical test selections matching fake XL default channels and distinct hardware/virtual combinations.
SEL_A1 = DirectXlSelection(
    value="virtual:1",
    target="virtual",
    number=1,
    hw_type=100,
    hw_index=0,
    serial=0,
    hw_channel=0,
    selection_basis="basis-a1",
)
SEL_A2 = DirectXlSelection(
    value="virtual:2",
    target="virtual",
    number=2,
    hw_type=100,
    hw_index=0,
    serial=0,
    hw_channel=1,
    selection_basis="basis-a2",
)
SEL_A3 = DirectXlSelection(
    value="virtual:3",
    target="virtual",
    number=3,
    hw_type=100,
    hw_index=0,
    serial=0,
    hw_channel=2,
    selection_basis="basis-a3",
)
SEL_B1 = DirectXlSelection(
    value="virtual:4",
    target="virtual",
    number=4,
    hw_type=100,
    hw_index=1,
    serial=0,
    hw_channel=0,
    selection_basis="basis-b1",
)
SEL_P1 = DirectXlSelection(
    value="physical:1",
    target="physical",
    number=1,
    hw_type=200,
    hw_index=0,
    serial=12345,
    hw_channel=0,
    selection_basis="basis-p1",
)
SEL_P2 = DirectXlSelection(
    value="physical:2",
    target="physical",
    number=2,
    hw_type=200,
    hw_index=0,
    serial=12345,
    hw_channel=1,
    selection_basis="basis-p2",
)
SEL_Q1 = DirectXlSelection(
    value="physical:3",
    target="physical",
    number=3,
    hw_type=200,
    hw_index=1,
    serial=67890,
    hw_channel=0,
    selection_basis="basis-q1",
)

ROW_DIAG = DirectXlRow(peer="Diag", origin="vehicle")
ROW_OTHER = DirectXlRow(peer="OtherDiag", origin="vehicle")


class ManualClock:
    """Deterministic monotonic clock controllable by tests."""

    def __init__(self, initial: float = 1000.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, delta: float) -> float:
        self.now += delta
        return self.now


class SilBridgeReservationStub:
    """In-test stand-in for external SIL bridge batch channel reservation."""

    def __init__(self) -> None:
        self.reserved: set[ChannelKey] = set()
        self.owner: DirectXlOwner | None = None

    def bind(self, owner: DirectXlOwner) -> None:
        self.owner = owner

    def active_channels(self) -> set[ChannelKey]:
        return set(self.reserved)

    def try_reserve_batch(self, keys: list[ChannelKey] | tuple[ChannelKey, ...]) -> bool:
        """All-or-nothing batch reservation: reserves 0 channels if any entry conflicts with direct XL or SIL."""
        validated = [validate_channel_key(k) for k in keys]
        assert self.owner is not None
        if not self.owner.can_reserve_channels(validated):
            return False
        if any(k in self.reserved for k in validated):
            return False
        self.reserved.update(validated)
        return True

    def release_all(self) -> None:
        self.reserved.clear()


_MOCK_CHILD_SOURCE = """\
import json
import os
import signal
import socket
import subprocess
import sys
import threading

port = int(sys.argv[1])
orig_argv = sys.argv[2:]

sock = socket.create_connection(("127.0.0.1", port), timeout=15.0)
sock_lock = threading.Lock()
cmd_lock = threading.Lock()


def send_msg(payload):
    raw = (json.dumps(payload) + "\\n").encode("utf-8")
    with sock_lock:
        try:
            sock.sendall(raw)
        except OSError:
            pass


def _shutdown_sock():
    with sock_lock:
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def _finish_stop_event(event_name, mode_pair):
    acquired = cmd_lock.acquire(timeout=1.0)
    try:
        mode = mode_pair[0]
        code = int(mode_pair[1])
        send_msg({"event": event_name, "mode": mode})
        if mode == "exit":
            _shutdown_sock()
            os._exit(code)
        elif mode == "signal":
            _shutdown_sock()
            _crash_with_signal(code)
    finally:
        if acquired:
            cmd_lock.release()


sigterm_mode = ["exit", 0]
stdin_eof_mode = ["exit", 0]


def _prepare_crash_signal(sig_num):
    try:
        import resource

        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    except Exception:
        pass
    try:
        signal.signal(sig_num, signal.SIG_DFL)
    except Exception:
        pass


def _crash_with_signal(sig_num):
    _prepare_crash_signal(sig_num)
    os.kill(os.getpid(), sig_num)


if sys.platform != "win32" and hasattr(signal, "SIGTERM"):
    _sig_r, _sig_w = os.pipe()
    os.set_blocking(_sig_w, False)
    _usr1_num = int(getattr(signal, "SIGUSR1", -1))
    _term_num = int(signal.SIGTERM)

    def _sigterm_worker():
        while True:
            try:
                raw_sigs = os.read(_sig_r, 32)
            except OSError:
                break
            if not raw_sigs:
                break
            if _usr1_num in raw_sigs:
                _shutdown_sock()
                os._exit(1)
            if _term_num in raw_sigs:
                _finish_stop_event("sigterm", sigterm_mode)

    threading.Thread(target=_sigterm_worker, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: None)
    if _usr1_num > 0:
        signal.signal(signal.SIGUSR1, lambda *_: None)
    signal.set_wakeup_fd(_sig_w, warn_on_full_buffer=False)
elif hasattr(signal, "SIGBREAK"):
    import queue as _q

    _break_q = _q.SimpleQueue()

    def _sigbreak_worker():
        while _break_q.get():
            _finish_stop_event("sigterm", sigterm_mode)

    threading.Thread(target=_sigbreak_worker, daemon=True).start()
    signal.signal(signal.SIGBREAK, lambda *_: _break_q.put(1))

if "--stop-on-stdin-eof" in orig_argv:
    def _watch_stdin():
        try:
            while sys.stdin.buffer.read(64):
                pass
        except OSError:
            pass
        _finish_stop_event("stdin_eof", stdin_eof_mode)

    threading.Thread(target=_watch_stdin, daemon=True).start()

send_msg({"event": "armed", "pid": os.getpid(), "argv": orig_argv})

reader = sock.makefile("r", encoding="utf-8")
for raw_line in reader:
    line = raw_line.strip()
    if not line:
        continue
    cmd = json.loads(line)
    op = cmd["op"]
    req_id = cmd.get("id")
    if op == "repeat_fd":
        fd = int(cmd["fd"])
        unit = bytes.fromhex(cmd["unit_hex"])
        count = int(cmd["count"])
        suffix = bytes.fromhex(cmd.get("suffix_hex", ""))
        payload = unit * count + suffix
        view = memoryview(payload)
        total = 0
        while total < len(view):
            total += os.write(fd, view[total:])
        with cmd_lock:
            send_msg({"ack": req_id, "written": total})
        continue
    with cmd_lock:
        if op == "set_sigterm":
            sigterm_mode[0] = cmd["mode"]
            sigterm_mode[1] = int(cmd.get("code", 0))
            if sigterm_mode[0] == "signal":
                _prepare_crash_signal(sigterm_mode[1])
            send_msg({"ack": req_id})
        elif op == "set_stdin_eof":
            stdin_eof_mode[0] = cmd["mode"]
            stdin_eof_mode[1] = int(cmd.get("code", 0))
            if stdin_eof_mode[0] == "signal":
                _prepare_crash_signal(stdin_eof_mode[1])
            send_msg({"ack": req_id})
        elif op == "write_fd":
            fd = int(cmd["fd"])
            data = bytes.fromhex(cmd["hex"])
            view = memoryview(data)
            total = 0
            while total < len(view):
                total += os.write(fd, view[total:])
            send_msg({"ack": req_id, "written": total})
        elif op == "close_fd":
            os.close(int(cmd["fd"]))
            send_msg({"ack": req_id})
        elif op == "spawn_pipe_holder":
            code = (
                "import os, sys, time\\n"
                "delay = float(sys.argv[1])\\n"
                "msg = bytes.fromhex(sys.argv[2])\\n"
                "time.sleep(delay)\\n"
                "if msg:\\n"
                "    try:\\n"
                "        os.write(1, msg)\\n"
                "    except OSError:\\n"
                "        pass\\n"
                "time.sleep(60.0)\\n"
            )
            p = subprocess.Popen(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    code,
                    str(cmd.get("write_after_s", 0.0)),
                    cmd.get("late_stdout_hex", ""),
                ],
                stdin=subprocess.DEVNULL,
                close_fds=False,
                start_new_session=(os.name != "nt"),
            )
            send_msg({"ack": req_id, "holder_pid": p.pid})
        elif op == "exit":
            code = int(cmd.get("code", 0))
            send_msg({"ack": req_id})
            _shutdown_sock()
            os._exit(code)
"""


@dataclass
class ControlledChild:
    """Handle to one real OS mock child connected over the loopback control socket."""

    pid: int
    argv: list[str]
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    sigterm_event: asyncio.Event = field(default_factory=asyncio.Event)
    stdin_eof_event: asyncio.Event = field(default_factory=asyncio.Event)
    closed_event: asyncio.Event = field(default_factory=asyncio.Event)
    _pending_acks: dict[int, asyncio.Future[dict[str, Any]]] = field(default_factory=dict)
    _next_id: int = 0
    _pump_task: asyncio.Task[None] | None = None

    def start_pump(self) -> None:
        self._pump_task = asyncio.create_task(self._pump())

    async def _pump(self) -> None:
        try:
            while raw := await self.reader.readline():
                msg = json.loads(raw.decode("utf-8"))
                ev = msg.get("event")
                if ev == "sigterm":
                    self.sigterm_event.set()
                elif ev == "stdin_eof":
                    self.stdin_eof_event.set()
                elif "ack" in msg:
                    fut = self._pending_acks.pop(msg["ack"], None)
                    if fut is not None and not fut.done():
                        fut.set_result(msg)
        except (OSError, ValueError, asyncio.CancelledError):
            pass
        finally:
            self.closed_event.set()
            for fut in self._pending_acks.values():
                if not fut.done():
                    fut.set_exception(ConnectionError("mock child control connection closed"))
            self._pending_acks.clear()

    async def command(self, op: str, **fields: Any) -> dict[str, Any]:
        self._next_id += 1
        req_id = self._next_id
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending_acks[req_id] = fut
        payload = (json.dumps({"op": op, "id": req_id, **fields}) + "\n").encode("utf-8")
        self.writer.write(payload)
        await self.writer.drain()
        return await asyncio.wait_for(fut, timeout=scaled(10.0))

    async def write_stdout(self, data: bytes) -> None:
        await self.command("write_fd", fd=1, hex=data.hex())

    async def write_stderr(self, data: bytes) -> None:
        await self.command("write_fd", fd=2, hex=data.hex())

    async def repeat_stdout(self, unit: bytes, count: int, suffix: bytes = b"") -> None:
        await self.command("repeat_fd", fd=1, unit_hex=unit.hex(), count=count, suffix_hex=suffix.hex())

    async def repeat_stderr(self, unit: bytes, count: int, suffix: bytes = b"") -> None:
        await self.command("repeat_fd", fd=2, unit_hex=unit.hex(), count=count, suffix_hex=suffix.hex())

    async def close_stdout(self) -> None:
        await self.command("close_fd", fd=1)

    async def ignore_sigterm(self) -> None:
        await self.command("set_sigterm", mode="ignore")

    async def spawn_pipe_holder(self, *, write_after_s: float = 0.0, late_stdout: bytes = b"") -> int:
        ack = await self.command(
            "spawn_pipe_holder",
            write_after_s=write_after_s,
            late_stdout_hex=late_stdout.hex(),
        )
        return int(ack["holder_pid"])

    async def exit_now(self, code: int = 0) -> None:
        try:
            await self.command("exit", code=code)
        except ConnectionError:
            pass

    async def close_control(self) -> None:
        if self._pump_task is not None and not self._pump_task.done():
            self._pump_task.cancel()
            await asyncio.gather(self._pump_task, return_exceptions=True)
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except OSError:
            pass


class MockChildHarness:
    """Loopback control server + spawner hook launching real OS mock child processes via `process.start`."""

    def __init__(self, script_path: Path, port: int, server: asyncio.Server) -> None:
        self.script_path = script_path
        self.port = port
        self._server = server
        self._armed_queue: asyncio.Queue[ControlledChild] = asyncio.Queue()
        self.children: list[ControlledChild] = []
        self.spawned_procs: list[asyncio.subprocess.Process] = []
        self.recorded_calls: list[tuple[list[str], bool, bool]] = []
        self.detached_pids: list[int] = []
        self.before_spawn_hook: Callable[[], AsyncIterator[None]] | None = None
        self.after_spawn_hook: Callable[[asyncio.subprocess.Process, ControlledChild], AsyncIterator[None]] | None = None
        self.wrap_proc_hook: Callable[[asyncio.subprocess.Process], None] | None = None

    async def spawner(
        self,
        argv: list[str],
        cwd: str | os.PathLike[str] | None,
        stdin: bool,
        no_window: bool,
    ) -> asyncio.subprocess.Process:
        self.recorded_calls.append((list(argv), stdin, no_window))
        if self.before_spawn_hook is not None:
            async with self.before_spawn_hook():
                pass
        full_argv = [sys.executable, "-S", str(self.script_path), str(self.port), *argv]
        proc = await process.start(full_argv, cwd, stdin=stdin, no_window=no_window)
        if self.wrap_proc_hook is not None:
            self.wrap_proc_hook(proc)
        self.spawned_procs.append(proc)
        if self.after_spawn_hook is not None:
            child = await self.next_child()
            async with self.after_spawn_hook(proc, child):
                pass
        return proc

    async def next_child(self) -> ControlledChild:
        return await asyncio.wait_for(self._armed_queue.get(), timeout=scaled(10.0))

    async def _on_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        raw = await asyncio.wait_for(reader.readline(), timeout=scaled(10.0))
        hello = json.loads(raw.decode("utf-8"))
        assert hello["event"] == "armed"
        child = ControlledChild(
            pid=int(hello["pid"]),
            argv=list(hello["argv"]),
            reader=reader,
            writer=writer,
        )
        child.start_pump()
        self.children.append(child)
        self._armed_queue.put_nowait(child)

    async def close(self) -> None:
        for pid in self.detached_pids:
            try:
                os.kill(pid, signal.SIGKILL if hasattr(signal, "SIGKILL") else signal.SIGTERM)
            except OSError:
                pass
        for proc in self.spawned_procs:
            if not process.has_exited(proc):
                process.kill_tree(proc)
                await process.wait_bounded(proc, 2.0)
            process.close_pipes(proc)
        for child in self.children:
            await child.close_control()
        self._server.close()
        await self._server.wait_closed()


@asynccontextmanager
async def mock_child_harness(tmp_path: Path) -> AsyncIterator[MockChildHarness]:
    """Writes the mock child script atomically and binds a `127.0.0.1:0` control server."""
    script_path = tmp_path / "mock_direct_xl_child.py"
    tmp_script = tmp_path / "mock_direct_xl_child.py.tmp"
    with open(tmp_script, "w", encoding="utf-8") as fh:
        fh.write(_MOCK_CHILD_SOURCE)
        fh.flush()
    os.replace(tmp_script, script_path)

    holder: list[MockChildHarness] = []

    async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await holder[0]._on_client(reader, writer)

    server = await asyncio.start_server(handle_client, host="127.0.0.1", port=0)
    sockets = server.sockets
    assert sockets
    port = int(sockets[0].getsockname()[1])
    harness = MockChildHarness(script_path=script_path, port=port, server=server)
    holder.append(harness)
    try:
        yield harness
    finally:
        await harness.close()


async def _verify_clean_recovery(
    owner: DirectXlOwner,
    harness: MockChildHarness,
    *,
    row: DirectXlRow = ROW_DIAG,
    selection: DirectXlSelection = SEL_A1,
    executable: str = "/opt/bin/vehicle_sil_diagnostic_xl",
) -> None:
    """Follows one step beyond any rejection/fault transition to prove legitimate recovery succeeds."""
    accepted = owner.start(row, executable, selection)
    child = await harness.next_child()
    await child.write_stdout(b"vector-xl-ready\n")
    assert await accepted.wait_ready(timeout_s=scaled(5.0)) is True
    snap = owner.snapshot(accepted.target)
    assert snap is not None and snap.state == "running" and snap.ready is True
    res = await owner.stop(accepted.target, timeout_s=scaled(5.0))
    assert res.request == "sent" and res.release == "released"
    assert res.exit_code == 0
    assert owner.snapshot(accepted.target) is None
    assert selection.channel_key not in owner.reserved_channels()


# ---------------------------------------------------------------- 1. Validation, Ownership, Conflict Matrix & Races


def test_selection_row_argv_and_owner_input_validation() -> None:
    # Fixed argv construction without arbitrary user flags.
    assert build_direct_xl_argv("/opt/vehicle_sil_diagnostic_xl", SEL_A2, use_stdin_eof_stop=False) == [
        "/opt/vehicle_sil_diagnostic_xl",
        "--xl-target",
        "virtual",
        "--xl-channel",
        "2",
        "--expect-xl",
        "100,0,0,1",
    ]
    assert build_direct_xl_argv("/opt/vehicle_sil_diagnostic_xl.exe", SEL_P1, use_stdin_eof_stop=True) == [
        "/opt/vehicle_sil_diagnostic_xl.exe",
        "--xl-target",
        "physical",
        "--xl-channel",
        "1",
        "--expect-xl",
        "200,0,12345,0",
        "--stop-on-stdin-eof",
    ]

    # Boundary u32 values (0 and 2**32 - 1) and channel 1..64 succeed.
    max_sel = DirectXlSelection(
        value="physical:64",
        target="physical",
        number=64,
        hw_type=(1 << 32) - 1,
        hw_index=0,
        serial=0,
        hw_channel=(1 << 32) - 1,
        selection_basis="basis-max",
    )
    assert validate_channel_key(max_sel.channel_key) == ("physical", (1 << 32) - 1, 0, 0, (1 << 32) - 1)
    assert max_sel.virtual_bus_key is None
    assert SEL_A1.virtual_bus_key == (100, 0)

    # Reject bools, negatives, >= 2**32, bad numbers, bad target, control chars.
    bad_selections: list[dict[str, Any]] = [
        {"target": "can"},
        {"number": 0},
        {"number": 65},
        {"number": True},
        {"hw_type": True},
        {"hw_index": False},
        {"serial": -1},
        {"serial": 1 << 32},
        {"hw_channel": 1.5},
        {"value": ""},
        {"value": "virtual:1\n"},
        {"value": "virtual:\ud800"},
        {"selection_basis": "   "},
        {"selection_basis": "basis\x00"},
        {"selection_basis": "basis-\udfff"},
    ]
    base_kwargs = {
        "value": "virtual:1",
        "target": "virtual",
        "number": 1,
        "hw_type": 100,
        "hw_index": 0,
        "serial": 0,
        "hw_channel": 0,
        "selection_basis": "basis",
    }
    for patch in bad_selections:
        with pytest.raises(Refused) as exc_info:
            DirectXlSelection(**{**base_kwargs, **patch})  # type: ignore[arg-type]
        assert exc_info.value.status == 400 and exc_info.value.code == "invalid-selection"

    for bad_row in (
        {"peer": "", "origin": "vehicle"},
        {"peer": "Diag\r", "origin": "vehicle"},
        {"peer": "Diag\ud800", "origin": "vehicle"},
        {"peer": "Diag", "origin": " "},
        {"peer": "Diag", "origin": "origin-\udfff"},
        {"peer": "Diag", "origin": "vehicle", "definition_version": "\x7f"},
        {"peer": "Diag", "origin": "vehicle", "definition_version": "v1-\ud83d"},
    ):
        with pytest.raises(Refused) as exc_info:
            DirectXlRow(**bad_row)
        assert exc_info.value.status == 400 and exc_info.value.code == "invalid-row"

    for bad_exe in ("", "   ", "/opt/diag\nxl", "/opt/diag-\ud800", 123):
        with pytest.raises(Refused) as exc_info:
            build_direct_xl_argv(bad_exe, SEL_A1, use_stdin_eof_stop=False)  # type: ignore[arg-type]
        assert exc_info.value.status == 400 and exc_info.value.code == "invalid-executable"

    for bad_inst in ("", "G1-\ud800"):
        with pytest.raises(Refused) as exc_info:
            DirectXlOwner(instance=bad_inst, participant_start_timeout_ms=1000)
        assert exc_info.value.code == "invalid-instance"

    for bad_ms in (0, -5, True):
        with pytest.raises(Refused) as exc_info:
            DirectXlOwner(instance="G1", participant_start_timeout_ms=bad_ms)  # type: ignore[arg-type]
        assert exc_info.value.code == "invalid-timeout"


def test_row_and_channel_exclusivity_same_name_distinct_origins_and_conflict_matrix(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            sil = SilBridgeReservationStub()
            changes = 0

            def on_change() -> None:
                nonlocal changes
                changes += 1

            owner = DirectXlOwner(
                instance="G1",
                sil_reserved_channels=sil.active_channels,
                spawner=harness.spawner,
                on_state_changed=on_change,
                use_stdin_eof_stop=False,
            )
            sil.bind(owner)
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. Concurrent Start on the exact same row (origin, peer) -> 1st gets D1, 2nd rejected synchronously
            #    before any await, with 0 extra children spawned and no target sequence number wasted.
            d1 = owner.start(ROW_DIAG, exe, SEL_A1)
            assert d1.target == "D1"
            with pytest.raises(Refused) as dup_row:
                owner.start(ROW_DIAG, exe, SEL_B1)
            assert dup_row.value.status == 409 and dup_row.value.code == "row-already-active"

            # 2. Distinct row targeting the same 5-tuple channel key EVEN WITH DIFFERENT `number` & `value` -> rejected.
            reindexed_a1 = DirectXlSelection(
                value="xl:virtual:9",
                target="virtual",
                number=9,
                hw_type=100,
                hw_index=0,
                serial=0,
                hw_channel=0,
                selection_basis="reindexed-basis",
            )
            with pytest.raises(Refused) as dup_ch:
                owner.start(ROW_OTHER, exe, reindexed_a1)
            assert dup_ch.value.status == 409 and dup_ch.value.code == "channel-in-use"
            assert dup_ch.value.detail is not None and dup_ch.value.detail["owner"] == "direct"

            c1 = await harness.next_child()
            assert len(harness.recorded_calls) == 1
            await c1.write_stdout(b"vector-xl-ready\n")
            assert await d1.wait_ready(timeout_s=scaled(5.0)) is True
            assert d1.snapshot().virtual_bus_crosstalk is False
            assert d1.snapshot().notices == ()

            # 3. Same display `peer` name ("Diag") from a distinct opaque origin token ("external:diag-row-1") on a
            #    distinct virtual device (`B1`, hw_index=1) -> allowed with 0 crosstalk warnings!
            row_external_same_name = DirectXlRow(peer="Diag", origin="external:diag-row-1")
            d2 = owner.start(row_external_same_name, exe, SEL_B1)
            assert d2.target == "D2"
            c2 = await harness.next_child()
            await c2.write_stdout(b"vector-xl-ready\n")
            assert await d2.wait_ready(timeout_s=scaled(5.0)) is True
            assert d1.snapshot().virtual_bus_crosstalk is False
            assert d2.snapshot().virtual_bus_crosstalk is False

            # 4. `virtual:1` (`A1`) vs `physical:1` (`P1`), distinct `hw_channel` on same physical device (`P2`),
            #    and distinct physical device (`Q1`) -> all allowed concurrently with 0 crosstalk warnings!
            d3 = owner.start(DirectXlRow(peer="Phys1", origin="vehicle"), exe, SEL_P1)
            d4 = owner.start(DirectXlRow(peer="Phys2", origin="vehicle"), exe, SEL_P2)
            d5 = owner.start(DirectXlRow(peer="PhysQ1", origin="vehicle"), exe, SEL_Q1)
            phys_children = [await harness.next_child() for _ in range(3)]
            for ch in phys_children:
                await ch.write_stdout(b"vector-xl-ready\n")
            for d_handle in (d3, d4, d5):
                assert await d_handle.wait_ready(timeout_s=scaled(5.0)) is True
                assert d_handle.snapshot().virtual_bus_crosstalk is False
                assert d_handle.snapshot().notices == ()

            # Duplicate physical channel `P1` from another row is rejected.
            with pytest.raises(Refused) as dup_phys:
                owner.start(DirectXlRow(peer="PhysDup", origin="vehicle"), exe, SEL_P1)
            assert dup_phys.value.status == 409 and dup_phys.value.code == "channel-in-use"

            # 5. Direct `A1` + Direct `A2` on the SAME virtual `(hw_type, hw_index) == (100, 0)`:
            #    allowed, dynamically sets `virtual_bus_crosstalk=True` on BOTH `A1` and `A2` (not on `B1`/`P1`/`P2`),
            #    and clears immediately on `A1` when `A2` stops!
            d6 = owner.start(ROW_OTHER, exe, SEL_A2)
            c6 = await harness.next_child()
            # Crosstalk is derived immediately upon co-ownership on the virtual bus (no one-sided window).
            assert d1.snapshot().virtual_bus_crosstalk is True
            assert d6.snapshot().virtual_bus_crosstalk is True
            assert [n.code for n in d1.snapshot().notices] == [VIRTUAL_BUS_CROSSTALK_CODE]
            assert [n.code for n in d6.snapshot().notices] == [VIRTUAL_BUS_CROSSTALK_CODE]
            assert d2.snapshot().virtual_bus_crosstalk is False
            assert d3.snapshot().virtual_bus_crosstalk is False

            await c6.write_stdout(b"vector-xl-ready\n")
            assert await d6.wait_ready(timeout_s=scaled(5.0)) is True
            assert d1.snapshot().virtual_bus_crosstalk is True
            assert d6.snapshot().virtual_bus_crosstalk is True

            # Stop `A2` -> `A1` stays running and its crosstalk notice clears immediately.
            stop_a2 = await owner.stop(d6.target, timeout_s=scaled(5.0))
            assert stop_a2.release == "released"
            assert d1.snapshot().state == "running"
            assert d1.snapshot().virtual_bus_crosstalk is False
            assert d1.snapshot().notices == ()

            # Also verify crosstalk clears if the second direct instance on `(100, 0)` fails startup (exit 3).
            d7 = owner.start(ROW_OTHER, exe, SEL_A2)
            c7 = await harness.next_child()
            assert d1.snapshot().virtual_bus_crosstalk is True
            await c7.write_stderr(b"error: channel setup failed\n")
            await c7.exit_now(3)
            closed7 = await d7.wait_closed(timeout_s=scaled(5.0))
            assert closed7.terminal_reason == "setup-failed"
            assert d1.snapshot().virtual_bus_crosstalk is False
            assert d1.snapshot().notices == ()

            # Clean up remaining active instances via `stop_all`.
            results = await owner.stop_all(timeout_s=scaled(5.0))
            assert len(results) == 5
            assert all(r.release == "released" for r in results)
            assert owner.targets() == ()
            assert owner.reserved_channels() == frozenset()

            # 6. SIL bridge `A1` + Direct `A2` in BOTH orders -> allowed with 0 warnings!
            # Order A: SIL bridge holds `A1` first -> Direct `A1` rejected, Direct `A2` allowed with 0 notices.
            assert sil.try_reserve_batch([SEL_A1.channel_key]) is True
            with pytest.raises(Refused) as sil_conflict:
                owner.start(ROW_DIAG, exe, SEL_A1)
            assert sil_conflict.value.status == 409 and sil_conflict.value.code == "channel-in-use"
            assert sil_conflict.value.detail is not None and sil_conflict.value.detail["owner"] == "sil"

            da2 = owner.start(ROW_DIAG, exe, SEL_A2)
            ca2 = await harness.next_child()
            await ca2.write_stdout(b"vector-xl-ready\n")
            assert await da2.wait_ready(timeout_s=scaled(5.0)) is True
            assert da2.snapshot().virtual_bus_crosstalk is False
            assert da2.snapshot().notices == ()
            # Adding a second direct instance `A3` alongside SIL `A1` + Direct `A2` activates crosstalk on `A2` & `A3`.
            da3 = owner.start(ROW_OTHER, exe, SEL_A3)
            ca3 = await harness.next_child()
            await ca3.write_stdout(b"vector-xl-ready\n")
            assert await da3.wait_ready(timeout_s=scaled(5.0)) is True
            assert da2.snapshot().virtual_bus_crosstalk is True
            assert da3.snapshot().virtual_bus_crosstalk is True
            await owner.stop(da3.target, timeout_s=scaled(5.0))
            assert da2.snapshot().virtual_bus_crosstalk is False
            await owner.stop(da2.target, timeout_s=scaled(5.0))
            sil.release_all()

            # Order B: Direct `A2` starts first -> SIL bridge reserves `A1` -> allowed with 0 notices on `A2`.
            da2_first = owner.start(ROW_DIAG, exe, SEL_A2)
            ca2_first = await harness.next_child()
            await ca2_first.write_stdout(b"vector-xl-ready\n")
            assert await da2_first.wait_ready(timeout_s=scaled(5.0)) is True
            assert sil.try_reserve_batch([SEL_A1.channel_key]) is True
            assert da2_first.snapshot().virtual_bus_crosstalk is False
            assert da2_first.snapshot().notices == ()
            await owner.stop(da2_first.target, timeout_s=scaled(5.0))
            sil.release_all()
            assert changes > 0

    asyncio.run(scenario())


def test_direct_vs_batch_sil_both_orders_zero_partial_reservations_across_all_states(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            sil = SilBridgeReservationStub()
            owner = DirectXlOwner(
                instance="G1",
                sil_reserved_channels=sil.active_channels,
                spawner=harness.spawner,
                use_stdin_eof_stop=False,
            )
            sil.bind(owner)
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            batch_ba = [SEL_B1.channel_key, SEL_A1.channel_key]
            batch_ab = [SEL_A1.channel_key, SEL_B1.channel_key]

            # Order 1: Batch SIL `{B1, A1}` reserves first -> Direct `A1` and Direct `B1` both rejected (0 spawns),
            #          Direct `A2` succeeds, and once SIL releases, Direct `A1` succeeds.
            assert sil.try_reserve_batch(batch_ba) is True
            assert sil.reserved == {SEL_B1.channel_key, SEL_A1.channel_key}
            for blocked_sel in (SEL_A1, SEL_B1):
                with pytest.raises(Refused) as exc_info:
                    owner.start(ROW_DIAG, exe, blocked_sel)
                assert exc_info.value.status == 409 and exc_info.value.code == "channel-in-use"
                assert exc_info.value.detail is not None and exc_info.value.detail["owner"] == "sil"
            assert len(harness.recorded_calls) == 0
            sil.release_all()

            # Order 2: Direct `A1` reserves first -> Batch SIL `{B1, A1}` and `{A1, B1}` MUST reject the whole batch
            #          with 0 partial reservations across starting, running, stopping, AND unreleased states!
            spawn_entered = asyncio.Event()
            spawn_release = asyncio.Event()

            @asynccontextmanager
            async def gate_spawn() -> AsyncIterator[None]:
                spawn_entered.set()
                await spawn_release.wait()
                yield

            harness.before_spawn_hook = gate_spawn
            real_kill_bounded = process.kill_tree_bounded
            block_force_kill = True

            async def injected_kill_bounded(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                if block_force_kill:
                    return False
                return await real_kill_bounded(proc_obj, timeout_s=timeout_s)

            monkeypatch.setattr(process, "kill_tree_bounded", injected_kill_bounded)

            # State A: `starting` (pre-await & mid-spawn before child process even exists)
            d1 = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.05, kill_wait_s=0.05)
            assert d1.snapshot().state == "starting"
            for perm in (batch_ba, batch_ab):
                assert owner.conflicting_channels(perm) == (SEL_A1.channel_key,)
                assert sil.try_reserve_batch(perm) is False
                assert sil.reserved == set()

            await asyncio.wait_for(spawn_entered.wait(), timeout=scaled(5.0))
            assert d1.snapshot().state == "starting"
            for perm in (batch_ba, batch_ab):
                assert sil.try_reserve_batch(perm) is False
                assert sil.reserved == set()

            harness.before_spawn_hook = None
            spawn_release.set()
            c1 = await harness.next_child()
            await c1.ignore_sigterm()

            # State B: `running` (post-ready)
            await c1.write_stdout(b"vector-xl-ready\n")
            assert await d1.wait_ready(timeout_s=scaled(5.0)) is True
            assert d1.snapshot().state == "running"
            for perm in (batch_ba, batch_ab):
                assert sil.try_reserve_batch(perm) is False
                assert sil.reserved == set()

            # Non-conflicting SIL batch `{B1, P1}` succeeds without touching `A1`!
            assert sil.try_reserve_batch([SEL_B1.channel_key, SEL_P1.channel_key]) is True
            sil.release_all()

            # State C: `stopping` (cooperative stop sent, child ignores SIGTERM during grace window)
            assert owner.request_stop(d1.target) is True
            await asyncio.wait_for(c1.sigterm_event.wait(), timeout=scaled(5.0))
            assert d1.snapshot().state in ("stopping", "unreleased")
            for perm in (batch_ba, batch_ab):
                assert sil.try_reserve_batch(perm) is False
                assert sil.reserved == set()

            # State D: `unreleased` (force-kill failed while child remains alive)
            stop_snap = await owner.observe(d1.target, timeout_s=0.15)
            assert stop_snap.release in ("remaining", "unknown")
            # Wait for escalation attempt to settle into `unreleased` if not already there.
            unreleased_res = await owner.stop(d1.target, timeout_s=scaled(2.0))
            assert unreleased_res.release == "remaining"
            assert d1.snapshot().state == "unreleased"
            for perm in (batch_ba, batch_ab):
                assert sil.try_reserve_batch(perm) is False
                assert sil.reserved == set()

            # Late child exit reaps and releases reservation -> Batch SIL `{B1, A1}` now succeeds, and once SIL
            # releases, Direct `A1` starts cleanly again!
            block_force_kill = False
            await c1.exit_now(0)
            await d1.wait_closed(timeout_s=scaled(5.0))
            assert sil.try_reserve_batch(batch_ba) is True
            assert sil.reserved == {SEL_B1.channel_key, SEL_A1.channel_key}
            sil.release_all()

            await _verify_clean_recovery(owner, harness)

    asyncio.run(scenario())


def test_stop_races_prespawn_midspawn_pre_post_ready_stale_target_shield_and_deadlines(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            clock = ManualClock(1000.0)
            owner = DirectXlOwner(
                instance="G1",
                spawner=harness.spawner,
                clock=clock,
                use_stdin_eof_stop=False,
            )
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. Pre-spawn Stop (synchronous stop before supervisor task runs): 0 children spawned, not-sent/released.
            #    Verify both direct `await owner.stop(...)` and two-step `request_stop(...)` + `await observe(...)`,
            #    plus pre-spawn target retired by `stop_all()`.
            d1 = owner.start(ROW_DIAG, exe, SEL_A1)
            res1 = await owner.stop(d1.target, timeout_s=scaled(5.0), reason="cancel-before-spawn")
            assert res1.target == "D1"
            assert res1.request == "not-sent"
            assert res1.release == "released"
            assert res1.reason == "never-spawned"
            assert len(harness.recorded_calls) == 0
            assert owner.reserved_channels() == frozenset()

            d1_two_step = owner.start(ROW_DIAG, exe, SEL_A1)
            assert owner.request_stop(d1_two_step.target, reason="cancel-two-step") is True
            obs1 = await owner.observe(d1_two_step.target, timeout_s=scaled(5.0))
            assert obs1.target == "D2"
            assert obs1.request == "not-sent"
            assert obs1.release == "released"
            assert obs1.reason == "never-spawned"
            assert len(harness.recorded_calls) == 0

            d1_batch = owner.start(ROW_DIAG, exe, SEL_A1)
            batch_pre = await owner.stop_all(timeout_s=scaled(5.0))
            assert len(batch_pre) == 1
            assert batch_pre[0].target == d1_batch.target
            assert batch_pre[0].request == "not-sent"
            assert batch_pre[0].release == "released"
            assert batch_pre[0].reason == "never-spawned"
            assert len(harness.recorded_calls) == 0

            # 2. Mid-spawn Stop + observer timeout + observer cancellation shielding:
            #    - While `spawner` is awaiting OS process creation, observer timeout yields frozen `unknown`/`unknown`
            #      (`spawn-pending`) and holds reservation.
            #    - Cancelling an `observe()` / `wait_closed()` waiter NEVER cancels the supervisor task.
            #    - Releasing the spawn gate delivers cooperative stop to the late child, reaps it, preserves the
            #      earlier frozen `unknown` result, and unlocks fresh Start on the same row & channel!
            spawn_entered = asyncio.Event()
            spawn_release = asyncio.Event()
            mid_children: list[ControlledChild] = []

            @asynccontextmanager
            async def mid_spawn_gate(
                _proc: asyncio.subprocess.Process,
                child_obj: ControlledChild,
            ) -> AsyncIterator[None]:
                mid_children.append(child_obj)
                spawn_entered.set()
                await spawn_release.wait()
                yield

            harness.after_spawn_hook = mid_spawn_gate
            d2 = owner.start(ROW_DIAG, exe, SEL_A1)
            await asyncio.wait_for(spawn_entered.wait(), timeout=scaled(5.0))
            c2 = mid_children[0]
            if POSIX:
                assert alive(c2.pid)

            obs_task = asyncio.create_task(owner.observe(d2.target))
            closed_waiter = asyncio.create_task(d2.wait_closed())
            await asyncio.sleep(0)
            obs_task.cancel()
            closed_waiter.cancel()
            for cancelled_waiter in (obs_task, closed_waiter):
                with pytest.raises(asyncio.CancelledError):
                    await cancelled_waiter
            assert d2._record.task is not None and not d2._record.task.cancelled()

            mid_timeout_res = await owner.stop(d2.target, timeout_s=0.01, reason="stop-mid-spawn")
            assert mid_timeout_res.request == "unknown"
            assert mid_timeout_res.release == "unknown"
            assert mid_timeout_res.reason == "spawn-pending"
            assert SEL_A1.channel_key in owner.reserved_channels()
            with pytest.raises(Refused) as busy_mid:
                owner.start(ROW_OTHER, exe, SEL_A1)
            assert busy_mid.value.status == 409 and busy_mid.value.code == "channel-in-use"

            harness.after_spawn_hook = None
            spawn_release.set()
            await asyncio.wait_for(c2.closed_event.wait(), timeout=scaled(5.0))
            final2 = await d2.wait_closed(timeout_s=scaled(5.0))
            assert final2.released is True
            assert final2.ready is False
            assert final2.terminal_reason == "stopped"
            if POSIX:
                assert not alive(c2.pid)
            # Frozen earlier observer timeout result was NOT mutated by late completion.
            assert mid_timeout_res.request == "unknown" and mid_timeout_res.release == "unknown"
            assert owner.reserved_channels() == frozenset()

            # 3. Stop right BEFORE `ready` (child spawned & armed, no ready line emitted yet) and right AFTER `ready`.
            d3 = owner.start(ROW_DIAG, exe, SEL_A1)
            _c3 = await harness.next_child()
            res3 = await owner.stop(d3.target, timeout_s=scaled(5.0))
            assert res3.request == "sent" and res3.release == "released"
            assert d3.snapshot().ready is False and d3.snapshot().terminal_reason == "stopped"

            d4 = owner.start(ROW_DIAG, exe, SEL_A1)
            c4 = await harness.next_child()
            await c4.write_stdout(b"vector-xl-ready\n")
            assert await d4.wait_ready(timeout_s=scaled(5.0)) is True
            res4 = await owner.stop(d4.target, timeout_s=scaled(5.0))
            assert res4.request == "sent" and res4.release == "released"
            assert d4.snapshot().ready is True and d4.snapshot().terminal_reason == "stopped"

            # 4. Stale earlier `D1..` and unknown `D999` Stop requests NEVER affect live successor on the same row & channel!
            d5 = owner.start(ROW_DIAG, exe, SEL_A1)
            assert d5.target == "D7"
            c5 = await harness.next_child()
            await c5.write_stdout(b"vector-xl-ready\n")
            assert await d5.wait_ready(timeout_s=scaled(5.0)) is True
            for stale_id in ("D1", "D2", "D3", "D4", "D5", "D6"):
                assert owner.request_stop(stale_id) is False
                stale_res = await owner.stop(stale_id, timeout_s=scaled(2.0))
                assert stale_res.matched is False
                assert stale_res.request == "already-ending"
                assert stale_res.release == "released"
                assert stale_res.reason == "already-released"
            unknown_res = await owner.stop("D999", timeout_s=scaled(2.0))
            assert unknown_res.matched is False
            assert unknown_res.request == "not-sent"
            assert unknown_res.release == "released"
            assert unknown_res.reason == "unknown-target"
            assert d5.snapshot().state == "running" and not c5.sigterm_event.is_set()
            assert (await owner.stop(d5.target, timeout_s=scaled(5.0))).release == "released"

            # 5. Startup deadline vs normal `ready` completion race in BOTH orders:
            #    Order A: `ready` arrives right before `start_deadline`, then clock advances past `start_deadline` ->
            #             stays running without spurious `startup-timeout`.
            d6 = owner.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=5.0)
            c6 = await harness.next_child()
            clock.advance(4.999)
            await c6.write_stdout(b"vector-xl-ready\n")
            assert await d6.wait_ready(timeout_s=scaled(5.0)) is True
            clock.advance(10.0)
            await asyncio.sleep(0)
            assert d6.snapshot().state == "running"
            assert (await owner.stop(d6.target, timeout_s=scaled(5.0))).release == "released"

            #    Order B: `start_deadline` expires before `ready` arrives -> `startup-timeout` stops & reaps child.
            d7 = owner.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=0.05)
            _c7 = await harness.next_child()
            clock.advance(0.06)
            assert await d7.wait_ready(timeout_s=scaled(5.0)) is False
            closed7 = await d7.wait_closed(timeout_s=scaled(5.0))
            assert closed7.state == "failed" and closed7.terminal_reason == "startup-timeout"

            # 5b. Stop observer deadline vs normal child exit race in BOTH orders:
            #     Order 1: child exits cleanly before observer `timeout_s` expires -> `released`.
            d_obs1 = owner.start(ROW_DIAG, exe, SEL_A1)
            c_obs1 = await harness.next_child()
            await c_obs1.write_stdout(b"vector-xl-ready\n")
            assert await d_obs1.wait_ready(timeout_s=scaled(5.0)) is True
            res_obs1 = await owner.stop(d_obs1.target, timeout_s=scaled(5.0))
            assert res_obs1.request == "sent" and res_obs1.release == "released"

            #     Order 2: observer `timeout_s` expires before child exits -> returns frozen `release="unknown"`,
            #              holds reservation while child completes teardown, then releases on exit without mutating `res_obs2`.
            d_obs2 = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=10.0)
            c_obs2 = await harness.next_child()
            await c_obs2.ignore_sigterm()
            await c_obs2.write_stdout(b"vector-xl-ready\n")
            assert await d_obs2.wait_ready(timeout_s=scaled(5.0)) is True
            res_obs2 = await owner.stop(d_obs2.target, timeout_s=0.02)
            assert res_obs2.request == "sent"
            assert res_obs2.release == "unknown"
            assert res_obs2.reason == "release-timeout"
            assert SEL_A1.channel_key in owner.reserved_channels()
            await c_obs2.exit_now(0)
            await d_obs2.wait_closed(timeout_s=scaled(5.0))
            assert res_obs2.release == "unknown"  # frozen past result preserved
            assert owner.reserved_channels() == frozenset()

            # 6. `stop_all` gate (pre-gate `E` stopped, in-gate `F` rejected, duplicate `stop_all` rejected) + recovery,
            #    followed by `shutdown` overtaking an active `stop_all` and closing admission permanently.
            de1 = owner.start(ROW_DIAG, exe, SEL_A1)
            ce1 = await harness.next_child()
            await ce1.ignore_sigterm()
            await ce1.write_stdout(b"vector-xl-ready\n")
            assert await de1.wait_ready(timeout_s=scaled(5.0)) is True

            de2 = owner.start(ROW_OTHER, exe, SEL_B1)
            ce2 = await harness.next_child()
            await ce2.write_stdout(b"vector-xl-ready\n")
            assert await de2.wait_ready(timeout_s=scaled(5.0)) is True

            stop_all_task = asyncio.create_task(owner.stop_all(timeout_s=scaled(5.0)))
            await asyncio.wait_for(ce1.sigterm_event.wait(), timeout=scaled(5.0))
            assert owner.is_stop_all_active is True
            with pytest.raises(Refused) as f_refused:
                owner.start(DirectXlRow(peer="LateF", origin="vehicle"), exe, SEL_P1)
            assert f_refused.value.status == 409 and f_refused.value.code == "stopping-all"
            with pytest.raises(Refused) as dup_all:
                await owner.stop_all(timeout_s=scaled(1.0))
            assert dup_all.value.status == 409 and dup_all.value.code == "stop-all-active"

            await ce1.exit_now(0)
            all_results = await stop_all_task
            assert len(all_results) == 2 and all(r.release == "released" for r in all_results)
            assert owner.is_stop_all_active is False

            # Recovery after `stop_all` succeeds; then `shutdown()` overtakes an in-flight `stop_all` on an
            # unresponsive child (shortening grace) and closes admission permanently.
            await _verify_clean_recovery(owner, harness)
            owner_shut = DirectXlOwner(instance="G1-shut", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_last = owner_shut.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=30.0)
            c_last = await harness.next_child()
            await c_last.ignore_sigterm()
            await c_last.write_stdout(b"vector-xl-ready\n")
            assert await d_last.wait_ready(timeout_s=scaled(5.0)) is True
            inflight_stop_all = asyncio.create_task(owner_shut.stop_all(timeout_s=scaled(30.0)))
            await asyncio.wait_for(c_last.sigterm_event.wait(), timeout=scaled(5.0))
            shut_res = await owner_shut.shutdown(timeout_s=scaled(0.5))
            inflight_res = await inflight_stop_all
            assert len(shut_res) == 1 and shut_res[0].release == "released"
            assert len(inflight_res) == 1 and inflight_res[0].release == "released"
            assert owner_shut.is_closing is True
            expected_shutting_down_status = HTTP_ERROR_CODES[ErrorCode.SHUTTING_DOWN]
            assert expected_shutting_down_status == 503
            with pytest.raises(Refused) as closed_refused:
                owner_shut.start(ROW_DIAG, exe, SEL_A1)
            assert closed_refused.value.status == expected_shutting_down_status
            assert closed_refused.value.code == ErrorCode.SHUTTING_DOWN
            with pytest.raises(Refused) as gate_closed_refused:
                with owner_shut.stop_all_gate():
                    pass
            assert gate_closed_refused.value.status == expected_shutting_down_status
            assert gate_closed_refused.value.code == ErrorCode.SHUTTING_DOWN
            with pytest.raises(Refused) as sa_closed_refused:
                await owner_shut.stop_all(timeout_s=scaled(1.0))
            assert sa_closed_refused.value.status == expected_shutting_down_status
            assert sa_closed_refused.value.code == ErrorCode.SHUTTING_DOWN

    asyncio.run(scenario())


# ---------------------------------------------------------------- 2. Exact `vector-xl-ready` Framing


def test_ready_framing_accepts_lf_and_crlf_once_and_rejects_all_malformed_or_late_variants(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            clock = ManualClock(2000.0)
            owner = DirectXlOwner(
                instance="G1",
                spawner=harness.spawner,
                clock=clock,
                use_stdin_eof_stop=False,
            )
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. Accept exact LF and exact CRLF (including split across two writes), at most once per instance.
            for payload_parts in (
                [b"vector-xl-ready\n"],
                [b"vector-xl-ready\r\n", b"vector-xl-ready\r\n"],
                [b"vector-xl-", b"ready\r\n"],
            ):
                d_ok = owner.start(ROW_DIAG, exe, SEL_A1)
                c_ok = await harness.next_child()
                for part in payload_parts:
                    await c_ok.write_stdout(part)
                assert await d_ok.wait_ready(timeout_s=scaled(5.0)) is True
                assert d_ok.snapshot().state == "running"
                res_ok = await owner.stop(d_ok.target, timeout_s=scaled(5.0))
                assert res_ok.release == "released" and res_ok.exit_code == 0

            # 2. Reject EOF without newline EVEN WHILE CHILD CLOSES STDOUT AND STAYS ALIVE!
            stdout_eof_seen = asyncio.Event()

            def track_stdout_eof(proc_obj: asyncio.subprocess.Process) -> None:
                assert proc_obj.stdout is not None
                orig_read = proc_obj.stdout.read

                async def tracked_read(n: int = -1) -> bytes:
                    chunk = await orig_read(n)
                    if not chunk:
                        stdout_eof_seen.set()
                    return chunk

                proc_obj.stdout.read = tracked_read  # type: ignore[method-assign]

            harness.wrap_proc_hook = track_stdout_eof
            d_frag = owner.start(ROW_DIAG, exe, SEL_A1)
            c_frag = await harness.next_child()
            await c_frag.write_stdout(b"vector-xl-ready")
            await c_frag.close_stdout()
            await asyncio.wait_for(stdout_eof_seen.wait(), timeout=scaled(5.0))
            await asyncio.sleep(0)
            assert alive(c_frag.pid) if POSIX else True
            assert d_frag.snapshot().ready is False
            assert d_frag.snapshot().state == "starting"
            res_frag = await owner.stop(d_frag.target, timeout_s=scaled(5.0))
            assert res_frag.release == "released" and d_frag.snapshot().ready is False
            harness.wrap_proc_hook = None
            await _verify_clean_recovery(owner, harness)

            # 3. Reject extra CR (`\r\r\n`), surrounding whitespace, partial prefix/suffix, `stderr` output,
            #    and >64 KiB overlong prefix ending with `vector-xl-ready\n` on the same line!
            sentinel = b"[diagnostic] result=timed_out correlation=0x01\n"
            line_processed = asyncio.Event()
            target_marker = b"__FRAME_PROBE_DONE__"

            def track_probe_marker(proc_obj: asyncio.subprocess.Process) -> None:
                assert proc_obj.stderr is not None
                orig_err_read = proc_obj.stderr.read

                async def tracked_err_read(n: int = -1) -> bytes:
                    chunk = await orig_err_read(n)
                    if target_marker in chunk:
                        line_processed.set()
                    return chunk

                proc_obj.stderr.read = tracked_err_read  # type: ignore[method-assign]

            harness.wrap_proc_hook = track_probe_marker
            d_bad = owner.start(ROW_DIAG, exe, SEL_A1)
            c_bad = await harness.next_child()
            await c_bad.write_stdout(b"vector-xl-ready\r\r\n")
            await c_bad.write_stdout(b" vector-xl-ready\n")
            await c_bad.write_stdout(b"vector-xl-ready \n")
            await c_bad.write_stdout(b"prefix vector-xl-ready\n")
            await c_bad.write_stdout(b"vector-xl-ready suffix\n")
            await c_bad.write_stdout(sentinel)  # ignored while not ready
            await c_bad.write_stderr(b"vector-xl-ready\n")
            # >64 KiB overlong line whose tail after READ_CHUNK buffer clear is literally `vector-xl-ready\n`:
            await c_bad.repeat_stdout(b"x" * 1024, 70, suffix=b"vector-xl-ready\n")
            # Flush stdout + emit stderr probe marker so we know stdout lines have been drained.
            await c_bad.close_stdout()
            await c_bad.write_stderr(target_marker + b"\n")
            await asyncio.wait_for(line_processed.wait(), timeout=scaled(5.0))
            await asyncio.sleep(0)
            assert d_bad.snapshot().ready is False
            assert d_bad.snapshot().diagnostic_result is None
            assert d_bad.snapshot().state == "starting"
            await owner.stop(d_bad.target, timeout_s=scaled(5.0))
            harness.wrap_proc_hook = None

            # Verify that a genuine standalone `vector-xl-ready\n` AFTER an overlong >64 KiB line IS accepted!
            d_after_long = owner.start(ROW_DIAG, exe, SEL_A1)
            c_after_long = await harness.next_child()
            await c_after_long.repeat_stdout(b"z" * 1024, 70, suffix=b"\nvector-xl-ready\n")
            assert await d_after_long.wait_ready(timeout_s=scaled(5.0)) is True
            await owner.stop(d_after_long.target, timeout_s=scaled(5.0))

            # 4. Reject post-stop buffered `vector-xl-ready\n`:
            #    Child writes `vector-xl-ready\n` into the pipe; parent buffers the chunk, records `request_stop`,
            #    and then `_read_stdout` drains the buffered line while child is still alive (`ignore_sigterm`).
            chunk_in_parent = asyncio.Event()
            release_chunk = asyncio.Event()
            chunk_drained = asyncio.Event()

            def gate_stdout_once(proc_obj: asyncio.subprocess.Process) -> None:
                assert proc_obj.stdout is not None
                orig_read = proc_obj.stdout.read
                gated = True

                async def gated_read(n: int = -1) -> bytes:
                    nonlocal gated
                    chunk = await orig_read(n)
                    if gated and chunk:
                        gated = False
                        chunk_in_parent.set()
                        await release_chunk.wait()
                    elif not chunk:
                        chunk_drained.set()
                    return chunk

                proc_obj.stdout.read = gated_read  # type: ignore[method-assign]

            harness.wrap_proc_hook = gate_stdout_once
            d_post_stop = owner.start(ROW_DIAG, exe, SEL_A1)
            c_post_stop = await harness.next_child()
            await c_post_stop.ignore_sigterm()
            await c_post_stop.write_stdout(b"vector-xl-ready\n")
            await asyncio.wait_for(chunk_in_parent.wait(), timeout=scaled(5.0))
            await c_post_stop.close_stdout()
            assert owner.request_stop(d_post_stop.target, reason="stop-before-drain") is True
            release_chunk.set()
            await asyncio.wait_for(chunk_drained.wait(), timeout=scaled(5.0))
            await asyncio.sleep(0)
            assert d_post_stop.snapshot().ready is False
            assert d_post_stop.snapshot().state == "stopping"
            await c_post_stop.exit_now(0)
            closed_post_stop = await d_post_stop.wait_closed(timeout_s=scaled(5.0))
            assert closed_post_stop.ready is False and closed_post_stop.terminal_reason == "stopped"
            harness.wrap_proc_hook = None
            await _verify_clean_recovery(owner, harness)

            # 5. Reject post-exit buffered `vector-xl-ready\n`:
            #    Child writes `vector-xl-ready\n` and immediately exits 0; parent observes process exit BEFORE
            #    `_read_stdout` drains the buffered line during `output_grace_s`.
            chunk_in_parent = asyncio.Event()
            release_chunk = asyncio.Event()
            harness.wrap_proc_hook = gate_stdout_once
            d_post_exit = owner.start(ROW_DIAG, exe, SEL_A1)
            c_post_exit = await harness.next_child()
            proc_post_exit = harness.spawned_procs[-1]
            await c_post_exit.write_stdout(b"vector-xl-ready\n")
            await asyncio.wait_for(chunk_in_parent.wait(), timeout=scaled(5.0))
            await c_post_exit.exit_now(0)
            assert await asyncio.wait_for(process.wait_exit(proc_post_exit), timeout=scaled(5.0)) == 0
            assert process.has_exited(proc_post_exit) is True
            release_chunk.set()
            closed_post_exit = await d_post_exit.wait_closed(timeout_s=scaled(5.0))
            assert closed_post_exit.ready is False
            assert closed_post_exit.state == "failed"
            assert closed_post_exit.terminal_reason == "exited-before-ready"
            harness.wrap_proc_hook = None
            await _verify_clean_recovery(owner, harness)

            # 6. Reject deadline-exact (`now == start_deadline`) AND post-deadline (`now > start_deadline`) ready:
            for advance_s in (10.0, 10.5):
                chunk_in_parent = asyncio.Event()
                release_chunk = asyncio.Event()
                chunk_drained = asyncio.Event()
                harness.wrap_proc_hook = gate_stdout_once
                d_dl = owner.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=10.0)
                c_dl = await harness.next_child()
                await c_dl.ignore_sigterm()
                await c_dl.write_stdout(b"vector-xl-ready\n")
                await asyncio.wait_for(chunk_in_parent.wait(), timeout=scaled(5.0))
                await c_dl.close_stdout()
                # Advance manual clock to exact `start_deadline` (10.0) or past it (10.5) before `_read_stdout` checks.
                clock.advance(advance_s)
                release_chunk.set()
                await asyncio.wait_for(chunk_drained.wait(), timeout=scaled(5.0))
                await asyncio.sleep(0)
                assert d_dl.snapshot().ready is False
                await c_dl.exit_now(0)
                closed_dl = await d_dl.wait_closed(timeout_s=scaled(5.0))
                assert closed_dl.ready is False
                harness.wrap_proc_hook = None
                await _verify_clean_recovery(owner, harness)

            # 7. Reject stale child output (`proc` from previous `D` instance holding inherited pipe open after exit,
            #    plus white-box mismatched `proc` check on active successor `D_new`):
            d_old = owner.start(ROW_DIAG, exe, SEL_A1, output_grace_s=0.05)
            c_old = await harness.next_child()
            old_proc = harness.spawned_procs[-1]
            holder_pid = await c_old.spawn_pipe_holder(write_after_s=0.12, late_stdout=b"vector-xl-ready\n")
            harness.detached_pids.append(holder_pid)
            await c_old.exit_now(0)
            closed_old = await d_old.wait_closed(timeout_s=scaled(5.0))
            assert closed_old.ready is False and closed_old.released is True

            d_new = owner.start(ROW_DIAG, exe, SEL_A1)
            c_new = await harness.next_child()
            # Even if `_read_stdout` were invoked with the stale `old_proc` against `d_old` or `d_new`, it is ignored.
            fake_stream = asyncio.StreamReader()
            fake_stream.feed_data(b"vector-xl-ready\n")
            fake_stream.feed_eof()
            old_proc.stdout = fake_stream
            await owner._read_stdout(d_old._record, old_proc)
            await owner._read_stdout(d_new._record, old_proc)
            assert d_old.snapshot().ready is False
            assert d_new.snapshot().ready is False
            # Genuine ready from `c_new` still succeeds!
            await c_new.write_stdout(b"vector-xl-ready\n")
            assert await d_new.wait_ready(timeout_s=scaled(5.0)) is True
            await owner.stop(d_new.target, timeout_s=scaled(5.0))

    asyncio.run(scenario())


# ---------------------------------------------------------------- 3. Reaping, Pipe Floods, Faults & Recovery


def test_pipe_flood_reader_exception_descendant_open_pipes_and_early_exit_recovery(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            owner = DirectXlOwner(
                instance="G1",
                spawner=harness.spawner,
                use_stdin_eof_stop=False,
            )
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. >128 KiB stdout & stderr flood + overlong (>128 KiB) single lines:
            #    drains without pipe deadlock, caps stderr <= MAX_STDERR_BYTES, preserves ready + diagnostic + notice,
            #    stops cleanly, and recovers for next Start!
            d_flood = owner.start(ROW_DIAG, exe, SEL_A1)
            c_flood = await harness.next_child()
            # 192 KiB single overlong stdout line + 192 KiB multi-line stdout + CRLF ready + send_failed result.
            await c_flood.repeat_stdout(b"A" * 1024, 192, suffix=b"\n")
            await c_flood.repeat_stdout(b"noise-stdout-line-" + b"B" * 100 + b"\n", 1600)
            # 192 KiB overlong stderr line + 192 KiB multi-line stderr + 2 monitor-unavailable lines (1st wins) + tail.
            await c_flood.repeat_stderr(b"E" * 1024, 192, suffix=b"\n")
            await c_flood.write_stderr(b"vector-xl-monitor-unavailable first-chip-refusal-reason\n")
            await c_flood.write_stderr(b"vector-xl-monitor-unavailable second-ignored-reason\n")
            await c_flood.repeat_stderr(b"stderr-flood-line-" + b"F" * 90 + b"\n", 1800)
            await c_flood.write_stderr(b"FINAL_STDERR_TAIL_MARKER\n")
            await c_flood.write_stdout(b"vector-xl-ready\r\n")
            await c_flood.write_stdout(b"[diagnostic] result=send_failed correlation=0x0A\n")

            assert await d_flood.wait_ready(timeout_s=scaled(10.0)) is True
            diag_flood = await d_flood.wait_diagnostic(timeout_s=scaled(10.0))
            assert diag_flood == DirectXlDiagnosticResult(
                outcome="send_failed",
                correlation=0x0A,
                correlation_hex="0x0A",
            )
            mon_flood = await d_flood.wait_monitor_unavailable(timeout_s=scaled(10.0))
            assert mon_flood == "first-chip-refusal-reason"
            # Force runtime fault exit 1 so bounded stderr summary is projected onto `fault_reason` / `error`.
            await c_flood.exit_now(1)
            closed_flood = await d_flood.wait_closed(timeout_s=scaled(10.0))
            assert closed_flood.terminal_reason == "runtime-fault"
            assert closed_flood.diagnostic_result == diag_flood
            assert closed_flood.monitor_unavailable == "first-chip-refusal-reason"
            assert closed_flood.error is not None
            assert len(closed_flood.error.encode("utf-8")) <= MAX_STDERR_BYTES + 128
            assert "FINAL_STDERR_TAIL_MARKER" in closed_flood.error
            await _verify_clean_recovery(owner, harness)

            # 2. Reader exception fault (both stdout reader exception and stderr reader exception while child alive):
            #    supervisor detects reader failure, stops & reaps child (`reader-error`), and recovers for next Start!
            for fault_stream in ("stdout", "stderr"):
                inject_boom = asyncio.Event()

                def inject_reader_error(
                    proc_obj: asyncio.subprocess.Process,
                    which: str = fault_stream,
                    boom: asyncio.Event = inject_boom,
                ) -> None:
                    stream = proc_obj.stdout if which == "stdout" else proc_obj.stderr
                    assert stream is not None
                    orig_read = stream.read

                    async def failing_read(n: int = -1) -> bytes:
                        if boom.is_set():
                            raise RuntimeError(f"injected-{which}-stream-fault")
                        chunk = await orig_read(n)
                        if which == "stderr" and b"TRIGGER_ERR_FAULT" in chunk:
                            raise RuntimeError(f"injected-{which}-stream-fault")
                        if which == "stdout" and b"TRIGGER_OUT_FAULT" in chunk:
                            raise RuntimeError(f"injected-{which}-stream-fault")
                        return chunk

                    stream.read = failing_read  # type: ignore[method-assign]

                harness.wrap_proc_hook = inject_reader_error
                d_rf = owner.start(ROW_DIAG, exe, SEL_A1)
                c_rf = await harness.next_child()
                rf_pid = c_rf.pid
                await c_rf.write_stdout(b"vector-xl-ready\n")
                assert await d_rf.wait_ready(timeout_s=scaled(5.0)) is True
                if fault_stream == "stdout":
                    await c_rf.write_stdout(b"TRIGGER_OUT_FAULT\n")
                else:
                    await c_rf.write_stderr(b"TRIGGER_ERR_FAULT\n")
                closed_rf = await d_rf.wait_closed(timeout_s=scaled(5.0))
                assert closed_rf.released is True
                assert closed_rf.state == "failed"
                assert closed_rf.terminal_reason == "reader-error"
                assert closed_rf.error is not None and f"injected-{fault_stream}-stream-fault" in closed_rf.error
                if POSIX:
                    assert not alive(rf_pid)
                harness.wrap_proc_hook = None
                await _verify_clean_recovery(owner, harness)

            # 3. Descendant holding inherited stdout/stderr pipes open after direct child exits:
            #    completes promptly via `wait_exit` + bounded `output_grace_s` + `close_pipes` without waiting 60s!
            d_desc = owner.start(ROW_DIAG, exe, SEL_A1, output_grace_s=0.15)
            c_desc = await harness.next_child()
            holder_pid = await c_desc.spawn_pipe_holder()
            harness.detached_pids.append(holder_pid)
            await c_desc.write_stdout(b"vector-xl-ready\n")
            assert await d_desc.wait_ready(timeout_s=scaled(5.0)) is True
            t0 = time.monotonic()
            stop_desc = await owner.stop(d_desc.target, timeout_s=scaled(5.0))
            elapsed = time.monotonic() - t0
            assert stop_desc.release == "released" and stop_desc.exit_code == 0
            assert elapsed < scaled(4.0)
            if POSIX:
                assert alive(holder_pid)  # detached session holder still holds pipe write end, yet parent reaped!
                os.kill(holder_pid, signal.SIGKILL)
            await _verify_clean_recovery(owner, harness)

            # 3b. Post-exit `output_grace_s` drain (`process.has_exited(proc) == True`, descendant holding pipe open):
            #     - Snapshot reports `state="stopping"` and `allowed_stop=False`.
            #     - Pure `observe()` (no stop requested), `stop()`, and two-step `request_stop()` + `observe()` all
            #       report `request="already-ending"` (`release-timeout` while draining -> `exited` once settled),
            #       never `"not-sent"` (reserved strictly for `never-spawned` / `unknown-target`), `"spawn-pending"`, or `"sent"`.
            for mode in ("pure-observe", "direct-stop", "two-step-request-observe"):
                d_drain = owner.start(ROW_DIAG, exe, SEL_A1, output_grace_s=scaled(0.30))
                c_drain = await harness.next_child()
                drain_proc = harness.spawned_procs[-1]
                drain_holder = await c_drain.spawn_pipe_holder()
                harness.detached_pids.append(drain_holder)
                await c_drain.write_stdout(b"vector-xl-ready\n")
                assert await d_drain.wait_ready(timeout_s=scaled(5.0)) is True
                if mode == "pure-observe":
                    live_obs = await owner.observe(d_drain.target, timeout_s=0.01)
                    assert live_obs.request == "unknown"
                    assert live_obs.release == "remaining"
                    assert live_obs.reason == "still-running"
                await c_drain.exit_now(0)
                assert await asyncio.wait_for(process.wait_exit(drain_proc), timeout=scaled(5.0)) == 0
                assert process.has_exited(drain_proc) is True
                drain_snap = owner.snapshot(d_drain.target)
                assert drain_snap is not None
                assert drain_snap.state == "stopping"
                assert drain_snap.allowed_stop is False

                if mode == "pure-observe":
                    early_res = await owner.observe(d_drain.target, timeout_s=0.01)
                    assert early_res.request == "already-ending"
                    assert early_res.release == "unknown"
                    assert early_res.reason == "release-timeout"
                    settled_res = await owner.observe(d_drain.target, timeout_s=scaled(5.0))
                    assert settled_res.request == "already-ending"
                elif mode == "direct-stop":
                    early_res = await owner.stop(d_drain.target, timeout_s=0.01)
                    assert early_res.request == "already-ending"
                    assert early_res.release == "unknown"
                    assert early_res.reason == "release-timeout"
                    settled_res = await owner.stop(d_drain.target, timeout_s=scaled(5.0))
                    assert settled_res.request == "already-ending"
                else:
                    assert owner.request_stop(d_drain.target) is True
                    early_res = await owner.observe(d_drain.target, timeout_s=0.01)
                    assert early_res.request == "already-ending"
                    assert early_res.release == "unknown"
                    assert early_res.reason == "release-timeout"
                    settled_res = await owner.observe(d_drain.target, timeout_s=scaled(5.0))
                    assert settled_res.request == "already-ending"

                assert settled_res.release == "released"
                assert settled_res.reason == "exited"
                assert settled_res.exit_code == 0
                if POSIX:
                    try:
                        os.kill(drain_holder, signal.SIGKILL)
                    except OSError:
                        pass
            await _verify_clean_recovery(owner, harness)

            # 4. Early child exit (exit 3 setup-failed, exit 4 usage-error, exit 0 without ready, spawn OSError)
            #    with a LARGE `start_timeout_s=30.0` fails immediately without waiting for `start_timeout_s`!
            for code, err_line, expected_reason in (
                (3, b"error: channel mismatch; re-select target\n", "setup-failed"),
                (4, b"error: unknown option\n", "usage-error"),
                (0, b"", "exited-before-ready"),
            ):
                t0 = time.monotonic()
                d_early = owner.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=30.0)
                c_early = await harness.next_child()
                if err_line:
                    await c_early.write_stderr(err_line)
                await c_early.exit_now(code)
                assert await d_early.wait_ready(timeout_s=scaled(5.0)) is False
                closed_early = await d_early.wait_closed(timeout_s=scaled(5.0))
                assert (time.monotonic() - t0) < scaled(5.0)
                assert closed_early.exit_code == code
                assert closed_early.terminal_reason == expected_reason
                assert closed_early.state == "failed"
                await _verify_clean_recovery(owner, harness)

            # Missing executable (`OSError` during spawn) fails immediately with `spawn-failed`, leaking ZERO host path!
            secret_missing_bin = tmp_path / "secret_install_dir" / "nonexistent_diagnostic_xl_binary"
            owner_real_spawn = DirectXlOwner(instance="G1", use_stdin_eof_stop=False)
            d_enoent = owner_real_spawn.start(
                ROW_DIAG,
                str(secret_missing_bin),
                SEL_A1,
                start_timeout_s=30.0,
            )
            assert await d_enoent.wait_ready(timeout_s=scaled(5.0)) is False
            closed_enoent = await d_enoent.wait_closed(timeout_s=scaled(5.0))
            obs_enoent = await owner_real_spawn.observe(d_enoent.target, timeout_s=scaled(2.0))
            assert closed_enoent.terminal_reason == "spawn-failed"
            assert closed_enoent.released is True
            assert closed_enoent.error is not None and len(closed_enoent.error) > 0
            for leaked_token in (str(tmp_path), "secret_install_dir", "nonexistent_diagnostic_xl_binary", "--expect-xl"):
                assert leaked_token not in (closed_enoent.error or "")
                assert leaked_token not in (obs_enoent.error or "")
                assert leaked_token not in json.dumps(asdict(closed_enoent))
                assert leaked_token not in json.dumps(asdict(obs_enoent))
            assert owner_real_spawn.reserved_channels() == frozenset()

    asyncio.run(scenario())


def test_cooperative_stop_ignored_force_kill_failure_frozen_result_late_exit_and_windows_taskkill_mock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            owner = DirectXlOwner(
                instance="G1",
                spawner=harness.spawner,
                use_stdin_eof_stop=False,
            )
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. Cooperative stop (`SIGTERM`) ignored -> bounded escalation to force kill (`SIGKILL`) -> reaps -> recovery!
            d_force = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=scaled(0.15), kill_wait_s=scaled(1.0))
            c_force = await harness.next_child()
            force_pid = c_force.pid
            await c_force.ignore_sigterm()
            await c_force.write_stdout(b"vector-xl-ready\n")
            assert await d_force.wait_ready(timeout_s=scaled(5.0)) is True

            res_force = await owner.stop(d_force.target, timeout_s=scaled(5.0))
            await asyncio.wait_for(c_force.sigterm_event.wait(), timeout=scaled(5.0))
            assert res_force.request == "sent"
            assert res_force.release == "released"
            assert res_force.reason == "force-stopped"
            assert res_force.force_kill_attempted is True
            assert res_force.force_kill_succeeded is True
            if POSIX:
                assert res_force.exit_code == -signal.SIGKILL
                assert not alive(force_pid)
            await _verify_clean_recovery(owner, harness)

            # 2. Force-kill failure injected:
            #    - `stop()` returns frozen `release="remaining"` (`reason="force-kill-failed"`).
            #    - Channel & row stay reserved (new Start on same row or same channel rejected with 409).
            #    - Upon late child exit, supervisor reaps without mutating the frozen past result, and fresh Start
            #      (`D_next`) on the exact same row and channel succeeds!
            real_kill_bounded = process.kill_tree_bounded
            fail_pids: set[int] = set()

            async def selective_fail_kill(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                if proc_obj.pid in fail_pids:
                    return False
                return await real_kill_bounded(proc_obj, timeout_s=timeout_s)

            monkeypatch.setattr(process, "kill_tree_bounded", selective_fail_kill)

            d_stuck = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.05, kill_wait_s=0.05)
            c_stuck = await harness.next_child()
            fail_pids.add(c_stuck.pid)
            await c_stuck.ignore_sigterm()
            await c_stuck.write_stdout(b"vector-xl-ready\n")
            assert await d_stuck.wait_ready(timeout_s=scaled(5.0)) is True

            frozen_res = await owner.stop(d_stuck.target, timeout_s=scaled(5.0))
            assert frozen_res.request == "sent"
            assert frozen_res.release == "remaining"
            assert frozen_res.reason == "force-kill-failed"
            assert frozen_res.force_kill_attempted is True
            assert frozen_res.force_kill_succeeded is False
            with pytest.raises(AttributeError):
                frozen_res.release = "released"  # type: ignore[misc]

            live_snap = owner.snapshot(d_stuck.target)
            assert live_snap is not None and live_snap.state == "unreleased" and live_snap.allowed_stop is True
            assert SEL_A1.channel_key in owner.reserved_channels()

            with pytest.raises(Refused) as same_row_blocked:
                owner.start(ROW_DIAG, exe, SEL_B1)
            assert same_row_blocked.value.status == 409 and same_row_blocked.value.code == "row-already-active"
            with pytest.raises(Refused) as same_ch_blocked:
                owner.start(ROW_OTHER, exe, SEL_A1)
            assert same_ch_blocked.value.status == 409 and same_ch_blocked.value.code == "channel-in-use"

            # Trigger late voluntary exit of the stuck child:
            await c_stuck.exit_now(0)
            settled_snap = await d_stuck.wait_closed(timeout_s=scaled(5.0))
            assert settled_snap.released is True
            assert settled_snap.exit_code == 0
            # Earlier returned result MUST remain immutable (`remaining` / `force-kill-failed`)!
            assert frozen_res.release == "remaining"
            assert frozen_res.reason == "force-kill-failed"
            assert owner.snapshot(d_stuck.target) is None
            assert owner.reserved_channels() == frozenset()

            # Fresh Start on the exact same row and channel issues a new target ID and succeeds cleanly!
            fail_pids.clear()
            await _verify_clean_recovery(owner, harness)

            # 2b. Also verify explicit re-stop retry on an `unreleased` instance re-attempts `kill_tree_bounded` and frees it!
            d_retry = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.05, kill_wait_s=0.05)
            c_retry = await harness.next_child()
            fail_pids.add(c_retry.pid)
            await c_retry.ignore_sigterm()
            await c_retry.write_stdout(b"vector-xl-ready\n")
            assert await d_retry.wait_ready(timeout_s=scaled(5.0)) is True
            first_try = await owner.stop(d_retry.target, timeout_s=scaled(5.0))
            assert first_try.release == "remaining"
            fail_pids.clear()  # Next explicit stop succeeds in force-killing the process tree.
            second_try = await owner.stop(d_retry.target, timeout_s=scaled(5.0))
            assert second_try.release == "released"
            assert first_try.release == "remaining"
            await _verify_clean_recovery(owner, harness)

            # 2c. Observable cooperative-stop delivery failure (`process.ask_to_stop` -> `False` while child alive):
            #     - First attempt (where force-kill also fails) reports `request="failed", release="remaining",
            #       reason="stop-failed"` (`complete=False`).
            #     - Explicit retry `stop()` / `stop_all()` where `kill_tree_bounded` SUCCEEDS preserves sticky
            #       `request="failed"` while reaching `release="released", reason="force-stopped"` (`complete=True`!).
            real_ask_to_stop = process.ask_to_stop
            monkeypatch.setattr(process, "ask_to_stop", lambda _p: False)
            d_coop_fail = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.05, kill_wait_s=0.05)
            c_coop_fail = await harness.next_child()
            fail_pids.add(c_coop_fail.pid)
            await c_coop_fail.write_stdout(b"vector-xl-ready\n")
            assert await d_coop_fail.wait_ready(timeout_s=scaled(5.0)) is True

            coop_fail_unreleased = await owner.stop(d_coop_fail.target, timeout_s=scaled(5.0))
            assert coop_fail_unreleased.request == "failed"
            assert coop_fail_unreleased.release == "remaining"
            assert coop_fail_unreleased.reason == "stop-failed"
            assert _derive_stop_all_complete([coop_fail_unreleased]) is False

            fail_pids.clear()
            retry_batch = await owner.stop_all(timeout_s=scaled(5.0))
            assert len(retry_batch) == 1
            coop_fail_released = retry_batch[0]
            assert coop_fail_released.request == "failed"
            assert coop_fail_released.release == "released"
            assert coop_fail_released.reason == "force-stopped"
            assert coop_fail_released.force_kill_attempted is True
            assert coop_fail_released.force_kill_succeeded is True
            assert _derive_stop_all_complete(retry_batch) is True
            assert coop_fail_unreleased.release == "remaining"
            monkeypatch.setattr(process, "ask_to_stop", real_ask_to_stop)
            await _verify_clean_recovery(owner, harness)

            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)

        # 3. Mocked Windows (`process.WINDOWS = True`) tests for `no_window` creationflags and non-blocking
        #    bounded `taskkill /T /F /PID` timeout & failure handling without blocking the asyncio event loop!
        monkeypatch.setattr(process, "WINDOWS", True)
        monkeypatch.setattr(process, "_USE_EXIT_PROTOCOL", False)

        captured_spawn_kwargs: list[dict[str, Any]] = []

        class FakeProc:
            def __init__(self, pid: int, returncode: int | None = None, *, kill_raises: Exception | None = None) -> None:
                self.pid = pid
                self.returncode = returncode
                self.killed = False
                self._kill_raises = kill_raises
                self._transport = None

            def kill(self) -> None:
                self.killed = True
                if self._kill_raises is not None:
                    raise self._kill_raises

            async def wait(self) -> int:
                while self.returncode is None:
                    await asyncio.sleep(0.01)
                return self.returncode

        taskkill_calls: list[tuple[Any, ...]] = []
        taskkill_hang = False
        taskkill_rc = 1

        class FakeTaskkillProc:
            def __init__(self) -> None:
                self.returncode: int | None = None
                self.killed = False
                self._closed = False

                class _T:
                    def __init__(self, outer: FakeTaskkillProc) -> None:
                        self._outer = outer

                    def close(self) -> None:
                        self._outer._closed = True

                self._transport = _T(self)

            def kill(self) -> None:
                self.killed = True
                self.returncode = -9

            async def wait(self) -> int:
                if taskkill_hang:
                    while not self.killed:
                        await asyncio.sleep(0.01)
                    return -9
                self.returncode = taskkill_rc
                return taskkill_rc

        created_tk: list[FakeTaskkillProc] = []

        async def fake_create_subprocess_exec(*args: Any, **kwargs: Any) -> Any:
            if args and args[0] == "taskkill":
                taskkill_calls.append(args)
                tk = FakeTaskkillProc()
                created_tk.append(tk)
                return tk
            captured_spawn_kwargs.append(kwargs)
            return FakeProc(pid=4242, returncode=0)

        monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_create_subprocess_exec)

        # 3a. `process.start(..., no_window=False)` vs `no_window=True` creationflags on Windows:
        await process.start(["diag.exe"], None, stdin=False, no_window=False)
        await process.start(["diag.exe"], None, stdin=True, no_window=True)
        flag_group = getattr(process.subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        flag_no_win = getattr(process.subprocess, "CREATE_NO_WINDOW", 0x08000000)
        assert captured_spawn_kwargs[0]["creationflags"] == flag_group
        assert captured_spawn_kwargs[1]["creationflags"] == (flag_group | flag_no_win)

        # 3b. Already-exited parent PID MUST NOT invoke `taskkill` (protects against recycled PID kill) and returns False:
        exited_target = FakeProc(pid=7777, returncode=0)
        assert await process.kill_tree_bounded(exited_target, timeout_s=0.1) is False  # type: ignore[arg-type]
        assert taskkill_calls == []

        # 3c. Hanging `taskkill` times out within `timeout_s`, gets killed, returns `False` when target stays alive,
        #     and NEVER blocks concurrent event-loop tasks while waiting!
        taskkill_hang = True
        live_target = FakeProc(pid=8888, returncode=None, kill_raises=PermissionError("access denied"))
        ticks = 0
        keep_ticking = True

        async def ticker() -> None:
            nonlocal ticks
            while keep_ticking:
                await asyncio.sleep(0.01)
                ticks += 1

        tick_task = asyncio.create_task(ticker())
        try:
            ok = await process.kill_tree_bounded(live_target, timeout_s=0.08)  # type: ignore[arg-type]
        finally:
            keep_ticking = False
            await tick_task

        assert ok is False
        assert ticks >= 2  # event loop remained responsive throughout bounded taskkill wait
        assert taskkill_calls == [("taskkill", "/T", "/F", "/PID", "8888")]
        assert created_tk[0].killed is True and created_tk[0]._closed is True
        assert live_target.killed is True

        # 3d. Non-zero `taskkill` exit code while process stays alive returns `False`; exit code 0 returns `True`.
        taskkill_hang = False
        taskkill_rc = 128
        still_alive = FakeProc(pid=8889, returncode=None, kill_raises=PermissionError("denied"))
        assert await process.kill_tree_bounded(still_alive, timeout_s=0.2) is False  # type: ignore[arg-type]
        taskkill_rc = 0
        killed_ok = FakeProc(pid=8890, returncode=None)
        assert await process.kill_tree_bounded(killed_ok, timeout_s=0.2) is True  # type: ignore[arg-type]

        # 3e. Non-zero `taskkill` exit code (or missing `taskkill`) where fallback `proc.kill()` succeeds
        #     (before `proc.returncode` updates asynchronously on a later loop turn) returns `True`!
        taskkill_rc = 128
        fallback_killed = FakeProc(pid=8891, returncode=None, kill_raises=None)
        assert await process.kill_tree_bounded(fallback_killed, timeout_s=0.2) is True  # type: ignore[arg-type]
        assert fallback_killed.killed is True

    asyncio.run(scenario())


# ---------------------------------------------------------------- 3b. Shutdown, Two-Phase Stop-All & Settled-State Regressions


def test_kill_all_prespawn_midspawn_and_running_classification(tmp_path: Path) -> None:
    """Verifies `kill_all()` across pre-spawn (0 spawns), mid-spawn (immediate kill), and running (`force-stopped`)."""

    async def scenario() -> None:
        # 1. Pre-spawn `kill_all()`: 0 children spawned, `never-spawned`, `state="ended"`.
        async with mock_child_harness(tmp_path) as harness:
            owner_pre = DirectXlOwner(instance="G-kill-pre", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_pre = owner_pre.start(ROW_DIAG, "/opt/bin/vehicle_sil_diagnostic_xl", SEL_A1)
            owner_pre.kill_all()
            assert owner_pre.is_closing is True
            assert await d_pre.wait_ready(timeout_s=scaled(5.0)) is False
            closed_pre = await d_pre.wait_closed(timeout_s=scaled(5.0))
            assert len(harness.recorded_calls) == 0
            assert closed_pre.released is True
            assert closed_pre.state == "ended"
            assert closed_pre.terminal_reason == "never-spawned"
            assert closed_pre.allowed_start is False
            assert closed_pre.allowed_stop is False
            obs_pre = await owner_pre.observe(d_pre.target, timeout_s=scaled(2.0))
            assert obs_pre.matched is True
            assert obs_pre.request == "not-sent"
            assert obs_pre.release == "released"
            assert obs_pre.reason == "never-spawned"
            assert owner_pre.reserved_channels() == frozenset()
            with pytest.raises(Refused) as post_kill_refused:
                owner_pre.start(ROW_DIAG, "/opt/bin/vehicle_sil_diagnostic_xl", SEL_A1)
            assert post_kill_refused.value.status == HTTP_ERROR_CODES[ErrorCode.SHUTTING_DOWN] == 503

        # 2. Mid-spawn `kill_all()`: late child returning from `spawner` is immediately killed & reaped
        #    without waiting cooperative `stop_grace_s=30.0`, settling as `state="ended", terminal_reason="force-stopped"`.
        async with mock_child_harness(tmp_path) as harness:
            spawn_entered = asyncio.Event()
            spawn_release = asyncio.Event()
            mid_children: list[ControlledChild] = []

            @asynccontextmanager
            async def mid_spawn_gate(
                _proc: asyncio.subprocess.Process,
                child_obj: ControlledChild,
            ) -> AsyncIterator[None]:
                mid_children.append(child_obj)
                spawn_entered.set()
                await spawn_release.wait()
                yield

            harness.after_spawn_hook = mid_spawn_gate
            owner_mid = DirectXlOwner(instance="G-kill-mid", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_mid = owner_mid.start(
                ROW_DIAG,
                "/opt/bin/vehicle_sil_diagnostic_xl",
                SEL_A1,
                stop_grace_s=30.0,
                output_grace_s=20.0,
            )
            await asyncio.wait_for(spawn_entered.wait(), timeout=scaled(5.0))
            c_mid = mid_children[0]
            await c_mid.ignore_sigterm()
            owner_mid.kill_all()
            harness.after_spawn_hook = None
            spawn_release.set()

            assert await d_mid.wait_ready(timeout_s=scaled(5.0)) is False
            closed_mid = await d_mid.wait_closed(timeout_s=scaled(5.0))
            assert closed_mid.released is True
            assert closed_mid.state == "ended"
            assert closed_mid.terminal_reason == "force-stopped"
            assert closed_mid.fault_reason is None
            assert closed_mid.force_kill_attempted is True
            if POSIX:
                assert not alive(c_mid.pid)

        # 3. Running `kill_all()`: child ignoring `SIGTERM` is immediately force-killed and classified as
        #    `state="ended", terminal_reason="force-stopped"` (NEVER `state="failed"` / `"runtime-fault"`!).
        async with mock_child_harness(tmp_path) as harness:
            owner_run = DirectXlOwner(instance="G-kill-run", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_run = owner_run.start(
                ROW_DIAG,
                "/opt/bin/vehicle_sil_diagnostic_xl",
                SEL_A1,
                stop_grace_s=30.0,
                output_grace_s=20.0,
            )
            c_run = await harness.next_child()
            await c_run.ignore_sigterm()
            await c_run.write_stdout(b"vector-xl-ready\n")
            assert await d_run.wait_ready(timeout_s=scaled(5.0)) is True
            assert d_run.snapshot().state == "running"

            owner_run.kill_all()
            closed_run = await d_run.wait_closed(timeout_s=scaled(5.0))
            assert closed_run.released is True
            assert closed_run.state == "ended"
            assert closed_run.terminal_reason == "force-stopped"
            assert closed_run.fault_reason is None
            assert closed_run.error is None
            assert closed_run.force_kill_attempted is True
            assert closed_run.force_kill_succeeded is True
            if POSIX:
                assert not alive(c_run.pid)
            obs_run = await owner_run.observe(d_run.target, timeout_s=scaled(2.0))
            assert obs_run.request == "sent"
            assert obs_run.release == "released"
            assert obs_run.reason == "force-stopped"

    asyncio.run(scenario())


def test_two_phase_stop_all_gate_begin_stop_all_shielded_cancel_and_allowed_flags(tmp_path: Path) -> None:
    """Verifies coordinated `with owner.stop_all_gate():` + `begin_stop_all()`, sibling transport-error isolation,
    caller `CancelledError` shielding on `owner.stop_all()`, and `allowed_start` / `allowed_stop` gating."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            owner = DirectXlOwner(instance="G-two-phase", spawner=harness.spawner, use_stdin_eof_stop=True)
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            row1 = DirectXlRow(peer="DiagPre", origin="vehicle")
            row2 = DirectXlRow(peer="DiagAlready", origin="vehicle")
            row3 = DirectXlRow(peer="DiagBrokenPipe", origin="vehicle")
            row4 = DirectXlRow(peer="DiagNormal", origin="vehicle")

            # D2 (`already-ending`, using SIGTERM + `ignore_sigterm` so it stays `stopping` until explicitly exited),
            # D3 (broken stdin transport raising `RuntimeError` on cooperative delivery), and D4 (normal running).
            d2 = owner.start(row2, exe, SEL_A2, use_stdin_eof_stop=False)
            c2 = await harness.next_child()
            await c2.ignore_sigterm()
            await c2.write_stdout(b"vector-xl-ready\n")
            assert await d2.wait_ready(timeout_s=scaled(5.0)) is True

            d3 = owner.start(row3, exe, SEL_B1, stop_grace_s=30.0)
            c3 = await harness.next_child()
            proc3 = harness.spawned_procs[-1]
            await c3.write_stdout(b"vector-xl-ready\n")
            assert await d3.wait_ready(timeout_s=scaled(5.0)) is True
            assert proc3.stdin is not None
            orig_stdin_close = proc3.stdin.close
            raised_once = False

            def raising_stdin_close() -> None:
                nonlocal raised_once
                if not raised_once:
                    raised_once = True
                    raise RuntimeError("simulated transport close failure")
                orig_stdin_close()

            proc3.stdin.close = raising_stdin_close  # type: ignore[method-assign]

            d4 = owner.start(row4, exe, SEL_P1)
            c4 = await harness.next_child()
            await c4.write_stdout(b"vector-xl-ready\n")
            await c4.write_stdout(b"[diagnostic] result=succeeded correlation=0x2A\n")
            assert await d4.wait_ready(timeout_s=scaled(5.0)) is True
            diag4 = await d4.wait_diagnostic(timeout_s=scaled(5.0))
            assert diag4 == DirectXlDiagnosticResult(outcome="succeeded", correlation=0x2A, correlation_hex="0x2A")

            # Put D2 into `stopping` BEFORE `stop-all` starts so `stop-all` sees it as `already-ending`,
            # and accept D1 synchronously right before entering `stop_all_gate` so D1 is pre-spawn (`never-spawned`).
            h_d2_row_stop = owner.begin_stop(d2.target, reason="row-stop")
            assert isinstance(h_d2_row_stop, DirectXlStopHandle)

            d1 = owner.start(row1, exe, SEL_A1)
            sil_release = asyncio.Event()

            async def simulated_sil_stop() -> str:
                await sil_release.wait()
                return "sil-stopped"

            with owner.stop_all_gate():
                assert owner.is_stop_all_active is True
                handles = owner.begin_stop_all(reason="stop-all")
                assert [h.target for h in handles] == [d2.target, d3.target, d4.target, d1.target]

                sil_task = asyncio.create_task(simulated_sil_stop())
                # Let fast targets (`d1` pre-spawn, `d4` stdin-EOF, `d3` immediate force-kill on failed delivery)
                # settle and pop from `owner.targets()` BEFORE `h.wait(...)` is even called!
                await d1.wait_closed(timeout_s=scaled(5.0))
                await d4.wait_closed(timeout_s=scaled(5.0))
                await d3.wait_closed(timeout_s=scaled(5.0))

                # While `stop_all_gate` is still active (waiting on `d2` and `sil_task`), `allowed_start` MUST be False
                # everywhere and any new Start `F` MUST be refused with `409 stopping-all`!
                assert d1.snapshot().allowed_start is False
                assert d4.snapshot().allowed_start is False
                settled_row4_mid = owner.last_settled_for_row(row4)
                assert settled_row4_mid is not None and settled_row4_mid.allowed_start is False
                with pytest.raises(Refused) as f_blocked:
                    owner.start(DirectXlRow(peer="LateF", origin="vehicle"), exe, SEL_Q1)
                assert f_blocked.value.status == 409 and f_blocked.value.code == "stopping-all"

                await c2.exit_now(0)
                sil_release.set()
                direct_results, sil_outcome, row2_res = await asyncio.gather(
                    asyncio.gather(*(h.wait(scaled(5.0)) for h in handles)),
                    sil_task,
                    h_d2_row_stop.wait(scaled(5.0)),
                )
                assert sil_outcome == "sil-stopped"
                assert row2_res.request == "sent" and row2_res.release == "released"

            assert owner.is_stop_all_active is False
            by_target = {r.target: r for r in direct_results}

            # D1 (pre-spawn, popped before `h.wait()`): full metadata preserved!
            r1 = by_target[d1.target]
            assert r1.matched is True and r1.peer == "DiagPre" and r1.value == "virtual:1"
            assert r1.request == "not-sent" and r1.release == "released" and r1.reason == "never-spawned"

            # D2 (already stopping when `begin_stop_all` ran): reports `already-ending`.
            r2 = by_target[d2.target]
            assert r2.matched is True and r2.peer == "DiagAlready"
            assert r2.request == "already-ending" and r2.release == "released" and r2.reason == "stopped"

            # D3 (stdin transport `RuntimeError` isolated without aborting D4; escalated immediately without 30s grace):
            r3 = by_target[d3.target]
            assert r3.matched is True and r3.peer == "DiagBrokenPipe"
            assert r3.request == "failed" and r3.release == "released" and r3.reason == "force-stopped"
            assert r3.force_kill_attempted is True and r3.force_kill_succeeded is True
            assert _derive_stop_all_complete(direct_results) is True  # all D1..D4 confirmed released; r3 keeps request="failed"

            # D4 (normal fast exit popped before `h.wait()`): diagnostic_result & peer preserved!
            r4 = by_target[d4.target]
            assert r4.matched is True and r4.peer == "DiagNormal"
            assert r4.request == "sent" and r4.release == "released" and r4.reason == "stopped"
            assert r4.diagnostic_result == diag4 and r4.exit_code == 0

            # Outside `stop_all_gate`, settled snapshot dynamically refreshes `allowed_start=True`,
            # then flips back to `False` while a successor run is active on `row4`!
            settled_row4_idle = owner.last_settled_for_row(row4)
            assert settled_row4_idle is not None and settled_row4_idle.allowed_start is True
            d4_next = owner.start(row4, exe, SEL_P1, use_stdin_eof_stop=False)
            c4_next = await harness.next_child()
            assert d4.snapshot().allowed_start is False
            settled_row4_busy = owner.last_settled(d4.target)
            assert settled_row4_busy is not None and settled_row4_busy.allowed_start is False
            await c4_next.write_stdout(b"vector-xl-ready\n")
            assert await d4_next.wait_ready(timeout_s=scaled(5.0)) is True
            assert (await owner.stop(d4_next.target, timeout_s=scaled(5.0))).release == "released"

            # Caller `CancelledError` on `owner.stop_all()` keeps `is_stop_all_active == True` until batch settles!
            d_shield = owner.start(ROW_DIAG, exe, SEL_A1, use_stdin_eof_stop=False, stop_grace_s=10.0)
            c_shield = await harness.next_child()
            await c_shield.ignore_sigterm()
            await c_shield.write_stdout(b"vector-xl-ready\n")
            assert await d_shield.wait_ready(timeout_s=scaled(5.0)) is True

            sa_caller = asyncio.create_task(owner.stop_all(timeout_s=scaled(10.0)))
            await asyncio.wait_for(c_shield.sigterm_event.wait(), timeout=scaled(5.0))
            assert owner.is_stop_all_active is True
            sa_caller.cancel()
            with pytest.raises(asyncio.CancelledError):
                await sa_caller

            # Even though caller disconnected/cancelled, `stop-all` remains active while `d_shield` is still stopping!
            assert d_shield.snapshot().state == "stopping"
            assert owner.is_stop_all_active is True
            with pytest.raises(Refused) as late_f_after_cancel:
                owner.start(ROW_OTHER, exe, SEL_B1, use_stdin_eof_stop=False)
            assert late_f_after_cancel.value.status == 409 and late_f_after_cancel.value.code == "stopping-all"
            with pytest.raises(Refused) as dup_sa_after_cancel:
                await owner.stop_all(timeout_s=scaled(1.0))
            assert dup_sa_after_cancel.value.status == 409 and dup_sa_after_cancel.value.code == "stop-all-active"

            # Once the stopping target finishes, the shielded batch task releases `stop_all_gate` cleanly!
            await c_shield.exit_now(0)
            await d_shield.wait_closed(timeout_s=scaled(5.0))
            for _ in range(5):
                if not owner.is_stop_all_active:
                    break
                await asyncio.sleep(0)
            assert owner.is_stop_all_active is False
            await _verify_clean_recovery(owner, harness)

    asyncio.run(scenario())


def test_settled_snapshots_in_callbacks_one_tick_observe_and_unreleased_wakes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies `last_settled_for_row` / `last_settled` / `on_terminal` inside `on_state_changed()`,
    1-tick gap between `request_stop()` and `observe()`, bounded 256-entry eviction, and immediate
    `observe()` + `wait_ready()` wakeups when force-kill fails (`unreleased`)."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            clock = ManualClock(5000.0)
            terminal_events: list[DirectXlSnapshot] = []
            callback_settled_checks: list[tuple[str, str | None, tuple[DirectXlSnapshot, ...]]] = []
            owner_holder: list[DirectXlOwner] = []

            def on_terminal(snap: DirectXlSnapshot) -> None:
                terminal_events.append(snap)

            def on_change() -> None:
                if not owner_holder:
                    return
                ow = owner_holder[0]
                settled = ow.last_settled_for_row(ROW_DIAG)
                if settled is not None:
                    by_id = ow.last_settled(settled.target)
                    assert by_id == settled
                    callback_settled_checks.append((settled.target, settled.terminal_reason, ow.targets()))

            owner = DirectXlOwner(
                instance="G-settled",
                spawner=harness.spawner,
                clock=clock,
                on_state_changed=on_change,
                on_terminal=on_terminal,
                use_stdin_eof_stop=False,
            )
            owner_holder.append(owner)
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1. Asynchronous `runtime-fault` (`exit 1`), `setup-failed` (`exit 3`), and `startup-timeout`:
            #    readable via `last_settled_for_row` & `last_settled` INSIDE `on_state_changed()`, while `targets()` is `()`.
            d_rf = owner.start(ROW_DIAG, exe, SEL_A1)
            c_rf = await harness.next_child()
            await c_rf.write_stdout(b"vector-xl-ready\n")
            await c_rf.write_stdout(b"[diagnostic] result=timed_out correlation=0x01\n")
            assert await d_rf.wait_ready(timeout_s=scaled(5.0)) is True
            assert await d_rf.wait_diagnostic(timeout_s=scaled(5.0)) is not None
            await c_rf.write_stderr(b"error: device lost during run\n")
            await c_rf.exit_now(1)
            await d_rf.wait_closed(timeout_s=scaled(5.0))
            assert terminal_events[-1].target == d_rf.target
            assert terminal_events[-1].terminal_reason == "runtime-fault"
            assert terminal_events[-1].fault_reason == "error: device lost during run"
            assert terminal_events[-1].diagnostic_result is not None
            assert (d_rf.target, "runtime-fault", ()) in callback_settled_checks

            d_sf = owner.start(ROW_DIAG, exe, SEL_A1)
            c_sf = await harness.next_child()
            await c_sf.write_stderr(b"error: channel open failed\n")
            await c_sf.exit_now(3)
            await d_sf.wait_closed(timeout_s=scaled(5.0))
            assert terminal_events[-1].target == d_sf.target
            assert terminal_events[-1].terminal_reason == "setup-failed"
            assert (d_sf.target, "setup-failed", ()) in callback_settled_checks
            assert owner.last_settled_for_row(ROW_DIAG) is not None
            assert owner.last_settled_for_row(ROW_DIAG).target == d_sf.target  # type: ignore[union-attr]

            d_to = owner.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=0.05)
            _c_to = await harness.next_child()
            clock.advance(0.10)
            await d_to.wait_closed(timeout_s=scaled(5.0))
            assert terminal_events[-1].target == d_to.target
            assert terminal_events[-1].terminal_reason == "startup-timeout"
            assert (d_to.target, "startup-timeout", ()) in callback_settled_checks

            # 2. 1-tick gap between `request_stop(D)` and `observe(D)` on pre-spawn AND fast-exiting targets:
            #    preserves `matched=True`, `peer`, `value`, `request`, `reason`, and `diagnostic_result`!
            d_gap_pre = owner.start(ROW_DIAG, exe, SEL_A1)
            assert owner.request_stop(d_gap_pre.target, reason="gap-pre") is True
            await d_gap_pre.wait_closed(timeout_s=scaled(5.0))
            await asyncio.sleep(0)
            assert owner.targets() == ()
            obs_gap_pre = await owner.observe(d_gap_pre.target, timeout_s=scaled(2.0))
            assert obs_gap_pre.matched is True
            assert obs_gap_pre.peer == ROW_DIAG.peer and obs_gap_pre.value == SEL_A1.value
            assert obs_gap_pre.request == "not-sent"
            assert obs_gap_pre.release == "released"
            assert obs_gap_pre.reason == "never-spawned"
            # By contrast, issuing a NEW `stop()` on that already-released target ID reports `matched=False`!
            late_stop_pre = await owner.stop(d_gap_pre.target, timeout_s=scaled(2.0))
            assert late_stop_pre.matched is False
            assert late_stop_pre.request == "already-ending"
            assert late_stop_pre.reason == "already-released"

            d_gap_run = owner.start(ROW_DIAG, exe, SEL_A1)
            c_gap_run = await harness.next_child()
            await c_gap_run.write_stdout(b"vector-xl-ready\n")
            await c_gap_run.write_stdout(b"[diagnostic] result=timed_out correlation=0x07\n")
            assert await d_gap_run.wait_ready(timeout_s=scaled(5.0)) is True
            diag_gap = await d_gap_run.wait_diagnostic(timeout_s=scaled(5.0))
            assert owner.request_stop(d_gap_run.target, reason="gap-run") is True
            await d_gap_run.wait_closed(timeout_s=scaled(5.0))
            await asyncio.sleep(0)
            obs_gap_run = await owner.observe(d_gap_run.target, timeout_s=scaled(2.0))
            assert obs_gap_run.matched is True
            assert obs_gap_run.peer == ROW_DIAG.peer and obs_gap_run.value == SEL_A1.value
            assert obs_gap_run.request == "sent"
            assert obs_gap_run.release == "released"
            assert obs_gap_run.reason == "stopped"
            assert obs_gap_run.exit_code == 0
            assert obs_gap_run.diagnostic_result == diag_gap

            # 3. `wait_ready()` resolves immediately to `False` when stop is latched even if force-kill fails (`unreleased`),
            #    and `observe(..., timeout_s=None)` wakes immediately (`release="remaining"`) on `unreleased`!
            real_kill_bounded = process.kill_tree_bounded
            monkeypatch.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))

            owner_live_clock = DirectXlOwner(
                instance="G-settled-unrel",
                spawner=harness.spawner,
                use_stdin_eof_stop=False,
            )
            d_unrel = owner_live_clock.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.05, kill_wait_s=0.05)
            c_unrel = await harness.next_child()
            await c_unrel.ignore_sigterm()
            ready_waiter = asyncio.create_task(d_unrel.wait_ready(timeout_s=scaled(10.0)))
            obs_waiter = asyncio.create_task(owner_live_clock.observe(d_unrel.target, timeout_s=None))
            await asyncio.sleep(0)
            assert not ready_waiter.done() and not obs_waiter.done()

            assert owner_live_clock.request_stop(d_unrel.target, reason="abort-ready") is True
            assert await asyncio.wait_for(ready_waiter, timeout=scaled(2.0)) is False
            obs_unrel = await asyncio.wait_for(obs_waiter, timeout=scaled(5.0))
            assert obs_unrel.request == "sent"
            assert obs_unrel.release == "remaining"
            assert obs_unrel.reason == "force-kill-failed"
            assert d_unrel.snapshot().state == "unreleased"
            # Subsequent `observe(timeout_s=None)` on an already-`unreleased` record also returns immediately!
            obs_unrel_again = await asyncio.wait_for(
                owner_live_clock.observe(d_unrel.target, timeout_s=None), timeout=scaled(2.0)
            )
            assert obs_unrel_again.release == "remaining"

            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)
            retry_res = await owner_live_clock.stop(d_unrel.target, timeout_s=scaled(5.0))
            assert retry_res.release == "released"

            # 4. Bounded settled-history cap (`MAX_SETTLED_HISTORY == 256`) via 260 fast pre-spawn retirements:
            for i in range(MAX_SETTLED_HISTORY + 8):
                row_i = DirectXlRow(peer=f"Row{i}", origin="batch")
                d_i = owner.start(row_i, exe, SEL_A1)
                assert owner.request_stop(d_i.target) is True
                await d_i.wait_closed(timeout_s=scaled(5.0))
            assert len(owner._settled_by_row) == MAX_SETTLED_HISTORY
            assert len(owner._settled_by_target) == MAX_SETTLED_HISTORY

    asyncio.run(scenario())


def test_overlapping_stop_preserves_fault_and_setup_failure_and_15_pair_complete_invariants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies overlapping external `stop()` + child `exit 1` Fault / mid-spawn `stop()` + child `exit 3`
    setup-failed preservation, `request='already-ending'` when 0 stop was delivered, and sticky `request='failed'`
    when force-kill does not recover."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            owner = DirectXlOwner(instance="G-fault-race", spawner=harness.spawner, use_stdin_eof_stop=False)
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"

            # 1a. Overlapping external `stop()` while running child writes stderr Fault and exits `1` (signal delivered
            #     right before child exits `1` without force-kill): preserves `runtime-fault` & `fault_reason`!
            d_f1 = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=5.0)
            c_f1 = await harness.next_child()
            await c_f1.command("set_sigterm", mode="exit", code=1)
            await c_f1.write_stdout(b"vector-xl-ready\n")
            await c_f1.write_stdout(b"[diagnostic] result=timed_out correlation=0x01\n")
            assert await d_f1.wait_ready(timeout_s=scaled(5.0)) is True
            assert await d_f1.wait_diagnostic(timeout_s=scaled(5.0)) is not None
            await c_f1.write_stderr(b"error: XL channel stopped working (device removed)\n")

            stop_f1 = await owner.stop(d_f1.target, timeout_s=scaled(5.0))
            snap_f1 = d_f1.snapshot()
            assert snap_f1.state == "failed"
            assert snap_f1.terminal_reason == "runtime-fault"
            assert snap_f1.exit_code == 1
            assert snap_f1.fault_reason == "error: XL channel stopped working (device removed)"
            assert snap_f1.error == "error: XL channel stopped working (device removed)"
            assert snap_f1.diagnostic_result is not None and snap_f1.diagnostic_result.outcome == "timed_out"
            assert stop_f1.request == "sent"
            assert stop_f1.release == "released"
            assert stop_f1.reason == "runtime-fault"
            assert stop_f1.error == "error: XL channel stopped working (device removed)"

            # 1b. Mid-spawn `stop()` where child has ALREADY exited `3` (`setup-failed`) before `_deliver_cooperative_stop`
            #     runs: 0 calls to `ask_to_stop`, reports `request="already-ending"` (NOT `"sent"`!), and preserves
            #     `setup-failed` + `error`!
            ask_calls = 0
            real_ask = process.ask_to_stop

            def counting_ask(proc_obj: asyncio.subprocess.Process) -> bool:
                nonlocal ask_calls
                ask_calls += 1
                return real_ask(proc_obj)

            monkeypatch.setattr(process, "ask_to_stop", counting_ask)

            spawn_entered = asyncio.Event()
            spawn_release = asyncio.Event()

            @asynccontextmanager
            async def exit3_during_spawn(
                proc_obj: asyncio.subprocess.Process,
                child_obj: ControlledChild,
            ) -> AsyncIterator[None]:
                await child_obj.write_stderr(b"error: expected serial 12345, found 99999\n")
                await child_obj.exit_now(3)
                assert await asyncio.wait_for(process.wait_exit(proc_obj), timeout=scaled(5.0)) == 3
                spawn_entered.set()
                await spawn_release.wait()
                yield

            harness.after_spawn_hook = exit3_during_spawn
            d_mid3 = owner.start(ROW_DIAG, exe, SEL_A1)
            await asyncio.wait_for(spawn_entered.wait(), timeout=scaled(5.0))
            h_mid3 = owner.begin_stop(d_mid3.target, reason="mid-spawn-stop")
            harness.after_spawn_hook = None
            spawn_release.set()

            res_mid3 = await h_mid3.wait(scaled(5.0))
            snap_mid3 = d_mid3.snapshot()
            assert ask_calls == 0
            assert res_mid3.request == "already-ending"
            assert res_mid3.release == "released"
            assert res_mid3.reason == "setup-failed"
            assert res_mid3.exit_code == 3
            assert res_mid3.error == "error: expected serial 12345, found 99999"
            assert snap_mid3.state == "failed"
            assert snap_mid3.terminal_reason == "setup-failed"
            assert snap_mid3.error == "error: expected serial 12345, found 99999"

            # 2. Failed cooperative stop (`ask_to_stop -> False`) WITHOUT force-kill recovery stays `request="failed"`
            #    across subsequent `stop_all()` (never overwritten to `"sent"` or `"already-ending"`), and reaches
            #    `complete=True` once voluntary termination and resource release are confirmed.
            monkeypatch.setattr(process, "ask_to_stop", lambda _p: False)
            real_kill_bounded = process.kill_tree_bounded
            kill_gate = asyncio.Event()

            async def delayed_fail_kill(_p: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                await kill_gate.wait()
                return False

            monkeypatch.setattr(process, "kill_tree_bounded", delayed_fail_kill)
            d_fail_sticky = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=5.0, kill_wait_s=5.0)
            c_fail_sticky = await harness.next_child()
            await c_fail_sticky.ignore_sigterm()
            await c_fail_sticky.write_stdout(b"vector-xl-ready\n")
            assert await d_fail_sticky.wait_ready(timeout_s=scaled(5.0)) is True

            # Trigger failed cooperative stop (`stop_delivery == "failed"`), then call `stop_all()` while in-flight
            # (`action == "already-ending"`) and again after voluntary child exit (with 0 force-kill success):
            assert owner.request_stop(d_fail_sticky.target) is True
            sa_while_alive = await owner.stop_all(timeout_s=0.02)
            assert len(sa_while_alive) == 1
            assert sa_while_alive[0].request == "failed"
            assert sa_while_alive[0].release == "unknown"
            assert _derive_stop_all_complete(sa_while_alive) is False

            await c_fail_sticky.exit_now(0)
            kill_gate.set()
            await d_fail_sticky.wait_closed(timeout_s=scaled(5.0))
            obs_after_voluntary = await owner.observe(d_fail_sticky.target, timeout_s=scaled(2.0))
            assert obs_after_voluntary.request == "failed"
            assert obs_after_voluntary.release == "released"
            assert _derive_stop_all_complete([obs_after_voluntary]) is True

            monkeypatch.setattr(process, "ask_to_stop", real_ask)
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)
            await _verify_clean_recovery(owner, harness)

    asyncio.run(scenario())


def test_callback_exception_safety_timeout_none_and_shutdown_clamping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies `on_state_changed` / `on_terminal` exception safety (`stop_all_gate` unwedged, zero premature
    channel release while child alive), `timeout_s=None` slow-spawn & post-kill wait safety, and
    `shutdown(timeout_s=...)` `output_grace_s` / `kill_wait_s` clamping."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            raise_in_callbacks = True
            live_pid_at_release_check: list[bool] = []
            owner_ref: list[DirectXlOwner] = []

            def BoomStateChanged() -> None:
                if owner_ref:
                    ow = owner_ref[0]
                    settled = ow.last_settled_for_row(ROW_DIAG)
                    if settled is not None and harness.children:
                        if POSIX:
                            live_pid_at_release_check.append(alive(harness.children[-1].pid))
                if raise_in_callbacks:
                    raise RuntimeError("subscriber on_state_changed boom")

            def BoomTerminal(_snap: DirectXlSnapshot) -> None:
                if POSIX and harness.children:
                    live_pid_at_release_check.append(alive(harness.children[-1].pid))
                if raise_in_callbacks:
                    raise RuntimeError("subscriber on_terminal boom")

            owner = DirectXlOwner(
                instance="G-exc-safe",
                spawner=harness.spawner,
                on_state_changed=BoomStateChanged,
                on_terminal=BoomTerminal,
                use_stdin_eof_stop=False,
            )
            owner_ref.append(owner)

            # 1a. Throwing `on_state_changed` inside `stop_all_gate()` NEVER wedges `is_stop_all_active`!
            with owner.stop_all_gate():
                assert owner.is_stop_all_active is True
            assert owner.is_stop_all_active is False

            # 1b. Throwing `on_state_changed` & `on_terminal` across `start()` -> `ready` -> `stop()` NEVER crashes
            #     `_supervise` and NEVER marks `released=True` while the OS child PID is still alive!
            d_boom = owner.start(ROW_DIAG, exe, SEL_A1)
            c_boom = await harness.next_child()
            await c_boom.write_stdout(b"vector-xl-ready\n")
            assert await d_boom.wait_ready(timeout_s=scaled(5.0)) is True
            res_boom = await owner.stop(d_boom.target, timeout_s=scaled(5.0))
            assert res_boom.release == "released" and res_boom.exit_code == 0
            if POSIX:
                assert live_pid_at_release_check and all(is_alive is False for is_alive in live_pid_at_release_check)

            raise_in_callbacks = False
            await _verify_clean_recovery(owner, harness)

            # 2a. `stop(..., timeout_s=None)` during slow spawn exceeding `stop_grace_s + kill_wait_s + output_grace_s`
            #     waits cleanly without fabricating a premature synthetic timeout!
            slow_spawn_entered = asyncio.Event()
            slow_spawn_release = asyncio.Event()

            @asynccontextmanager
            async def slow_spawn_gate() -> AsyncIterator[None]:
                slow_spawn_entered.set()
                await slow_spawn_release.wait()
                yield

            harness.before_spawn_hook = slow_spawn_gate
            d_slow = owner.start(
                ROW_DIAG,
                exe,
                SEL_A1,
                stop_grace_s=0.02,
                kill_wait_s=0.02,
                output_grace_s=0.02,
            )
            await asyncio.wait_for(slow_spawn_entered.wait(), timeout=scaled(5.0))
            stop_none_task = asyncio.create_task(owner.stop(d_slow.target, timeout_s=None))
            await asyncio.sleep(0.10)  # exceeds `0.02 + 0.02 + 0.02` synthetic sum if one were fabricated
            assert not stop_none_task.done()
            harness.before_spawn_hook = None
            slow_spawn_release.set()
            res_slow = await asyncio.wait_for(stop_none_task, timeout=scaled(5.0))
            assert res_slow.release == "released" and res_slow.reason == "stopped"

            # 2b. When `kill_tree_bounded` returns `True` (`force_kill_succeeded=True`) and kernel exit notification
            #     arrives slightly after `kill_wait_s`, `stop(timeout_s=scaled(5.0))` does NOT return a premature
            #     `"release-timeout"` while caller budget remains!
            real_kill_bounded = process.kill_tree_bounded

            async def delayed_reap_kill(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                async def _finish_kill() -> None:
                    await asyncio.sleep(0.08)
                    await real_kill_bounded(proc_obj, timeout_s=1.0)

                asyncio.create_task(_finish_kill())
                return True

            monkeypatch.setattr(process, "kill_tree_bounded", delayed_reap_kill)
            d_reap = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.02, kill_wait_s=0.02)
            c_reap = await harness.next_child()
            await c_reap.ignore_sigterm()
            await c_reap.write_stdout(b"vector-xl-ready\n")
            assert await d_reap.wait_ready(timeout_s=scaled(5.0)) is True
            res_reap = await owner.stop(d_reap.target, timeout_s=scaled(5.0))
            assert res_reap.release == "released"
            assert res_reap.reason == "force-stopped"
            assert res_reap.force_kill_succeeded is True
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)

            # 3. `shutdown(timeout_s=...)` clamps `stop_grace_s`, `kill_wait_s`, AND post-exit `output_grace_s`
            #    pipe drain so an already-exited child with a detached pipe holder settles as `released` within budget!
            owner_clamp = DirectXlOwner(instance="G-shut-clamp", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_clamp = owner_clamp.start(
                ROW_DIAG,
                exe,
                SEL_A1,
                stop_grace_s=30.0,
                kill_wait_s=20.0,
                output_grace_s=20.0,
            )
            c_clamp = await harness.next_child()
            await c_clamp.ignore_sigterm()
            clamp_holder = await c_clamp.spawn_pipe_holder()
            harness.detached_pids.append(clamp_holder)
            await c_clamp.write_stdout(b"vector-xl-ready\n")
            assert await d_clamp.wait_ready(timeout_s=scaled(5.0)) is True

            t0 = time.monotonic()
            clamp_res = await owner_clamp.shutdown(timeout_s=scaled(0.6))
            elapsed = time.monotonic() - t0
            assert len(clamp_res) == 1
            assert clamp_res[0].release == "released"
            assert clamp_res[0].reason == "force-stopped"
            assert elapsed < scaled(3.0)
            if POSIX:
                try:
                    os.kill(clamp_holder, signal.SIGKILL)
                except OSError:
                    pass

            # 4. Zero host path / PID / `argv` leak audit on active snapshots, settled results, and `Refused` payloads:
            owner_priv = DirectXlOwner(instance="G-priv", spawner=harness.spawner, use_stdin_eof_stop=False)
            secret_exe = "/srv/private_host_root/internal_bin/vehicle_sil_diagnostic_xl"
            d_priv = owner_priv.start(ROW_DIAG, secret_exe, SEL_P1)
            c_priv = await harness.next_child()
            await c_priv.write_stdout(b"vector-xl-ready\n")
            assert await d_priv.wait_ready(timeout_s=scaled(5.0)) is True
            live_json = json.dumps(asdict(d_priv.snapshot()))
            with pytest.raises(Refused) as row_ref:
                owner_priv.start(ROW_DIAG, secret_exe, SEL_A1)
            with pytest.raises(Refused) as ch_ref:
                owner_priv.start(ROW_OTHER, secret_exe, SEL_P1)
            stop_priv = await owner_priv.stop(d_priv.target, timeout_s=scaled(5.0))
            stop_json = json.dumps(asdict(stop_priv))
            settled_json = json.dumps(asdict(owner_priv.last_settled(d_priv.target)))  # type: ignore[arg-type]
            refused_blobs = [
                str(row_ref.value),
                json.dumps(row_ref.value.detail),
                str(ch_ref.value),
                json.dumps(ch_ref.value.detail),
            ]
            for forbidden in ("/srv/private_host_root", "internal_bin", str(c_priv.pid), "--expect-xl", "200,0,12345,0"):
                assert forbidden not in live_json
                assert forbidden not in stop_json
                assert forbidden not in settled_json
                for blob in refused_blobs:
                    assert forbidden not in blob

    asyncio.run(scenario())


def test_fast_force_kill_refusal_immediate_unreleased_retry_and_delayed_reap_promotion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies fast `kill_tree_bounded -> False` enters `state='unreleased', allowed_stop=True` immediately
    without waiting `kill_wait_s` (allowing immediate explicit retry `stop()`), delayed kernel reap after a
    succeeding retry preserves `request='failed'` while settling `release='released'` (`complete=True`), and
    duplicate `request_stop()` preserves `request='sent'`."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            real_kill_bounded = process.kill_tree_bounded
            real_ask = process.ask_to_stop

            # 1. Fast `kill_tree_bounded -> False` with a long `kill_wait_s` transitions immediately to
            #    `state="unreleased", allowed_stop=True` without stalling `kill_wait_s`, so an immediate
            #    explicit retry `stop()` runs a second force-kill instead of returning `"already-ending"`.
            kill_calls = 0
            fail_force_kill = True

            async def fast_refusal_then_real_kill(
                proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0
            ) -> bool:
                nonlocal kill_calls
                kill_calls += 1
                if fail_force_kill:
                    return False
                return await real_kill_bounded(proc_obj, timeout_s=timeout_s)

            monkeypatch.setattr(process, "kill_tree_bounded", fast_refusal_then_real_kill)
            owner = DirectXlOwner(instance="G-fast-unrel", spawner=harness.spawner, use_stdin_eof_stop=False)
            long_kill_wait_s = max(10.0, scaled(4.0))
            d_fast = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.03, kill_wait_s=long_kill_wait_s)
            c_fast = await harness.next_child()
            await c_fast.ignore_sigterm()
            await c_fast.write_stdout(b"vector-xl-ready\n")
            assert await d_fast.wait_ready(timeout_s=scaled(5.0)) is True

            # Caller budget (`scaled(1.5)`) is strictly smaller than `long_kill_wait_s`; fast force-kill failure
            # MUST wake immediately in `state="unreleased", allowed_stop=True` rather than stalling `kill_wait_s`.
            res1 = await owner.stop(d_fast.target, timeout_s=scaled(1.5))
            assert kill_calls == 1
            assert res1.request == "sent"
            assert res1.release == "remaining"
            assert res1.reason == "force-kill-failed"
            assert res1.force_kill_attempted is True
            assert res1.force_kill_succeeded is False
            snap_unrel = owner.snapshot(d_fast.target)
            assert snap_unrel is not None
            assert snap_unrel.state == "unreleased"
            assert snap_unrel.allowed_stop is True

            # Immediate explicit retry `stop()` (with 0 intervening sleep) MUST execute a 2nd force-kill and release!
            fail_force_kill = False
            res2 = await owner.stop(d_fast.target, timeout_s=scaled(5.0))
            assert kill_calls == 2
            assert res2.request == "sent"
            assert res2.release == "released"
            assert res2.reason == "force-stopped"
            assert res2.force_kill_attempted is True
            assert res2.force_kill_succeeded is True
            assert owner.reserved_channels() == frozenset()

            # 2. Failed cooperative stop (`ask_to_stop -> False`) + 1st force-kill failure -> explicit retry
            #    where `kill_tree_bounded -> True` succeeds, even when kernel reap finishes AFTER `kill_wait_s`,
            #    still promotes `request` from `"failed"` to `"sent"` (`complete=True`).
            monkeypatch.setattr(process, "ask_to_stop", lambda _p: False)
            retry_attempt = 0

            async def fail_first_then_delayed_reap_kill(
                proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0
            ) -> bool:
                nonlocal retry_attempt
                retry_attempt += 1
                if retry_attempt == 1:
                    return False

                async def _delayed_reap() -> None:
                    await asyncio.sleep(0.08)  # exceeds `kill_wait_s=0.02` so reap lands after `rem_wait`
                    await real_kill_bounded(proc_obj, timeout_s=1.0)

                asyncio.create_task(_delayed_reap())
                return True

            monkeypatch.setattr(process, "kill_tree_bounded", fail_first_then_delayed_reap_kill)
            d_delayed = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.02, kill_wait_s=0.02)
            c_delayed = await harness.next_child()
            await c_delayed.ignore_sigterm()
            await c_delayed.write_stdout(b"vector-xl-ready\n")
            assert await d_delayed.wait_ready(timeout_s=scaled(5.0)) is True

            first_fail = await owner.stop(d_delayed.target, timeout_s=scaled(5.0))
            assert first_fail.request == "failed"
            assert first_fail.release == "remaining"
            assert first_fail.reason == "stop-failed"
            assert _derive_stop_all_complete([first_fail]) is False
            assert d_delayed.snapshot().state == "unreleased"

            retry_results = await owner.stop_all(timeout_s=scaled(5.0))
            assert retry_attempt == 2
            assert len(retry_results) == 1
            assert retry_results[0].request == "failed"
            assert retry_results[0].release == "released"
            assert retry_results[0].reason == "force-stopped"
            assert retry_results[0].force_kill_succeeded is True
            assert _derive_stop_all_complete(retry_results) is True

            # 3. Duplicate `request_stop()` while stopping preserves `request == "sent"` on `observe()`.
            monkeypatch.setattr(process, "ask_to_stop", real_ask)
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)
            d_dup = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=5.0)
            c_dup = await harness.next_child()
            await c_dup.ignore_sigterm()
            await c_dup.write_stdout(b"vector-xl-ready\n")
            assert await d_dup.wait_ready(timeout_s=scaled(5.0)) is True
            assert owner.request_stop(d_dup.target, reason="first-stop") is True
            assert owner.request_stop(d_dup.target, reason="duplicate-stop") is True
            obs_mid = await owner.observe(d_dup.target, timeout_s=0.01)
            assert obs_mid.request == "sent"
            await c_dup.exit_now(0)
            obs_done = await owner.observe(d_dup.target, timeout_s=scaled(5.0))
            assert obs_done.request == "sent" and obs_done.release == "released"

    asyncio.run(scenario())


def test_kill_all_no_retry_spin_windows_sibling_isolation_and_post_exit_pipe_drain_interrupt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies `shutdown()` -> `kill_all()` does not spin in a retry loop when force-kill fails, mocked-Windows
    `kill_tree` `PermissionError` on `D1` during `kill_all()` still kills sibling `D2`, and post-exit
    `output_grace_s` pipe drain is immediately clamped by `shutdown(timeout_s=...)` and interrupted by `kill_all()`."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            real_kill_bounded = process.kill_tree_bounded
            real_kill_tree = process.kill_tree

            # 1. `shutdown()` -> `kill_all()` when `kill_tree_bounded -> False` triggers at most ONE retry pass
            #    and parks passively in `state="unreleased"` with zero infinite spin.
            kb_calls = 0
            cb_calls = 0

            async def always_fail_kb(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                nonlocal kb_calls
                kb_calls += 1
                await asyncio.sleep(0)
                if kb_calls > 8:
                    real_kill_tree(proc_obj)
                    return True
                return False

            def count_cb() -> None:
                nonlocal cb_calls
                cb_calls += 1

            monkeypatch.setattr(process, "kill_tree_bounded", always_fail_kb)
            monkeypatch.setattr(process, "kill_tree", lambda _p: None)
            ow_spin = DirectXlOwner(
                instance="G-no-spin",
                spawner=harness.spawner,
                on_state_changed=count_cb,
                use_stdin_eof_stop=False,
            )
            d_spin = ow_spin.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.02, kill_wait_s=0.02)
            c_spin = await harness.next_child()
            await c_spin.ignore_sigterm()
            await c_spin.write_stdout(b"vector-xl-ready\n")
            assert await d_spin.wait_ready(timeout_s=scaled(5.0)) is True

            await ow_spin.shutdown(timeout_s=0.04)
            obs_after_sh = await ow_spin.observe(d_spin.target, timeout_s=scaled(2.0))
            assert obs_after_sh.release == "remaining"
            assert d_spin.snapshot().state == "unreleased"

            kb0, cb0 = kb_calls, cb_calls
            ow_spin.kill_all()
            obs_after_ka = await ow_spin.observe(d_spin.target, timeout_s=scaled(2.0))
            assert obs_after_ka.release == "remaining"
            await asyncio.sleep(0.15)
            assert kb_calls - kb0 == 1
            assert cb_calls - cb0 <= 4
            assert d_spin.snapshot().state == "unreleased"

            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)
            monkeypatch.setattr(process, "kill_tree", real_kill_tree)
            real_kill_tree(harness.spawned_procs[-1])
            await d_spin.wait_closed(timeout_s=scaled(5.0))

            # Also verify an internal `startup-timeout` already latched before `kill_all()` preserves
            # `state="failed", terminal_reason="startup-timeout"` (`stop_kind == "internal"`).
            clock_to = ManualClock(9000.0)
            ow_to = DirectXlOwner(
                instance="G-to-killall",
                spawner=harness.spawner,
                clock=clock_to,
                use_stdin_eof_stop=False,
            )
            d_to = ow_to.start(ROW_DIAG, exe, SEL_A1, start_timeout_s=0.05, stop_grace_s=10.0)
            c_to = await harness.next_child()
            await c_to.ignore_sigterm()
            clock_to.advance(0.10)
            await asyncio.wait_for(c_to.sigterm_event.wait(), timeout=scaled(5.0))
            ow_to.kill_all()
            closed_to = await d_to.wait_closed(timeout_s=scaled(5.0))
            assert closed_to.state == "failed"
            assert closed_to.terminal_reason == "startup-timeout"

            # 2. Mocked-Windows `kill_tree` `PermissionError` on `D1` during `kill_all()` never aborts sibling `D2`:
            ow_win = DirectXlOwner(instance="G-win-sib", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_w1 = ow_win.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=30.0)
            c_w1 = await harness.next_child()
            proc_w1 = harness.spawned_procs[-1]
            await c_w1.ignore_sigterm()
            await c_w1.write_stdout(b"vector-xl-ready\n")
            assert await d_w1.wait_ready(timeout_s=scaled(5.0)) is True

            d_w2 = ow_win.start(ROW_OTHER, exe, SEL_B1, stop_grace_s=30.0)
            c_w2 = await harness.next_child()
            proc_w2 = harness.spawned_procs[-1]
            await c_w2.ignore_sigterm()
            await c_w2.write_stdout(b"vector-xl-ready\n")
            assert await d_w2.wait_ready(timeout_s=scaled(5.0)) is True

            real_w1_kill = proc_w1.kill
            real_w2_kill = proc_w2.kill

            def deny_w1_kill() -> None:
                raise PermissionError("WinError 5: Access is denied")

            def kill_w2_group() -> None:
                if POSIX:
                    try:
                        os.killpg(proc_w2.pid, signal.SIGUSR1)
                    except OSError:
                        real_w2_kill()
                else:
                    real_w2_kill()

            def failing_taskkill(*_args: Any, **_kwargs: Any) -> Any:
                raise OSError("taskkill unavailable")

            proc_w1.kill = deny_w1_kill  # type: ignore[method-assign]
            proc_w2.kill = kill_w2_group  # type: ignore[method-assign]
            monkeypatch.setattr(process, "WINDOWS", True)
            monkeypatch.setattr(process.subprocess, "run", failing_taskkill)
            monkeypatch.setattr(
                process,
                "kill_tree_bounded",
                lambda p, timeout_s=2.0: asyncio.sleep(0, result=(p is not proc_w1)),
            )

            # `kill_all()` MUST NOT raise despite `D1` raising `OSError` + `PermissionError`, and MUST kill `D2`!
            ow_win.kill_all()
            assert d_w1._record.stop_reason == "kill-all"
            assert d_w1._record.force_kill_attempted is True
            closed_w2 = await d_w2.wait_closed(timeout_s=scaled(5.0))
            assert closed_w2.released is True
            assert closed_w2.state == "ended"
            assert closed_w2.terminal_reason == "force-stopped"

            proc_w1.kill = real_w1_kill  # type: ignore[method-assign]
            proc_w2.kill = real_w2_kill  # type: ignore[method-assign]
            monkeypatch.setattr(process, "WINDOWS", not POSIX)
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)
            real_kill_tree(proc_w1)
            await d_w1.wait_closed(timeout_s=scaled(5.0))

            # 3a. `shutdown(timeout_s=...)` invoked AFTER `proc` already exited (`rc=0`) while a detached descendant
            #     holds inherited `stdout` open during `output_grace_s=20.0` clamps the drain immediately and returns
            #     `release="released"` (`0` reserved channels)!
            ow_post_sh = DirectXlOwner(instance="G-post-drain-sh", spawner=harness.spawner, use_stdin_eof_stop=True)
            d_post_sh = ow_post_sh.start(ROW_DIAG, exe, SEL_A1, output_grace_s=20.0)
            c_post_sh = await harness.next_child()
            proc_post_sh = harness.spawned_procs[-1]
            holder_sh = await c_post_sh.spawn_pipe_holder()
            harness.detached_pids.append(holder_sh)
            await c_post_sh.write_stdout(b"vector-xl-ready\n")
            assert await d_post_sh.wait_ready(timeout_s=scaled(5.0)) is True

            assert ow_post_sh.request_stop(d_post_sh.target, reason="row-stop") is True
            assert await asyncio.wait_for(process.wait_exit(proc_post_sh), timeout=scaled(5.0)) == 0
            await asyncio.sleep(0.01)  # enter post-exit `output_grace_s` drain
            assert process.has_exited(proc_post_sh) is True
            assert ow_post_sh.snapshot(d_post_sh.target) is not None
            assert ow_post_sh.snapshot(d_post_sh.target).state == "stopping"  # type: ignore[union-attr]
            assert SEL_A1.channel_key in ow_post_sh.reserved_channels()

            t_sh0 = time.monotonic()
            post_sh_res = await ow_post_sh.shutdown(timeout_s=scaled(0.25))
            sh_dt = time.monotonic() - t_sh0
            assert len(post_sh_res) == 1
            assert post_sh_res[0].release == "released"
            assert post_sh_res[0].reason == "stopped"
            assert post_sh_res[0].exit_code == 0
            assert ow_post_sh.reserved_channels() == frozenset()
            assert sh_dt < scaled(3.0)
            if POSIX:
                try:
                    os.kill(holder_sh, signal.SIGKILL)
                except OSError:
                    pass

            # 3b. `kill_all()` invoked AFTER `proc` already exited (`rc=0`) while a detached descendant holds
            #     inherited `stdout` open during `output_grace_s=20.0` interrupts the drain immediately!
            ow_post_ka = DirectXlOwner(instance="G-post-drain-ka", spawner=harness.spawner, use_stdin_eof_stop=True)
            d_post_ka = ow_post_ka.start(ROW_DIAG, exe, SEL_A1, output_grace_s=20.0)
            c_post_ka = await harness.next_child()
            proc_post_ka = harness.spawned_procs[-1]
            holder_ka = await c_post_ka.spawn_pipe_holder()
            harness.detached_pids.append(holder_ka)
            await c_post_ka.write_stdout(b"vector-xl-ready\n")
            assert await d_post_ka.wait_ready(timeout_s=scaled(5.0)) is True

            await c_post_ka.exit_now(0)
            assert await asyncio.wait_for(process.wait_exit(proc_post_ka), timeout=scaled(5.0)) == 0
            await asyncio.sleep(0.01)
            assert ow_post_ka.snapshot(d_post_ka.target) is not None
            assert SEL_A1.channel_key in ow_post_ka.reserved_channels()

            ow_post_ka.kill_all()
            closed_post_ka = await d_post_ka.wait_closed(timeout_s=scaled(2.0))
            assert closed_post_ka.released is True
            assert ow_post_ka.reserved_channels() == frozenset()
            obs_post_ka = await ow_post_ka.observe(d_post_ka.target, timeout_s=scaled(2.0))
            assert obs_post_ka.release == "released"
            if POSIX:
                try:
                    os.kill(holder_ka, signal.SIGKILL)
                except OSError:
                    pass

    asyncio.run(scenario())


def test_failed_force_kill_exit_preservation_late_fault_teardown_crash_signals_and_custom_spawner_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies failed force-kill (`force_kill_succeeded=False`) followed by voluntary `exit 0` preserves
    `force_kill_succeeded=False` (and sticky `request='failed'` when cooperative stop also failed), `unreleased`
    child later exiting `1` with stderr Fault preserves `runtime-fault`, crash signals (`SIGABRT`/`SIGSEGV`)
    during cooperative teardown classify as `runtime-fault`, and non-`OSError` spawner errors settle cleanly."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            real_kill_bounded = process.kill_tree_bounded
            real_ask = process.ask_to_stop
            owner = DirectXlOwner(instance="G-term-preserve", spawner=harness.spawner, use_stdin_eof_stop=False)

            # 1a. First-attempt failed force-kill (`kill_tree_bounded -> False`) followed by voluntary child `exit 0`
            #     preserves `force_kill_attempted=True, force_kill_succeeded=False` and `reason="stopped"` (NOT `"force-stopped"`).
            active_voluntary_child: list[ControlledChild] = []

            async def fail_kill_as_child_exits_zero(
                proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0
            ) -> bool:
                if active_voluntary_child:
                    ch = active_voluntary_child.pop()
                    await ch.exit_now(0)
                    await asyncio.wait_for(process.wait_exit(proc_obj), timeout=scaled(5.0))
                return False

            monkeypatch.setattr(process, "kill_tree_bounded", fail_kill_as_child_exits_zero)
            d_vol1 = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.03, kill_wait_s=0.5)
            c_vol1 = await harness.next_child()
            await c_vol1.ignore_sigterm()
            await c_vol1.write_stdout(b"vector-xl-ready\n")
            assert await d_vol1.wait_ready(timeout_s=scaled(5.0)) is True
            active_voluntary_child.append(c_vol1)

            res_vol1 = await owner.stop(d_vol1.target, timeout_s=scaled(5.0))
            snap_vol1 = d_vol1.snapshot()
            assert res_vol1.request == "sent"
            assert res_vol1.release == "released"
            assert res_vol1.reason == "stopped"
            assert res_vol1.exit_code == 0
            assert res_vol1.force_kill_attempted is True
            assert res_vol1.force_kill_succeeded is False
            assert snap_vol1.state == "ended"
            assert snap_vol1.terminal_reason == "stopped"
            assert snap_vol1.force_kill_attempted is True
            assert snap_vol1.force_kill_succeeded is False

            # 1b. Failed cooperative stop (`ask_to_stop -> False`) + failed 1st force-kill (`unreleased`) +
            #     explicit retry `stop_all()` where retry force-kill ALSO fails (`False`) while child voluntarily exits `0`:
            #     MUST keep `force_kill_succeeded=False` and sticky `request="failed"` while confirming `complete=True`!
            monkeypatch.setattr(process, "ask_to_stop", lambda _p: False)
            d_vol_retry = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.03, kill_wait_s=0.5)
            c_vol_retry = await harness.next_child()
            await c_vol_retry.ignore_sigterm()
            await c_vol_retry.write_stdout(b"vector-xl-ready\n")
            assert await d_vol_retry.wait_ready(timeout_s=scaled(5.0)) is True

            first_unrel = await owner.stop(d_vol_retry.target, timeout_s=scaled(5.0))
            assert first_unrel.request == "failed"
            assert first_unrel.release == "remaining"
            assert d_vol_retry.snapshot().state == "unreleased"

            active_voluntary_child.append(c_vol_retry)
            retry_vol_res = await owner.stop_all(timeout_s=scaled(5.0))
            assert len(retry_vol_res) == 1
            assert retry_vol_res[0].request == "failed"
            assert retry_vol_res[0].release == "released"
            assert retry_vol_res[0].reason == "stopped"
            assert retry_vol_res[0].exit_code == 0
            assert retry_vol_res[0].force_kill_attempted is True
            assert retry_vol_res[0].force_kill_succeeded is False
            assert _derive_stop_all_complete(retry_vol_res) is True
            monkeypatch.setattr(process, "ask_to_stop", real_ask)

            # 2. `unreleased` child (`force_kill_attempted=True, force_kill_succeeded=False`) later exiting `1` with
            #    stderr device Fault preserves `state="failed", terminal_reason="runtime-fault", fault_reason=...`!
            monkeypatch.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
            d_late_fault = owner.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.03, kill_wait_s=0.05)
            c_late_fault = await harness.next_child()
            await c_late_fault.ignore_sigterm()
            await c_late_fault.write_stdout(b"vector-xl-ready\n")
            await c_late_fault.write_stdout(b"[diagnostic] result=timed_out correlation=0x03\n")
            assert await d_late_fault.wait_ready(timeout_s=scaled(5.0)) is True
            assert await d_late_fault.wait_diagnostic(timeout_s=scaled(5.0)) is not None

            unrel_fault_stop = await owner.stop(d_late_fault.target, timeout_s=scaled(5.0))
            assert unrel_fault_stop.release == "remaining"
            assert d_late_fault.snapshot().state == "unreleased"

            await c_late_fault.write_stderr(b"error: XL channel stopped working (device removed)\n")
            await c_late_fault.exit_now(1)
            closed_late_fault = await d_late_fault.wait_closed(timeout_s=scaled(5.0))
            obs_late_fault = await owner.observe(d_late_fault.target, timeout_s=scaled(2.0))
            assert closed_late_fault.state == "failed"
            assert closed_late_fault.terminal_reason == "runtime-fault"
            assert closed_late_fault.exit_code == 1
            assert closed_late_fault.fault_reason == "error: XL channel stopped working (device removed)"
            assert closed_late_fault.error == "error: XL channel stopped working (device removed)"
            assert closed_late_fault.force_kill_attempted is True
            assert closed_late_fault.force_kill_succeeded is False
            assert obs_late_fault.reason == "runtime-fault"
            assert obs_late_fault.error == "error: XL channel stopped working (device removed)"
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)

            # 3. Fatal crash signals (`SIGABRT` under stdin-EOF stop, `SIGSEGV` under `SIGTERM` teardown) with empty
            #    stderr classify as `state="failed", terminal_reason="runtime-fault"`, never `"ended"` / `"stopped"`.
            if POSIX:
                d_abrt = owner.start(ROW_DIAG, exe, SEL_A1, use_stdin_eof_stop=True, stop_grace_s=5.0)
                c_abrt = await harness.next_child()
                await c_abrt.command("set_stdin_eof", mode="signal", code=int(signal.SIGABRT))
                await c_abrt.write_stdout(b"vector-xl-ready\n")
                assert await d_abrt.wait_ready(timeout_s=scaled(5.0)) is True
                res_abrt = await owner.stop(d_abrt.target, timeout_s=scaled(5.0))
                snap_abrt = d_abrt.snapshot()
                assert res_abrt.exit_code == -int(signal.SIGABRT)
                assert res_abrt.reason == "runtime-fault"
                assert snap_abrt.state == "failed"
                assert snap_abrt.terminal_reason == "runtime-fault"
                assert snap_abrt.fault_reason == f"direct diagnostic terminated by signal {int(signal.SIGABRT)}"

                d_segv = owner.start(ROW_DIAG, exe, SEL_A1, use_stdin_eof_stop=False, stop_grace_s=5.0)
                c_segv = await harness.next_child()
                await c_segv.command("set_sigterm", mode="signal", code=int(signal.SIGSEGV))
                await c_segv.write_stdout(b"vector-xl-ready\n")
                assert await d_segv.wait_ready(timeout_s=scaled(5.0)) is True
                res_segv = await owner.stop(d_segv.target, timeout_s=scaled(5.0))
                snap_segv = d_segv.snapshot()
                assert res_segv.exit_code == -int(signal.SIGSEGV)
                assert res_segv.reason == "runtime-fault"
                assert snap_segv.state == "failed"
                assert snap_segv.terminal_reason == "runtime-fault"
                assert snap_segv.fault_reason == f"direct diagnostic terminated by signal {int(signal.SIGSEGV)}"

            # 4. Custom `spawner` raising non-`OSError` (`RuntimeError`) settles cleanly as `spawn-failed`
            #    without leaking internal paths or leaving an unretrieved task exception.
            async def broken_custom_spawner(
                _argv: list[str],
                _cwd: str | os.PathLike[str] | None,
                _stdin: bool,
                _no_window: bool,
            ) -> asyncio.subprocess.Process:
                raise RuntimeError("/srv/private_host_root/spawner_internal_failure")

            ow_bad_spawn = DirectXlOwner(instance="G-bad-spawner", spawner=broken_custom_spawner)
            d_bad_spawn = ow_bad_spawn.start(ROW_DIAG, exe, SEL_A1)
            assert await d_bad_spawn.wait_ready(timeout_s=scaled(5.0)) is False
            closed_bad_spawn = await d_bad_spawn.wait_closed(timeout_s=scaled(5.0))
            assert closed_bad_spawn.released is True
            assert closed_bad_spawn.state == "failed"
            assert closed_bad_spawn.terminal_reason == "spawn-failed"
            assert closed_bad_spawn.error == "RuntimeError"
            assert "/srv/private_host_root" not in json.dumps(asdict(closed_bad_spawn))
            assert ow_bad_spawn.reserved_channels() == frozenset()

            await _verify_clean_recovery(owner, harness)

    asyncio.run(scenario())


def test_post_unreleased_exit_drain_kill_all_delivery_preready_fault_and_clock_gate_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies post-`unreleased` exit clearing during `output_grace_s` drain, `kill_all()` force-kill delivery
    retention across `shutdown() -> kill_all()` overlap and mocked Windows teardown, pre-`ready` non-zero/crash
    fault preservation across overlapping `stop()`, frozen `ManualClock` grace escalation, and tick-0 `stop_all()`
    `ExitStack` gate release."""

    async def scenario() -> None:
        async with mock_child_harness(tmp_path) as harness:
            exe = "/opt/bin/vehicle_sil_diagnostic_xl"
            real_kill_bounded = process.kill_tree_bounded
            real_ask = process.ask_to_stop

            # 1. Post-`unreleased` child exit into `output_grace_s` pipe drain clears `escalation_exhausted`,
            #    transitions `snapshot()` to `state="stopping", allowed_stop=False`, waits for drain settlement in
            #    `observe()` / `DirectXlStopHandle.wait()`, and reports `request="already-ending"` on mid-drain `stop()`.
            monkeypatch.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
            ow_drain = DirectXlOwner(instance="G-unrel-drain", spawner=harness.spawner, use_stdin_eof_stop=False)
            long_drain_s = max(10.0, scaled(4.0))
            d1 = ow_drain.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.02, kill_wait_s=0.02, output_grace_s=long_drain_s)
            c1 = await harness.next_child()
            proc1 = harness.spawned_procs[-1]
            holder_pid = await c1.spawn_pipe_holder()
            harness.detached_pids.append(holder_pid)
            await c1.ignore_sigterm()
            await c1.write_stdout(b"vector-xl-ready\n")
            assert await d1.wait_ready(timeout_s=scaled(5.0)) is True

            h1 = ow_drain.begin_stop(d1.target, reason="first-stop")
            first_wait = await h1.wait(scaled(5.0))
            assert first_wait.release == "remaining"
            assert d1.snapshot().state == "unreleased" and d1.snapshot().allowed_stop is True

            await c1.exit_now(0)
            assert await asyncio.wait_for(process.wait_exit(proc1), timeout=scaled(5.0)) == 0
            for _ in range(50):
                if (s := ow_drain.snapshot(d1.target)) is not None and s.exit_code == 0:
                    break
                await asyncio.sleep(0.005)
            mid_snap = ow_drain.snapshot(d1.target)
            assert mid_snap is not None
            assert mid_snap.state == "stopping"
            assert mid_snap.allowed_stop is False
            assert mid_snap.exit_code == 0

            obs_task = asyncio.create_task(ow_drain.observe(d1.target, timeout_s=scaled(5.0)))
            hw_task = asyncio.create_task(h1.wait(timeout_s=scaled(5.0)))
            await asyncio.sleep(0.02)
            assert not obs_task.done() and not hw_task.done()

            mid_stop_handle = ow_drain.begin_stop(d1.target, reason="stop-during-drain")
            if POSIX:
                with contextlib.suppress(OSError):
                    os.kill(holder_pid, signal.SIGKILL)
            else:
                ow_drain._records_by_target[d1.target].shutdown_deadline = ow_drain._now()
                d1._record.changed.set()

            obs_res = await asyncio.wait_for(obs_task, timeout=scaled(5.0))
            hw_res = await asyncio.wait_for(hw_task, timeout=scaled(5.0))
            mid_stop_res = await mid_stop_handle.wait(scaled(5.0))
            after_stop_res = await ow_drain.stop(d1.target, timeout_s=scaled(5.0))
            assert obs_res.release == "released" and obs_res.reason == "stopped"
            assert hw_res.release == "released" and hw_res.reason == "stopped"
            assert mid_stop_res.request == "already-ending" and mid_stop_res.release == "released"
            assert after_stop_res.request == "already-ending" and after_stop_res.release == "released"
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)

            # 2a. `shutdown()` timing out while `kill_tree_bounded()` is in flight, followed immediately by `kill_all()`,
            #     preserves `force_kill_succeeded=True` and settles as `state="ended", terminal_reason="force-stopped"`.
            in_kb, resume_kb = asyncio.Event(), asyncio.Event()

            async def slow_fail_kb(_p: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                in_kb.set()
                await resume_kb.wait()
                return False

            monkeypatch.setattr(process, "kill_tree_bounded", slow_fail_kb)
            ow_overlap = DirectXlOwner(instance="G-sh-killall", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_ov = ow_overlap.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.02, kill_wait_s=0.5)
            c_ov = await harness.next_child()
            proc_ov = harness.spawned_procs[-1]
            await c_ov.ignore_sigterm()
            await c_ov.write_stdout(b"vector-xl-ready\n")
            assert await d_ov.wait_ready(timeout_s=scaled(5.0)) is True

            sh_task = asyncio.create_task(ow_overlap.shutdown(timeout_s=0.03))
            await asyncio.wait_for(in_kb.wait(), timeout=scaled(5.0))
            await sh_task
            ow_overlap.kill_all()
            await asyncio.wait_for(process.wait_exit(proc_ov), timeout=scaled(5.0))
            resume_kb.set()
            closed_ov = await d_ov.wait_closed(timeout_s=scaled(5.0))
            assert closed_ov.state == "ended"
            assert closed_ov.terminal_reason == "force-stopped"
            assert closed_ov.fault_reason is None
            assert closed_ov.force_kill_succeeded is True
            monkeypatch.setattr(process, "kill_tree_bounded", real_kill_bounded)

            # 2b. Mocked-Windows `kill_all()` where `kill_tree()` kills the child via `proc.kill()` before IOCP sets
            #     `returncode`, and subsequent `kill_tree_bounded()` sees `taskkill` rc=128 + `WinError 5`:
            if POSIX:
                with monkeypatch.context() as m:
                    orig_cse = asyncio.create_subprocess_exec

                    async def win_spawner(
                        argv: list[str],
                        cwd: str | os.PathLike[str] | None,
                        stdin: bool,
                        no_window: bool,
                    ) -> asyncio.subprocess.Process:
                        m.setattr(process, "WINDOWS", False)
                        p = await harness.spawner(argv, cwd, stdin, no_window)
                        killed = False

                        def win32_kill() -> None:
                            nonlocal killed
                            if not killed:
                                killed = True
                                os.killpg(p.pid, signal.SIGUSR1)
                            else:
                                raise PermissionError("WinError 5: Access is denied")

                        p.kill = win32_kill  # type: ignore[method-assign]
                        m.setattr(process, "WINDOWS", True)
                        return p

                    class _FakeTk128:
                        returncode = 128
                        _transport = None

                        def kill(self) -> None:
                            pass

                        async def wait(self) -> int:
                            return 128

                    m.setattr(process.subprocess, "run", lambda *_a, **_kw: SimpleNamespace(returncode=1))
                    m.setattr(
                        asyncio,
                        "create_subprocess_exec",
                        lambda *a, **kw: asyncio.sleep(0, result=_FakeTk128())
                        if (a and a[0] == "taskkill")
                        else orig_cse(*a, **kw),
                    )
                    ow_win_ka = DirectXlOwner(instance="G-win-ka", spawner=win_spawner, use_stdin_eof_stop=False)
                    d_wka = ow_win_ka.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=30.0)
                    c_wka = await harness.next_child()
                    await c_wka.ignore_sigterm()
                    await c_wka.write_stdout(b"vector-xl-ready\n")
                    assert await d_wka.wait_ready(timeout_s=scaled(5.0)) is True
                    ow_win_ka.kill_all()
                    closed_wka = await d_wka.wait_closed(timeout_s=scaled(5.0))
                    assert closed_wka.state == "ended"
                    assert closed_wka.terminal_reason == "force-stopped"
                    assert closed_wka.fault_reason is None
                    assert closed_wka.force_kill_succeeded is True

            # 2c. When `kill_all()` force-kill genuinely fails (`PermissionError` while alive) and the child exits `1`
            #     with a device-loss Fault, `force_kill_succeeded` remains `False` and `runtime-fault` is preserved.
            with monkeypatch.context() as m:
                m.setattr(process, "kill_tree", lambda _p: False)
                m.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
                ow_ka_fault = DirectXlOwner(instance="G-ka-fault", spawner=harness.spawner, use_stdin_eof_stop=False)
                d_kaf = ow_ka_fault.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=30.0, kill_wait_s=0.05)
                c_kaf = await harness.next_child()
                await c_kaf.ignore_sigterm()
                await c_kaf.write_stdout(b"vector-xl-ready\n")
                assert await d_kaf.wait_ready(timeout_s=scaled(5.0)) is True
                ow_ka_fault.kill_all()
                await c_kaf.write_stderr(b"error: device lost before kill\n")
                await c_kaf.exit_now(1)
                closed_kaf = await d_kaf.wait_closed(timeout_s=scaled(5.0))
                assert closed_kaf.state == "failed"
                assert closed_kaf.terminal_reason == "runtime-fault"
                assert closed_kaf.fault_reason == "error: device lost before kill"
                assert closed_kaf.force_kill_succeeded is False
                assert (await ow_ka_fault.observe(d_kaf.target, timeout_s=scaled(2.0))).request == "failed"

            # 3. Pre-`ready` `exit 1` device fault & pre-`ready` `SIGSEGV` crash overlapping `stop()` / mid-spawn
            #    `begin_stop()` preserve `state="failed", terminal_reason="exited-before-ready"` and `error`.
            ow_pre = DirectXlOwner(instance="G-preready-fault", spawner=harness.spawner, use_stdin_eof_stop=False)
            ask_calls = 0

            def counting_ask(proc_obj: asyncio.subprocess.Process) -> bool:
                nonlocal ask_calls
                ask_calls += 1
                return real_ask(proc_obj)

            monkeypatch.setattr(process, "ask_to_stop", counting_ask)
            spawn_entered, spawn_release = asyncio.Event(), asyncio.Event()

            @asynccontextmanager
            async def exit1_during_spawn(
                proc_obj: asyncio.subprocess.Process,
                child_obj: ControlledChild,
            ) -> AsyncIterator[None]:
                await child_obj.write_stderr(b"error: XL channel stopped working (device removed)\n")
                await child_obj.exit_now(1)
                assert await asyncio.wait_for(process.wait_exit(proc_obj), timeout=scaled(5.0)) == 1
                spawn_entered.set()
                await spawn_release.wait()
                yield

            harness.after_spawn_hook = exit1_during_spawn
            d_mid1 = ow_pre.start(ROW_DIAG, exe, SEL_A1)
            await asyncio.wait_for(spawn_entered.wait(), timeout=scaled(5.0))
            h_mid1 = ow_pre.begin_stop(d_mid1.target, reason="mid-spawn-stop")
            harness.after_spawn_hook = None
            spawn_release.set()

            res_mid1 = await h_mid1.wait(scaled(5.0))
            snap_mid1 = d_mid1.snapshot()
            assert ask_calls == 0
            assert res_mid1.request == "already-ending"
            assert res_mid1.release == "released"
            assert res_mid1.reason == "exited-before-ready"
            assert res_mid1.exit_code == 1
            assert res_mid1.error == "error: XL channel stopped working (device removed)"
            assert snap_mid1.state == "failed"
            assert snap_mid1.terminal_reason == "exited-before-ready"
            assert snap_mid1.error == "error: XL channel stopped working (device removed)"
            monkeypatch.setattr(process, "ask_to_stop", real_ask)

            if POSIX:
                d_pre_segv = ow_pre.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=5.0)
                c_pre_segv = await harness.next_child()
                await c_pre_segv.command("set_sigterm", mode="signal", code=int(signal.SIGSEGV))
                res_pre_segv = await ow_pre.stop(d_pre_segv.target, timeout_s=scaled(5.0))
                snap_pre_segv = d_pre_segv.snapshot()
                assert res_pre_segv.exit_code == -int(signal.SIGSEGV)
                assert res_pre_segv.reason == "exited-before-ready"
                assert snap_pre_segv.state == "failed"
                assert snap_pre_segv.terminal_reason == "exited-before-ready"
                assert snap_pre_segv.error == f"direct diagnostic terminated by signal {int(signal.SIGSEGV)} before ready"

            # 4. Frozen `ManualClock` escalates cleanly on a non-cooperative child without advancing `clock`, and
            #    tick-0 external cancellation of `stop_all()`'s internal `batch_task` unconditionally closes `ExitStack`.
            frozen_clock = ManualClock(4200.0)
            ow_frozen = DirectXlOwner(
                instance="G-frozen-clock",
                spawner=harness.spawner,
                clock=frozen_clock,
                use_stdin_eof_stop=False,
            )
            d_fr = ow_frozen.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=0.03, kill_wait_s=scaled(2.0))
            c_fr = await harness.next_child()
            await c_fr.ignore_sigterm()
            await c_fr.write_stdout(b"vector-xl-ready\n")
            assert await d_fr.wait_ready(timeout_s=scaled(5.0)) is True
            res_fr = await asyncio.wait_for(ow_frozen.stop(d_fr.target, timeout_s=scaled(5.0)), timeout=scaled(5.0))
            assert res_fr.release == "released" and res_fr.reason == "force-stopped"

            ow_tick0 = DirectXlOwner(instance="G-tick0-gate", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_t0 = ow_tick0.start(ROW_DIAG, exe, SEL_A1, stop_grace_s=30.0)
            c_t0 = await harness.next_child()
            await c_t0.ignore_sigterm()
            await c_t0.write_stdout(b"vector-xl-ready\n")
            assert await d_t0.wait_ready(timeout_s=scaled(5.0)) is True

            real_create_task = asyncio.create_task

            def cancel_batch_on_tick0(coro: Any, *args: Any, **kwargs: Any) -> asyncio.Task[Any]:
                task = real_create_task(coro, *args, **kwargs)
                if getattr(coro, "__qualname__", "").endswith("._finish_batch"):
                    task.cancel()
                return task

            with monkeypatch.context() as m:
                m.setattr(asyncio, "create_task", cancel_batch_on_tick0)
                with pytest.raises(asyncio.CancelledError):
                    await ow_tick0.stop_all(timeout_s=scaled(5.0))
            assert ow_tick0.is_stop_all_active is False
            ow_tick0.kill_all()
            await d_t0.wait_closed(timeout_s=scaled(5.0))

    asyncio.run(scenario())


@pytest.mark.skipif(not POSIX, reason="POSIX executable script with default process.start spawner")
def test_default_spawner_end_to_end_stdin_eof_and_sigterm_paths(tmp_path: Path) -> None:
    """Verifies `DirectXlOwner` using its unmodified default `process.start` spawner (`spawner=None`)."""
    script = tmp_path / "direct_xl_stub_bin"
    tmp_script = tmp_path / "direct_xl_stub_bin.tmp"
    with open(tmp_script, "w", encoding="utf-8") as fh:
        fh.write(
            f"#!{sys.executable} -S\n"
            "import os, signal, sys, time\n"
            "args = sys.argv[1:]\n"
            "has_sigwait = hasattr(signal, 'pthread_sigmask') and hasattr(signal, 'sigwait')\n"
            "stop = [False]\n"
            "if '--stop-on-stdin-eof' not in args:\n"
            "    if has_sigwait:\n"
            "        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})\n"
            "    else:\n"
            "        signal.signal(signal.SIGTERM, lambda *_: stop.__setitem__(0, True))\n"
            "sys.stdout.write('vector-xl-ready\\n')\n"
            "sys.stdout.flush()\n"
            "if '--stop-on-stdin-eof' in args:\n"
            "    sys.stdin.buffer.read()\n"
            "    os._exit(0)\n"
            "if has_sigwait:\n"
            "    signal.sigwait({signal.SIGTERM})\n"
            "    os._exit(0)\n"
            "while not stop[0]:\n"
            "    time.sleep(0.01)\n"
            "os._exit(0)\n"
        )
        fh.flush()
    os.chmod(tmp_script, 0o755)
    os.replace(tmp_script, script)

    async def scenario() -> None:
        owner = DirectXlOwner(instance="G-default")
        for use_eof in (False, True):
            d = owner.start(ROW_DIAG, script, SEL_A1, use_stdin_eof_stop=use_eof)
            assert await d.wait_ready(timeout_s=scaled(5.0)) is True
            res = await owner.stop(d.target, timeout_s=scaled(5.0))
            assert res.request == "sent" and res.release == "released" and res.exit_code == 0

    asyncio.run(scenario())


def _write_atomic_executable(path: Path, source: str) -> Path:
    tmp = path.with_name(f"{path.name}.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(source)
        fh.flush()
    os.chmod(tmp, 0o755)
    os.replace(tmp, path)
    return path


@pytest.mark.skipif(not POSIX, reason="POSIX real process-group zombie and inherited-pipe semantics")
def test_posix_escalation_zombie_races_both_orders_and_same_group_inherited_pipes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verifies real-OS POSIX escalation/kill_all ordering against zombie self-exits (fault exit 1 with/without stderr,
    cooperative exit 0 / SIGTERM, setup/usage exit 3/4, SIGSEGV, real SIGKILL, retry request promotion vs zombie exit 0)
    and same-group inherited-pipe descendant cleanup + D_next isolation on the default spawner."""

    # 1. Default `process.start` spawner with a same-group forked grandchild holding inherited stdout/stderr open
    #    while ignoring SIGTERM: `stop()` observes direct child exit 0 before pipe EOF, SIGKILLs the remaining group,
    #    releases reservation, and allows immediate `D_next` on the exact same row & channel without interference!
    same_group_bin = _write_atomic_executable(
        tmp_path / "same_group_pipe_holder",
        f"#!{sys.executable} -S\n"
        "import os, signal, sys, time\n"
        "desc_path = os.environ['DIRECT_XL_DESC_PID_FILE']\n"
        "tmp_path = desc_path + '.tmp'\n"
        "pid = os.fork()\n"
        "if pid == 0:\n"
        "    signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        "    with open(tmp_path, 'w', encoding='utf-8') as fh:\n"
        "        fh.write(str(os.getpid()))\n"
        "        fh.flush()\n"
        "    os.replace(tmp_path, desc_path)\n"
        "    time.sleep(30.0)\n"
        "    try:\n"
        "        os.write(1, b'vector-xl-ready\\n[diagnostic] result=succeeded correlation=0xEE\\n')\n"
        "        os.write(2, b'error: stale grandchild interference\\n')\n"
        "    except OSError:\n"
        "        pass\n"
        "    os._exit(0)\n"
        "while not os.path.exists(desc_path):\n"
        "    time.sleep(0.001)\n"
        "signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})\n"
        "sys.stdout.write('vector-xl-ready\\n')\n"
        "sys.stdout.flush()\n"
        "signal.sigwait({signal.SIGTERM})\n"
        "os._exit(0)\n",
    )
    clean_bin = _write_atomic_executable(
        tmp_path / "clean_successor_bin",
        f"#!{sys.executable} -S\n"
        "import os, signal, sys\n"
        "signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})\n"
        "sys.stdout.write('vector-xl-ready\\n[diagnostic] result=timed_out correlation=0x05\\n')\n"
        "sys.stdout.flush()\n"
        "signal.sigwait({signal.SIGTERM})\n"
        "os._exit(0)\n",
    )

    def _wait_zombie(pg: int, deadline: float) -> None:
        stat_path = Path(f"/proc/{pg}/stat")
        while time.monotonic() < deadline and stat_path.exists():
            try:
                txt = stat_path.read_text(encoding="utf-8")
                rparen = txt.rfind(")")
                if rparen > 0 and txt[rparen + 2 : rparen + 3] == "Z":
                    return
            except OSError:
                return
            time.sleep(0.0005)

    async def scenario() -> None:
        desc_file = tmp_path / "desc.pid"
        monkeypatch.setenv("DIRECT_XL_DESC_PID_FILE", str(desc_file))
        owner_inh = DirectXlOwner(instance="G-inh-group", cwd=tmp_path, output_grace_s=0.02)
        d_inh = owner_inh.start(ROW_DIAG, same_group_bin, SEL_A2, stop_grace_s=0.05)
        desc_pid: int | None = None
        try:
            assert await d_inh.wait_ready(timeout_s=scaled(5.0)) is True
            desc_pid = int(desc_file.read_text(encoding="utf-8").strip())
            stop_inh = await owner_inh.stop(d_inh.target, timeout_s=scaled(2.0))
            assert stop_inh.exit_code == 0
            assert stop_inh.release == "released"
            assert stop_inh.reason == "stopped"
            assert owner_inh.reserved_channels() == frozenset()

            # Start `D_next` on the exact same row and channel immediately and verify zero old-descendant interference.
            d_next = owner_inh.start(ROW_DIAG, clean_bin, SEL_A2, stop_grace_s=0.05)
            assert await d_next.wait_ready(timeout_s=scaled(5.0)) is True
            diag_next = await d_next.wait_diagnostic(timeout_s=scaled(5.0))
            assert diag_next == DirectXlDiagnosticResult(outcome="timed_out", correlation=5, correlation_hex="0x05")
            assert d_next.snapshot().error is None
            res_next = await owner_inh.stop(d_next.target, timeout_s=scaled(2.0))
            assert res_next.release == "released" and res_next.exit_code == 0
        finally:
            owner_inh.kill_all()
            if desc_pid is not None:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(desc_pid, signal.SIGKILL)
            await d_inh.wait_closed(timeout_s=scaled(2.0))
        monkeypatch.delenv("DIRECT_XL_DESC_PID_FILE", raising=False)

        # 2. Real POSIX child racing at the `os.killpg(pg, SIGKILL)` syscall boundary (unmodified `os.killpg` return
        #    value!) in BOTH orders across post-ready runtime fault (with and without stderr), cooperative exit 0,
        #    cooperative SIGTERM death, pre-ready exit 3/4, and genuine SIGKILL:
        race_bin = _write_atomic_executable(
            tmp_path / "escalation_race_bin",
            f"#!{sys.executable} -S\n"
            "import os, signal, sys, time\n"
            "mode = os.environ['RACE_CHILD_MODE']\n"
            "gate = os.environ['RACE_GATE_FILE']\n"
            "err_line = os.environ.get('RACE_STDERR_LINE', '')\n"
            "emit_ready = os.environ.get('RACE_EMIT_READY', '1') == '1'\n"
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
            "if emit_ready:\n"
            "    sys.stdout.write('vector-xl-ready\\n')\n"
            "    sys.stdout.flush()\n"
            "else:\n"
            "    armed = gate + '.armed'\n"
            "    with open(armed + '.tmp', 'w', encoding='utf-8') as fh:\n"
            "        fh.write('1'); fh.flush()\n"
            "    os.replace(armed + '.tmp', armed)\n"
            "while not os.path.exists(gate):\n"
            "    time.sleep(0.0005)\n"
            "if err_line:\n"
            "    sys.stderr.write(err_line + '\\n')\n"
            "    sys.stderr.flush()\n"
            "    flushed = gate + '.err'\n"
            "    with open(flushed + '.tmp', 'w', encoding='utf-8') as ef:\n"
            "        ef.write('1'); ef.flush()\n"
            "    os.replace(flushed + '.tmp', flushed)\n"
            "if mode == 'stay_alive':\n"
            "    time.sleep(30.0)\n"
            "if mode == 'sigterm_self':\n"
            "    signal.signal(signal.SIGTERM, signal.SIG_DFL)\n"
            "    os.kill(os.getpid(), signal.SIGTERM)\n"
            "    time.sleep(5.0)\n"
            "sys.exit(int(mode))\n",
        )

        real_killpg = os.killpg
        case_idx = 0

        async def run_escalation_case(
            *,
            mode: str,
            err_line: str,
            emit_ready: bool,
            trigger_before_escalation: bool,
            use_kill_all: bool = False,
        ) -> tuple[DirectXlStopResult, DirectXlSnapshot]:
            nonlocal case_idx
            case_idx += 1
            gate_file = tmp_path / f"gate_{case_idx}"
            armed_file = Path(f"{gate_file}.armed")
            monkeypatch.setenv("RACE_CHILD_MODE", mode)
            monkeypatch.setenv("RACE_GATE_FILE", str(gate_file))
            monkeypatch.setenv("RACE_STDERR_LINE", err_line)
            monkeypatch.setenv("RACE_EMIT_READY", "1" if emit_ready else "0")

            ow = DirectXlOwner(instance=f"G-race-{case_idx}", cwd=tmp_path, use_stdin_eof_stop=False)
            d = ow.start(ROW_DIAG, race_bin, SEL_A2, stop_grace_s=0.02)
            if emit_ready:
                assert await d.wait_ready(timeout_s=scaled(5.0)) is True
            else:
                deadline = time.monotonic() + scaled(5.0)
                while not armed_file.exists() and time.monotonic() < deadline:
                    await asyncio.sleep(0.002)
                assert armed_file.exists()

            def delayed_killpg(pg: int, sig: int) -> None:
                if sig == signal.SIGKILL and not gate_file.exists():
                    gate_file.write_text("go", encoding="utf-8")
                    if mode != "stay_alive":
                        _wait_zombie(pg, time.monotonic() + scaled(2.0))
                    elif err_line:
                        err_marker = Path(f"{gate_file}.err")
                        dl = time.monotonic() + scaled(2.0)
                        while not err_marker.exists() and time.monotonic() < dl:
                            time.sleep(0.0005)
                real_killpg(pg, sig)

            try:
                with monkeypatch.context() as m:
                    m.setattr(os, "killpg", delayed_killpg)
                    if use_kill_all:
                        if trigger_before_escalation:
                            gate_file.write_text("go", encoding="utf-8")
                            proc_obj = d._record.proc
                            assert proc_obj is not None
                            _wait_zombie(proc_obj.pid, time.monotonic() + scaled(2.0))
                        ow.kill_all()
                        snap = await d.wait_closed(timeout_s=scaled(5.0))
                        res = await ow.observe(d.target, timeout_s=scaled(2.0))
                    else:
                        h = ow.begin_stop(d.target)
                        if trigger_before_escalation:
                            gate_file.write_text("go", encoding="utf-8")
                        res = await h.wait(scaled(5.0))
                        snap = d.snapshot()
                return res, snap
            finally:
                gate_file.write_text("go", encoding="utf-8")
                ow.kill_all()
                await d.wait_closed(timeout_s=scaled(5.0))

        # 2a. Post-ready runtime fault (`exit 1` with stderr): control (`None`) AND escalation zombie race (`False`)
        #     AND `kill_all()` zombie race (`False`) all preserve `failed` / `runtime-fault` / `'Fault: XL port lost'`.
        ctrl_res, ctrl_snap = await run_escalation_case(
            mode="1", err_line="Fault: XL port lost", emit_ready=True, trigger_before_escalation=True
        )
        assert (ctrl_res.exit_code, ctrl_res.force_kill_succeeded, ctrl_res.release) == (1, None, "released")
        assert (ctrl_snap.state, ctrl_snap.terminal_reason, ctrl_snap.error) == (
            "failed",
            "runtime-fault",
            "Fault: XL port lost",
        )
        for via_kill_all in (False, True):
            race_res, race_snap = await run_escalation_case(
                mode="1",
                err_line="Fault: XL port lost",
                emit_ready=True,
                trigger_before_escalation=via_kill_all,
                use_kill_all=via_kill_all,
            )
            assert (race_res.exit_code, race_res.force_kill_attempted, race_res.force_kill_succeeded, race_res.release) == (
                1,
                True,
                False,
                "released",
            )
            assert (race_snap.state, race_snap.terminal_reason, race_snap.error) == (
                "failed",
                "runtime-fault",
                "Fault: XL port lost",
            )

        # 2b. Post-ready runtime fault (`exit 1` WITHOUT stderr) losing vs winning against `SIGKILL`:
        noerr_res, noerr_snap = await run_escalation_case(
            mode="1", err_line="", emit_ready=True, trigger_before_escalation=False
        )
        assert (noerr_res.exit_code, noerr_res.force_kill_succeeded) == (1, False)
        assert (noerr_snap.state, noerr_snap.terminal_reason, noerr_snap.error) == (
            "failed",
            "runtime-fault",
            "direct diagnostic exited with code 1",
        )
        sigkill_res, sigkill_snap = await run_escalation_case(
            mode="stay_alive", err_line="", emit_ready=True, trigger_before_escalation=False
        )
        assert (sigkill_res.exit_code, sigkill_res.force_kill_succeeded) == (-signal.SIGKILL, True)
        assert (sigkill_snap.state, sigkill_snap.terminal_reason, sigkill_snap.error) == (
            "ended",
            "force-stopped",
            None,
        )
        wedged_fault_res, wedged_fault_snap = await run_escalation_case(
            mode="stay_alive", err_line="Fault: XL port lost", emit_ready=True, trigger_before_escalation=False
        )
        assert (
            wedged_fault_res.exit_code,
            wedged_fault_res.force_kill_attempted,
            wedged_fault_res.force_kill_succeeded,
            wedged_fault_res.release,
        ) == (-signal.SIGKILL, True, True, "released")
        assert (
            wedged_fault_snap.state,
            wedged_fault_snap.terminal_reason,
            wedged_fault_snap.fault_reason,
            wedged_fault_snap.error,
        ) == ("failed", "runtime-fault", "Fault: XL port lost", "Fault: XL port lost")
        assert _derive_stop_all_complete([wedged_fault_res]) is True

        # 2c. Cooperative exit (`0` and `-SIGTERM`) becoming zombie just before escalation `SIGKILL` -> `stopped`:
        for coop_mode, expected_rc in (("0", 0), ("sigterm_self", -signal.SIGTERM)):
            c_res, c_snap = await run_escalation_case(
                mode=coop_mode, err_line="", emit_ready=True, trigger_before_escalation=False
            )
            assert (c_res.exit_code, c_res.force_kill_succeeded) == (expected_rc, False)
            assert (c_snap.state, c_snap.terminal_reason, c_snap.error) == ("ended", "stopped", None)

        # 2d. Pre-ready startup failures (`exit 3` setup-failed, `exit 4` usage-error) vs pre-ready real `SIGKILL`:
        for pre_code, pre_err, pre_reason in (
            ("3", "error: channel mismatch", "setup-failed"),
            ("4", "error: bad flag", "usage-error"),
        ):
            p_res, p_snap = await run_escalation_case(
                mode=pre_code, err_line=pre_err, emit_ready=False, trigger_before_escalation=False
            )
            assert (p_res.exit_code, p_res.force_kill_succeeded) == (int(pre_code), False)
            assert (p_snap.state, p_snap.terminal_reason, p_snap.error) == ("failed", pre_reason, pre_err)

        pre_kill_res, pre_kill_snap = await run_escalation_case(
            mode="stay_alive", err_line="", emit_ready=False, trigger_before_escalation=False
        )
        assert (pre_kill_res.exit_code, pre_kill_res.force_kill_succeeded) == (-signal.SIGKILL, True)
        assert (pre_kill_snap.state, pre_kill_snap.terminal_reason) == ("ended", "force-stopped")

        # 3. Retry `stop_delivery == "failed"` + zombie voluntary `exit 0` right before retry `os.killpg(SIGKILL)`:
        #    `os.killpg` returns 0 on the zombie, yet reconciliation sees `exit_code == 0 != -SIGKILL`, sets
        #    `force_kill_succeeded = False`, and keeps `request == "failed"` while confirming `complete=True`!
        async with mock_child_harness(tmp_path) as harness:
            real_ask = process.ask_to_stop
            real_kb = process.kill_tree_bounded
            ow_retry = DirectXlOwner(instance="G-retry-zombie", spawner=harness.spawner, use_stdin_eof_stop=False)
            d_rz = ow_retry.start(ROW_DIAG, "/opt/bin/vehicle_sil_diagnostic_xl", SEL_A1, stop_grace_s=0.02, kill_wait_s=0.05)
            c_rz = await harness.next_child()
            await c_rz.ignore_sigterm()
            await c_rz.write_stdout(b"vector-xl-ready\n")
            assert await d_rz.wait_ready(timeout_s=scaled(5.0)) is True

            with monkeypatch.context() as m:
                m.setattr(process, "ask_to_stop", lambda _p: False)
                m.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
                first_rz = await ow_retry.stop(d_rz.target, timeout_s=scaled(5.0))
                assert first_rz.request == "failed" and first_rz.release == "remaining"
                assert d_rz.snapshot().state == "unreleased"

            # Now on retry `stop_all()`, child exits 0 into a zombie right before `os.killpg(SIGKILL)` runs:
            gate_retry = tmp_path / "retry_zombie_gate"

            async def zombie_before_retry_kb(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                await c_rz.exit_now(0)
                _wait_zombie(proc_obj.pid, time.monotonic() + scaled(2.0))
                return await real_kb(proc_obj, timeout_s=timeout_s)

            with monkeypatch.context() as m:
                m.setattr(process, "ask_to_stop", real_ask)
                m.setattr(process, "kill_tree_bounded", zombie_before_retry_kb)
                retry_rz = await ow_retry.stop_all(timeout_s=scaled(5.0))
            _ = gate_retry
            assert len(retry_rz) == 1
            assert retry_rz[0].exit_code == 0
            assert retry_rz[0].force_kill_attempted is True
            assert retry_rz[0].force_kill_succeeded is False
            assert retry_rz[0].reason == "stopped"
            assert retry_rz[0].request == "failed"
            assert _derive_stop_all_complete(retry_rz) is True
            await _verify_clean_recovery(ow_retry, harness)

    asyncio.run(scenario())


def test_windows_mock_exit1_terminateprocess_vs_runtime_fault_and_vanished_kill_races(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verifies mocked-Windows (`process.WINDOWS = True`) terminal reconciliation distinguishing `TerminateProcess`
    (`exit 1`, empty stderr, force-kill delivered -> `ended / force-stopped`) from child runtime faults (`exit 1`
    with stderr fault OR `exit 1` without stderr when force-kill was not delivered -> `failed / runtime-fault`),
    plus `exit 0 / 3 / 4` preservation and zero spurious `unreleased` state on microsecond pre-reap exit."""

    class WinStubProc:
        def __init__(self, pid: int) -> None:
            self.pid = pid
            self.returncode: int | None = None
            self.stdout = asyncio.StreamReader()
            self.stderr = asyncio.StreamReader()
            self.stdin = None
            self._exited = asyncio.Event()
            self._transport = None

        def finish(self, code: int, *, err: bytes = b"") -> None:
            if err:
                self.stderr.feed_data(err)
            self.stdout.feed_eof()
            self.stderr.feed_eof()
            self.returncode = code
            self._exited.set()

        async def wait(self) -> int:
            await self._exited.wait()
            assert self.returncode is not None
            return self.returncode

    async def run_win_case(
        *,
        emit_ready: bool,
        exit_code: int,
        stderr_bytes: bytes,
        kill_delivered: bool,
    ) -> tuple[DirectXlStopResult, DirectXlSnapshot, list[str]]:
        monkeypatch.setattr(process, "WINDOWS", True)
        monkeypatch.setattr(process, "ask_to_stop", lambda _p: True)
        stub = WinStubProc(pid=5150)
        states_seen: list[str] = []

        async def spawner(_argv: list[str], _cwd: Any, _stdin: bool, _nw: bool) -> Any:
            return stub

        async def fake_kb(_p: Any, timeout_s: float = 2.0) -> bool:
            # Child exit notification lands on the next event-loop callback turn (simulating Proactor IOCP lag).
            asyncio.get_running_loop().call_soon(lambda: stub.finish(exit_code, err=stderr_bytes))
            return kill_delivered

        monkeypatch.setattr(process, "kill_tree_bounded", fake_kb)
        ow_holder: list[DirectXlOwner] = []

        def on_change() -> None:
            if ow_holder and (s := ow_holder[0].snapshot("D1")) is not None:
                states_seen.append(s.state)

        ow = DirectXlOwner(instance="G-win-reconcile", spawner=spawner, on_state_changed=on_change, use_stdin_eof_stop=False)
        ow_holder.append(ow)
        d = ow.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.01, kill_wait_s=0.2)
        for _ in range(5):
            if d._record.proc is not None:
                break
            await asyncio.sleep(0)
        if emit_ready:
            stub.stdout.feed_data(b"vector-xl-ready\n")
            assert await d.wait_ready(timeout_s=scaled(2.0)) is True
        res = await ow.stop(d.target, timeout_s=scaled(2.0))
        snap = d.snapshot()
        return res, snap, states_seen

    async def scenario() -> None:
        # 1. Windows `TerminateProcess` / `taskkill /F` on a live hung child (`exit 1`, empty stderr, delivered=True):
        res_tp, snap_tp, _ = await run_win_case(emit_ready=True, exit_code=1, stderr_bytes=b"", kill_delivered=True)
        assert (res_tp.exit_code, res_tp.force_kill_succeeded, res_tp.reason) == (1, True, "force-stopped")
        assert (snap_tp.state, snap_tp.terminal_reason, snap_tp.error) == ("ended", "force-stopped", None)

        # 2. Windows runtime fault (`exit 1` WITH stderr fault) overlapping `taskkill` delivery=True:
        res_flt, snap_flt, _ = await run_win_case(
            emit_ready=True,
            exit_code=1,
            stderr_bytes=b"error: XL channel stopped working (device lost)\n",
            kill_delivered=True,
        )
        assert (res_flt.exit_code, res_flt.force_kill_succeeded, res_flt.reason) == (1, False, "runtime-fault")
        assert (snap_flt.state, snap_flt.terminal_reason, snap_flt.fault_reason) == (
            "failed",
            "runtime-fault",
            "error: XL channel stopped working (device lost)",
        )

        # 3. Windows runtime fault (`exit 1` WITHOUT stderr) where child exited microseconds before `taskkill`
        #    (`kill_delivered=False` before IOCP updated `returncode`): zero spurious `unreleased` state!
        res_noerr, snap_noerr, states_noerr = await run_win_case(
            emit_ready=True, exit_code=1, stderr_bytes=b"", kill_delivered=False
        )
        assert "unreleased" not in states_noerr
        assert (res_noerr.exit_code, res_noerr.force_kill_succeeded, res_noerr.reason) == (1, False, "runtime-fault")
        assert (snap_noerr.state, snap_noerr.terminal_reason, snap_noerr.error) == (
            "failed",
            "runtime-fault",
            "direct diagnostic exited with code 1",
        )

        # 4. Windows `exit 0`, pre-ready `exit 3`, and pre-ready `exit 4` even when `kill_delivered=True`:
        res_w0, snap_w0, _ = await run_win_case(emit_ready=True, exit_code=0, stderr_bytes=b"", kill_delivered=True)
        assert (res_w0.force_kill_succeeded, snap_w0.state, snap_w0.terminal_reason) == (False, "ended", "stopped")

        res_w3, snap_w3, _ = await run_win_case(emit_ready=False, exit_code=3, stderr_bytes=b"", kill_delivered=True)
        assert (res_w3.force_kill_succeeded, snap_w3.state, snap_w3.terminal_reason) == (False, "failed", "setup-failed")

        res_w4, snap_w4, _ = await run_win_case(
            emit_ready=False, exit_code=4, stderr_bytes=b"error: bad option\n", kill_delivered=True
        )
        assert (res_w4.force_kill_succeeded, snap_w4.state, snap_w4.terminal_reason, snap_w4.error) == (
            False,
            "failed",
            "usage-error",
            "error: bad option",
        )

        # 5. POSIX `ThreadedChildWatcher` race: worker thread already reaped `pid` in the kernel (`os.kill(pid, 0)`
        #    raises `ProcessLookupError` and `kill_tree_bounded` returns `False`), while `call_soon_threadsafe`
        #    delivers `returncode` several milliseconds later -> zero spurious `unreleased` state!
        if POSIX:
            monkeypatch.setattr(process, "WINDOWS", False)
            monkeypatch.setattr(process, "ask_to_stop", lambda _p: True)
            posix_stub = WinStubProc(pid=6160)
            posix_states: list[str] = []

            async def posix_spawner(_argv: list[str], _cwd: Any, _stdin: bool, _nw: bool) -> Any:
                return posix_stub

            async def posix_vanished_kb(_p: Any, timeout_s: float = 2.0) -> bool:
                asyncio.get_running_loop().call_later(
                    0.015,
                    lambda: posix_stub.finish(1, err=b"Fault: XL port lost\n"),
                )
                return False

            real_os_kill = os.kill

            def fake_os_kill(pid: int, sig: int) -> None:
                if pid == 6160 and sig == 0:
                    raise ProcessLookupError(3, "No such process")
                real_os_kill(pid, sig)

            with monkeypatch.context() as m:
                m.setattr(process, "kill_tree_bounded", posix_vanished_kb)
                m.setattr(process, "kill_tree", lambda _p: False)
                m.setattr(os, "kill", fake_os_kill)
                ow_p_holder: list[DirectXlOwner] = []

                def on_p_change() -> None:
                    if ow_p_holder and (s := ow_p_holder[0].snapshot("D1")) is not None:
                        posix_states.append(s.state)

                ow_p = DirectXlOwner(
                    instance="G-posix-reap-lag", spawner=posix_spawner, on_state_changed=on_p_change, use_stdin_eof_stop=False
                )
                ow_p_holder.append(ow_p)
                d_p = ow_p.start(ROW_DIAG, "/opt/diag", SEL_A1, stop_grace_s=0.01, kill_wait_s=0.5)
                for _ in range(5):
                    if d_p._record.proc is not None:
                        break
                    await asyncio.sleep(0)
                posix_stub.stdout.feed_data(b"vector-xl-ready\n")
                assert await d_p.wait_ready(timeout_s=scaled(2.0)) is True
                res_p = await ow_p.stop(d_p.target, timeout_s=scaled(2.0))
                snap_p = d_p.snapshot()
                assert "unreleased" not in posix_states
                assert (res_p.exit_code, res_p.force_kill_succeeded, res_p.release, res_p.reason) == (
                    1,
                    False,
                    "released",
                    "runtime-fault",
                )
                assert (snap_p.state, snap_p.terminal_reason, snap_p.error) == (
                    "failed",
                    "runtime-fault",
                    "Fault: XL port lost",
                )

    asyncio.run(scenario())


def test_windows_cpython_proactor_pre_reap_crashes_reopen_and_post_exit_drain_invariants(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verifies CPython Windows `Popen.terminate()` (`WinError 5` swallowed into `_proc.returncode = rc`),
    NT crash exit codes (`0xC0000135`, `0xC0000005`), 2-turn `_WaitHandleFuture` + `5 ms` IOCP lag without
    spurious `unreleased` or `409` on immediate same-channel `start()`, mid-drain `force_kill_succeeded` /
    `request="failed"` monotonicity, and `1-5 ms` lagged `stderr` drain under `kill_all()` and `shutdown()`."""
    import subprocess

    sub_src = Path(subprocess.__file__).read_text(encoding="utf-8")
    s_i = sub_src.index("        def terminate(self):")
    e_i = sub_src.index("        kill = terminate", s_i) + len("        kill = terminate\n")
    ns: dict[str, Any] = {}
    exec("class _WinExt:\n" + "\n".join(line[4:] for line in sub_src[s_i:e_i].splitlines()) + "\n", ns)
    win_terminate = ns["_WinExt"].terminate

    class FakeWinApi:
        WAIT_OBJECT_0 = 0
        WAIT_TIMEOUT = 258
        STILL_ACTIVE = 259

        def __init__(self, rc: int | None) -> None:
            self.rc = rc

        def WaitForSingleObject(self, _h: int, _ms: int) -> int:
            return self.WAIT_TIMEOUT if self.rc is None else self.WAIT_OBJECT_0

        def GetExitCodeProcess(self, _h: int) -> int:
            return self.STILL_ACTIVE if self.rc is None else self.rc

        def TerminateProcess(self, _h: int, code: int) -> None:
            if self.rc is not None:
                err = PermissionError(13, "Access is denied")
                err.winerror = 5  # type: ignore[attr-defined]
                raise err
            self.rc = code

    class WinPopen:
        def __init__(self, rc: int | None) -> None:
            self._handle = 77
            self.returncode: int | None = None
            self.winapi = FakeWinApi(rc)
            self.hide_poll = False

        def poll(self) -> int | None:
            if self.hide_poll:
                return None
            if self.returncode is None and self.winapi.WaitForSingleObject(self._handle, 0) == self.winapi.WAIT_OBJECT_0:
                self.returncode = self.winapi.GetExitCodeProcess(self._handle)
            return self.returncode

        def kill(self) -> None:
            globs = dict(win_terminate.__globals__)
            globs["_winapi"] = self.winapi
            type(win_terminate)(
                win_terminate.__code__, globs, win_terminate.__name__, win_terminate.__defaults__, win_terminate.__closure__
            )(self)

    class ProactorWinProc:
        """Models `_WindowsSubprocessTransport` where `_WaitHandleFuture.set_result(True)` schedules `_process_exited`
        via `add_done_callback` (2 loop turns) or after `iocp_delay_s` threadpool wait completion."""

        def __init__(self, pid: int, rc: int | None = None) -> None:
            self.pid = pid
            self._trc: int | None = None
            self.popen = WinPopen(rc)
            self.stdout = asyncio.StreamReader()
            self.stderr = asyncio.StreamReader()
            self.stdin: Any = None
            self._exited = asyncio.Event()
            self._wait_handle_fut: asyncio.Future[bool] | None = None
            self._transport = SimpleNamespace(_proc=self.popen, close=lambda: None)

        @property
        def returncode(self) -> int | None:
            return self._trc

        def arm_proactor_wait_handle(self) -> None:
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[bool] = loop.create_future()

            def _on_handle_signaled(_f: asyncio.Future[bool]) -> None:
                self.popen.hide_poll = False
                rc = self.popen.poll()
                assert rc is not None
                self.stdout.feed_eof()
                self._trc = rc
                self._exited.set()

            fut.add_done_callback(_on_handle_signaled)
            self._wait_handle_fut = fut

        def signal_kernel_exit(
            self,
            code: int,
            *,
            err: bytes = b"",
            iocp_delay_s: float = 0.0,
            stderr_lag_s: float | None = None,
        ) -> None:
            self.popen.winapi.rc = code
            loop = asyncio.get_running_loop()

            def _deliver_pipe() -> None:
                if err:
                    self.stderr.feed_data(err)
                self.stderr.feed_eof()

            def _complete_wait_handle() -> None:
                if stderr_lag_s is None:
                    _deliver_pipe()
                else:
                    loop.call_later(stderr_lag_s, _deliver_pipe)
                if self._wait_handle_fut is not None and not self._wait_handle_fut.done():
                    self._wait_handle_fut.set_result(True)

            if iocp_delay_s <= 0.0:
                loop.call_soon(_complete_wait_handle)
            else:
                loop.call_later(iocp_delay_s, _complete_wait_handle)

        def kill(self) -> None:
            self.popen.kill()

        async def wait(self) -> int:
            await self._exited.wait()
            assert self._trc is not None
            return self._trc

    class FakeTk128:
        returncode = 128
        _transport = None

        def kill(self) -> None:
            pass

        async def wait(self) -> int:
            return 128

    async def scenario() -> None:
        # 1. Windows CPython `Popen.terminate` `WinError 5` swallowing + NT crash codes + 2-turn / 5ms Proactor lag:
        with monkeypatch.context() as m:
            m.setattr(process, "WINDOWS", True)
            m.setattr(process, "ask_to_stop", lambda _p: True)
            m.setattr(process.subprocess, "run", lambda *_a, **_kw: SimpleNamespace(returncode=128))
            m.setattr(asyncio, "create_subprocess_exec", lambda *_a, **_kw: asyncio.sleep(0, result=FakeTk128()))

            # 1a. Pre-ready `0xC0000135` (`STATUS_DLL_NOT_FOUND`) overlapping `kill_all()` before IOCP reap:
            p_dll = ProactorWinProc(5201, rc=0xC0000135)
            p_dll.popen.hide_poll = True  # force `proc.kill()` -> `Popen.terminate()` `WinError 5` path
            ow_dll = DirectXlOwner(
                instance="G-win-dll",
                spawner=lambda *_: (p_dll.arm_proactor_wait_handle() or asyncio.sleep(0, result=p_dll)),  # type: ignore[func-returns-value]
                use_stdin_eof_stop=False,
            )
            d_dll = ow_dll.start(ROW_DIAG, "diag.exe", SEL_P1)
            for _ in range(5):
                if d_dll._record.proc is not None:
                    break
                await asyncio.sleep(0)
            ow_dll.kill_all()
            p_dll.signal_kernel_exit(0xC0000135)
            s_dll = await d_dll.wait_closed(timeout_s=scaled(2.0))
            assert (s_dll.exit_code, s_dll.force_kill_succeeded, s_dll.state, s_dll.terminal_reason) == (
                0xC0000135,
                False,
                "failed",
                "exited-before-ready",
            )

            # 1b. Post-ready `0xC0000005` (`STATUS_ACCESS_VIOLATION`) overlapping `kill_all()` AND `stop()` escalation
            #     (including even if `kill_tree_bounded` had reported `True`): never misclassified as `force-stopped`!
            for use_ka in (True, False):
                p_av = ProactorWinProc(5202)
                ow_av = DirectXlOwner(
                    instance=f"G-win-av-{int(use_ka)}",
                    spawner=lambda *_, proc=p_av: (proc.arm_proactor_wait_handle() or asyncio.sleep(0, result=proc)),  # type: ignore[func-returns-value]
                    use_stdin_eof_stop=False,
                )
                d_av = ow_av.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.01, kill_wait_s=0.4)
                for _ in range(5):
                    if d_av._record.proc is not None:
                        break
                    await asyncio.sleep(0)
                p_av.stdout.feed_data(b"vector-xl-ready\n")
                assert await d_av.wait_ready(timeout_s=scaled(2.0)) is True
                p_av.popen.winapi.rc = 0xC0000005
                p_av.popen.hide_poll = True
                if use_ka:
                    ow_av.kill_all()
                    p_av.signal_kernel_exit(0xC0000005)
                    s_av = await d_av.wait_closed(timeout_s=scaled(2.0))
                else:
                    orig_kb_av = process.kill_tree_bounded

                    async def av_race_kb(proc_obj: Any, timeout_s: float = 2.0) -> bool:
                        p_av.signal_kernel_exit(0xC0000005, iocp_delay_s=0.005)
                        return await orig_kb_av(proc_obj, timeout_s=timeout_s)

                    with monkeypatch.context() as m_av_kb:
                        m_av_kb.setattr(process, "kill_tree_bounded", av_race_kb)
                        r_av = await ow_av.stop(d_av.target, timeout_s=scaled(2.0))
                    assert (r_av.release, r_av.reason, r_av.force_kill_succeeded) == ("released", "runtime-fault", False)
                    s_av = d_av.snapshot()
                assert (s_av.exit_code, s_av.force_kill_succeeded, s_av.state, s_av.terminal_reason) == (
                    0xC0000005,
                    False,
                    "failed",
                    "runtime-fault",
                )

            # Even if `taskkill` returned 0 right as the child crashed with `0xC0000005`, exit code != 1 rejects force-stop:
            with monkeypatch.context() as m_deliv:
                p_av_d = ProactorWinProc(5203)
                m_deliv.setattr(
                    process,
                    "kill_tree_bounded",
                    lambda _p, timeout_s=2.0: (
                        p_av_d.signal_kernel_exit(0xC0000005) or asyncio.sleep(0, result=True)  # type: ignore[func-returns-value]
                    ),
                )
                ow_av_d = DirectXlOwner(
                    instance="G-win-av-deliv",
                    spawner=lambda *_: (p_av_d.arm_proactor_wait_handle() or asyncio.sleep(0, result=p_av_d)),  # type: ignore[func-returns-value]
                    use_stdin_eof_stop=False,
                )
                d_av_d = ow_av_d.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.01, kill_wait_s=0.3)
                for _ in range(5):
                    if d_av_d._record.proc is not None:
                        break
                    await asyncio.sleep(0)
                p_av_d.stdout.feed_data(b"vector-xl-ready\n")
                assert await d_av_d.wait_ready(timeout_s=scaled(2.0)) is True
                r_av_d = await ow_av_d.stop(d_av_d.target, timeout_s=scaled(2.0))
                assert (r_av_d.exit_code, r_av_d.force_kill_succeeded, r_av_d.reason) == (0xC0000005, False, "runtime-fault")

            # 1c. Post-ready silent `exit 1` pre-reap race + 2-turn `_WaitHandleFuture` (`0 ms`) & `5 ms` IOCP lag
            #     -> zero `unreleased`, sticky `request="failed"` on retry, and immediate same-channel `owner.start()` reopen!
            for iocp_lag, err_payload in ((0.0, b""), (0.005, b"Fault: XL port lost\n")):
                p_lag = ProactorWinProc(5210)
                seen_states: list[str] = []
                holder: list[DirectXlOwner] = []

                async def spawn_seq(*_a: Any) -> Any:
                    if not p_lag._exited.is_set() and p_lag._wait_handle_fut is None:
                        p_lag.arm_proactor_wait_handle()
                        return p_lag
                    p_next = ProactorWinProc(5211)
                    p_next.arm_proactor_wait_handle()
                    return p_next

                ow_lag = DirectXlOwner(
                    instance=f"G-win-lag-{int(iocp_lag * 1000)}",
                    spawner=spawn_seq,
                    on_state_changed=lambda: (
                        seen_states.append(s.state) if (holder and (s := holder[0].snapshot("D1")) is not None) else None
                    ),
                    use_stdin_eof_stop=False,
                )
                holder.append(ow_lag)
                d_lag = ow_lag.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.01, kill_wait_s=0.5)
                for _ in range(5):
                    if d_lag._record.proc is not None:
                        break
                    await asyncio.sleep(0)
                p_lag.stdout.feed_data(b"vector-xl-ready\n")
                assert await d_lag.wait_ready(timeout_s=scaled(2.0)) is True

                # Child exits 1 in the kernel right as escalation runs, with `_WaitHandleFuture` 2-turn / 5ms IOCP lag:
                orig_kb = process.kill_tree_bounded

                async def race_win_kb(proc_obj: Any, timeout_s: float = 2.0) -> bool:
                    p_lag.popen.hide_poll = True  # exercise `Popen.terminate()` `WinError 5` swallowing too
                    p_lag.signal_kernel_exit(1, err=err_payload, iocp_delay_s=iocp_lag)
                    return await orig_kb(proc_obj, timeout_s=timeout_s)

                with monkeypatch.context() as m_kb:
                    m_kb.setattr(process, "kill_tree_bounded", race_win_kb)
                    res_lag = await ow_lag.stop(d_lag.target, timeout_s=scaled(2.0))

                assert "unreleased" not in seen_states
                assert (res_lag.release, res_lag.reason, res_lag.exit_code, res_lag.force_kill_succeeded) == (
                    "released",
                    "runtime-fault",
                    1,
                    False,
                )
                expected_err = "Fault: XL port lost" if err_payload else "direct diagnostic exited with code 1"
                assert d_lag.snapshot().state == "failed" and d_lag.snapshot().error == expected_err
                assert ow_lag.reserved_channels() == frozenset()

                # Follow one step beyond the transition: immediate reopen on the exact same row and channel MUST succeed!
                d_reopen = ow_lag.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.05)
                assert d_reopen.target == "D2"
                for _ in range(5):
                    if d_reopen._record.proc is not None:
                        break
                    await asyncio.sleep(0)
                p2: ProactorWinProc = d_reopen._record.proc  # type: ignore[assignment]
                p2.stdout.feed_data(b"vector-xl-ready\n")
                assert await d_reopen.wait_ready(timeout_s=scaled(2.0)) is True
                p2.signal_kernel_exit(0)
                res_reopen = await ow_lag.stop(d_reopen.target, timeout_s=scaled(2.0))
                assert (res_reopen.release, res_reopen.reason, res_reopen.exit_code) == ("released", "stopped", 0)

            # Retry `stop_all()` on Windows when child self-exited `1` right before retry `taskkill=128` + `Popen.terminate`:
            p_wretry = ProactorWinProc(5220)
            ow_wretry = DirectXlOwner(
                instance="G-win-retry-sticky",
                spawner=lambda *_: (p_wretry.arm_proactor_wait_handle() or asyncio.sleep(0, result=p_wretry)),  # type: ignore[func-returns-value]
                use_stdin_eof_stop=False,
            )
            d_wr = ow_wretry.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.01, kill_wait_s=0.2)
            for _ in range(5):
                if d_wr._record.proc is not None:
                    break
                await asyncio.sleep(0)
            p_wretry.stdout.feed_data(b"vector-xl-ready\n")
            assert await d_wr.wait_ready(timeout_s=scaled(2.0)) is True
            with monkeypatch.context() as m_fail:
                m_fail.setattr(process, "ask_to_stop", lambda _p: False)
                m_fail.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
                first_wr = await ow_wretry.stop(d_wr.target, timeout_s=scaled(2.0))
                assert (first_wr.request, first_wr.release, d_wr.snapshot().state) == ("failed", "remaining", "unreleased")
            p_wretry.popen.hide_poll = True
            p_wretry.signal_kernel_exit(1, iocp_delay_s=0.005)
            retry_wr = await ow_wretry.stop_all(timeout_s=scaled(2.0))
            assert len(retry_wr) == 1
            assert (retry_wr[0].request, retry_wr[0].release, retry_wr[0].reason, retry_wr[0].force_kill_succeeded) == (
                "failed",
                "released",
                "runtime-fault",
                False,
            )

        # 2. Mid-drain `(exit_code=0, force_kill_succeeded=False, request="failed")` monotonicity during `output_grace_s`:
        if POSIX:
            async with mock_child_harness(tmp_path) as harness:
                real_kb = process.kill_tree_bounded
                mid_drain_snaps: list[tuple[int | None, bool | None, str]] = []
                ow_holder: list[DirectXlOwner] = []

                def on_drain_change() -> None:
                    if ow_holder and (s := ow_holder[0].snapshot("D1")) is not None and s.exit_code is not None:
                        mid_drain_snaps.append((s.exit_code, s.force_kill_succeeded, s.state))

                ow_md = DirectXlOwner(
                    instance="G-mid-drain-monotonic",
                    spawner=harness.spawner,
                    on_state_changed=on_drain_change,
                    output_grace_s=0.25,
                    use_stdin_eof_stop=False,
                )
                ow_holder.append(ow_md)
                d_md = ow_md.start(ROW_DIAG, "/opt/bin/diag", SEL_A1, stop_grace_s=0.01, kill_wait_s=0.05)
                c_md = await harness.next_child()
                holder_md = await c_md.spawn_pipe_holder()
                harness.detached_pids.append(holder_md)
                await c_md.ignore_sigterm()
                await c_md.write_stdout(b"vector-xl-ready\n")
                assert await d_md.wait_ready(timeout_s=scaled(5.0)) is True

                with monkeypatch.context() as m_f1:
                    m_f1.setattr(process, "ask_to_stop", lambda _p: False)
                    m_f1.setattr(process, "kill_tree_bounded", lambda _p, timeout_s=2.0: asyncio.sleep(0, result=False))
                    r1_md = await ow_md.stop(d_md.target, timeout_s=scaled(5.0))
                    assert (r1_md.request, r1_md.release) == ("failed", "remaining")

                async def zombie_exit0_kb(proc_obj: asyncio.subprocess.Process, timeout_s: float = 2.0) -> bool:
                    await c_md.exit_now(0)
                    stat_p = Path(f"/proc/{proc_obj.pid}/stat")
                    dl = time.monotonic() + scaled(2.0)
                    while time.monotonic() < dl and stat_p.exists():
                        try:
                            txt = stat_p.read_text(encoding="utf-8")
                            rp = txt.rfind(")")
                            if rp > 0 and txt[rp + 2 : rp + 3] == "Z":
                                break
                        except OSError:
                            break
                        time.sleep(0.0005)
                    return await real_kb(proc_obj, timeout_s=timeout_s)

                with monkeypatch.context() as m_f2:
                    m_f2.setattr(process, "kill_tree_bounded", zombie_exit0_kb)
                    mid_res = await ow_md.stop(d_md.target, timeout_s=0.04)

                # Timed-out mid-drain result and live mid-drain snapshots MUST already reflect reconciled False / "failed":
                assert mid_res.exit_code == 0
                assert mid_res.force_kill_succeeded is False
                assert mid_res.request == "failed"
                assert mid_drain_snaps and all(code == 0 and fk is False for code, fk, _st in mid_drain_snaps)

                with contextlib.suppress(OSError):
                    os.kill(holder_md, signal.SIGKILL)
                final_md = await ow_md.observe(d_md.target, timeout_s=scaled(5.0))
                assert (final_md.request, final_md.release, final_md.reason, final_md.exit_code, final_md.force_kill_succeeded) == (
                    "failed",
                    "released",
                    "stopped",
                    0,
                    False,
                )

        # 3. Deterministic `1-5 ms` lagged `stderr` arrival after `exit_task` under BOTH `kill_all()` AND expired
        #    `shutdown_deadline`: guards the `20 ms` post-exit drain floor on both emergency kill and short shutdown!
        for win_mode in ((False, True) if POSIX else (True,)):
            for via_shutdown in (False, True):
                with monkeypatch.context() as m_lag:
                    m_lag.setattr(process, "WINDOWS", win_mode)
                    m_lag.setattr(process, "ask_to_stop", lambda _p: True)
                    m_lag.setattr(process, "kill_tree", lambda _p: not via_shutdown)
                    p_pipe = ProactorWinProc(5300 + int(win_mode) * 10 + int(via_shutdown))
                    ow_pipe = DirectXlOwner(
                        instance=f"G-pipe-lag-{int(win_mode)}-{int(via_shutdown)}",
                        spawner=lambda *_, proc=p_pipe: (proc.arm_proactor_wait_handle() or asyncio.sleep(0, result=proc)),  # type: ignore[func-returns-value]
                        use_stdin_eof_stop=False,
                    )
                    d_pipe = ow_pipe.start(ROW_DIAG, "diag.exe", SEL_P1, stop_grace_s=0.05, kill_wait_s=0.2)
                    for _ in range(5):
                        if d_pipe._record.proc is not None:
                            break
                        await asyncio.sleep(0)
                    p_pipe.stdout.feed_data(b"vector-xl-ready\n")
                    assert await d_pipe.wait_ready(timeout_s=scaled(2.0)) is True

                    if not via_shutdown:
                        ow_pipe.kill_all()
                        p_pipe.signal_kernel_exit(1, err=b"error: XL device lost\n", stderr_lag_s=0.002)
                        s_pipe = await d_pipe.wait_closed(timeout_s=scaled(2.0))
                    else:
                        async def slow_kb(_p: Any, timeout_s: float = 2.0) -> bool:
                            await asyncio.sleep(0.03)  # push past `shutdown(timeout_s=0.02)` deadline before exit!
                            p_pipe.signal_kernel_exit(1, err=b"error: XL device lost\n", stderr_lag_s=0.002)
                            return True

                        m_lag.setattr(process, "kill_tree_bounded", slow_kb)
                        await ow_pipe.shutdown(timeout_s=0.02)
                        s_pipe = await d_pipe.wait_closed(timeout_s=scaled(2.0))

                    assert (s_pipe.exit_code, s_pipe.force_kill_succeeded, s_pipe.state, s_pipe.terminal_reason) == (
                        1,
                        False,
                        "failed",
                        "runtime-fault",
                    )
                    assert s_pipe.error == "error: XL device lost"
                    assert s_pipe.fault_reason == "error: XL device lost"

    asyncio.run(scenario())
