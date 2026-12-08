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
from pathlib import Path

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


# ---------------------------------------------------------------- POST /api/scenario path confinement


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
