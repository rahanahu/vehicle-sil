"""Finding vehicle_sil_launch, asking what it can do, and the only command lines this server gives it."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import re
import shutil
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

from vehicle_sil_control.protocol import (
    NO_CONNECTION,
    SPEED_MAX,
    SPEED_MIN,
    STEP_MS_MAX,
    InvalidRequest,
    command_line,
    request_text,
    serve_prepare_command,
    serve_run_command,
    speed_argument,
    stop_command_line,
    write_request_file,
)

from . import __version__, process
from .launcher_compat import (
    LAUNCHER_NAME,
    REQUIRED_FEATURES,
    check_version_output,
    features_from_version,
)
from .preflight import StartupError, launcher_steps

ENV_VARIABLE = "VEHICLE_SIL_LAUNCH"
VERSION_TIMEOUT_S = 10
_MAX_PROBE_ATTEMPTS = 2
# Shared numeric bounds (SPEED_MIN, SPEED_MAX, STEP_MS_MAX) are imported from vehicle_sil_control.protocol
# and verified against schema/simulation.schema.json and schema/run-request.schema.json by unit tests.
# The control links (the launcher's side of the ECUs' variables): the event that says, once per started participant
# before the simulation runs, where its link stands ({"name", "state", "variables" | "version"}). The states
# (connected, no_hello, version_mismatch, not_offered, none) are passed on as they are: the server does not read
# them. The summary keeps the event's fields in the participant's entry, under the same name as the event.
CONTROL_EVENT = "control_link"
CONTROL_SUMMARY_FIELD = "control_link"
# Scenarios (docs/scenario.md): run --scenario plays one and ends the run with its outcome; check --scenario checks it.
# A launcher with a control server (`control-server`) also has it during a scenario (read, time commands; it refuses
# writes): the two features are always printed together.
SCENARIO_STEP_EVENT = "scenario_step"


def external_registry_uri_error(uri: str) -> str | None:
    """Validates `--external-registry <uri>`: `silkit://<loopback-host>:<port>` (port 1..65535, no path)."""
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
        host = rest[1:close]
        if "%" in host:
            return fmt_err
        port_part = rest[close + 2:]
        is_v6 = True
    else:
        colon = rest.find(":")
        if colon <= 0 or rest.find(":", colon + 1) != -1:
            return fmt_err
        host = rest[:colon]
        if "[" in host or "]" in host:
            return fmt_err
        port_part = rest[colon + 1:]
    if not port_part or port_part[0] == "0" or not port_part.isascii() or not port_part.isdigit():
        return fmt_err
    port = int(port_part)
    if not 1 <= port <= 65535:
        return fmt_err
    loopback = False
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


class LauncherNotFound(Exception):
    pass


@dataclass(frozen=True)
class ProbeResult:
    """Atomic completed outcome of probing a launcher file, paired with its cacheable OS identity."""

    stamp: tuple | None
    version: dict | None
    problems: tuple[dict, ...]
    usable: bool


def _stat_identity(st: os.stat_result) -> tuple[tuple[int, ...] | None, tuple[int, ...]]:
    """Return `(cache_key, change_token)` from `os.stat()`.

    Uses OS file identity `(st_dev, st_ino, st_size, st_mtime_ns, st_ctime_ns, st_mode)` when
    `st_ino != 0` (POSIX inode / Windows NTFS file index) so same-size, same-mtime replacements
    and metadata changes are detected. When `st_ino == 0` (filesystems without reliable file IDs),
    `cache_key` is None so every probe re-verifies the file on disk.
    """
    token = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_mode)
    return (token if st.st_ino else None), token


@dataclass
class Launcher:
    path: Path
    usable: bool = False
    problems: list[dict] = field(default_factory=list)
    version: dict | None = None
    _stamp: tuple | None = None
    track: set | None = field(default=None, repr=False)  # where a running `version --json` is put (see process)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    @property
    def prefix(self) -> list[str]:
        """The program to start. A .py file (the stand-in launcher of the tests) runs with this Python."""
        if self.path.suffix == ".py":
            return [sys.executable, str(self.path)]
        return [str(self.path)]

    @property
    def features(self) -> list[str]:
        return features_from_version(self.version)

    @property
    def stamp(self) -> tuple | None:
        return self._stamp

    def info(self) -> dict:
        return {"path": str(self.path), "usable": self.usable, "problems": self.problems, "version": self.version}

    async def probe(self) -> None:
        """Runs `version --json` (again only when the file has changed) and decides whether it is usable.
        A call made while another one runs waits for its answer."""
        async with self._lock:
            await self._probe()

    async def _probe(self) -> None:
        for _attempt in range(_MAX_PROBE_ATTEMPTS):
            try:
                cache_before, token_before = _stat_identity(self.path.stat())
            except OSError as e:
                self._commit(ProbeResult(
                    stamp=None,
                    version=None,
                    problems=({
                        "code": "launcher-missing",
                        "message": (
                            f"{self.path} cannot be read any more ({e.strerror}): build it again, "
                            "or start the GUI with --launcher <path>"
                        ),
                    },),
                    usable=False,
                ))
                return
            if cache_before is not None and cache_before == self._stamp:
                return
            # Clear stale cached state before spawning so cancellation never leaves a previous file's
            # usable=True behind, and never pre-record the new file's stamp before the probe finishes.
            self._commit(ProbeResult(stamp=None, version=None, problems=(), usable=False))
            try:
                code, out, err = await process.run_to_end(
                    self.prefix + ["version", "--json"],
                    cwd=None,
                    timeout_s=VERSION_TIMEOUT_S,
                    track=self.track,
                )
            except TimeoutError:
                result = ProbeResult(
                    stamp=None,
                    version=None,
                    problems=({
                        "code": "launcher-version",
                        "message": (
                            f"{self.path} version --json did not answer in {VERSION_TIMEOUT_S} s: "
                            f"check that it is {LAUNCHER_NAME} and that it runs"
                        ),
                    },),
                    usable=False,
                )
            except OSError as e:
                result = ProbeResult(
                    stamp=None,
                    version=None,
                    problems=({
                        "code": "launcher-not-executable",
                        "message": (
                            f"{self.path} cannot be started ({e.strerror or e}): it is not an "
                            f"executable {LAUNCHER_NAME} for this computer (or this user may not run it)"
                        ),
                    },),
                    usable=False,
                )
            else:
                version, problems = check_version_output(code, out, err, self.path)
                result = ProbeResult(
                    stamp=cache_before,
                    version=version,
                    problems=tuple(problems),
                    usable=not problems,
                )

            try:
                cache_after, token_after = _stat_identity(self.path.stat())
            except OSError as e:
                self._commit(ProbeResult(
                    stamp=None,
                    version=None,
                    problems=({
                        "code": "launcher-missing",
                        "message": (
                            f"{self.path} cannot be read any more ({e.strerror}): build it again, "
                            "or start the GUI with --launcher <path>"
                        ),
                    },),
                    usable=False,
                ))
                return
            if token_after == token_before and cache_after == cache_before:
                self._commit(result)
                return

        self._commit(ProbeResult(
            stamp=None,
            version=None,
            problems=({
                "code": "launcher-changed",
                "message": (
                    f"{self.path} changed while it was being checked: try again once the build or update finishes"
                ),
            },),
            usable=False,
        ))

    def _commit(self, result: ProbeResult) -> None:
        self._stamp = result.stamp
        self.version = result.version
        self.problems = list(result.problems)
        self.usable = result.usable


    def startup_error(self) -> StartupError:
        """Why this launcher cannot be used, as the one diagnostic of a GUI server that does not start."""
        codes = {p.get("code") for p in self.problems}
        theirs = (self.version or {}).get("vehicle_sil") if isinstance(self.version, dict) else None
        if "launcher-version-mismatch" in codes:
            detected, required = f"vehicle-sil {theirs}", f"vehicle-sil {__version__}"
        elif "missing-feature" in codes:
            missing = [f for f in REQUIRED_FEATURES if f not in self.features]
            detected = f"features without {', '.join(missing)}"
            required = f"features {', '.join(REQUIRED_FEATURES)}"
        else:
            detected, required = None, f"{LAUNCHER_NAME} of vehicle-sil {__version__}"
        why = "; ".join(p["message"] for p in self.problems) or f"{self.path} cannot be used"
        return StartupError(f"the launcher cannot be used: {why}", target=str(self.path), detected=detected,
                            required=required, steps=launcher_steps(), code="launcher")


def candidates(explicit: str | None) -> list[Path]:
    """--launcher, else the environment variable (one launcher, used or refused as it is), else every
    vehicle_sil_launch on PATH in PATH's order. Raises LauncherNotFound with what to do."""
    for given, origin in ((explicit, "--launcher"), (os.environ.get(ENV_VARIABLE), ENV_VARIABLE)):
        if given:
            path = Path(given).expanduser()
            if not path.is_file():
                raise LauncherNotFound(f"{origin} {given}: no such file: give the path of {LAUNCHER_NAME}")
            return [path.resolve()]
    cwd = Path.cwd().resolve()
    found: list[Path] = []
    in_cwd: Path | None = None
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry:
            continue
        hit = shutil.which(LAUNCHER_NAME, path=entry)
        if not hit:
            continue
        path = Path(hit).resolve()
        if path.parent == cwd:
            # Windows looks in the current directory before PATH (and a "." on PATH does it anywhere): a folder
            # received from someone could start its own program here.
            in_cwd = path
            continue
        if path not in found:
            found.append(path)
    if found:
        return found
    if in_cwd is not None:
        raise LauncherNotFound(f"{LAUNCHER_NAME} was found in the current directory ({in_cwd}), not taken from "
                               "there: give its path with --launcher <path> if it is the one to use")
    raise LauncherNotFound(f"{LAUNCHER_NAME} is not on PATH: give its path with --launcher <path> or "
                           f"{ENV_VARIABLE}=<path>")


def find(explicit: str | None) -> Path:
    """The first of candidates() (without asking it what it can do)."""
    return candidates(explicit)[0]


async def choose(paths: Sequence[Path]) -> Launcher:
    """The first of the candidates whose `version --json` says it is usable by this GUI (same version, every
    required feature); when none is, the first one, with its problems."""
    first: Launcher | None = None
    for path in paths:
        launcher = Launcher(path)
        await launcher.probe()
        if launcher.usable:
            return launcher
        first = first or launcher
    assert first is not None, "choose() needs at least one candidate"
    return first


# ---------------------------------------------------------------- the command lines


def check_command(launcher: Launcher, file: str, request: Path) -> list[str]:
    """request: the file that write_request_file made (everything that the browser chose is in it)."""
    return launcher.prefix + ["check", "--json", "--request", str(request), "--", file]


def file_only_check_command(
    launcher: Launcher,
    file: str,
    *,
    variant: str | None = None,
    disable: Sequence[str] = (),
    enable: Sequence[str] = (),
    manual: Sequence[str] = (),
) -> list[str]:
    """Builds the `vehicle_sil_launch check --file-only --json` invocation."""
    argv = launcher.prefix + ["check", "--file-only", "--json"]
    if variant is not None:
        argv += ["--variant", variant]
    for name in disable:
        argv += ["--disable", name]
    for name in enable:
        argv += ["--enable", name]
    for name in manual:
        argv += ["--manual", name]
    return argv + ["--", file]


def scenario_only_check_command(
    launcher: Launcher,
    file: str,
    *,
    text_from_stdin: bool = False,
) -> list[str]:
    """Builds the `vehicle_sil_launch check --scenario-only [--text-from-stdin] --json` invocation."""
    argv = launcher.prefix + ["check", "--scenario-only"]
    if text_from_stdin:
        argv.append("--text-from-stdin")
    return argv + ["--json", "--", file]


def text_check_command(launcher: Launcher, file: str, request: Path, descriptions: Path) -> list[str]:
    """The check of a text that the caller writes to the launcher's standard input, as if it were the file's (the
    paths in it are from the file's directory). It starts no process: each participant's description is the one
    saved in `descriptions` for its command and executable as they are now (a file that is not there: none)."""
    return launcher.prefix + ["check", "--json", "--text-from-stdin", "--descriptions", str(descriptions),
                              "--request", str(request), "--", file]


def save_check_command(launcher: Launcher, file: str, request: Path, descriptions: Path,
                       compare: str | None) -> list[str]:
    """The check of a text that POST api/config would save as `file`: text_check_command's, which starts no process,
    and with compare also check --compare-commands <compare> (the saved file, its links followed, from the root as the
    working directory), which says in `commands` whether the text runs the same commands. A new file has nothing to
    compare with (None)."""
    argv = text_check_command(launcher, file, request, descriptions)
    return argv[:-2] + ["--compare-commands", compare, "--", file] if compare is not None else argv


def cached_check_command(launcher: Launcher, file: str, request: Path, descriptions: Path) -> list[str]:
    """Checks the saved file while reusing saved --describe outputs for unchanged executables."""
    return launcher.prefix + ["check", "--json", "--descriptions", str(descriptions),
                              "--request", str(request), "--", file]


def describe_command(launcher: Launcher, file: str, request: Path, descriptions: Path) -> list[str]:
    """The check of the file as it is saved, which starts each executable with --describe, as every check does, and
    saves their output in `descriptions` for text_check_command."""
    return launcher.prefix + ["check", "--json", "--write-descriptions", str(descriptions),
                              "--request", str(request), "--", file]


def connections_command(launcher: Launcher, file: str, network: str) -> list[str]:
    """Where one network of the file can be connected on this computer: only the bridge of that network is asked
    (no other one is started, and so no Npcap prompt comes for a network that the user did not open)."""
    return launcher.prefix + ["connections", "--json", "--network", network, "--", file]


def serve_command(launcher: Launcher, file: str, control_credentials: Path,
                  *, once: bool = False, external_registry_uri: str | None = None) -> list[str]:
    """Builds the `vehicle_sil_launch serve` (or `serve --once`) invocation: always with its control server."""
    argv = launcher.prefix + ["serve"]
    if once:
        argv.append("--once")
    if external_registry_uri is not None:
        argv += ["--external-registry", external_registry_uri]
    argv += ["--control", "0", "--control-credentials", str(control_credentials)]
    return argv + ["--", file]


def monitor_command(
    launcher: Launcher,
    registry_uri: str,
    networks: Sequence[str],
    *,
    participant_name: str | None = None,
) -> list[str]:
    """Builds the standalone passive CAN monitor (`vehicle_sil_launch monitor`) invocation."""
    argv = launcher.prefix + ["monitor", "--registry", registry_uri]
    for net in networks:
        argv += ["--network", net]
    argv += ["--json", "--stdin-commands"]
    if participant_name is not None:
        argv += ["--name", participant_name]
    return argv


def with_participant_timeouts(argv: list[str], start_timeout_ms: int, stop_timeout_ms: int) -> list[str]:
    """Inserts non-default participant start/stop timeout options before the trailing `-- <file>`."""
    options: list[str] = []
    if start_timeout_ms != 30000:
        options += ["--participant-start-timeout-ms", str(start_timeout_ms)]
    if stop_timeout_ms != 10000:
        options += ["--participant-stop-timeout-ms", str(stop_timeout_ms)]
    return argv[:-2] + options + argv[-2:]


REQUEST_NAME = "the request"
DESCRIPTIONS_NAME = "the saved descriptions"


def hide_request(value: object, path: Path, said: str = REQUEST_NAME) -> object:
    """The launcher's words with the name of this server's own request file (a temporary file that nobody can open)
    said as "the request": in every text, "<file>, line N" too, and the `line` of a finding that was about the file.
    value: a text, or what json.loads made of the launcher's output. said: another name for another such file (the
    saved descriptions)."""
    name = str(path)
    pattern = re.compile(re.escape(name) + r"(?:, line \d+)?")
    if isinstance(value, str):
        return pattern.sub(said, value)
    if not isinstance(value, (list, dict)):
        return value

    root: list[object] | dict[object, object] = [] if isinstance(value, list) else {}
    stack: list[tuple[list | dict, list | dict]] = [(value, root)]
    while stack:
        src, dst = stack.pop()
        if isinstance(src, list):
            assert isinstance(dst, list)
            for item in src:
                if isinstance(item, str):
                    dst.append(pattern.sub(said, item))
                elif isinstance(item, list):
                    child_list: list[object] = []
                    dst.append(child_list)
                    stack.append((item, child_list))
                elif isinstance(item, dict):
                    child_dict: dict[object, object] = {}
                    dst.append(child_dict)
                    stack.append((item, child_dict))
                else:
                    dst.append(item)
        else:
            assert isinstance(src, dict) and isinstance(dst, dict)
            hide_line = src.get("file") == name
            for k, item in src.items():
                if hide_line and k == "line":
                    dst[k] = None
                elif isinstance(item, str):
                    dst[k] = pattern.sub(said, item)
                elif isinstance(item, list):
                    child_list = []
                    dst[k] = child_list
                    stack.append((item, child_list))
                elif isinstance(item, dict):
                    child_dict = {}
                    dst[k] = child_dict
                    stack.append((item, child_dict))
                else:
                    dst[k] = item
    return root


def _contains_text(value: object, needle: str) -> bool:
    stack: list[object] = [value]
    while stack:
        cur = stack.pop()
        if isinstance(cur, str):
            if needle in cur:
                return True
        elif isinstance(cur, list):
            stack.extend(cur)
        elif isinstance(cur, dict):
            stack.extend(cur.values())
    return False


def hide_request_in_event(event: dict, path: Path, said: str = REQUEST_NAME) -> dict:
    """One parsed launcher event, with hide_request applied when it names the request file."""
    if not _contains_text(event, str(path)):
        return event
    hidden = hide_request(event, path, said)
    assert isinstance(hidden, dict)
    return hidden
