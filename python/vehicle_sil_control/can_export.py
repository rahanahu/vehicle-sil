# SPDX-License-Identifier: MIT
"""Standard-library-only streaming exporter for vehicle-sil binary ``.canlog`` recordings.

Built strictly on top of the public :class:`~vehicle_sil_control.can_log.CanLogReader` and
:class:`~vehicle_sil_control.timeline.Timeline` APIs (zero gRPC dependencies, ``python -S`` safe,
and zero direct calls into ``_native_can_log``).

Responsibilities are cleanly separated at the :class:`CanFrame` / :class:`CanFrameWriter` boundary:

- **Reading side** (:func:`iter_can_frames`, :func:`export_can_log`): validates inputs and filter
  arguments, verifies ``.timeline.json`` sidecar ownership via :func:`open_and_verify_can_log`,
  streams filtered frames in monotonic ``seq`` order across bounded/empty pages with ``O(page_size)``
  memory, computes authoritative source-gap assessment via :func:`assess_can_log_scope_loss`,
  rejects output paths that alias input files, and commits file outputs atomically via a sibling
  staging file.
- **Formatting side** (:class:`CanFrameWriter`, built-in :class:`AscWriter`, or user-defined
  writers): receives :class:`ExportContext` once and raw :class:`CanFrame` values in order, writes
  to the provided text or binary stream, and returns :class:`WriterSummary` separating actual value
  or frame losses from structural field omissions and assumed target defaults.
"""
from __future__ import annotations

from collections import Counter
import dataclasses
import os
import pathlib
import tempfile
from typing import Any, BinaryIO, Iterator, Literal, Mapping, Protocol, Sequence, TextIO, Union

from .can_log import (
    CanLogError,
    CanLogReader,
    NetworkGapInfo,
    NormalizedCanFilter,
    SourceGapSummary,
    assess_can_log_scope_loss,
    normalize_can_filter_args,
    open_and_verify_can_log,
)
from .timeline import Timeline, TimelineError

_NS_PER_US: int = 1_000
_US_PER_S: int = 1_000_000
_INT64_MIN: int = -(1 << 63)
_INT64_MAX: int = (1 << 63) - 1
_UINT64_MAX: int = (1 << 64) - 1

_PathLike = Union[str, os.PathLike[str]]

_ASC_EPOCH_DATE: str = "Thu Jan 01 12:00:00.000 am 1970"
_CANFD_FLAG_EDL: int = 1 << 12  # Vector ASC CANFD flag bit for Extended Data Length (FD)


class CanExportError(CanLogError):
    """Raised on export validation, accounting, path-safety, or streaming failures."""


class CanExportFormatError(CanExportError):
    """Raised when a frame cannot be represented by the target format under ``on_unsupported='error'``."""


@dataclasses.dataclass(frozen=True, slots=True)
class CanFrame:
    """Canonical raw CAN frame passed across the reader -> writer boundary."""

    seq: int        # 1-based monotonic recording order
    at_ns: int      # exact virtual timestamp in nanoseconds (int64)
    network: str    # bus name from .canlog Network Table
    net_index: int  # 0-based index into ExportContext.networks
    can_id: int     # raw 11-bit (0..0x7FF) or 29-bit (0..0x1FFFFFFF) ID
    extended: bool  # True = 29-bit IDE, False = 11-bit standard
    rtr: bool       # True = Remote Transmission Request
    fd: bool        # True = CAN FD frame
    dlc: int        # raw 4-bit CAN DLC (0..15), independent of len(data)
    data: bytes     # raw payload bytes (0..64; b"" when rtr=True)


@dataclasses.dataclass(frozen=True)
class ExportContext:
    """Recording and filter metadata delivered once to a writer in ``begin()``."""

    source_path: pathlib.Path
    networks: tuple[str, ...]           # full ordered Network Table of the .canlog
    selected_networks: tuple[str, ...]  # networks in scope for this export
    retention: dict[str, Any]
    network_summaries: tuple[dict[str, Any], ...]
    filter: NormalizedCanFilter
    after_seq: int | None
    before_seq: int | None
    source_gaps: SourceGapSummary


@dataclasses.dataclass(frozen=True)
class WriterSummary:
    """Format-specific diagnostics returned by a :class:`CanFrameWriter` at ``finish()``."""

    format_name: str
    written_frames: int
    skipped_frames: int = 0
    value_losses: dict[str, int] = dataclasses.field(default_factory=dict)
    skipped_reasons: dict[str, int] = dataclasses.field(default_factory=dict)
    omitted_source_fields: tuple[str, ...] = ()
    assumed_target_defaults: tuple[str, ...] = ()
    format_metadata: dict[str, Any] = dataclasses.field(default_factory=dict)


@dataclasses.dataclass(frozen=True)
class ExecutionSummary:
    """Axis 1: execution completion and written/matched frame counts and bounds."""

    complete: bool
    matched_frames: int
    written_frames: int
    skipped_frames: int
    first_seq: int | None
    last_seq: int | None
    first_at_ns: int | None
    last_at_ns: int | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "complete": self.complete,
            "matched_frames": self.matched_frames,
            "written_frames": self.written_frames,
            "skipped_frames": self.skipped_frames,
            "first_seq": self.first_seq,
            "last_seq": self.last_seq,
            "first_at_ns": self.first_at_ns,
            "last_at_ns": self.last_at_ns,
        }


@dataclasses.dataclass(frozen=True)
class ConversionSummary:
    """Axis 3: conversion fidelity separated from structural omissions and assumed target defaults."""

    has_value_or_frame_loss: bool
    value_losses: dict[str, int]
    skipped_frames: int
    skipped_reasons: dict[str, int]
    omitted_source_fields: tuple[str, ...]
    assumed_target_defaults: tuple[str, ...]
    format_metadata: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "has_value_or_frame_loss": self.has_value_or_frame_loss,
            "value_losses": dict(self.value_losses),
            "skipped_frames": self.skipped_frames,
            "skipped_reasons": dict(self.skipped_reasons),
            "omitted_source_fields": list(self.omitted_source_fields),
            "assumed_target_defaults": list(self.assumed_target_defaults),
            "format_metadata": dict(self.format_metadata),
        }


@dataclasses.dataclass(frozen=True)
class ExportReport:
    """Three-axis authoritative export report returned by :func:`export_can_log`."""

    format: str
    source_path: str
    output_path: str | None
    execution: ExecutionSummary
    source_gaps: SourceGapSummary
    conversion: ConversionSummary

    def to_dict(self) -> dict[str, Any]:
        return {
            "format": self.format,
            "source_path": self.source_path,
            "output_path": self.output_path,
            "execution": self.execution.to_dict(),
            "source_gaps": self.source_gaps.to_dict(),
            "conversion": self.conversion.to_dict(),
        }


class CanFrameWriter(Protocol):
    """Minimal streaming writer contract for built-in and custom CAN exporters."""

    mode: Literal["text", "binary"]

    def begin(self, ctx: ExportContext, stream: Any) -> None: ...
    def write_frame(self, frame: CanFrame) -> None: ...
    def finish(self) -> WriterSummary: ...


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _validate_seq_bound(value: int | None, name: str, *, min_val: int = 0) -> int | None:
    if value is None:
        return None
    if not _is_strict_int(value) or value < min_val:
        if min_val == 1:
            raise CanExportError(f"{name} must be a positive integer, got {value!r}")
        raise CanExportError(f"{name} must be a non-negative integer, got {value!r}")
    if value > _UINT64_MAX:
        raise CanExportError(f"{name} out of uint64 range: {value!r}")
    return value


def _validate_time_bounds(norm: NormalizedCanFilter) -> None:
    if norm.from_ns is not None and not (_INT64_MIN <= norm.from_ns <= _INT64_MAX):
        raise CanExportError(f"from_ns out of int64 range: {norm.from_ns!r}")
    if norm.to_ns is not None and not (_INT64_MIN <= norm.to_ns <= _INT64_MAX):
        raise CanExportError(f"to_ns out of int64 range: {norm.to_ns!r}")


def _validate_str_tuple(raw: Any, name: str) -> tuple[str, ...]:
    if isinstance(raw, (str, bytes)) or not isinstance(raw, Sequence):
        raise CanExportError(
            f"{name} must be a sequence of strings, got {type(raw).__name__}"
        )
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise CanExportError(f"{name} entries must be strings, got {item!r}")
        out.append(item)
    return tuple(out)


def _sanitize_asc_comment(text: str) -> str:
    """Escape line-breaking characters so arbitrary network names cannot break ASC comments."""
    return (
        text.replace("\r", "\\r")
        .replace("\n", "\\n")
        .replace("\u0085", "\\x85")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _validate_count_map(raw: Mapping[str, int], name: str) -> dict[str, int]:
    if not isinstance(raw, Mapping):
        raise CanExportError(f"{name} must be a mapping of str -> int, got {type(raw).__name__}")
    out: dict[str, int] = {}
    for key, val in raw.items():
        if not isinstance(key, str) or not key:
            raise CanExportError(f"{name} keys must be non-empty strings, got {key!r}")
        if not _is_strict_int(val) or val < 0:
            raise CanExportError(f"{name}[{key!r}] must be a non-negative integer, got {val!r}")
        if val > 0:
            out[key] = val
    return out


def _normalize_path_for_compare(path_str: str, *, case_insensitive: bool) -> str:
    """Normalize a path string for cross-platform alias comparison."""
    text = path_str
    if case_insensitive:
        text = text.replace("\\", "/")
        head8 = text[:8].casefold()
        if head8 in ("//?/unc/", "//./unc/"):
            text = "//" + text[8:]
        elif text.startswith("//?/") or text.startswith("//./"):
            text = text[4:]
        is_win_abs = (
            (len(text) >= 2 and text[1] == ":" and text[0].isalpha())
            or text.startswith("//")
        )
        if not is_win_abs and not os.path.isabs(text):
            text = os.path.abspath(text).replace("\\", "/")
        prefix = ""
        if text.startswith("//"):
            prefix = "//"
            body = text[2:]
        elif len(text) >= 2 and text[1] == ":" and text[0].isalpha():
            prefix = text[:2]
            body = text[2:]
        else:
            body = text
        norm_body = os.path.normpath(body).replace("\\", "/")
        return (prefix + norm_body).casefold()
    return os.path.normpath(os.path.abspath(text))


def _paths_refer_to_same_file(
    candidate: _PathLike,
    protected: _PathLike,
    *,
    case_insensitive: bool | None = None,
) -> bool:
    """Return True if ``candidate`` resolves to or aliases ``protected``.

    Detects direct equality, relative path differences, symlinks (file or parent directory),
    hardlinks (via ``os.path.samefile``), and Windows case/separator/prefix differences.
    """
    ci = (os.name == "nt") if case_insensitive is None else case_insensitive

    try:
        if os.path.samefile(candidate, protected):
            return True
    except OSError:
        pass

    cand_raw = os.fspath(candidate)
    prot_raw = os.fspath(protected)
    if ci:
        if _normalize_path_for_compare(
            cand_raw, case_insensitive=True
        ) == _normalize_path_for_compare(prot_raw, case_insensitive=True):
            return True

    cand_real = os.path.realpath(cand_raw)
    prot_real = os.path.realpath(prot_raw)
    return _normalize_path_for_compare(
        cand_real, case_insensitive=ci
    ) == _normalize_path_for_compare(prot_real, case_insensitive=ci)


def _reject_input_alias(out_path: pathlib.Path, protected_paths: Sequence[pathlib.Path]) -> None:
    if out_path.is_dir():
        raise CanExportError(f"output path is a directory: {out_path}")
    for inp in protected_paths:
        if _paths_refer_to_same_file(out_path, inp):
            raise CanExportError(
                f"refusing to overwrite input path {inp} via output path {out_path}"
            )


def _default_posix_file_mode() -> int:
    """Return ``0o666 & ~umask`` on POSIX without mutating process state on Linux."""
    try:
        with open("/proc/self/status", "r", encoding="ascii") as fh:
            for line in fh:
                if line.startswith("Umask:"):
                    umask = int(line.split(":", 1)[1].strip(), 8)
                    return 0o666 & ~umask
    except (OSError, ValueError):
        pass
    umask = os.umask(0o022)
    os.umask(umask)
    return 0o666 & ~umask


def _is_canlog_path(path: pathlib.Path) -> bool:
    if path.name.lower().endswith(".canlog"):
        return True
    try:
        with path.open("rb") as fh:
            return fh.read(8) == b"VSLCAN01"
    except OSError:
        return False


@dataclasses.dataclass
class _ScanState:
    matched_frames: int = 0
    first_seq: int | None = None
    last_seq: int | None = None
    first_at_ns: int | None = None
    last_at_ns: int | None = None
    query_evicted: bool = False
    complete: bool = False


def iter_can_frames(
    reader: CanLogReader,
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    can_id: int | None = None,
    can_ids: Sequence[int] | None = None,
    extended: bool | None = None,
    rtr: bool | None = None,
    fd: bool | None = None,
    pgn: int | None = None,
    pgns: Sequence[int] | None = None,
    sa: int | None = None,
    sas: Sequence[int] | None = None,
    da: int | None = None,
    das: Sequence[int] | None = None,
    da_kind: Literal["specific", "global", "none"] | None = None,
    from_ns: int | None = None,
    to_ns: int | None = None,
    from_ms: float | None = None,
    to_ms: float | None = None,
    after_seq: int | None = None,
    before_seq: int | None = None,
    page_size: int = 4096,
    scan_limit_chunks: int | None = None,
    _normalized: NormalizedCanFilter | None = None,
    _state: _ScanState | None = None,
) -> Iterator[CanFrame]:
    """Stream filtered :class:`CanFrame` values in ascending ``seq`` order with ``O(page_size)`` memory.

    Reads exclusively via :meth:`CanLogReader.query` sequential paging and transparently continues
    past empty scan-limited pages until ``has_more`` is ``False``. Raises :class:`CanExportError`
    if cursor pagination stalls or frame sequence numbers are not strictly increasing.
    """
    if not isinstance(reader, CanLogReader):
        raise CanExportError(f"reader must be a CanLogReader instance, got {type(reader).__name__}")
    if not _is_strict_int(page_size) or page_size < 1:
        raise CanExportError(f"page_size must be a positive integer, got {page_size!r}")
    if scan_limit_chunks is not None and (
        not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
    ):
        raise CanExportError(
            f"scan_limit_chunks must be a non-negative integer or None, got {scan_limit_chunks!r}"
        )
    after_seq = _validate_seq_bound(after_seq, "after_seq", min_val=0)
    before_seq = _validate_seq_bound(before_seq, "before_seq", min_val=1)

    norm = (
        _normalized
        if _normalized is not None
        else normalize_can_filter_args(
            network=network,
            networks=networks,
            can_id=can_id,
            can_ids=can_ids,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            error_cls=CanExportError,
        )
    )
    _validate_time_bounds(norm)

    state = _state if _state is not None else _ScanState()
    nets = reader.networks
    net_to_idx: dict[str, int] = {}
    for i, name in enumerate(nets):
        net_to_idx.setdefault(name, i)
    net_to_idx_get = net_to_idx.get
    fromhex = bytes.fromhex
    frame_cls = CanFrame

    def _generate() -> Iterator[CanFrame]:
        if norm.impossible or (
            norm.networks is not None and not any(n in net_to_idx for n in norm.networks)
        ):
            state.complete = True
            return

        cur_after = after_seq
        prev_seq: int | None = after_seq

        while True:
            page = reader.query(
                _normalized=norm,
                direction="forward",
                after_seq=cur_after,
                before_seq=before_seq,
                limit=page_size,
                scan_limit_chunks=scan_limit_chunks,
            )
            if page["requested_evicted"]:
                state.query_evicted = True

            items = page["items"]
            has_more = bool(page["has_more"])

            for fr in items:
                seq = fr["seq"]
                if prev_seq is not None and seq <= prev_seq:
                    raise CanExportError(
                        f"non-monotonic frame seq from reader: {seq} after {prev_seq}"
                    )
                prev_seq = seq
                at_ns = fr["at_ns"]
                if state.first_seq is None:
                    state.first_seq = seq
                    state.first_at_ns = at_ns
                state.last_seq = seq
                state.last_at_ns = at_ns
                state.matched_frames += 1
                net_name = fr["network"]
                data_hex = fr["data"]
                yield frame_cls(
                    seq=seq,
                    at_ns=at_ns,
                    network=net_name,
                    net_index=net_to_idx_get(net_name, 0),
                    can_id=fr["id"],
                    extended=fr["extended"],
                    rtr=fr["rtr"],
                    fd=fr["fd"],
                    dlc=fr["dlc"],
                    data=fromhex(data_hex) if data_hex else b"",
                )

            if not has_more:
                state.complete = True
                return
            cursor_seq = page["cursor_seq"]
            if cursor_seq is None or (cur_after is not None and cursor_seq <= cur_after):
                raise CanExportError(
                    f"pagination cursor stalled (after_seq={cur_after}, cursor_seq={cursor_seq})"
                )
            cur_after = int(cursor_seq)

    return _generate()


def export_can_log(
    source: Union[CanLogReader, Timeline, _PathLike],
    writer: CanFrameWriter,
    output: Union[_PathLike, TextIO, BinaryIO],
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    can_id: int | None = None,
    can_ids: Sequence[int] | None = None,
    extended: bool | None = None,
    rtr: bool | None = None,
    fd: bool | None = None,
    pgn: int | None = None,
    pgns: Sequence[int] | None = None,
    sa: int | None = None,
    sas: Sequence[int] | None = None,
    da: int | None = None,
    das: Sequence[int] | None = None,
    da_kind: Literal["specific", "global", "none"] | None = None,
    from_ns: int | None = None,
    to_ns: int | None = None,
    from_ms: float | None = None,
    to_ms: float | None = None,
    after_seq: int | None = None,
    before_seq: int | None = None,
    page_size: int = 4096,
    scan_limit_chunks: int | None = None,
) -> ExportReport:
    """Export filtered CAN frames from a ``.canlog``, verified ``.timeline.json``, or :class:`CanLogReader`.

    When ``output`` is a filesystem path, rejects paths aliasing the input (including the referenced
    ``.canlog`` sidecar of a ``.timeline.json``), writes to a sibling temporary file in the same
    directory, flushes and closes it, and atomically replaces ``output`` via ``os.replace``. Any
    failure removes the temporary file and leaves any existing destination file untouched.
    """
    writer_mode = getattr(writer, "mode", None)
    if writer_mode not in ("text", "binary"):
        raise CanExportError(f"writer.mode must be 'text' or 'binary', got {writer_mode!r}")
    if not _is_strict_int(page_size) or page_size < 1:
        raise CanExportError(f"page_size must be a positive integer, got {page_size!r}")
    if scan_limit_chunks is not None and (
        not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
    ):
        raise CanExportError(
            f"scan_limit_chunks must be a non-negative integer or None, got {scan_limit_chunks!r}"
        )
    after_seq = _validate_seq_bound(after_seq, "after_seq", min_val=0)
    before_seq = _validate_seq_bound(before_seq, "before_seq", min_val=1)

    norm = normalize_can_filter_args(
        network=network,
        networks=networks,
        can_id=can_id,
        can_ids=can_ids,
        extended=extended,
        rtr=rtr,
        fd=fd,
        pgn=pgn,
        pgns=pgns,
        sa=sa,
        sas=sas,
        da=da,
        das=das,
        da_kind=da_kind,
        from_ns=from_ns,
        to_ns=to_ns,
        from_ms=from_ms,
        to_ms=to_ms,
        error_cls=CanExportError,
    )
    _validate_time_bounds(norm)

    is_path = isinstance(output, (str, os.PathLike))
    out_path = pathlib.Path(output) if is_path else None

    owned_reader: CanLogReader | None = None
    try:
        protected_paths: list[pathlib.Path] = []
        if isinstance(source, CanLogReader):
            reader = source
            protected_paths.append(reader.path)
            if out_path is not None:
                _reject_input_alias(out_path, protected_paths)
        elif isinstance(source, Timeline):
            if source.source_path is not None:
                protected_paths.append(source.source_path)
            can_log_meta = source.can_log
            can_log_path = source.can_log_path
            if can_log_meta is None or can_log_path is None:
                raise CanExportError(
                    "timeline does not declare binary can_log metadata with a sibling .canlog path"
                )
            protected_paths.append(can_log_path)
            if out_path is not None:
                _reject_input_alias(out_path, protected_paths)
            try:
                tl_reader = source._get_can_log_reader()
            except TimelineError as exc:
                raise CanExportError(str(exc)) from exc
            if tl_reader is None:
                raise CanExportError(
                    "timeline does not declare binary can_log metadata with a sibling .canlog path"
                )
            reader = tl_reader
        else:
            src_path = pathlib.Path(source)
            protected_paths.append(src_path)
            if out_path is not None:
                _reject_input_alias(out_path, protected_paths)
            if _is_canlog_path(src_path):
                owned_reader = CanLogReader(src_path)
                reader = owned_reader
            else:
                try:
                    with Timeline.load(src_path) as tl:
                        can_log_meta = tl.can_log
                        can_log_path = tl.can_log_path
                except TimelineError as exc:
                    raise CanExportError(str(exc)) from exc
                if can_log_meta is None or can_log_path is None:
                    raise CanExportError(
                        f"timeline {src_path} does not declare binary can_log metadata"
                    )
                protected_paths.append(can_log_path)
                if out_path is not None:
                    _reject_input_alias(out_path, protected_paths)
                owned_reader = open_and_verify_can_log(can_log_path, can_log_meta)
                reader = owned_reader

        summary = reader.summary()
        prelim_gaps = assess_can_log_scope_loss(
            summary,
            networks=norm.networks,
            from_ns=norm.from_ns,
            to_ns=norm.to_ns,
            after_seq=after_seq,
            before_seq=before_seq,
        )
        all_nets = reader.networks
        selected_nets = (
            tuple(n for n in all_nets if n in norm.networks)
            if norm.networks is not None
            else all_nets
        )
        ctx = ExportContext(
            source_path=reader.path,
            networks=all_nets,
            selected_networks=selected_nets,
            retention=dict(summary["retention"]),
            network_summaries=tuple(dict(n) for n in summary.get("networks", [])),
            filter=norm,
            after_seq=after_seq,
            before_seq=before_seq,
            source_gaps=prelim_gaps,
        )

        state = _ScanState()
        tmp_path: pathlib.Path | None = None
        if out_path is not None:
            out_path.parent.mkdir(parents=True, exist_ok=True)
            is_binary = writer_mode == "binary"
            fh: Any = tempfile.NamedTemporaryFile(
                mode="wb" if is_binary else "w",
                encoding=None if is_binary else "utf-8",
                newline=None if is_binary else "\n",
                dir=out_path.parent,
                prefix=".vsl-export.",
                suffix=".tmp",
                delete=False,
            )
            tmp_path = pathlib.Path(fh.name)
        else:
            fh = output

        try:
            writer.begin(ctx, fh)
            for frame in iter_can_frames(
                reader,
                after_seq=after_seq,
                before_seq=before_seq,
                page_size=page_size,
                scan_limit_chunks=scan_limit_chunks,
                _normalized=norm,
                _state=state,
            ):
                writer.write_frame(frame)
            wsum = writer.finish()

            if not isinstance(wsum, WriterSummary):
                raise CanExportError(
                    f"writer.finish() must return WriterSummary, got {type(wsum).__name__}"
                )
            if not _is_strict_int(wsum.written_frames) or wsum.written_frames < 0:
                raise CanExportError(
                    f"writer.finish() written_frames must be a non-negative integer, got {wsum.written_frames!r}"
                )
            if not _is_strict_int(wsum.skipped_frames) or wsum.skipped_frames < 0:
                raise CanExportError(
                    f"writer.finish() skipped_frames must be a non-negative integer, got {wsum.skipped_frames!r}"
                )
            if wsum.written_frames + wsum.skipped_frames != state.matched_frames:
                raise CanExportError(
                    f"exporter frame accounting mismatch: matched={state.matched_frames}, "
                    f"written={wsum.written_frames}, skipped={wsum.skipped_frames}"
                )

            value_losses = _validate_count_map(wsum.value_losses, "value_losses")
            skipped_reasons = _validate_count_map(wsum.skipped_reasons, "skipped_reasons")
            omitted_source_fields = _validate_str_tuple(
                wsum.omitted_source_fields, "omitted_source_fields"
            )
            assumed_target_defaults = _validate_str_tuple(
                wsum.assumed_target_defaults, "assumed_target_defaults"
            )
            if wsum.skipped_frames == 0 and skipped_reasons:
                raise CanExportError(
                    f"writer reported skipped_reasons {skipped_reasons} with skipped_frames=0"
                )
            if wsum.skipped_frames > 0 and skipped_reasons and sum(skipped_reasons.values()) != wsum.skipped_frames:
                raise CanExportError(
                    f"skipped_reasons total ({sum(skipped_reasons.values())}) != skipped_frames ({wsum.skipped_frames})"
                )

            final_gaps = assess_can_log_scope_loss(
                summary,
                networks=norm.networks,
                from_ns=norm.from_ns,
                to_ns=norm.to_ns,
                after_seq=after_seq,
                before_seq=before_seq,
                query_requested_evicted=state.query_evicted,
            )

            fh.flush()
            if out_path is not None and tmp_path is not None:
                if os.name != "nt":
                    os.fchmod(fh.fileno(), _default_posix_file_mode())
                fh.close()
                os.replace(tmp_path, out_path)
                tmp_path = None
        except BaseException:
            if out_path is not None:
                try:
                    fh.close()
                except Exception:
                    pass
                if tmp_path is not None:
                    try:
                        tmp_path.unlink(missing_ok=True)
                    except OSError:
                        pass
            raise

        execution = ExecutionSummary(
            complete=state.complete,
            matched_frames=state.matched_frames,
            written_frames=wsum.written_frames,
            skipped_frames=wsum.skipped_frames,
            first_seq=state.first_seq,
            last_seq=state.last_seq,
            first_at_ns=state.first_at_ns,
            last_at_ns=state.last_at_ns,
        )
        conversion = ConversionSummary(
            has_value_or_frame_loss=bool(value_losses) or wsum.skipped_frames > 0,
            value_losses=value_losses,
            skipped_frames=wsum.skipped_frames,
            skipped_reasons=skipped_reasons,
            omitted_source_fields=omitted_source_fields,
            assumed_target_defaults=assumed_target_defaults,
            format_metadata=dict(wsum.format_metadata),
        )
        return ExportReport(
            format=wsum.format_name,
            source_path=str(reader.path),
            output_path=str(out_path) if out_path is not None else None,
            execution=execution,
            source_gaps=final_gaps,
            conversion=conversion,
        )
    finally:
        if owned_reader is not None:
            owned_reader.close()


class AscWriter:
    """Vector ASC (``.asc``) text exporter verified with ``python-can`` ``ASCReader``.

    - Maps ``.canlog`` Network Table indices ``0..N-1`` deterministically to 1-based ASC channels
      ``1..N`` and records the mapping in header comments and ``format_metadata["channel_map"]``.
    - Uses a deterministic epoch header date (``Thu Jan 01 12:00:00.000 am 1970``) so identical
      ``.canlog`` inputs produce byte-identical ``.asc`` outputs.
    - Separates actual conversion value/frame losses (e.g. ``timestamp_sub_us_rounded``,
      ``classic_dlc_len_mismatch``, skipped unsupported frames) from structural omissions
      (``seq``, ``network_name_per_frame``) and target defaults absent from ``.canlog`` v1
      (``header_epoch_date``, ``direction_rx``, and ``can_fd_brs_esi_zero`` when CAN FD frames
      are written).

    Compatibility note: verified by independent readback with ``python-can`` ``ASCReader``;
    not verified on real Vector CANalyzer / CANoe installations.
    """

    mode: Literal["text", "binary"] = "text"

    def __init__(self, *, on_unsupported: Literal["error", "skip"] = "error") -> None:
        if on_unsupported not in ("error", "skip"):
            raise ValueError(f"on_unsupported must be 'error' or 'skip', got {on_unsupported!r}")
        self._on_unsupported = on_unsupported
        self._stream: TextIO | None = None
        self._channel_map: dict[int, str] = {}
        self._written = 0
        self._fd_written = 0
        self._skipped = 0
        self._value_losses: Counter[str] = Counter()
        self._skipped_reasons: Counter[str] = Counter()

    def begin(self, ctx: ExportContext, stream: TextIO) -> None:
        self._stream = stream
        self._channel_map = {i + 1: name for i, name in enumerate(ctx.networks)}
        self._written = 0
        self._fd_written = 0
        self._skipped = 0
        self._value_losses.clear()
        self._skipped_reasons.clear()

        lines = [
            f"date {_ASC_EPOCH_DATE}\n",
            "base hex  timestamps absolute\n",
            "internal events logged\n",
            "// version 8.1.0\n",
            "// source: vehicle-sil .canlog v1 (virtual time, passive RX observer)\n",
        ]
        if self._channel_map:
            mapping = ", ".join(
                f"{ch}={_sanitize_asc_comment(name)}" for ch, name in self._channel_map.items()
            )
            lines.append(f"// channel-map: {mapping}\n")
        if not ctx.source_gaps.clean_close:
            lines.append(
                "// WARNING: source .canlog was not cleanly closed (tail may be truncated)\n"
            )
        if ctx.source_gaps.requested_evicted:
            parts = [
                f"{_sanitize_asc_comment(n.network)}(dropped={n.dropped_frames})"
                for n in ctx.source_gaps.affected_networks
                if n.evicted_in_scope
            ]
            detail = (
                ", ".join(parts)
                if parts
                else f"total_dropped={ctx.source_gaps.recording_dropped_frames}"
            )
            lines.append(
                f"// WARNING: requested range may have evicted frames from ring buffer: {detail}\n"
            )
        if ctx.source_gaps.matching_networks_have_untimed_drops:
            lines.append(
                f"// WARNING: matching network(s) recorded "
                f"{ctx.source_gaps.matching_networks_untimed_dropped} untimed dropped frames "
                f"(timestamp unknown)\n"
            )
        lines.append(f"Begin Triggerblock {_ASC_EPOCH_DATE}\n")
        stream.writelines(lines)

    def _handle_unsupported(self, reason: str, detail: str) -> None:
        if self._on_unsupported == "error":
            raise CanExportFormatError(f"ASC cannot represent frame ({reason}): {detail}")
        self._skipped += 1
        self._skipped_reasons[reason] += 1

    def write_frame(self, frame: CanFrame) -> None:
        assert self._stream is not None
        if frame.at_ns < 0:
            self._handle_unsupported("negative_timestamp", f"seq={frame.seq} at_ns={frame.at_ns}")
            return
        if frame.fd and frame.rtr:
            self._handle_unsupported("can_fd_rtr_invalid", f"seq={frame.seq} id=0x{frame.can_id:X}")
            return

        # Integer nanosecond -> microsecond conversion (half-up rounding, zero float drift).
        if frame.at_ns % _NS_PER_US != 0:
            self._value_losses["timestamp_sub_us_rounded"] += 1
        total_us = (frame.at_ns + (_NS_PER_US // 2)) // _NS_PER_US
        sec, usec = divmod(total_us, _US_PER_S)

        ch = frame.net_index + 1
        arb_id = f"{frame.can_id:X}x" if frame.extended else f"{frame.can_id:X}"

        if frame.fd:
            data_hex = frame.data.hex(" ").upper()
            dlen = len(frame.data)
            data_part = f" {data_hex}" if data_hex else ""
            line = (
                f"{sec:4d}.{usec:06d} CANFD {ch:>3d} Rx   {arb_id:>8}  "
                f"{'':>32} 0 0 {frame.dlc:x} {dlen:>2d}{data_part} "
                f"       0    0 {_CANFD_FLAG_EDL:>8X}        0        0        0        0        0\n"
            )
            self._fd_written += 1
        elif frame.rtr:
            line = f"{sec:4d}.{usec:06d} {ch}  {arb_id:<15} Rx   r {frame.dlc:x}\n"
        else:
            dlen = len(frame.data)
            if frame.dlc != dlen:
                self._value_losses["classic_dlc_len_mismatch"] += 1
            data_hex = frame.data.hex(" ").upper()
            if data_hex:
                line = f"{sec:4d}.{usec:06d} {ch}  {arb_id:<15} Rx   d {frame.dlc:x} {data_hex}\n"
            else:
                line = f"{sec:4d}.{usec:06d} {ch}  {arb_id:<15} Rx   d {frame.dlc:x}\n"

        self._stream.write(line)
        self._written += 1

    def finish(self) -> WriterSummary:
        assert self._stream is not None
        self._stream.write("End TriggerBlock\n")
        defaults: list[str] = ["header_epoch_date"]
        if self._written > 0:
            defaults.append("direction_rx")
        if self._fd_written > 0:
            defaults.append("can_fd_brs_esi_zero")
        return WriterSummary(
            format_name="asc",
            written_frames=self._written,
            skipped_frames=self._skipped,
            value_losses=dict(self._value_losses),
            skipped_reasons=dict(self._skipped_reasons),
            omitted_source_fields=("seq", "network_name_per_frame"),
            assumed_target_defaults=tuple(defaults),
            format_metadata={
                "channel_map": {str(ch): name for ch, name in self._channel_map.items()}
            },
        )


__all__ = [
    "AscWriter",
    "CanExportError",
    "CanExportFormatError",
    "CanFrame",
    "CanFrameWriter",
    "ConversionSummary",
    "ExecutionSummary",
    "ExportContext",
    "ExportReport",
    "NetworkGapInfo",
    "SourceGapSummary",
    "WriterSummary",
    "assess_can_log_scope_loss",
    "export_can_log",
    "iter_can_frames",
]
