"""The configuration files the screen may choose: the .yaml and .yml files under the root, and nothing else."""

from __future__ import annotations

import os
import re
import stat
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

SUFFIXES = (".yaml", ".yml")
CODEC_SUFFIXES = (".yaml", ".yml", ".dbc", ".json")
EXCLUDED_DIRS = frozenset({"build", "node_modules", "tools", "__pycache__"})
MAX_DEPTH = 6  # directories below the root that the listing enters
MAX_FILES = 1000  # files the listing returns
MAX_ENTRIES = 50_000  # directory entries the listing looks at, in all
MAX_PATH_CHARS = 1024
MARKER = b"vehicle_sil_simulation"  # a simulation configuration has this key near its top
MARKER_BYTES = 4096


class PathRejected(ValueError):
    """The path is not one of the configuration files under the root. str() says why and what to do."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ConfigFile:
    relative: str  # with "/", relative to the root: what the screen sees and what the launcher is given
    absolute: Path  # resolved


class ConfigRoot:
    def __init__(self, root: Path):
        self.root = root.resolve(strict=True)
        if not self.root.is_dir():
            raise NotADirectoryError(f"{root} is not a directory")

    def parts(self, relative: object) -> list[str]:
        """The parts of a root-relative path, after the checks that need no file: a non-empty string of
        characters, not too long, no NUL, no backslash, not absolute, no drive or ':', no empty, '.' or '..' part.
        Raises PathRejected."""
        if not isinstance(relative, str) or not relative:
            raise PathRejected("invalid-path", "file must be a non-empty string: a path relative to the root, "
                                               "as GET api/configs lists it")
        try:
            relative.encode("utf-8")
        except UnicodeEncodeError:
            raise PathRejected("invalid-path", "file has a lone surrogate (not a character): write the path as "
                                               "GET api/configs lists it") from None
        if len(relative) > MAX_PATH_CHARS or "\x00" in relative or "\\" in relative:
            raise PathRejected("invalid-path", "file must be a path relative to the root, with / between the "
                                               "parts (no backslash, no NUL)")
        if relative.startswith("/") or re.match(r"^[A-Za-z]:", relative):
            raise PathRejected("outside-root", f"{relative!r} is absolute: write it relative to the root "
                                               f"({self.root})")
        if ":" in relative:  # on Windows a drive or an alternate data stream (a.yaml:b.yaml)
            raise PathRejected("invalid-path", f"{relative!r} has a ':': the configuration files the screen may "
                                               "use have none in their path")
        parts = relative.split("/")
        if any(p in ("", ".", "..") for p in parts):
            raise PathRejected("outside-root", f"{relative!r} has an empty, '.' or '..' part: write the path "
                                               "as GET api/configs lists it")
        return parts

    def resolve(self, relative: object) -> ConfigFile:
        """Checks a path from the screen. Raises PathRejected unless it names a .yaml/.yml file under the root,
        also after following symbolic links."""
        parts = self.parts(relative)
        assert isinstance(relative, str)
        if not relative.lower().endswith(SUFFIXES):
            raise PathRejected("not-a-configuration", f"{relative!r} is not a .yaml or .yml file")
        try:
            absolute = (self.root / Path(*parts)).resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            raise PathRejected("file-not-found", f"{relative!r} does not exist under the root ({self.root}): "
                                                 "choose one that GET api/configs lists") from None
        if not absolute.is_relative_to(self.root):
            raise PathRejected("outside-root", f"{relative!r} leads outside the root ({self.root}) through a "
                                               "symbolic link: only files under the root can be used")
        if not absolute.name.lower().endswith(SUFFIXES):
            raise PathRejected("not-a-configuration", f"{relative!r} is a link to {absolute.name}, which is not "
                                                      "a .yaml or .yml file")
        if not absolute.is_file():
            raise PathRejected("not-a-configuration", f"{relative!r} is not a regular file")
        return ConfigFile("/".join(parts), absolute)

    def resolve_codec(self, relative: object) -> ConfigFile:
        """Checks a codec file path (.yaml/.yml/.dbc/.json) under the root, rejecting hidden segments and escapes."""
        parts = self.parts(relative)
        assert isinstance(relative, str)
        if not relative.lower().endswith(CODEC_SUFFIXES):
            raise PathRejected(
                "invalid-path",
                f"{relative!r} must be a .yaml, .yml, .dbc, or .json file",
            )
        if any(p.startswith(".") for p in parts):
            raise PathRejected(
                "invalid-path",
                f"{relative!r} has a hidden path segment starting with '.'",
            )
        try:
            absolute = (self.root / Path(*parts)).resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            raise PathRejected(
                "file-not-found",
                f"{relative!r} does not exist under the root ({self.root})",
            ) from None
        if not absolute.is_relative_to(self.root):
            raise PathRejected(
                "outside-root",
                f"{relative!r} leads outside the root ({self.root}) through a symbolic link: "
                "only files under the root can be used",
            )
        inside = absolute.relative_to(self.root).parts
        if any(p.startswith(".") for p in inside):
            raise PathRejected(
                "invalid-path",
                f"{relative!r} resolves to a hidden path segment starting with '.'",
            )
        if not absolute.name.lower().endswith(CODEC_SUFFIXES):
            raise PathRejected(
                "invalid-path",
                f"{relative!r} is a link to {absolute.name}, which is not a .yaml, .yml, .dbc, or .json file",
            )
        try:
            st = absolute.stat()
        except OSError:
            raise PathRejected(
                "file-not-found",
                f"{relative!r} does not exist under the root ({self.root})",
            ) from None
        if not stat.S_ISREG(st.st_mode):
            raise PathRejected("invalid-path", f"{relative!r} is not a regular file")
        return ConfigFile("/".join(parts), absolute)

    def configuration(self, relative: object) -> ConfigFile:
        """A path from the screen whose content the server reads or checks for it (GET api/config, the text of
        POST api/check, POST api/describe): as resolve, and also a simulation configuration as the listing tells
        one, so that no other YAML file under the root is read for the screen. Refused (not-a-configuration): a part
        that starts with '.', also after following links (the listing does not enter such a directory), and a file
        without MARKER in its first MARKER_BYTES. Reads the file's start: an OSError other than a missing file is
        the caller's."""
        config = self.resolve(relative)
        inside = config.absolute.relative_to(self.root).parts
        if any(p.startswith(".") for p in (*config.relative.split("/"), *inside)):
            raise PathRejected("not-a-configuration", f"{config.relative!r} has a part that starts with '.', which "
                                                      "GET api/configs leaves out: the screen reads only the "
                                                      "configuration files that it lists")
        try:
            with open(config.absolute, "rb") as f:
                head = f.read(MARKER_BYTES)
        except FileNotFoundError:
            raise PathRejected("file-not-found", f"{config.relative!r} is not there any more: choose one that GET "
                                                 "api/configs lists") from None
        if MARKER not in head:
            raise PathRejected("not-a-configuration",
                               f"{config.relative!r} is not a simulation configuration: it has no "
                               f"{MARKER.decode()} in its first {MARKER_BYTES} bytes (GET api/configs lists it with "
                               "simulation: false); a file saved as UTF-16 has none either: save it as UTF-8")
        return config

    def relative(self, path: Path) -> str:
        """The root-relative name of a file under the root (raises PathRejected otherwise)."""
        absolute = path.resolve(strict=True)
        if not absolute.is_relative_to(self.root):
            raise PathRejected("outside-root", f"{path} is not under the root ({self.root})")
        return self.resolve(absolute.relative_to(self.root).as_posix()).relative

    def list(self) -> tuple[list[dict], bool]:
        """([{path, modified, size, simulation}], truncated). Skips directories whose name starts with '.'
        or is in EXCLUDED_DIRS, and does not follow links to directories."""
        files: list[dict] = []
        seen = 0
        truncated = False
        stack: list[tuple[Path, int]] = [(self.root, 0)]
        while stack:
            directory, depth = stack.pop()
            try:
                entries = sorted(os.scandir(directory), key=lambda e: e.name)
            except OSError:
                continue
            for entry in entries:
                seen += 1
                if seen > MAX_ENTRIES or len(files) >= MAX_FILES:
                    truncated = True
                    break
                if entry.name.startswith("."):
                    continue
                try:
                    if entry.is_dir(follow_symlinks=False):
                        if entry.name in EXCLUDED_DIRS:
                            continue
                        if depth < MAX_DEPTH:
                            stack.append((Path(entry.path), depth + 1))
                        else:
                            truncated = True
                        continue
                    if not entry.name.lower().endswith(SUFFIXES):
                        continue
                    found = self.resolve(Path(entry.path).relative_to(self.root).as_posix())
                    stat = found.absolute.stat()
                    with open(found.absolute, "rb") as f:
                        head = f.read(MARKER_BYTES)
                except (OSError, PathRejected):
                    continue
                files.append({
                    "path": found.relative,
                    "modified": datetime.fromtimestamp(stat.st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "size": stat.st_size,
                    "simulation": MARKER in head,
                })
            if truncated:
                break
        files.sort(key=lambda f: f["path"])
        return files, truncated
