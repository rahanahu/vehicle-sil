"""Optional project-level path configuration (`vehicle-sil.yaml` at `--root`).

Format version 2 (`vehicle_sil_project: 2`):

    vehicle_sil_project: 2
    simulation: configs/bench/simulation.yaml        # optional default simulation config
    paths:
      scenarios:                                     # optional: string or list of root-relative directories
        - scenarios/common
        - configs/bench/scenarios
      dashboard: dashboards/bench.dashboard.yaml     # optional: root-relative dashboard YAML file
      recordings: recordings                         # optional: root-relative recordings directory

Reading follows the shared vehicle-sil YAML 1.2 Core input contract and defensive bounds:
- `vehicle-sil.yaml` is optional: when absent, `load_project()` returns `None` and legacy resolution applies.
- Bounded size (`MAX_FILE_BYTES`), UTF-8 without NUL, pure YAML 1.2 Core contract parser, no anchors/aliases,
  no explicit tags, bounded nesting (`MAX_DEPTH`), bounded nodes (`MAX_NODES`), bounded scalar length
  (`MAX_TEXT`), single YAML document, no duplicate keys, and no unknown keys.
- Every path must stay strictly under `ConfigRoot.root`: no `..`, `.`, empty segments, backslashes,
  leading `/`, drive letters or `:`, hidden `.`-prefixed parts, or symlinks escaping the root.
  For directory paths (`paths.scenarios` and `paths.recordings`), symbolic links anywhere in the directory
  chain under the root are rejected as well.
"""

from __future__ import annotations

import os
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from vehicle_sil_control.yaml_contract import YamlContractError, YamlNode, parse_yaml

from .paths import SUFFIXES, PathRejected

if TYPE_CHECKING:
    from .paths import ConfigRoot

PROJECT_FILE = "vehicle-sil.yaml"
FORMAT = 2
LEGACY_FORMATS = (1,)
MAX_FILE_BYTES = 64 * 1024
MAX_DEPTH = 8
MAX_NODES = 1000
MAX_TEXT = 1024
MAX_SCENARIO_DIRS = 32


class ProjectConfigError(PathRejected):
    """`vehicle-sil.yaml` is invalid, unreadable, or names a path outside the root."""

    def __init__(self, code: str, message: str, *, line: int | None = None, column: int | None = None):
        super().__init__(code, message)
        self.line = line
        self.column = column


@dataclass(frozen=True)
class ProjectConfig:
    """Validated root-relative paths from `vehicle-sil.yaml`."""

    simulation: str | None = None
    scenarios: tuple[str, ...] | None = None
    dashboard: str | None = None
    recordings: str | None = None


def validate_directory_chain(root: ConfigRoot, relative: object, *, field: str = "directory") -> tuple[str, Path]:
    """Validates a root-relative directory path and rejects any symlink or non-directory in its existing prefix.

    Returns `(normalized_relative, absolute_path)`. Non-existent leaf/suffix components are allowed (the
    directory may not have been created yet), while every existing component from `root.root` down must be
    a real directory and never a symbolic link.
    """
    try:
        parts = root.parts(relative)
    except PathRejected as e:
        raise ProjectConfigError(e.code, f"{field}: {e}") from None
    normalized = "/".join(parts)
    if any(p.startswith(".") for p in parts):
        raise ProjectConfigError(
            "invalid-path",
            f"{field}: {normalized!r} has a part that starts with '.': hidden directories are not allowed",
        )
    current = root.root
    for part in parts:
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            break
        except OSError as e:
            raise ProjectConfigError(
                "config-unreadable",
                f"{field}: {normalized!r} cannot be inspected ({e.strerror or e})",
            ) from None
        if stat.S_ISLNK(info.st_mode):
            raise ProjectConfigError(
                "outside-root",
                f"{field}: {normalized!r} traverses a symbolic link ({part!r}): "
                "use a real directory under the root",
            )
        if not stat.S_ISDIR(info.st_mode):
            raise ProjectConfigError(
                "invalid-path",
                f"{field}: {normalized!r} has a non-directory component ({part!r})",
            )
    target = root.root / Path(*parts)
    if not target.is_relative_to(root.root):
        raise ProjectConfigError("outside-root", f"{field}: {normalized!r} escapes the root ({root.root})")
    return normalized, target


def _validate_file_path(root: ConfigRoot, relative: object, *, field: str) -> str:
    """Validates a root-relative YAML file path (`simulation` or `paths.dashboard`).

    Rejects syntax escapes, hidden parts, non-YAML suffixes, `vehicle-sil.yaml` itself, symlinks escaping
    `root.root` (or dangling symlinks) anywhere in the existing prefix, non-directory intermediates, and
    non-regular existing targets.
    """
    try:
        parts = root.parts(relative)
    except PathRejected as e:
        raise ProjectConfigError(e.code, f"{field}: {e}") from None
    normalized = "/".join(parts)
    if any(p.startswith(".") for p in parts):
        raise ProjectConfigError(
            "not-a-configuration",
            f"{field}: {normalized!r} has a part that starts with '.': hidden files and directories are not allowed",
        )
    if not normalized.lower().endswith(SUFFIXES):
        raise ProjectConfigError(
            "not-a-configuration",
            f"{field}: {normalized!r} is not a .yaml or .yml file",
        )
    if normalized.lower() == PROJECT_FILE:
        raise ProjectConfigError(
            "not-a-configuration",
            f"{field}: {normalized!r} cannot name {PROJECT_FILE} itself",
        )
    current = root.root
    for i, part in enumerate(parts):
        current = current / part
        is_last = i == len(parts) - 1
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            break
        except OSError as e:
            raise ProjectConfigError(
                "config-unreadable",
                f"{field}: {normalized!r} cannot be inspected ({e.strerror or e})",
            ) from None
        if stat.S_ISLNK(info.st_mode):
            try:
                resolved = current.resolve(strict=True)
            except (OSError, RuntimeError, ValueError):
                raise ProjectConfigError(
                    "outside-root",
                    f"{field}: {normalized!r} contains a broken or unreadable symbolic link ({part!r})",
                ) from None
            if not resolved.is_relative_to(root.root):
                raise ProjectConfigError(
                    "outside-root",
                    f"{field}: {normalized!r} leads outside the root ({root.root}) through a symbolic link",
                )
            resolved_parts = resolved.relative_to(root.root).parts
            if any(p.startswith(".") for p in resolved_parts):
                raise ProjectConfigError(
                    "not-a-configuration",
                    f"{field}: {normalized!r} links to a hidden path under the root",
                )
            if is_last:
                if not resolved.name.lower().endswith(SUFFIXES):
                    raise ProjectConfigError(
                        "not-a-configuration",
                        f"{field}: {normalized!r} links to {resolved.name}, which is not a .yaml or .yml file",
                    )
                if not resolved.is_file():
                    raise ProjectConfigError(
                        "not-a-configuration",
                        f"{field}: {normalized!r} is not a regular file",
                    )
                if "/".join(resolved_parts).lower() == PROJECT_FILE:
                    raise ProjectConfigError(
                        "not-a-configuration",
                        f"{field}: {normalized!r} links to {PROJECT_FILE} itself",
                    )
            elif not resolved.is_dir():
                raise ProjectConfigError(
                    "invalid-path",
                    f"{field}: {normalized!r} has a non-directory component ({part!r})",
                )
        elif is_last:
            if not stat.S_ISREG(info.st_mode):
                raise ProjectConfigError(
                    "not-a-configuration",
                    f"{field}: {normalized!r} is not a regular file",
                )
            try:
                resolved = current.resolve(strict=True)
            except (OSError, RuntimeError, ValueError):
                raise ProjectConfigError(
                    "outside-root",
                    f"{field}: {normalized!r} cannot be resolved under the root ({root.root})",
                ) from None
            if not resolved.is_relative_to(root.root):
                raise ProjectConfigError(
                    "outside-root",
                    f"{field}: {normalized!r} leads outside the root ({root.root})",
                )
            resolved_parts = resolved.relative_to(root.root).parts
            if any(p.startswith(".") for p in resolved_parts):
                raise ProjectConfigError(
                    "not-a-configuration",
                    f"{field}: {normalized!r} leads to a hidden path under the root",
                )
            if "/".join(resolved_parts).lower() == PROJECT_FILE:
                raise ProjectConfigError(
                    "not-a-configuration",
                    f"{field}: {normalized!r} leads to {PROJECT_FILE} itself",
                )
        elif not stat.S_ISDIR(info.st_mode):
            raise ProjectConfigError(
                "invalid-path",
                f"{field}: {normalized!r} has a non-directory component ({part!r})",
            )
    return normalized


def _read_project_bytes(root: ConfigRoot) -> bytes | None:
    """Reads `vehicle-sil.yaml` under `root.root` safely, or returns `None` when absent."""
    candidate = root.root / PROJECT_FILE
    try:
        info = os.lstat(candidate)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise ProjectConfigError(
            "config-unreadable",
            f"{PROJECT_FILE} cannot be read ({e.strerror or e})",
        ) from None
    target = candidate
    if stat.S_ISLNK(info.st_mode):
        try:
            target = candidate.resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            raise ProjectConfigError(
                "outside-root",
                f"{PROJECT_FILE} is a broken or unreadable symbolic link",
            ) from None
        if not target.is_relative_to(root.root):
            raise ProjectConfigError(
                "outside-root",
                f"{PROJECT_FILE} leads outside the root ({root.root}) through a symbolic link: "
                "only files under the root can be used",
            )
        inside = target.relative_to(root.root).parts
        if any(p.startswith(".") for p in inside):
            raise ProjectConfigError(
                "not-a-configuration",
                f"{PROJECT_FILE} links to a hidden file under the root",
            )
        if not target.name.lower().endswith(SUFFIXES):
            raise ProjectConfigError(
                "not-a-configuration",
                f"{PROJECT_FILE} links to {target.name}, which is not a .yaml or .yml file",
            )
        if not target.is_file():
            raise ProjectConfigError(
                "not-a-configuration",
                f"{PROJECT_FILE} is not a regular file",
            )
    elif not stat.S_ISREG(info.st_mode):
        raise ProjectConfigError(
            "not-a-configuration",
            f"{PROJECT_FILE} is not a regular file",
        )
    try:
        with open(target, "rb") as f:
            data = f.read(MAX_FILE_BYTES + 1)
    except OSError as e:
        raise ProjectConfigError(
            "config-unreadable",
            f"{PROJECT_FILE} cannot be read ({e.strerror or e})",
        ) from None
    if len(data) > MAX_FILE_BYTES:
        raise ProjectConfigError(
            "config-unreadable",
            f"{PROJECT_FILE} is larger than {MAX_FILE_BYTES // 1024} KiB: a project configuration file must be smaller",
        )
    return data


def _mapping(
    node: YamlNode,
    keys: dict[str, bool],
    what: str,
) -> dict[str, YamlNode]:
    if node.kind != "mapping":
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{node.line}:{node.column}: [yaml-type] {what} must be a mapping (key: value), "
            f"found {node.kind}; its keys: {', '.join(keys)}",
            line=node.line,
            column=node.column,
        )
    key_nodes: dict[str, YamlNode] = node.keys or {}
    found: dict[str, YamlNode] = node.value
    for key in found:
        if key not in keys:
            key_node = key_nodes.get(key, node)
            raise ProjectConfigError(
                "invalid-path",
                f"{PROJECT_FILE}:{key_node.line}:{key_node.column}: unknown key {key!r} in {what}: "
                f"the keys here are {', '.join(keys)}",
                line=key_node.line,
                column=key_node.column,
            )
    for key, required in keys.items():
        if required and key not in found:
            raise ProjectConfigError(
                "invalid-path",
                f"{PROJECT_FILE}:{node.line}:{node.column}: {what} has no {key}: add it",
                line=node.line,
                column=node.column,
            )
    return found


def _text_scalar(node: YamlNode, field: str) -> str:
    if node.kind != "string" or not node.value.strip():
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{node.line}:{node.column}: [yaml-type] {field} must be a non-empty string, "
            f"found {node.kind} {node.raw!r}",
            line=node.line,
            column=node.column,
        )
    return node.value


def _parse_scenarios(root: ConfigRoot, node: YamlNode) -> tuple[str, ...]:
    raw_items: list[str] = []
    if node.kind == "string":
        raw_items.append(_text_scalar(node, "paths.scenarios"))
    elif node.kind == "sequence":
        if not node.value:
            raise ProjectConfigError(
                "invalid-path",
                f"{PROJECT_FILE}:{node.line}:{node.column}: paths.scenarios must be a non-empty list of directories "
                "(or omit paths.scenarios to use the default sibling scenarios/ directory)",
                line=node.line,
                column=node.column,
            )
        if len(node.value) > MAX_SCENARIO_DIRS:
            raise ProjectConfigError(
                "invalid-path",
                f"{PROJECT_FILE}:{node.line}:{node.column}: paths.scenarios has {len(node.value)} directories; "
                f"at most {MAX_SCENARIO_DIRS}",
                line=node.line,
                column=node.column,
            )
        for i, item in enumerate(node.value):
            raw_items.append(_text_scalar(item, f"paths.scenarios[{i}]"))
    else:
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{node.line}:{node.column}: [yaml-type] paths.scenarios must be a directory path "
            f"string or a list of them, found {node.kind}",
            line=node.line,
            column=node.column,
        )
    validated = [validate_directory_chain(root, raw, field="paths.scenarios")[0] for raw in raw_items]
    return tuple(dict.fromkeys(validated))


def load_project(root: ConfigRoot) -> ProjectConfig | None:
    """Loads and validates `vehicle-sil.yaml` at `root.root`, or returns `None` if absent."""
    data = _read_project_bytes(root)
    if data is None:
        return None
    if b"\x00" in data:
        raise ProjectConfigError(
            "config-unreadable",
            f"{PROJECT_FILE} has a NUL byte at byte {data.index(0)}: save it as UTF-8 text without NUL characters",
        )
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as e:
        raise ProjectConfigError(
            "config-unreadable",
            f"{PROJECT_FILE} is not UTF-8 (byte {e.start}): save it as UTF-8",
        ) from None
    try:
        node = parse_yaml(
            text,
            source=PROJECT_FILE,
            max_bytes=MAX_FILE_BYTES,
            max_depth=MAX_DEPTH,
            max_nodes=MAX_NODES,
            max_scalar_length=MAX_TEXT,
        )
    except YamlContractError as e:
        raise ProjectConfigError(
            "invalid-path",
            e.format(PROJECT_FILE),
            line=e.line,
            column=e.column,
        ) from None
    if node.kind == "null" and node.raw == "":
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE} is empty: start it with vehicle_sil_project: {FORMAT}",
            line=1,
            column=1,
        )
    top = _mapping(
        node,
        {"vehicle_sil_project": True, "simulation": False, "paths": False},
        PROJECT_FILE,
    )
    version_node = top["vehicle_sil_project"]
    if version_node.kind != "int":
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{version_node.line}:{version_node.column}: [yaml-format-version] "
            f"vehicle_sil_project must be integer {FORMAT}, found {version_node.kind} {version_node.raw!r}: "
            f"this GUI server reads format {FORMAT} (write vehicle_sil_project: {FORMAT})",
            line=version_node.line,
            column=version_node.column,
        )
    if version_node.value in LEGACY_FORMATS:
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{version_node.line}:{version_node.column}: [yaml-format-version] "
            f"legacy format vehicle_sil_project: {version_node.value} is not supported "
            f"(this GUI server reads format {FORMAT}); run python3 -m vehicle_sil_control migrate-check to check for "
            f"value or type changes before upgrading",
            line=version_node.line,
            column=version_node.column,
        )
    if version_node.value != FORMAT:
        raise ProjectConfigError(
            "invalid-path",
            f"{PROJECT_FILE}:{version_node.line}:{version_node.column}: [yaml-format-version] "
            f"vehicle_sil_project is {version_node.value!r}: "
            f"this GUI server reads format {FORMAT} (write vehicle_sil_project: {FORMAT})",
            line=version_node.line,
            column=version_node.column,
        )

    simulation: str | None = None
    if "simulation" in top:
        raw_sim = _text_scalar(top["simulation"], "simulation")
        simulation = _validate_file_path(root, raw_sim, field="simulation")

    scenarios: tuple[str, ...] | None = None
    dashboard: str | None = None
    recordings: str | None = None
    if "paths" in top:
        paths_map = _mapping(
            top["paths"],
            {"scenarios": False, "dashboard": False, "recordings": False},
            "paths",
        )
        if "scenarios" in paths_map:
            scenarios = _parse_scenarios(root, paths_map["scenarios"])
        if "dashboard" in paths_map:
            raw_dash = _text_scalar(paths_map["dashboard"], "paths.dashboard")
            dashboard = _validate_file_path(root, raw_dash, field="paths.dashboard")
        if "recordings" in paths_map:
            raw_rec = _text_scalar(paths_map["recordings"], "paths.recordings")
            recordings = validate_directory_chain(root, raw_rec, field="paths.recordings")[0]

    return ProjectConfig(
        simulation=simulation,
        scenarios=scenarios,
        dashboard=dashboard,
        recordings=recordings,
    )
