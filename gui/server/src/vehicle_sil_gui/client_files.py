"""The client library, custom elements, baseline CSS, panel TypeScript definitions, and chunks served under vsil/.

`npm run build:client` (gui/web) writes `vehicle-sil-gui-client.mjs`, `vehicle-sil-gui-ui.mjs`,
`vehicle-sil-gui-can.mjs`, `vehicle-sil-gui-low.mjs`, `vehicle-sil-gui-protocol.mjs`,
`vehicle-sil-gui-elements.mjs`, `vehicle-sil-gui-panel.mjs`, `vehicle-sil-elements.css`,
`panel.d.ts`, `vsil-manifest.json`, and `chunks/chunk-*.mjs`, served under `vsil/` so a screen without
a build step needs no copy of them.
"""

from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path

PATH = "vsil/"  # where the files are served (relative to the server's URL)
JS = "text/javascript; charset=utf-8"
CSS = "text/css; charset=utf-8"
DTS = "text/plain; charset=utf-8"
MAX_FILE_BYTES = 16 * 1024 * 1024
MANIFEST_NAME = "vsil-manifest.json"  # internal manifest; never served over HTTP
CHUNK_NAME_RE = re.compile(r"^chunks/chunk-[A-Za-z0-9_-]{8,16}\.mjs$")

REQUIRED_FILES = (
    "vehicle-sil-gui-client.mjs",
    "vehicle-sil-gui-elements.mjs",
)
# Static top-level allowlist served under vsil/, by exact filename.
FILES = {
    "vehicle-sil-gui-client.mjs": JS,
    "vehicle-sil-gui-ui.mjs": JS,
    "vehicle-sil-gui-can.mjs": JS,
    "vehicle-sil-gui-low.mjs": JS,
    "vehicle-sil-gui-protocol.mjs": JS,
    "vehicle-sil-gui-elements.mjs": JS,
    "vehicle-sil-gui-panel.mjs": JS,
    "vehicle-sil-elements.css": CSS,
    "panel.d.ts": DTS,
}
BUILD_COMMAND = "npm ci && npm run build:client"  # in gui/web


def is_known_name(name: str) -> bool:
    """True when `name` is an allowlisted static entry or matches the shared chunk path pattern."""
    return name in FILES or CHUNK_NAME_RE.fullmatch(name) is not None


def _read_regular_file(path: Path, expected_parent: Path) -> bytes | None:
    """Opens `path` without following symlinks, verifying regular file identity, parent containment, and size."""
    if path.is_symlink():
        return None
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        try:
            opened = os.fstat(f.fileno())
            lstat_info = os.lstat(path)
            resolved = path.resolve(strict=True)
        except (OSError, RuntimeError):
            return None
        if not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(lstat_info.st_mode):
            return None
        if opened.st_ino and lstat_info.st_ino and (opened.st_dev, opened.st_ino) != (
            lstat_info.st_dev,
            lstat_info.st_ino,
        ):
            return None
        if resolved.parent != expected_parent:
            return None
        if opened.st_size > MAX_FILE_BYTES:
            return None
        body = f.read(MAX_FILE_BYTES + 1)
    return body if len(body) <= MAX_FILE_BYTES else None


def _check_regular_entry(path: Path, expected_parent: Path) -> Path | None:
    """Verifies `path` is a non-symlink regular file directly inside `expected_parent` within `MAX_FILE_BYTES`."""
    if path.is_symlink():
        return None
    try:
        lstat_info = os.lstat(path)
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not stat.S_ISREG(lstat_info.st_mode) or lstat_info.st_size > MAX_FILE_BYTES:
        return None
    if resolved.parent != expected_parent or os.path.normcase(resolved.name) != os.path.normcase(path.name):
        return None
    return resolved


def read_manifest_chunks(client_dir: Path) -> frozenset[str]:
    """Reads `vsil-manifest.json` fail-closed and returns the set of registered `chunks/chunk-*.mjs` names."""
    if client_dir.is_symlink():
        return frozenset()
    try:
        base = client_dir.resolve(strict=True)
    except (OSError, RuntimeError):
        return frozenset()
    if not base.is_dir():
        return frozenset()
    raw = _read_regular_file(client_dir / MANIFEST_NAME, base)
    if raw is None:
        return frozenset()
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError):
        return frozenset()
    if not isinstance(data, dict):
        return frozenset()
    chunks = data.get("chunks")
    if not isinstance(chunks, list):
        return frozenset()
    return frozenset(item for item in chunks if isinstance(item, str) and CHUNK_NAME_RE.fullmatch(item) is not None)


def resolve_file(client_dir: Path, name: str) -> tuple[Path, str] | None:
    """Resolves an allowlisted static file or manifest-registered chunk under `client_dir`, or returns None."""
    if not name or name == MANIFEST_NAME or "\x00" in name or "\\" in name:
        return None
    if client_dir.is_symlink():
        return None
    try:
        base = client_dir.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not base.is_dir():
        return None

    content_type = FILES.get(name)
    if content_type is not None:
        resolved = _check_regular_entry(client_dir / name, base)
        return (resolved, content_type) if resolved is not None else None

    if CHUNK_NAME_RE.fullmatch(name) is None:
        return None
    if name not in read_manifest_chunks(client_dir):
        return None
    chunks_dir = client_dir / "chunks"
    if chunks_dir.is_symlink():
        return None
    try:
        chunks_stat = os.lstat(chunks_dir)
        resolved_chunks = chunks_dir.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not stat.S_ISDIR(chunks_stat.st_mode) or resolved_chunks.parent != base:
        return None
    chunk_leaf = name.split("/", 1)[1]
    resolved = _check_regular_entry(chunks_dir / chunk_leaf, resolved_chunks)
    if resolved is None or not resolved.is_relative_to(base):
        return None
    return resolved, JS


def read_file(client_dir: Path, name: str) -> tuple[bytes, str] | None:
    """Resolves and reads an allowlisted `/vsil/` file or registered chunk, returning `(bytes, content_type)`."""
    resolved = resolve_file(client_dir, name)
    if resolved is None:
        return None
    target, content_type = resolved
    body = _read_regular_file(target, target.parent)
    return (body, content_type) if body is not None else None


def candidates() -> tuple[Path, ...]:
    """Where the files are looked for: packaged with this module (vehicle_sil_gui/client), else build/gui-client of
    the repository, when this module runs from the repository's source tree."""
    here = Path(__file__).resolve().parent
    if len(here.parents) > 3:
        return here / "client", here.parents[3] / "build" / "gui-client"
    return (here / "client",)


def find_dir() -> Path | None:
    """The directory of candidates() that has both core bundles, or None."""
    for candidate in candidates():
        if all((candidate / name).is_file() for name in REQUIRED_FILES):
            return candidate
    return None


def missing_message(*, where: bool = False) -> str:
    """What to do when find_dir() is None. `where` adds the directories that were searched: for the server's own
    log only, never for an answer over HTTP (vsil/ needs no token, and the paths name this computer's directories)."""
    files = f"the client library and the parts ({' and '.join(REQUIRED_FILES)})"
    if where:
        dirs = candidates()
        found = f"are in neither {' nor '.join(map(str, dirs))}" if len(dirs) > 1 else f"are not in {dirs[0]}"
    else:
        found = "are not in this GUI server"
    return (f"{files} {found}: in the repository, run `{BUILD_COMMAND}` in gui/web; in the tools archive, unpack "
            "it again")
