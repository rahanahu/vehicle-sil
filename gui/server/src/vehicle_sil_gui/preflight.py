"""Startup diagnostics of the GUI server: why it cannot start, and what to do in this environment.

Standard library only, so that the thin entry point (cli.py) can report a server dependency that fails to import
(aiohttp, pydantic, grpcio, protobuf, a native library that does not load) with the same one message to standard
error and exit code 2 that control.load() and the launcher check use. Nothing here reads a token or the content of
a credentials file.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

GRPCIO_REQUIRED = "1.85.0"
PROTOBUF_REQUIRED = "7.35.1"
EXIT_USAGE = 2

# The import name of a server dependency -> its distribution (what pip and uv install).
DISTRIBUTIONS = {
    "aiohttp": "aiohttp",
    "pydantic": "pydantic",
    "pydantic_core": "pydantic",
    "yaml": "PyYAML",
    "grpc": f"grpcio>={GRPCIO_REQUIRED}",
    "google": f"protobuf>={PROTOBUF_REQUIRED}",
    "google.protobuf": f"protobuf>={PROTOBUF_REQUIRED}",
    "grpc_tools": "grpcio-tools",
    "vehicle_sil_control": "vehicle-sil-control",
}


class StartupError(Exception):
    """The GUI server cannot start. str() is the whole diagnostic: the reason, the module or executable it is
    about, the version found and the one required, the Python in use, and the steps that fix it here."""

    def __init__(self, why: str, *, target: str, detected: str | None = None, required: str | None = None,
                 steps: list[str] | None = None, code: str = "startup"):
        self.why = why
        self.target = target
        self.detected = detected
        self.required = required
        self.steps = list(steps) if steps is not None else python_steps()
        self.code = code
        super().__init__(self.render())

    def render(self) -> str:
        lines = [f"vehicle-sil-gui: error: the GUI server cannot start: {self.why}",
                 f"  module or executable: {self.target}"]
        if self.detected is not None or self.required is not None:
            lines.append(f"  detected: {self.detected or 'none'}; required: {self.required or 'any'}")
        lines.append(f"  python: {sys.executable or 'unknown'}")
        if self.steps:
            lines.append("  to fix it:")
            lines.extend(f"    - {s}" for s in self.steps)
        return "\n".join(lines)


def _package_dir() -> Path:
    return Path(__file__).resolve().parent


def repository(anchor: Path | None = None) -> Path | None:
    """The vehicle-sil checkout this server runs from (it has the proto file of the Control API), or None."""
    start = (anchor or _package_dir()).resolve()
    for parent in (start, *start.parents):
        if (parent / "proto" / "vehicle_sil" / "control" / "v1" / "control.proto").is_file():
            return parent
    return None


def tools_directory(anchor: Path | None = None) -> Path | None:
    """The unpacked tools archive this server runs from (<tools>/python/requirements.txt), or None."""
    start = (anchor or _package_dir()).resolve()
    for parent in start.parents:
        if parent.name == "python" and (parent / "requirements.txt").is_file():
            return parent.parent
    return None


def environment() -> str:
    """'repository', 'tools' (an unpacked tools archive) or 'external' (installed some other way)."""
    tools = tools_directory()
    repo = repository()
    if tools is not None and (repo is None or len(tools.parts) >= len(repo.parts)):
        return "tools"
    if repo is not None:
        return "repository"
    return "external"


def python_steps(kind: str = "dependencies") -> list[str]:
    """What fixes the Python side here. kind: dependencies (a package is missing, too old or does not load),
    generate (the stubs cannot be made from the proto file), stale-stubs (VEHICLE_SIL_CONTROL_STUBS is wrong),
    no-stubs (outside the repository, no stubs were given), stubs-conflict (another stub set is already loaded
    in this Python process), or stubs-tempdir (cannot create temporary directory for generated stubs)."""
    env = environment()
    if kind == "stubs-conflict":
        steps = [
            "start a new Python process (or restart vehicle-sil-gui) with VEHICLE_SIL_CONTROL_STUBS set to the "
            "desired directory before importing vehicle_sil_control or vehicle_sil_gui",
        ]
        if env == "repository":
            steps.append(
                "or unset VEHICLE_SIL_CONTROL_STUBS in a new process so stubs are generated from this repository's "
                "proto/ file"
            )
        elif env == "tools":
            steps.append(
                "or start the GUI with the wrapper of the tools archive (vehicle-sil-gui, vehicle-sil-gui.cmd)"
            )
        return steps
    if kind == "stubs-tempdir":
        tmp_var = "TEMP or TMP" if os.name == "nt" else "TMPDIR"
        steps = [
            f"free disk space or fix write permissions on the temporary directory (or set {tmp_var} to a writable "
            "directory with free space)",
        ]
        if env == "repository":
            steps.append(
                "or generate the stubs once into a writable directory "
                "(`uv run python -m vehicle_sil_control.generate --out <directory>`) and set "
                "VEHICLE_SIL_CONTROL_STUBS to that directory"
            )
        elif env == "tools":
            steps.append(
                "start the GUI with the wrapper of the tools archive (vehicle-sil-gui, vehicle-sil-gui.cmd), "
                "which uses the bundled stubs without creating a temporary directory"
            )
        else:
            steps.append("or set VEHICLE_SIL_CONTROL_STUBS to a directory with pre-generated stubs")
        return steps
    if env == "repository":
        if kind == "generate":
            return ["install grpcio-tools, which makes the Control API stubs from proto/: run `uv sync --locked` "
                    "at the repository root", "then start the GUI with `uv run vehicle-sil-gui`"]
        if kind == "stale-stubs":
            return ["unset VEHICLE_SIL_CONTROL_STUBS (from the repository the stubs are made from the current proto "
                    "file), or make them again: `uv run python -m vehicle_sil_control.generate --out <directory>`",
                    "then start the GUI with `uv run vehicle-sil-gui`"]
        return ["run `uv sync --locked` at the repository root", "then start the GUI with `uv run vehicle-sil-gui`"]
    if env == "tools":
        tools = tools_directory()
        req = f"{tools}{os.sep}python{os.sep}requirements.txt" if tools is not None else "<tools>/python/requirements.txt"
        if kind in ("stale-stubs", "no-stubs"):
            return ["start the GUI with the wrapper of the tools archive (vehicle-sil-gui, vehicle-sil-gui.cmd), "
                    "which gives the stubs that came with it",
                    "if the stubs or the launcher do not match, unpack the complete tools archive of this "
                    "vehicle-sil version again"]
        venv_python = r"venv\Scripts\python.exe" if os.name == "nt" else "venv/bin/python"
        return ["start the GUI with the wrapper of the tools archive (vehicle-sil-gui, vehicle-sil-gui.cmd); "
                "with uv it installs the packages of the archive's requirements",
                f"without uv: make a Python 3.11+ venv and run `python -m pip install --require-hashes -r \"{req}\"`, "
                f"then set VEHICLE_SIL_PYTHON to {venv_python}"]
    if kind in ("stale-stubs", "no-stubs"):
        return ["make the Control API stubs of this vehicle-sil version in its repository "
                "(`python -m vehicle_sil_control.generate --out <directory>`) and set VEHICLE_SIL_CONTROL_STUBS to "
                "that directory",
                "or start the GUI from the vehicle-sil repository (`uv run vehicle-sil-gui`) or from the wrapper of "
                "the tools archive"]
    return [f"install the GUI server's dependencies into this Python (grpcio>={GRPCIO_REQUIRED}, "
            f"protobuf>={PROTOBUF_REQUIRED} and the others of vehicle-sil-gui)",
            "or start the GUI from the vehicle-sil repository (`uv run vehicle-sil-gui`) or from the wrapper of the "
            "tools archive"]


def launcher_steps() -> list[str]:
    """What gives a launcher with the features this GUI needs (control-server among them)."""
    env = environment()
    if env == "tools":
        return ["use the vehicle_sil_launch of the same tools archive (the wrapper finds it), or unpack the "
                "complete tools archive of this vehicle-sil version again"]
    if os.name == "nt":
        build = ("in an MSYS2 UCRT64 shell: `cmake --preset windows-mingw-control`, then "
                 "`cmake --build --preset windows-mingw-control`; run the GUI's Python with uv's Windows CPython "
                 "(not the MinGW Python of MSYS2)")
        out = r"build\windows-mingw-control\tools\launch\vehicle_sil_launch.exe"
    else:
        build = "`cmake --preset linux-gcc-control`, then `cmake --build --preset linux-gcc-control`"
        out = "build/linux-gcc-control/tools/launch/vehicle_sil_launch"
    return [f"build a launcher with the control server: {build}",
            f"then start the GUI with --launcher {out}"]


def version_tuple(text: str) -> tuple[int, ...] | None:
    """The leading numbers of a version ("1.85.1" -> (1, 85, 1), "7.36.0rc1" -> (7, 36, 0)); None if none."""
    out: list[int] = []
    for part in text.split("."):
        digits = ""
        for ch in part:
            if not ch.isdigit():
                break
            digits += ch
        if not digits:
            break
        out.append(int(digits))
        if len(digits) != len(part):
            break
    return tuple(out) if out else None


_PRE_STAGES = {"dev": -4, "a": -3, "alpha": -3, "b": -2, "beta": -2, "c": -1, "rc": -1, "pre": -1, "preview": -1}
_VER_HEAD_RE = re.compile(r"^\s*v?(\d+(?:\.\d+)*)(.*)$", re.IGNORECASE)
_VER_SUFFIX_RE = re.compile(r"^[\._-]?(post|dev|alpha|beta|preview|pre|rc|a|b|c)[\._-]?(\d*)", re.IGNORECASE)


def _version_key(text: str) -> tuple[tuple[int, ...], tuple[int, int]] | None:
    """Sortable (release_tuple, stage_pair) with PEP 440 prerelease < final < post ordering; None if unparseable."""
    head = text.split("+", 1)[0].strip()
    m = _VER_HEAD_RE.match(head)
    if m is None:
        return None
    nums = tuple(int(p) for p in m.group(1).split("."))
    rest = m.group(2).strip()
    if not rest:
        return nums, (0, 0)
    sm = _VER_SUFFIX_RE.match(rest)
    if sm is None:
        return nums, (-5, 0)
    tag = sm.group(1).lower()
    num = int(sm.group(2)) if sm.group(2) else 0
    stage = 1 if tag == "post" else _PRE_STAGES[tag]
    return nums, (stage, num)


def at_least(found: str, required: str) -> bool:
    have, need = _version_key(found), _version_key(required)
    if have is None or need is None:
        return False
    have_nums, have_stage = have
    need_nums, need_stage = need
    width = max(len(have_nums), len(need_nums))
    return (have_nums + (0,) * (width - len(have_nums)), have_stage) >= (
        need_nums + (0,) * (width - len(need_nums)),
        need_stage,
    )


def _read_env_ci(name: str) -> str | None:
    if os.name == "nt":
        target = name.upper()
        for key, value in os.environ.items():
            if key.upper() == target:
                return value
        return None
    return os.environ.get(name)


def _norm_dir(path: str | Path) -> str:
    expanded = os.path.expanduser(str(path))
    try:
        resolved = os.path.realpath(expanded)
    except OSError:
        resolved = os.path.abspath(expanded)
    norm = os.path.normpath(resolved)
    return norm.lower() if os.name == "nt" else norm


_ENCODINGS_ERROR_RE = re.compile(r"(?:No module named ['\"]encodings(?:['\"]|\.)|\binit_fs_encoding\b)")
_PYTHON_LIB_DIR_RE = re.compile(r"^python\d+\.\d+", re.IGNORECASE)
_PYTHON_DLL_RE = re.compile(r"^python\d+.*\.dll$", re.IGNORECASE)


def _looks_like_python_home(directory: str) -> bool:
    """Return True if *directory* looks like a real Python installation root (not a shim bin/ parent)."""
    if not directory or not os.path.isdir(directory):
        return False
    if os.path.isfile(os.path.join(directory, "Lib", "os.py")):
        return True
    for lib_name in ("lib", "lib64"):
        lib_dir = os.path.join(directory, lib_name)
        if os.path.isdir(lib_dir):
            try:
                for entry in os.scandir(lib_dir):
                    if (
                        entry.is_dir()
                        and _PYTHON_LIB_DIR_RE.match(entry.name)
                        and os.path.isfile(os.path.join(entry.path, "os.py"))
                    ):
                        return True
            except OSError:
                pass
    try:
        for entry in os.scandir(directory):
            if entry.is_file() and _PYTHON_DLL_RE.match(entry.name):
                return True
    except OSError:
        pass
    return False


def _home_from_executable(exe_str: str) -> str | None:
    try:
        resolved = os.path.realpath(exe_str)
    except OSError:
        resolved = os.path.abspath(exe_str)
    parent = os.path.dirname(resolved)
    candidates = [os.path.dirname(parent), parent] if os.path.basename(parent).lower() in ("bin", "scripts") else [parent]
    for candidate in candidates:
        if _looks_like_python_home(candidate):
            return candidate
    return None


def _interpreter_home(executable: str | None = None) -> str | None:
    """Actual base installation directory of this Python, derived from pyvenv.cfg, sys.executable,
    and sys._base_executable rather than sys.base_prefix (which PYTHONHOME overrides)."""
    exe_str = sys.executable if executable is None else executable
    if not exe_str:
        return None
    exe_dir = os.path.dirname(exe_str)
    exe_parent = os.path.dirname(exe_dir)
    for cfg_dir in (exe_dir, exe_parent):
        cfg = os.path.join(cfg_dir, "pyvenv.cfg")
        if os.path.isfile(cfg):
            try:
                with open(cfg, encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        key, sep, value = line.partition("=")
                        if sep and key.strip().lower() == "home" and value.strip():
                            home = os.path.normpath(value.strip())
                            if os.path.basename(home).lower() in ("bin", "scripts"):
                                return os.path.dirname(home)
                            return home
            except OSError:
                pass
    home = _home_from_executable(exe_str)
    if home is not None:
        return home
    if executable is None:
        base_exe = getattr(sys, "_base_executable", None)
        if isinstance(base_exe, str) and base_exe and base_exe != exe_str:
            return _home_from_executable(base_exe)
    return None


def _pythonhome_mismatch_evidence(exc: BaseException) -> tuple[str, str, bool] | None:
    """Detect evidence that PYTHONHOME conflicts with the running interpreter.

    Returns (pythonhome, expected_home_desc, direct_stdlib_evidence) only when PYTHONHOME
    disagrees with the running interpreter's actual home or points to a missing directory;
    returns None when PYTHONHOME is unset or matches the running interpreter.
    """
    raw = _read_env_ci("PYTHONHOME")
    if not raw or not raw.strip():
        return None
    parts = [p.strip() for p in raw.split(os.pathsep) if p.strip()]
    if not parts:
        return None
    expected = _interpreter_home()
    expected_norm = _norm_dir(expected) if expected is not None else None
    part_norms = [_norm_dir(p) for p in parts]
    path_mismatch = any(
        (not os.path.isdir(p)) or (expected_norm is not None and norm != expected_norm)
        for p, norm in zip(parts, part_norms)
    )
    if not path_mismatch:
        return None
    name = getattr(exc, "name", None)
    top = name.split(".")[0] if isinstance(name, str) and name else ""
    stdlib_names = getattr(sys, "stdlib_module_names", frozenset())
    is_stdlib_mod = bool(top and top in stdlib_names)
    exc_path = getattr(exc, "path", None)
    path_in_pythonhome = False
    if isinstance(exc_path, str) and exc_path:
        exc_norm = _norm_dir(exc_path)
        for norm in part_norms:
            prefix = norm if norm.endswith(os.sep) else norm + os.sep
            if exc_norm == norm or exc_norm.startswith(prefix):
                path_in_pythonhome = True
                break
    msg = str(exc)
    encodings_msg = (
        not (isinstance(exc, ModuleNotFoundError) and top and not is_stdlib_mod)
        and bool(_ENCODINGS_ERROR_RE.search(msg))
    )
    direct = is_stdlib_mod or path_in_pythonhome or ("SRE module mismatch" in msg) or encodings_msg
    expected_desc = str(expected) if expected is not None else (sys.executable or "unknown")
    return raw, expected_desc, direct


def _unset_pythonhome_step(pythonhome: str) -> str:
    if os.name == "nt":
        cmd = "PowerShell: `Remove-Item Env:PYTHONHOME` or Command Prompt: `set PYTHONHOME=`"
    else:
        cmd = "`unset PYTHONHOME`"
    return f"unset the conflicting PYTHONHOME ({pythonhome}) before starting the GUI ({cmd})"


def import_failure(exc: BaseException) -> StartupError:
    """A server dependency that failed to import (the thin entry point, before any server code runs)."""
    name = getattr(exc, "name", None)
    mismatch = _pythonhome_mismatch_evidence(exc)
    if isinstance(exc, ModuleNotFoundError) and isinstance(name, str) and name:
        top = name.split(".")[0]
        if mismatch is not None and mismatch[2]:
            pythonhome, expected_desc, _ = mismatch
            detail = f"{type(exc).__name__}: {exc}"
            steps = [_unset_pythonhome_step(pythonhome), *python_steps()]
            return StartupError(
                f"PYTHONHOME ({pythonhome!r}) conflicts with this Python ({expected_desc}) while importing "
                f"standard-library module {name!r} ({detail})",
                target=name,
                detected=f"PYTHONHOME={pythonhome}",
                required=expected_desc,
                steps=steps,
                code="module-load",
            )
        dist = DISTRIBUTIONS.get(name) or DISTRIBUTIONS.get(top) or top
        return StartupError(f"the Python module {name!r} is not installed", target=f"{name} ({dist})",
                            detected="not installed", required=dist, code="missing-module")
    detail = f"{type(exc).__name__}: {exc}"
    target = name if isinstance(name, str) and name else "a dependency of vehicle-sil-gui"
    if mismatch is not None:
        pythonhome, expected_desc, direct = mismatch
        steps = [_unset_pythonhome_step(pythonhome), *python_steps()]
        if direct:
            return StartupError(
                f"a standard-library or native module failed to load ({detail}); PYTHONHOME ({pythonhome!r}) "
                f"conflicts with this Python ({expected_desc})",
                target=target,
                detected=f"PYTHONHOME={pythonhome}",
                required=expected_desc,
                steps=steps,
                code="module-load",
            )
        return StartupError(
            f"a server dependency is installed but does not load ({detail}); a wrong-ABI wheel or a "
            f"missing native library (DLL) is typical, and PYTHONHOME ({pythonhome!r}) also conflicts with "
            f"this Python ({expected_desc})",
            target=target,
            steps=steps,
            code="module-load",
        )
    return StartupError(f"a server dependency is installed but does not load ({detail}); a wrong-ABI wheel or a "
                        "missing native library (DLL) is typical",
                        target=target,
                        code="module-load")
