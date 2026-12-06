"""Bounded staging store and Vector ASC export runner for saved ``.canlog`` recordings.

Exports stream through :func:`vehicle_sil_control.can_export.export_can_log` +
:class:`vehicle_sil_control.can_export.AscWriter` with ``O(page_size)`` RAM into a
private temporary directory. Failed exports remove their temporary file immediately so
no partial artifact is ever downloadable. Completed artifacts are bounded by entry count,
total disk budget, and TTL with LRU eviction and full cleanup on server shutdown.
"""

from __future__ import annotations

import hmac
import logging
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from vehicle_sil_control.can_export import AscWriter, CanExportError, export_can_log
from vehicle_sil_control.can_log import normalize_can_filter_args

if TYPE_CHECKING:
    from vehicle_sil_control.can_log import CanLogReader

    from .contracts import CanExportCreateRequest


def _same_secret(given: str, expected: str) -> bool:
    """Constant-time secret comparison tolerant of lone surrogates."""
    return hmac.compare_digest(
        given.encode("utf-8", "surrogatepass"),
        expected.encode("utf-8", "surrogatepass"),
    )

MAX_STAGED_EXPORTS: int = 8
MAX_STAGED_BYTES: int = 512 * 1024 * 1024  # 512 MiB
STAGED_TTL_S: float = 120.0

_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.asc$")
_UNSAFE_STEM_CHARS_RE = re.compile(r"[^A-Za-z0-9._-]+")
_MAX_STEM_LEN: int = 80

log = logging.getLogger("vehicle_sil_gui")


class CanExportTooLargeError(CanExportError):
    """Raised when a completed export artifact exceeds the server staging disk budget."""


def is_safe_export_filename(filename: str) -> bool:
    """Return True iff ``filename`` is a strict ASCII ``*.asc`` basename without path traversal."""
    if not filename or filename.startswith(".") or ".." in filename:
        return False
    return _SAFE_FILENAME_RE.fullmatch(filename) is not None


def sanitize_export_filename(stem: str, *, run_id: str | None = None, ext: str = "asc") -> str:
    """Build a strict ASCII ``[A-Za-z0-9._-]+.<ext>`` download filename from a run stem."""
    cleaned_stem = _UNSAFE_STEM_CHARS_RE.sub("_", stem.replace("\\", "/")).strip("._-")
    cleaned_stem = re.sub(r"\.{2,}", ".", cleaned_stem)
    if not cleaned_stem:
        cleaned_stem = "can-export"
    cleaned_stem = cleaned_stem[:_MAX_STEM_LEN].rstrip("._-") or "can-export"

    if run_id:
        cleaned_run = _UNSAFE_STEM_CHARS_RE.sub("_", run_id).strip("._-")
        cleaned_run = re.sub(r"\.{2,}", ".", cleaned_run)[:32].rstrip("._-")
        if cleaned_run and cleaned_run not in cleaned_stem:
            base = f"{cleaned_stem}-{cleaned_run}"
        else:
            base = cleaned_stem
    else:
        base = cleaned_stem

    filename = f"{base}.{ext}"
    if not is_safe_export_filename(filename):
        return f"can-export.{ext}"
    return filename


@dataclass(frozen=True)
class StagedCanExport:
    """One completed, downloadable ASC artifact held by :class:`CanExportStore`."""

    export_id: str
    run_id: str
    ticket: str
    filename: str
    path: Path
    size_bytes: int
    created_at: float
    expires_at: float


def _unlink_best_effort(path: Path) -> None:
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("staged CAN export file %s could not be removed (%s)", path, exc.strerror or exc)


class CanExportStore:
    """Thread-safe bounded temporary store for completed CAN ASC export artifacts."""

    def __init__(
        self,
        *,
        max_entries: int = MAX_STAGED_EXPORTS,
        max_bytes: int = MAX_STAGED_BYTES,
        ttl_s: float = STAGED_TTL_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be 1 or more")
        if max_bytes < 1:
            raise ValueError("max_bytes must be 1 or more")
        if ttl_s <= 0:
            raise ValueError("ttl_s must be positive")
        self._lock = threading.Lock()
        self._closed = False
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._ttl_s = ttl_s
        self._clock = clock
        self._directory: Path | None = None
        self._entries: OrderedDict[str, StagedCanExport] = OrderedDict()
        self._total_bytes = 0

    @property
    def directory(self) -> Path | None:
        with self._lock:
            return self._directory

    @property
    def max_bytes(self) -> int:
        return self._max_bytes

    def _purge_expired_locked(self, now: float, to_unlink: list[Path]) -> None:
        expired_ids = [eid for eid, entry in self._entries.items() if now >= entry.expires_at]
        for eid in expired_ids:
            entry = self._entries.pop(eid)
            self._total_bytes = max(0, self._total_bytes - entry.size_bytes)
            to_unlink.append(entry.path)

    def stage_path(self) -> Path:
        """Allocate a fresh unique staging file path inside the store's temp directory."""
        with self._lock:
            if self._closed:
                raise RuntimeError("CAN export store is closed")
            if self._directory is None:
                self._directory = Path(tempfile.mkdtemp(prefix="vehicle-sil-gui-can-exports-"))
            return self._directory / f"{secrets.token_hex(12)}.asc"

    def discard_path(self, path: Path) -> None:
        """Remove an unregistered staging file on error (best effort)."""
        _unlink_best_effort(path)

    def remove(self, export_id: str) -> bool:
        """Remove and unlink a registered export by ``export_id`` (idempotent, best effort)."""
        if not export_id:
            return False
        path: Path | None = None
        with self._lock:
            entry = self._entries.pop(export_id, None)
            if entry is not None:
                self._total_bytes = max(0, self._total_bytes - entry.size_bytes)
                path = entry.path
        if path is not None:
            _unlink_best_effort(path)
            return True
        return False

    def register(
        self,
        *,
        run_id: str,
        filename: str,
        staged_path: Path,
        size_bytes: int,
    ) -> StagedCanExport:
        """Commit a finished staging file into the bounded store, evicting expired/LRU entries."""
        if not is_safe_export_filename(filename):
            _unlink_best_effort(staged_path)
            raise ValueError(f"unsafe export filename: {filename!r}")
        if size_bytes < 0:
            _unlink_best_effort(staged_path)
            raise ValueError(f"size_bytes must be non-negative, got {size_bytes!r}")
        if size_bytes > self._max_bytes:
            _unlink_best_effort(staged_path)
            raise CanExportTooLargeError(
                f"exported file size ({size_bytes} bytes) exceeds staging budget ({self._max_bytes} bytes)"
            )

        to_unlink: list[Path] = []
        now = self._clock()
        entry = StagedCanExport(
            export_id=secrets.token_hex(12),
            run_id=run_id,
            ticket=secrets.token_urlsafe(24),
            filename=filename,
            path=staged_path,
            size_bytes=size_bytes,
            created_at=now,
            expires_at=now + self._ttl_s,
        )

        closed = False
        with self._lock:
            if self._closed:
                closed = True
            else:
                self._purge_expired_locked(now, to_unlink)
                while self._entries and (
                    len(self._entries) >= self._max_entries
                    or self._total_bytes + size_bytes > self._max_bytes
                ):
                    _, evicted = self._entries.popitem(last=False)
                    self._total_bytes = max(0, self._total_bytes - evicted.size_bytes)
                    to_unlink.append(evicted.path)
                self._entries[entry.export_id] = entry
                self._total_bytes += size_bytes

        for path in to_unlink:
            _unlink_best_effort(path)
        if closed:
            _unlink_best_effort(staged_path)
            raise RuntimeError("CAN export store is closed")
        return entry

    def get_by_id(self, run_id: str, export_id: str) -> StagedCanExport | None:
        """Look up a live export by ``(run_id, export_id)`` (updates LRU order)."""
        if not run_id or not export_id:
            return None
        to_unlink: list[Path] = []
        found: StagedCanExport | None = None
        now = self._clock()
        with self._lock:
            if not self._closed:
                self._purge_expired_locked(now, to_unlink)
                entry = self._entries.get(export_id)
                if entry is not None and entry.run_id == run_id and entry.path.is_file():
                    self._entries.move_to_end(export_id)
                    found = entry
        for path in to_unlink:
            _unlink_best_effort(path)
        return found

    def get_by_ticket(self, ticket: str, filename: str) -> StagedCanExport | None:
        """Look up a live export by constant-time ``ticket`` check and exact safe ``filename`` match."""
        if not ticket or not is_safe_export_filename(filename):
            return None
        to_unlink: list[Path] = []
        matched: StagedCanExport | None = None
        now = self._clock()
        with self._lock:
            if not self._closed:
                self._purge_expired_locked(now, to_unlink)
                for entry in self._entries.values():
                    if _same_secret(ticket, entry.ticket) and entry.filename == filename and entry.path.is_file():
                        matched = entry
                if matched is not None:
                    self._entries.move_to_end(matched.export_id)
        for path in to_unlink:
            _unlink_best_effort(path)
        return matched

    def shutdown(self) -> None:
        """Close the store and unlink every staged file and the temporary directory."""
        entries: list[StagedCanExport] = []
        directory: Path | None = None
        with self._lock:
            self._closed = True
            entries = list(self._entries.values())
            self._entries.clear()
            self._total_bytes = 0
            directory = self._directory
            self._directory = None
        for entry in entries:
            _unlink_best_effort(entry.path)
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)
            if directory.exists():
                log.warning("staged CAN export directory %s could not be fully removed", directory)


def export_saved_can_log(
    reader: CanLogReader,
    req: CanExportCreateRequest,
    staged_path: Path,
) -> tuple[dict[str, Any], dict[str, Any], int]:
    """Run streaming ASC export from a verified ``CanLogReader`` into ``staged_path``.

    Returns ``(scope_dict, sanitized_report_dict, size_bytes)``. Never leaks host
    filesystem paths (``source_path`` / ``output_path`` are strictly omitted). On any
    failure, unlinks ``staged_path`` before re-raising.
    """
    norm = normalize_can_filter_args(
        networks=req.networks,
        can_ids=req.can_ids,
        extended=req.extended,
        rtr=req.rtr,
        fd=req.fd,
        pgns=req.pgns,
        sas=req.sas,
        das=req.das,
        da_kind=req.da_kind,
        from_ns=req.from_ns,
        to_ns=req.to_ns,
        from_ms=req.from_ms,
        to_ms=req.to_ms,
        error_cls=CanExportError,
    )
    writer = AscWriter(on_unsupported=req.on_unsupported)
    try:
        report = export_can_log(
            reader,
            writer,
            staged_path,
            networks=req.networks,
            can_ids=req.can_ids,
            extended=req.extended,
            rtr=req.rtr,
            fd=req.fd,
            pgns=req.pgns,
            sas=req.sas,
            das=req.das,
            da_kind=req.da_kind,
            from_ns=req.from_ns,
            to_ns=req.to_ns,
            from_ms=req.from_ms,
            to_ms=req.to_ms,
        )
        size_bytes = staged_path.stat().st_size
    except BaseException:
        _unlink_best_effort(staged_path)
        raise

    scope_dict: dict[str, Any] = {
        "format": req.format,
        "networks": sorted(norm.networks) if norm.networks is not None else None,
        "can_ids": sorted(norm.can_ids) if norm.can_ids is not None else None,
        "extended": norm.extended,
        "rtr": norm.rtr,
        "fd": norm.fd,
        "pgns": sorted(norm.pgns) if norm.pgns is not None else None,
        "sas": sorted(norm.sas) if norm.sas is not None else None,
        "das": sorted(norm.das) if norm.das is not None else None,
        "da_kind": norm.da_kind,
        "from_ns": norm.from_ns,
        "to_ns": norm.to_ns,
        "on_unsupported": req.on_unsupported,
    }
    report_dict: dict[str, Any] = {
        "format": report.format,
        "execution": report.execution.to_dict(),
        "source_gaps": report.source_gaps.to_dict(),
        "conversion": report.conversion.to_dict(),
    }
    return scope_dict, report_dict, size_bytes
