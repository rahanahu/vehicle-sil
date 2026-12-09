"""The timelines of scenario runs: the files the launcher writes for this server (run --scenario --timeline), and
the page that draws them (gui/timeline).

Each scenario run started with a launcher that has the feature `timeline` writes its file into one temporary
directory of this server. The files of the last KEPT runs that wrote one are kept (the oldest is removed when
another run's file is ready); the directory is removed when the server ends.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import shutil
import stat
import tempfile
import threading
from collections import OrderedDict
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from vehicle_sil_control.can_log import CanLogReader


def can_log_path_for(timeline_path: str | os.PathLike[str]) -> Path:
    """Derive the sibling ``.canlog`` path from a timeline path (stdlib-only, mirrors ``can_log.py``).

    Must stay stdlib-only without importing ``vehicle_sil_control`` at module import time because
    ``tests/template/test_get_tools.py`` loads this file directly via ``importlib.util.spec_from_file_location``
    under bare system ``python3`` outside ``.venv``.
    """
    path = Path(timeline_path)
    name = path.name
    if name.lower().endswith(".json"):
        return path.with_name(name[:-5] + ".canlog")
    return path.with_name(name + ".canlog")

KEPT = 4  # the timeline files kept: of the last runs that wrote one
PAGE_PATH = "timeline/"  # where the page is served (relative to the server's URL)
# The page's files, by the name they are served under (the page itself also as the directory).
# vehicle-sil-timeline.js is the element <vehicle-sil-timeline> in one file: screens of this server (--web, custom
# panels) load it from timeline/vehicle-sil-timeline.js too.
PAGE_FILES = {
    "": ("timeline.html", "text/html; charset=utf-8"),
    "timeline.html": ("timeline.html", "text/html; charset=utf-8"),
    "vehicle-sil-timeline.js": ("vehicle-sil-timeline.js", "text/javascript; charset=utf-8"),
    "page.js": ("page.js", "text/javascript; charset=utf-8"),
}
MAX_PAGE_FILE_BYTES = 4 * 1024 * 1024
BUILD_COMMAND = "npm ci && npm run bundle:timeline"  # in gui/web

log = logging.getLogger("vehicle_sil_gui")


def api_path(run_id: str) -> str:
    """Where the file of a run is served (relative to the server's URL; needs the token)."""
    return f"api/timeline/{run_id}"


def written_whole(result: object) -> bool:
    """Whether the launcher's run result says that it wrote the whole timeline file: there is a result, and it has
    no timeline-write finding (a file written only in part)."""
    if not isinstance(result, dict):
        return False
    findings = result.get("findings")
    return not (isinstance(findings, list) and any(
        isinstance(f, dict) and f.get("code") == "timeline-write" for f in findings))


def candidates() -> tuple[Path, ...]:
    """Where the timeline page files are looked for: packaged with this module (vehicle_sil_gui/timeline), else
    build/gui-timeline of the repository, when this module runs from the repository's source tree."""
    here = Path(__file__).resolve().parent
    if len(here.parents) > 3:
        return here / "timeline", here.parents[3] / "build" / "gui-timeline"
    return (here / "timeline",)


def find_page_dir() -> Path | None:
    """The directory of candidates() that has all PAGE_FILES, or None."""
    for candidate in candidates():
        if all((candidate / name).is_file() for name, _ in PAGE_FILES.values()):
            return candidate
    return None


def missing_message(*, where: bool = False) -> str:
    """What to do when find_page_dir() is None. `where` adds the directories that were searched: for the server's
    own log only, never for an answer over HTTP (timeline/ needs no token, and the paths name this computer's
    directories)."""
    names = ", ".join(dict.fromkeys(name for name, _ in PAGE_FILES.values()))
    if where:
        dirs = candidates()
        found = f"is in neither {' nor '.join(map(str, dirs))}" if len(dirs) > 1 else f"is not in {dirs[0]}"
    else:
        found = "is not in this GUI server"
    return (f"the timeline page ({names}) {found}: in the repository, run `{BUILD_COMMAND}` in gui/web; "
            "in the tools archive, unpack it again")


def read_page_file(directory: Path, name: str) -> bytes | None:
    """A file of the page (a name of PAGE_FILES), or None when it cannot be read."""
    try:
        with open(directory / name, "rb") as f:
            body = f.read(MAX_PAGE_FILE_BYTES + 1)
    except OSError:
        return None
    return body if len(body) <= MAX_PAGE_FILE_BYTES else None


_DEFAULT_LATEST_MAX_KEYS = 4096
_MAX_LATEST_CACHE_KEYS = 4


def _path_identity(path: Path) -> tuple[int, int, int, int] | None:
    """Return ``(st_dev, st_ino, st_size, st_mtime_ns)`` for a regular file at ``path``, or None."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def _clone_latest_result(result: dict[str, Any]) -> dict[str, Any]:
    """Return a deep-safe copy of a ``CanLogReader.latest()`` payload so callers cannot mutate cache state."""
    entries_out: list[dict[str, Any]] = []
    for item in result["entries"]:
        latest_frame = dict(item["latest"])
        j1939 = latest_frame.get("j1939")
        if isinstance(j1939, dict):
            latest_frame["j1939"] = dict(j1939)
        entries_out.append({**item, "latest": latest_frame})
    return {
        "retention": dict(result["retention"]),
        "entries": entries_out,
        "overflow": result["overflow"],
    }


def _copy_summary(summary: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of one retained timeline summary safe from caller mutation."""
    out = dict(summary)
    params = out.get("params")
    if isinstance(params, dict):
        out["params"] = dict(params)
    return out


def _read_can_log_contract(timeline_path: Path) -> Any:
    """Read the optional top-level ``can_log`` ownership contract from ``timeline_path`` (stdlib-only).

    Returns ``None`` when ``can_log`` is absent or ``null`` (or unreadable), ``dict(raw)`` for an
    object, or the raw non-null value so ``verify_can_log_contract`` rejects malformed types with
    ``CanLogError`` instead of silently ignoring them.
    """
    try:
        with open(timeline_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or "can_log" not in data:
        return None
    raw = data["can_log"]
    if raw is None:
        return None
    if isinstance(raw, dict):
        return dict(raw)
    return raw


class _CanLogSpec:
    """Registered sibling ``.canlog`` path and expected ``can_log`` contract owned by one run."""

    __slots__ = ("path", "contract")

    def __init__(self, path: Path, contract: dict[str, Any]) -> None:
        self.path = path
        self.contract = contract


class _ReaderEntry:
    """Cached ``CanLogReader`` with its own lock so disk scans never hold ``Timelines._lock``."""

    __slots__ = ("path", "contract", "reader", "file_id", "lock", "closed", "_latest_cache")

    def __init__(self, path: Path, contract: dict[str, Any], reader: CanLogReader) -> None:
        self.path = path
        self.contract = contract
        self.reader = reader
        open_id = reader.open_file_identity
        live_id = reader.live_handle_identity()
        self.file_id: tuple[int, int, int, int] | None = (
            open_id if (open_id is not None and live_id == open_id) else None
        )
        self.lock = threading.Lock()
        self.closed = False
        self._latest_cache: OrderedDict[int, dict[str, Any]] = OrderedDict()

    def latest(self, **kwargs: Any) -> dict[str, Any]:
        """Return cached ``reader.latest()`` for completed logs when the open handle stat matches open time.

        Must be called with ``self.lock`` held and ``self.closed`` False.
        """
        if not kwargs:
            cache_key: int | None = _DEFAULT_LATEST_MAX_KEYS
        elif len(kwargs) == 1 and "max_keys" in kwargs:
            raw_max_keys = kwargs["max_keys"]
            cache_key = raw_max_keys if (type(raw_max_keys) is int and raw_max_keys >= 1) else None
        else:
            cache_key = None

        if cache_key is None:
            return self.reader.latest(**kwargs)

        before_id = self.reader.live_handle_identity() if self.reader.is_open else None
        if self.file_id is not None and before_id == self.file_id:
            cached = self._latest_cache.get(cache_key)
            if cached is not None:
                self._latest_cache.move_to_end(cache_key)
                return _clone_latest_result(cached)
        else:
            self._latest_cache.clear()

        result = self.reader.latest(**kwargs)
        after_id = self.reader.live_handle_identity() if self.reader.is_open else None
        if self.file_id is not None and before_id == self.file_id and after_id == self.file_id:
            self._latest_cache[cache_key] = _clone_latest_result(result)
            self._latest_cache.move_to_end(cache_key)
            while len(self._latest_cache) > _MAX_LATEST_CACHE_KEYS:
                self._latest_cache.popitem(last=False)
        else:
            self._latest_cache.clear()
        return result

    def close(self) -> None:
        with self.lock:
            if not self.closed:
                self.closed = True
                self._latest_cache.clear()
                self.reader.close()


class Timelines:
    """The temporary directory and the files in it. Its methods touch the disk: call them off the event loop."""

    def __init__(self, kept: int = KEPT) -> None:
        if kept < 1:
            raise ValueError("kept must be 1 or more")
        self._lock = threading.Lock()
        self._closed = False
        self.kept = kept
        self.directory: Path | None = None
        self.ready: OrderedDict[str, tuple[Path, str]] = OrderedDict()  # run_id -> (file, name), oldest first
        self._summaries: OrderedDict[str, dict[str, Any]] = OrderedDict()  # run_id -> summary, oldest first
        self._can_logs: dict[str, _CanLogSpec] = {}  # run_id -> owned sibling .canlog path + contract
        self._can_readers: OrderedDict[str, _ReaderEntry] = OrderedDict()
        self._failed: set[str] = set()

    def _detach_reader_locked(self, key: str, to_close: list[_ReaderEntry]) -> None:
        entry = self._can_readers.pop(key, None)
        if entry is not None:
            to_close.append(entry)

    def _detach_all_readers_locked(self, to_close: list[_ReaderEntry]) -> None:
        to_close.extend(self._can_readers.values())
        self._can_readers.clear()

    @staticmethod
    def _close_entries(entries: list[_ReaderEntry]) -> None:
        for entry in entries:
            entry.close()

    def new_file(self) -> Path:
        """A name for the next run's file (the launcher creates the file). Makes the directory on first use."""
        with self._lock:
            if self._closed:
                raise RuntimeError("timelines are closed")
            if self.directory is None:
                self.directory = Path(tempfile.mkdtemp(prefix="vehicle-sil-gui-timelines-"))
            return self.directory / f"{secrets.token_hex(8)}.timeline.json"

    def finish(
        self,
        run_id: str,
        path: Path,
        usable: bool,
        scenario: str,
        *,
        failed: bool = False,
        summary: dict[str, Any] | None = None,
    ) -> bool:
        """The run has ended: keeps its file (and registers sibling ``.canlog`` only when
        ``timeline.json`` declares ``can_log``) when the launcher wrote a whole one (usable, and the
        file is not empty), and removes older files beyond ``kept`` (evicting passing runs before
        failed ones); otherwise removes them. Never deletes an unowned sibling ``.canlog``. Returns
        whether kept."""
        to_close: list[_ReaderEntry] = []
        to_remove: list[Path] = []
        kept = False
        sidecar = can_log_path_for(path)
        can_log_contract: dict[str, Any] | None = None
        if usable:
            try:
                if path.stat().st_size > 0:
                    can_log_contract = _read_can_log_contract(path)
            except OSError:
                pass
        has_can_log = isinstance(can_log_contract, dict) and sidecar.is_file()
        with self._lock:
            key = str(run_id)
            try:
                kept = usable and path.stat().st_size > 0
            except OSError:
                kept = False
            if not kept:
                self._detach_reader_locked(key, to_close)
                prev_spec = self._can_logs.pop(key, None)
                self._summaries.pop(key, None)
                to_remove.append(path)
                if not any(s.path == sidecar for s in self._can_logs.values()) and (
                    (prev_spec is not None and prev_spec.path == sidecar)
                    or (self.directory is not None and path.parent == self.directory)
                ):
                    to_remove.append(sidecar)
            else:
                stem = re.sub(r"[^A-Za-z0-9._-]", "_", Path(scenario.replace("\\", "/")).stem) or "scenario"
                prev = self.ready.get(key)
                if prev is not None and prev[0] != path:
                    self._detach_reader_locked(key, to_close)
                    prev_spec = self._can_logs.pop(key, None)
                    to_remove.append(prev[0])
                    if prev_spec is not None:
                        to_remove.append(prev_spec.path)
                self.ready[key] = (path, f"{stem}.timeline.json")
                self.ready.move_to_end(key)
                if summary is not None:
                    entry = _copy_summary(summary)
                    entry["has_can_log"] = has_can_log
                    self._summaries[key] = entry
                    self._summaries.move_to_end(key)
                else:
                    self._summaries.pop(key, None)
                self._detach_reader_locked(key, to_close)
                if can_log_contract is not None:
                    self._can_logs[key] = _CanLogSpec(sidecar, can_log_contract)
                else:
                    # Do NOT register or delete any sibling `.canlog` when `can_log` is absent:
                    # another recording may own it.
                    self._can_logs.pop(key, None)
                if failed:
                    self._failed.add(key)
                else:
                    self._failed.discard(key)
                while len(self.ready) > self.kept:
                    # Prefer keeping failed runs when evicting; never evict the run that just finished.
                    victim = next((rid for rid in self.ready if rid != key and rid not in self._failed), None)
                    if victim is None:
                        victim = next(iter(self.ready))
                    old, _ = self.ready.pop(victim)
                    self._summaries.pop(victim, None)
                    self._detach_reader_locked(victim, to_close)
                    old_spec = self._can_logs.pop(victim, None)
                    self._failed.discard(victim)
                    to_remove.append(old)
                    if old_spec is not None:
                        to_remove.append(old_spec.path)
        # Close detached readers outside self._lock (never nesting locks) before unlinking files.
        self._close_entries(to_close)
        for p in to_remove:
            _remove(p)
        return kept

    def summaries(self) -> list[dict[str, Any]]:
        """Retained timeline summaries in retention order (oldest first); performs no disk I/O."""
        with self._lock:
            return [_copy_summary(s) for s in self._summaries.values()]

    def file_of(self, run_id: str) -> tuple[Path, str] | None:
        """(the file, the name it is served under) of a run whose file is kept."""
        with self._lock:
            found = self.ready.get(str(run_id))
            return found if found is not None and found[0].is_file() else None

    def can_log_path(self, run_id: str) -> Path | None:
        """Path to the owned sibling ``.canlog`` file for ``run_id``, or None."""
        with self._lock:
            spec = self._can_logs.get(str(run_id))
            return spec.path if spec is not None and spec.path.is_file() else None

    def open_verified_can_log(self, run_id: str) -> tuple[CanLogReader, str] | None:
        """Open a fresh, ownership-verified pinned ``CanLogReader`` and safe filename stem for ``run_id``.

        Intended for long-running streaming exports off the event loop (via ``asyncio.to_thread``) so
        exports neither hold ``_ReaderEntry.lock`` (which would block interactive ``/can/frames``
        queries) nor break if ``Timelines`` evicts the run while export is in flight.
        Caller owns closing the returned ``CanLogReader``.
        Returns ``None`` when ``run_id`` has no declared ``can_log`` ownership (or was evicted).
        Raises ``CanLogError`` if a declared sidecar is missing, corrupted, or fails contract verification.
        """
        key = str(run_id)
        with self._lock:
            if self._closed:
                return None
            spec = self._can_logs.get(key)
            if spec is None:
                return None
            ready_entry = self.ready.get(key)
            served_name = ready_entry[1] if ready_entry is not None else key

        stem = served_name
        if stem.lower().endswith(".timeline.json"):
            stem = stem[:-14]
        elif stem.lower().endswith(".json"):
            stem = stem[:-5]
        stem = re.sub(r"[^A-Za-z0-9._-]", "_", stem).strip("._-") or "can-export"

        from vehicle_sil_control.can_log import CanLogError, CanLogReader, verify_can_log_contract

        try:
            reader = CanLogReader(spec.path)
        except CanLogError as exc:
            if isinstance(exc.__cause__, FileNotFoundError):
                with self._lock:
                    if self._closed or self._can_logs.get(key) is not spec:
                        return None
                raise CanLogError(
                    f"missing sibling CAN log sidecar {spec.path}: "
                    f"timeline declares can_log metadata but the sidecar file does not exist"
                ) from exc.__cause__
            if type(exc.__cause__).__name__ == "NativeCanLogUnavailableError":
                raise
            raise CanLogError(
                f"incomplete or corrupted CAN log sidecar {spec.path}: {exc}"
            ) from exc
        try:
            verify_can_log_contract(reader, spec.contract)
        except BaseException:
            reader.close()
            raise
        return reader, stem

    def query_can_log(
        self,
        run_id: str,
        op: Literal["summary", "query", "buckets", "latest", "j1939_messages", "j1939_message_detail"],
        **kwargs: Any,
    ) -> dict[str, Any] | None:
        """Run ``summary``, ``query``, ``buckets``, or ``latest`` on a kept run's cached ``CanLogReader`` (thread-safe).

        Acquires ``self._lock`` only for cache lookup/insertion, releasing it before any ``.canlog``
        file open, ownership verification, or chunk scan so concurrent registry operations and other
        runs never block. Returns ``None`` if ``run_id`` has no declared ``can_log`` ownership.
        Raises ``CanLogError`` if a declared sidecar is missing, incomplete/corrupted, or mismatched.
        """
        key = str(run_id)
        for _ in range(2):
            to_close: list[_ReaderEntry] = []
            entry: _ReaderEntry | None = None
            open_spec: _CanLogSpec | None = None
            with self._lock:
                if self._closed:
                    return None
                spec = self._can_logs.get(key)
                if spec is None:
                    self._detach_reader_locked(key, to_close)
                else:
                    current_id = _path_identity(spec.path)
                    cached = self._can_readers.get(key)
                    if (
                        cached is not None
                        and cached.path == spec.path
                        and cached.contract == spec.contract
                        and cached.reader.is_open
                        and cached.file_id is not None
                        and current_id is not None
                        and cached.file_id == current_id
                        and not cached.reader.has_changed_on_disk()
                    ):
                        entry = cached
                        self._can_readers.move_to_end(key)
                    else:
                        if cached is not None:
                            self._detach_reader_locked(key, to_close)
                        open_spec = spec
            self._close_entries(to_close)
            if entry is None:
                if open_spec is None:
                    return None
                from vehicle_sil_control.can_log import CanLogError, CanLogReader, verify_can_log_contract

                try:
                    new_reader = CanLogReader(open_spec.path)
                except CanLogError as exc:
                    if isinstance(exc.__cause__, FileNotFoundError):
                        with self._lock:
                            if self._closed:
                                return None
                            if self._can_logs.get(key) is not open_spec:
                                continue
                        raise CanLogError(
                            f"missing sibling CAN log sidecar {open_spec.path}: "
                            f"timeline declares can_log metadata but the sidecar file does not exist"
                        ) from exc.__cause__
                    if type(exc.__cause__).__name__ == "NativeCanLogUnavailableError":
                        raise
                    raise CanLogError(
                        f"incomplete or corrupted CAN log sidecar {open_spec.path}: {exc}"
                    ) from exc
                try:
                    verify_can_log_contract(new_reader, open_spec.contract)
                except BaseException:
                    new_reader.close()
                    raise
                new_entry = _ReaderEntry(open_spec.path, open_spec.contract, new_reader)
                evicted: list[_ReaderEntry] = []
                use_new = False
                with self._lock:
                    if not self._closed and self._can_logs.get(key) is open_spec:
                        existing = self._can_readers.get(key)
                        if (
                            existing is not None
                            and existing.path == open_spec.path
                            and existing.contract == open_spec.contract
                            and existing.reader.is_open
                            and existing.file_id is not None
                            and existing.file_id == new_entry.file_id
                            and not existing.reader.has_changed_on_disk()
                        ):
                            entry = existing
                            self._can_readers.move_to_end(key)
                        else:
                            if existing is not None:
                                evicted.append(existing)
                            self._can_readers[key] = new_entry
                            self._can_readers.move_to_end(key)
                            entry = new_entry
                            use_new = True
                            while len(self._can_readers) > self.kept:
                                _, ev = self._can_readers.popitem(last=False)
                                if ev is not new_entry:
                                    evicted.append(ev)
                self._close_entries(evicted)
                if not use_new:
                    new_entry.close()
                if entry is None:
                    return None

            with entry.lock:
                if entry.closed:
                    # Evicted or replaced concurrently between lookup and acquiring entry.lock; retry once.
                    continue
                if op == "summary":
                    return entry.reader.summary()
                if op == "query":
                    return entry.reader.query(**kwargs)
                if op == "latest":
                    return entry.latest(**kwargs)
                if op == "j1939_messages":
                    return entry.reader.j1939_messages(**kwargs, allow_unbounded=False)
                if op == "j1939_message_detail":
                    return entry.reader.j1939_message_detail(kwargs["first_seq"])
                return entry.reader.buckets(**kwargs)
        return None

    def remove_all(self) -> None:
        to_close: list[_ReaderEntry] = []
        directory: Path | None = None
        with self._lock:
            self._closed = True
            self._detach_all_readers_locked(to_close)
            self.ready.clear()
            self._summaries.clear()
            self._can_logs.clear()
            self._failed.clear()
            directory = self.directory
            self.directory = None
        self._close_entries(to_close)
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)
            if directory.exists():
                log.warning("the timeline files in %s could not all be removed: remove the directory by hand",
                            directory)


def remove_timeline_with_sidecar(path: Path | None) -> None:
    """Removes a timeline file and any sibling ``.canlog`` file (best effort)."""
    if path is None:
        return
    _remove(path)
    _remove(can_log_path_for(path))


def _remove(path: Path) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError as e:  # held open by another program (Windows): it goes with the directory at the end
        log.warning("the timeline file %s could not be removed now (%s): it is removed when the server ends",
                    path, e.strerror)
