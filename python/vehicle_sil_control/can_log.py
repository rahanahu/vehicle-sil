# SPDX-License-Identifier: MIT
"""Standard-library-only reader for vehicle-sil binary CAN log files (``.canlog``, format 1).

Reads chunked binary CAN recordings produced by ``vehicle_sil_launch`` (and C++
``vehicle_sil::scenario::CanRingLog``) with single-read index loading, SplitMix64
Bloom / exact SA chunk pruning, CRC-32 verification, unclean-close forward chunk
recovery, monotonic ``frame_seq`` cursor paging, and time-bucket density aggregation.

Uses only the Python standard library (safe under ``python -S``).
"""
from __future__ import annotations

import bisect
import dataclasses
import math
import os
import pathlib
import struct
import zlib
from typing import Any, BinaryIO, Literal, Sequence, Union

CAN_LOG_MAGIC: bytes = b"VSLCAN01"
CAN_LOG_FOOTER_MAGIC: bytes = b"VSLEND01"
CAN_LOG_CHUNK_MAGIC: bytes = b"CHNK"
CAN_LOG_FORMAT_VERSION: int = 1

FILE_HEADER_SIZE: int = 64
FILE_FOOTER_SIZE: int = 64
CHUNK_HEADER_SIZE: int = 192
DROP_ENTRY_SIZE: int = 40
FRAME_HEADER_SIZE: int = 16

FILE_FLAG_LITTLE_ENDIAN: int = 1 << 0
FOOTER_FLAG_CLEAN_CLOSE: int = 1 << 0

CODEC_NONE: int = 0
CODEC_LZ4_BLOCK: int = 1
CODEC_ZLIB_DEFLATE: int = 2

CHUNK_FLAG_HAS_STD: int = 1 << 0
CHUNK_FLAG_HAS_EXT: int = 1 << 1
CHUNK_FLAG_HAS_RTR: int = 1 << 2
CHUNK_FLAG_HAS_FD: int = 1 << 3
CHUNK_FLAG_HAS_HIGH_NET_IDX: int = 1 << 4

FRAME_FLAG_EXTENDED: int = 1 << 4
FRAME_FLAG_RTR: int = 1 << 5
FRAME_FLAG_FD: int = 1 << 6

_MASK64: int = 0xFFFFFFFFFFFFFFFF
_NS_PER_MS: int = 1_000_000
MAX_SCAN_LIMIT_CHUNKS: int = 256

_FILE_HEADER_STRUCT = struct.Struct("<8sHHIQIIQQ16s")
_FILE_FOOTER_STRUCT = struct.Struct("<QQIIQQQQ8s")
_CHUNK_HEADER_STRUCT = struct.Struct("<4sBBHQIIIIqqQQ8Q4Q4Q")
_DROP_ENTRY_STRUCT = struct.Struct("<QQQqq")
_FRAME_PREFIX_STRUCT = struct.Struct("<qIHBB")

assert _FILE_HEADER_STRUCT.size == FILE_HEADER_SIZE
assert _FILE_FOOTER_STRUCT.size == FILE_FOOTER_SIZE
assert _CHUNK_HEADER_STRUCT.size == CHUNK_HEADER_SIZE
assert _DROP_ENTRY_STRUCT.size == DROP_ENTRY_SIZE
assert _FRAME_PREFIX_STRUCT.size == FRAME_HEADER_SIZE

_PathLike = Union[str, os.PathLike[str]]


class CanLogError(ValueError):
    """Raised when a ``.canlog`` file is invalid/corrupt or a query argument is out of range."""


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _align8(offset: int) -> int:
    return (offset + 7) & ~7


def _format_can_id_hex(can_id: int, extended: bool) -> str:
    return f"0x{can_id:08X}" if extended else f"0x{can_id:03X}"


def _decode_j1939_id(can_id: int) -> dict[str, Any]:
    priority = (can_id >> 26) & 0x7
    edp = (can_id >> 25) & 0x1
    dp = (can_id >> 24) & 0x1
    pf = (can_id >> 16) & 0xFF
    ps = (can_id >> 8) & 0xFF
    sa = can_id & 0xFF
    pdu1 = pf < 240
    pgn = (edp << 17) | (dp << 16) | (pf << 8) | (0 if pdu1 else ps)
    da: int | None = ps if pdu1 else None
    da_hex: str | None = f"0x{ps:02X}" if pdu1 else None
    da_kind: Literal["specific", "global", "none"] = (
        ("global" if ps == 0xFF else "specific") if pdu1 else "none"
    )
    return {
        "priority": priority,
        "pgn": pgn,
        "pgn_hex": f"0x{pgn:04X}",
        "sa": sa,
        "sa_hex": f"0x{sa:02X}",
        "da": da,
        "da_hex": da_hex,
        "da_kind": da_kind,
        "pdu1": pdu1,
    }


def splitmix64(x: int) -> int:
    """Canonical 64-bit SplitMix64 hash matching C++ ``vehicle_sil::scenario::can_log``."""
    x = (x + 0x9E3779B97F4A7C15) & _MASK64
    x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & _MASK64
    x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & _MASK64
    return (x ^ (x >> 31)) & _MASK64


def id_bloom_bits(can_id: int, extended: bool) -> tuple[int, int, int]:
    """Return the three 512-bit ``id_bloom`` bit indices for ``(extended, can_id)``."""
    key = ((1 << 32) if extended else 0) | (can_id & 0x1FFFFFFF)
    h = splitmix64(key)
    return (h & 511, (h >> 9) & 511, (h >> 18) & 511)


def pgn_bloom_bits(pgn: int) -> tuple[int, int, int]:
    """Return the three 256-bit ``pgn_bloom`` bit indices for a 18-bit J1939 ``pgn``."""
    h = splitmix64(pgn & 0x3FFFF)
    return (h & 255, (h >> 8) & 255, (h >> 16) & 255)


def _bloom_contains(words: tuple[int, ...], bits: tuple[int, int, int]) -> bool:
    for b in bits:
        if ((words[b >> 6] >> (b & 63)) & 1) == 0:
            return False
    return True


def _sa_bitmap_contains(words: tuple[int, ...], sa: int) -> bool:
    return ((words[sa >> 6] >> (sa & 63)) & 1) != 0


def can_log_path_for(timeline_path: _PathLike) -> pathlib.Path:
    """Derive the sidecar ``.canlog`` path from a timeline path.

    Replaces a trailing ``.json`` suffix with ``.canlog`` (e.g.
    ``brake.timeline.json`` -> ``brake.timeline.canlog``), or appends ``.canlog``
    otherwise.
    """
    path = pathlib.Path(timeline_path)
    name = path.name
    if name.lower().endswith(".json"):
        return path.with_name(name[:-5] + ".canlog")
    return path.with_name(name + ".canlog")


def _ms_to_ns(value: Any, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CanLogError(f"{name} must be a finite number, got {value!r}")
    if isinstance(value, int):
        return value * _NS_PER_MS
    if not math.isfinite(value):
        raise CanLogError(f"{name} must be a finite number, got {value!r}")
    scaled = value * _NS_PER_MS
    if not math.isfinite(scaled):
        raise CanLogError(f"{name} is out of range, got {value!r}")
    return int(round(scaled))


def _validate_ns(value: Any, name: str) -> int:
    if not _is_strict_int(value):
        raise CanLogError(f"{name} must be an integer, got {value!r}")
    return value


def _resolve_time_bound(
    *,
    ns_val: int | None,
    ms_val: float | None,
    ns_name: str,
    ms_name: str,
) -> int | None:
    if ns_val is not None and ms_val is not None:
        raise CanLogError(f"cannot specify both {ns_name} and {ms_name}")
    if ns_val is not None:
        return _validate_ns(ns_val, ns_name)
    if ms_val is not None:
        return _ms_to_ns(ms_val, ms_name)
    return None


def _normalize_str_set(
    single: Union[str, Sequence[str], None],
    plural: Union[str, Sequence[str], None],
    single_name: str,
    plural_name: str,
) -> set[str] | None:
    if single is not None and plural is not None:
        raise CanLogError(f"cannot specify both {single_name} and {plural_name}")
    raw = single if single is not None else plural
    if raw is None:
        return None
    if isinstance(raw, str):
        return {raw}
    if isinstance(raw, Sequence):
        out: set[str] = set()
        for item in raw:
            if not isinstance(item, str):
                raise CanLogError(f"{plural_name} entries must be strings, got {item!r}")
            out.add(item)
        return out
    raise CanLogError(
        f"{plural_name} must be a string, sequence of strings, or None, got {type(raw).__name__}"
    )


def _normalize_int_set(
    single: int | None,
    plural: Sequence[int] | None,
    single_name: str,
    plural_name: str,
    max_val: int,
) -> set[int] | None:
    if single is not None and plural is not None:
        raise CanLogError(f"cannot specify both {single_name} and {plural_name}")
    if single is not None:
        if not _is_strict_int(single) or single < 0 or single > max_val:
            raise CanLogError(
                f"{single_name} must be an integer in 0..{max_val:#x}, got {single!r}"
            )
        return {single}
    if plural is None:
        return None
    if isinstance(plural, (str, bytes)) or not isinstance(plural, Sequence):
        raise CanLogError(f"{plural_name} must be a sequence of integers, got {type(plural).__name__}")
    out: set[int] = set()
    for item in plural:
        if not _is_strict_int(item) or item < 0 or item > max_val:
            raise CanLogError(
                f"{plural_name} entries must be integers in 0..{max_val:#x}, got {item!r}"
            )
        out.add(item)
    return out


@dataclasses.dataclass(frozen=True)
class ChunkMeta:
    """Parsed 192-byte chunk header metadata."""

    codec: int
    chunk_flags: int
    first_seq: int
    frame_count: int
    payload_size: int
    uncompressed_size: int
    payload_crc32: int
    min_at_ns: int
    max_at_ns: int
    net_mask: int
    file_offset: int
    id_bloom: tuple[int, ...]
    pgn_bloom: tuple[int, ...]
    sa_bitmap: tuple[int, ...]

    @property
    def last_seq(self) -> int:
        """Inclusive 1-based sequence number of the last frame in this chunk."""
        return self.first_seq + self.frame_count - 1


@dataclasses.dataclass(frozen=True)
class NetworkDropStats:
    """Per-network counters and dropped-interval bounds from the drop table."""

    name: str
    total_frames: int
    dropped_frames: int
    untimed_dropped: int
    dropped_from_ns: int | None
    dropped_before_ns: int | None

    def to_dict(self) -> dict[str, Any]:
        """Serialize per-network counters to a JSON-compatible dictionary."""
        return {
            "name": self.name,
            "total_frames": self.total_frames,
            "dropped_frames": self.dropped_frames,
            "untimed_dropped": self.untimed_dropped,
            "dropped_from_ns": self.dropped_from_ns,
            "dropped_before_ns": self.dropped_before_ns,
            "dropped_from_ms": (
                self.dropped_from_ns / _NS_PER_MS if self.dropped_from_ns is not None else None
            ),
            "dropped_before_ms": (
                self.dropped_before_ns / _NS_PER_MS if self.dropped_before_ns is not None else None
            ),
        }


@dataclasses.dataclass(frozen=True)
class _CompiledFilter:
    net_indices: frozenset[int] | None
    net_mask_low: int
    has_high_net_filter: bool
    impossible: bool
    can_ids: frozenset[int] | None
    id_bloom_candidates: tuple[tuple[tuple[int, int, int], ...], ...]
    extended: bool | None
    rtr: bool | None
    fd: bool | None
    pgns: frozenset[int] | None
    pgn_bloom_candidates: tuple[tuple[int, int, int], ...]
    sas: frozenset[int] | None
    das: frozenset[int] | None
    da_kind: Literal["specific", "global", "none"] | None
    need_j1939: bool
    from_ns: int | None
    to_ns: int | None

    @property
    def is_unfiltered(self) -> bool:
        return (
            self.net_indices is None
            and self.can_ids is None
            and self.extended is None
            and self.rtr is None
            and self.fd is None
            and not self.need_j1939
        )

    def chunk_may_match(self, chunk: ChunkMeta) -> bool:
        if self.impossible:
            return False
        if self.from_ns is not None and chunk.max_at_ns < self.from_ns:
            return False
        if self.to_ns is not None and chunk.min_at_ns > self.to_ns:
            return False
        if self.net_indices is not None:
            low_hit = (chunk.net_mask & self.net_mask_low) != 0
            high_hit = self.has_high_net_filter and bool(chunk.chunk_flags & CHUNK_FLAG_HAS_HIGH_NET_IDX)
            if not (low_hit or high_hit):
                return False
        if (self.extended is True or self.need_j1939) and not (chunk.chunk_flags & CHUNK_FLAG_HAS_EXT):
            return False
        if self.extended is False and not (chunk.chunk_flags & CHUNK_FLAG_HAS_STD):
            return False
        if self.rtr is True and not (chunk.chunk_flags & CHUNK_FLAG_HAS_RTR):
            return False
        if self.fd is True and not (chunk.chunk_flags & CHUNK_FLAG_HAS_FD):
            return False
        if self.id_bloom_candidates:
            # At least one requested CAN ID must pass the 512-bit id_bloom (std or ext variant).
            matched_any = False
            for variants in self.id_bloom_candidates:
                for bits in variants:
                    if _bloom_contains(chunk.id_bloom, bits):
                        matched_any = True
                        break
                if matched_any:
                    break
            if not matched_any:
                return False
        if self.pgn_bloom_candidates:
            if not any(_bloom_contains(chunk.pgn_bloom, bits) for bits in self.pgn_bloom_candidates):
                return False
        if self.sas is not None:
            if not any(_sa_bitmap_contains(chunk.sa_bitmap, sa) for sa in self.sas):
                return False
        return True

    def matches_record(
        self,
        at_ns: int,
        can_id: int,
        net_idx: int,
        extended: bool,
        rtr: bool,
        fd: bool,
    ) -> bool:
        if self.from_ns is not None and at_ns < self.from_ns:
            return False
        if self.to_ns is not None and at_ns > self.to_ns:
            return False
        if self.net_indices is not None and net_idx not in self.net_indices:
            return False
        if self.extended is not None and extended is not self.extended:
            return False
        if self.rtr is not None and rtr is not self.rtr:
            return False
        if self.fd is not None and fd is not self.fd:
            return False
        if self.can_ids is not None and can_id not in self.can_ids:
            return False
        if self.need_j1939:
            if not extended:
                return False
            pf = (can_id >> 16) & 0xFF
            ps = (can_id >> 8) & 0xFF
            r_dp = (can_id >> 24) & 0x3
            pdu1 = pf < 240
            if self.pgns is not None:
                pgn = (r_dp << 16) | (pf << 8) | (0 if pdu1 else ps)
                if pgn not in self.pgns:
                    return False
            if self.sas is not None and (can_id & 0xFF) not in self.sas:
                return False
            if self.das is not None:
                if not pdu1 or ps not in self.das:
                    return False
            if self.da_kind is not None:
                kind = ("global" if ps == 0xFF else "specific") if pdu1 else "none"
                if kind != self.da_kind:
                    return False
        return True


def _parse_chunk_header(buf: bytes | memoryview, offset: int = 0, *, fallback_offset: int | None = None) -> ChunkMeta:
    fields = _CHUNK_HEADER_STRUCT.unpack_from(buf, offset)
    magic = fields[0]
    if magic != CAN_LOG_CHUNK_MAGIC:
        raise CanLogError(f"invalid chunk magic {magic!r} at offset {offset}")
    codec = fields[1]
    chunk_flags = fields[2]
    first_seq = fields[4]
    frame_count = fields[5]
    payload_size = fields[6]
    uncompressed_size = fields[7]
    payload_crc32 = fields[8]
    min_at_ns = fields[9]
    max_at_ns = fields[10]
    net_mask = fields[11]
    file_offset = fields[12] if fallback_offset is None else fallback_offset
    id_bloom = fields[13:21]
    pgn_bloom = fields[21:25]
    sa_bitmap = fields[25:29]
    if frame_count < 1:
        raise CanLogError(f"chunk at offset {file_offset} has invalid frame_count={frame_count}")
    if first_seq < 1:
        raise CanLogError(f"chunk at offset {file_offset} has invalid first_seq={first_seq}")
    return ChunkMeta(
        codec=codec,
        chunk_flags=chunk_flags,
        first_seq=first_seq,
        frame_count=frame_count,
        payload_size=payload_size,
        uncompressed_size=uncompressed_size,
        payload_crc32=payload_crc32,
        min_at_ns=min_at_ns,
        max_at_ns=max_at_ns,
        net_mask=net_mask,
        file_offset=file_offset,
        id_bloom=id_bloom,
        pgn_bloom=pgn_bloom,
        sa_bitmap=sa_bitmap,
    )


class CanLogReader:
    """Reader and query engine for ``vehicle-sil`` binary ``.canlog`` files (format 1).

    Opens the file once, reads the 64-byte header, network table, 64-byte footer,
    EOF chunk index, and per-network drop table into memory for fast metadata-driven
    chunk skipping. If a file was truncated before the footer was written, falls back
    to forward chunk recovery and sets ``clean_close = False``.
    """

    def __init__(self, path: _PathLike) -> None:
        """Open and validate a ``.canlog`` file at ``path``."""
        self._path = pathlib.Path(path)
        self._fp: BinaryIO | None = None
        try:
            self._fp = open(self._path, "rb")
        except OSError as exc:
            raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from exc

        try:
            self._fp.seek(0, os.SEEK_END)
            self._file_size = self._fp.tell()
            if self._file_size < FILE_HEADER_SIZE:
                raise CanLogError(
                    f"CAN log file {self._path} is too small ({self._file_size} bytes < {FILE_HEADER_SIZE})"
                )

            self._fp.seek(0)
            hdr_bytes = self._fp.read(FILE_HEADER_SIZE)
            if len(hdr_bytes) != FILE_HEADER_SIZE:
                raise CanLogError(f"CAN log file {self._path} header is truncated")

            (
                magic,
                format_version,
                header_size,
                file_flags,
                max_bytes,
                chunk_target_bytes,
                network_count,
                network_table_offset,
                chunks_offset,
                _reserved,
            ) = _FILE_HEADER_STRUCT.unpack(hdr_bytes)

            if magic != CAN_LOG_MAGIC:
                raise CanLogError(f"not a vehicle-sil CAN log file {self._path}: bad magic {magic!r}")
            if format_version != CAN_LOG_FORMAT_VERSION:
                raise CanLogError(
                    f"unsupported CAN log format version {format_version} in {self._path}: "
                    f"expected {CAN_LOG_FORMAT_VERSION}"
                )
            if header_size != FILE_HEADER_SIZE:
                raise CanLogError(
                    f"unexpected CAN log header_size {header_size} in {self._path}: expected {FILE_HEADER_SIZE}"
                )
            if (file_flags & FILE_FLAG_LITTLE_ENDIAN) == 0:
                raise CanLogError(f"unsupported endianness flags {file_flags:#x} in {self._path}")
            if network_table_offset < header_size or chunks_offset < network_table_offset:
                raise CanLogError(f"invalid table offsets in {self._path}")
            if chunks_offset > self._file_size or (chunks_offset % 8) != 0:
                raise CanLogError(f"invalid chunks_offset {chunks_offset} in {self._path}")

            self._format_version = format_version
            self._max_bytes = max_bytes
            self._chunk_target_bytes = chunk_target_bytes
            self._chunks_offset = chunks_offset

            # Parse Network Table.
            net_table_len = chunks_offset - network_table_offset
            self._fp.seek(network_table_offset)
            net_bytes = self._fp.read(net_table_len)
            if len(net_bytes) != net_table_len:
                raise CanLogError(f"truncated network table in {self._path}")

            networks: list[str] = []
            pos = 0
            for idx in range(network_count):
                if pos + 2 > len(net_bytes):
                    raise CanLogError(f"truncated network entry {idx} in {self._path}")
                (name_len,) = struct.unpack_from("<H", net_bytes, pos)
                pos += 2
                if pos + name_len > len(net_bytes):
                    raise CanLogError(f"truncated network name {idx} in {self._path}")
                try:
                    net_name = net_bytes[pos : pos + name_len].decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise CanLogError(f"invalid UTF-8 in network name {idx}: {exc}") from exc
                pos += name_len
                networks.append(net_name)

            self._networks: tuple[str, ...] = tuple(networks)
            self._net_name_to_idx: dict[str, int] = {name: i for i, name in enumerate(self._networks)}

            self._chunks: list[ChunkMeta] = []
            self._first_seqs: list[int] = []
            self._net_stats: list[NetworkDropStats] = []
            self._clean_close: bool = False
            self._total_frames: int = 0
            self._retained_frames: int = 0
            self._oldest_seq: int = 0
            self._latest_seq: int = 0

            if not self._try_load_clean_footer(network_count):
                self._recover_chunks_forward()

            self._first_seqs = [c.first_seq for c in self._chunks]
            self._retained_bytes: int = sum(CHUNK_HEADER_SIZE + c.payload_size for c in self._chunks)
            self._dropped_frames: int = max(0, self._total_frames - self._retained_frames)
            self._untimed_dropped: int = sum(s.untimed_dropped for s in self._net_stats)
            self._oldest_at_ns: int | None = (
                min(c.min_at_ns for c in self._chunks) if self._chunks else None
            )
            self._latest_at_ns: int | None = (
                max(c.max_at_ns for c in self._chunks) if self._chunks else None
            )
        except BaseException:
            self.close()
            raise

    def _try_load_clean_footer(self, network_count: int) -> bool:
        assert self._fp is not None
        if self._file_size < self._chunks_offset + FILE_FOOTER_SIZE:
            return False
        footer_off = self._file_size - FILE_FOOTER_SIZE
        self._fp.seek(footer_off)
        footer_bytes = self._fp.read(FILE_FOOTER_SIZE)
        if len(footer_bytes) != FILE_FOOTER_SIZE:
            return False

        (
            index_offset,
            drop_table_offset,
            chunk_count,
            footer_flags,
            total_frames,
            retained_frames,
            oldest_seq,
            latest_seq,
            footer_magic,
        ) = _FILE_FOOTER_STRUCT.unpack(footer_bytes)

        if footer_magic != CAN_LOG_FOOTER_MAGIC:
            return False
        if (footer_flags & FOOTER_FLAG_CLEAN_CLOSE) == 0:
            return False

        expected_drop_off = index_offset + chunk_count * CHUNK_HEADER_SIZE
        expected_footer_off = drop_table_offset + network_count * DROP_ENTRY_SIZE
        if not (
            self._chunks_offset <= index_offset <= drop_table_offset <= footer_off
            and expected_drop_off == drop_table_offset
            and expected_footer_off == footer_off
        ):
            raise CanLogError(f"inconsistent footer offsets in {self._path}")

        # Single read of the entire EOF chunk index + drop table.
        self._fp.seek(index_offset)
        index_bytes = self._fp.read(chunk_count * CHUNK_HEADER_SIZE)
        if len(index_bytes) != chunk_count * CHUNK_HEADER_SIZE:
            raise CanLogError(f"truncated chunk index in {self._path}")

        chunks: list[ChunkMeta] = []
        prev_last_seq = 0
        for i in range(chunk_count):
            meta = _parse_chunk_header(index_bytes, i * CHUNK_HEADER_SIZE)
            if meta.file_offset < self._chunks_offset or (
                meta.file_offset + CHUNK_HEADER_SIZE + meta.payload_size > index_offset
            ):
                raise CanLogError(f"chunk {i} file_offset {meta.file_offset} out of bounds in {self._path}")
            if prev_last_seq and meta.first_seq <= prev_last_seq:
                raise CanLogError(
                    f"chunk {i} first_seq {meta.first_seq} is not strictly greater than previous {prev_last_seq}"
                )
            prev_last_seq = meta.last_seq
            chunks.append(meta)

        drop_bytes = self._fp.read(network_count * DROP_ENTRY_SIZE)
        if len(drop_bytes) != network_count * DROP_ENTRY_SIZE:
            raise CanLogError(f"truncated per-network drop table in {self._path}")

        net_stats: list[NetworkDropStats] = []
        for i, name in enumerate(self._networks):
            tot, drp, unt, from_ns, before_ns = _DROP_ENTRY_STRUCT.unpack_from(
                drop_bytes, i * DROP_ENTRY_SIZE
            )
            net_stats.append(
                NetworkDropStats(
                    name=name,
                    total_frames=tot,
                    dropped_frames=drp,
                    untimed_dropped=unt,
                    dropped_from_ns=None if from_ns < 0 else from_ns,
                    dropped_before_ns=None if before_ns < 0 else before_ns,
                )
            )

        self._chunks = chunks
        self._net_stats = net_stats
        self._clean_close = True
        self._total_frames = total_frames
        self._retained_frames = retained_frames
        self._oldest_seq = oldest_seq
        self._latest_seq = latest_seq
        return True

    def _recover_chunks_forward(self) -> None:
        """Recover intact chunks sequentially from ``chunks_offset`` when no clean footer is present."""
        assert self._fp is not None
        chunks: list[ChunkMeta] = []
        per_net_counts = [0] * len(self._networks)
        pos = self._chunks_offset
        prev_last_seq = 0

        while pos + CHUNK_HEADER_SIZE <= self._file_size:
            self._fp.seek(pos)
            hdr_bytes = self._fp.read(CHUNK_HEADER_SIZE)
            if len(hdr_bytes) != CHUNK_HEADER_SIZE:
                break
            if hdr_bytes[:4] != CAN_LOG_CHUNK_MAGIC:
                break
            try:
                meta = _parse_chunk_header(hdr_bytes, 0, fallback_offset=pos)
            except CanLogError:
                break
            if meta.codec != CODEC_NONE or meta.payload_size != meta.uncompressed_size:
                break
            if pos + CHUNK_HEADER_SIZE + meta.payload_size > self._file_size:
                break
            if prev_last_seq and meta.first_seq <= prev_last_seq:
                break
            payload = self._fp.read(meta.payload_size)
            if len(payload) != meta.payload_size:
                break
            if (zlib.crc32(payload) & 0xFFFFFFFF) != meta.payload_crc32:
                break

            # Verify record framing and tally per-network frame counts.
            mv = memoryview(payload)
            rec_off = 0
            valid_payload = True
            chunk_net_counts: list[int] = [0] * len(self._networks)
            for _ in range(meta.frame_count):
                if rec_off + FRAME_HEADER_SIZE > len(mv):
                    valid_payload = False
                    break
                _at_ns, _cid, net_idx, _fdlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, rec_off)
                rec_off += FRAME_HEADER_SIZE + data_len
                if rec_off > len(mv) or data_len > 64:
                    valid_payload = False
                    break
                if net_idx < len(chunk_net_counts):
                    chunk_net_counts[net_idx] += 1
            if not valid_payload or rec_off != len(mv):
                break

            for i, cnt in enumerate(chunk_net_counts):
                per_net_counts[i] += cnt
            chunks.append(meta)
            prev_last_seq = meta.last_seq
            pos = _align8(pos + CHUNK_HEADER_SIZE + meta.payload_size)

        self._chunks = chunks
        self._clean_close = False
        self._retained_frames = sum(c.frame_count for c in chunks)
        self._oldest_seq = chunks[0].first_seq if chunks else 0
        self._latest_seq = chunks[-1].last_seq if chunks else 0
        self._total_frames = (
            self._retained_frames + (self._oldest_seq - 1) if chunks else 0
        )
        self._net_stats = [
            NetworkDropStats(
                name=name,
                total_frames=per_net_counts[i],
                dropped_frames=0,
                untimed_dropped=0,
                dropped_from_ns=None,
                dropped_before_ns=None,
            )
            for i, name in enumerate(self._networks)
        ]

    @property
    def path(self) -> pathlib.Path:
        """Filesystem path of the opened ``.canlog`` file."""
        return self._path

    @property
    def clean_close(self) -> bool:
        """True if the file had a valid clean-close footer, False if recovered forward."""
        return self._clean_close

    @property
    def networks(self) -> tuple[str, ...]:
        """Ordered CAN network names from the file's Network Table."""
        return self._networks

    @property
    def chunk_count(self) -> int:
        """Number of indexed chunks in the file."""
        return len(self._chunks)

    @property
    def oldest_seq(self) -> int:
        """1-based sequence number of the oldest retained frame, or 0 if empty."""
        return self._oldest_seq

    @property
    def latest_seq(self) -> int:
        """1-based sequence number of the newest retained frame, or 0 if empty."""
        return self._latest_seq

    @property
    def oldest_at_ns(self) -> int | None:
        """Minimum virtual timestamp (ns) across retained chunks, or None if empty."""
        return self._oldest_at_ns

    @property
    def latest_at_ns(self) -> int | None:
        """Maximum virtual timestamp (ns) across retained chunks, or None if empty."""
        return self._latest_at_ns

    def close(self) -> None:
        """Close the underlying binary file handle."""
        if self._fp is not None:
            try:
                self._fp.close()
            finally:
                self._fp = None

    def __enter__(self) -> CanLogReader:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _require_open(self) -> BinaryIO:
        if self._fp is None:
            raise CanLogError(f"CAN log reader for {self._path} is closed")
        return self._fp

    def _retention_dict(self) -> dict[str, Any]:
        oldest_ns = self.oldest_at_ns
        latest_ns = self.latest_at_ns
        return {
            "available": True,
            "recording": False,
            "closed": True,
            "clean_close": self._clean_close,
            "max_bytes": self._max_bytes,
            "retained_bytes": self._retained_bytes,
            "chunk_count": len(self._chunks),
            "total_frames": self._total_frames,
            "retained_frames": self._retained_frames,
            "dropped_frames": self._dropped_frames,
            "untimed_dropped": self._untimed_dropped,
            "oldest_seq": self._oldest_seq,
            "latest_seq": self._latest_seq,
            "oldest_at_ns": oldest_ns,
            "latest_at_ns": latest_ns,
            "oldest_ms": (oldest_ns / _NS_PER_MS) if oldest_ns is not None else None,
            "latest_ms": (latest_ns / _NS_PER_MS) if latest_ns is not None else None,
        }

    def _read_chunk_payload(self, chunk: ChunkMeta) -> bytes:
        fp = self._require_open()
        if chunk.codec != CODEC_NONE:
            raise CanLogError(
                f"unsupported chunk codec {chunk.codec} at offset {chunk.file_offset} in {self._path}"
            )
        if chunk.payload_size != chunk.uncompressed_size:
            raise CanLogError(
                f"uncompressed chunk size mismatch ({chunk.payload_size} != {chunk.uncompressed_size}) "
                f"at offset {chunk.file_offset}"
            )
        fp.seek(chunk.file_offset + CHUNK_HEADER_SIZE)
        payload = fp.read(chunk.payload_size)
        if len(payload) != chunk.payload_size:
            raise CanLogError(
                f"truncated chunk payload at offset {chunk.file_offset} in {self._path}"
            )
        actual_crc = zlib.crc32(payload) & 0xFFFFFFFF
        if actual_crc != chunk.payload_crc32:
            raise CanLogError(
                f"CRC-32 mismatch in chunk at offset {chunk.file_offset} "
                f"(expected {chunk.payload_crc32:#010x}, got {actual_crc:#010x})"
            )
        return payload

    def _compile_filter(
        self,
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
    ) -> _CompiledFilter:
        eff_from_ns = _resolve_time_bound(ns_val=from_ns, ms_val=from_ms, ns_name="from_ns", ms_name="from_ms")
        eff_to_ns = _resolve_time_bound(ns_val=to_ns, ms_val=to_ms, ns_name="to_ns", ms_name="to_ms")
        if eff_from_ns is not None and eff_to_ns is not None and eff_from_ns > eff_to_ns:
            raise CanLogError(f"from_ns ({eff_from_ns}) must be <= to_ns ({eff_to_ns})")

        for flag_name, flag_val in (("extended", extended), ("rtr", rtr), ("fd", fd)):
            if flag_val is not None and not isinstance(flag_val, bool):
                raise CanLogError(f"{flag_name} must be a bool or None, got {flag_val!r}")

        if da_kind is not None and (
            not isinstance(da_kind, str) or da_kind not in ("specific", "global", "none")
        ):
            raise CanLogError(f"da_kind must be 'specific', 'global', or 'none', got {da_kind!r}")

        net_set = _normalize_str_set(network, networks, "network", "networks")
        id_set = _normalize_int_set(can_id, can_ids, "can_id", "can_ids", 0x1FFFFFFF)
        pgn_set = _normalize_int_set(pgn, pgns, "pgn", "pgns", 0x3FFFF)
        sa_set = _normalize_int_set(sa, sas, "sa", "sas", 0xFF)
        da_set = _normalize_int_set(da, das, "da", "das", 0xFF)

        impossible = False
        net_indices: frozenset[int] | None = None
        net_mask_low = 0
        has_high_net = False
        if net_set is not None:
            resolved = [self._net_name_to_idx[n] for n in net_set if n in self._net_name_to_idx]
            if not resolved:
                impossible = True
            net_indices = frozenset(resolved)
            for idx in resolved:
                if idx < 64:
                    net_mask_low |= 1 << idx
                else:
                    has_high_net = True

        need_j1939 = (
            pgn_set is not None
            or sa_set is not None
            or da_set is not None
            or da_kind is not None
        )
        if need_j1939 and extended is False:
            impossible = True
        if id_set is not None and len(id_set) == 0:
            impossible = True
        if pgn_set is not None and len(pgn_set) == 0:
            impossible = True
        if sa_set is not None and len(sa_set) == 0:
            impossible = True
        if da_set is not None and len(da_set) == 0:
            impossible = True
        if da_set and da_kind is not None:
            if da_kind == "none":
                impossible = True
            elif da_kind == "global" and 0xFF not in da_set:
                impossible = True
            elif da_kind == "specific" and all(d == 0xFF for d in da_set):
                impossible = True

        id_bloom_candidates: list[tuple[tuple[int, int, int], ...]] = []
        if id_set is not None:
            for cid in id_set:
                variants: list[tuple[int, int, int]] = []
                if extended is not True and cid <= 0x7FF:
                    variants.append(id_bloom_bits(cid, False))
                if extended is not False:
                    variants.append(id_bloom_bits(cid, True))
                if variants:
                    id_bloom_candidates.append(tuple(variants))
            if not id_bloom_candidates:
                impossible = True

        pgn_bloom_candidates = (
            tuple(pgn_bloom_bits(p) for p in pgn_set) if pgn_set is not None else ()
        )

        return _CompiledFilter(
            net_indices=net_indices,
            net_mask_low=net_mask_low,
            has_high_net_filter=has_high_net,
            impossible=impossible,
            can_ids=frozenset(id_set) if id_set is not None else None,
            id_bloom_candidates=tuple(id_bloom_candidates),
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgns=frozenset(pgn_set) if pgn_set is not None else None,
            pgn_bloom_candidates=pgn_bloom_candidates,
            sas=frozenset(sa_set) if sa_set is not None else None,
            das=frozenset(da_set) if da_set is not None else None,
            da_kind=da_kind,
            need_j1939=need_j1939,
            from_ns=eff_from_ns,
            to_ns=eff_to_ns,
        )

    def _chunk_range_for_seq(self, min_seq: int, max_seq: int) -> tuple[int, int]:
        if not self._chunks or min_seq > max_seq:
            return 0, 0
        # First chunk with last_seq >= min_seq:
        ci_lo = bisect.bisect_right(self._first_seqs, min_seq) - 1
        if ci_lo < 0:
            ci_lo = 0
        while ci_lo < len(self._chunks) and self._chunks[ci_lo].last_seq < min_seq:
            ci_lo += 1
        # First chunk with first_seq > max_seq:
        ci_hi = bisect.bisect_right(self._first_seqs, max_seq)
        return ci_lo, max(ci_lo, ci_hi)

    def _make_frame_dict(
        self,
        seq: int,
        at_ns: int,
        net_idx: int,
        can_id: int,
        extended: bool,
        rtr: bool,
        fd: bool,
        dlc: int,
        data_bytes: bytes,
    ) -> dict[str, Any]:
        net_name = self._networks[net_idx] if net_idx < len(self._networks) else ""
        return {
            "seq": seq,
            "at_ns": at_ns,
            "at_ms": at_ns / _NS_PER_MS,
            "network": net_name,
            "id": can_id,
            "id_hex": _format_can_id_hex(can_id, extended),
            "extended": extended,
            "dlc": dlc,
            "data": data_bytes.hex().upper(),
            "rtr": rtr,
            "fd": fd,
            "j1939": _decode_j1939_id(can_id) if extended else None,
        }

    def summary(self) -> dict[str, Any]:
        """Return retention metadata and per-network frame/drop counters."""
        self._require_open()
        return {
            "format": self._format_version,
            "retention": self._retention_dict(),
            "networks": [st.to_dict() for st in self._net_stats],
        }

    def query(
        self,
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
        direction: Literal["forward", "backward"] = "forward",
        after_seq: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
    ) -> dict[str, Any]:
        """Query CAN frames with metadata chunk skipping and monotonic ``frame_seq`` cursor paging.

        Returned ``items`` are always ordered by ascending ``seq`` regardless of ``direction``.
        """
        self._require_open()
        if direction not in ("forward", "backward"):
            raise CanLogError(f"direction must be 'forward' or 'backward', got {direction!r}")
        if not _is_strict_int(limit) or limit < 0:
            raise CanLogError(f"limit must be a non-negative integer, got {limit!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise CanLogError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if before_seq is not None and (not _is_strict_int(before_seq) or before_seq < 1):
            raise CanLogError(f"before_seq must be a positive integer, got {before_seq!r}")
        if scan_limit_chunks is not None and (
            not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
        ):
            raise CanLogError(
                f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}"
            )

        flt = self._compile_filter(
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
        )

        retention = self._retention_dict()
        req_min_seq = (after_seq + 1) if after_seq is not None else 1
        req_max_seq = (before_seq - 1) if before_seq is not None else None
        if flt.impossible or (req_max_seq is not None and req_min_seq > req_max_seq):
            return {
                "retention": retention,
                "networks": list(self._networks),
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": False,
            }

        requested_evicted = False
        if self._dropped_frames > 0:
            if self._retained_frames == 0:
                if (
                    (after_seq is not None and after_seq < self._total_frames)
                    or before_seq is not None
                    or flt.from_ns is not None
                ):
                    requested_evicted = True
            elif self._oldest_seq > 1:
                if after_seq is not None and after_seq < self._oldest_seq - 1:
                    requested_evicted = True
                if before_seq is not None and before_seq <= self._oldest_seq:
                    requested_evicted = True
                oldest_ns = self.oldest_at_ns
                if flt.from_ns is not None and oldest_ns is not None and flt.from_ns < oldest_ns:
                    requested_evicted = True

        if not self._chunks:
            return {
                "retention": retention,
                "networks": list(self._networks),
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": requested_evicted,
            }

        min_seq = max(self._oldest_seq, req_min_seq)
        max_seq = min(self._latest_seq, req_max_seq) if req_max_seq is not None else self._latest_seq
        if min_seq > max_seq:
            return {
                "retention": retention,
                "networks": list(self._networks),
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": requested_evicted,
            }

        ci_lo, ci_hi = self._chunk_range_for_seq(min_seq, max_seq)
        total_chunks_in_range = ci_hi - ci_lo
        eff_scan_limit = scan_limit_chunks if (scan_limit_chunks is not None and scan_limit_chunks > 0) else None

        items: list[dict[str, Any]] = []
        has_more = False
        scan_limited = False
        cursor_seq: int | None = None
        scanned_chunks = 0
        skipped_chunks = 0

        if direction == "forward":
            for ci in range(ci_lo, ci_hi):
                chunk = self._chunks[ci]
                if not flt.chunk_may_match(chunk):
                    skipped_chunks += 1
                    continue
                if eff_scan_limit is not None and scanned_chunks >= eff_scan_limit:
                    scan_limited = True
                    has_more = True
                    cursor_seq = chunk.first_seq - 1
                    break
                payload = self._read_chunk_payload(chunk)
                scanned_chunks += 1
                mv = memoryview(payload)
                off = 0
                base_seq = chunk.first_seq
                stop_scan = False
                for idx in range(chunk.frame_count):
                    if off + FRAME_HEADER_SIZE > len(mv):
                        raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                    at_ns, cid, net_idx, flags_dlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, off)
                    data_start = off + FRAME_HEADER_SIZE
                    off = data_start + data_len
                    if off > len(mv) or data_len > 64:
                        raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                    seq = base_seq + idx
                    if seq < min_seq:
                        continue
                    if seq > max_seq:
                        stop_scan = True
                        break
                    ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
                    rtr_flag = bool(flags_dlc & FRAME_FLAG_RTR)
                    fd_flag = bool(flags_dlc & FRAME_FLAG_FD)
                    if not flt.matches_record(at_ns, cid, net_idx, ext, rtr_flag, fd_flag):
                        continue
                    if len(items) < limit:
                        dlc = flags_dlc & 0x0F
                        items.append(
                            self._make_frame_dict(
                                seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, dlc, payload[data_start:off]
                            )
                        )
                    else:
                        has_more = True
                        cursor_seq = items[-1]["seq"] if (limit > 0 and items) else None
                        stop_scan = True
                        break
                if stop_scan:
                    break
            if not has_more or limit == 0:
                cursor_seq = None
        else:
            rev_items: list[dict[str, Any]] = []
            for ci in range(ci_hi - 1, ci_lo - 1, -1):
                chunk = self._chunks[ci]
                if not flt.chunk_may_match(chunk):
                    skipped_chunks += 1
                    continue
                if eff_scan_limit is not None and scanned_chunks >= eff_scan_limit:
                    scan_limited = True
                    has_more = True
                    cursor_seq = chunk.last_seq + 1
                    break
                payload = self._read_chunk_payload(chunk)
                scanned_chunks += 1
                mv = memoryview(payload)
                off = 0
                base_seq = chunk.first_seq
                # Variable-length records require forward offset indexing within this single 64 KiB chunk.
                chunk_matches: list[tuple[int, int, int, int, bool, bool, bool, int, int, int]] = []
                for idx in range(chunk.frame_count):
                    if off + FRAME_HEADER_SIZE > len(mv):
                        raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                    at_ns, cid, net_idx, flags_dlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, off)
                    data_start = off + FRAME_HEADER_SIZE
                    off = data_start + data_len
                    if off > len(mv) or data_len > 64:
                        raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                    seq = base_seq + idx
                    if seq < min_seq:
                        continue
                    if seq > max_seq:
                        break
                    ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
                    rtr_flag = bool(flags_dlc & FRAME_FLAG_RTR)
                    fd_flag = bool(flags_dlc & FRAME_FLAG_FD)
                    if flt.matches_record(at_ns, cid, net_idx, ext, rtr_flag, fd_flag):
                        chunk_matches.append(
                            (seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, flags_dlc & 0x0F, data_start, off)
                        )
                stop_scan = False
                for rec in reversed(chunk_matches):
                    if len(rev_items) < limit:
                        seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, dlc, dstart, dend = rec
                        rev_items.append(
                            self._make_frame_dict(
                                seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, dlc, payload[dstart:dend]
                            )
                        )
                    else:
                        has_more = True
                        stop_scan = True
                        break
                if stop_scan:
                    break
            rev_items.reverse()
            items = rev_items
            if not has_more or limit == 0:
                cursor_seq = None
            elif not scan_limited:
                cursor_seq = items[0]["seq"] if items else None

        return {
            "retention": retention,
            "networks": list(self._networks),
            "items": items,
            "has_more": has_more,
            "scan_limited": scan_limited,
            "cursor_seq": cursor_seq,
            "scanned_chunks": scanned_chunks,
            "skipped_chunks": skipped_chunks,
            "total_chunks_in_range": total_chunks_in_range,
            "requested_evicted": requested_evicted,
        }

    def buckets(
        self,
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
        bucket_count: int = 120,
        scan_limit_chunks: int | None = None,
        after_seq: int | None = None,
        exact: bool = False,
    ) -> dict[str, Any]:
        """Compute time-bucket density counts across ``[from_ns, to_ns]`` for matching CAN frames."""
        self._require_open()
        if not _is_strict_int(bucket_count) or bucket_count < 1 or bucket_count > 500:
            raise CanLogError(f"bucket_count must be an integer in 1..500, got {bucket_count!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise CanLogError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if scan_limit_chunks is not None and (
            not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
        ):
            raise CanLogError(
                f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}"
            )
        if not isinstance(exact, bool):
            raise CanLogError(f"exact must be a bool, got {exact!r}")

        flt = self._compile_filter(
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
        )

        retention = self._retention_dict()
        oldest_ns = self.oldest_at_ns
        latest_ns = self.latest_at_ns
        range_from_ns = flt.from_ns if flt.from_ns is not None else (oldest_ns if oldest_ns is not None else 0)
        range_to_ns = flt.to_ns if flt.to_ns is not None else (latest_ns if latest_ns is not None else range_from_ns)
        if (
            not self._chunks
            or self._retained_frames == 0
            or oldest_ns is None
            or latest_ns is None
            or range_from_ns > range_to_ns
        ):
            return {
                "retention": retention,
                "from_ns": range_from_ns,
                "to_ns": range_to_ns,
                "from_ms": range_from_ns / _NS_PER_MS,
                "to_ms": range_to_ns / _NS_PER_MS,
                "buckets": [],
                "approximate": False,
                "complete": True,
                "cursor_seq": None,
            }

        span = range_to_ns - range_from_ns
        counts = [0] * bucket_count
        first_seqs = [0] * bucket_count
        last_seqs = [0] * bucket_count

        def _bucket_index(at_ns: int) -> int:
            if span == 0 or at_ns <= range_from_ns:
                return 0
            if at_ns >= range_to_ns:
                return bucket_count - 1
            idx = ((at_ns - range_from_ns) * bucket_count) // span
            return bucket_count - 1 if idx >= bucket_count else idx

        approximate = False
        complete = True
        cursor_seq: int | None = None
        eff_scan_limit = (
            MAX_SCAN_LIMIT_CHUNKS
            if (scan_limit_chunks is None or scan_limit_chunks == 0)
            else min(scan_limit_chunks, MAX_SCAN_LIMIT_CHUNKS)
        )
        scanned_chunks = 0

        if not flt.impossible:
            unfiltered = flt.is_unfiltered
            # Fast O(chunks) header-only approximate path for interior chunks matching C++ run_buckets_engine();
            # decode only boundary chunks that straddle explicit [range_from_ns, range_to_ns].
            if not exact and unfiltered and after_seq is None:
                approximate = True
                for chunk in self._chunks:
                    if chunk.frame_count == 0 or chunk.max_at_ns < range_from_ns or chunk.min_at_ns > range_to_ns:
                        continue
                    if chunk.min_at_ns >= range_from_ns and chunk.max_at_ns <= range_to_ns:
                        first_b = _bucket_index(chunk.min_at_ns)
                        last_b = _bucket_index(chunk.max_at_ns)
                        num_b = last_b - first_b + 1
                        per, rem = divmod(chunk.frame_count, num_b)
                        chunk_first_seq = chunk.first_seq
                        chunk_last_seq = chunk.last_seq
                        for b in range(first_b, last_b + 1):
                            add = per + (1 if (b - first_b) < rem else 0)
                            if add == 0:
                                continue
                            counts[b] += add
                            if first_seqs[b] == 0 or chunk_first_seq < first_seqs[b]:
                                first_seqs[b] = chunk_first_seq
                            if chunk_last_seq > last_seqs[b]:
                                last_seqs[b] = chunk_last_seq
                        continue

                    if scanned_chunks >= eff_scan_limit:
                        complete = False
                        cursor_seq = chunk.first_seq - 1
                        break

                    payload = self._read_chunk_payload(chunk)
                    scanned_chunks += 1
                    mv = memoryview(payload)
                    off = 0
                    base_seq = chunk.first_seq
                    for idx in range(chunk.frame_count):
                        if off + FRAME_HEADER_SIZE > len(mv):
                            raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                        at_ns, _cid, _net_idx, _flags_dlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, off)
                        off += FRAME_HEADER_SIZE + data_len
                        if off > len(mv) or data_len > 64:
                            raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                        if at_ns < range_from_ns or at_ns > range_to_ns:
                            continue
                        seq = base_seq + idx
                        b = _bucket_index(at_ns)
                        counts[b] += 1
                        if first_seqs[b] == 0 or seq < first_seqs[b]:
                            first_seqs[b] = seq
                        if seq > last_seqs[b]:
                            last_seqs[b] = seq
            else:
                min_seq = max(self._oldest_seq, (after_seq + 1) if after_seq is not None else self._oldest_seq)
                ci_lo, ci_hi = self._chunk_range_for_seq(min_seq, self._latest_seq)

                for ci in range(ci_lo, ci_hi):
                    chunk = self._chunks[ci]
                    if chunk.max_at_ns < range_from_ns or chunk.min_at_ns > range_to_ns:
                        continue
                    if not flt.chunk_may_match(chunk):
                        continue

                    if scanned_chunks >= eff_scan_limit:
                        complete = False
                        cursor_seq = chunk.first_seq - 1
                        break

                    payload = self._read_chunk_payload(chunk)
                    scanned_chunks += 1
                    mv = memoryview(payload)
                    off = 0
                    base_seq = chunk.first_seq
                    for idx in range(chunk.frame_count):
                        if off + FRAME_HEADER_SIZE > len(mv):
                            raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                        at_ns, cid, net_idx, flags_dlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, off)
                        off += FRAME_HEADER_SIZE + data_len
                        if off > len(mv) or data_len > 64:
                            raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                        seq = base_seq + idx
                        if seq < min_seq:
                            continue
                        if at_ns < range_from_ns or at_ns > range_to_ns:
                            continue
                        ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
                        rtr_flag = bool(flags_dlc & FRAME_FLAG_RTR)
                        fd_flag = bool(flags_dlc & FRAME_FLAG_FD)
                        if not flt.matches_record(at_ns, cid, net_idx, ext, rtr_flag, fd_flag):
                            continue
                        b = _bucket_index(at_ns)
                        counts[b] += 1
                        if first_seqs[b] == 0:
                            first_seqs[b] = seq
                        last_seqs[b] = seq

        bucket_list: list[dict[str, Any]] = []
        for b in range(bucket_count):
            b_from = range_from_ns + (span * b) // bucket_count
            b_to = range_to_ns if b + 1 == bucket_count else range_from_ns + (span * (b + 1)) // bucket_count
            bucket_list.append({
                "from_ns": b_from,
                "to_ns": b_to,
                "from_ms": b_from / _NS_PER_MS,
                "to_ms": b_to / _NS_PER_MS,
                "count": counts[b],
                "first_seq": first_seqs[b],
                "last_seq": last_seqs[b],
            })

        return {
            "retention": retention,
            "from_ns": range_from_ns,
            "to_ns": range_to_ns,
            "from_ms": range_from_ns / _NS_PER_MS,
            "to_ms": range_to_ns / _NS_PER_MS,
            "buckets": bucket_list,
            "approximate": approximate,
            "complete": complete,
            "cursor_seq": cursor_seq,
        }

    def latest(self, *, max_keys: int = 4096) -> dict[str, Any]:
        """Compute per-``(network, extended, id)`` latest-value summary across all retained chunks.

        Preserves first-seen insertion order and bounds distinct keys via ``max_keys`` without
        evicting existing entries (matching ``CanLatestAccumulator`` semantics). Scans raw binary
        chunk records without allocating per-frame dicts or decoding J1939, constructing at most
        ``max_keys`` frame dicts at the end.
        """
        self._require_open()
        if not _is_strict_int(max_keys) or max_keys < 1:
            raise CanLogError(f"max_keys must be a positive integer, got {max_keys!r}")

        retention = self._retention_dict()
        by_key: dict[tuple[int, bool, int], list[Any]] = {}
        overflow = 0

        for chunk in self._chunks:
            payload = self._read_chunk_payload(chunk)
            mv = memoryview(payload)
            off = 0
            base_seq = chunk.first_seq
            for idx in range(chunk.frame_count):
                if off + FRAME_HEADER_SIZE > len(mv):
                    raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                at_ns, cid, net_idx, flags_dlc, data_len = _FRAME_PREFIX_STRUCT.unpack_from(mv, off)
                data_start = off + FRAME_HEADER_SIZE
                off = data_start + data_len
                if off > len(mv) or data_len > 64:
                    raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
                key = (net_idx, ext, cid)
                at_ms = at_ns / _NS_PER_MS
                existing = by_key.get(key)
                if existing is None:
                    if len(by_key) >= max_keys:
                        overflow += 1
                        continue
                    by_key[key] = [
                        base_seq + idx,
                        at_ns,
                        net_idx,
                        cid,
                        flags_dlc,
                        payload[data_start:off],
                        None,
                        1,
                        None,
                        at_ms,
                    ]
                else:
                    existing[6] = existing[5]
                    existing[0] = base_seq + idx
                    existing[1] = at_ns
                    existing[4] = flags_dlc
                    existing[5] = payload[data_start:off]
                    existing[7] += 1
                    existing[8] = at_ms - existing[9]
                    existing[9] = at_ms

        entries_out: list[dict[str, Any]] = []
        for state in by_key.values():
            seq, at_ns, net_idx, cid, flags_dlc, data_bytes, prev_bytes, count, last_interval_ms, last_at_ms = state
            ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
            rtr_flag = bool(flags_dlc & FRAME_FLAG_RTR)
            fd_flag = bool(flags_dlc & FRAME_FLAG_FD)
            dlc = flags_dlc & 0x0F
            entries_out.append({
                "latest": self._make_frame_dict(
                    seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, dlc, data_bytes
                ),
                "prev_data": None if prev_bytes is None else prev_bytes.hex().upper(),
                "count": count,
                "last_interval_ms": last_interval_ms,
                "last_at_ms": last_at_ms,
            })

        return {
            "retention": retention,
            "entries": entries_out,
            "overflow": overflow,
        }
