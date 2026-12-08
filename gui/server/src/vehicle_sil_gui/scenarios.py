"""The scenario files a configuration may be run with: the .yaml and .yml files in the directory `scenarios` next to
it, and nothing else (docs/scenario.md is the launcher's side).

Only what the listing returns may be given to the launcher (`run --scenario`, `check --scenario`): a request names
one of them by its root-relative path, and it is looked up in a new listing. When that listing is made, the
directory and every directory above it (up to the root) must not be a symbolic link, and neither may the file, so a
link cannot take the name out of the directory. What is not prevented: a file replaced by a link between the listing
and the launcher's reading of it (whoever can write in the root can write the scenario itself as well).
"""

from __future__ import annotations

import os
import posixpath
import re
import stat
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from vehicle_sil_control.yaml_contract import (
    YamlContractError,
    YamlNode,
    check_format_version,
    parse_yaml,
)

from .dashboard import SUFFIX as DASHBOARD_SUFFIX
from .paths import MAX_DEPTH, SUFFIXES, ConfigFile, ConfigRoot, PathRejected
from .project import load_project
from .refusal import Refused

DIRECTORY = "scenarios"
MAX_SCENARIOS = 200  # files the listing returns
MAX_ENTRIES = 5000  # directory entries it looks at
MAX_NAME_CHARS = 255
TITLE_READ_BYTES = 16384  # how much of a file is read to find its `name:`
MAX_TITLE_CHARS = 120
_TITLE_LINE = re.compile(r"^name:[ \t]*(.*?)[ \t]*$", re.MULTILINE)


def scenario_title(file: Path) -> str | None:
    """The scenario's own `name:` (a top-level line near the start of the file), or None. A plain read of that
    one line, not a YAML parse: a file the listing cannot understand is still listed (the check says what is wrong)."""
    try:
        with open(file, "rb") as f:
            head = f.read(TITLE_READ_BYTES).decode("utf-8", errors="replace")
    except OSError:
        return None
    found = _TITLE_LINE.search(head)
    if found is None:
        return None
    text = found.group(1)
    if text[:1] in ("'", '"') and len(text) >= 2 and text.find(text[0], 1) > 0:
        text = text[1:text.find(text[0], 1)]
    else:
        text = re.split(r"[ \t]#", text, maxsplit=1)[0].strip()
    return text[:MAX_TITLE_CHARS] or None


def _config_parent(config: ConfigFile) -> str:
    """The root-relative parent directory of `config`, or '' when at the root."""
    return config.relative.rpartition("/")[0]


def directory_of(config: ConfigFile) -> str:
    """The root-relative name of a configuration's scenario directory: a/simulation.yaml -> a/scenarios."""
    parent = _config_parent(config)
    return f"{parent}/{DIRECTORY}" if parent else DIRECTORY


def _real_directory(root: ConfigRoot, relative: str) -> Path | None:
    """The directory when it exists and neither it nor a directory above it (under the root) is a link."""
    named = root.root if not relative else root.root / Path(*relative.split("/"))
    try:
        if named.resolve(strict=True) != named or not named.is_dir():
            return None
    except (OSError, RuntimeError, ValueError):
        return None
    return named


def _real_config_parent(root: ConfigRoot, config: ConfigFile) -> Path | None:
    """`config`'s parent directory under `root.root` when it and every ancestor under the root are real directories."""
    parent = _config_parent(config)
    if parent:
        try:
            root.parts(parent)
        except PathRejected:
            return None
    return _real_directory(root, parent)


def _configured_scenario_directories(root: ConfigRoot, config: ConfigFile) -> tuple[tuple[str, ...], bool]:
    project = load_project(root)
    if project is not None and project.scenarios is not None:
        return project.scenarios, True
    return (directory_of(config),), False


def scenario_directories(root: ConfigRoot, config: ConfigFile) -> tuple[tuple[str, ...], bool]:
    """(root-relative scenario directories, whether they came from `vehicle-sil.yaml`).

    When `vehicle-sil.yaml` specifies `paths.scenarios`, returns those validated directories in order;
    otherwise falls back to the sibling `scenarios/` directory next to `config`. Returns an empty tuple
    when `config`'s parent directory chain under `root.root` traverses a symbolic link or is not a real
    directory (matching legacy sibling `scenarios/` confinement).
    """
    directories, from_project = _configured_scenario_directories(root, config)
    if _real_config_parent(root, config) is None:
        return (), from_project
    return directories, from_project


def list_scenarios_detailed(
    root: ConfigRoot, config: ConfigFile, *, read_titles: bool = True,
) -> tuple[str, tuple[str, ...], bool, bool, list[dict], bool]:
    """(display directory, directories tuple, from_project, found, [{path, name, title, size}], truncated).

    Scans every configured scenario directory (or the sibling `scenarios/` directory when `vehicle-sil.yaml`
    has no `paths.scenarios`) while keeping total scanned entries (`MAX_ENTRIES`) and returned files
    (`MAX_SCENARIOS`) bounded across all directories. Requires `config`'s parent directory chain under
    `root.root` to be real directories with no symbolic links.
    """
    configured, from_project = _configured_scenario_directories(root, config)
    display = ", ".join(configured)
    if _real_config_parent(root, config) is None:
        return display, configured, from_project, False, [], False
    files: list[dict] = []
    any_found = False
    truncated = False
    seen = 0
    for relative in configured:
        directory = _real_directory(root, relative)
        if directory is None:
            continue
        any_found = True
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > MAX_ENTRIES or len(files) >= MAX_SCENARIOS:
                truncated = True
                break
            name = entry.name
            if name.startswith(".") or not name.lower().endswith(SUFFIXES) or len(name) > MAX_NAME_CHARS:
                continue
            try:
                name.encode("utf-8")
                info = entry.stat(follow_symlinks=False)
            except (OSError, UnicodeEncodeError):
                continue
            if not stat.S_ISREG(info.st_mode):  # a link, a directory, a device
                continue
            path = f"{relative}/{name}"
            try:
                root.parts(path)  # the same checks as any path from the screen (no ':', no '\\', length)
            except PathRejected:
                continue
            files.append({
                "path": path,
                "name": name,
                "title": scenario_title(Path(entry.path)) if read_titles else None,
                "size": info.st_size,
            })
        if truncated:
            break
    return display, configured, from_project, any_found, files, truncated


def list_scenarios(
    root: ConfigRoot, config: ConfigFile, *, read_titles: bool = True,
) -> tuple[str, bool, list[dict], bool]:
    """(the directory's root-relative name, whether it is there, [{path, name, title, size}], truncated). `name` is
    the file name; `title` is the `name:` the scenario file gives itself (None when it has none); `path` is
    root-relative, as a request gives it back."""
    display, _, _, found, files, truncated = list_scenarios_detailed(root, config, read_titles=read_titles)
    return display, found, files, truncated


def relative_to_config(config: ConfigFile, scenario: str, root: ConfigRoot | None = None) -> str:
    """A scenario of the listing (root-relative) as the request file writes it: from the directory of the
    configuration file, which is where the launcher reads a relative scenario of a request file from.

    When `root` is provided, verifies that `config`'s parent directory chain under `root.root` consists
    only of real directories (no symbolic links) and computes the relative path against that verified real
    parent so the launcher cannot traverse symlinks out of `--root` or into unlisted directories.
    """
    if root is not None:
        scenario = "/".join(root.parts(scenario))
        real_parent = _real_config_parent(root, config)
        if real_parent is None:
            raise PathRejected(
                "outside-root",
                f"{config.relative!r} has a symbolic link in its parent directory chain: cannot resolve a "
                "scenario path relative to it",
            )
        parent_rel = real_parent.relative_to(root.root).as_posix()
        return posixpath.relpath(scenario, parent_rel)
    parent = _config_parent(config)
    return posixpath.relpath(scenario, parent or ".")


def resolve_scenario(root: ConfigRoot, config: ConfigFile, wanted: object) -> str | None:
    """The scenario of the request: None for none (left out), else `wanted` when the listing of the
    configuration's scenario directory has it. Raises PathRejected with what to send instead."""
    if wanted is None:
        return None
    try:  # the shape: a non-empty root-relative path, no '..', not absolute, no NUL, not too long
        root.parts(wanted)
    except PathRejected as e:
        raise PathRejected(e.code, f"scenario must be a path as GET api/scenarios?file={config.relative} "
                                   f"lists it, or left out ({e})") from None
    relative, found, files, _ = list_scenarios(root, config, read_titles=False)
    if _real_config_parent(root, config) is None:
        raise PathRejected(
            "scenario-not-listed",
            f"{config.relative} is reached through a symbolic link directory: choose a configuration "
            "in a real directory under the root to run it with a scenario",
        )
    if any(f["path"] == wanted for f in files):
        return wanted
    if not found:
        raise PathRejected("scenario-not-listed", f"{config.relative} has no directory {relative} (or it is a "
                                                  "symbolic link): put the scenario files in a directory "
                                                  f"{relative} of its own, next to the configuration")
    raise PathRejected("scenario-not-listed", f"{wanted!r} is not a scenario of {config.relative}: choose one "
                                              f"that GET api/scenarios?file={config.relative} lists (the .yaml "
                                              f"and .yml files in {relative}, not links)")


# ---------------------------------------------------------------- POST /api/scenario save & validation

_MAX_TIME_MS = 1_000_000_000_000
_SCENARIO_TOP_KEYS = frozenset({
    "vehicle_sil_scenario", "name", "samples", "only", "params", "cases",
    "codecs", "inputs", "end_ms", "faults", "steps",
})
_STEP_ACTIONS = ("set", "ramp", "wave", "dither", "wait_until", "expect", "expect_can", "template")
_WAVE_SHAPES = ("sine", "triangle", "sawtooth", "square", "pulse", "noise", "chirp", "lag", "chatter", "points")
_OVERLAY_SHAPES = ("sine", "triangle", "sawtooth", "square", "noise")
_PARAM_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_PARAM_REF_RE = re.compile(r"^\$\{[A-Za-z_][A-Za-z0-9_]*\}$")
_SAFE_REL_PATH_RE = re.compile(
    r"^(?![A-Za-z]:)(?!/)(?!.*\\)(?!.*//)(?!.*/$)(?!(.*/)?\.\.(/|$))(?!(.*/)?\.$)[^\x00-\x1f\x7f]+$"
)


@dataclass(frozen=True)
class ScenarioMetadata:
    """Extracted structural identifiers used to synthesize a standalone C++ check harness."""

    case_names: tuple[str, ...] = ()
    variant_names: tuple[str, ...] = ()
    participant_names: tuple[str, ...] = ()
    can_networks: tuple[str, ...] = ()
    top_only: tuple[str, ...] = ()
    case_variants: tuple[tuple[str, tuple[str, ...]], ...] = ()


def resolve_scenario_save_target(
    root: ConfigRoot,
    relative: object,
    *,
    overwrite: bool,
) -> tuple[str, Path, Path | None]:
    """Confines `POST /api/scenario` strictly to `scenarios/<relative>.yaml` under `root`.

    Rejects `..`, `.`, absolute paths, drive letters, hidden segments, non-`.yaml` or
    `*.dashboard.yaml` suffixes, symlinked ancestor directories, and symlinked or non-regular
    leaf files (even when `overwrite=True`). Raises `Refused(409, "already-exists", ...)` when
    the target regular file already exists and `not overwrite`.
    """
    parts = root.parts(relative)
    name = "/".join(parts)
    if parts[0] != DIRECTORY or len(parts) < 2:
        raise PathRejected(
            "outside-root",
            f"{name!r} must be inside '{DIRECTORY}/' under the project root (e.g. '{DIRECTORY}/recorded.yaml')",
        )
    if len(parts) - 1 > MAX_DEPTH:
        raise PathRejected(
            "invalid-path",
            f"{name!r} is more than {MAX_DEPTH} directories below the root",
        )
    if any(p.startswith(".") or len(p) > MAX_NAME_CHARS for p in parts):
        raise PathRejected(
            "invalid-path",
            f"{name!r} has a hidden segment starting with '.' or a component longer than {MAX_NAME_CHARS} characters",
        )
    leaf_lower = parts[-1].lower()
    if not leaf_lower.endswith(".yaml") or leaf_lower.endswith(DASHBOARD_SUFFIX):
        raise PathRejected(
            "invalid-path",
            f"{name!r} must end with '.yaml' (not '{DASHBOARD_SUFFIX}' or another suffix)",
        )

    cur = root.root
    all_parents_exist = True
    for part in parts[:-1]:
        nxt = cur / part
        try:
            st = os.lstat(nxt)
        except FileNotFoundError:
            all_parents_exist = False
            break
        except OSError as exc:
            raise PathRejected("invalid-path", f"{name!r}: cannot inspect directory {part!r} ({exc})") from None
        if stat.S_ISLNK(st.st_mode):
            raise PathRejected(
                "outside-root",
                f"{name!r} traverses a symbolic link directory ({part!r}): scenario directories must be real directories",
            )
        if not stat.S_ISDIR(st.st_mode):
            raise PathRejected("invalid-path", f"{name!r}: {part!r} exists and is not a directory")
        cur = nxt

    if all_parents_exist:
        try:
            resolved_dir = cur.resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            raise PathRejected("outside-root", f"{name!r}: parent directory cannot be resolved under root") from None
        if resolved_dir != cur or not resolved_dir.is_relative_to(root.root):
            raise PathRejected(
                "outside-root",
                f"{name!r} traverses a symbolic link directory: scenario directories must stay inside {root.root}",
            )

    target = root.root.joinpath(*parts)
    if all_parents_exist:
        try:
            st_leaf = os.lstat(target)
        except FileNotFoundError:
            st_leaf = None
        except OSError as exc:
            raise PathRejected("invalid-path", f"{name!r}: cannot inspect target ({exc})") from None
        if st_leaf is not None:
            if stat.S_ISLNK(st_leaf.st_mode):
                raise PathRejected(
                    "outside-root",
                    f"{name!r} is a symbolic link: refusing to write through a symbolic link",
                )
            if not stat.S_ISREG(st_leaf.st_mode):
                raise PathRejected("invalid-path", f"{name!r} exists and is not a regular file")
            if not overwrite:
                raise Refused(
                    409,
                    "already-exists",
                    f"{name!r} already exists: pass overwrite: true to replace it, or choose another scenario file name",
                )
    return name, target, (cur if all_parents_exist else None)


def ensure_real_scenario_directory(root: ConfigRoot, parts: Sequence[str]) -> Path:
    """Creates missing real directories for `scenarios/...` step-by-step, rejecting symlinks."""
    cur = root.root
    for part in parts[:-1]:
        nxt = cur / part
        try:
            st = os.lstat(nxt)
        except FileNotFoundError:
            nxt.mkdir(exist_ok=True)
            st = os.lstat(nxt)
        if stat.S_ISLNK(st.st_mode):
            raise PathRejected(
                "outside-root",
                f"{'/'.join(parts)!r} traverses a symbolic link directory ({part!r})",
            )
        if not stat.S_ISDIR(st.st_mode):
            raise PathRejected("invalid-path", f"{'/'.join(parts)!r}: {part!r} is not a directory")
        cur = nxt
    resolved = cur.resolve(strict=True)
    if resolved != cur or not resolved.is_relative_to(root.root):
        raise PathRejected("outside-root", f"{'/'.join(parts)!r} leads outside {root.root}")
    return cur


def _scenario_error(relative: str, code: str, message: str, *, line: int | None = None) -> Refused:
    return Refused(
        422,
        "invalid-scenario",
        f"{relative}: {message}",
        {
            "findings": [
                {
                    "severity": "error",
                    "code": code,
                    "file": relative,
                    "line": line,
                    "participant": None,
                    "network": None,
                    "message": message,
                }
            ]
        },
    )


def _is_param_ref(node: YamlNode) -> bool:
    return node.kind == "string" and _PARAM_REF_RE.fullmatch(node.value) is not None


def _is_number_or_param(node: YamlNode, *, min_val: float | None = None, max_val: float | None = None,
                        exclusive_min: float | None = None) -> bool:
    if _is_param_ref(node):
        return True
    if node.kind not in ("int", "real"):
        return False
    val = float(node.value)
    if min_val is not None and val < min_val:
        return False
    if exclusive_min is not None and val <= exclusive_min:
        return False
    if max_val is not None and val > max_val:
        return False
    return True


def _is_int_or_param(node: YamlNode, *, min_val: int = 0, max_val: int = _MAX_TIME_MS) -> bool:
    if _is_param_ref(node):
        return True
    return node.kind == "int" and min_val <= int(node.value) <= max_val


def _is_value_node(node: YamlNode) -> bool:
    return node.kind in ("int", "real", "bool", "string")


def _has_no_ctrl(s: str) -> bool:
    return all(ord(c) >= 0x20 and ord(c) != 0x7F for c in s)


def _record_variable_participant(
    relative: str,
    var_name: str,
    line: int,
    participants: list[str],
) -> None:
    dot = var_name.find(".")
    if dot <= 0 or dot == len(var_name) - 1:
        raise _scenario_error(
            relative,
            "scenario-variable",
            f"{var_name!r} is not a variable: write <participant>.<variable>",
            line=line,
        )
    pname = var_name[:dot]
    if pname not in participants:
        participants.append(pname)


def _validate_overlay_node(relative: str, node: YamlNode) -> None:
    if node.kind != "mapping" or len(node.value) != 1:
        raise _scenario_error(
            relative, "value", "dither overlay must be a mapping with one shape (sine, triangle, sawtooth, square, or noise)",
            line=node.line,
        )
    shape_name, shape_node = next(iter(node.value.items()))
    if shape_name not in _OVERLAY_SHAPES or shape_node.kind != "mapping":
        raise _scenario_error(
            relative, "unknown-key", f"unsupported dither shape {shape_name!r}", line=shape_node.line,
        )
    _validate_wave_shape_inner(relative, shape_name, shape_node, is_overlay=True)


def _validate_wave_shape_inner(relative: str, shape_name: str, shape_node: YamlNode, *, is_overlay: bool) -> None:
    m: dict[str, YamlNode] = shape_node.value
    if shape_name in ("sine", "triangle", "sawtooth"):
        allowed = {"amplitude", "period_ms", "frequency_hz", "phase_deg"} | ({"falling"} if shape_name == "sawtooth" else set())
        extra = set(m) - allowed
        if extra:
            raise _scenario_error(relative, "unknown-key", f"unknown key {sorted(extra)[0]!r} in {shape_name}", line=shape_node.line)
        if "amplitude" not in m or not _is_number_or_param(m["amplitude"], min_val=0):
            raise _scenario_error(relative, "missing-key", f"{shape_name} requires amplitude >= 0", line=shape_node.line)
        if ("period_ms" in m) == ("frequency_hz" in m):
            raise _scenario_error(relative, "value", f"{shape_name} requires either period_ms or frequency_hz (not both)", line=shape_node.line)
        if "period_ms" in m and not _is_int_or_param(m["period_ms"], min_val=1):
            raise _scenario_error(relative, "value", f"{shape_name}.period_ms must be a positive integer", line=m["period_ms"].line)
        if "frequency_hz" in m and not _is_number_or_param(m["frequency_hz"], exclusive_min=0, max_val=1_000_000_000):
            raise _scenario_error(relative, "value", f"{shape_name}.frequency_hz must be > 0", line=m["frequency_hz"].line)
    elif shape_name == "square":
        allowed = {"low", "high", "amplitude", "period_ms", "frequency_hz", "duty", "phase_deg"}
        extra = set(m) - allowed
        if extra:
            raise _scenario_error(relative, "unknown-key", f"unknown key {sorted(extra)[0]!r} in square", line=shape_node.line)
        if is_overlay and ("amplitude" not in m or "low" in m or "high" in m):
            raise _scenario_error(relative, "value", "dither square requires amplitude and forbids low/high", line=shape_node.line)
        if ("low" in m) != ("high" in m) or (("low" in m) and ("amplitude" in m)):
            raise _scenario_error(relative, "value", "square takes low+high or amplitude (not both)", line=shape_node.line)
        if ("period_ms" in m) == ("frequency_hz" in m):
            raise _scenario_error(relative, "value", "square requires either period_ms or frequency_hz (not both)", line=shape_node.line)
    elif shape_name == "pulse":
        extra = set(m) - {"value", "width_ms"}
        if extra or "width_ms" not in m or not _is_int_or_param(m["width_ms"], min_val=1):
            raise _scenario_error(relative, "value", "pulse requires positive integer width_ms and optional value", line=shape_node.line)
    elif shape_name == "noise":
        extra = set(m) - {"amplitude", "hold_ms", "seed", "distribution"}
        if extra or not {"amplitude", "hold_ms", "seed"} <= set(m):
            raise _scenario_error(relative, "missing-key", "noise requires amplitude, hold_ms, and seed", line=shape_node.line)
        if not _is_number_or_param(m["amplitude"], min_val=0) or not _is_int_or_param(m["hold_ms"], min_val=1) or not _is_int_or_param(m["seed"], min_val=0, max_val=(1 << 63) - 1):
            raise _scenario_error(relative, "value", "invalid noise parameter type or range", line=shape_node.line)
    elif shape_name == "chirp":
        extra = set(m) - {"amplitude", "from_hz", "to_hz", "sweep"}
        if extra or not {"amplitude", "from_hz", "to_hz"} <= set(m):
            raise _scenario_error(relative, "missing-key", "chirp requires amplitude, from_hz, and to_hz", line=shape_node.line)
    elif shape_name == "lag":
        extra = set(m) - {"to", "tau_ms", "from", "settle"}
        if extra or not {"to", "tau_ms"} <= set(m) or not _is_number_or_param(m["to"]) or not _is_int_or_param(m["tau_ms"], min_val=1):
            raise _scenario_error(relative, "missing-key", "lag requires numeric to and positive integer tau_ms", line=shape_node.line)
    elif shape_name == "chatter":
        extra = set(m) - {"to", "interval_ms", "bounces", "seed", "from"}
        if extra or not {"to", "interval_ms"} <= set(m) or not _is_value_node(m["to"]) or not _is_int_or_param(m["interval_ms"], min_val=1):
            raise _scenario_error(relative, "missing-key", "chatter requires to and positive integer interval_ms", line=shape_node.line)


def _validate_wave_node(relative: str, node: YamlNode) -> None:
    if node.kind != "mapping":
        raise _scenario_error(relative, "value", "wave entry must be a mapping", line=node.line)
    m: dict[str, YamlNode] = node.value
    extra = set(m) - (set(_WAVE_SHAPES) | {"around", "for_ms", "interpolate"})
    if extra:
        raise _scenario_error(relative, "unknown-key", f"unknown key {sorted(extra)[0]!r} in wave", line=node.line)
    present_shapes = [s for s in _WAVE_SHAPES if s in m]
    if len(present_shapes) != 1:
        raise _scenario_error(relative, "value", "wave entry must specify exactly one wave shape", line=node.line)
    shape = present_shapes[0]
    snode = m[shape]
    if shape in ("sine", "triangle", "sawtooth", "square", "noise", "chirp", "lag"):
        if "for_ms" not in m or not _is_int_or_param(m["for_ms"], min_val=1):
            raise _scenario_error(relative, "missing-key", f"wave {shape} requires positive integer for_ms", line=node.line)
    elif shape in ("pulse", "points"):
        if "for_ms" in m:
            raise _scenario_error(relative, "value", f"wave {shape} cannot specify for_ms", line=m["for_ms"].line)
    elif shape == "chatter":
        has_for = "for_ms" in m
        has_bounces = snode.kind == "mapping" and "bounces" in snode.value
        if has_for == has_bounces:
            raise _scenario_error(relative, "value", "wave chatter requires either for_ms or chatter.bounces (not both)", line=node.line)
    if shape in ("pulse", "points", "lag", "chatter") and "around" in m:
        raise _scenario_error(relative, "value", f"wave {shape} cannot specify around", line=m["around"].line)
    if "interpolate" in m and shape != "points":
        raise _scenario_error(relative, "value", "interpolate is only allowed with points", line=m["interpolate"].line)
    if shape == "points":
        if snode.kind == "sequence":
            if not snode.value:
                raise _scenario_error(relative, "value", "points list must not be empty", line=snode.line)
            for pt in snode.value:
                if pt.kind != "sequence" or len(pt.value) != 2 or not _is_int_or_param(pt.value[0], min_val=0) or not _is_value_node(pt.value[1]):
                    raise _scenario_error(relative, "value", "each point must be [time_ms, value]", line=pt.line)
        elif snode.kind == "mapping":
            pm = snode.value
            if set(pm) - {"file", "value", "time", "time_unit"} or not {"file", "value"} <= set(pm):
                raise _scenario_error(relative, "value", "points file mapping requires file and value", line=snode.line)
            if pm["file"].kind != "string" or not _SAFE_REL_PATH_RE.fullmatch(pm["file"].value) or pm["value"].kind != "string" or not pm["value"].value:
                raise _scenario_error(relative, "value", "invalid points.file or points.value", line=snode.line)
        else:
            raise _scenario_error(relative, "value", "points must be a list of [ms, value] pairs or a {file, value} mapping", line=snode.line)
    else:
        if snode.kind != "mapping":
            raise _scenario_error(relative, "value", f"wave {shape} must be a mapping", line=snode.line)
        _validate_wave_shape_inner(relative, shape, snode, is_overlay=False)


def _validate_conditions_node(
    relative: str,
    node: YamlNode,
    participants: list[str],
) -> None:
    if node.kind != "mapping" or not node.value:
        raise _scenario_error(relative, "value", "conditions must be a non-empty mapping of <participant>.<variable>", line=node.line)
    assert node.keys is not None
    for var_name, cond_node in node.value.items():
        _record_variable_participant(relative, var_name, node.keys[var_name].line, participants)
        if _is_value_node(cond_node):
            continue
        if cond_node.kind != "mapping" or not cond_node.value:
            raise _scenario_error(relative, "value", f"invalid condition for {var_name!r}", line=cond_node.line)
        cm: dict[str, YamlNode] = cond_node.value
        if set(cm) == {"variable"}:
            vref = cm["variable"]
            if vref.kind != "string" or "${" in vref.value:
                raise _scenario_error(relative, "value", f"invalid variable reference in {var_name!r}", line=vref.line)
            _record_variable_participant(relative, vref.value, vref.line, participants)
            continue
        extra = set(cm) - {"eq", "ne", "ge", "le", "gt", "lt", "near", "tolerance"}
        if extra:
            raise _scenario_error(relative, "unknown-key", f"unknown comparison operator {sorted(extra)[0]!r}", line=cond_node.line)
        if ("near" in cm) != ("tolerance" in cm):
            raise _scenario_error(relative, "missing-key", "near and tolerance must be specified together", line=cond_node.line)
        for op_name, op_val in cm.items():
            if op_name == "tolerance":
                if not _is_number_or_param(op_val, min_val=0):
                    raise _scenario_error(relative, "value", "tolerance must be >= 0", line=op_val.line)
            elif op_val.kind == "mapping":
                if set(op_val.value) != {"variable"} or op_val.value["variable"].kind != "string" or "${" in op_val.value["variable"].value:
                    raise _scenario_error(relative, "value", f"invalid comparison target on {op_name!r}", line=op_val.line)
                _record_variable_participant(relative, op_val.value["variable"].value, op_val.line, participants)
            elif not _is_value_node(op_val):
                raise _scenario_error(relative, "value", f"invalid comparison value on {op_name!r}", line=op_val.line)


def validate_scenario_yaml_contract(relative: str, text: str) -> ScenarioMetadata:
    """Validates YAML 1.2 Core grammar and format-2 scenario structure before invoking the launcher."""
    try:
        doc = parse_yaml(text, source=relative, max_depth=32, max_nodes=100_000)
    except YamlContractError as exc:
        raise _scenario_error(relative, exc.code, exc.message, line=exc.line) from None

    if doc.kind != "mapping":
        raise _scenario_error(relative, "yaml-type", f"expected a YAML mapping at document root, found {doc.kind}", line=doc.line)
    root_map: dict[str, YamlNode] = doc.value
    if "vehicle_sil_scenario_template" in root_map:
        raise _scenario_error(
            relative,
            "not-a-scenario",
            "this file is a scenario template (vehicle_sil_scenario_template), not a runnable scenario",
            line=root_map["vehicle_sil_scenario_template"].line,
        )
    try:
        check_format_version(doc, "vehicle_sil_scenario", 2, legacy_versions=(1,), source=relative)
    except YamlContractError as exc:
        raise _scenario_error(relative, exc.code, exc.message, line=exc.line) from None

    extra_top = set(root_map) - _SCENARIO_TOP_KEYS
    if extra_top:
        bad_k = sorted(extra_top)[0]
        assert doc.keys is not None
        raise _scenario_error(relative, "unknown-key", f"unknown top-level key {bad_k!r}", line=doc.keys[bad_k].line)

    if "steps" not in root_map or root_map["steps"].kind != "sequence" or not root_map["steps"].value:
        line = root_map["steps"].line if "steps" in root_map else doc.line
        raise _scenario_error(relative, "missing-key", "steps must be a non-empty list of scenario steps", line=line)

    if "name" in root_map and root_map["name"].kind != "string":
        raise _scenario_error(relative, "value", "name must be a string", line=root_map["name"].line)
    if "samples" in root_map and (root_map["samples"].kind != "string" or root_map["samples"].value not in ("every_step", "as_sent")):
        raise _scenario_error(relative, "value", "samples must be 'every_step' or 'as_sent'", line=root_map["samples"].line)
    if "end_ms" in root_map and (root_map["end_ms"].kind != "int" or not (0 <= int(root_map["end_ms"].value) <= _MAX_TIME_MS)):
        raise _scenario_error(relative, "value", f"end_ms must be an integer in 0..{_MAX_TIME_MS}", line=root_map["end_ms"].line)

    variants: list[str] = []
    cases: list[str] = []
    top_only: tuple[str, ...] = ()
    case_variants: list[tuple[str, tuple[str, ...]]] = []
    participants: list[str] = []
    can_networks: list[str] = []

    def _check_only(onode: YamlNode) -> tuple[str, ...]:
        if onode.kind != "sequence" or not onode.value:
            raise _scenario_error(relative, "value", "only must be a non-empty list of variant names", line=onode.line)
        local_only: list[str] = []
        for item in onode.value:
            if item.kind != "string" or not item.value:
                raise _scenario_error(relative, "value", "only items must be non-empty strings", line=item.line)
            if item.value not in variants:
                variants.append(item.value)
            if item.value not in local_only:
                local_only.append(item.value)
        return tuple(local_only)

    def _check_params(pnode: YamlNode) -> None:
        if pnode.kind != "mapping":
            raise _scenario_error(relative, "value", "params must be a mapping", line=pnode.line)
        assert pnode.keys is not None
        for pk, pv in pnode.value.items():
            if _PARAM_NAME_RE.fullmatch(pk) is None:
                raise _scenario_error(relative, "scenario-param", f"invalid parameter name {pk!r}", line=pnode.keys[pk].line)
            if not _is_value_node(pv) or (pv.kind == "string" and "${" in pv.value):
                raise _scenario_error(relative, "scenario-param", f"invalid default value for parameter {pk!r}", line=pv.line)

    if "only" in root_map:
        top_only = _check_only(root_map["only"])
    if "params" in root_map:
        _check_params(root_map["params"])
    if "cases" in root_map:
        cnode = root_map["cases"]
        if cnode.kind != "mapping" or not cnode.value:
            raise _scenario_error(relative, "value", "cases must be a non-empty mapping", line=cnode.line)
        assert cnode.keys is not None
        for cname, cbody in cnode.value.items():
            if not cname or cname.startswith("--") or not _has_no_ctrl(cname):
                raise _scenario_error(relative, "value", f"invalid case name {cname!r}", line=cnode.keys[cname].line)
            if cbody.kind != "mapping" or (set(cbody.value) - {"params", "only"}):
                raise _scenario_error(relative, "value", f"case {cname!r} must be a mapping with optional params and only", line=cbody.line)
            if "params" in cbody.value:
                _check_params(cbody.value["params"])
            c_only = _check_only(cbody.value["only"]) if "only" in cbody.value else ()
            cases.append(cname)
            case_variants.append((cname, c_only))

    if "codecs" in root_map:
        cdnode = root_map["codecs"]
        if cdnode.kind != "sequence":
            raise _scenario_error(relative, "value", "codecs must be a list", line=cdnode.line)
        for item in cdnode.value:
            if item.kind != "mapping" or not {"network", "file"} <= set(item.value) or (set(item.value) - {"network", "file", "dbc_mode"}):
                raise _scenario_error(relative, "value", "each codec entry requires network and file", line=item.line)
            net_n, file_n = item.value["network"], item.value["file"]
            if net_n.kind != "string" or not net_n.value or file_n.kind != "string" or not _SAFE_REL_PATH_RE.fullmatch(file_n.value):
                raise _scenario_error(relative, "value", "invalid codec network or file path", line=item.line)
            if "dbc_mode" in item.value and (item.value["dbc_mode"].kind != "string" or item.value["dbc_mode"].value not in ("auto", "raw", "j1939")):
                raise _scenario_error(relative, "value", "dbc_mode must be 'auto', 'raw', or 'j1939'", line=item.value["dbc_mode"].line)
            if net_n.value not in can_networks:
                can_networks.append(net_n.value)

    if "inputs" in root_map:
        inode = root_map["inputs"]
        if inode.kind != "mapping":
            raise _scenario_error(relative, "value", "inputs must be a mapping", line=inode.line)
        assert inode.keys is not None
        for vname, ibody in inode.value.items():
            _record_variable_participant(relative, vname, inode.keys[vname].line, participants)
            if ibody.kind != "mapping" or "dither" not in ibody.value or (set(ibody.value) - {"dither", "undersampled"}):
                raise _scenario_error(relative, "value", f"inputs[{vname!r}] requires dither", line=ibody.line)
            if "undersampled" in ibody.value and (ibody.value["undersampled"].kind != "string" or ibody.value["undersampled"].value != "ok"):
                raise _scenario_error(relative, "value", "undersampled must be 'ok'", line=ibody.value["undersampled"].line)
            _validate_overlay_node(relative, ibody.value["dither"])

    if "faults" in root_map:
        fnode = root_map["faults"]
        if fnode.kind != "sequence":
            raise _scenario_error(relative, "value", "faults must be a list", line=fnode.line)
        for item in fnode.value:
            req_f = {"network", "participant", "direction", "from_ms", "until_ms"}
            if item.kind != "mapping" or not (req_f <= set(item.value)) or (set(item.value) - (req_f | {"controller"})):
                raise _scenario_error(relative, "value", "each fault requires network, participant, direction, from_ms, and until_ms", line=item.line)
            fm = item.value
            if fm["network"].kind != "string" or not fm["network"].value or not _has_no_ctrl(fm["network"].value):
                raise _scenario_error(relative, "value", "invalid fault network", line=fm["network"].line)
            if fm["participant"].kind != "string" or not fm["participant"].value or not _has_no_ctrl(fm["participant"].value):
                raise _scenario_error(relative, "value", "invalid fault participant", line=fm["participant"].line)
            if "controller" in fm and (fm["controller"].kind != "string" or not fm["controller"].value or not _has_no_ctrl(fm["controller"].value)):
                raise _scenario_error(relative, "value", "invalid fault controller", line=fm["controller"].line)
            if fm["direction"].kind != "string" or fm["direction"].value not in ("tx", "rx", "both"):
                raise _scenario_error(relative, "value", "fault direction must be 'tx', 'rx', or 'both'", line=fm["direction"].line)
            if fm["from_ms"].kind != "int" or fm["until_ms"].kind != "int":
                raise _scenario_error(relative, "fault-interval", "fault from_ms and until_ms must be integers", line=item.line)
            from_v, until_v = int(fm["from_ms"].value), int(fm["until_ms"].value)
            if from_v < 0 or until_v > _MAX_TIME_MS or until_v <= from_v:
                raise _scenario_error(relative, "fault-interval", "fault interval must satisfy 0 <= from_ms < until_ms", line=item.line)
            if fm["network"].value not in can_networks:
                can_networks.append(fm["network"].value)
            if fm["participant"].value not in participants:
                participants.append(fm["participant"].value)

    for step in root_map["steps"].value:
        if step.kind != "mapping":
            raise _scenario_error(relative, "value", "each step must be a YAML mapping", line=step.line)
        sm: dict[str, YamlNode] = step.value
        if "at_ms" in sm and "after_ms" in sm:
            raise _scenario_error(relative, "scenario-time", "a step cannot specify both at_ms and after_ms", line=step.line)
        for tk in ("at_ms", "after_ms"):
            if tk in sm and not _is_int_or_param(sm[tk], min_val=0):
                raise _scenario_error(relative, "scenario-time", f"{tk} must be a non-negative integer or ${{param}}", line=sm[tk].line)
        if "name" in sm and (sm["name"].kind != "string" or not sm["name"].value.strip() or not _has_no_ctrl(sm["name"].value)):
            raise _scenario_error(relative, "value", "step name must be a non-empty single-line string", line=sm["name"].line)

        actions = [a for a in _STEP_ACTIONS if a in sm]
        if len(actions) == 2 and actions[0] in ("ramp", "wave") and actions[1] == "expect":
            action = actions[0]
        elif len(actions) == 1:
            action = actions[0]
        else:
            raise _scenario_error(relative, "value", "each step must specify exactly one action", line=step.line)

        base_keys = {"name", "at_ms", "after_ms", action}
        if action == "set":
            if set(sm) - base_keys:
                raise _scenario_error(relative, "unknown-key", f"unknown key in set step: {sorted(set(sm) - base_keys)[0]!r}", line=step.line)
            body = sm["set"]
            if body.kind != "mapping" or not body.value:
                raise _scenario_error(relative, "value", "set must be a non-empty mapping", line=body.line)
            assert body.keys is not None
            for vk, vv in body.value.items():
                _record_variable_participant(relative, vk, body.keys[vk].line, participants)
                if not _is_value_node(vv):
                    raise _scenario_error(relative, "value", f"set value for {vk!r} must be a scalar", line=vv.line)
        elif action == "ramp":
            if set(sm) - (base_keys | {"expect"}):
                raise _scenario_error(relative, "unknown-key", f"unknown key in ramp step: {sorted(set(sm) - (base_keys | {'expect'}))[0]!r}", line=step.line)
            body = sm["ramp"]
            if body.kind != "mapping" or not body.value:
                raise _scenario_error(relative, "value", "ramp must be a non-empty mapping", line=body.line)
            assert body.keys is not None
            for vk, rv in body.value.items():
                _record_variable_participant(relative, vk, body.keys[vk].line, participants)
                if rv.kind != "mapping" or not ({"to", "over_ms"} <= set(rv.value)) or (set(rv.value) - {"to", "over_ms", "from"}):
                    raise _scenario_error(relative, "missing-key", f"ramp[{vk!r}] requires to and over_ms", line=rv.line)
                if not _is_number_or_param(rv.value["to"]) or not _is_int_or_param(rv.value["over_ms"], min_val=1):
                    raise _scenario_error(relative, "value", f"ramp[{vk!r}] requires numeric to and positive integer over_ms", line=rv.line)
                if "from" in rv.value and not _is_number_or_param(rv.value["from"]):
                    raise _scenario_error(relative, "value", f"ramp[{vk!r}].from must be numeric", line=rv.value["from"].line)
            if "expect" in sm:
                _validate_conditions_node(relative, sm["expect"], participants)
        elif action == "wave":
            if set(sm) - (base_keys | {"expect", "undersampled"}):
                raise _scenario_error(relative, "unknown-key", f"unknown key in wave step: {sorted(set(sm) - (base_keys | {'expect', 'undersampled'}))[0]!r}", line=step.line)
            if "undersampled" in sm and (sm["undersampled"].kind != "string" or sm["undersampled"].value != "ok"):
                raise _scenario_error(relative, "value", "undersampled must be 'ok'", line=sm["undersampled"].line)
            body = sm["wave"]
            if body.kind != "mapping" or not body.value:
                raise _scenario_error(relative, "value", "wave must be a non-empty mapping", line=body.line)
            assert body.keys is not None
            for vk, wv in body.value.items():
                _record_variable_participant(relative, vk, body.keys[vk].line, participants)
                _validate_wave_node(relative, wv)
            if "expect" in sm:
                _validate_conditions_node(relative, sm["expect"], participants)
        elif action == "dither":
            if set(sm) - (base_keys | {"undersampled"}):
                raise _scenario_error(relative, "unknown-key", f"unknown key in dither step: {sorted(set(sm) - (base_keys | {'undersampled'}))[0]!r}", line=step.line)
            if "undersampled" in sm and (sm["undersampled"].kind != "string" or sm["undersampled"].value != "ok"):
                raise _scenario_error(relative, "value", "undersampled must be 'ok'", line=sm["undersampled"].line)
            body = sm["dither"]
            if body.kind != "mapping" or not body.value:
                raise _scenario_error(relative, "value", "dither must be a non-empty mapping", line=body.line)
            assert body.keys is not None
            for vk, dv in body.value.items():
                _record_variable_participant(relative, vk, body.keys[vk].line, participants)
                if dv.kind == "string" and dv.value == "none":
                    continue
                _validate_overlay_node(relative, dv)
        elif action == "wait_until":
            if set(sm) - (base_keys | {"timeout_ms"}) or "timeout_ms" not in sm or not _is_int_or_param(sm["timeout_ms"], min_val=1):
                raise _scenario_error(relative, "missing-key", "wait_until step requires positive integer timeout_ms", line=step.line)
            _validate_conditions_node(relative, sm["wait_until"], participants)
        elif action == "expect":
            if set(sm) - (base_keys | {"within_ms", "hold_for_ms"}):
                raise _scenario_error(relative, "unknown-key", f"unknown key in expect step: {sorted(set(sm) - (base_keys | {'within_ms', 'hold_for_ms'}))[0]!r}", line=step.line)
            if "within_ms" in sm and "hold_for_ms" in sm:
                raise _scenario_error(relative, "value", "expect step cannot specify both within_ms and hold_for_ms", line=step.line)
            for dk in ("within_ms", "hold_for_ms"):
                if dk in sm and not _is_int_or_param(sm[dk], min_val=1):
                    raise _scenario_error(relative, "value", f"{dk} must be a positive integer", line=sm[dk].line)
            _validate_conditions_node(relative, sm["expect"], participants)
        elif action == "expect_can":
            if set(sm) - (base_keys | {"within_ms"}) or "within_ms" not in sm or not _is_int_or_param(sm["within_ms"], min_val=1):
                raise _scenario_error(relative, "missing-key", "expect_can step requires positive integer within_ms", line=step.line)
            ec = sm["expect_can"]
            if ec.kind != "mapping" or not ({"network", "match"} <= set(ec.value)) or (set(ec.value) - {"network", "j1939", "raw", "match", "expect"}):
                raise _scenario_error(relative, "value", "expect_can requires network, match, and either j1939 or raw", line=ec.line)
            em = ec.value
            if em["network"].kind != "string" or not em["network"].value:
                raise _scenario_error(relative, "value", "expect_can.network must be a non-empty string", line=em["network"].line)
            if "${" not in em["network"].value and em["network"].value not in can_networks:
                can_networks.append(em["network"].value)
            if not (_is_param_ref(em["match"]) or (em["match"].kind == "string" and em["match"].value in ("first", "any"))):
                raise _scenario_error(relative, "value", "expect_can.match must be 'first' or 'any'", line=em["match"].line)
            if ("j1939" in em) == ("raw" in em):
                raise _scenario_error(relative, "value", "expect_can requires either j1939 or raw (not both)", line=ec.line)
            if "j1939" in em:
                jm = em["j1939"]
                if jm.kind != "mapping" or not ({"message", "pgn"} & set(jm.value)) or (set(jm.value) - {"message", "pgn", "sa", "da"}):
                    raise _scenario_error(relative, "value", "expect_can.j1939 requires message and/or pgn", line=jm.line)
                if "expect" in em and "message" not in jm.value:
                    raise _scenario_error(relative, "missing-key", "expect_can.expect requires j1939.message", line=jm.line)
            else:
                rm = em["raw"]
                if rm.kind != "mapping" or not ({"message", "id"} & set(rm.value)) or (set(rm.value) - {"message", "id", "extended"}):
                    raise _scenario_error(relative, "value", "expect_can.raw requires message and/or id", line=rm.line)
                if "expect" in em and "message" not in rm.value:
                    raise _scenario_error(relative, "missing-key", "expect_can.expect requires raw.message", line=rm.line)
                if "id" in rm.value and "extended" in rm.value and rm.value["id"].kind == "int" and rm.value["extended"].kind == "bool":
                    if not rm.value["extended"].value and int(rm.value["id"].value) >= 2048:
                        raise _scenario_error(relative, "scenario-can-target", "11-bit standard CAN ID must be < 2048 (0x800)", line=rm.value["id"].line)
        elif action == "template":
            if set(sm) - (base_keys | {"params"}):
                raise _scenario_error(relative, "unknown-key", f"unknown key in template step: {sorted(set(sm) - (base_keys | {'params'}))[0]!r}", line=step.line)
            tn = sm["template"]
            if tn.kind != "string" or "${" in tn.value or not _SAFE_REL_PATH_RE.fullmatch(tn.value):
                raise _scenario_error(relative, "value", "template must be a safe relative path without '..' or '${...}'", line=tn.line)
            if "params" in sm:
                tp = sm["params"]
                if tp.kind != "mapping":
                    raise _scenario_error(relative, "value", "template params must be a mapping", line=tp.line)
                assert tp.keys is not None
                for pk, pv in tp.value.items():
                    if _PARAM_NAME_RE.fullmatch(pk) is None or not _is_value_node(pv):
                        raise _scenario_error(relative, "scenario-param", f"invalid template argument {pk!r}", line=tp.keys[pk].line)

    return ScenarioMetadata(
        case_names=tuple(cases),
        variant_names=tuple(variants),
        participant_names=tuple(participants),
        can_networks=tuple(can_networks),
        top_only=top_only,
        case_variants=tuple(case_variants),
    )


def scenario_check_targets(meta: ScenarioMetadata, default_variant: str) -> tuple[tuple[str | None, str], ...]:
    """Returns `(case_name, compatible_variant)` pairs for standalone C++ scenario checks."""
    if meta.case_variants:
        out: list[tuple[str | None, str]] = []
        for cname, c_only in meta.case_variants:
            if c_only and meta.top_only:
                chosen = next((v for v in c_only if v in meta.top_only), c_only[0])
            elif c_only:
                chosen = c_only[0]
            elif meta.top_only:
                chosen = meta.top_only[0]
            else:
                chosen = default_variant
            out.append((cname, chosen))
        return tuple(out)
    base_v = meta.top_only[0] if meta.top_only else default_variant
    if meta.case_names:
        return tuple((cname, base_v) for cname in meta.case_names)
    return ((None, base_v),)


def build_standalone_scenario_check_sim(meta: ScenarioMetadata) -> tuple[str, str]:
    """Synthesizes a minimal format-3 simulation YAML so C++ `vehicle_sil_launch check` validates the scenario."""
    import json as _json

    check_variant = meta.top_only[0] if meta.top_only else (meta.variant_names[0] if meta.variant_names else "__check__")
    other_variant = "__other__" if check_variant != "__other__" else "__other2__"
    all_variants: list[str] = [check_variant, other_variant]
    for v in meta.variant_names:
        if v not in all_variants:
            all_variants.append(v)

    lines = ["vehicle_sil_simulation: 3", "variants:"]
    for v in all_variants:
        if meta.participant_names:
            lines.append(f"  {_json.dumps(v)}:")
            lines.append("    participants:")
            for p in meta.participant_names:
                lines.append(f"      {_json.dumps(p)}:")
                lines.append("        enabled: false")
        else:
            lines.append(f"  {_json.dumps(v)}: {{}}")

    nets = list(meta.can_networks) if meta.can_networks else ["__ScenarioCheckBus__"]
    lines.append("networks:")
    for net in nets:
        lines.append(f"  - name: {_json.dumps(net)}")
        lines.append("    kind: can")

    dummy_name = "__ScenarioCheck__"
    while dummy_name in meta.participant_names:
        dummy_name += "_"
    lines.append("participants:")
    for p in meta.participant_names:
        lines.append(f"  - name: {_json.dumps(p)}")
        lines.append('    command: ["dummy"]')
        lines.append("    describe: false")
    lines.append(f"  - name: {_json.dumps(dummy_name)}")
    lines.append('    command: ["dummy"]')
    lines.append("    manual: true")
    lines.append("    describe: false")
    return "\n".join(lines) + "\n", check_variant


def filter_standalone_scenario_findings(check_doc: dict[str, Any], scenario_rel: str) -> list[dict[str, Any]]:
    """Extracts C++ scenario error findings while ignoring synthetic-simulation catalog absence messages."""
    raw = check_doc.get("findings")
    if not isinstance(raw, list):
        return []
    errors: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict) or item.get("severity") != "error":
            continue
        code = str(item.get("code") or "")
        msg = str(item.get("message") or "")
        if code == "scenario-can-message" and "no codec messages are registered on this network" in msg:
            continue
        if code == "scenario-can-network" and "the configuration declares no CAN networks" in msg:
            continue
        if code == "fault-tool-missing":
            continue
        errors.append({
            "severity": "error",
            "code": code or "invalid-scenario",
            "file": scenario_rel if item.get("file") in (None, "", "the scenario check") else item.get("file"),
            "line": item.get("line"),
            "participant": item.get("participant"),
            "network": item.get("network"),
            "message": msg,
        })
    return errors
