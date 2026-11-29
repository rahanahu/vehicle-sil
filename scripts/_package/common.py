# SPDX-License-Identifier: MIT
"""Shared constants, exceptions, step runner, and low-level helpers for scripts/package.py."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import ModuleContext, default_runtime

ROOT = Path(__file__).resolve().parent.parent.parent
LOG_DIR = ROOT / "build" / "logs"
DIST = ROOT / "build" / "dist"
WINDOWS = sys.platform == "win32"
PLATFORM = "windows-x86_64" if WINDOWS else "linux-x86_64"
EXE = ".exe" if WINDOWS else ""
# The executables of bin/ that are built here. The Ethernet bridge sits next to the launcher, where
# vehicle_sil_launch run --connect looks for it first. The Vector XL CAN bridge is not in the archive: it is built
# only with the Vector XL Driver Library, which vehicle-sil may not hand out.
LAUNCHER = f"vehicle_sil_launch{EXE}"
ETHERNET_BRIDGE = f"vehicle_sil_ethernet_bridge{EXE}"
# The SocketCAN bridge is built on Linux only (a CAN adapter or vcan of this computer); the archive of Windows has none.
SOCKETCAN_BRIDGE = "vehicle_sil_socketcan_bridge"
# The pcap libraries (Npcap's DLLs, libpcap): the bridge loads them at run time where they are installed, so that
# it starts (--describe, --list-interfaces) without them; neither is in the archive.
PCAP_LIBRARY = re.compile(r"^(wpcap\.dll|packet\.dll|libpcap\.so.*)$", re.IGNORECASE)
LINE_CHARS = 300
MAX_ERROR_LINES = 12
ERROR = re.compile(r"\berror:|Error|FAILED|fatal|not found|cannot |Traceback|No such file")
# CMake's environment variable that leaves libraries out of the implicit link libraries it detects for C.
IMPLICIT_EXCLUDE = "CMAKE_C_IMPLICIT_LINK_LIBRARIES_EXCLUDE"
# Windows: uv's own CPython, never MSYS2's MinGW Python (PyPI has no wheels of the packages for it).
UV_MANAGED = ["--managed-python"] if WINDOWS else []

# The timeline page (gui/timeline) that the GUI server serves under timeline/: its files, as the packaged server
# looks for them (vehicle_sil_gui/timeline, see PAGE_FILES in gui/server/src/vehicle_sil_gui/timelines.py).
TIMELINE_PAGE = ("timeline.html", "vehicle-sil-timeline.js", "page.js")
# The element <vehicle-sil-timeline> for screens of your own, in client/ beside the client library.
TIMELINE_ELEMENT = ("vehicle-sil-timeline.js", "vehicle-sil-timeline.d.ts")
# The client library and the parts (npm run build:client), which the GUI server serves under vsil/: in the server's
# package (vehicle_sil_gui/client, see FILES in gui/server/src/vehicle_sil_gui/client_files.py) and in client/.
CLIENT_BUNDLES = ("vehicle-sil-gui-client.mjs", "vehicle-sil-gui-elements.mjs")
# Offline machine-readable GUI Server API contracts bundled under protocol/ in the tools archive.
PROTOCOL_SPECS = (
    "openapi.yaml",
    "schemas/ws-server.schema.json",
    "schemas/ws-client.schema.json",
    "schemas/ws-command-event.schema.json",
    "schemas/cli-json.schema.json",
)
# Canonical schemas staged into schema/ of the tools archive.
ARCHIVE_SCHEMAS: dict[str, Path] = {
    "schema/dashboard.schema.json": ROOT / "gui" / "protocol" / "dashboard.schema.json",
    "schema/simulation.schema.json": ROOT / "schema" / "simulation.schema.json",
    "schema/scenario.schema.json": ROOT / "schema" / "scenario.schema.json",
    "schema/scenario-template.schema.json": ROOT / "schema" / "scenario-template.schema.json",
    "schema/run-request.schema.json": ROOT / "schema" / "run-request.schema.json",
    "schema/timeline.schema.json": ROOT / "schema" / "timeline.schema.json",
    "schema/control-metrics.schema.json": ROOT / "schema" / "control-metrics.schema.json",
}
# Canonical schemas copied into schema/ of the project template archive (and during `package.py verify`).
TEMPLATE_SCHEMAS: dict[str, Path] = {
    "simulation.schema.json": ROOT / "schema" / "simulation.schema.json",
    "scenario.schema.json": ROOT / "schema" / "scenario.schema.json",
    "scenario-template.schema.json": ROOT / "schema" / "scenario-template.schema.json",
    "run-request.schema.json": ROOT / "schema" / "run-request.schema.json",
    "dashboard.schema.json": ROOT / "gui" / "protocol" / "dashboard.schema.json",
}


class Usage(Exception):
    """A usage error: a missing tool or input (exit code 2)."""


class StepFailed(Exception):
    pass


class Step:
    """One step: its log, the commands it runs (output to the log), notes for the summary."""

    _ctx: ModuleContext | None = None

    def __init__(self, tag: str, name: str):
        rt = self._ctx or default_runtime()
        self.name = name
        rt.LOG_DIR.mkdir(parents=True, exist_ok=True)
        self.log = rt.LOG_DIR / f"{tag}-{name}.log"
        self.file = self.log.open("w", encoding="utf-8", errors="backslashreplace")
        self.notes: list[str] = []

    def write(self, text: str) -> None:
        self.file.write(text if text.endswith("\n") else text + "\n")
        self.file.flush()

    def run(self, command: list[Any], cwd: Path | None = None, env: dict | None = None, check: bool = True,
            capture: bool = False, timeout: float | None = None) -> subprocess.CompletedProcess:
        rt = self._ctx or default_runtime()
        self.write(f"$ {' '.join(str(c) for c in command)}" + (f"   (in {cwd})" if cwd else ""))
        try:
            p = rt.subprocess.run([str(c) for c in command], cwd=cwd, env=env, timeout=timeout, text=True,
                                  encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE if capture else self.file, stderr=subprocess.STDOUT)
        except FileNotFoundError:
            raise StepFailed(f"{command[0]} not found: install it, or put it on PATH")
        except subprocess.TimeoutExpired:
            raise StepFailed(f"{Path(str(command[0])).name} did not end within {timeout:.0f} s")
        if capture and p.stdout:
            self.write(p.stdout)
        if check and p.returncode != 0:
            raise StepFailed(f"{Path(str(command[0])).name} {' '.join(str(c) for c in command[1:3])} ... ended with "
                             f"exit code {p.returncode}")
        return p

    def close(self) -> None:
        self.file.close()


def first_errors(log: Path, *, ctx: ModuleContext | None = None) -> list[str]:
    rt = ctx or default_runtime()
    lines = log.read_text(encoding="utf-8", errors="replace").splitlines()
    picked = [line for line in lines if rt.ERROR.search(line)] or lines[-rt.MAX_ERROR_LINES:]
    return [line[:rt.LINE_CHARS] for line in picked[:rt.MAX_ERROR_LINES]]


def run_steps(tag: str, steps: list[tuple[str, Any]], *, ctx: ModuleContext | None = None) -> bool:
    rt = ctx or default_runtime()
    for name, body in steps:
        step = rt.Step(tag, name)
        start = time.monotonic()
        try:
            body(step)
            ok, why = True, ""
        except StepFailed as e:
            ok, why = False, str(e)
            step.write(f"FAILED: {why}")
        except Usage:
            step.close()
            raise
        finally:
            if not step.file.closed:
                step.close()
        seconds = time.monotonic() - start
        if ok:
            note = f" ({'; '.join(step.notes)})" if step.notes else ""
            print(f"  {name:<10} ok, {seconds:.0f} s{note}", flush=True)
            continue
        print(f"  {name:<10} FAILED after {seconds:.0f} s: {why}", flush=True)
        for line in rt.first_errors(step.log):
            print(f"    {line}")
        print(f"    log: {step.log.relative_to(rt.ROOT) if step.log.is_relative_to(rt.ROOT) else step.log}")
        return False
    return True


def python_versions(*, ctx: ModuleContext | None = None) -> str:
    """The Pythons the pinned packages are used with: from the lowest supported (3.11) to the one of
    .python-version, which the tests run on. A newer one may have no wheels of them yet (uv would then try to
    compile them, and fail without a C compiler)."""
    rt = ctx or default_runtime()
    m = re.match(r"3\.(\d+)", (rt.ROOT / ".python-version").read_text(encoding="utf-8").strip())
    if not m:
        raise Usage(".python-version does not name a Python 3.x")
    return f">=3.11,<3.{int(m.group(1)) + 1}"


def client_package_path(version: str, *, ctx: ModuleContext | None = None) -> Path:
    """The client library's npm package that gui/web's npm run pack:client makes."""
    rt = ctx or default_runtime()
    return rt.ROOT / "build" / "gui-client" / f"vehicle-sil-gui-client-{version}.tgz"


def names(version: str, *, ctx: ModuleContext | None = None) -> tuple[str, str]:
    """The tools archive's top directory and file name for this platform."""
    rt = ctx or default_runtime()
    top = f"vehicle-sil-tools-{version}-{rt.PLATFORM}"
    return top, top + (".zip" if rt.WINDOWS else ".tar.gz")


def need(tool: str, why: str, *, ctx: ModuleContext | None = None) -> str:
    rt = ctx or default_runtime()
    found = rt.shutil.which(tool)
    if not found:
        raise Usage(f"{tool} not found ({why}): install it, or put it on PATH")
    return found


def sha256_of(path: Path, *, ctx: ModuleContext | None = None) -> str:
    _ = ctx
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def copy_tree(src: Path, dst: Path, *, ctx: ModuleContext | None = None) -> None:
    _ = ctx
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "_generated"))


def built_with(build: Path, *, ctx: ModuleContext | None = None) -> str | None:
    """The C++ compiler of a configured build directory, as CMake names it (GNU, Clang, ...), or None."""
    _ = ctx
    for found in sorted(build.glob("CMakeFiles/*/CMakeCXXCompiler.cmake")):
        m = re.search(r'(?m)^set\(CMAKE_CXX_COMPILER_ID "([^"]*)"\)', found.read_text(encoding="utf-8", errors="replace"))
        if m:
            return m.group(1)
    return None


def minimal_path(*, ctx: ModuleContext | None = None) -> str:
    """A PATH of the system's directories only: what a user's PATH has for sure."""
    rt = ctx or default_runtime()
    if rt.WINDOWS:
        root = os.environ.get("SystemRoot", r"C:\Windows")
        return os.pathsep.join([str(Path(root) / "System32"), root, str(Path(root) / "System32" / "Wbem")])
    return "/usr/bin:/bin"


def run_json(s: Step, command: list[Any], env: dict, codes: tuple[int, ...] = (0,),
             *, ctx: ModuleContext | None = None) -> dict:
    """Runs a command whose stdout is one JSON object (stderr only to the log) and returns the object."""
    rt = ctx or default_runtime()
    s.write(f"$ {' '.join(str(c) for c in command)}")
    try:
        p = rt.subprocess.run([str(c) for c in command], env=env, timeout=60, text=True, encoding="utf-8",
                              errors="replace", stdin=subprocess.DEVNULL, capture_output=True)
    except subprocess.TimeoutExpired:
        raise StepFailed(f"{Path(str(command[0])).name} {' '.join(map(str, command[1:]))} did not end within 60 s")
    s.write(p.stdout + p.stderr)
    shown = f"{Path(str(command[0])).name} {' '.join(map(str, command[1:]))}"
    if p.returncode not in codes:
        raise StepFailed(f"{shown} ended with exit code {p.returncode}: "
                         f"{(p.stderr or p.stdout).strip()[-300:] or 'no output'}")
    try:
        return json.loads(p.stdout)
    except json.JSONDecodeError:
        raise StepFailed(f"{shown} wrote no JSON object to stdout: {p.stdout[:300]!r}") from None


__all__ = [
    "ARCHIVE_SCHEMAS",
    "CLIENT_BUNDLES",
    "DIST",
    "ERROR",
    "ETHERNET_BRIDGE",
    "EXE",
    "IMPLICIT_EXCLUDE",
    "LAUNCHER",
    "LINE_CHARS",
    "LOG_DIR",
    "MAX_ERROR_LINES",
    "PCAP_LIBRARY",
    "PLATFORM",
    "PROTOCOL_SPECS",
    "ROOT",
    "SOCKETCAN_BRIDGE",
    "Step",
    "StepFailed",
    "TEMPLATE_SCHEMAS",
    "TIMELINE_ELEMENT",
    "TIMELINE_PAGE",
    "UV_MANAGED",
    "Usage",
    "WINDOWS",
    "built_with",
    "client_package_path",
    "copy_tree",
    "first_errors",
    "minimal_path",
    "names",
    "need",
    "python_versions",
    "run_json",
    "run_steps",
    "sha256_of",
]
