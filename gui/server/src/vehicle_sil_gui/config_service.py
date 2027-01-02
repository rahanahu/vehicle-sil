"""Configuration files, check/save/describe/connections queue, and connect-target TOCTOU guard.

Owns:
- `ConfigRoot`, `Descriptions`, and `_checks` (tracked short-lived check/probe subprocesses)
- `_check_lock` and `_check_waiting` (serialized check/save/connections queue)
- `_names`, `_networks`, `_inspections`, and `_targets` (bounded caches and TOCTOU connect-target allowlist)

Does not import `RunManager`, `WsGateway`, or `server` (strict acyclic DAG). Cross-service
notifications (`on_config_saved`, `ensure_usable`, `not_closing`, `facts`) are injected.
"""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import os
import re
import stat
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar

from pydantic import ValidationError
from vehicle_sil_control.protocol import EXIT_USAGE as USAGE_EXIT_CODE

from . import control, dashboard, process, recording
from .allowed import Facts, allowed_save
from .config_save import (check_text, check_unchanged, decide, existing_file, new_file, replace_file, save_request,
                          stamp_of, variants_to_check)
from .contracts import (CHECK_FIELDS, CheckFileRequest, CheckTextRequest, ConnectionsRequest, DescribeRequest, RunRequest,
                        ScenarioSaveRequest, format_validation_error, model_allowed_fields,
                        validate_model_defer_file)
from .contracts.connect import ConnectValue, connect_endpoints
from .descriptions import Descriptions
from .launcher import (DESCRIPTIONS_NAME, InvalidRequest, Launcher,
                       cached_check_command, check_command, connections_command, describe_command,
                       file_only_check_command, hide_request,
                       save_check_command, scenario_only_check_command, text_check_command,
                       with_participant_timeouts, write_request_file)
from .paths import ConfigFile, ConfigRoot, PathRejected
from .project import load_project
from .refusal import Refused
from .runtime_protocol import ConfigInspection, HotDecision, parse_file_only_check, pre_launch_hot_guard
from .scenarios import (ensure_real_scenario_directory, list_scenarios_detailed, relative_to_config,
                        resolve_scenario, resolve_scenario_save_target)
from .xl_channels import ListedTarget, parse_xl_targets

MAX_BODY = 64 * 1024
# The text of a configuration file: `text` of api/check and of POST api/config (as UTF-8), the file of GET api/config
MAX_TEXT = 1024 * 1024
# The body of api/check and of POST api/config: a text of MAX_TEXT in JSON however it is escaped (\u0001 takes 6 bytes
# for 1 byte of UTF-8, the most), and the rest of the body.
MAX_TEXT_BODY = 6 * MAX_TEXT + MAX_BODY
CHECK_TIMEOUT_S = 120
MAX_CHECK_WAITING = 4  # api/check requests waiting for the one that runs
MAX_NAMES_CACHED = 256
USABLE_SHOWN = 5  # the usable targets that a target-not-listed message names; the rest are counted
_MAX_CONFIG_HASH_BYTES = 16 * 1024 * 1024

T = TypeVar("T")
CheckRunner = Callable[[list[str], Path, Path | None, bytes | None], Awaitable[tuple[int, dict]]]
_InspectionKey = tuple[str, str | None, tuple[str, ...], tuple[str, ...], tuple[str, ...]]


@dataclass(frozen=True)
class PeerFileVersion:
    """Verified snapshot of one peer definition file referenced by a vehicle configuration."""

    peer: str
    file: str
    resolved_path: Path
    file_stat: tuple[int, int, int, int]
    sha256: str


@dataclass(frozen=True)
class ConfigVersion:
    """Verified snapshot of an on-disk configuration file's identity and content digest."""

    relative: str
    resolved_path: Path
    file_stat: tuple[int, int, int, int]
    sha256: str
    peer_files: tuple[PeerFileVersion, ...] = ()
    may_reference_peers: bool = False

    @property
    def stamp(self) -> tuple[int, int]:
        return (self.file_stat[0], self.file_stat[1])

    def matches_base(self, other: ConfigVersion) -> bool:
        return (
            self.relative == other.relative
            and self.resolved_path == other.resolved_path
            and self.file_stat == other.file_stat
            and self.sha256 == other.sha256
        )


# Matches literal `peer`, YAML double-quoted escapes of p/e/r (\x70/\x65/\x72, \u00.., \U000000..),
# or double-quoted line continuations (\LF, \CR) without falsely matching Windows paths like C:\Users\...
_PEER_BYTE_HINT = re.compile(rb"peer|\\(?:x|u00|U000000)(?:70|65|72)|\\[\r\n]")
_PEER_SCAN_TAIL = 10  # max match len in _PEER_BYTE_HINT (len(b"\\U00000070") == 10)


def _may_reference_peers(data: bytes) -> bool:
    """Conservative raw-byte pre-filter (no YAML parsing) for whether a config may contain a `peer` key."""
    return _PEER_BYTE_HINT.search(data) is not None


def canonical_inputs_path(path: Path | str) -> str:
    """Normalizes a canonical resolved path to match C++ `canonical_inputs_path` on POSIX and Windows.

    Must stay byte-for-byte consistent with the C++ canonical path convention
    used for `inputs_sha256`, `PreparePeer`, and direct XL identity checks.
    """
    out = path.as_posix() if isinstance(path, Path) else path.replace("\\", "/")
    if out.startswith("//?/UNC/"):
        out = "//" + out[8:]
    elif out.startswith("//?/"):
        out = out[4:]
    if len(out) >= 2 and out[1] == ":" and "a" <= out[0] <= "z":
        out = out[0].upper() + out[1:]
    return out


def _compute_inputs_sha256(file_sha: str, peers: Sequence[tuple[str, str, str]]) -> str:
    """Matches C++ `compute_inputs_sha256`: deterministic SHA-256 over file digest + sorted (peer, resolved, sha)."""
    h = hashlib.sha256()
    h.update(b"vehicle_sil_inputs_v1\0")
    h.update(file_sha.encode("utf-8"))
    h.update(b"\0")
    for peer, resolved, sha in sorted(peers, key=lambda item: (item[0].encode("utf-8"), item[1].encode("utf-8"))):
        h.update(peer.encode("utf-8"))
        h.update(b"\0")
        h.update(resolved.encode("utf-8"))
        h.update(b"\0")
        h.update((sha if sha else "unreadable").encode("utf-8"))
        h.update(b"\0")
    return h.hexdigest()


def _extract_peer_entries(doc: dict, field: str = "peer_files") -> list[dict]:
    raw = doc.get(field)
    return [p for p in raw if isinstance(p, dict)] if isinstance(raw, list) else []


@dataclass(frozen=True)
class _CachedInspection:
    version: ConfigVersion
    trace_env: str | None
    launcher_path: Path
    launcher_stamp: tuple | None
    inspection: ConfigInspection


@dataclass(frozen=True)
class _CachedList:
    version: ConfigVersion
    launcher_path: Path
    launcher_stamp: tuple | None
    items: tuple[str, ...]


@dataclass(frozen=True)
class ResolvedRunIntent:
    """Validated run configuration, intent, hot-eligibility, and verified file version resolved by ConfigService."""

    config: ConfigFile
    scenario: str | None
    intent: dict
    disable: list[str]
    manual: list[str]
    hot_decision: HotDecision
    known_networks: list[str] | None
    checked_stamp: tuple[int, int]
    checked_sha256: str | None
    checked_version: ConfigVersion | None


def _inspection_key(
    relative: str,
    *,
    variant: str | None = None,
    disable: Sequence[str] = (),
    enable: Sequence[str] = (),
    manual: Sequence[str] = (),
) -> _InspectionKey:
    return (relative, variant, tuple(disable), tuple(enable), tuple(manual))


def _intent_inspection_key(relative: str, intent: dict) -> _InspectionKey:
    raw_variant = intent.get("variant")
    variant = raw_variant if isinstance(raw_variant, str) else None
    return _inspection_key(
        relative,
        variant=variant,
        disable=intent.get("disable") or (),
        enable=intent.get("enable") or (),
        manual=intent.get("manual") or (),
    )


def remember(cache: dict, key: object, value: object) -> None:
    """Puts the value in a cache of at most MAX_NAMES_CACHED entries, as the newest (the oldest goes first)."""
    cache.pop(key, None)
    cache[key] = value
    while len(cache) > MAX_NAMES_CACHED:
        del cache[next(iter(cache))]


def usable_text(usable: tuple[str, ...]) -> str:
    """The usable targets of a list, for a message: the first few in the list's order, and how many more."""
    if not usable:
        return "it has no usable target"
    shown = ", ".join(json.dumps(v, ensure_ascii=False) for v in usable[:USABLE_SHOWN])
    more = len(usable) - USABLE_SHOWN
    return f"the usable ones: {shown}" + (f" and {more} more" if more > 0 else "")


def _usable_targets(rows: list, network: str, basis: str | None) -> dict[str, ListedTarget | None]:
    """Keep allowlist order, but never choose a route from ambiguous or unverified rows."""
    usable: dict[str, ListedTarget | None] = {}
    matching = [row for row in rows if isinstance(row, dict) and row.get("name") == network]
    if any(row.get("kind") != matching[0].get("kind") for row in matching):
        basis = None
    for row in matching:
        listing = row.get("list")
        if not isinstance(listing, dict) or not isinstance(listing.get("targets"), list):
            continue
        kind, backend = row.get("kind"), row.get("backend")
        route = None
        if basis is not None and isinstance(kind, str) and isinstance(backend, str):
            if (kind, backend) == ("can", "xl"):
                try:
                    channels = parse_xl_targets(listing, selection_basis=basis)
                except Refused:
                    pass  # Still show the list. An invalid XL identity cannot authorize a launch.
                else:
                    route = ListedTarget(kind, backend, channels)
            else:
                route = ListedTarget(kind, backend)
        for item in listing["targets"]:
            if isinstance(item, dict) and item.get("usable") is True and isinstance(value := item.get("value"), str):
                usable[value] = route if value not in usable and route and route.accepts(value) else None
    return usable


def network_names(result: dict) -> list[str]:
    """The networks of a check result (none when the check could not say: a usage error, a file not read)."""
    networks = result.get("networks")
    return [n["name"] for n in networks if isinstance(n, dict) and isinstance(n.get("name"), str)] \
        if isinstance(networks, list) else []


def _needs_live_describe(result: dict) -> bool:
    """True when saved --descriptions left any describable participant undescribed or could not be read."""
    participants = result.get("participants")
    if isinstance(participants, list) and any(
        isinstance(p, dict)
        and p.get("status") == "not_described"
        and p.get("describe") is not False
        and p.get("enabled") is not False
        and not p.get("manual")
        for p in participants
    ):
        return True
    findings = result.get("findings")
    return isinstance(findings, list) and any(
        isinstance(f, dict) and f.get("code") == "descriptions-not-used" for f in findings
    )


def _hash_file_and_scan_peer(path: Path) -> tuple[str, bool] | None:
    try:
        with path.open("rb") as f:
            h = hashlib.sha256()
            total = 0
            tail = b""
            may_peer = False
            while chunk := f.read(65536):
                total += len(chunk)
                if total > _MAX_CONFIG_HASH_BYTES:
                    return None
                h.update(chunk)
                if not may_peer:
                    if _may_reference_peers(tail + chunk):
                        may_peer = True
                    else:
                        tail = chunk[-_PEER_SCAN_TAIL:]
            return h.hexdigest(), may_peer
    except OSError:
        return None


def file_sha256(path: Path) -> str | None:
    res = _hash_file_and_scan_peer(path)
    return res[0] if res is not None else None


_DEFAULT_FILE_SHA256 = file_sha256


def read_at_most(path: Path, size: int) -> bytes:
    with open(path, "rb") as f:
        return f.read(size)


def unreadable(relative: str, e: OSError) -> Exception:
    """The refusal of a configuration file that the OS did not let the server read."""
    if isinstance(e, FileNotFoundError):
        return PathRejected("file-not-found", f"{relative!r} is not there any more: choose one that GET api/configs "
                                              "lists")
    return Refused(422, "config-unreadable", f"{relative} cannot be read ({e.strerror or e}): check that this user "
                                             "can read it")


def utf8_text(relative: str, data: bytes) -> str:
    """The bytes of a configuration file as text; Refused (422 config-unreadable) when they are not UTF-8 text (a
    UTF-16 file is not a configuration file: ConfigRoot.configuration finds no marker in it)."""
    if b"\0" in data:
        why = f"it has a NUL byte at byte {data.index(0)}"
    else:
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as e:
            why = f"byte {e.start} is not UTF-8"
    raise Refused(422, "config-unreadable", f"{relative} is not UTF-8 text ({why}): save it as UTF-8 without NUL "
                                            "characters, the encoding that the launcher reads")


def refusal_of(e: PathRejected | InvalidRequest) -> Refused:
    """Translates path or request validation errors into a uniform HTTP `Refused`."""
    if isinstance(e, PathRejected):
        status = 404 if e.code == "file-not-found" else 422 if e.code == "config-unreadable" else 400
        return Refused(status, e.code, str(e))
    return Refused(400 if e.code != "launcher-unusable" else 503, e.code, str(e))


def make_request_file(intent: dict) -> Path:
    """The request file of a check or a run; Refused (500 request-file) when no file can be made."""
    try:
        return write_request_file(intent)
    except OSError as e:
        raise Refused(500, "request-file", f"the file that carries the request to the launcher could not be "
                                           f"made in the temporary directory ({e}): free space there, or set "
                                           "TMPDIR to a directory that this user can write") from None


def _check_known_participants(names: list[str] | None, known: list[str]) -> list[str]:
    """Ensures validated participant names exist in `known`; raises Refused (400 unknown-participant) otherwise."""
    if not names:
        return []
    unknown = [n for n in names if n not in known]
    if unknown:
        raise Refused(
            400,
            "unknown-participant",
            f"no participant named {', '.join(repr(n) for n in unknown)} in this file: the "
            f"participants are {', '.join(known) or 'none'}",
        )
    return list(names)


def _noop() -> None:
    return None


class ConfigService:
    """Workspace configuration files, serialized check/save/connections queue, and connect-target TOCTOU guard."""

    def __init__(
        self,
        root: Path | ConfigRoot,
        launcher: Launcher,
        *,
        panel_key: str = "",
        participant_start_timeout_ms: int = 30000,
        participant_stop_timeout_ms: int = 10000,
        check_timeout_s: float = CHECK_TIMEOUT_S,
        command_changes_allowed: bool = False,
        check_runner: CheckRunner | None = None,
        not_closing: Callable[[], None] = _noop,
        ensure_usable: Callable[[], Awaitable[None]] | None = None,
        facts: Callable[[], Facts] = Facts,
        on_config_saved: Callable[[str], Awaitable[None]] | None = None,
        on_check_completed: Callable[[str, dict], Awaitable[None]] | None = None,
    ):
        self.root = root if isinstance(root, ConfigRoot) else ConfigRoot(root)
        load_project(self.root)
        self.launcher = launcher
        self._panel_key = panel_key
        self._participant_start_timeout_ms = participant_start_timeout_ms
        self._participant_stop_timeout_ms = participant_stop_timeout_ms
        self._check_timeout_s = check_timeout_s
        self._command_changes_allowed = command_changes_allowed
        self._check_runner = check_runner
        self._not_closing = not_closing
        self._ensure_usable_cb = ensure_usable
        self._facts = facts
        self._on_config_saved = on_config_saved
        self._on_check_completed = on_check_completed
        self.descriptions = Descriptions()
        self._checks: set[asyncio.subprocess.Process] = set()  # checks and launcher version/check probes
        self.launcher.track = self._checks
        self._check_lock = asyncio.Lock()
        self._check_waiting = 0
        self._names: dict[tuple[str, str | None], _CachedList] = {}
        self._networks: dict[tuple[str, str | None], _CachedList] = {}
        self._inspections: dict[_InspectionKey, _CachedInspection] = {}
        # Of each (file, network), the targets that its last list (POST api/connections) gave as usable, with the
        # file's stamp, SHA-256, and verified ConfigVersion (including referenced peer_files) then: the only targets
        # that a check or a run passes on (see validate_connect_targets).
        self._targets: dict[tuple[str, str], tuple] = {}
        # Only the newest in-flight request for a key may publish its list.
        self._listing: dict[tuple[str, str], object] = {}

    @property
    def checks(self) -> set[asyncio.subprocess.Process]:
        return self._checks

    def bind_runtime_hooks(
        self,
        *,
        not_closing: Callable[[], None],
        ensure_usable: Callable[[], Awaitable[None]],
        facts: Callable[[], Facts],
        on_config_saved: Callable[[str], Awaitable[None]],
        on_check_completed: Callable[[str, dict], Awaitable[None]] | None = None,
    ) -> None:
        """Wires server lifecycle hooks without introducing a ConfigService -> RunManager import."""
        self._not_closing = not_closing
        self._ensure_usable_cb = ensure_usable
        self._facts = facts
        self._on_config_saved = on_config_saved
        self._on_check_completed = on_check_completed

    async def _ensure_usable(self) -> None:
        if self._ensure_usable_cb is not None:
            await self._ensure_usable_cb()
            return
        await self.launcher.probe()
        if not self.launcher.usable:
            raise Refused(503, "launcher-unusable",
                          "; ".join(p["message"] for p in self.launcher.problems) or "the launcher is not usable")

    # ------------------------------------------------------------ workspace & read endpoints

    def resolve(self, file_param: object) -> ConfigFile:
        try:
            return self.root.resolve(file_param)
        except PathRejected as e:
            raise refusal_of(e) from None

    async def resolve_scenario(self, config: ConfigFile, wanted: object) -> str | None:
        if wanted is None:
            return None
        try:
            return await asyncio.to_thread(resolve_scenario, self.root, config, wanted)
        except PathRejected as e:
            raise refusal_of(e) from None

    async def list_configs(self) -> dict:
        files, truncated = await asyncio.to_thread(self.root.list)
        return {"root": str(self.root.root), "files": files, "truncated": truncated}

    async def get_config(self, file_param: object) -> dict:
        """The text of a configuration file, with the SHA-256 of its bytes (stamp). The text is the bytes read as
        UTF-8, as they are (a BOM and the line ends too)."""
        config = await self._configuration(file_param)
        try:
            data = await asyncio.to_thread(read_at_most, config.absolute, MAX_TEXT + 1)
        except OSError as e:
            err = unreadable(config.relative, e)
            raise refusal_of(err) if isinstance(err, PathRejected) else err from None
        if len(data) > MAX_TEXT:
            raise Refused(413, "config-too-large",
                          f"{config.relative} is larger than {MAX_TEXT} bytes (1 MiB), the most that the GUI "
                          "server reads: edit it in a text editor")
        text = utf8_text(config.relative, data)
        stamp = stamp_of(data)
        if _may_reference_peers(data):
            inputs_stamp = await self._file_only_inputs_stamp(config.relative, stamp)
            if inputs_stamp is not None:
                stamp = inputs_stamp
        return {"file": config.relative, "text": text, "stamp": stamp}

    def default_simulation(self) -> str | None:
        """Default simulation config from `vehicle-sil.yaml` (`simulation:`), when configured and present."""
        project = load_project(self.root)
        if project is None or project.simulation is None:
            return None
        try:
            return self.root.configuration(project.simulation).relative
        except PathRejected as e:
            if e.code == "file-not-found":
                return None
            raise

    async def recordings_directory(self) -> str | None:
        """Configured root-relative recordings directory from `vehicle-sil.yaml`, or `None` when absent."""
        try:
            return await asyncio.to_thread(recording.recordings_directory, self.root)
        except PathRejected as e:
            raise refusal_of(e) from None

    async def dashboard(self, file_param: object) -> dict:
        config = self.resolve(file_param)
        try:
            result = await asyncio.to_thread(dashboard.read_dashboard, self.root, config, f"panels/{self._panel_key}/")
        except PathRejected as e:
            raise refusal_of(e) from None
        return result.to_json(config.relative)

    async def scenarios(self, file_param: object) -> dict:
        """The scenario files of a configuration (configured `paths.scenarios` or sibling `scenarios/`)."""
        config = self.resolve(file_param)
        try:
            directory, directories, from_project, found, files, truncated = await asyncio.to_thread(
                list_scenarios_detailed, self.root, config,
            )
        except PathRejected as e:
            raise refusal_of(e) from None
        out: dict[str, object] = {
            "file": config.relative, "directory": directory, "found": found,
            "scenarios": files, "truncated": truncated,
        }
        if from_project:
            out["directories"] = list(directories)
        return out

    async def read_panel_module(self, path_str: str) -> bytes | None:
        """Reads a validated panel JavaScript module under root, or None if missing/invalid/too large."""
        try:
            path = await asyncio.to_thread(dashboard.module_path, self.root, path_str)
            body = await asyncio.to_thread(read_at_most, path, dashboard.MAX_MODULE_BYTES + 1)
        except (PathRejected, OSError):
            return None
        return body if len(body) <= dashboard.MAX_MODULE_BYTES else None

    # ------------------------------------------------------------ save, check, describe, connections

    def check_save_allowed(self) -> None:
        self._not_closing()
        save = allowed_save(self._facts())
        if not save["ok"]:
            raise Refused(403, save["reason"], save["message"])

    async def save_config(self, body: dict) -> dict:
        """Saves the text of a configuration file (config_save.py): an existing configuration file with the stamp the
        screen read, or a new file (stamp null) only with --allow-command-changes."""
        self.check_save_allowed()
        try:
            relative, data, stamp = save_request(body, MAX_TEXT)
            name = "/".join(self.root.parts(relative))
        except (PathRejected, InvalidRequest) as e:
            raise refusal_of(e) from None
        if stamp is None and not self._command_changes_allowed:
            raise Refused(403, "commands-changed",
                          f"{name} would be a new file (stamp is null), so there is no saved file to compare "
                          "its commands with; the GUI server makes new files only when it was started with "
                          "--allow-command-changes: create the file in a text editor, or start the GUI with "
                          "--allow-command-changes")
        config = await self._save_target(relative, stamp)  # refused here before it waits in the queue
        check_text(config.relative, data)
        await self._ensure_usable()
        saved_stamp = await self._in_check_queue(lambda: self._save_locked(config, data, stamp))
        return {"file": config.relative, "stamp": saved_stamp}

    async def _save_locked(self, config: ConfigFile, data: bytes, stamp: str | None) -> str:
        again = await self._save_target(config.relative, stamp)
        if again.absolute != config.absolute:
            raise Refused(409, "config-changed", f"{config.relative} leads to another file than when the save was "
                                                 "sent (a symbolic link changed): read it again and save again")
        current_raw_sha: str | None = None
        if stamp is None:
            await self._unchanged(config, None)
        else:
            current_bytes = await self._read_existing_for_save(config)
            current_raw_sha = stamp_of(current_bytes)
            if current_raw_sha != stamp and not _may_reference_peers(current_bytes):
                raise Refused(409, "config-changed",
                              f"{config.relative} has changed since the screen read it (its content no longer has the "
                              "stamp that was sent): read it again (GET api/config), make the edit on that text and save "
                              "it with the new stamp")
        descriptions = await asyncio.to_thread(self.descriptions.path_of, (config.relative, None))
        request = make_request_file({})
        compare_with = config.relative if stamp is not None else None
        try:
            argv = save_check_command(self.launcher, config.relative, request, descriptions, compare_with)
            _, result = await self._run_launcher_check(argv, request, descriptions, data)
        finally:
            control.remove(request)
        submitted_sha = stamp_of(data)
        verified_peer_entries: dict[tuple[object, object], tuple[dict, Path]] = {}

        def _peer_changed_error() -> Refused:
            return Refused(
                409,
                "config-changed",
                f"a peer definition file referenced by {config.relative} has changed while the save was "
                "checked: read it again (GET api/config), make the edit on that text and save it with the "
                "new stamp",
            )

        def _collect_verified_peers(doc: dict) -> None:
            for field_name, sha_field, base_sha in (
                ("compared_peer_files", "compared_inputs_sha256", current_raw_sha),
                ("peer_files", "inputs_sha256", submitted_sha),
            ):
                verified_group = self._ensure_peer_files_in_root(config.relative, doc, field=field_name)
                if not verified_group:
                    continue
                expected_inputs = self._hex64(doc.get(sha_field))
                if base_sha is None or expected_inputs is None:
                    raise _peer_changed_error()
                group_tuples: list[tuple[str, str, str]] = []
                for entry, resolved in verified_group:
                    peer_str = entry.get("peer")
                    if not isinstance(peer_str, str):
                        raise _peer_changed_error()
                    entry_sha = self._hex64(entry.get("sha256"))
                    if entry_sha is not None:
                        group_tuples.append((peer_str, canonical_inputs_path(resolved), entry_sha))
                    else:
                        group_tuples.append((peer_str, "", "unreadable"))
                    key = (peer_str, entry.get("file"))
                    prev = verified_peer_entries.get(key)
                    if prev is not None and (prev[1] != resolved or prev[0].get("sha256") != entry.get("sha256")):
                        raise _peer_changed_error()
                    verified_peer_entries[key] = (entry, resolved)
                if _compute_inputs_sha256(base_sha, group_tuples) != expected_inputs:
                    raise _peer_changed_error()

        await asyncio.to_thread(_collect_verified_peers, result)
        sync_result = result
        variants = variants_to_check(result)
        if variants is not None:
            for idx, variant in enumerate(variants):
                v_descriptions = await asyncio.to_thread(self.descriptions.path_of, (config.relative, variant))
                v_request = make_request_file({"variant": variant})
                try:
                    v_argv = save_check_command(self.launcher, config.relative, v_request, v_descriptions, compare_with)
                    _, v_result = await self._run_launcher_check(v_argv, v_request, v_descriptions, data)
                finally:
                    control.remove(v_request)
                await asyncio.to_thread(_collect_verified_peers, v_result)
                self._check_saved_baseline_stamp(config, stamp, current_raw_sha, v_result)
                decide(config.relative, v_result, self._command_changes_allowed)
                if idx == 0:
                    sync_result = v_result
        else:
            self._check_saved_baseline_stamp(config, stamp, current_raw_sha, result)
            decide(config.relative, result, self._command_changes_allowed)
        if stamp is None:
            await self._unchanged(config, None)
        else:
            again_after = await self._save_target(config.relative, stamp)
            if again_after.absolute != config.absolute:
                raise Refused(409, "config-changed", f"{config.relative} leads to another file than when the save was "
                                                     "sent (a symbolic link changed): read it again and save again")
            await self._unchanged(config, current_raw_sha)
        if verified_peer_entries:
            peers_ok = await asyncio.to_thread(
                self._verify_peer_entries_unchanged_sync, config.relative, list(verified_peer_entries.values()),
            )
            if not peers_ok:
                raise Refused(
                    409,
                    "config-changed",
                    f"a peer definition file referenced by {config.relative} has changed while the save was checked: "
                    "read it again (GET api/config), make the edit on that text and save it with the new stamp",
                )
        try:
            await asyncio.to_thread(replace_file, config.absolute, data, stamp is None)
        except FileExistsError:
            raise Refused(409, "config-changed", f"{config.relative} was made by another program while the save "
                                                 "waited: read it (GET api/config) and save it with its stamp, or "
                                                 "choose another name") from None
        except OSError as e:
            raise Refused(409, "config-busy",
                          f"{config.relative} could not be replaced ({e.strerror or e}): another program may have it "
                          "open, or this user may not write it or its directory; close that program or fix the "
                          "permissions, then save again") from None
        self.descriptions.forget(config.relative, resolved_path=config.absolute)
        self._forget_inspections_for_file(config.relative, config.absolute)
        if self._on_config_saved is not None:
            await self._on_config_saved(config.relative)
        await self.notify_check_completed(config.relative, sync_result)
        for kept in (self._names, self._networks):
            for key in [
                k for k, entry in kept.items()
                if k[0] == config.relative or entry.version.resolved_path == config.absolute
            ]:
                del kept[key]
        for key in [
            k for k, entry in self._targets.items()
            if k[0] == config.relative or (len(entry) > 3 and entry[3] is not None and entry[3].resolved_path == config.absolute)
        ]:
            del self._targets[key]
        saved_peers = _extract_peer_entries(sync_result, "peer_files")
        saved_inputs_sha = self._hex64(sync_result.get("inputs_sha256"))
        return saved_inputs_sha if (saved_peers and saved_inputs_sha is not None) else stamp_of(data)

    async def check(self, body: dict) -> dict:
        if "text" in body:
            return await self._check_text(body)
        try:
            req, _ = validate_model_defer_file(CheckFileRequest, body)
        except ValidationError as exc:
            code, message = format_validation_error(exc, endpoint="api/check", allowed_fields=CHECK_FIELDS)
            raise Refused(400, code, message) from None
        config = self.resolve(body.get("file"))
        await self._ensure_usable()
        scenario = await self.resolve_scenario(config, body.get("scenario"))
        intent, disable, manual = await self.build_intent(config, req, scenario)
        code, result = await self._in_check_queue(lambda: self._check_and_guard(config.relative, intent))
        await self.notify_check_completed(config.relative, result)
        return {"file": config.relative, "disable": disable, "manual": manual,
                "scenario": scenario, "exit_code": code, "check": result}

    async def _check_text(self, body: dict) -> dict:
        """api/check with text: checks unsaved text using saved --describe output without starting processes."""
        try:
            req, _ = validate_model_defer_file(CheckTextRequest, body)
        except ValidationError as exc:
            code, message = format_validation_error(
                exc, endpoint="api/check", allowed_fields=model_allowed_fields(CheckTextRequest),
                extra_with_text=True,
            )
            raise Refused(400, code, message) from None
        config = await self._configuration(body.get("file"))
        data = req.text.encode("utf-8")
        if len(data) > MAX_TEXT:
            raise Refused(413, "text-too-large",
                          f"text is {len(data)} bytes as UTF-8, more than the {MAX_TEXT} (1 MiB) that the GUI server "
                          "checks: save the file and check it without text")
        await self._ensure_usable()
        intent = {"variant": req.variant} if req.variant else {}
        if req.strict:
            intent["strict"] = True
        code, result = await self._in_check_queue(lambda: self._text_check_locked(config.relative, intent, data))
        return {"file": config.relative, "disable": [], "manual": [], "scenario": None,
                "exit_code": code, "check": result}

    async def describe(self, req: DescribeRequest, raw_file: object) -> dict:
        """Describes the executables of the saved file again, saving their --describe output."""
        config = await self._configuration(raw_file)
        await self._ensure_usable()
        code, result = await self._in_check_queue(lambda: self._describe_locked(config.relative, req.variant))
        await self.notify_check_completed(config.relative, result)
        return {"file": config.relative, "variant": req.variant, "exit_code": code, "check": result}

    async def connections(self, req: ConnectionsRequest, raw_file: object) -> dict:
        """Lists usable external connection targets for one network of the file."""
        network = req.network
        try:
            config = self.resolve(raw_file)
        except Refused:
            # resolve preserves the relative spelling. A failed refresh still supersedes
            # both the cached list and an earlier request for exactly that file and network.
            if isinstance(raw_file, str):
                self._targets.pop((raw_file, network), None)
                self._listing.pop((raw_file, network), None)
            raise
        key = (config.relative, network)
        self._targets.pop(key, None)
        token = object()
        self._listing[key] = token
        try:
            await self._ensure_usable()
            code, result = await self._in_check_queue(lambda: self._list_targets(config.relative, network, token))
        finally:
            # Cancellation or failure leaves no list and never restores an older publisher.
            if self._listing.get(key) is token:
                del self._listing[key]
        if code == USAGE_EXIT_CODE:  # the only usage error of this command line: a network the file lacks
            findings = [f for f in result.get("findings", []) if isinstance(f, dict)]
            said = "; ".join(f["message"] for f in findings if isinstance(f.get("message"), str))
            raise Refused(400, "unknown-network",
                          f"{config.relative} has no network {network!r} to list (the launcher says: "
                          f"{said or 'usage error'}): give the name of a can or ethernet network of the file, "
                          "as networks[].name of its check", {"network": network, "findings": findings})
        return {"file": config.relative, "network": network, "exit_code": code, "connections": result}

    async def notify_check_completed(self, relative: str, result: object) -> None:
        if self._on_check_completed is not None and isinstance(result, dict):
            await self._on_check_completed(relative, result)

    async def sync_file_only_codecs(self, relative: str, *, variant: str | None = None) -> None:
        """Non-blocking `check --file-only --json` fallback so direct runs without prior `api/check` sync codecs."""
        if self._on_check_completed is None or self._check_runner is not None:
            return
        argv = file_only_check_command(self.launcher, relative, variant=variant)
        try:
            _, out, _ = await process.run_to_end(
                argv, cwd=self.root.root, timeout_s=self._check_timeout_s, track=self._checks,
            )
            doc = json.loads(out)
        except (OSError, TimeoutError, ValueError, RecursionError):
            return
        if isinstance(doc, dict):
            try:
                await asyncio.to_thread(self._ensure_peer_files_in_root, relative, doc)
            except Refused:
                return
            await self.notify_check_completed(relative, doc)

    async def save_scenario(self, body: dict) -> dict:
        """Validates and atomically saves a scenario v2 YAML file under `scenarios/<relative>.yaml`."""
        self.check_save_allowed()
        try:
            req, raw_file = validate_model_defer_file(ScenarioSaveRequest, body)
        except ValidationError as exc:
            code, message = format_validation_error(
                exc, endpoint="api/scenario", allowed_fields=model_allowed_fields(ScenarioSaveRequest),
            )
            raise Refused(400, code, message) from None
        try:
            canonical_rel, _, _ = await asyncio.to_thread(
                resolve_scenario_save_target, self.root, raw_file, overwrite=req.overwrite,
            )
        except PathRejected as e:
            raise refusal_of(e) from None
        data = req.text.encode("utf-8")
        if len(data) > MAX_TEXT:
            raise Refused(
                413,
                "text-too-large",
                f"text is {len(data)} bytes as UTF-8, more than the {MAX_TEXT} (1 MiB) that the GUI server saves",
            )
        if b"\0" in data:
            raise Refused(
                422,
                "invalid-scenario",
                f"the text for {canonical_rel} has a NUL character at byte {data.index(0)}",
            )
        await self._ensure_usable()
        await self._in_check_queue(
            lambda: self._save_scenario_locked(canonical_rel, data, req.overwrite)
        )
        return {"file": canonical_rel, "stamp": stamp_of(data)}

    async def _run_scenario_only_check(self, canonical_rel: str, data: bytes) -> tuple[int, dict]:
        argv = scenario_only_check_command(self.launcher, canonical_rel, text_from_stdin=True)
        if self._check_runner is not None:
            return await self._check_runner(argv, Path(canonical_rel), None, data)
        try:
            code, out, err = await process.run_to_end(
                argv, cwd=self.root.root, timeout_s=self._check_timeout_s,
                track=self._checks, stdin=data,
            )
        except TimeoutError:
            raise Refused(
                504,
                "check-timeout",
                f"the scenario check did not end in {self._check_timeout_s:g} s (it was stopped)",
            ) from None
        except OSError as e:
            raise Refused(502, "launcher-start", f"cannot start {self.launcher.path}: {e}") from None
        self._not_closing()
        try:
            result = json.loads(out)
        except (ValueError, RecursionError):
            result = None
        if not isinstance(result, dict) or not isinstance(result.get("findings"), list):
            tail = err.decode("utf-8", "replace").strip().splitlines()[-10:]
            raise Refused(
                502,
                "launcher-output",
                f"check --scenario-only --json exited with code {code} and did not write the check object",
                tail,
            )
        return code, result

    async def _save_scenario_locked(
        self,
        canonical_rel: str,
        data: bytes,
        overwrite: bool,
    ) -> None:
        try:
            await asyncio.to_thread(
                resolve_scenario_save_target, self.root, canonical_rel, overwrite=overwrite,
            )
        except PathRejected as e:
            raise refusal_of(e) from None
        code, check_doc = await self._run_scenario_only_check(canonical_rel, data)
        raw_findings = check_doc.get("findings")
        findings = [f for f in raw_findings if isinstance(f, dict)] if isinstance(raw_findings, list) else []
        errors = [f for f in findings if f.get("severity") == "error"]
        if code != 0 or check_doc.get("result") != "passed" or errors:
            reported = errors or findings or [{
                "severity": "error",
                "code": "invalid-scenario",
                "file": canonical_rel,
                "line": None,
                "participant": None,
                "network": None,
                "message": f"scenario check failed (result: {check_doc.get('result')}, exit code {code})",
            }]
            first_msg = next(
                (f["message"] for f in reported if isinstance(f.get("message"), str) and f["message"]),
                f"scenario check failed (exit code {code})",
            )
            raise Refused(
                422,
                "invalid-scenario",
                f"the launcher rejected scenario {canonical_rel} ({first_msg})",
                {"findings": reported},
            )
        try:
            _, target_path, _ = await asyncio.to_thread(
                resolve_scenario_save_target, self.root, canonical_rel, overwrite=overwrite,
            )
            await asyncio.to_thread(ensure_real_scenario_directory, self.root, canonical_rel.split("/"))
        except PathRejected as e:
            raise refusal_of(e) from None
        try:
            await asyncio.to_thread(replace_file, target_path, data, not overwrite)
        except FileExistsError:
            raise Refused(
                409,
                "already-exists",
                f"{canonical_rel!r} already exists: set overwrite: true to replace it, or choose another scenario file name",
            ) from None
        except OSError as e:
            raise Refused(
                409,
                "config-busy",
                f"{canonical_rel} could not be written ({e.strerror or e})",
            ) from None

    # ------------------------------------------------------------ collaborator API for RunManager

    def stamp(self, relative: str) -> tuple:
        try:
            st = self.root.resolve(relative).absolute.stat()
        except (PathRejected, OSError):
            raise Refused(404, "file-not-found", f"{relative!r} is not there any more: choose one that GET "
                                                 "api/configs lists") from None
        return (st.st_mtime_ns, st.st_size)

    def _snapshot_version_sync(
        self, relative: str, *, raise_404: bool,
    ) -> tuple[tuple[int, int] | None, ConfigVersion | None]:
        try:
            resolved = self.root.resolve(relative).absolute
            st = resolved.stat()
        except (PathRejected, OSError):
            if raise_404:
                raise Refused(404, "file-not-found", f"{relative!r} is not there any more: choose one that GET "
                                                     "api/configs lists") from None
            return None, None
        file_stat = (st.st_mtime_ns, st.st_size, st.st_ino, st.st_dev)
        stamp = (st.st_mtime_ns, st.st_size)
        if file_sha256 is _DEFAULT_FILE_SHA256:
            scanned = _hash_file_and_scan_peer(resolved)
            if scanned is None:
                return stamp, None
            digest, may_peer = scanned
        else:
            digest = file_sha256(resolved)
            if digest is None:
                return stamp, None
            may_peer = self._file_may_reference_peers_sync(relative)
        if self._file_identity(relative) != (resolved, file_stat):
            return stamp, None
        return stamp, ConfigVersion(
            relative=relative,
            resolved_path=resolved,
            file_stat=file_stat,
            sha256=digest,
            may_reference_peers=may_peer,
        )

    def read_version_sync(self, relative: str) -> ConfigVersion | None:
        """Synchronously snapshots verified (resolved_path, file_stat, sha256), or None if unreadable/mutating.

        Intended for synchronous snapshot callers running inside a worker thread
        (e.g. `asyncio.to_thread`); prefer `read_version()` on the event loop.
        """
        _, version = self._snapshot_version_sync(relative, raise_404=False)
        return version

    async def read_version(self, relative: str) -> ConfigVersion | None:
        """Snapshots verified (resolved_path, file_stat, sha256) off the event loop, or None if unreadable/mutating."""
        return await asyncio.to_thread(self.read_version_sync, relative)

    def _matches_version_sync(self, version: ConfigVersion) -> bool:
        current = self._file_identity(version.relative)
        if current is None or current[0] != version.resolved_path or current[1] != version.file_stat:
            return False
        if file_sha256(current[0]) != version.sha256:
            return False
        if version.peer_files and not self._matches_peer_files_sync(version.peer_files):
            return False
        return self._file_identity(version.relative) == current

    async def _verify_version(self, version: ConfigVersion) -> bool:
        return await asyncio.to_thread(self._matches_version_sync, version)

    async def _version_matches_current(self, stored: object, current: ConfigVersion | None) -> bool:
        if current is None or not isinstance(stored, ConfigVersion):
            return False
        if not stored.matches_base(current):
            return False
        if not stored.peer_files:
            return not current.peer_files
        return await asyncio.to_thread(self._matches_peer_files_sync, stored.peer_files)

    async def _snapshot_version_or_404(self, relative: str) -> tuple[tuple[int, int], ConfigVersion | None]:
        """Snapshots (stamp, ConfigVersion | None) off the event loop; raises 404 file-not-found if missing."""
        stamp, version = await asyncio.to_thread(self._snapshot_version_sync, relative, raise_404=True)
        assert stamp is not None
        return stamp, version

    async def _lookup_verified_list(
        self,
        cache: dict[tuple[str, str | None], _CachedList],
        relative: str,
        variant: str | None = None,
        *,
        current_version: ConfigVersion | None = None,
    ) -> list[str] | None:
        key = (relative, variant)
        entry = cache.get(key)
        if (
            entry is None
            or entry.launcher_path != self.launcher.path
            or self.launcher.stamp is None
            or entry.launcher_stamp != self.launcher.stamp
        ):
            return None
        ok = (
            await self._version_matches_current(entry.version, current_version)
            if current_version is not None
            else await self._verify_version(entry.version)
        )
        if (
            not ok
            or cache.get(key) is not entry
            or entry.launcher_path != self.launcher.path
            or self.launcher.stamp is None
            or entry.launcher_stamp != self.launcher.stamp
        ):
            return None
        return list(entry.items)

    async def cached_names(
        self,
        relative: str,
        variant: str | None = None,
        *,
        current_version: ConfigVersion | None = None,
    ) -> list[str] | None:
        """Returns version-verified declared participant names for `(relative, variant)`."""
        return await self._lookup_verified_list(self._names, relative, variant, current_version=current_version)

    async def cached_networks(
        self,
        relative: str,
        variant: str | None = None,
        *,
        current_version: ConfigVersion | None = None,
    ) -> list[str] | None:
        """Returns version-verified declared network names for `(relative, variant)`."""
        return await self._lookup_verified_list(self._networks, relative, variant, current_version=current_version)

    async def _lookup_cached_inspection(
        self,
        relative: str,
        current_stamp: tuple | None = None,
        *,
        current_version: ConfigVersion | None = None,
        variant: str | None = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
    ) -> tuple[ConfigInspection, ConfigVersion] | None:
        """Returns `(ConfigInspection, enriched ConfigVersion)` for a verified cache hit, or `None`."""
        key = _inspection_key(relative, variant=variant, disable=disable, enable=enable, manual=manual)
        entry = self._inspections.get(key)
        if (
            entry is None
            or (current_stamp is not None and entry.version.stamp != current_stamp)
            or entry.trace_env != os.environ.get("VEHICLE_SIL_TRACE")
            or entry.launcher_path != self.launcher.path
            or self.launcher.stamp is None
            or entry.launcher_stamp != self.launcher.stamp
            or entry.inspection.file_sha256 is None
            or entry.inspection.file_sha256 != entry.version.sha256
        ):
            return None

        ok = (
            await self._version_matches_current(entry.version, current_version)
            if current_version is not None
            else await self._verify_version(entry.version)
        )
        if (
            not ok
            or self._inspections.get(key) is not entry
            or entry.trace_env != os.environ.get("VEHICLE_SIL_TRACE")
            or entry.launcher_path != self.launcher.path
            or self.launcher.stamp is None
            or entry.launcher_stamp != self.launcher.stamp
        ):
            return None
        guard = pre_launch_hot_guard(manual=tuple(manual))
        inspection = entry.inspection
        return (
            ConfigInspection(
                hot=guard if guard is not None else inspection.hot,
                participants=list(inspection.participants) if inspection.participants is not None else None,
                networks=list(inspection.networks) if inspection.networks is not None else None,
                file_sha256=inspection.file_sha256,
                result=inspection.result,
                peer_files=inspection.peer_files,
                inputs_sha256=inspection.inputs_sha256,
            ),
            entry.version,
        )

    async def cached_inspection(
        self,
        relative: str,
        current_stamp: tuple | None = None,
        *,
        current_version: ConfigVersion | None = None,
        variant: str | None = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
    ) -> ConfigInspection | None:
        """Returns a verified cached ConfigInspection matching file identity, hash, overrides, env, and launcher."""
        hit = await self._lookup_cached_inspection(
            relative,
            current_stamp,
            current_version=current_version,
            variant=variant,
            disable=disable,
            enable=enable,
            manual=manual,
        )
        return hit[0] if hit is not None else None

    async def cached_hot_decision(
        self,
        relative: str,
        *,
        variant: str | None = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
    ) -> HotDecision | None:
        """Returns a verified cached HotDecision for `POST /api/prepare` reuse."""
        inspection = await self.cached_inspection(
            relative, variant=variant, disable=disable, enable=enable, manual=manual,
        )
        return inspection.hot if inspection is not None else None

    async def record_staged_check(
        self,
        relative: str,
        variant: str | None,
        checked_version: ConfigVersion | None,
        passed_check: dict,
    ) -> None:
        """Race-safely records verified metadata from a staged `run` `check` event without clobbering newer versions."""
        if not isinstance(checked_version, ConfigVersion) or not isinstance(passed_check, dict):
            return
        launcher_path = self.launcher.path
        launcher_stamp = self.launcher.stamp
        if launcher_stamp is None:
            return
        after_version = await self.read_version(relative)
        if (
            after_version is None
            or not await self._version_matches_current(checked_version, after_version)
            or self.launcher.path != launcher_path
            or self.launcher.stamp != launcher_stamp
        ):
            return
        result_sha = self._result_sha256(passed_check)
        if result_sha is not None and result_sha != checked_version.sha256:
            return
        staged_peers = _extract_peer_entries(passed_check, "peer_files")
        if staged_peers:
            effective_version = await self._enrich_version_with_peers(
                after_version, staged_peers, expected_inputs_sha=self._hex64(passed_check.get("inputs_sha256")),
            )
            if effective_version is None or await self.read_version(relative) != after_version:
                return
        elif checked_version.peer_files:
            # Never reuse an earlier read's peer provenance for a check result that omitted peer_files.
            return
        else:
            effective_version = after_version
        if self.launcher.path != launcher_path or self.launcher.stamp != launcher_stamp:
            return
        participants = passed_check.get("participants")
        res_status = passed_check.get("result")
        if isinstance(participants, list):
            names = [
                p["name"] for p in participants
                if isinstance(p, dict) and isinstance(p.get("name"), str)
            ]
            if names or res_status not in ("usage", "unreadable"):
                remember(
                    self._names,
                    (relative, variant),
                    _CachedList(
                        version=effective_version,
                        launcher_path=launcher_path,
                        launcher_stamp=launcher_stamp,
                        items=tuple(names),
                    ),
                )
        if res_status == "passed" and isinstance(passed_check.get("networks"), list):
            remember(
                self._networks,
                (relative, variant),
                _CachedList(
                    version=effective_version,
                    launcher_path=launcher_path,
                    launcher_stamp=launcher_stamp,
                    items=tuple(network_names(passed_check)),
                ),
            )

    async def resolve_run(
        self,
        config: ConfigFile,
        req: RunRequest,
        scenario: str | None,
        *,
        need_metadata: bool,
        force_live_inspect: bool,
        inspect_fn: Callable[..., Awaitable[ConfigInspection]],
    ) -> ResolvedRunIntent:
        """Resolves verified inspection metadata, participant/network sets, and validated run intent for RunManager."""
        raw_disable = tuple(req.disable or ())
        raw_manual = tuple(req.manual or ())
        raw_enable = tuple(req.enable or ())
        checked_stamp, before_version = await self._snapshot_version_or_404(config.relative)
        trace_env = os.environ.get("VEHICLE_SIL_TRACE")
        launcher_path = self.launcher.path
        launcher_stamp = self.launcher.stamp

        inspection: ConfigInspection | None = None
        checked_version: ConfigVersion | None = None
        if not force_live_inspect and before_version is not None:
            hit = await self._lookup_cached_inspection(
                config.relative,
                current_version=before_version,
                variant=req.variant,
                disable=raw_disable,
                enable=raw_enable,
                manual=raw_manual,
            )
            if hit is not None:
                inspection, checked_version = hit

        if inspection is None:
            need_preflight = force_live_inspect or (
                not need_metadata and pre_launch_hot_guard(manual=raw_manual) is not None
            )
            preflight_sha: str | None = None
            preflight_peers: tuple[dict[str, object], ...] = ()
            preflight_inputs_sha: str | None = None
            if need_preflight:
                preflight_sha, preflight_peers, preflight_inputs_sha = await self._preflight_peer_boundary(
                    config.relative, version=before_version,
                )
            inspect_kwargs: dict[str, object] = {}
            if not force_live_inspect and before_version is not None and before_version.may_reference_peers:
                inspect_kwargs["allow_prepare_on_resident"] = False
            inspection = await inspect_fn(
                config.relative,
                variant=req.variant,
                disable=raw_disable,
                enable=raw_enable,
                manual=raw_manual,
                need_metadata=need_metadata,
                **inspect_kwargs,
            )
            if inspection.peer_files:
                await asyncio.to_thread(
                    self._ensure_peer_files_in_root, config.relative, {"peer_files": list(inspection.peer_files)},
                )
            verified_after = await self._store_verified_inspection(
                _inspection_key(
                    config.relative,
                    variant=req.variant,
                    disable=raw_disable,
                    enable=raw_enable,
                    manual=raw_manual,
                ),
                config.relative,
                req.variant,
                inspection,
                before_version=before_version,
                trace_env=trace_env,
                launcher_path=launcher_path,
                launcher_stamp=launcher_stamp,
                preflight_sha=preflight_sha,
                preflight_peers=preflight_peers,
                preflight_inputs_sha=preflight_inputs_sha,
            )
            checked_version = verified_after

        known_participants = inspection.participants
        known_networks = inspection.networks
        checked_sha256 = inspection.file_sha256

        if (raw_disable or raw_manual) and known_participants is None:
            cached = (
                await self.cached_names(config.relative, req.variant, current_version=checked_version)
                if checked_version is not None
                else None
            )
            if cached is not None:
                known_participants = cached
            else:
                base_version = await self.read_version(config.relative)
                base_trace = os.environ.get("VEHICLE_SIL_TRACE")
                base_lp = self.launcher.path
                base_ls = self.launcher.stamp
                base = await inspect_fn(
                    config.relative,
                    variant=req.variant,
                    need_metadata=True,
                    allow_prepare_on_resident=False,
                )
                if base.peer_files:
                    await asyncio.to_thread(
                        self._ensure_peer_files_in_root, config.relative, {"peer_files": list(base.peer_files)},
                    )
                base_verified = await self._store_verified_inspection(
                    _inspection_key(config.relative, variant=req.variant),
                    config.relative,
                    req.variant,
                    base,
                    before_version=base_version,
                    trace_env=base_trace,
                    launcher_path=base_lp,
                    launcher_stamp=base_ls,
                )
                known_participants = base.participants
                if known_networks is None:
                    known_networks = base.networks
                if checked_version is None and base_verified is not None:
                    checked_version = base_verified
                    checked_stamp = base_verified.stamp
                    checked_sha256 = base.file_sha256 or base_verified.sha256
                elif checked_sha256 is None:
                    checked_sha256 = base.file_sha256

        if known_networks is None and checked_version is not None:
            known_networks = await self.cached_networks(
                config.relative, req.variant, current_version=checked_version,
            )

        intent, disable, manual = await self.build_intent(
            config, req, scenario, known_participants=known_participants, fetch_names=False,
        )
        return ResolvedRunIntent(
            config=config,
            scenario=scenario,
            intent=intent,
            disable=disable,
            manual=manual,
            hot_decision=inspection.hot,
            known_networks=known_networks,
            checked_stamp=checked_stamp,
            checked_sha256=checked_sha256,
            checked_version=checked_version,
        )

    async def participant_names(self, relative: str, variant: str | None = None) -> list[str]:
        """The participant names of the file (of its variant), from a verified cache entry or from a new check."""
        _, version = await self._snapshot_version_or_404(relative)
        if version is not None:
            cached = await self.cached_names(relative, variant, current_version=version)
            if cached is not None:
                return cached
        _, result = await self._in_check_queue(
            lambda: self._check_locked(relative, {"variant": variant} if variant else {}, write_cache=False)
        )
        return [
            p["name"] for p in result.get("participants", [])
            if isinstance(p, dict) and isinstance(p.get("name"), str)
        ]

    async def build_intent(
        self,
        config: ConfigFile,
        req: RunRequest,
        scenario: str | None,
        *,
        known_participants: list[str] | None = None,
        fetch_names: bool = True,
    ) -> tuple[dict, list[str], list[str]]:
        """Builds the request file's keys: (intent, disable, manual), validating request combinations & participants."""
        record = list(dict.fromkeys(req.record)) if req.record else []
        if req.after_scenario == "pause":
            if scenario is None:
                raise Refused(400, "invalid-field",
                              "after_scenario 'pause' needs a scenario: choose a scenario, or omit after_scenario")
            if req.stop_at_ms is not None:
                raise Refused(400, "invalid-field",
                              "after_scenario 'pause' cannot be used with stop_at_ms: remove stop_at_ms, or use "
                              "after_scenario 'stop'")
        after_scenario = req.after_scenario
        speed = float(req.speed) if isinstance(req.speed, (int, float)) else req.speed
        wanted, wanted_manual = req.disable, req.manual
        if wanted or wanted_manual:
            if fetch_names:
                known = await self.participant_names(config.relative, req.variant)
                disable = _check_known_participants(wanted, known)
                manual = _check_known_participants(wanted_manual, known)
            elif known_participants is not None:
                disable = _check_known_participants(wanted, known_participants)
                manual = _check_known_participants(wanted_manual, known_participants)
            else:
                disable, manual = list(wanted or ()), list(wanted_manual or ())
        else:
            disable, manual = [], []
        scenario_rel: str | None = None
        if scenario is not None:
            try:
                scenario_rel = relative_to_config(config, scenario, self.root)
            except PathRejected as e:
                raise refusal_of(e) from None
        intent = {"variant": req.variant, "params": req.params or None,
                  "scenario": scenario_rel,
                  "case": req.case,
                  "after_scenario": after_scenario,
                  "disable": disable or None, "enable": list(req.enable) if req.enable else None,
                  "manual": manual or None, "record": record or None,
                  "record_after_fail_ms": req.record_after_fail_ms,
                  "record_events": True if req.record_events else None,
                  "record_can": True if req.record_can else None,
                  "can_max_bytes": req.can_max_bytes,
                  "strict": req.strict or None, "speed": speed,
                  "start_paused": req.start_paused or None,
                  "connect": req.model_dump(include={"connect"}, exclude_unset=True).get("connect"),
                  "time_policy": req.time_policy, "stop_at_ms": req.stop_at_ms,
                  "late_tolerance_ms": req.late_tolerance_ms}
        return {k: v for k, v in intent.items() if v is not None}, disable, manual

    def validate_connect_targets(
        self,
        relative: str,
        connect: dict[str, ConnectValue],
        networks: list[str] | None,
        checked_stamp: tuple | None = None,
        checked_sha256: str | None = None,
        checked_version: ConfigVersion | None = None,
    ) -> dict[tuple[str, str], ListedTarget]:
        """Validate the allowlist and return the routes verified by this same check."""
        routes: dict[tuple[str, str], ListedTarget] = {}
        external = list(connect_endpoints(connect))
        if not external:
            return routes
        try:
            resolved = self.root.resolve(relative).absolute
            st = resolved.stat()
        except (PathRejected, OSError):
            raise Refused(404, "file-not-found", f"{relative!r} is not there any more: choose one that GET "
                                                 "api/configs lists") from None
        current_stamp = (st.st_mtime_ns, st.st_size)
        current_stat = (st.st_mtime_ns, st.st_size, st.st_ino, st.st_dev)
        need_sha256 = (
            checked_sha256 is not None
            or checked_version is not None
            or any(
                (listed := self._targets.get((relative, network))) is not None
                and (listed[1] is not None or (len(listed) > 3 and listed[3] is not None))
                for network, _, _ in external
            )
        )
        current_sha256 = file_sha256(resolved) if need_sha256 else None
        peer_hash_cache: dict[tuple[Path, tuple[int, int, int, int]], str] = {}

        def version_matches(ver: ConfigVersion) -> bool:
            if (
                ver.resolved_path != resolved
                or ver.file_stat != current_stat
                or current_sha256 != ver.sha256
            ):
                return False
            if ver.peer_files and not self._matches_peer_files_sync(ver.peer_files, hash_cache=peer_hash_cache):
                return False
            return self._file_identity(ver.relative) == (resolved, current_stat)

        checked_changed = (
            (checked_stamp is not None and checked_stamp != current_stamp)
            or (checked_sha256 is not None and current_sha256 != checked_sha256)
            or (checked_version is not None and not version_matches(checked_version))
        )
        for network, side, target in external:
            if checked_changed:
                raise Refused(400, "target-not-listed",
                              f"{relative} has changed since this run was checked, so the networks that it connects "
                              "may be others: start the run again", {"network": network, "target": target})
            if networks is not None and network not in networks:
                continue
            listed = self._targets.get((relative, network))
            listed_version = listed[3] if listed is not None and len(listed) > 3 else None
            if listed is None:
                why = f"there is no list of where {network!r} of {relative} can be connected"
            elif (
                (listed_version is not None and not version_matches(listed_version))
                or (
                    listed_version is None
                    and (listed[0] != current_stamp or (listed[1] is not None and current_sha256 != listed[1]))
                )
            ):
                why = f"{relative} has changed since {network!r} was listed"
            elif target not in listed[2]:
                why = (f"the last list of {network!r} of {relative} does not have {target!r} as usable "
                       f"({usable_text(tuple(listed[2]))})")
            else:
                route = listed[2].get(target) if isinstance(listed[2], dict) else None
                if side is not None:
                    backends = ("packet", "npcap") if side == "physical" else ("tap", "npcap")
                    if route is None or route.kind != "ethernet" or route.backend not in backends:
                        raise Refused(400, "target-not-listed",
                                      f"{target!r} is not a usable {side} NIC for {network!r}",
                                      {"network": network, "target": target, "side": side})
                    if (network, target) in routes:
                        raise Refused(400, "invalid-field",
                                      f"{network!r} uses the same NIC {target!r} for both connections",
                                      {"network": network, "target": target, "side": side})
                if route is not None:
                    routes[network, target] = route
                elif target.startswith(("virtual:", "physical:", "xl:")):
                    raise Refused(409, "selection-stale", "list the connection targets again", {"mutated": False})
                continue
            raise Refused(400, "target-not-listed",
                          f"{why}: ask POST api/connections {{\"file\": {json.dumps(relative)}, \"network\": "
                          f"{json.dumps(network)}}} and give a value that it lists with usable: true, exactly as "
                          "written there, or \"none\" to keep the network on SIL Kit only",
                          {"network": network, "target": target})
        return routes

    def cancel_checks(self) -> None:
        for proc in list(self._checks):
            process.kill_tree(proc)

    async def cleanup(self) -> None:
        await asyncio.to_thread(self.descriptions.remove_all)

    # ------------------------------------------------------------ internal file & check-queue helpers

    async def _save_target(self, relative: object, stamp: str | None) -> ConfigFile:
        try:
            return await asyncio.to_thread(new_file if stamp is None else existing_file, self.root, relative)
        except PathRejected as e:
            raise refusal_of(e) from None
        except OSError as e:
            err = unreadable(str(relative), e)
            raise refusal_of(err) if isinstance(err, PathRejected) else err from None

    async def _unchanged(self, config: ConfigFile, stamp: str | None) -> None:
        try:
            await asyncio.to_thread(check_unchanged, config, stamp, MAX_TEXT)
        except OSError as e:
            err = unreadable(config.relative, e)
            raise refusal_of(err) if isinstance(err, PathRejected) else err from None

    async def _configuration(self, relative: object) -> ConfigFile:
        try:
            return await asyncio.to_thread(self.root.configuration, relative)
        except PathRejected as e:
            raise refusal_of(e) from None
        except OSError as e:
            err = unreadable(str(relative), e)
            raise refusal_of(err) if isinstance(err, PathRejected) else err from None

    async def _check_and_guard(self, relative: str, intent: dict) -> tuple[int, dict]:
        code, result, verified_version = await self._check_locked_versioned(relative, intent)
        try:
            self.validate_connect_targets(
                relative, intent.get("connect", {}), network_names(result),
                checked_version=verified_version,
            )
        except BaseException as error:
            self._invalidate_inspection_if_version(_intent_inspection_key(relative, intent), verified_version)
            if (isinstance(error, Refused) and error.code == "target-not-listed" and isinstance(error.detail, dict)
                    and result.get("result") in ("passed", "failed") and verified_version is not None
                    and self._result_sha256(result) == verified_version.sha256
                    and await self._verify_version(verified_version)):
                # The check still describes the saved file, even though its device targets were refused.
                error.detail = {**error.detail, "check": result}
            raise
        return code, result

    async def _in_check_queue(self, work: Callable[[], Awaitable[T]]) -> T:
        """One check (or list, or save) at a time: the others wait (MAX_CHECK_WAITING of them, check_timeout_s each)."""
        self._not_closing()
        if self._check_waiting >= MAX_CHECK_WAITING:
            raise Refused(503, "check-busy", f"{MAX_CHECK_WAITING} checks are already waiting for the one that "
                                             "runs: wait for their answers, then check again")
        self._check_waiting += 1
        try:
            async with asyncio.timeout(self._check_timeout_s):
                await self._check_lock.acquire()
        except TimeoutError:
            raise Refused(503, "check-busy", f"another check has run for more than {self._check_timeout_s:g} s: "
                                             "try again when it has ended") from None
        finally:
            self._check_waiting -= 1
        try:
            self._not_closing()
            return await work()
        finally:
            self._check_lock.release()

    async def _check_locked(self, relative: str, intent: dict, *, write_cache: bool = True) -> tuple[int, dict]:
        code, result, _ = await self._check_locked_versioned(relative, intent, write_cache=write_cache)
        return code, result

    async def _check_locked_versioned(
        self, relative: str, intent: dict, *, write_cache: bool = True,
    ) -> tuple[int, dict, ConfigVersion | None]:
        _, before_version = await self._snapshot_version_or_404(relative)
        key = (relative, intent.get("variant"))
        has_connect = bool(intent.get("connect"))
        subset_only = bool(intent.get("disable") or intent.get("enable") or intent.get("manual"))
        request = make_request_file(intent)
        try:
            if not has_connect and await self._version_matches_current(self.descriptions.made_from(key), before_version):
                desc_path = await asyncio.to_thread(self.descriptions.path_of, key)
                code, result, verified = await self._run_check(
                    relative, intent, request, before_version, descriptions=desc_path, write_descriptions=False,
                )
                if not _needs_live_describe(result):
                    return code, result, verified
            if write_cache and not subset_only and not has_connect:
                plain_intent = not any(k != "variant" for k in intent)
                desc_path = await asyncio.to_thread(self.descriptions.path_of, key)
                self.descriptions.forget_key(key)
                try:
                    code, result, verified = await self._run_check(
                        relative, intent, request, before_version, descriptions=desc_path, write_descriptions=True,
                    )
                except Refused as e:
                    if e.code != "shutting-down":
                        await self._record_describe_refused(
                            key, relative, before_version, allow_mark_unusable=plain_intent,
                        )
                    raise
                self._record_descriptions(
                    key, result, before_version=before_version, verified_version=verified, plain_intent=plain_intent,
                )
                return code, result, verified
            return await self._run_check(relative, intent, request, before_version)
        finally:
            control.remove(request)

    def _record_descriptions(
        self,
        key: tuple[str, str | None],
        result: dict,
        *,
        before_version: ConfigVersion | None,
        verified_version: ConfigVersion | None,
        plain_intent: bool,
    ) -> None:
        if verified_version is None:
            if before_version is not None:
                self.descriptions.forget_key_if(key, before_version)
            return
        usable = result.get("result") not in ("usage", "unreadable")
        result_sha = self._result_sha256(result)
        if usable and result_sha is not None and result_sha != verified_version.sha256:
            self.descriptions.forget_key_if(key, verified_version)
        elif usable or plain_intent:
            self.descriptions.made(key, verified_version, usable)
        else:
            self.descriptions.forget_key_if(key, verified_version)

    async def _record_describe_refused(
        self,
        key: tuple[str, str | None],
        relative: str,
        before_version: ConfigVersion | None,
        *,
        allow_mark_unusable: bool,
    ) -> None:
        """Handles Refused during describe/check without poisoning Descriptions on peer-referencing configs."""
        if before_version is None:
            return
        if before_version.may_reference_peers:
            self.descriptions.forget_key(key)
            return
        after_version = await self.read_version(relative)
        if allow_mark_unusable and after_version == before_version:
            self.descriptions.made(key, before_version, False)
        else:
            self.descriptions.forget_key_if(key, before_version)

    async def _describe_locked_versioned(
        self,
        relative: str,
        variant: str | None,
        *,
        before_version: ConfigVersion | None = None,
    ) -> tuple[int, dict, ConfigVersion | None]:
        key = (relative, variant)
        if before_version is None:
            _, before_version = await self._snapshot_version_or_404(relative)
        path = await asyncio.to_thread(self.descriptions.path_of, key)
        self.descriptions.forget_key(key)
        intent = {"variant": variant} if variant else {}
        request = make_request_file(intent)
        try:
            code, result, verified = await self._run_check(
                relative, intent, request, before_version, descriptions=path, write_descriptions=True,
            )
        except Refused as e:
            if e.code != "shutting-down":
                await self._record_describe_refused(key, relative, before_version, allow_mark_unusable=True)
            raise
        finally:
            control.remove(request)
        self._record_descriptions(
            key, result, before_version=before_version, verified_version=verified, plain_intent=True,
        )
        return code, result, verified

    async def _describe_locked(self, relative: str, variant: str | None) -> tuple[int, dict]:
        code, result, _ = await self._describe_locked_versioned(relative, variant)
        return code, result

    async def _text_check_locked(self, relative: str, intent: dict, text: bytes) -> tuple[int, dict]:
        key = (relative, intent.get("variant"))
        _, version = await self._snapshot_version_or_404(relative)
        matches = await self._version_matches_current(self.descriptions.made_from(key), version)
        if not matches:
            verified: ConfigVersion | None = None
            try:
                _, _, verified = await self._describe_locked_versioned(*key, before_version=version)
            except Refused as e:  # the text is checked with no descriptions; api/describe says what went wrong
                if e.code == "shutting-down":
                    raise
            made_from = self.descriptions.made_from(key)
            if verified is not None and made_from == verified:
                matches = True
            else:
                version = await self.read_version(relative)
                matches = await self._version_matches_current(made_from, version)
        if matches:
            path = await asyncio.to_thread(self.descriptions.path_of, key)
        else:
            path = await asyncio.to_thread(self.descriptions.empty_path)
        request = make_request_file(intent)
        try:
            code, result = await self._run_launcher_check(
                text_check_command(self.launcher, relative, request, path), request, path, text,
            )
            await asyncio.to_thread(self._ensure_peer_files_in_root, relative, result)
            return code, result
        finally:
            control.remove(request)

    @staticmethod
    def _hex64(raw: object) -> str | None:
        return raw if isinstance(raw, str) and len(raw) == 64 else None

    async def _read_existing_for_save(self, config: ConfigFile) -> bytes:
        try:
            return await asyncio.to_thread(read_at_most, config.absolute, MAX_TEXT + 1)
        except OSError as e:
            err = unreadable(config.relative, e)
            raise refusal_of(err) if isinstance(err, PathRejected) else err from None

    def _file_may_reference_peers_sync(self, relative: str) -> bool:
        """Conservative byte scan of an on-disk config (no YAML parsing) for whether it may contain `peer`."""
        try:
            resolved = self.root.resolve(relative).absolute
            with resolved.open("rb") as f:
                tail = b""
                total = 0
                while chunk := f.read(65536):
                    total += len(chunk)
                    if total > _MAX_CONFIG_HASH_BYTES:
                        return True
                    if _may_reference_peers(tail + chunk):
                        return True
                    tail = chunk[-_PEER_SCAN_TAIL:]
            return False
        except (PathRejected, OSError):
            return False

    async def _run_file_only_check_strict(
        self,
        relative: str,
        *,
        variant: str | None = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
    ) -> dict:
        """Runs `check --file-only --json -- <relative>` (starts zero participant executables)."""
        argv = file_only_check_command(
            self.launcher, relative, variant=variant, disable=disable, enable=enable, manual=manual,
        )
        if self._check_runner is not None:
            _, doc = await self._check_runner(argv, Path(relative), None, None)
            if not isinstance(doc, dict):
                raise Refused(502, "launcher-output", "check --file-only --json did not write the check object")
            return doc
        if not self.launcher.usable:
            await self.launcher.probe()
            if not self.launcher.usable:
                raise Refused(
                    503,
                    "launcher-unusable",
                    "; ".join(p["message"] for p in self.launcher.problems) or "the launcher is not usable",
                )
        try:
            code, out, err = await process.run_to_end(
                argv, cwd=self.root.root, timeout_s=self._check_timeout_s, track=self._checks,
            )
        except TimeoutError:
            raise Refused(
                504,
                "check-timeout",
                f"the file-only check did not end in {self._check_timeout_s:g} s (it was stopped)",
            ) from None
        except OSError as e:
            raise Refused(502, "launcher-start", f"cannot start {self.launcher.path}: {e}") from None
        self._not_closing()
        try:
            doc = json.loads(out)
        except (ValueError, RecursionError):
            doc = None
        if not isinstance(doc, dict):
            tail = err.decode("utf-8", "replace").strip().splitlines()[-10:]
            raise Refused(
                502,
                "launcher-output",
                f"check --file-only --json exited with code {code} and did not write the check object",
                tail,
            )
        return doc

    async def _preflight_peer_boundary(
        self, relative: str, *, version: ConfigVersion | None = None,
    ) -> tuple[str | None, tuple[dict[str, object], ...], str | None]:
        """Pre-execution `--file-only` gate enforcing `--root` on peer files before any executable runs."""
        may_peer = (
            version.may_reference_peers
            if version is not None
            else await asyncio.to_thread(self._file_may_reference_peers_sync, relative)
        )
        if not may_peer:
            return None, (), None
        doc = await self._run_file_only_check_strict(relative)
        await asyncio.to_thread(self._ensure_peer_files_in_root, relative, doc)
        peers = tuple(dict(p) for p in _extract_peer_entries(doc, "peer_files"))
        return self._result_sha256(doc), peers, self._hex64(doc.get("inputs_sha256"))

    async def ensure_peer_boundary(
        self,
        relative: str,
        *,
        variant: str | None = None,
        disable: Sequence[str] = (),
        enable: Sequence[str] = (),
        manual: Sequence[str] = (),
    ) -> None:
        """Enforces the `--root` trust boundary on peer files before preparing or starting a run."""
        _, before_version = await self._snapshot_version_or_404(relative)
        if before_version is not None:
            if not before_version.may_reference_peers:
                return
            if await self._lookup_cached_inspection(
                relative,
                current_version=before_version,
                variant=variant,
                disable=disable,
                enable=enable,
                manual=manual,
            ) is not None:
                return
        trace_env = os.environ.get("VEHICLE_SIL_TRACE")
        launcher_path = self.launcher.path
        launcher_stamp = self.launcher.stamp
        doc = await self._run_file_only_check_strict(
            relative, variant=variant, disable=disable, enable=enable, manual=manual,
        )
        await asyncio.to_thread(self._ensure_peer_files_in_root, relative, doc)
        try:
            inspection = parse_file_only_check(doc)
        except Refused:
            return
        await self._store_verified_inspection(
            _inspection_key(relative, variant=variant, disable=disable, enable=enable, manual=manual),
            relative,
            variant,
            inspection,
            before_version=before_version,
            trace_env=trace_env,
            launcher_path=launcher_path,
            launcher_stamp=launcher_stamp,
        )

    async def _file_only_inputs_stamp(self, relative: str, raw_sha: str) -> str | None:
        """Asks the launcher (`check --file-only --json`) for `inputs_sha256` after enforcing `--root`."""
        try:
            doc = await self._run_file_only_check_strict(relative)
        except Refused as e:
            if e.code == "shutting-down":
                raise
            return None
        await asyncio.to_thread(self._ensure_peer_files_in_root, relative, doc)
        if self._result_sha256(doc) != raw_sha:
            return None
        peers = _extract_peer_entries(doc, "peer_files")
        inputs_sha = self._hex64(doc.get("inputs_sha256"))
        return inputs_sha if (peers and inputs_sha is not None) else None

    def _peer_candidate_path(
        self,
        relative: str | None,
        file_str: object,
        peer_str: object,
    ) -> tuple[Path | None, bool]:
        """Builds the filesystem candidate path for a peer entry, flagging absolute/UNC/drive escapes."""
        if isinstance(file_str, str) and file_str:
            if file_str.startswith("\\") or (os.name != "nt" and re.match(r"^[A-Za-z]:", file_str)):
                return None, True
            raw_path = Path(file_str)
            return (raw_path if raw_path.is_absolute() else (self.root.root / raw_path)), False
        if isinstance(peer_str, str) and peer_str:
            if peer_str.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", peer_str):
                return None, True
            if relative is None:
                return None, True
            config_dir = (self.root.root / Path(*relative.split("/"))).parent
            return config_dir / Path(peer_str), False
        return None, True

    def _read_peer_identity_sync(
        self,
        candidate: Path,
        *,
        expected_resolved: Path | None = None,
        expected_stat: tuple[int, int, int, int] | None = None,
        expected_sha: str | None = None,
        hash_cache: dict[tuple[Path, tuple[int, int, int, int]], str] | None = None,
    ) -> tuple[Path, tuple[int, int, int, int], str] | None:
        """Resolves, verifies `--root` containment and optional expectations, and hashes a peer file race-safely."""
        try:
            resolved = candidate.resolve(strict=True)
            st = resolved.stat()
        except (OSError, RuntimeError, ValueError):
            return None
        if not resolved.is_relative_to(self.root.root) or not resolved.is_file():
            return None
        if expected_resolved is not None and resolved != expected_resolved:
            return None
        file_stat = (st.st_mtime_ns, st.st_size, st.st_ino, st.st_dev)
        if expected_stat is not None and file_stat != expected_stat:
            return None
        cache_key = (resolved, file_stat)
        digest = hash_cache.get(cache_key) if hash_cache is not None else None
        if digest is None:
            digest = file_sha256(resolved)
            if digest is None:
                return None
            if hash_cache is not None:
                hash_cache[cache_key] = digest
        if expected_sha is not None and digest != expected_sha:
            return None
        try:
            after_resolved = candidate.resolve(strict=True)
            after_st = after_resolved.stat()
        except (OSError, RuntimeError, ValueError):
            return None
        after_stat = (after_st.st_mtime_ns, after_st.st_size, after_st.st_ino, after_st.st_dev)
        if after_resolved != resolved or after_stat != file_stat:
            return None
        return resolved, file_stat, digest

    @staticmethod
    def _is_symlink_loop_error(exc: OSError) -> bool:
        eloop = getattr(errno, "ELOOP", None)
        return (eloop is not None and exc.errno == eloop) or getattr(exc, "winerror", None) == 1921

    def _resolve_in_root_loop(self, candidate: Path) -> Path | None:
        """Verifies a circular or unresolvable peer path stays strictly within `self.root.root` on every hop."""
        root = self.root.root
        try:
            rel = candidate.relative_to(root)
        except ValueError:
            return None
        cur = root
        remaining = list(rel.parts)
        active: list[tuple[Path, int]] = []
        hops = 0
        while remaining:
            while active and len(remaining) <= active[-1][1]:
                active.pop()
            part = remaining.pop(0)
            if part in ("", "."):
                continue
            if part == "..":
                if cur == root:
                    return None
                cur = cur.parent
                continue
            nxt = cur / part
            try:
                st = os.lstat(nxt)
            except (FileNotFoundError, NotADirectoryError, PermissionError):
                cur = nxt
                continue
            except OSError:
                return None
            if not stat.S_ISLNK(st.st_mode):
                cur = nxt
                continue
            if any(link == nxt for link, _ in active):
                return nxt
            active.append((nxt, len(remaining)))
            hops += 1
            if hops > 64:
                return None
            try:
                target = Path(os.readlink(nxt))
            except OSError:
                return None
            if target.anchor:
                if not target.is_absolute():
                    return None
                try:
                    target_rel = target.relative_to(root)
                except ValueError:
                    return None
                cur = root
                remaining = list(target_rel.parts) + remaining
            else:
                remaining = list(target.parts) + remaining
        return cur if cur.is_relative_to(root) else None

    def _resolve_peer_candidate(self, relative: str, entry: dict) -> tuple[Path, bool]:
        """Resolves a launcher-reported `peer_files` entry relative to `self.root.root` and flags root escapes."""
        candidate, rejected = self._peer_candidate_path(relative, entry.get("file"), entry.get("peer"))
        if rejected or candidate is None:
            raw = entry.get("peer") if isinstance(entry.get("peer"), str) else str(entry.get("file") or "")
            return Path(raw) if raw else self.root.root, True
        try:
            resolved = Path(os.path.realpath(candidate, strict=True))
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            in_root = self._resolve_in_root_loop(candidate)
            return (candidate, True) if in_root is None else (in_root, False)
        except OSError as exc:
            if self._is_symlink_loop_error(exc):
                in_root = self._resolve_in_root_loop(candidate)
                return (candidate, True) if in_root is None else (in_root, False)
            return candidate, True
        except ValueError:
            return candidate, True
        return resolved, not resolved.is_relative_to(self.root.root)

    def _ensure_peer_files_in_root(
        self,
        relative: str,
        doc: dict,
        *,
        field: str = "peer_files",
        fields: Sequence[str] | None = None,
    ) -> list[tuple[dict, Path]]:
        """Enforces the `--root` trust boundary on launcher-reported `peer_files` without parsing YAML in Python."""
        verified: list[tuple[dict, Path]] = []
        for name in (fields if fields is not None else (field,)):
            for entry in _extract_peer_entries(doc, name):
                resolved, outside = self._resolve_peer_candidate(relative, entry)
                if outside:
                    peer_name = entry.get("peer") if isinstance(entry.get("peer"), str) else str(entry.get("file") or "")
                    raise Refused(
                        400,
                        "outside-root",
                        f"{relative} references peer {peer_name!r}, which leads outside the root ({self.root.root}): "
                        "only peer definition files under the root can be used",
                    )
                verified.append((entry, resolved))
        return verified

    def _check_saved_baseline_stamp(
        self,
        config: ConfigFile,
        stamp: str | None,
        current_raw_sha: str | None,
        result: dict,
    ) -> None:
        """Verifies the save request `stamp` against the launcher's on-disk baseline (`compared_inputs_sha256` or raw SHA)."""
        if stamp is None:
            return
        compared_peers = _extract_peer_entries(result, "compared_peer_files")
        if compared_peers:
            compared_stamp = self._hex64(result.get("compared_inputs_sha256"))
            if compared_stamp != stamp:
                raise Refused(
                    409,
                    "config-changed",
                    f"{config.relative} or a referenced peer definition file has changed since the screen read it "
                    "(its content no longer has the stamp that was sent): read it again (GET api/config), make the "
                    "edit on that text and save it with the new stamp",
                )
            return
        if result.get("result") == "usage" and result.get("commands") is None:
            return
        if current_raw_sha != stamp:
            raise Refused(
                409,
                "config-changed",
                f"{config.relative} has changed since the screen read it (its content no longer has the "
                "stamp that was sent): read it again (GET api/config), make the edit on that text and save "
                "it with the new stamp",
            )

    def _snapshot_peer_files_sync(
        self,
        raw_peers: Sequence[dict],
        *,
        base_sha: str | None = None,
        expected_inputs_sha: str | None = None,
    ) -> tuple[PeerFileVersion, ...] | None:
        """Snapshots on-disk identity and verifies digests + canonical paths of launcher-reported peer files."""
        if not raw_peers:
            return ()
        if base_sha is None or expected_inputs_sha is None:
            return None
        out: list[PeerFileVersion] = []
        tuples: list[tuple[str, str, str]] = []
        hash_cache: dict[tuple[Path, tuple[int, int, int, int]], str] = {}
        for entry in raw_peers:
            peer_str = entry.get("peer")
            file_str = entry.get("file")
            expected_sha = self._hex64(entry.get("sha256"))
            if not isinstance(peer_str, str) or not isinstance(file_str, str) or not file_str or expected_sha is None:
                return None
            candidate, rejected = self._peer_candidate_path(None, file_str, None)
            if rejected or candidate is None:
                return None
            ident = self._read_peer_identity_sync(candidate, expected_sha=expected_sha, hash_cache=hash_cache)
            if ident is None:
                return None
            resolved, file_stat, digest = ident
            tuples.append((peer_str, canonical_inputs_path(resolved), digest))
            out.append(
                PeerFileVersion(
                    peer=peer_str,
                    file=file_str,
                    resolved_path=resolved,
                    file_stat=file_stat,
                    sha256=digest,
                )
            )
        if _compute_inputs_sha256(base_sha, tuples) != expected_inputs_sha:
            return None
        return tuple(out)

    def _matches_peer_files_sync(
        self,
        peers: tuple[PeerFileVersion, ...],
        *,
        hash_cache: dict[tuple[Path, tuple[int, int, int, int]], str] | None = None,
    ) -> bool:
        local_cache: dict[tuple[Path, tuple[int, int, int, int]], str] = hash_cache if hash_cache is not None else {}
        for pf in peers:
            candidate, rejected = self._peer_candidate_path(None, pf.file, None)
            if rejected or candidate is None:
                return False
            if self._read_peer_identity_sync(
                candidate,
                expected_resolved=pf.resolved_path,
                expected_stat=pf.file_stat,
                expected_sha=pf.sha256,
                hash_cache=local_cache,
            ) is None:
                return False
        return True

    def _verify_peer_entries_unchanged_sync(
        self,
        relative: str,
        verified_entries: Sequence[tuple[dict, Path]],
    ) -> bool:
        """Confirms each launcher-reported peer file keeps its canonical root path and bytes right before save."""
        hash_cache: dict[tuple[Path, tuple[int, int, int, int]], str] = {}
        for entry, expected_resolved in verified_entries:
            expected_sha = self._hex64(entry.get("sha256"))
            candidate, rejected = self._peer_candidate_path(relative, entry.get("file"), entry.get("peer"))
            if rejected or candidate is None:
                return False
            if expected_sha is not None:
                if self._read_peer_identity_sync(
                    candidate, expected_resolved=expected_resolved, expected_sha=expected_sha, hash_cache=hash_cache,
                ) is None:
                    return False
            else:
                resolved, outside = self._resolve_peer_candidate(relative, entry)
                if outside or resolved != expected_resolved:
                    return False
                if self._read_peer_identity_sync(candidate, hash_cache=hash_cache) is not None:
                    return False
        return True

    async def _enrich_version_with_peers(
        self,
        base_version: ConfigVersion,
        raw_peers: Sequence[dict],
        *,
        expected_inputs_sha: str | None = None,
    ) -> ConfigVersion | None:
        if not raw_peers:
            return base_version
        peer_versions = await asyncio.to_thread(
            self._snapshot_peer_files_sync,
            raw_peers,
            base_sha=base_version.sha256,
            expected_inputs_sha=expected_inputs_sha,
        )
        if peer_versions is None:
            return None
        return ConfigVersion(
            relative=base_version.relative,
            resolved_path=base_version.resolved_path,
            file_stat=base_version.file_stat,
            sha256=base_version.sha256,
            peer_files=peer_versions,
            may_reference_peers=base_version.may_reference_peers,
        )

    def _file_identity(self, relative: str) -> tuple[Path, tuple[int, int, int, int]] | None:
        try:
            resolved = self.root.resolve(relative).absolute
            st = resolved.stat()
        except (PathRejected, OSError):
            return None
        return (resolved, (st.st_mtime_ns, st.st_size, st.st_ino, st.st_dev))

    @staticmethod
    def _result_sha256(doc: dict) -> str | None:
        raw = doc.get("file_sha256")
        return raw if isinstance(raw, str) and len(raw) == 64 else None

    def _forget_inspections_for_file(self, relative: str, resolved_path: Path | None = None) -> None:
        for key in [
            k for k, entry in self._inspections.items()
            if k[0] == relative or (resolved_path is not None and entry.version.resolved_path == resolved_path)
        ]:
            del self._inspections[key]

    def _invalidate_inspection_if_version(self, insp_key: _InspectionKey, version: ConfigVersion | None) -> None:
        if version is None:
            return
        existing = self._inspections.get(insp_key)
        if existing is not None and (existing.version == version or existing.version.matches_base(version)):
            del self._inspections[insp_key]

    def _forget_file_caches_for_version(
        self,
        relative: str,
        version: ConfigVersion | None,
        *,
        current_version: ConfigVersion | None = None,
    ) -> None:
        """Forgets cached entries matching `version`, never clobbering a cache entry that holds a newer version."""
        if version is not None:
            for k in [
                k for k, e in self._inspections.items()
                if (e.version == version or e.version.matches_base(version))
                and (k[0] == relative or e.version.resolved_path == version.resolved_path)
            ]:
                del self._inspections[k]
            for cache in (self._names, self._networks):
                for k in [
                    k for k, e in cache.items()
                    if (e.version == version or e.version.matches_base(version))
                    and (k[0] == relative or e.version.resolved_path == version.resolved_path)
                ]:
                    del cache[k]
            return
        for k in [
            k for k, e in self._inspections.items()
            if k[0] == relative and (current_version is None or not e.version.matches_base(current_version))
        ]:
            del self._inspections[k]
        for cache in (self._names, self._networks):
            for k in [
                k for k, e in cache.items()
                if k[0] == relative and (current_version is None or not e.version.matches_base(current_version))
            ]:
                del cache[k]

    async def _store_verified_inspection(
        self,
        insp_key: _InspectionKey,
        relative: str,
        variant: str | None,
        inspection: ConfigInspection,
        *,
        before_version: ConfigVersion | None,
        trace_env: str | None,
        launcher_path: Path,
        launcher_stamp: tuple | None,
        preflight_sha: str | None = None,
        preflight_peers: tuple[dict[str, object], ...] = (),
        preflight_inputs_sha: str | None = None,
    ) -> ConfigVersion | None:
        """Race-safely stores verified metadata/inspection from `inspect_config` without clobbering newer versions."""
        after_version = await self.read_version(relative)
        if inspection.result == "unreadable":
            self._forget_file_caches_for_version(relative, before_version, current_version=after_version)
            return before_version if before_version is not None and after_version == before_version else None
        if before_version is None or after_version != before_version:
            self._invalidate_inspection_if_version(insp_key, before_version)
            return None
        if not inspection.peer_files and preflight_peers:
            # `inspection` lacks same-read peer provenance (e.g., resident `prepare` or hot-guard).
            # Never merge preflight's peer versions onto another read's metadata or cache it;
            # only verify and return the single-read preflight version for downstream TOCTOU checks.
            if preflight_sha != before_version.sha256 or (
                inspection.file_sha256 is not None and inspection.file_sha256 != before_version.sha256
            ):
                self._invalidate_inspection_if_version(insp_key, before_version)
                return None
            effective = await self._enrich_version_with_peers(
                before_version,
                preflight_peers,
                expected_inputs_sha=preflight_inputs_sha,
            )
            if effective is None or inspection.result not in (None, "passed"):
                self._invalidate_inspection_if_version(insp_key, before_version)
            return effective
        if inspection.file_sha256 is None:
            return before_version
        if inspection.file_sha256 != before_version.sha256:
            self._invalidate_inspection_if_version(insp_key, before_version)
            return None
        effective_version = await self._enrich_version_with_peers(
            before_version,
            inspection.peer_files,
            expected_inputs_sha=inspection.inputs_sha256,
        )
        if effective_version is None:
            self._invalidate_inspection_if_version(insp_key, before_version)
            return None
        launcher_ok = (
            self.launcher.path == launcher_path
            and launcher_stamp is not None
            and self.launcher.stamp == launcher_stamp
        )
        if launcher_ok:
            if inspection.participants is not None:
                remember(
                    self._names,
                    (relative, variant),
                    _CachedList(
                        version=effective_version,
                        launcher_path=launcher_path,
                        launcher_stamp=launcher_stamp,
                        items=tuple(inspection.participants),
                    ),
                )
            if inspection.result == "passed" and inspection.networks is not None:
                remember(
                    self._networks,
                    (relative, variant),
                    _CachedList(
                        version=effective_version,
                        launcher_path=launcher_path,
                        launcher_stamp=launcher_stamp,
                        items=tuple(inspection.networks),
                    ),
                )
        env_ok = launcher_ok and os.environ.get("VEHICLE_SIL_TRACE") == trace_env
        if env_ok and inspection.result == "passed":
            remember(
                self._inspections,
                insp_key,
                _CachedInspection(
                    version=effective_version,
                    trace_env=trace_env,
                    launcher_path=launcher_path,
                    launcher_stamp=launcher_stamp,
                    inspection=inspection,
                ),
            )
        elif inspection.result != "passed":
            self._invalidate_inspection_if_version(insp_key, before_version)
        return effective_version

    async def _store_verified_check(
        self,
        insp_key: _InspectionKey,
        relative: str,
        variant: str | None,
        code: int,
        result: dict,
        *,
        before_version: ConfigVersion | None,
        trace_env: str | None,
        launcher_path: Path,
        launcher_stamp: tuple | None,
    ) -> ConfigVersion | None:
        """Verifies on-disk version stability and writes back _names/_networks/_inspections without clobbering newer versions."""
        after_version = await self.read_version(relative)
        res_status = result.get("result")
        if res_status == "unreadable":
            self._forget_file_caches_for_version(relative, before_version, current_version=after_version)
            return before_version if before_version is not None and after_version == before_version else None

        launcher_ok = (
            self.launcher.path == launcher_path
            and launcher_stamp is not None
            and self.launcher.stamp == launcher_stamp
        )
        env_ok = launcher_ok and os.environ.get("VEHICLE_SIL_TRACE") == trace_env
        version_stable = before_version is not None and after_version == before_version
        result_sha = self._result_sha256(result)
        sha_matches = version_stable and (result_sha is None or result_sha == before_version.sha256)
        effective_version: ConfigVersion | None = None
        if version_stable and before_version is not None:
            effective_version = await self._enrich_version_with_peers(
                before_version,
                _extract_peer_entries(result, "peer_files"),
                expected_inputs_sha=self._hex64(result.get("inputs_sha256")),
            )

        if effective_version is not None and launcher_ok and sha_matches:
            names = [
                p["name"] for p in result.get("participants", [])
                if isinstance(p, dict) and isinstance(p.get("name"), str)
            ]
            if names or res_status not in ("usage", "unreadable"):
                remember(
                    self._names,
                    (relative, variant),
                    _CachedList(
                        version=effective_version,
                        launcher_path=launcher_path,
                        launcher_stamp=launcher_stamp,
                        items=tuple(names),
                    ),
                )
            if res_status == "passed":
                remember(
                    self._networks,
                    (relative, variant),
                    _CachedList(
                        version=effective_version,
                        launcher_path=launcher_path,
                        launcher_stamp=launcher_stamp,
                        items=tuple(network_names(result)),
                    ),
                )

        if (
            effective_version is None
            or not env_ok
            or code != 0
            or res_status != "passed"
            or _needs_live_describe(result)
        ):
            self._invalidate_inspection_if_version(insp_key, before_version)
            return effective_version

        try:
            inspection = parse_file_only_check(result)
        except Refused:
            self._invalidate_inspection_if_version(insp_key, before_version)
            return effective_version

        if inspection.file_sha256 is None or inspection.file_sha256 != effective_version.sha256:
            self._invalidate_inspection_if_version(insp_key, before_version)
            return effective_version

        remember(
            self._inspections,
            insp_key,
            _CachedInspection(
                version=effective_version,
                trace_env=trace_env,
                launcher_path=launcher_path,
                launcher_stamp=launcher_stamp,
                inspection=inspection,
            ),
        )
        return effective_version

    async def _run_check(
        self,
        relative: str,
        intent: dict,
        request: Path,
        before_version: ConfigVersion | None,
        descriptions: Path | None = None,
        *,
        write_descriptions: bool = True,
    ) -> tuple[int, dict, ConfigVersion | None]:
        if descriptions is None:
            argv = check_command(self.launcher, relative, request)
            may_exec = True
        elif write_descriptions:
            argv = describe_command(self.launcher, relative, request, descriptions)
            may_exec = True
        else:
            argv = cached_check_command(self.launcher, relative, request, descriptions)
            may_exec = False
        insp_key = _intent_inspection_key(relative, intent)
        trace_env = os.environ.get("VEHICLE_SIL_TRACE")
        launcher_path = self.launcher.path
        launcher_stamp = self.launcher.stamp
        try:
            if may_exec:
                await self._preflight_peer_boundary(relative, version=before_version)
            code, result = await self._run_launcher_check(argv, request, descriptions)
            await asyncio.to_thread(self._ensure_peer_files_in_root, relative, result)
        except BaseException:
            self._invalidate_inspection_if_version(insp_key, before_version)
            raise
        verified_version = await self._store_verified_check(
            insp_key,
            relative,
            intent.get("variant"),
            code,
            result,
            before_version=before_version,
            trace_env=trace_env,
            launcher_path=launcher_path,
            launcher_stamp=launcher_stamp,
        )
        return code, result, verified_version

    async def _run_launcher_check(
        self,
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        if self._check_runner is not None:
            return await self._check_runner(argv, request, descriptions, text)
        return await self._launcher_check(argv, request, descriptions, text)

    def _participant_timeouts(self, argv: list[str]) -> list[str]:
        return with_participant_timeouts(argv, self._participant_start_timeout_ms,
                                         self._participant_stop_timeout_ms)

    async def _launcher_check(
        self,
        argv: list[str],
        request: Path,
        descriptions: Path | None = None,
        text: bytes | None = None,
    ) -> tuple[int, dict]:
        try:
            code, out, err = await process.run_to_end(
                self._participant_timeouts(argv), cwd=self.root.root, timeout_s=self._check_timeout_s,
                track=self._checks, stdin=text,
            )
        except TimeoutError:
            raise Refused(504, "check-timeout", f"the check did not end in {self._check_timeout_s:g} s (it was "
                                                "stopped): an ECU's --describe may hang") from None
        except OSError as e:
            raise Refused(502, "launcher-start", f"cannot start {self.launcher.path}: {e}") from None
        self._not_closing()

        def hidden(value: object) -> object:
            value = hide_request(value, request)
            return value if descriptions is None else hide_request(value, descriptions, DESCRIPTIONS_NAME)
        try:
            result = hidden(json.loads(out))
        except (ValueError, RecursionError):
            result = None
        if not isinstance(result, dict) or not isinstance(result.get("participants"), list):
            tail = hidden(err.decode("utf-8", "replace")).strip().splitlines()[-10:]
            raise Refused(502, "launcher-output", f"check --json exited with code {code} and did not write the "
                                                  "check object", tail)
        return code, result

    async def _list_targets(self, relative: str, network: str, token: object) -> tuple[int, dict]:
        stamp, before_version = await self._snapshot_version_or_404(relative)
        preflight_sha, preflight_peers, preflight_inputs_sha = await self._preflight_peer_boundary(
            relative, version=before_version,
        )
        effective_version: ConfigVersion | None = before_version
        if preflight_peers:
            if before_version is None or (preflight_sha is not None and preflight_sha != before_version.sha256):
                effective_version = None
            else:
                effective_version = await self._enrich_version_with_peers(
                    before_version, preflight_peers, expected_inputs_sha=preflight_inputs_sha,
                )
        try:
            code, out, err = await process.run_to_end(
                connections_command(self.launcher, relative, network),
                cwd=self.root.root, timeout_s=self._check_timeout_s, track=self._checks,
            )
        except TimeoutError:
            raise Refused(504, "check-timeout", f"the list of where {network!r} can be connected did not end in "
                                                f"{self._check_timeout_s:g} s (it was stopped): a bridge's list may "
                                                "hang") from None
        except OSError as e:
            raise Refused(502, "launcher-start", f"cannot start {self.launcher.path}: {e}") from None
        self._not_closing()
        try:
            result = json.loads(out)
        except (ValueError, RecursionError):
            result = None
        if not isinstance(result, dict) or not isinstance(result.get("networks"), list):
            tail = err.decode("utf-8", "replace").strip().splitlines()[-10:]
            raise Refused(502, "launcher-output", f"connections --json exited with code {code} and did not write "
                                                  "the connections object", tail)
        if (self._listing.get((relative, network)) is token and code != USAGE_EXIT_CODE
                and (not preflight_peers or effective_version is not None)):
            sha256 = effective_version.sha256 if effective_version is not None else None
            usable = _usable_targets(result["networks"], network, preflight_inputs_sha if preflight_peers else sha256)
            remember(self._targets, (relative, network), (stamp, sha256, usable, effective_version))
        return code, result
