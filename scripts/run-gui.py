#!/usr/bin/env python3
"""Start the browser GUI from this repository: the built example of examples/ecu_main, at the speed of a clock.

  scripts/run-gui.py              find what the GUI needs, start the GUI server, print the URL to open
  scripts/run-gui.py --dry-run    only say what it found and the command it would run
  scripts/run-gui.py --workbench  serve the alternate ECU workbench

It builds nothing. It looks for a vehicle_sil_launch with the Control Server under build/ (or takes --launcher),
the configuration next to it (examples/ecu_main/simulation.live.yaml of that build: no stop_at_ms, speed 1), the
built screen (gui/web/dist) and uv, and then runs `uv run vehicle-sil-gui --launcher <launcher> <configuration>`.
With the directories of the build's bridges first on PATH, so that --connect and the list of connections find them.
For each thing that is missing it prints the commands that make it. Ctrl+C stops the server.

Exit codes: 1 something is not built or not installed (the commands to run are on stderr), 2 usage error (an
argument, or a --launcher that is missing, unusable, or built without the Control Server, or a configuration that is
not there); otherwise the GUI server's (0 when it was stopped). Requires Python 3.11+ (standard library only).

Known limit on Windows: Ctrl+C stops everything, but ending only this process (a tool's terminate(), "End
task") leaves uv, the GUI server and a running simulation behind. A tool stops the whole process tree
(taskkill /T /PID <pid>) or sends Ctrl+Break.
"""

from __future__ import annotations

import argparse
import importlib
import ipaddress
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

ROOT = Path(__file__).resolve().parent.parent
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
import verify_common  # noqa: E402


def _load_gui_contracts() -> tuple[str, Any, Any]:
    """Load stdlib-only launcher compatibility and /vsil/ client file contracts from vehicle_sil_gui."""
    gui_src = str(ROOT / "gui" / "server" / "src")
    added = gui_src not in sys.path
    if added:
        sys.path.insert(0, gui_src)
    try:
        pkg = importlib.import_module("vehicle_sil_gui")
        compat = importlib.import_module("vehicle_sil_gui.launcher_compat")
        client_files = importlib.import_module("vehicle_sil_gui.client_files")
        return str(pkg.__version__), compat, client_files
    finally:
        if added:
            try:
                sys.path.remove(gui_src)
            except ValueError:
                pass


GUI_VERSION, _COMPAT, _CLIENT_FILES = _load_gui_contracts()
REQUIRED_FEATURES = _COMPAT.REQUIRED_FEATURES
check_version_payload = _COMPAT.check_version_payload
concise_incompatibility = _COMPAT.concise_incompatibility
features_from_version = _COMPAT.features_from_version

WINDOWS = os.name == "nt" or sys.platform in ("msys", "cygwin")
LAUNCHER = "vehicle_sil_launch.exe" if WINDOWS else "vehicle_sil_launch"
EXAMPLE = Path("examples") / "ecu_main"
CONFIG = "simulation.live.yaml"
CONTROL = "control-server"
NAME = "run-gui"
# The bridges of a build, each in its own directory: bridges/<directory>/<executable>.
BRIDGES = (("vector-xl", "vehicle_sil_vector_xl_bridge"), ("ethernet", "vehicle_sil_ethernet_bridge"),
           ("socketcan", "vehicle_sil_socketcan_bridge"))

ProbeResult = tuple[dict[str, Any] | None, str | None]
Probe = Callable[[Path], "ProbeResult | dict[str, Any] | None"]


class Missing(Exception):
    """Something the GUI needs is not there: the message says what, and the commands that make it."""


class Usage(Exception):
    """An argument names a file that is not there: the message says which, and what to give."""


def _external_registry_uri_error(uri: str) -> str | None:
    fmt_err = (
        "--external-registry must be silkit://<loopback-host>:<port> with a port from 1 to 65535 and no path "
        f"(e.g. silkit://127.0.0.1:8500 or silkit://localhost:8500), not '{uri}'"
    )
    if not uri.startswith("silkit://"):
        return fmt_err
    rest = uri[len("silkit://"):]
    if any(ord(c) <= 0x20 or ord(c) == 0x7F or c in "/?#" for c in rest):
        return fmt_err
    is_v6 = False
    if rest.startswith("["):
        close = rest.find("]")
        if close <= 1 or close + 2 > len(rest) or rest[close + 1] != ":":
            return fmt_err
        host, port_part, is_v6 = rest[1:close], rest[close + 2:], True
        if "%" in host:
            return fmt_err
    else:
        colon = rest.find(":")
        if colon <= 0 or rest.find(":", colon + 1) != -1:
            return fmt_err
        host, port_part = rest[:colon], rest[colon + 1:]
        if "[" in host or "]" in host:
            return fmt_err
    if not port_part or port_part[0] == "0" or not port_part.isascii() or not port_part.isdigit():
        return fmt_err
    if not 1 <= int(port_part) <= 65535:
        return fmt_err
    if is_v6:
        try:
            addr6 = ipaddress.IPv6Address(host)
            mapped = addr6.ipv4_mapped
            loopback = addr6.is_loopback or (mapped is not None and mapped.is_loopback)
        except ValueError:
            return fmt_err
    else:
        try:
            loopback = ipaddress.IPv4Address(host).is_loopback
        except ValueError:
            trimmed = host[:-1] if host.endswith(".") else host
            loopback = trimmed.lower() == "localhost"
    if not loopback:
        return (
            "--external-registry must name a loopback address on this computer "
            f"(e.g. silkit://127.0.0.1:8500 or silkit://localhost:8500), not '{uri}'"
        )
    return None


def _windows_ntstatus(returncode: int) -> int | None:
    """Return the unsigned 32-bit NTSTATUS value when `returncode` is in 0x80000000..0xFFFFFFFF (signed or unsigned)."""
    if 0x80000000 <= returncode <= 0xFFFFFFFF:
        return returncode
    if -0x80000000 <= returncode < 0:
        return returncode & 0xFFFFFFFF
    return None


def _format_probe_exit(returncode: int, *, windows: bool | None = None) -> str:
    """Format a non-zero `<launcher> version --json` exit code with actionable Windows DLL diagnostics."""
    is_windows = WINDOWS if windows is None else windows
    if is_windows:
        u32 = _windows_ntstatus(returncode)
        if u32 == 0xC0000135:
            return (
                f"'version --json' failed (exit 0x{u32:08X} / {returncode}: STATUS_DLL_NOT_FOUND - "
                "a required DLL could not be loaded; check DLLs next to the executable, your PATH, "
                "inspect dependencies with `ldd` in MSYS2 UCRT64, or rebuild)"
            )
        if u32 == 0xC0000139:
            return (
                f"'version --json' failed (exit 0x{u32:08X} / {returncode}: STATUS_ENTRYPOINT_NOT_FOUND - "
                "an incompatible or stale DLL was loaded; check DLLs next to the executable, your PATH, "
                "inspect dependencies with `ldd` in MSYS2 UCRT64, or rebuild)"
            )
        if u32 is not None:
            return f"'version --json' failed (exit 0x{u32:08X} / {returncode})"
    return f"'version --json' failed (exit {returncode})"


def probe_launcher(launcher: Path) -> ProbeResult:
    """Run `<launcher> version --json` and check full GUI compatibility.

    Returns `(version_dict, None)` when compatible, or `(None, reason)` when incompatible.
    """
    try:
        proc = subprocess.run([str(launcher), "version", "--json"], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=30)
    except OSError as e:
        return None, f"cannot execute ({e.strerror or e})"
    except subprocess.TimeoutExpired:
        return None, "'version --json' timed out"
    if proc.returncode != 0:
        return None, _format_probe_exit(proc.returncode)
    try:
        payload = json.loads(proc.stdout)
    except (ValueError, RecursionError):
        return None, "'version --json' returned invalid JSON"
    version, problems = check_version_payload(payload, launcher, expected_version=GUI_VERSION)
    if problems:
        return None, concise_incompatibility(version, problems, expected_version=GUI_VERSION)
    return version, None


def features_of(launcher: Path) -> list[str] | None:
    """The features of a compatible `<launcher> version --json`, or None if incompatible or unusable."""
    version, reason = probe_launcher(launcher)
    return features_from_version(version) if reason is None and version is not None else None


def _probe_candidate(launcher: Path, probe: Probe) -> ProbeResult:
    """Evaluate `launcher` using `probe` against the shared GUI launcher compatibility contract."""
    if probe is probe_launcher:
        return probe_launcher(launcher)
    res = probe(launcher)
    if isinstance(res, tuple):
        payload, reason = res
        if reason is not None:
            return None, reason
        version, problems = check_version_payload(payload, launcher, expected_version=GUI_VERSION)
        if problems:
            return None, concise_incompatibility(version, problems, expected_version=GUI_VERSION)
        return version, None
    if res is None:
        return None, "'version --json' failed"
    version, problems = check_version_payload(res, launcher, expected_version=GUI_VERSION)
    if problems:
        return None, concise_incompatibility(version, problems, expected_version=GUI_VERSION)
    return version, None


def _candidate_launchers(root: Path, name: str) -> list[Path]:
    """Regular `build/*/tools/launch/<name>` files ordered newest mtime_ns first, ignoring dangling symlinks."""
    entries: list[tuple[int, str, Path]] = []
    for path in root.glob(f"build/*/tools/launch/{name}"):
        try:
            st = path.stat()
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        entries.append((st.st_mtime_ns, path.as_posix(), path))
    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [path for _, _, path in entries]


def shown(path: Path, root: Path) -> str:
    """The path as a person types it from the repository's directory."""
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def build_commands(windows: bool = WINDOWS) -> str:
    if windows:
        return ("  cmake --preset windows-mingw-control\n"
                "  cmake --build --preset windows-mingw-control\n"
                "(in the MSYS2 UCRT64 shell. The Control Server needs gRPC: CMake takes an installed one, "
                "'pacman -S mingw-w64-ucrt-x86_64-grpc'; where it finds none, the first build downloads and "
                "builds gRPC, which takes a while. For the GUI Python environment on Windows, use uv's managed "
                "Windows CPython, not MSYS2's MinGW Python)")
    return ("  cmake --preset linux-gcc-control\n"
            "  cmake --build --preset linux-gcc-control\n"
            "(the Control Server needs gRPC: CMake takes an installed one; where it finds none, the first build "
            "downloads and builds gRPC, which takes a while)")


def find_launcher(root: Path, probe: Probe = probe_launcher, name: str = LAUNCHER, windows: bool = WINDOWS) -> Path:
    """The newest build/*/tools/launch/vehicle_sil_launch that matches this GUI version and all required features."""
    found = _candidate_launchers(root, name)
    rejected: list[str] = []
    for launcher in found:
        version, reason = _probe_candidate(launcher, probe)
        if version is not None and reason is None:
            return launcher
        rejected.append(f"  {shown(launcher, root)}: {reason or 'incompatible launcher'}")
    if not found:
        raise Missing(f"no {name} under build/: nothing is built yet. Build with the Control Server (the GUI requires "
                      f"it to control runs and ECU variables), then run this again:\n{build_commands(windows)}")
    raise Missing(
        f"no compatible {name} under build/ (this GUI requires vehicle-sil {GUI_VERSION} with all required features "
        f"including '{CONTROL}'). Found:\n" + "\n".join(rejected) +
        f"\nBuild a matching launcher with the Control Server, then run this again:\n{build_commands(windows)}"
    )


def find_config(launcher: Path, root: Path) -> Path:
    """examples/ecu_main/simulation.live.yaml of the launcher's build, with the two ECUs next to it."""
    build = launcher.parent.parent.parent  # <build>/tools/launch/vehicle_sil_launch
    example = build / EXAMPLE
    config = example / CONFIG
    suffix = ".exe" if launcher.suffix.lower() == ".exe" else ""
    ecus = [example / "engine" / f"vehicle_sil_engine_ecu{suffix}", example / "dashboard" / f"vehicle_sil_dashboard_ecu{suffix}"]
    absent = [p for p in [config, *ecus] if not p.is_file()]
    if absent and not (build / "CMakeCache.txt").is_file():
        # A launcher from somewhere else (unpacked tools, an installation): there is no build to finish.
        raise Usage(f"--launcher {shown(launcher, root)} is not in a build directory of this repository, so there "
                    "is no example next to it. Give the configuration to show: "
                    f"scripts/run-gui.py --launcher {shlex.quote(shown(launcher, root))} <simulation.yaml>")
    if absent:
        raise Missing(f"{shown(absent[0], root)} is not there: the example of examples/ecu_main is not built next "
                      f"to {shown(launcher, root)}. Build it, then run this again:\n"
                      f"  cmake --build {shlex.quote(shown(build, root))}\n"
                      "Or give a configuration of your own: scripts/run-gui.py <simulation.yaml>")
    return config


def bridge_dirs(launcher: Path) -> list[Path]:
    """The directories of the bridges that the launcher's build has, for PATH. The launcher looks for a bridge
    next to itself or on PATH (--connect, connections), and a build keeps each bridge in a directory of its own;
    the tools archive puts them next to the launcher, so a launcher outside a build needs none."""
    if launcher.parent.name != "launch" or launcher.parent.parent.name != "tools":
        return []
    build = launcher.parent.parent.parent
    suffix = ".exe" if launcher.suffix.lower() == ".exe" else ""
    return [build / "bridges" / d for d, exe in BRIDGES if (build / "bridges" / d / f"{exe}{suffix}").is_file()]


WEB_BUILD_COMMANDS = (
    "  npm --prefix gui/web ci\n"
    "  npm --prefix gui/web run build\n"
    "(needs Node.js and npm; scripts/doctor.py says whether this computer has the versions)"
)


def _check_client_bundles(root: Path) -> None:
    """Verify build/gui-client has the core/panel entrypoints, valid vsil-manifest.json, and registered chunks."""
    client_dir = root / "build" / "gui-client"
    required_entries = (
        ("vehicle-sil-gui-panel.mjs", "the panel entrypoint"),
        ("vehicle-sil-gui-client.mjs", "the client library"),
        ("vehicle-sil-gui-elements.mjs", "the client elements"),
    )
    for name, what in required_entries:
        if _CLIENT_FILES.resolve_file(client_dir, name) is None:
            raise Missing(
                f"{what} is not built ({shown(client_dir / name, root)} is not there). "
                f"Build it, then run this again:\n{WEB_BUILD_COMMANDS}"
            )
    manifest_path = client_dir / _CLIENT_FILES.MANIFEST_NAME
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise Missing(
            f"the client/panel manifest is not built ({shown(manifest_path, root)} is not there). "
            f"Build it, then run this again:\n{WEB_BUILD_COMMANDS}"
        )
    try:
        base = client_dir.resolve(strict=True)
        raw = _CLIENT_FILES._read_regular_file(manifest_path, base)
        data = json.loads(raw.decode("utf-8")) if raw is not None else None
    except (OSError, RuntimeError, UnicodeDecodeError, ValueError, RecursionError):
        data = None
    chunks = data.get("chunks") if isinstance(data, dict) else None
    if not isinstance(chunks, list) or any(
        not isinstance(item, str) or _CLIENT_FILES.CHUNK_NAME_RE.fullmatch(item) is None
        for item in chunks
    ):
        raise Missing(
            f"the client/panel manifest is invalid ({shown(manifest_path, root)}). "
            f"Rebuild it, then run this again:\n{WEB_BUILD_COMMANDS}"
        )
    for chunk in chunks:
        if _CLIENT_FILES.resolve_file(client_dir, chunk) is None:
            raise Missing(
                f"a client/panel chunk is missing ({shown(client_dir / chunk, root)} is not there). "
                f"Rebuild it, then run this again:\n{WEB_BUILD_COMMANDS}"
            )


def find_web(root: Path) -> Path:
    index = root / "gui" / "web" / "dist" / "browser" / "index.html"
    timeline = root / "build" / "gui-timeline" / "vehicle-sil-timeline.js"
    for path, what in ((index, "the screen"), (timeline, "the timeline viewer")):
        if not path.is_file():
            raise Missing(f"{what} is not built ({shown(path, root)} is not there). Build it, then run this again:\n"
                          f"{WEB_BUILD_COMMANDS}")
    _check_client_bundles(root)
    return index.parent


def find_uv() -> str:
    uv = shutil.which("uv")
    if uv is None:
        raise Missing("uv is not on the PATH (it runs the GUI server and installs its Python packages). "
                      "Install uv (https://docs.astral.sh/uv/), then run this again")
    return uv


def plan(args: argparse.Namespace, root: Path = ROOT, probe: Probe = probe_launcher, uv: Callable[[], str] = find_uv,
         cwd: Path | None = None, windows: bool = WINDOWS) -> tuple[list[str], list[str], list[Path]]:
    """The command to run, the lines to say first and the directories to put first on its PATH (the bridges of
    the launcher's build). Raises Missing with everything that is not there, or Usage (with the same text) when
    one of those is a file that an argument names."""
    problems: list[str] = []
    usage = False
    cwd = Path.cwd() if cwd is None else cwd
    notes: list[str] = []
    external_registry: str | None = getattr(args, "external_registry", None)
    if external_registry is not None and (uri_err := _external_registry_uri_error(external_registry)):
        usage = True
        problems.append(uri_err)
    launcher: Path | None = None
    config: Path | None = None
    if args.launcher:
        launcher = Path(args.launcher).resolve()
        if windows and not launcher.is_file() and launcher.with_name(launcher.name + ".exe").is_file():
            launcher = launcher.with_name(launcher.name + ".exe")  # (the name as the docs of Linux write it)
        if not launcher.is_file():
            usage = True
            problems.append(
                f"--launcher {args.launcher}: no such file. Give the path of a vehicle_sil_launch built with the "
                "Control Server (or leave --launcher out to let this script look under build/):\n"
                f"{build_commands(windows)}"
            )
            launcher = None
        else:
            version, reason = _probe_candidate(launcher, probe)
            if version is None or reason is not None:
                usage = True
                problems.append(
                    f"--launcher {args.launcher}: {reason or 'incompatible launcher'}. "
                    f"The GUI requires a vehicle-sil {GUI_VERSION} launcher with the Control Server; "
                    "build one and pass it with --launcher (or omit --launcher to look under build/):\n"
                    f"{build_commands(windows)}"
                )
                launcher = None
    else:
        try:
            launcher = find_launcher(root, probe, windows=windows)
        except Missing as e:
            problems.append(str(e))
    if args.config:
        config = Path(args.config).resolve()
        if not config.is_file():
            usage = True
            problems.append(f"{args.config}: no such file. Give a simulation configuration (a .yaml file), or leave "
                            f"it out for the example ({(EXAMPLE / CONFIG).as_posix()} of the launcher's build)")
    elif launcher is not None:
        try:
            config = find_config(launcher, root)
        except Usage as e:
            usage = True
            problems.append(str(e))
        except Missing as e:
            problems.append(str(e))
    workbench = root / "build" / "gui-workbench" / "browser"
    if args.workbench:
        if not (workbench / "index.html").is_file():
            problems.append(f"the Workbench is not built ({shown(workbench / 'index.html', root)} is missing). "
                            "Build it with:\n  npm --prefix gui/web/workbench ci\n  npm --prefix gui/web/workbench run build")
    else:
        try:
            find_web(root)
        except Missing as e:
            problems.append(str(e))
    runner = ""
    try:
        runner = uv()
    except Missing as e:
        problems.append(str(e))
    if problems:
        lines = [f"{NAME}: {p}" for p in problems]
        if cwd.resolve() != root.resolve() and any("\n  " in p for p in problems):
            # The commands and the paths are written from the repository's directory.
            lines.insert(0, f"{NAME}: run the commands below in {root} (cd {shlex.quote(str(root))})")
        raise (Usage if usage else Missing)("\n".join(lines))
    assert launcher is not None and config is not None
    command = [runner, "run", "--project", str(root), "vehicle-sil-gui", "--launcher", str(launcher)]
    if external_registry is not None:
        command += ["--external-registry", external_registry]
    if args.workbench:
        command += ["--web", str(workbench)]
    if args.port is not None:
        command += ["--port", str(args.port)]
    command += [flag for flag, on in (("--no-browser", args.no_browser), ("--json", args.json),
                                      ("--no-auth", args.no_auth)) if on]
    command.append(str(config))
    notes.insert(0, f"launcher {shown(launcher, root)}, configuration {shown(config, root)}")
    path = bridge_dirs(launcher)
    if path:
        notes.insert(1, "bridges of the build on PATH (for --connect): " + ", ".join(shown(p, root) for p in path))
    return command, notes, path


def parse(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="scripts/run-gui.py", description=__doc__.split("\n\n")[0],
                                     epilog="examples:\n"
                                            "  scripts/run-gui.py                       # the example, in the browser\n"
                                            "  scripts/run-gui.py --dry-run             # what is missing, what would run\n"
                                            "  scripts/run-gui.py --no-browser --json   # for a tool: one JSON line with the URL\n"
                                            "  scripts/run-gui.py --launcher build/linux-gcc-control/tools/launch/vehicle_sil_launch my/simulation.yaml",
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("config", nargs="?", help="a simulation configuration to show first (default: "
                        f"{(EXAMPLE / CONFIG).as_posix()} of the launcher's build)")
    parser.add_argument("--launcher", metavar="PATH", help="the vehicle_sil_launch to use (default: the newest "
                        "build/*/tools/launch/vehicle_sil_launch that has the Control Server)")
    parser.add_argument("--external-registry", metavar="URI",
                        help="connect each run to a user-started SIL Kit registry at silkit://<loopback-host>:<port> "
                             "(forwarded to vehicle-sil-gui)")
    parser.add_argument("--workbench", action="store_true", help="serve the alternate ECU I/O Workbench")
    parser.add_argument("--port", type=int, help="the GUI server's port on 127.0.0.1 (default: a free one)")
    parser.add_argument("--no-browser", action="store_true", help="do not open the browser (the URL is still printed)")
    parser.add_argument("--json", action="store_true", help="the GUI server prints the URL as one JSON line "
                        '({"vehicle_sil_gui": 7, "url": ..., "port": ..., "pid": ..., "instance": ...}) '
                        "instead of the bare URL")
    parser.add_argument("--no-auth", action="store_true", help="disable GUI server token authentication "
                        "(any local process on this computer can use the GUI API)")
    parser.add_argument("--dry-run", action="store_true", help="start nothing: say what was found and the command, "
                        "or what is missing (exit code 0, 1 or 2)")
    return parser.parse_args(argv)


def main(argv: list[str], root: Path = ROOT, probe: Probe = probe_launcher, uv: Callable[[], str] = find_uv) -> int:
    args = parse(argv)
    try:
        command, notes, path = plan(args, root, probe, uv)
    except Usage as e:
        print(e, file=sys.stderr)
        return 2
    except Missing as e:
        print(e, file=sys.stderr)
        return 1
    for note in notes:
        print(f"{NAME}: {note}", file=sys.stderr)
    if args.dry_run:
        print(f"{NAME}: would run: {shlex.join(command)}", file=sys.stderr)
        return 0
    print(f"{NAME}: starting the GUI server; it prints the URL to open (the first start installs its Python "
          "packages). Ctrl+C stops it", file=sys.stderr, flush=True)
    env = verify_common.sanitized_python_env(isolate_uv=True)
    if path:
        env["PATH"] = os.pathsep.join([*(str(p) for p in path), env.get("PATH", "")])
    if os.name != "nt":
        # The GUI server takes this process's place: Ctrl+C and SIGTERM reach it, and nothing is left behind.
        os.execve(command[0], command, env)
    # Windows has no exec that keeps the console: wait for the server, which gets the Ctrl+C itself and ends.
    # Known limit: when only this process is ended (not with Ctrl+C), the server and what it started stay.
    with subprocess.Popen(command, env=env) as server:
        while True:
            try:
                return server.wait()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
