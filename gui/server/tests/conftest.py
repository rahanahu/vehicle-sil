"""Helpers of the GUI server's tests: the server as a real process (python -m vehicle_sil_gui) with the stand-in
launcher, and an HTTP and WebSocket client that sends what the screen sends."""

from __future__ import annotations

import asyncio
import atexit
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from pathlib import Path
import secrets

import aiohttp
from aiohttp.test_utils import TestServer
import pytest

TESTS = Path(__file__).resolve().parent
REPLAY = TESTS / "stub_launcher.py"
CONFIGS = TESTS / "configs"
REPOSITORY = TESTS.parents[2]


def manual_pages(english: str) -> list[Path]:
    """The page of the manual (a path relative to the repository, as the English page: docs/gui.md,
    gui/protocol/README.md) and its Japanese page (docs/ja/gui.md, gui/protocol/README.ja.md), those that exist:
    the tests hold every language to what the server does."""
    if english.startswith("docs/"):
        japanese = "docs/ja/" + english[len("docs/"):]
    else:
        japanese = english.removesuffix("README.md") + "README.ja.md"
    pages = [REPOSITORY / name for name in (english, japanese) if (REPOSITORY / name).is_file()]
    assert pages, f"{english} and its Japanese page are missing"
    return pages
# Where replay_launcher.py finds its recordings, also a copy of it that a test makes elsewhere
os.environ["REPLAY_RECORDINGS"] = str(TESTS / "recordings")
# The vehicle-sil version that the stand-in launcher prints: the GUI's own, also for a copy made elsewhere (which
# cannot read it from the source tree). A test of another version gives REPLAY_VERSION itself.
from vehicle_sil_gui import __version__ as _gui_version  # noqa: E402
os.environ.setdefault("REPLAY_VERSION", _gui_version)


def _timeout_scale() -> float:
    # Digits with at most one point, greater than 0: the rule of the C++ tests (tests/unit/test_timeout_scale.hpp),
    # CMake and the e2e (no spaces, sign, exponent, "_", hex, inf or nan).
    text = os.environ.get("VEHICLE_SIL_TEST_TIMEOUT_SCALE", "")
    if not text:
        return 1.0
    value = float(text) if re.fullmatch(r"[0-9]*\.?[0-9]*", text) and re.search(r"[0-9]", text) else 0.0
    if not 0 < value < float("inf"):
        raise pytest.UsageError(
            f'VEHICLE_SIL_TEST_TIMEOUT_SCALE="{text}" is not a number greater than 0 in digits (such as 3 or 2.5): set it '
            "to a factor such as 3 (every upper bound of waiting in the tests 3 times as long), or unset it")
    return value


# The factor on the upper bounds of waiting for something that will happen (as in the C++ tests). A test that
# passes is not slower: it goes on as soon as what it waits for happens. Never scale a wait that checks that
# something does NOT happen, nor the times that a test gives the server or the launcher.
TIMEOUT_SCALE = _timeout_scale()


def scaled(seconds: float) -> float:
    """An upper bound of waiting for something that will happen, times VEHICLE_SIL_TEST_TIMEOUT_SCALE."""
    return seconds * TIMEOUT_SCALE


START_TIMEOUT_S = scaled(20)


@dataclass
class Gui:
    proc: subprocess.Popen
    port: int
    token: str
    url: str
    stderr: Path
    info: dict | None = None

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def origin(self) -> str:
        return self.base

    def headers(self, *, token: str | None = "", origin: str | None = "", host: str | None = None) -> dict:
        h = {}
        auth_token = token or self.token
        if token is not None and auth_token:
            h["Authorization"] = f"Bearer {auth_token}"
        if origin is not None:
            h["Origin"] = origin or self.origin
        if host is not None:
            h["Host"] = host
        return h

    def stderr_text(self) -> str:
        return self.stderr.read_text(encoding="utf-8", errors="replace")


@asynccontextmanager
async def in_process_stub_gui(
    tmp_path: Path,
    *,
    root: Path = CONFIGS,
    env: dict[str, str] | None = None,
    launcher: Path = REPLAY,
    replay_mistakes: bool = False,
    initial_file: str | None = None,
    dev_origin: str | None = None,
    web_dir: Path | None = None,
    stop_timeout_s: float | None = None,
    participant_start_timeout_ms: int = 30000,
    participant_stop_timeout_ms: int = 10000,
    external_registry_uri: str | None = None,
    check_timeout_s: float | None = None,
    silent_after_s: float | None = None,
    keep_runs: int = 4,
    save: bool = True,
    command_changes_allowed: bool = False,
    auth: bool = True,
    source: Callable | None = None,
) -> AsyncIterator[tuple[Gui, object, "Client"]]:
    """Runs the real GuiServer + ServeRuntime + stub/custom launcher in-process over BoundTestServer (127.0.0.1:0).

    Avoids spawning a new `python -m vehicle_sil_gui` subprocess while keeping real aiohttp HTTP/WS, real
    ConfigService/RunManager/ServeRuntime, and real launcher subprocesses (with REPLAY_REPORT verification).
    """
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import CHECK_TIMEOUT_S, GuiServer, Options
    from vehicle_sil_gui.session import SILENT_AFTER_S

    report = tmp_path / f"replay-{time.monotonic_ns()}.txt"
    stderr = tmp_path / f"server-{time.monotonic_ns()}.err"
    stderr.write_bytes(b"")

    updates: dict[str, str | None] = {
        "REPLAY_FAULT": None,
        "REPLAY_CASE": None,
        "REPLAY_REPORT": str(report),
    }
    if "REPLAY_TICK_MS" not in os.environ:
        updates["REPLAY_TICK_MS"] = "10"
    if "REPLAY_NO_SLEEPERS" not in os.environ:
        updates["REPLAY_NO_SLEEPERS"] = "1"
    if "VEHICLE_SIL_CONTROL_STUBS" not in os.environ and (stubs := _default_control_stubs()) is not None:
        updates["VEHICLE_SIL_CONTROL_STUBS"] = str(stubs)
    for k, v in (env or {}).items():
        updates[k] = v

    saved_env: dict[str, str | None] = {k: os.environ.get(k) for k in updates}
    prev_tempdir = tempfile.tempdir
    for k, v in updates.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    if any(k in updates for k in ("TMPDIR", "TEMP", "TMP")):
        tempfile.tempdir = None

    server: GuiServer | None = None
    test_server: BoundTestServer | None = None
    http: aiohttp.ClientSession | None = None
    try:
        launcher_obj = Launcher(launcher)
        await launcher_obj.probe()
        token = "" if not auth else secrets.token_urlsafe(32)
        server = GuiServer(Options(
            root=root,
            launcher=launcher_obj,
            port=0,
            token=token,
            initial_file=initial_file,
            dev_origin=dev_origin,
            web_dir=web_dir,
            stop_timeout_s=stop_timeout_s,
            participant_start_timeout_ms=participant_start_timeout_ms,
            participant_stop_timeout_ms=participant_stop_timeout_ms,
            external_registry_uri=external_registry_uri,
            check_timeout_s=CHECK_TIMEOUT_S if check_timeout_s is None else check_timeout_s,
            silent_after_s=SILENT_AFTER_S if silent_after_s is None else silent_after_s,
            keep_runs=keep_runs,
            save=save,
            command_changes_allowed=command_changes_allowed,
            auth=auth,
            source=source,
        ))
        test_server = BoundTestServer(server)
        await test_server.start_server()
        port = test_server.port
        assert port is not None
        url = f"http://127.0.0.1:{port}/" if not auth else f"http://127.0.0.1:{port}/#token={token}"
        gui = Gui(proc=None, port=port, token=token, url=url, stderr=stderr)
        http = aiohttp.ClientSession()
        yield gui, server, Client(gui, http)
    finally:
        try:
            if http is not None:
                await http.close()
        finally:
            try:
                if server is not None:
                    await server.shutdown()
            finally:
                try:
                    if test_server is not None:
                        await test_server.close()
                finally:
                    tempfile.tempdir = prev_tempdir
                    for k, prev in saved_env.items():
                        if prev is None:
                            os.environ.pop(k, None)
                        else:
                            os.environ[k] = prev
        mistakes = report.read_text(encoding="utf-8") if report.exists() else ""
        if mistakes and not replay_mistakes:
            raise AssertionError(f"the stand-in launcher (replay_launcher.py) ended on a mistake:\n{mistakes}")


def run_stub_gui(
    test: Callable[["Client"], Awaitable[object]],
    tmp_path: Path,
    **kwargs,
) -> object:
    """Runs an async test coroutine against an in-process real GuiServer + ServeRuntime + stub launcher."""
    async def main():
        async with in_process_stub_gui(tmp_path, **kwargs) as (_gui, _server, client):
            return await test(client)
    return asyncio.run(main())


@contextmanager
def gui_server(tmp_path: Path, *, root: Path = CONFIGS, env: dict | None = None, args: tuple = (),
               launcher: Path | None = REPLAY, expect_start: bool = True, browser: bool = False,
               cwd: Path | None = None, replay_mistakes: bool = False) -> Iterator[Gui]:
    """replay_mistakes: the test makes the stand-in launcher end on a mistake on purpose (else, when it does, the
    test fails with what it wrote: a command that no recording has, one that came later than recorded, ...)."""
    environment = dict(os.environ)
    environment.setdefault("REPLAY_TICK_MS", "10")
    environment.setdefault("REPLAY_NO_SLEEPERS", "1")
    if "VEHICLE_SIL_CONTROL_STUBS" not in environment and (stubs := _default_control_stubs()) is not None:
        environment["VEHICLE_SIL_CONTROL_STUBS"] = str(stubs)
    environment.pop("REPLAY_FAULT", None)
    environment.pop("REPLAY_CASE", None)
    report = tmp_path / f"replay-{time.monotonic_ns()}.txt"
    environment["REPLAY_REPORT"] = str(report)
    environment.update(env or {})
    stderr = tmp_path / f"server-{time.monotonic_ns()}.err"
    with open(stderr, "wb") as err:
        proc = subprocess.Popen(
            [sys.executable, "-m", "vehicle_sil_gui", *([] if browser else ["--no-browser"]), "--json",
             *(["--launcher", str(launcher)] if launcher is not None else []), "--root", str(root), *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err, env=environment, cwd=cwd)
    line = read_line(proc, START_TIMEOUT_S)
    if not expect_start:
        try:
            proc.wait(START_TIMEOUT_S)
            yield Gui(proc, 0, "", "", stderr)
        finally:
            stop_server(proc)
        return
    assert line, f"the server did not print its URL: {stderr.read_text()}"
    info = json.loads(line)
    token = info["url"].split("#token=", 1)[1] if "#token=" in info["url"] else ""
    gui = Gui(proc, info["port"], token, info["url"], stderr, info=info)
    try:
        yield gui
    finally:
        stop_server(proc)
        mistakes = report.read_text(encoding="utf-8") if report.exists() else ""
        if mistakes and not replay_mistakes:
            raise AssertionError(f"the stand-in launcher (replay_launcher.py) ended on a mistake:\n{mistakes}")


REPOSITORY = TESTS.parents[2]
# Without timeline: the recordings of scenario runs with the control server are made without --timeline (the
# scenario runs with a timeline are recorded without the control server: run-scenario-*-timeline).
CONTROL_FEATURES = ("events,stdin-commands,request,check-variables,speed,start-paused,time-commands,stdin-run-until,state,control-links,"
                    "scenario,manual-participants,scenario-wave,scenario-motion-expect,scenario-points-file,scenario-inputs,"
                    "scenario-end-ms,scenario-handover,external-registry,"
                    "network-names,run-traffic,j1939-nodes,connect,connections,connect-counts,run-stop-at,control-server,"
                    "initial-control-v1,serve,check-file-only,serve-prepare,check-scenario-only")


_SESSION_STUBS: Path | None = None
_SESSION_STUBS_ERROR: ImportError | None = None
_SESSION_STUBS_READY = False


def _default_control_stubs() -> Path | None:
    """Generates the Control API gRPC stubs once per pytest process so server subprocesses do not re-run protoc."""
    global _SESSION_STUBS, _SESSION_STUBS_ERROR, _SESSION_STUBS_READY
    if _SESSION_STUBS_READY:
        return _SESSION_STUBS
    try:
        import grpc  # noqa: F401
    except ImportError as e:
        _SESSION_STUBS_ERROR = e
        _SESSION_STUBS_READY = True
        return None
    import importlib.util

    path = REPOSITORY / "python" / "vehicle_sil_control" / "generate.py"
    spec = importlib.util.spec_from_file_location("_vehicle_sil_control_generate", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    out = Path(tempfile.mkdtemp(prefix="vehicle-sil-pytest-stubs-"))
    try:
        module.generate(REPOSITORY / "proto", out)
    except ImportError as e:
        shutil.rmtree(out, ignore_errors=True)
        _SESSION_STUBS_ERROR = e
        _SESSION_STUBS_READY = True
        return None
    except Exception:
        shutil.rmtree(out, ignore_errors=True)
        raise
    atexit.register(shutil.rmtree, out, True)
    _SESSION_STUBS = out
    _SESSION_STUBS_READY = True
    return out


@pytest.fixture(scope="session", autouse=True)
def _session_control_stubs() -> None:
    """Bind one consistent Control API stub set per pytest worker before any test calls control.load()."""
    if "VEHICLE_SIL_CONTROL_STUBS" not in os.environ and (stubs := _default_control_stubs()) is not None:
        os.environ["VEHICLE_SIL_CONTROL_STUBS"] = str(stubs)


@pytest.fixture(scope="session")
def control_stubs() -> Path:
    """The gRPC stubs of the Control API, made once for the tests that use the stand-in for the launcher's control
    server (fake_control.py). Fails whenever grpcio or grpcio-tools is unavailable (`uv sync` installs both)."""
    out = _default_control_stubs()
    if out is None:
        pytest.fail(
            f"grpcio and grpcio-tools are required for control API tests ({_SESSION_STUBS_ERROR}): run `uv sync`"
        )
    return out


@pytest.fixture
def control_env(control_stubs: Path, monkeypatch) -> dict:
    """The environment of a GUI server whose stand-in launcher has a control server (and of this process, for tests
    that start fake_control themselves)."""
    monkeypatch.setenv("VEHICLE_SIL_CONTROL_STUBS", str(control_stubs))
    return {"REPLAY_FEATURES": CONTROL_FEATURES, "VEHICLE_SIL_CONTROL_STUBS": str(control_stubs),
            "REPLAY_NO_SLEEPERS": "1"}


def without_variables(summary: dict) -> dict:
    """A summary of hello or of an HTTP answer as a `session` message carries it (those have no `variables`)."""
    return {k: v for k, v in summary.items() if k != "variables"}


def is_variables(state: str):
    return lambda m: m["type"] == "variables" and m["variables"]["state"] == state


def read_line(proc: subprocess.Popen, timeout: float) -> str:
    out: list[str] = []
    reader = threading.Thread(target=lambda: out.append(proc.stdout.readline().decode()), daemon=True)
    reader.start()
    reader.join(timeout)
    return out[0] if out else ""


def stop_server(proc: subprocess.Popen) -> int:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(scaled(30))
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
    return proc.returncode


def alive(pid: int) -> bool:
    """Whether a process exists and is not a zombie (Linux)."""
    try:
        state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except (OSError, IndexError):
        return False
    return state != "Z"


def children(pid: int) -> list[int]:
    """The processes whose parent is pid and that are not zombies (Linux)."""
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            continue
        if fields[0] != "Z" and int(fields[1]) == pid:
            found.append(int(entry.name))
    return found


def raw_http(port: int, data: bytes, timeout: float = 3) -> bytes:
    """Sends bytes as they are (headers that a client library would not send) and returns the answer."""
    import socket
    with socket.create_connection(("127.0.0.1", port), timeout=scaled(timeout)) as s:
        s.sendall(data)
        answer = b""
        try:
            while chunk := s.recv(65536):
                answer += chunk
                head, sep, body = answer.partition(b"\r\n\r\n")
                length = next((int(h.split(b":", 1)[1]) for h in head.split(b"\r\n")
                               if h.lower().startswith(b"content-length:")), None)
                if sep and (length is None or len(body) >= length):
                    break
        except TimeoutError:
            pass
    return answer


class BoundTestServer(TestServer):
    """aiohttp TestServer bound atomically to 127.0.0.1:0 that updates GuiServer Host/Origin allowlists."""

    def __init__(self, server, **kwargs) -> None:
        self._gui_server = server
        super().__init__(server.app(), host="127.0.0.1", port=0, **kwargs)

    async def start_server(self, loop=None, **kwargs) -> None:
        await super().start_server(loop=loop, **kwargs)
        assert self.port is not None
        self._gui_server.hosts.discard("127.0.0.1:0")
        self._gui_server.origins.discard("http://127.0.0.1:0")
        self._gui_server.hosts.add(f"127.0.0.1:{self.port}")
        self._gui_server.origins.add(f"http://127.0.0.1:{self.port}")


def wait_until(condition: Callable[[], bool], timeout: float = 10) -> bool:
    """Whether `condition` becomes true within `timeout` seconds (scaled)."""
    end = time.monotonic() + scaled(timeout)
    while time.monotonic() < end:
        if condition():
            return True
        time.sleep(0.02)
    return condition()


async def until_async(condition: Callable[[], Awaitable[bool]], timeout: float = 10) -> bool:
    """Whether the awaited `condition` becomes true within `timeout` seconds (scaled). For a test that runs in
    the event loop (run_async), where wait_until would block what it waits for."""
    end = time.monotonic() + scaled(timeout)
    while time.monotonic() < end:
        if await condition():
            return True
        await asyncio.sleep(0.02)
    return await condition()


def peer_targets(variables: dict, peers: Collection[str] | None = None) -> dict[str, dict[str, object]]:
    """Extracts `{peer: {incarnation, connection_id}}` from a `variables` summary (or `session['variables']`)."""
    wanted = set(peers) if peers is not None else None
    out: dict[str, dict[str, object]] = {}
    for p in variables.get("peers", ()):
        name = p["name"]
        if wanted is None or name in wanted:
            out[name] = {"incarnation": p["incarnation"], "connection_id": p["connection_id"]}
    return out


class Client:
    """What the screen does: HTTP with the token and the server's Origin, and the WebSocket."""

    def __init__(self, gui: Gui, http: aiohttp.ClientSession):
        self.gui = gui
        self.http = http

    async def get(self, path: str, **headers) -> tuple[int, dict]:
        async with self.http.get(f"{self.gui.base}/{path}", headers=self.gui.headers(**headers)) as r:
            return r.status, await r.json(content_type=None)

    async def post(self, path: str, body: object = None, *, raw: bytes | None = None,
                   content_type: str = "application/json", **headers) -> tuple[int, dict]:
        h = self.gui.headers(**headers)
        h["Content-Type"] = content_type
        data = raw if raw is not None else json.dumps(body if body is not None else {}).encode()
        async with self.http.post(f"{self.gui.base}/{path}", data=data, headers=h) as r:
            return r.status, await r.json(content_type=None)

    async def targets(self, peers: Collection[str] | None = None) -> dict[str, dict[str, object]]:
        """Reads current peer `{incarnation, connection_id}` targets from GET api/session."""
        status, body = await self.get("api/session")
        assert status == 200 and body.get("session") is not None, body
        return peer_targets(body["session"]["variables"], peers)

    async def ws(self, auth: dict | None = None, origin: str | None = "") -> "Socket":
        headers = {} if origin is None else {"Origin": origin or self.gui.origin}
        # no size limit on what it reads: the server relays events as large as the launcher writes them
        ws = await self.http.ws_connect(f"ws://127.0.0.1:{self.gui.port}/ws", headers=headers, max_msg_size=0)
        sock = Socket(ws)
        if auth is not False:
            message = {"type": "auth", "token": self.gui.token, **(auth or {})}
            await sock.send(message)
        return sock


class Socket:
    def __init__(self, ws: aiohttp.ClientWebSocketResponse):
        self.ws = ws
        self.sent: list[dict] = []
        self.received: list[dict] = []

    async def send(self, message: dict) -> None:
        self.sent.append(message)
        await self.ws.send_str(json.dumps(message))

    async def until(self, condition: Callable[[dict], bool], timeout: float = 20) -> list[dict]:
        """Receives until a message meets the condition, for up to `timeout` seconds (scaled); returns the messages
        received by this call."""
        got: list[dict] = []
        async with asyncio.timeout(scaled(timeout)):
            while True:
                msg = await self.ws.receive()
                if msg.type != aiohttp.WSMsgType.TEXT:
                    raise ConnectionError(f"the WebSocket ended: {msg.type} {msg.data} {msg.extra}")
                m = json.loads(msg.data)
                got.append(m)
                self.received.append(m)
                if condition(m):
                    return got

    async def until_stands(self, sim_ms: int | None = None, timeout: float = 20, **fields) -> list[dict]:
        """Receives until the simulation stands still: the launcher's latest state event says paused (and has
        `fields`, such as speed) and where (`paused_at_ms`: at `sim_ms`, if given), and the time event of that time
        has come. Looks at everything received so far; returns the messages received by this call."""
        def stands(_: dict | None = None) -> bool:
            seen = [m["event"] for m in self.received if m["type"] == "event"]
            states = [e for e in seen if e["event"] == "state"]
            at = states[-1].get("paused_at_ms") if states else None
            return bool(states) and states[-1].get("paused") is True and isinstance(at, int) and \
                all(states[-1].get(k) == v for k, v in fields.items()) and (sim_ms is None or at == sim_ms) and \
                (states[-1].get("holding") is True or any(e["event"] == "time" and e.get("sim_ms") == at for e in seen))
        return [] if stands() else await self.until(stands, timeout)

    async def close(self) -> None:
        await self.ws.close()


def is_state(**fields) -> Callable[[dict], bool]:
    """A state event of the launcher with these values."""
    return lambda m: m["type"] == "event" and m["event"]["event"] == "state" and \
        all(m["event"].get(k) == v for k, v in fields.items())


def is_synced(m: dict) -> bool:
    return m["type"] == "synced"


def is_ended(m: dict) -> bool:
    return m["type"] == "session" and m["session"]["state"] == "ended"


def run_async(test: Callable[[Client], object], gui: Gui) -> object:
    async def main():
        async with aiohttp.ClientSession() as http:
            return await test(Client(gui, http))
    return asyncio.run(main())


@pytest.fixture
def gui(tmp_path: Path) -> Iterator[Gui]:
    with gui_server(tmp_path) as g:
        yield g
