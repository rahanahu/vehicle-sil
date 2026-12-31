# SPDX-License-Identifier: MIT
"""Tools archive end-to-end verification (`verify` subcommand, bridge checks, GUI and npm checks)."""

from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path

from . import common, tools as pkg_tools, version as pkg_version
from .common import Step, StepFailed, Usage

_PYTHON_CHILD_STRIP_VARS = frozenset({"PYTHONHOME", "__PYVENV_LAUNCHER__"})
_UV_CHILD_STRIP_VARS = _PYTHON_CHILD_STRIP_VARS | frozenset({
    "VIRTUAL_ENV",
    "UV_PYTHON",
    "UV_PYTHON_PREFERENCE",
    "UV_NO_MANAGED_PYTHON",
})


def sanitized_child_env(
    base_env: dict[str, str] | None = None,
    *,
    isolate_uv: bool = False,
    overrides: dict[str, str] | None = None,
) -> dict[str, str]:
    """Return a copy of *base_env* (default: os.environ) with conflicting Python/uv vars removed.

    Strips PYTHONHOME and __PYVENV_LAUNCHER__ (plus VIRTUAL_ENV, UV_PYTHON, UV_PYTHON_PREFERENCE,
    and UV_NO_MANAGED_PYTHON when isolate_uv=True) case-insensitively on Windows and exact-case on
    POSIX, without mutating os.environ or stripping PYTHONPATH / PYTHONUTF8.
    """
    src = os.environ if base_env is None else base_env
    strip = _UV_CHILD_STRIP_VARS if isolate_uv else _PYTHON_CHILD_STRIP_VARS
    if os.name == "nt":
        out = {k: v for k, v in src.items() if k.upper() not in strip}
    else:
        out = {k: v for k, v in src.items() if k not in strip}
    if overrides:
        if os.name == "nt":
            override_upper = {k.upper() for k in overrides}
            out = {k: v for k, v in out.items() if k.upper() not in override_upper}
        out.update(overrides)
    return out


def isolated_windows_uv_path(
    uv_path: str | Path,
    shim_dir: Path,
    *,
    base_path: str | None = None,
) -> str:
    """Create a directory containing ONLY `uv.cmd` forwarding to *uv_path* and return a minimal Windows PATH.

    Unlike adding `Path(uv_path).parent` to PATH, this prevents co-located `python.exe`/`python3.exe`
    (e.g. in `~/.local/bin` or MSYS2 `ucrt64\\bin`) from leaking into uv-only checks while still
    launching `uv` from its real directory so sibling runtime DLLs resolve normally.
    """
    import ntpath

    def _win_norm(p: str | Path) -> str:
        # MSYS2 Python patches ntpath.sep to "/" when MSYSTEM is set; force Windows backslashes for cmd.exe/PATH.
        return ntpath.normpath(str(p)).replace("/", "\\")

    shim_dir.mkdir(parents=True, exist_ok=True)
    real_uv = _win_norm(uv_path)
    escaped_uv = real_uv.replace("%", "%%")
    encoding = "ascii" if escaped_uv.isascii() else ("mbcs" if os.name == "nt" else "utf-8")
    (shim_dir / "uv.cmd").write_text(
        f'@echo off\r\nsetlocal\r\nset "ERRORLEVEL="\r\n"{escaped_uv}" %*\r\nexit /b %ERRORLEVEL%\r\n',
        encoding=encoding,
        newline="",
    )
    raw_base = common.minimal_path() if base_path is None else base_path
    entries = [_win_norm(entry) for entry in raw_base.split(";") if entry]
    entries.append(_win_norm(shim_dir))
    return ";".join(entries)


def check_bridge_alone(s: Step, bridge: Path, version: str) -> str:
    """Runs the Ethernet bridge as a user's computer does, with a PATH of the system's directories only and maybe
    without Npcap or libpcap: what vehicle_sil_launch check --connect and connections ask it (--describe,
    --list-targets --json). Opens no adapter. Returns a note for the summary."""
    env = dict(os.environ, PATH=common.minimal_path())
    # The arguments vehicle_sil_launch check --connect ETH=<interface> gives it (the interface is not opened).
    described = common.run_json(s, [bridge, "--network", "ETH", "--interface", "vsil-verify0", "--all-frames", "--describe",
                                    "--name", "bridge.ETH"], env)
    networks = described.get("networks") or [{}]
    if (described.get("vehicle_sil") != version or described.get("name") != "bridge.ETH"
            or networks[0].get("name") != "ETH" or networks[0].get("kind") != "ethernet"):
        raise StepFailed(f"{bridge.name} --describe does not describe bridge.ETH on the Ethernet network ETH of "
                         f"vehicle-sil {version}: {described}")
    found = []
    # The default backend (npcap on Windows, packet on Linux), and on Linux pcap too: a list, or, where the pcap
    # library is not installed, the error library-missing in the JSON with exit code 3.
    for backend in [None] + ([] if common.WINDOWS else ["pcap"]):
        command = [bridge, "--list-targets", "--json"] + (["--backend", backend] if backend else [])
        listed = common.run_json(s, command, env, codes=(0, 3))
        error = listed.get("error")
        if listed.get("tool") != "vehicle_sil_ethernet_bridge" or (
                error is not None and error.get("code") != "library-missing"):
            raise StepFailed(f"{bridge.name} {' '.join(command[1:])} answers neither a list nor library-missing: "
                             f"{json.dumps(listed)[:300]}")
        count = len(listed.get("targets") or [])
        found.append(f"{listed.get('backend')}: " + (f"{count} interface{'' if count == 1 else 's'}" if error is None
                                                      else "library-missing"))
    return f"{bridge.name} --describe and --list-targets --json ({', '.join(found)})"


def check_socketcan_bridge_alone(s: Step, bridge: Path, version: str) -> str:
    """Runs the SocketCAN bridge as a user's computer does, with a PATH of the system's directories only: --describe
    and --list-targets --json, which open no interface. Returns a note for the summary."""
    env = dict(os.environ, PATH=common.minimal_path())
    described = common.run_json(s, [bridge, "--network", "CAN", "--interface", "vsil-verify0", "--describe",
                                    "--name", "bridge.CAN"], env)
    networks = described.get("networks") or [{}]
    if (described.get("vehicle_sil") != version or described.get("name") != "bridge.CAN"
            or networks[0].get("name") != "CAN" or networks[0].get("kind") != "can"):
        raise StepFailed(f"{bridge.name} --describe does not describe bridge.CAN on the CAN network CAN of "
                         f"vehicle-sil {version}: {described}")
    listed = common.run_json(s, [bridge, "--list-targets", "--json"], env)
    if listed.get("tool") != "vehicle_sil_socketcan_bridge" or listed.get("error") is not None:
        raise StepFailed(f"{bridge.name} --list-targets --json answers no list: {json.dumps(listed)[:300]}")
    count = len(listed.get("targets") or [])
    return f"{bridge.name} --describe and --list-targets --json ({count} CAN interface{'' if count == 1 else 's'})"


def check_can_bus_simulator_alone(s: Step, simulator: Path, version: str) -> str:
    """Runs the CAN bus simulator as a user's computer does, with a PATH of the system's directories only:
    --version, which prints the vehicle-sil and SIL Kit versions without connecting to a registry. Returns a note
    for the summary."""
    env = dict(os.environ, PATH=common.minimal_path())
    p = s.run([simulator, "--version"], env=env, capture=True, timeout=60)
    out = p.stdout.strip()
    if not re.match(rf"^vehicle-sil CAN bus simulator {re.escape(version)} \(SIL Kit .+\)$", out):
        raise StepFailed(f"{simulator.name} --version does not report vehicle-sil {version}: {out!r}")
    return f"{simulator.name} --version ({out})"


def check_client_package_manifest(client_pkg: Path, version: str) -> None:
    """Verify the staged npm client tarball's package/package.json name and version."""
    try:
        with tarfile.open(client_pkg, "r:gz") as tar:
            member = tar.extractfile("package/package.json")
            if member is None:
                raise StepFailed(f"{client_pkg.name} has no package/package.json")
            with member:
                manifest = json.load(member)
    except (OSError, tarfile.TarError, EOFError, zlib.error, KeyError, ValueError) as e:
        raise StepFailed(f"{client_pkg.name} has no readable package/package.json: {e}") from None
    if not isinstance(manifest, dict):
        raise StepFailed(
            f"{client_pkg.name} package/package.json must be a JSON object, got {type(manifest).__name__}"
        )
    if manifest.get("name") != "@vehicle-sil/gui-client" or manifest.get("version") != version:
        raise StepFailed(
            f"{client_pkg.name} package/package.json says {manifest.get('name')!r}@{manifest.get('version')!r}, "
            f"expected '@vehicle-sil/gui-client'@{version!r}"
        )


def verify_client_archive_layout(tools: Path) -> tuple[str, ...]:
    """Verifies 2-location parity (`python/vehicle_sil_gui/client/` vs `client/`), manifest validity, and zero stale chunks."""
    server_client = tools / "python" / "vehicle_sil_gui" / "client"
    public_client = tools / "client"
    try:
        server_chunks = common.read_client_manifest_chunks(server_client)
        public_chunks = common.read_client_manifest_chunks(public_client)
    except ValueError as e:
        raise StepFailed(str(e)) from None
    if server_chunks != public_chunks:
        raise StepFailed(
            f"client chunk manifest differs between python/vehicle_sil_gui/client/ ({server_chunks}) "
            f"and client/ ({public_chunks})"
        )
    expected_rels = (*common.CLIENT_BUNDLES, common.CLIENT_MANIFEST, *public_chunks)
    for rel in expected_rels:
        srv_file = server_client / rel
        pub_file = public_client / rel
        if srv_file.is_symlink() or not srv_file.is_file():
            raise StepFailed(f"archive missing or symlinked python/vehicle_sil_gui/client/{rel}")
        if pub_file.is_symlink() or not pub_file.is_file():
            raise StepFailed(f"archive missing or symlinked client/{rel}")
        if srv_file.read_bytes() != pub_file.read_bytes():
            raise StepFailed(f"archive file differs between python/vehicle_sil_gui/client/{rel} and client/{rel}")
    for label, root_dir in (("python/vehicle_sil_gui/client", server_client), ("client", public_client)):
        chunks_dir = root_dir / "chunks"
        actual_chunks = (
            tuple(sorted(f"chunks/{p.name}" for p in chunks_dir.iterdir() if p.is_file()))
            if chunks_dir.is_dir()
            else ()
        )
        if actual_chunks != public_chunks:
            raise StepFailed(
                f"{label}/chunks/ contains {actual_chunks}, expected exact manifest list {public_chunks}"
            )
    return public_chunks


def verify_external_client_copy_node(s: Step, client_dir: Path) -> None:
    """Copies ONLY `client/` (without `.tgz` or repo files) to an empty temp dir and checks real Node ESM import identity."""
    node = shutil.which("node")
    if not node:
        return
    chunks = common.read_client_manifest_chunks(client_dir)
    with tempfile.TemporaryDirectory(prefix="vsil-ext-client-") as tmp:
        ext_root = Path(tmp)
        common.stage_client_dir(client_dir, ext_root / "client", chunks)
        probe = (
            "import * as root from './client/vehicle-sil-gui-client.mjs';\n"
            "import * as ui from './client/vehicle-sil-gui-ui.mjs';\n"
            "import * as can from './client/vehicle-sil-gui-can.mjs';\n"
            "import * as low from './client/vehicle-sil-gui-low.mjs';\n"
            "import * as proto from './client/vehicle-sil-gui-protocol.mjs';\n"
            "import * as panel from './client/vehicle-sil-gui-panel.mjs';\n"
            "const rootKeys = Object.keys(root).sort();\n"
            "if (JSON.stringify(rootKeys) !== JSON.stringify(['ActionError', 'connect', 'createFront', 'until', 'watch'])) {\n"
            "  throw new Error('unexpected root exports: ' + JSON.stringify(rootKeys));\n"
            "}\n"
            "if (root.ActionError !== low.ActionError) throw new Error('ActionError identity mismatch');\n"
            "const f = root.createFront({ baseUrl: 'http://127.0.0.1:1/', autoConnect: false });\n"
            "try {\n"
            "  if ('low' in f || f.low !== undefined) throw new Error('front.low unexpectedly present');\n"
            "  if (typeof low.getLowClient(f).connect !== 'function') throw new Error('getLowClient failed');\n"
            "} finally {\n"
            "  f.close();\n"
            "}\n"
            "if (typeof ui.createWaveforms !== 'function' || typeof can.createCanQueryController !== 'function' ||\n"
            "    typeof proto.readAppInfo !== 'function' || typeof panel.definePanel !== 'function') {\n"
            "  throw new Error('subpath export missing');\n"
            "}\n"
        )
        script = ext_root / "check.mjs"
        script.write_text(probe, encoding="utf-8")
        s.run([node, str(script)], cwd=ext_root, timeout=60)


def stop(p: subprocess.Popen) -> None:
    if p.poll() is not None:
        return
    if common.WINDOWS:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
    else:
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
    try:
        p.wait(timeout=30)
    except subprocess.TimeoutExpired:
        if not common.WINDOWS:
            os.killpg(p.pid, signal.SIGKILL)
        p.wait()


def verify_gui(s: Step, tools: Path, project: Path, entry: list[str], version: str, web: Path | None = None,
               extra_env: dict[str, str] | None = None) -> None:
    """Starts the archive's vehicle-sil-gui (entry: how to start it) on the project and asks it what a screen would
    ask first. With web: started with --web web (a screen of one's own); asks for its page, its client library and
    api/app."""
    command = entry + ["--json", "--no-browser", *(["--web", str(web)] if web else []), "simulation.yaml"]
    s.write(f"$ {' '.join(command)}   (in {project})")
    flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    popen_kwargs: dict[str, object] = {}
    if extra_env:
        env = dict(os.environ)
        env.update(extra_env)
        popen_kwargs["env"] = env
    p = subprocess.Popen(command, cwd=project, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                         start_new_session=not common.WINDOWS, creationflags=flags, **popen_kwargs)
    lines: queue.Queue = queue.Queue()

    def read() -> None:
        for line in p.stdout:
            s.write(line)
            lines.put(line)
        lines.put(None)
    threading.Thread(target=read, daemon=True).start()
    try:
        info = None
        deadline = time.monotonic() + 600  # the first start may download Python and the packages
        while info is None:
            try:
                line = lines.get(timeout=max(0.1, deadline - time.monotonic()))
            except queue.Empty:
                raise StepFailed("vehicle-sil-gui wrote no {\"vehicle_sil_gui\": ...} line within 600 s")
            if line is None:
                raise StepFailed(f"vehicle-sil-gui ended (exit code {p.wait()}) before it said where it listens")
            if line.startswith("{"):
                info = json.loads(line)
        proto_ver = info.get("vehicle_sil_gui")
        if type(proto_ver) is not int or proto_ver < 7:
            raise StepFailed(
                f"vehicle-sil-gui reported unsupported protocol version {proto_ver!r} (expected >= 7): {info}"
            )
        base = f"http://127.0.0.1:{info['port']}/"
        token = info["url"].split("#token=", 1)[1]
        headers = {"Authorization": f"Bearer {token}"}

        def get(path: str, body: dict | None = None, token: bool = True) -> bytes:
            h = dict(headers) if token else {"Sec-Fetch-Mode": "navigate", "Accept": "text/html"}
            data = None
            if body is not None:
                h.update({"Origin": base.rstrip("/"), "Content-Type": "application/json"})
                data = json.dumps(body).encode()
            request = urllib.request.Request(base + path, data=data, headers=h)
            try:
                with urllib.request.urlopen(request, timeout=180) as response:
                    return response.read()
            except urllib.error.HTTPError as e:
                raise StepFailed(f"{path}: HTTP {e.code} {e.read()[:300]!r}") from None

        def get_json_object(path: str, body: dict | None = None) -> dict:
            raw = get(path, body=body)
            try:
                parsed = json.loads(raw)
            except ValueError as e:
                raise StepFailed(f"{path} did not write valid JSON: {e}: {raw[:300]!r}") from None
            if not isinstance(parsed, dict):
                raise StepFailed(f"{path} must return a JSON object, got {type(parsed).__name__}: {raw[:300]!r}")
            return parsed

        def expect_status(path: str, expected_status: int) -> None:
            request = urllib.request.Request(
                base + path,
                headers={"Sec-Fetch-Mode": "navigate", "Accept": "text/html"},
            )
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    actual = response.status
            except urllib.error.HTTPError as e:
                actual = e.code
            if actual != expected_status:
                raise StepFailed(f"{path}: expected HTTP {expected_status}, got HTTP {actual}")

        def verify_vsil_serving() -> None:
            server_client = tools / "python" / "vehicle_sil_gui" / "client"
            for name in common.CLIENT_BUNDLES:
                served = get(f"vsil/{name}", token=False)
                expected_file = server_client / name
                if expected_file.is_file() and served != expected_file.read_bytes():
                    raise StepFailed(f"the GUI server does not serve the archive's vsil/{name}")
            manifest_path = server_client / common.CLIENT_MANIFEST
            if manifest_path.is_file():
                try:
                    chunks = common.read_client_manifest_chunks(server_client)
                except ValueError as e:
                    raise StepFailed(str(e)) from None
                for rel in chunks:
                    if get(f"vsil/{rel}", token=False) != (server_client / rel).read_bytes():
                        raise StepFailed(f"the GUI server does not serve the archive's vsil/{rel}")
            expect_status(f"vsil/{common.CLIENT_MANIFEST}", 404)
            expect_status("vsil/chunks/chunk-deadbeef.mjs", 404)

        if web is not None:
            page = get("", token=False).decode("utf-8", "replace")
            if 'src="main.js"' not in page:
                raise StepFailed(f"vehicle-sil-gui --web {web} does not serve the starter's index.html: {page[:300]!r}")
            if "/vsil/vehicle-sil-gui-elements.mjs" not in page:
                raise StepFailed(f"vehicle-sil-gui --web {web}: the starter's index.html does not load the parts from /vsil/")
            verify_vsil_serving()
            app = get_json_object("api/app")
            if app.get("vehicle_sil_gui") != proto_ver:
                raise StepFailed(
                    f"vehicle-sil-gui --web {web}: api/app protocol {app.get('vehicle_sil_gui')!r} != ready {proto_ver!r}"
                )
            if "variables" in app:
                raise StepFailed(
                    f"vehicle-sil-gui --web {web}: api/app unexpectedly includes removed 'variables' field: {app}"
                )
            if app.get("version") != version:
                raise StepFailed(
                    f"vehicle-sil-gui --web {web}: api/app says version {app.get('version')!r}, expected {version!r}"
                )
            launcher = app.get("launcher") or {}
            launcher_features = (launcher.get("version") or {}).get("features") or []
            if (
                not launcher.get("usable")
                or "control-server" not in launcher_features
                or "initial-control-v1" not in launcher_features
            ):
                raise StepFailed(
                    f"vehicle-sil-gui --web {web}: api/app launcher is not control-capable: {launcher}"
                )
            s.notes.append(f"{Path(entry[-1]).name} --web gui_starter: page, vsil/ files and chunks served, api/app answered")
            return
        app = get_json_object("api/app")
        s.write(json.dumps(app, indent=1)[:3000])
        if app.get("vehicle_sil_gui") != proto_ver:
            raise StepFailed(
                f"the GUI server api/app protocol {app.get('vehicle_sil_gui')!r} != ready {proto_ver!r}: {app}"
            )
        if "variables" in app:
            raise StepFailed(f"api/app unexpectedly includes removed 'variables' field: {app}")
        if app.get("version") != version:
            raise StepFailed(f"the GUI server says version {app.get('version')!r}, expected {version!r}: {app}")
        launcher = app.get("launcher") or {}
        launcher_features = (launcher.get("version") or {}).get("features") or []
        if (
            not launcher.get("usable")
            or Path(launcher.get("path", "")).resolve() != (tools / "bin" / f"vehicle_sil_launch{common.EXE}").resolve()
            or "control-server" not in launcher_features
            or "initial-control-v1" not in launcher_features
        ):
            raise StepFailed(f"the GUI server does not use the archive's control-capable launcher: {launcher}")
        page = get("").decode("utf-8", "replace")
        if "<app-root" not in page:
            raise StepFailed("the GUI server does not serve the built screen (no <app-root> in its page)")
        # The timeline page, without the token as the screen's files (its link: the Scenario card of a run)
        timeline = get("timeline/", token=False).decode("utf-8", "replace")
        if 'src="vehicle-sil-timeline.js"' not in timeline or 'src="page.js"' not in timeline:
            raise StepFailed(f"the GUI server does not serve the timeline page at timeline/: {timeline[:300]!r}")
        for name in ("vehicle-sil-timeline.js", "page.js"):
            if get(f"timeline/{name}", token=False) != (tools / "python" / "vehicle_sil_gui" / "timeline" /
                                                        name).read_bytes():
                raise StepFailed(f"the GUI server does not serve the archive's timeline/{name}")
        # The client entrypoints, CSS, panel.d.ts, and registered chunks without the token; manifest & unregistered chunks 404.
        verify_vsil_serving()
        checked = get_json_object("api/check", {"file": "simulation.yaml"})
        if checked.get("exit_code") != 0:
            raise StepFailed(f"api/check of simulation.yaml ended with {checked.get('exit_code')}")
        # Live control-capable smoke: start paused, verify variables reach ready (never 'off'), write before
        # step 0, step 500 ms, read back updated Engine speed, and stop cleanly.
        started = get_json_object("api/run", {"file": "simulation.yaml", "start_paused": True, "speed": "max"})
        run_id = started.get("run_id")
        instance = started.get("instance")
        if not isinstance(run_id, str) or not run_id or not isinstance(instance, str) or not instance:
            raise StepFailed(f"api/run did not return run_id/instance: {started}")
        try:
            ready_deadline = time.monotonic() + 60
            last_sess: dict | None = None
            engine_target: dict[str, object] | None = None
            while True:
                sess_resp = get_json_object("api/session")
                sess = sess_resp.get("session")
                last_sess = sess if isinstance(sess, dict) else None
                if last_sess is not None and last_sess.get("id") == run_id:
                    variables = last_sess.get("variables") or {}
                    vstate = variables.get("state")
                    initial = variables.get("initial") if isinstance(variables.get("initial"), dict) else {}
                    initial_state = initial.get("state")
                    if vstate == "off":
                        raise StepFailed(f"api/session reported removed variables state 'off': {variables}")
                    if initial_state == "failed":
                        raise StepFailed(f"control smoke run initial catalog failed: {initial}")
                    if vstate in ("failed", "ended") or last_sess.get("state") == "ended":
                        raise StepFailed(
                            f"control smoke run ended or failed before ready: state={last_sess.get('state')}, "
                            f"variables={variables}"
                        )
                    lstate = last_sess.get("launcher_state") or {}
                    peers = variables.get("peers") or []
                    engine_peer = next(
                        (
                            peer
                            for peer in peers
                            if isinstance(peer, dict)
                            and peer.get("name") == "Engine"
                            and peer.get("connected") is True
                            and peer.get("step0_eligible") is True
                        ),
                        None,
                    )
                    if (
                        vstate == "ready"
                        and initial_state == "ready"
                        and lstate.get("paused_at_ns") is not None
                        and engine_peer is not None
                    ):
                        incarnation = engine_peer.get("incarnation")
                        connection_id = engine_peer.get("connection_id")
                        if (
                            not isinstance(incarnation, str)
                            or not incarnation
                            or isinstance(connection_id, bool)
                            or not isinstance(connection_id, int)
                            or connection_id < 1
                            or connection_id > (1 << 64) - 1
                        ):
                            raise StepFailed(
                                f"control smoke Engine peer missing valid target identity: {engine_peer}"
                            )
                        engine_target = {"incarnation": incarnation, "connection_id": connection_id}
                        break
                if time.monotonic() >= ready_deadline:
                    raise StepFailed(
                        f"control smoke run {run_id} did not become paused+ready within 60 s: {last_sess}"
                    )
                time.sleep(0.05)
            stepped = get_json_object(
                f"api/runs/{run_id}/step-and-read",
                {
                    "instance": instance,
                    "step_ms": 500,
                    "writes": {"Engine": {"engine.throttle": 50}},
                    "targets": {"Engine": engine_target},
                    "read": {
                        "throttle": "Engine.engine.throttle",
                        "speed": "Engine.engine.speed",
                    },
                },
            )
            readings = stepped.get("readings") or {}
            throttle = readings.get("throttle") or {}
            speed = readings.get("speed") or {}
            speed_val = speed.get("value")
            if (
                stepped.get("status") != "ok"
                or stepped.get("all_writes_applied") is not True
                or throttle.get("status") != "observed"
                or throttle.get("value") != 50
                or speed.get("status") != "observed"
                or not isinstance(speed_val, (int, float))
                or isinstance(speed_val, bool)
                or speed_val < 1700
            ):
                raise StepFailed(f"api/runs/{run_id}/step-and-read control smoke failed: {stepped}")
        finally:
            try:
                get_json_object("api/stop-session", {"instance": instance, "run_id": run_id})
            except (StepFailed, OSError):
                pass
        s.notes.append(f"{Path(entry[-1]).name}: protocol v{proto_ver}, control launcher usable, screen, timeline page, "
                       "vsil/ files, check and live write/step/read smoke passed")
    finally:
        stop(p)


_DERIVED_VERIFY_SOURCE = r"""#include "vehicle_sil/scenario/derived_plugin_v1.h"

#include <math.h>
#include <stdint.h>

typedef struct VerifyDerivedState {
    int dummy;
} VerifyDerivedState;

static int verify_create(const char* config_json, size_t config_json_len, void** out_handle)
{
    static VerifyDerivedState state = {0};
    (void)config_json;
    (void)config_json_len;
    if (!out_handle) {
        return 1;
    }
    *out_handle = &state;
    return 0;
}

static void verify_destroy(void* handle)
{
    (void)handle;
}

static int verify_reset(void* handle)
{
    (void)handle;
    return 0;
}

static int verify_step(void* handle,
                       int64_t trigger_sample_ns,
                       uint64_t trigger_gen,
                       const VsilDerivedInput* inputs,
                       size_t num_inputs,
                       VsilDerivedOutput* outputs,
                       size_t num_outputs,
                       char* err_buf,
                       size_t err_buf_len)
{
    (void)handle;
    (void)trigger_sample_ns;
    (void)trigger_gen;
    (void)err_buf;
    (void)err_buf_len;
    if (num_inputs < 3 || num_outputs < 3) {
        return 1;
    }
    for (size_t i = 0; i < 3; ++i) {
        if ((inputs[i].flags & VSIL_SAMPLE_VALID) == 0u) {
            outputs[0].state = VSIL_OUTPUT_INVALID;
            outputs[1].state = VSIL_OUTPUT_INVALID;
            outputs[2].state = VSIL_OUTPUT_INVALID;
            return 0;
        }
    }
    const double target_rpm = 800.0 + 20.0 * inputs[0].value;
    const double target_error = target_rpm - inputs[1].value;
    const double dash_lag = inputs[1].value - inputs[2].value;
    if (!isfinite(target_rpm) || !isfinite(target_error) || !isfinite(dash_lag)) {
        return 2;
    }
    outputs[0].value = target_rpm;
    outputs[0].state = VSIL_OUTPUT_NEW_SAMPLE;
    outputs[1].value = target_error;
    outputs[1].state = VSIL_OUTPUT_NEW_SAMPLE;
    outputs[2].value = dash_lag;
    outputs[2].state = VSIL_OUTPUT_NEW_SAMPLE;
    return 0;
}

static const VsilDerivedPluginV1 kVerifyDerivedPlugin = {
    VSIL_DERIVED_ABI_VERSION,
    "verify_derived",
    verify_create,
    verify_destroy,
    verify_reset,
    verify_step,
};

VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void)
{
    return &kVerifyDerivedPlugin;
}
"""


def _verify_control_version_and_derived_plugin(
    s: Step, project: Path, tools: Path, launch: Path, version: str
) -> None:
    """Checks packaged vehicle-sil-control --version and compiles/runs a C99 derived plugin from tools/include only."""
    wrapper_env = dict(os.environ)
    wrapper_env.pop("PYTHONPATH", None)
    wrapper_env.pop("VEHICLE_SIL_PYTHON", None)
    wrapper_cmd = (
        [str(project / "tools" / "current" / "bin" / "vehicle-sil-control.cmd")]
        if common.WINDOWS
        else ["/bin/sh", str(project / "tools" / "current" / "bin" / "vehicle-sil-control")]
    )
    p_ver = s.run(wrapper_cmd + ["--version"], cwd=project, env=wrapper_env, capture=True, timeout=60)
    expected_ver = f"vehicle-sil-control {version}"
    if p_ver.stdout.strip() != expected_ver:
        raise StepFailed(
            f"{Path(wrapper_cmd[-1]).name} --version printed {p_ver.stdout.strip()!r}, expected {expected_ver!r}"
        )

    compiler = shutil.which("gcc") if common.WINDOWS else (shutil.which("cc") or shutil.which("gcc"))
    if not compiler:
        need_name = "gcc" if common.WINDOWS else "cc or gcc"
        raise StepFailed(f"no C compiler ({need_name}) found on PATH to compile the derived plugin verification probe")

    isolated = Path(tempfile.mkdtemp(prefix="vsil-derived-verify-"))
    derived_dir = project / "scenarios_derived"
    manifest_path = project / "derived.json"
    try:
        src_path = isolated / "verify_derived.c"
        lib_name = "verify_derived.dll" if common.WINDOWS else "libverify_derived.so"
        lib_path = isolated / lib_name
        src_path.write_text(_DERIVED_VERIFY_SOURCE, encoding="utf-8", newline="\n")
        include_dir = tools / "include"
        compile_cmd = [
            compiler, "-std=c99", "-O2", "-Wall", "-Wextra", "-Werror", "-shared",
            *(["-static-libgcc"] if common.WINDOWS else ["-fPIC"]),
            f"-I{include_dir}", str(src_path), "-o", str(lib_path),
        ]
        s.run(compile_cmd, cwd=isolated, timeout=120)
        if not lib_path.is_file():
            raise StepFailed(f"derived plugin compiler did not produce {lib_path}")

        derived_dir.mkdir(parents=True, exist_ok=True)
        scen_path = derived_dir / "verify_derived.yaml"
        tl_path = derived_dir / "verify_derived.timeline.json"
        manifest_path.write_text(
            json.dumps(
                {
                    "$schema": "schema/derived.schema.json",
                    "vehicle_sil_derived": 1,
                    "plugins": [
                        {
                            "plugin": "verify_derived",
                            "participant": "Derived",
                            "step_ms": 10,
                            "trigger": "Engine.engine.speed",
                            "inputs": [
                                "Engine.engine.throttle",
                                "Engine.engine.speed",
                                "Dashboard.dashboard.engine_speed",
                            ],
                            "outputs": ["target_rpm", "target_error", "dash_lag"],
                        }
                    ],
                },
                indent=2,
            ) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        scen_path.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: verify derived plugin\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - wait_until: { Engine.engine.speed: { ge: 1800 } }\n"
            "    timeout_ms: 600\n"
            "  - wait_until: { Dashboard.dashboard.engine_speed: { ge: 1800 } }\n"
            "    timeout_ms: 300\n"
            "  - expect:\n"
            "      Derived.target_rpm: { near: 1800, tolerance: 5 }\n"
            "      Derived.target_error: { near: 0, tolerance: 5 }\n"
            "      Derived.dash_lag: { near: 0, tolerance: 5 }\n"
            "    within_ms: 200\n",
            encoding="utf-8",
            newline="\n",
        )

        # 1. check validates manifest & scenario without loading the shared library.
        p_check = s.run(
            [launch, "check", "--json", "simulation.yaml", "--scenario", "scenarios_derived/verify_derived.yaml",
             "--derived", "derived.json"],
            cwd=project, check=False, capture=True, timeout=300,
        )
        try:
            checked = json.loads(p_check.stdout)
        except json.JSONDecodeError:
            raise StepFailed(
                f"check --derived wrote no JSON (exit code {p_check.returncode}): {p_check.stdout[:300]!r}"
            ) from None
        check_errors = [
            f"{f.get('code')}: {f.get('message')}"
            for f in checked.get("findings", [])
            if f.get("severity") == "error"
        ]
        if p_check.returncode != 0 or check_errors:
            raise StepFailed(
                f"check --derived failed (exit {p_check.returncode}): " + "; ".join(check_errors)[:600]
            )

        # 2. run WITHOUT --allow-derived-plugin must fail with exit 3 and derived-unpermitted.
        p_unperm = s.run(
            [launch, "run", "--json", "--speed", "max", "simulation.yaml",
             "--scenario", "scenarios_derived/verify_derived.yaml", "--derived", "derived.json"],
            cwd=project, check=False, capture=True, timeout=300,
        )
        try:
            unperm_json = json.loads(p_unperm.stdout)
        except json.JSONDecodeError:
            raise StepFailed(
                f"run --derived without --allow-derived-plugin wrote no JSON (exit {p_unperm.returncode}): "
                f"{p_unperm.stdout[:300]!r}"
            ) from None
        unperm_codes = [f.get("code") for f in unperm_json.get("findings", [])]
        if p_unperm.returncode != 3 or "derived-unpermitted" not in unperm_codes:
            raise StepFailed(
                f"run --derived without --allow-derived-plugin exited {p_unperm.returncode} with codes "
                f"{unperm_codes!r}, expected exit 3 and 'derived-unpermitted'"
            )

        # 3. run WITH --allow-derived-plugin computes real ECU values and records derived outputs in timeline.
        s.run(
            [launch, "run", "--speed", "max", "simulation.yaml",
             "--scenario", "scenarios_derived/verify_derived.yaml", "--derived", "derived.json",
             "--allow-derived-plugin", f"verify_derived={lib_path.resolve()}",
             "--timeline", str(tl_path)],
            cwd=project, timeout=300,
        )
        py_env = dict(os.environ, PYTHONPATH=str(tools / "python"))
        p_sum = s.run(
            [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "summary", str(tl_path), "--json"],
            cwd=project, env=py_env, capture=True, timeout=60,
        )
        try:
            summary = json.loads(p_sum.stdout)
        except json.JSONDecodeError:
            raise StepFailed(
                f"timeline summary --json for derived run wrote invalid JSON: {p_sum.stdout[:300]!r}"
            ) from None
        var_names = {
            item.get("name")
            for item in (summary.get("variables") or {}).get("items") or []
            if isinstance(item, dict)
        }
        expected_vars = {"Derived.target_rpm", "Derived.target_error", "Derived.dash_lag"}
        missing_vars = sorted(expected_vars - var_names)
        if missing_vars:
            raise StepFailed(
                f"derived timeline summary missing expected series {missing_vars}: saw {sorted(n for n in var_names if n)}"
            )
    finally:
        manifest_path.unlink(missing_ok=True)
        shutil.rmtree(derived_dir, ignore_errors=True)
        shutil.rmtree(isolated, ignore_errors=True)


def verify_command(args: argparse.Namespace) -> int:
    archive = Path(args.archive).resolve()
    if not archive.is_file():
        raise Usage(f"{archive}: no such file (make it with scripts/package.py tools)")
    common.need("cmake", "the template's build")
    common.need("uv", "the GUI server's Python packages")
    version = pkg_version.project_version()
    top, name = common.names(version)
    if archive.name != name:
        raise Usage(f"{archive.name} is not the tools archive of vehicle-sil {version} for {common.PLATFORM} ({name})")
    work = Path(tempfile.mkdtemp(prefix="vehicle-sil-verify-"))
    project = work / "project"
    tools = project / "tools" / top
    preset = "windows" if common.WINDOWS else "linux"
    launch = tools / "bin" / common.LAUNCHER
    print(f"package: verify {archive.name} in {work}", flush=True)

    def unpack(s: Step) -> None:
        pkg_tools.copy_template(project)
        s.run([sys.executable, "-I", project / "get_tools.py", "--archive", archive, "--sha256", common.sha256_of(archive)],
              cwd=project)
        for path in ["VERSION", "LICENSE", "THIRD_PARTY_NOTICES.md", f"bin/{common.LAUNCHER}",
                     f"bin/{common.CAN_BUS_SIMULATOR}", f"bin/{common.ETHERNET_BRIDGE}",
                     "bin/vehicle-sil-gui", "bin/vehicle-sil-control",
                     "python/requirements.txt", "python/requirements-control.txt",
                     "python/vehicle_sil_gui/web/index.html",
                     *(f"python/vehicle_sil_gui/timeline/{name}" for name in common.TIMELINE_PAGE),
                     *(f"python/vehicle_sil_gui/client/{name}" for name in (*common.CLIENT_BUNDLES, common.CLIENT_MANIFEST)),
                     "python/vehicle_sil_control/py.typed",
                     "python/vehicle_sil_control/_time_plan.py",
                     "python/vehicle_sil_control/_write_verify.py",
                     "python/vehicle_sil_control/yaml_migrate_check.py",
                     f"python/vehicle_sil_control/_native/{common.can_log_c_lib()}",
                     "python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2.py",
                     "python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2_grpc.py",
                     *(f"client/{name}" for name in (*common.CLIENT_BUNDLES, common.CLIENT_MANIFEST)),
                     f"client/{common.client_package_path(version).name}",
                     *(f"client/{name}" for name in common.CLIENT_READMES),
                     *(f"client/{name}" for name in common.TIMELINE_ELEMENT),
                     "gui_starter/index.html", "gui_starter/main.js",
                     *common.ARCHIVE_SCHEMAS,
                     *common.ARCHIVE_HEADERS,
                     *(f"protocol/{rel}" for rel in common.PROTOCOL_SPECS),
                     *(f"skills/{skill}/SKILL.md" for skill in common.USER_SKILLS)] + (
                ["bin/vehicle-sil-gui.cmd", "bin/vehicle-sil-control.cmd"] if common.WINDOWS else [f"bin/{common.SOCKETCAN_BRIDGE}"]):
            if not (tools / path).is_file():
                raise StepFailed(f"the archive has no {top}/{path}")
        current_ptr = project / "tools" / "current"
        if not (current_ptr / "VERSION").is_file() or (current_ptr / "VERSION").read_text(encoding="utf-8").strip() != version:
            raise StepFailed(f"tools/current pointer missing or wrong version in {project / 'tools'}")
        for label, skills_dir in (("tools skills/", tools / "skills"), ("template .agents/skills/", project / ".agents" / "skills")):
            if not skills_dir.is_dir():
                raise StepFailed(f"{label} directory is missing: {skills_dir}")
            entries = sorted(p.name for p in skills_dir.iterdir())
            if entries != sorted(common.USER_SKILLS):
                raise StepFailed(f"{label} contains {entries}, expected exactly {sorted(common.USER_SKILLS)}")
            for forbidden in ("agent-prompt-design", "run-challenge"):
                if (skills_dir / forbidden).exists():
                    raise StepFailed(f"{label} must not include developer skill {forbidden!r}")
            for skill in common.USER_SKILLS:
                skill_dir = skills_dir / skill
                if skill_dir.is_symlink() or not (skill_dir / "SKILL.md").is_file() or (skill_dir / "SKILL.md").is_symlink():
                    raise StepFailed(f"{label}{skill}/SKILL.md is missing or is a symbolic link")
                for item in skill_dir.rglob("*"):
                    if item.is_symlink():
                        raise StepFailed(f"{label} contains a symbolic link: {item}")
        native_rel = f"python/vehicle_sil_control/_native/{common.can_log_c_lib()}"
        if (tools / native_rel).is_symlink():
            raise StepFailed(f"{top}/{native_rel} must be a regular file, not a symbolic link")
        if (tools / "bin" / common.can_log_c_lib()).exists():
            raise StepFailed(f"{top}/bin/{common.can_log_c_lib()} must not exist in bin/")
        for dst_rel, src in common.ARCHIVE_HEADERS.items():
            dst = tools / dst_rel
            if dst.is_symlink() or not dst.is_file():
                raise StepFailed(f"{top}/{dst_rel} must be a regular file, not a symbolic link")
            if dst.read_bytes() != src.read_bytes():
                raise StepFailed(f"{top}/{dst_rel} differs from canonical source {src}")
        tpl_derived_schema = project / "schema" / "derived.schema.json"
        if tpl_derived_schema.is_symlink() or not tpl_derived_schema.is_file():
            raise StepFailed("template project/schema/derived.schema.json is missing or is a symbolic link")
        if tpl_derived_schema.read_bytes() != (common.ROOT / "schema" / "derived.schema.json").read_bytes():
            raise StepFailed("template project/schema/derived.schema.json differs from canonical repo source")
        if (project / "include").exists():
            raise StepFailed("template project/include/ must not duplicate tools archive headers")
        check_client_package_manifest(tools / "client" / common.client_package_path(version).name, version)
        verify_client_archive_layout(tools)
        verify_external_client_copy_node(s, tools / "client")
        for name in common.CLIENT_READMES:
            in_fence = False
            for line in (tools / "client" / name).read_text(encoding="utf-8").splitlines():
                if line.lstrip().startswith("```"):
                    in_fence = not in_fence
                    continue
                if not in_fence and "](../" in line:
                    raise StepFailed(
                        f"{top}/client/{name} still contains a relative '../' link: {line.strip()}"
                    )

    def alone(s: Step) -> None:
        env = dict(os.environ, PATH=common.minimal_path())
        p = s.run([launch, "version", "--json"], env=env, capture=True)
        info = json.loads(p.stdout)
        if (
            info.get("vehicle_sil") != version
            or "control-server" not in info.get("features", [])
            or "initial-control-v1" not in info.get("features", [])
        ):
            raise StepFailed(f"the archive's launcher is not vehicle-sil {version} with its control server: {info}")
        s.notes.append(f"PATH={env['PATH']}")
        s.notes.append(check_can_bus_simulator_alone(s, tools / "bin" / common.CAN_BUS_SIMULATOR, version))
        s.notes.append(check_bridge_alone(s, tools / "bin" / common.ETHERNET_BRIDGE, version))
        if not common.WINDOWS:
            s.notes.append(check_socketcan_bridge_alone(s, tools / "bin" / common.SOCKETCAN_BRIDGE, version))

    def build(s: Step) -> None:
        s.run(["cmake", "--preset", preset, f"-DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL={common.ROOT}"] + (args.cmake_arg or []),
              cwd=project)
        s.run(["cmake", "--build", "--preset", preset], cwd=project)

    def simulate(s: Step) -> None:
        for command in (["check", "simulation.yaml"], ["run", "--stop-at-ms", "1000", "simulation.yaml"],
                        ["run", "simulation.yaml", "--scenario", "scenarios/throttle_step.yaml"]):
            s.run([launch] + command, cwd=project, timeout=300)
        # Standalone template + multi-case scenario check --case, run --case, and test outside the repository.
        cases_dir = project / "scenarios_cases"
        tpl_dir = cases_dir / "templates"
        tpl_dir.mkdir(parents=True, exist_ok=True)
        try:
            (tpl_dir / "throttle_case.yaml").write_text(
                "vehicle_sil_scenario_template: 2\n"
                "parameters:\n"
                "  throttle: { type: integer }\n"
                "  min_speed: { type: integer }\n"
                "steps:\n"
                "  - name: apply throttle\n"
                "    set: { Engine.engine.throttle: \"${throttle}\" }\n"
                "  - name: wait engine speed\n"
                "    wait_until: { Engine.engine.speed: { ge: \"${min_speed}\" } }\n"
                "    timeout_ms: 500\n",
                encoding="utf-8",
                newline="\n",
            )
            (cases_dir / "multi_case.yaml").write_text(
                "vehicle_sil_scenario: 2\n"
                "params: { throttle: 30, min_speed: 1200 }\n"
                "cases:\n"
                "  low: { params: { throttle: 30, min_speed: 1200 } }\n"
                "  high: { params: { throttle: 50, min_speed: 1700 } }\n"
                "steps:\n"
                "  - name: run throttle template\n"
                "    template: templates/throttle_case.yaml\n"
                "    params: { throttle: \"${throttle}\", min_speed: \"${min_speed}\" }\n",
                encoding="utf-8",
                newline="\n",
            )
            s.run([launch, "check", "simulation.yaml", "--scenario", "scenarios_cases/multi_case.yaml", "--case", "low"],
                  cwd=project, timeout=300)
            s.run([launch, "run", "--speed", "max", "simulation.yaml", "--scenario", "scenarios_cases/multi_case.yaml",
                   "--case", "high"], cwd=project, timeout=300)
            p_test = s.run([launch, "test", "simulation.yaml", "scenarios_cases"],
                           cwd=project, capture=True, timeout=300)
            if "passed: 2 runs, 2 passed, 0 failed, 0 skipped" not in p_test.stdout:
                raise StepFailed(f"standalone template multi-case test did not pass both cases:\n{p_test.stdout[-500:]}")
        finally:
            shutil.rmtree(cases_dir, ignore_errors=True)
        # Selective CAN fault injection: vehicle_sil_can_bus_simulator is found next to vehicle_sil_launch in bin/
        # (strip any PATH directory that already holds a simulator, as connect() does for the Ethernet bridge).
        fault_dir = project / "scenarios_fault"
        fault_dir.mkdir(parents=True, exist_ok=True)
        try:
            fault_scenario = fault_dir / "can_fault.yaml"
            fault_timeline = fault_dir / "can_fault.timeline.json"
            fault_scenario.write_text(
                "vehicle_sil_scenario: 2\n"
                "name: can fault check\n"
                "faults:\n"
                "  - network: J1939_CAN\n"
                "    participant: Engine\n"
                "    direction: tx\n"
                "    from_ms: 150\n"
                "    until_ms: 600\n"
                "steps:\n"
                "  - wait_until: { Dashboard.dashboard.engine_lost: true }\n"
                "    timeout_ms: 600\n"
                "  - wait_until: { Dashboard.dashboard.engine_lost: false }\n"
                "    timeout_ms: 500\n",
                encoding="utf-8",
                newline="\n",
            )
            no_sim_path = [
                d for d in os.environ.get("PATH", "").split(os.pathsep)
                if d and not (Path(d) / common.CAN_BUS_SIMULATOR).is_file()
            ]
            no_sim_env = dict(os.environ, PATH=os.pathsep.join(no_sim_path))
            p_check = s.run(
                [launch, "check", "--json", "simulation.yaml", "--scenario", "scenarios_fault/can_fault.yaml"],
                cwd=project, env=no_sim_env, check=False, capture=True, timeout=300,
            )
            try:
                checked = json.loads(p_check.stdout)
            except json.JSONDecodeError:
                raise StepFailed(
                    f"check --scenario can_fault.yaml wrote no JSON (exit code {p_check.returncode}): "
                    f"{p_check.stdout[:300]!r}"
                ) from None
            fault_errors = [
                f"{f.get('code')}: {f.get('message')}"
                for f in checked.get("findings", [])
                if f.get("severity") == "error"
            ]
            if p_check.returncode != 0 or fault_errors:
                raise StepFailed(
                    f"check --scenario can_fault.yaml failed (exit {p_check.returncode}): "
                    + "; ".join(fault_errors)[:600]
                )
            s.run(
                [launch, "run", "--speed", "max", "simulation.yaml", "--scenario", "scenarios_fault/can_fault.yaml",
                 "--timeline", str(fault_timeline)],
                cwd=project, env=no_sim_env, timeout=300,
            )
            tl = json.loads(fault_timeline.read_text(encoding="utf-8"))
            fault_runs = tl.get("faults") or []
            if len(fault_runs) != 1 or fault_runs[0].get("placement") != "can_bus_simulator" or (
                    (fault_runs[0].get("drop_counts") or {}).get("tx_canceled", 0) <= 0):
                raise StepFailed(
                    f"fault scenario timeline does not report can_bus_simulator tx_canceled drops: {fault_runs!r}"
                )
        finally:
            shutil.rmtree(fault_dir, ignore_errors=True)
        # 0.10.0 expect_can scenarios with YAML and DBC codecs on the template's J1939_CAN (PGN 0xFF10).
        can_expect_dir = project / "scenarios_can_expect"
        can_expect_dir.mkdir(parents=True, exist_ok=True)
        try:
            codecs_dir = can_expect_dir / "codecs"
            codecs_dir.mkdir(parents=True, exist_ok=True)
            (codecs_dir / "engine.yaml").write_text(
                "vehicle_sil_codec: 1\n"
                "namespace: verify\n"
                "messages:\n"
                "  - name: EngineSpeed\n"
                "    proprietary_b: 0x10\n"
                "    length: 2\n"
                "    signals:\n"
                "      - { name: speed, start_bit: 0, length: 16, unit: rpm }\n",
                encoding="utf-8",
                newline="\n",
            )
            # 29-bit extended CAN ID in DBC: 0x80000000 | 0x18FF1000 = 2566852608 (PGN 0xFF10, SA 0x00).
            (codecs_dir / "engine.dbc").write_text(
                'VERSION ""\n'
                "BO_ 2566852608 EngineSpeedDbc: 2 Engine\n"
                ' SG_ rpm : 0|16@1+ (1,0) [0|65535] "rpm" Dashboard\n'
                'BA_ "VFrameFormat" BO_ 2566852608 3;\n',
                encoding="utf-8",
                newline="\n",
            )
            for label, codec_entry, msg_name, sig_name in (
                ("yaml", {"network": "J1939_CAN", "file": "codecs/engine.yaml"}, "EngineSpeed", "speed"),
                ("dbc", {"network": "J1939_CAN", "file": "codecs/engine.dbc", "dbc_mode": "j1939"}, "EngineSpeedDbc", "rpm"),
            ):
                scen_path = can_expect_dir / f"expect_{label}.yaml"
                tl_path = can_expect_dir / f"expect_{label}.timeline.json"
                codec_lines = "\n".join(f"    {k}: {v}" if k != "network" else f"  - {k}: {v}" for k, v in codec_entry.items())
                scen_path.write_text(
                    "vehicle_sil_scenario: 2\n"
                    f"name: expect_can {label} codec check\n"
                    "codecs:\n"
                    f"{codec_lines}\n"
                    "steps:\n"
                    "  - at_ms: 0\n"
                    "    set: { Engine.engine.throttle: 50 }\n"
                    "  - expect_can:\n"
                    "      network: J1939_CAN\n"
                    f"      j1939: {{ message: {msg_name}, pgn: 0xFF10, sa: 0x00 }}\n"
                    "      match: any\n"
                    f"      expect: {{ {sig_name}: {{ ge: 1700 }} }}\n"
                    "    within_ms: 500\n",
                    encoding="utf-8",
                    newline="\n",
                )
                p_check = s.run(
                    [launch, "check", "--json", "simulation.yaml", "--scenario", str(scen_path)],
                    cwd=project, check=False, capture=True, timeout=300,
                )
                try:
                    checked = json.loads(p_check.stdout)
                except json.JSONDecodeError:
                    raise StepFailed(
                        f"check --scenario expect_{label}.yaml wrote no JSON (exit code {p_check.returncode}): "
                        f"{p_check.stdout[:300]!r}"
                    ) from None
                check_errors = [
                    f"{f.get('code')}: {f.get('message')}"
                    for f in checked.get("findings", [])
                    if f.get("severity") == "error"
                ]
                if p_check.returncode != 0 or check_errors:
                    raise StepFailed(
                        f"check --scenario expect_{label}.yaml failed (exit {p_check.returncode}): "
                        + "; ".join(check_errors)[:600]
                    )
                s.run(
                    [launch, "run", "--speed", "max", "simulation.yaml", "--scenario", str(scen_path),
                     "--timeline", str(tl_path), "--record-can"],
                    cwd=project, timeout=300,
                )
                tl = json.loads(tl_path.read_text(encoding="utf-8"))
                ev = (tl.get("steps") or [{}])[-1].get("can_evidence") or {}
                if ev.get("matched_count", 0) < 1 or ev.get("first_seq", 0) < 1:
                    raise StepFailed(
                        f"expect_can {label} timeline missing can_evidence seq/matched_count: {ev!r}"
                    )
        finally:
            shutil.rmtree(can_expect_dir, ignore_errors=True)
        _verify_control_version_and_derived_plugin(s, project, tools, launch, version)

    def connect(s: Step) -> None:
        # check --connect on the template with an Ethernet network added: the launcher finds the bridge next to it
        # in bin/ and runs its --describe with the arguments of the network. No adapter is opened (the target is a
        # name the bridge is not asked to open). The environment is that of the step simulate, where the check also
        # starts the template's ECUs (MinGW: their runtime DLLs are on that PATH), less every PATH directory that
        # holds a bridge (a build tree's): the bridge found can then only be the one next to the launcher.
        text = (project / "simulation.yaml").read_text(encoding="utf-8")
        added, n = re.subn(r"(?m)^networks:\n", "networks:\n  - name: ETH\n    kind: ethernet\n"
                           "    external: { all_frames: true }\n", text, count=1)
        if n != 1:
            raise StepFailed("the template's simulation.yaml has no line `networks:` to add the network ETH under")
        (project / "connect.yaml").write_text(added, encoding="utf-8")
        path = [d for d in os.environ.get("PATH", "").split(os.pathsep) if d and not (Path(d) / common.ETHERNET_BRIDGE).is_file()]
        p = s.run([launch, "check", "--json", "--connect", "ETH=vsil-verify0", "connect.yaml"], cwd=project,
                  env=dict(os.environ, PATH=os.pathsep.join(path)), check=False, capture=True, timeout=300)
        try:
            result = json.loads(p.stdout)
        except json.JSONDecodeError:
            raise StepFailed(f"check --connect wrote no JSON (exit code {p.returncode}): {p.stdout[:300]!r}") from None
        errors = [f"{f.get('code')}: {f.get('message')}" for f in result.get("findings", [])
                  if f.get("severity") == "error"]
        if errors:
            raise StepFailed("check --connect ETH=... with the archive's launcher: " + "; ".join(errors)[:600])
        outside = next((n.get("outside") for n in result.get("networks", []) if n.get("name") == "ETH"), None) or {}
        expected = (tools / "bin" / common.ETHERNET_BRIDGE).resolve()
        if not outside.get("tool_path") or Path(outside["tool_path"]).resolve() != expected or not outside.get("command"):
            raise StepFailed(f"check --connect does not take the bridge next to the launcher ({expected}): {outside}")
        s.notes.append(f"check --connect ETH=...: {common.ETHERNET_BRIDGE} found next to the launcher, its --describe passed")

    def control(s: Step) -> None:
        # Launch/Serve need only the Python standard library (`python -S`, no third-party packages).
        env = dict(os.environ, PYTHONPATH=str(tools / "python"))
        s.run([sys.executable, "-S", "-P", "-c",
               "import pathlib, sys, vehicle_sil_control as c; "
               "from vehicle_sil_control import Serve, RunHandle, ServeError, Launch, LaunchError, control_address; "
               "from vehicle_sil_control import Timeline, TimelineError, diff_timelines, decode_j1939_id, "
               "SimTime, ms, ns, s, check_config, CheckResult; "
               "want = pathlib.Path(sys.argv[1]).resolve(); "
               "got = pathlib.Path(c.__file__).resolve(); "
               "assert want in got.parents, f'imported {got}, not under {want}'; "
               "assert c.__version__ == sys.argv[2], f'__version__ is {c.__version__!r}, expected {sys.argv[2]!r}'; "
               "print('stdlib-only ok', c.__version__)",
               tools / "python", version],
              cwd=project, env=env, timeout=60)
        s.run([sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "--help"],
              cwd=project, env=env, timeout=60)
        s.run([sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "migrate-check", "--help"],
              cwd=project, env=env, timeout=60)
        wrapper_env = dict(os.environ)
        wrapper_env.pop("PYTHONPATH", None)
        wrapper_env.pop("VEHICLE_SIL_PYTHON", None)
        wrapper_cmd = (
            [str(project / "tools" / "current" / "bin" / "vehicle-sil-control.cmd")]
            if common.WINDOWS
            else ["/bin/sh", str(project / "tools" / "current" / "bin" / "vehicle-sil-control")]
        )
        s.run(wrapper_cmd + ["--help"], cwd=project, env=wrapper_env, timeout=60)
        s.run(wrapper_cmd + ["timeline", "--help"], cwd=project, env=wrapper_env, timeout=60)
        # Polluted env (and on Windows: no global python on PATH, only system dirs + uv) must still work cleanly.
        polluted_control_env = dict(wrapper_env)
        polluted_control_env.update({
            "PYTHONHOME": str(work / "bogus-pythonhome"),
            "__PYVENV_LAUNCHER__": str(work / "bogus-launcher"),
            "VIRTUAL_ENV": str(work / "bogus-venv"),
            "UV_PYTHON": "3.99",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
        })
        if common.WINDOWS:
            uv_bin = shutil.which("uv")
            if uv_bin:
                polluted_control_env["PATH"] = isolated_windows_uv_path(uv_bin, work / "uv-only-bin")
        s.run(wrapper_cmd + ["--help"], cwd=project, env=polluted_control_env, timeout=600)
        s.run(wrapper_cmd + ["timeline", "--help"], cwd=project, env=polluted_control_env, timeout=60)
        # Native C ABI CanLogReader + Timeline end-to-end smoke test under minimal PATH and python -S -P.
        native_dir = project / "scenarios_native_canlog"
        native_dir.mkdir(parents=True, exist_ok=True)
        try:
            native_tl = native_dir / "throttle.timeline.json"
            s.run(
                [launch, "run", "--speed", "max", "simulation.yaml", "--scenario", "scenarios/throttle_step.yaml",
                 "--timeline", str(native_tl), "--record-can"],
                cwd=project, timeout=300,
            )
            p_wrap_sum = s.run(
                wrapper_cmd + ["timeline", "summary", str(native_tl), "--json"],
                cwd=project, env=polluted_control_env, capture=True, timeout=60,
            )
            try:
                wrap_summary = json.loads(p_wrap_sum.stdout)
            except json.JSONDecodeError:
                raise StepFailed(
                    f"vehicle-sil-control timeline summary --json wrote invalid JSON: {p_wrap_sum.stdout[:300]!r}"
                ) from None
            if not isinstance(wrap_summary, dict) or (wrap_summary.get("can") or {}).get("total", 0) < 1:
                raise StepFailed(
                    f"vehicle-sil-control timeline summary --json missing expected CAN summary: {wrap_summary!r}"
                )
            minimal_env = dict(os.environ, PATH=common.minimal_path(), PYTHONPATH=str(tools / "python"))
            minimal_env.pop("VEHICLE_SIL_CAN_LOG_LIB", None)
            expected_native = tools / "python" / "vehicle_sil_control" / "_native" / common.can_log_c_lib()
            dbc_path = native_dir / "engine.dbc"
            dbc_path.write_text(
                'VERSION ""\n'
                "BO_ 2566852608 EngineSpeedDbc: 2 Engine\n"
                ' SG_ rpm : 0|16@1+ (1,0) [0|65535] "rpm" Dashboard\n'
                'BA_ "VFrameFormat" BO_ 2566852608 3;\n',
                encoding="utf-8",
                newline="\n",
            )
            p_j1939 = s.run(
                [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "j1939",
                 str(native_tl), "--pgn", "0xFF10", "--json"],
                cwd=project, env=minimal_env, capture=True, timeout=60,
            )
            j1939_items = json.loads(p_j1939.stdout).get("items") or []
            if not j1939_items:
                raise StepFailed(f"timeline j1939 returned no PGN 0xFF10 items: {p_j1939.stdout[:300]!r}")
            first_seq = int(j1939_items[0]["first_seq"])
            p_detail = s.run(
                [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "j1939",
                 str(native_tl), "--detail", str(first_seq), "--codec", f"J1939_CAN={dbc_path}",
                 "--dbc-mode", "j1939", "--json"],
                cwd=project, env=minimal_env, capture=True, timeout=60,
            )
            detail_json = json.loads(p_detail.stdout)
            if (detail_json.get("message") or {}).get("first_seq") != first_seq or not detail_json.get("frames"):
                raise StepFailed(f"timeline j1939 --detail {first_seq} missing message/frames: {detail_json!r}")
            decoded_sigs = (detail_json.get("decoded") or {}).get("signals") or []
            if (detail_json.get("decoded") or {}).get("status") != "decoded" or not any(
                sig.get("name") == "rpm" for sig in decoded_sigs
            ):
                raise StepFailed(f"timeline j1939 --detail --codec did not decode rpm: {detail_json!r}")
            export_asc = native_dir / "throttle.asc"
            p_export = s.run(
                [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "export",
                 str(native_tl), "--format", "asc", "-o", str(export_asc), "--json"],
                cwd=project, env=minimal_env, capture=True, timeout=60,
            )
            export_json = json.loads(p_export.stdout)
            if (export_json.get("execution") or {}).get("written_frames", 0) < 1 or not export_asc.is_file():
                raise StepFailed(f"timeline export --format asc failed: {export_json!r}")
            asc_text = export_asc.read_text(encoding="utf-8")
            if not asc_text.startswith("date ") or "End TriggerBlock" not in asc_text:
                raise StepFailed(f"timeline export --format asc wrote invalid ASC content: {asc_text[:200]!r}")
            s.run(
                [sys.executable, "-S", "-P", "-c",
                 "import pathlib, sys; "
                 "from vehicle_sil_control import Timeline, CanCodecRegistry; "
                 "from vehicle_sil_control.can_log import CanLogReader, can_log_path_for, diff_can_logs; "
                 "tl_path = pathlib.Path(sys.argv[1]); "
                 "exp_lib = pathlib.Path(sys.argv[2]).resolve(); "
                 "dbc_path = pathlib.Path(sys.argv[3]); "
                 "cl_path = can_log_path_for(tl_path); "
                 "assert cl_path.is_file(), f'missing {cl_path}'; "
                 "r = CanLogReader(cl_path); "
                 "assert r.native_library_path.resolve() == exp_lib, "
                 "f'loaded {r.native_library_path.resolve()}, expected {exp_lib}'; "
                 "sm = r.summary(); "
                 "retained = sm['retention']['retained_frames']; "
                 "assert retained >= 1, sm; "
                 "qp = r.query(limit=5); "
                 "assert len(qp['items']) >= 1, qp; "
                 "bk_a = r.buckets(bucket_count=4, exact=False); "
                 "bk_e = r.buckets(bucket_count=4, exact=True); "
                 "assert sum(b['count'] for b in bk_a['buckets']) == retained, bk_a; "
                 "assert sum(b['count'] for b in bk_e['buckets']) == retained, bk_e; "
                 "st = r.stats(); "
                 "assert st['scanned_frames'] == retained, st; "
                 "lat = r.latest(); "
                 "assert len(lat['entries']) >= 1, lat; "
                 "df = diff_can_logs(r, r); "
                 "assert df['identical'] is True and df['fast_skipped_chunks'] >= 1, df; "
                 "tl = Timeline.load(tl_path); "
                 "assert tl.summary()['can']['total'] == retained; "
                 "assert tl.can_summary()['retention']['retained_frames'] == retained; "
                 "assert len(tl.can_frames(limit=5)['items']) == len(qp['items']); "
                 "assert sum(b['count'] for b in tl.can_buckets(bucket_count=4)['buckets']) == retained; "
                 "assert len(tl.can_latest()['entries']) == len(lat['entries']); "
                 "assert tl.diff(tl)['identical'] is True; "
                 "reg = CanCodecRegistry(); "
                 "reg.register_dbc('J1939_CAN', dbc_path, mode='j1939'); "
                 "j_msgs = tl.can_j1939_messages(pgn=0xFF10); "
                 "assert len(j_msgs['items']) >= 1, j_msgs; "
                 "j_det = tl.can_j1939_message_detail(j_msgs['items'][0]['first_seq']); "
                 "dec = reg.decode_j1939_message(j_det['message']); "
                 "assert dec['status'] == 'decoded' and dec['signals'][0]['name'] == 'rpm', dec; "
                 "reg.close(); "
                 "tl.close(); "
                 "r.close(); "
                 "cl_path.unlink(); "
                 "assert not cl_path.exists(), f'failed to unlink {cl_path} after close'; "
                 "print('native ctypes can_log ok', retained, 'frames', len(lat['entries']), 'keys')",
                 native_tl, expected_native, dbc_path],
                cwd=project, env=minimal_env, timeout=60,
            )
        finally:
            shutil.rmtree(native_dir, ignore_errors=True)
        # GUI requirements include mandatory gRPC + protobuf with hashes and exclude build-time grpcio-tools.
        gui_reqs = (tools / "python" / "requirements.txt").read_text(encoding="utf-8")
        for required_gui_pkg in ("aiohttp", "grpcio", "protobuf", "pydantic", "pyyaml"):
            if not re.search(rf"(?mi)^{re.escape(required_gui_pkg)}==", gui_reqs):
                raise StepFailed(f"python/requirements.txt is missing required GUI package {required_gui_pkg}")
        if re.search(r"(?mi)^grpcio-tools==", gui_reqs):
            raise StepFailed("python/requirements.txt must not include build-time grpcio-tools")
        if "--hash=sha256:" not in gui_reqs:
            raise StepFailed("python/requirements.txt is missing sha256 hashes")
        # Control requirements include gRPC + PyYAML (for .yaml codecs / migrate-check) and must not pull GUI-only packages.
        control_reqs = (tools / "python" / "requirements-control.txt").read_text(encoding="utf-8")
        for gui_only in ("aiohttp", "pydantic"):
            if re.search(rf"(?mi)^{gui_only}==", control_reqs):
                raise StepFailed(f"python/requirements-control.txt includes GUI-only package {gui_only}")
        if not re.search(r"(?mi)^pyyaml==", control_reqs):
            raise StepFailed("python/requirements-control.txt is missing pyyaml (needed for .yaml codecs and migrate-check)")
        # The launcher's control server through gRPC, with the archive's Python client and control-only requirements:
        # its release check, one write before the start, a step, a read
        # (examples/launch_control/write_before_start.py on the template's ECUs).
        uv_control_env = sanitized_child_env(isolate_uv=True, overrides={"PYTHONPATH": str(tools / "python")})
        s.run(["uv", "run", "--quiet", "--no-project", "--no-build", *common.UV_MANAGED, "--python", common.python_versions(),
               "--with-requirements", tools / "python" / "requirements-control.txt", "python", "-P",
               common.ROOT / "examples" / "launch_control" / "write_before_start.py", "--launch", launch, "simulation.yaml"],
              cwd=project, env=uv_control_env, timeout=600)
        s.notes.append("stdlib-only python -S ok; run --control (requirements-control.txt): written before the start, stepped, read back")

    def gui(s: Step) -> None:
        polluted_gui_env = {
            "PYTHONHOME": str(work / "bogus-pythonhome"),
            "__PYVENV_LAUNCHER__": str(work / "bogus-launcher"),
            "VIRTUAL_ENV": str(work / "bogus-venv"),
            "UV_PYTHON": "3.99",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
        }
        verify_gui(s, tools, project, [str(tools / "bin" / "vehicle-sil-gui.cmd")] if common.WINDOWS else
                   ["/bin/sh", str(tools / "bin" / "vehicle-sil-gui")], version)
        # A screen of one's own: the archive's starter, served with --web under polluted Python/uv env vars.
        verify_gui(s, tools, project, [str(tools / "bin" / "vehicle-sil-gui.cmd")] if common.WINDOWS else
                   ["/bin/sh", str(tools / "bin" / "vehicle-sil-gui")], version, web=tools / "gui_starter",
                   extra_env=polluted_gui_env)
        if common.WINDOWS:  # the sh entry, as the MSYS2 UCRT64 shell starts it
            verify_gui(s, tools, project, [common.need("bash", "the sh entry in MSYS2"), str(tools / "bin" / "vehicle-sil-gui")],
                       version, extra_env=polluted_gui_env)

    ok = common.run_steps(args.tag, [("unpack", unpack), ("alone", alone), ("build", build), ("simulate", simulate),
                                     ("connect", connect), ("control", control), ("gui", gui)])
    if ok and not args.keep:
        shutil.rmtree(work, ignore_errors=True)
    elif not ok:
        print(f"package: kept {work} for a look")
    print("package: ok" if ok else "package: FAILED", archive.name if ok else "")
    return 0 if ok else 1


__all__ = [
    "check_bridge_alone",
    "check_can_bus_simulator_alone",
    "check_client_package_manifest",
    "check_socketcan_bridge_alone",
    "isolated_windows_uv_path",
    "sanitized_child_env",
    "stop",
    "verify_client_archive_layout",
    "verify_command",
    "verify_external_client_copy_node",
    "verify_gui",
]
