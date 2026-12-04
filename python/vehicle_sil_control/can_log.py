# SPDX-License-Identifier: MIT
"""Standard-library-only reader for vehicle-sil binary CAN log files (``.canlog``, format 1).

Reads chunked binary CAN recordings produced by ``vehicle_sil_launch`` (and C++
``vehicle_sil::can_log::CanRingLog``) with single-read index loading, SplitMix64
Bloom / exact SA chunk pruning, CRC-32 verification, unclean-close forward chunk
recovery, monotonic ``frame_seq`` cursor paging, and time-bucket density aggregation.

Uses only the Python standard library (safe under ``python -S``).
"""
from __future__ import annotations

import bisect
from collections import Counter
import dataclasses
import hashlib
import json
import math
import os
import pathlib
import shutil
import stat
import struct
import subprocess
import threading
import zlib
from typing import Any, BinaryIO, Literal, Mapping, NamedTuple, Sequence, Union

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


class CanFileIdentity(NamedTuple):
    """OS-level regular-file identity ``(dev, ino, size, mtime_ns)``."""

    dev: int
    ino: int
    size: int
    mtime_ns: int


def current_path_identity(path: _PathLike) -> CanFileIdentity | None:
    """Return ``CanFileIdentity`` for a regular file at ``path`` (following symlinks), or ``None``."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size < 0:
        return None
    return CanFileIdentity(st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def _fstat_identity(fp: BinaryIO) -> CanFileIdentity | None:
    try:
        st = os.fstat(fp.fileno())
    except (OSError, ValueError):
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size < 0:
        return None
    return CanFileIdentity(st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def _open_canlog_readonly(path: pathlib.Path) -> BinaryIO:
    """Open ``path`` unbuffered for positional reads, enabling ``FILE_SHARE_DELETE`` on Windows."""
    if os.name == "nt":
        import ctypes
        import msvcrt

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        create_file = kernel32.CreateFileW
        create_file.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        create_file.restype = ctypes.c_void_p
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_int
        get_file_type = kernel32.GetFileType
        get_file_type.argtypes = [ctypes.c_void_p]
        get_file_type.restype = ctypes.c_uint32

        generic_read = 0x80000000
        share_all = 0x00000001 | 0x00000002 | 0x00000004  # READ | WRITE | DELETE
        open_existing = 3
        file_attribute_normal = 0x00000080
        file_type_disk = 0x0001
        invalid_handle = ctypes.c_void_p(-1).value

        handle = create_file(
            os.fspath(path),
            generic_read,
            share_all,
            None,
            open_existing,
            file_attribute_normal,
            None,
        )
        if handle is None or handle == invalid_handle:
            err = ctypes.get_last_error() or 2
            raise OSError(0, ctypes.FormatError(err), os.fspath(path), err)
        if get_file_type(handle) != file_type_disk:
            close_handle(handle)
            raise OSError(22, "not a regular disk file", os.fspath(path))
        try:
            fd = msvcrt.open_osfhandle(int(handle), os.O_RDONLY | getattr(os, "O_BINARY", 0))
        except BaseException:
            close_handle(handle)
            raise
        try:
            return os.fdopen(fd, "rb", buffering=0)
        except BaseException:
            os.close(fd)
            raise

    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(22, "not a regular file", os.fspath(path))
        if hasattr(os, "set_blocking"):
            os.set_blocking(fd, True)
        return os.fdopen(fd, "rb", buffering=0)
    except BaseException:
        os.close(fd)
        raise


def _get_os_handle(fp: BinaryIO) -> int:
    fd = fp.fileno()
    if os.name == "nt":
        import msvcrt

        return int(msvcrt.get_osfhandle(fd))
    return fd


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


def decode_j1939_id(can_id: int) -> dict[str, Any]:
    """Decode a 29-bit extended CAN identifier into priority, PGN, SA, DA, DA kind, and PDU1 flag.

    Performs pure bit-field extraction on the 29-bit integer ``can_id`` (0..0x1FFFFFFF):
    bits 28..26 = priority, bit 25 = EDP, bit 24 = DP, bits 23..16 = PF, bits 15..8 = PS,
    bits 7..0 = SA. When ``PF < 240`` (``pdu1=True``), ``da = PS``, ``da_hex = f"0x{PS:02X}"``,
    ``da_kind`` is ``"global"`` if ``PS == 0xFF`` else ``"specific"``, and the low 8 bits of
    ``pgn`` are zero; otherwise (``pdu1=False``, PDU2), ``PS`` is a Group Extension in ``pgn``,
    ``da = None``, ``da_hex = None``, and ``da_kind = "none"``.
    """
    if not _is_strict_int(can_id) or can_id < 0 or can_id > 0x1FFFFFFF:
        raise ValueError(f"29-bit CAN ID must be an integer in 0..0x1FFFFFFF, got {can_id!r}")
    return _decode_j1939_id(can_id)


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


_CAN_LOG_INT_CONTRACT_FIELDS: tuple[str, ...] = (
    "max_bytes",
    "total_frames",
    "retained_frames",
    "dropped_frames",
    "untimed_dropped",
    "oldest_seq",
    "latest_seq",
)

_CAN_LOG_HEX_CHARS = frozenset("0123456789abcdef")


def validate_can_log_metadata(
    expected: Any,
    *,
    error_cls: type[Exception] = CanLogError,
) -> None:
    """Validate ``timeline.json``'s ``can_log`` object against the schema-required ownership contract.

    Requires all 10 schema-required fields (``format``, ``max_bytes``, ``total_frames``,
    ``retained_frames``, ``dropped_frames``, ``untimed_dropped``, ``oldest_seq``, ``latest_seq``,
    ``oldest_ms``, ``latest_ms``) with strict types (rejecting ``bool`` for integer/float fields),
    plus strict validation of optional ``bytes`` and ``sha256`` when present.
    """
    if not isinstance(expected, Mapping):
        raise error_cls(f"timeline 'can_log' must be an object, got {type(expected).__name__}")

    for int_field, min_v in (
        ("format", 1),
        ("max_bytes", 1),
        ("total_frames", 0),
        ("retained_frames", 0),
        ("dropped_frames", 0),
        ("untimed_dropped", 0),
        ("oldest_seq", 0),
        ("latest_seq", 0),
    ):
        if int_field not in expected:
            raise error_cls(f"timeline 'can_log' missing required field {int_field!r}")
        val = expected[int_field]
        if not _is_strict_int(val) or val < min_v:
            raise error_cls(
                f"timeline 'can_log.{int_field}' must be an integer >= {min_v}, got {val!r}"
            )

    for ms_field in ("oldest_ms", "latest_ms"):
        if ms_field not in expected:
            raise error_cls(f"timeline 'can_log' missing required field {ms_field!r}")
        val = expected[ms_field]
        if val is not None:
            if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
                raise error_cls(
                    f"timeline 'can_log.{ms_field}' must be a finite number or null, got {val!r}"
                )

    if "bytes" in expected:
        cl_bytes = expected["bytes"]
        if not _is_strict_int(cl_bytes) or cl_bytes < 0:
            raise error_cls(
                f"timeline 'can_log.bytes' must be a non-negative integer, got {cl_bytes!r}"
            )

    if "sha256" in expected:
        cl_sha = expected["sha256"]
        if (
            not isinstance(cl_sha, str)
            or len(cl_sha) != 64
            or not all(ch in _CAN_LOG_HEX_CHARS for ch in cl_sha)
        ):
            raise error_cls(
                f"timeline 'can_log.sha256' must be a 64-character lowercase hex string, got {cl_sha!r}"
            )


def verify_can_log_contract(reader: Any, expected: Any) -> None:
    """Verify an already-open ``CanLogReader`` against ``timeline.json``'s ``can_log`` contract.

    Reads exclusively through public methods/properties backed by ``reader``'s pinned OS handle
    (never reopens by path). Raises ``CanLogError`` with distinct messages for invalid contract,
    incomplete/corrupted, or mismatched (wrong-run) sidecars.
    """
    validate_can_log_metadata(expected, error_cls=CanLogError)

    if not reader.clean_close:
        raise CanLogError(
            f"incomplete or corrupted CAN log sidecar {reader.path}: "
            f"file was not cleanly closed (missing clean-close footer)"
        )

    exp_fmt = expected["format"]
    if exp_fmt != CAN_LOG_FORMAT_VERSION:
        raise CanLogError(
            f"mismatched CAN log sidecar {reader.path}: expected format {exp_fmt}, "
            f"found {CAN_LOG_FORMAT_VERSION}"
        )

    if "bytes" in expected:
        actual_bytes = reader.file_size
        if actual_bytes != expected["bytes"]:
            raise CanLogError(
                f"mismatched CAN log sidecar {reader.path}: expected {expected['bytes']} bytes "
                f"from timeline can_log metadata, found {actual_bytes} bytes "
                f"(sidecar belongs to a different run or was modified)"
            )

    if "sha256" in expected:
        actual_sha = reader.file_sha256()
        if actual_sha != expected["sha256"]:
            raise CanLogError(
                f"mismatched CAN log sidecar {reader.path}: sha256 mismatch "
                f"(expected {expected['sha256']}, found {actual_sha}; "
                f"sidecar belongs to a different run or was modified)"
            )

    ret = reader.summary()["retention"]
    for field in _CAN_LOG_INT_CONTRACT_FIELDS:
        actual_val = ret.get(field)
        if actual_val != expected[field]:
            raise CanLogError(
                f"mismatched CAN log sidecar {reader.path}: retention {field} mismatch "
                f"(expected {expected[field]}, found {actual_val}; "
                f"sidecar belongs to a different run or was modified)"
            )

    for ms_field in ("oldest_ms", "latest_ms"):
        exp_val = expected[ms_field]
        act_val = ret.get(ms_field)
        if exp_val is None:
            if act_val is not None:
                raise CanLogError(
                    f"mismatched CAN log sidecar {reader.path}: retention {ms_field} mismatch "
                    f"(expected None, found {act_val}; "
                    f"sidecar belongs to a different run or was modified)"
                )
        else:
            if act_val is None or not math.isclose(
                float(act_val), float(exp_val), rel_tol=1e-9, abs_tol=1e-6
            ):
                raise CanLogError(
                    f"mismatched CAN log sidecar {reader.path}: retention {ms_field} mismatch "
                    f"(expected {exp_val}, found {act_val}; "
                    f"sidecar belongs to a different run or was modified)"
                )

    open_id = reader.open_file_identity
    live_id = reader.live_handle_identity()
    if open_id is None or live_id is None or live_id != open_id:
        raise CanLogError(
            f"incomplete or corrupted CAN log sidecar {reader.path}: "
            f"file changed in place during verification"
        )


def open_and_verify_can_log(path: _PathLike, expected: Mapping[str, Any]) -> CanLogReader:
    """Open ``path`` as a pinned ``CanLogReader`` and verify it against ``expected`` ``can_log`` metadata.

    Raises ``CanLogError`` with distinct messages for missing, incomplete/corrupted, or mismatched
    (wrong-run) sidecars, closing the handle on any failure.
    """
    try:
        reader = CanLogReader(path)
    except CanLogError as exc:
        if isinstance(exc.__cause__, FileNotFoundError):
            raise CanLogError(
                f"missing sibling CAN log sidecar {path}: "
                f"timeline declares can_log metadata but the sidecar file does not exist"
            ) from exc.__cause__
        raise CanLogError(f"incomplete or corrupted CAN log sidecar {path}: {exc}") from exc
    try:
        verify_can_log_contract(reader, expected)
    except BaseException:
        reader.close()
        raise
    return reader


def _ms_to_ns(value: Any, name: str, *, error_cls: type[Exception] = CanLogError) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise error_cls(f"{name} must be a finite number, got {value!r}")
    if isinstance(value, int):
        return value * _NS_PER_MS
    if not math.isfinite(value):
        raise error_cls(f"{name} must be a finite number, got {value!r}")
    scaled = value * _NS_PER_MS
    if not math.isfinite(scaled):
        raise error_cls(f"{name} is out of range, got {value!r}")
    return int(round(scaled))


def _validate_ns(value: Any, name: str, *, error_cls: type[Exception] = CanLogError) -> int:
    if not _is_strict_int(value):
        raise error_cls(f"{name} must be an integer, got {value!r}")
    return value


def _resolve_time_bound(
    *,
    ns_val: int | None,
    ms_val: float | None,
    ns_name: str,
    ms_name: str,
    error_cls: type[Exception] = CanLogError,
) -> int | None:
    if ns_val is not None and ms_val is not None:
        raise error_cls(f"cannot specify both {ns_name} and {ms_name}")
    if ns_val is not None:
        return _validate_ns(ns_val, ns_name, error_cls=error_cls)
    if ms_val is not None:
        return _ms_to_ns(ms_val, ms_name, error_cls=error_cls)
    return None


def _normalize_str_set(
    single: Union[str, Sequence[str], None],
    plural: Union[str, Sequence[str], None],
    single_name: str,
    plural_name: str,
    *,
    error_cls: type[Exception] = CanLogError,
) -> frozenset[str] | None:
    if single is not None and plural is not None:
        raise error_cls(f"cannot specify both {single_name} and {plural_name}")
    raw = single if single is not None else plural
    if raw is None:
        return None
    if isinstance(raw, str):
        return frozenset((raw,))
    if isinstance(raw, bytes) or not isinstance(raw, Sequence):
        raise error_cls(
            f"{plural_name} must be a string, sequence of strings, or None, got {type(raw).__name__}"
        )
    out: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            raise error_cls(f"{plural_name} entries must be strings, got {item!r}")
        out.add(item)
    return frozenset(out)


def _normalize_int_set(
    single: int | None,
    plural: Sequence[int] | None,
    single_name: str,
    plural_name: str,
    max_val: int,
    *,
    error_cls: type[Exception] = CanLogError,
) -> frozenset[int] | None:
    if single is not None and plural is not None:
        raise error_cls(f"cannot specify both {single_name} and {plural_name}")
    if single is not None:
        if not _is_strict_int(single) or single < 0 or single > max_val:
            raise error_cls(
                f"{single_name} must be an integer in 0..{max_val:#x}, got {single!r}"
            )
        return frozenset((single,))
    if plural is None:
        return None
    if isinstance(plural, (str, bytes)) or not isinstance(plural, Sequence):
        raise error_cls(f"{plural_name} must be a sequence of integers, got {type(plural).__name__}")
    out: set[int] = set()
    for item in plural:
        if not _is_strict_int(item) or item < 0 or item > max_val:
            raise error_cls(
                f"{plural_name} entries must be integers in 0..{max_val:#x}, got {item!r}"
            )
        out.add(item)
    return frozenset(out)


@dataclasses.dataclass(frozen=True)
class NormalizedCanFilter:
    """Validated, canonical CAN filter shared across ``CanLogReader``, ``Timeline``, and ``Control``."""

    networks: frozenset[str] | None
    can_ids: frozenset[int] | None
    extended: bool | None
    rtr: bool | None
    fd: bool | None
    pgns: frozenset[int] | None
    sas: frozenset[int] | None
    das: frozenset[int] | None
    da_kind: Literal["specific", "global", "none"] | None
    from_ns: int | None
    to_ns: int | None
    need_j1939: bool
    impossible: bool


def normalize_can_filter_args(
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
    error_cls: type[Exception] = CanLogError,
    flag_error_cls: type[Exception] | None = None,
) -> NormalizedCanFilter:
    """Validate and normalize singular/plural CAN filter kwargs and ns/ms time bounds once."""
    eff_from_ns = _resolve_time_bound(
        ns_val=from_ns, ms_val=from_ms, ns_name="from_ns", ms_name="from_ms", error_cls=error_cls
    )
    eff_to_ns = _resolve_time_bound(
        ns_val=to_ns, ms_val=to_ms, ns_name="to_ns", ms_name="to_ms", error_cls=error_cls
    )
    if eff_from_ns is not None and eff_to_ns is not None and eff_from_ns > eff_to_ns:
        raise error_cls(f"from_ns ({eff_from_ns}) must be <= to_ns ({eff_to_ns})")

    flag_exc = flag_error_cls or error_cls
    for flag_name, flag_val in (("extended", extended), ("rtr", rtr), ("fd", fd)):
        if flag_val is not None and not isinstance(flag_val, bool):
            raise flag_exc(f"{flag_name} must be a bool or None, got {flag_val!r}")

    if da_kind is not None and (
        not isinstance(da_kind, str) or da_kind not in ("specific", "global", "none")
    ):
        raise error_cls(f"da_kind must be 'specific', 'global', or 'none', got {da_kind!r}")

    net_set = _normalize_str_set(network, networks, "network", "networks", error_cls=error_cls)
    id_set = _normalize_int_set(can_id, can_ids, "can_id", "can_ids", 0x1FFFFFFF, error_cls=error_cls)
    pgn_set = _normalize_int_set(pgn, pgns, "pgn", "pgns", 0x3FFFF, error_cls=error_cls)
    sa_set = _normalize_int_set(sa, sas, "sa", "sas", 0xFF, error_cls=error_cls)
    da_set = _normalize_int_set(da, das, "da", "das", 0xFF, error_cls=error_cls)

    need_j1939 = (
        pgn_set is not None
        or sa_set is not None
        or da_set is not None
        or da_kind is not None
    )
    impossible = False
    if need_j1939 and extended is False:
        impossible = True
    if net_set is not None and len(net_set) == 0:
        impossible = True
    if id_set is not None:
        if len(id_set) == 0:
            impossible = True
        elif extended is False and all(cid > 0x7FF for cid in id_set):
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

    return NormalizedCanFilter(
        networks=net_set,
        can_ids=id_set,
        extended=extended,
        rtr=rtr,
        fd=fd,
        pgns=pgn_set,
        sas=sa_set,
        das=da_set,
        da_kind=da_kind,
        from_ns=eff_from_ns,
        to_ns=eff_to_ns,
        need_j1939=need_j1939,
        impossible=impossible,
    )


# ---- Optional C++ `vehicle_sil_launch can-log` CLI accelerator ---------------------------------

# Empirical crossover thresholds where C++ `vehicle_sil_launch can-log` beats pure-Python zero-dict
# even after subprocess spawn (Linux ~1.1 ms, Windows ~15-40 ms).
_CPP_STATS_MIN_CHUNKS: int = 64
_CPP_STATS_MIN_BYTES: int = 4 * 1024 * 1024
_CPP_EXACT_BUCKETS_MIN_CHUNKS: int = 32
_CPP_DIFF_MIN_DIVERGING_CHUNKS: int = 32
_CPP_DIFF_MIN_DIVERGING_BYTES: int = 2 * 1024 * 1024

_CLI_PROBE_LOCK = threading.Lock()
_CLI_PROBE_CACHE: dict[tuple[str, int, int], bool] = {}


def _launcher_supports_can_log_cli(executable: str) -> bool:
    try:
        st = os.stat(executable)
    except OSError:
        return False
    cache_key = (executable, st.st_mtime_ns, st.st_size)
    with _CLI_PROBE_LOCK:
        cached = _CLI_PROBE_CACHE.get(cache_key)
    if cached is not None:
        return cached
    supported = False
    try:
        proc = subprocess.run(
            [executable, "version", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=5.0,
            check=False,
        )
        if proc.returncode == 0:
            payload = json.loads(proc.stdout)
            features = payload.get("features") if isinstance(payload, dict) else None
            supported = isinstance(features, list) and "can-log-cli" in features
    except (OSError, subprocess.SubprocessError, ValueError):
        supported = False
    with _CLI_PROBE_LOCK:
        _CLI_PROBE_CACHE[cache_key] = supported
    return supported


def find_can_log_cli(launcher: _PathLike | None = None) -> str | None:
    """Return a ``vehicle_sil_launch`` executable supporting ``can-log-cli``, or ``None``.

    Checks an explicit ``launcher`` path first, then ``VEHICLE_SIL_LAUNCH``, then ``PATH``.
    """
    candidates: list[str] = []
    if launcher is not None:
        p = os.fspath(launcher)
        if p:
            candidates.append(p)
    else:
        env_path = os.environ.get("VEHICLE_SIL_LAUNCH", "").strip()
        if env_path:
            candidates.append(env_path)
        which_path = shutil.which("vehicle_sil_launch")
        if which_path:
            candidates.append(which_path)

    for cand in candidates:
        resolved = shutil.which(cand) or cand
        if os.path.isfile(resolved) and _launcher_supports_can_log_cli(resolved):
            return resolved
    return None


def _run_can_log_cli_json(
    executable: str,
    action: str,
    options: Sequence[str],
    positionals: Sequence[str],
    *,
    timeout_s: float = 120.0,
) -> dict[str, Any] | None:
    try:
        proc = subprocess.run(
            [executable, "can-log", *options, "--json", "--", action, *positionals],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=timeout_s,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _filter_to_cli_args(norm: NormalizedCanFilter) -> list[str]:
    argv: list[str] = []
    if norm.networks is not None:
        for name in sorted(norm.networks):
            argv.append(f"--network={name}")
    if norm.can_ids is not None:
        for cid in sorted(norm.can_ids):
            argv.extend(("--can-id", str(cid)))
    if norm.extended is not None:
        argv.append(f"--extended={'true' if norm.extended else 'false'}")
    if norm.rtr is not None:
        argv.append(f"--rtr={'true' if norm.rtr else 'false'}")
    if norm.fd is not None:
        argv.append(f"--fd={'true' if norm.fd else 'false'}")
    if norm.pgns is not None:
        for pgn in sorted(norm.pgns):
            argv.extend(("--pgn", str(pgn)))
    if norm.sas is not None:
        for sa in sorted(norm.sas):
            argv.extend(("--sa", str(sa)))
    if norm.das is not None:
        for da in sorted(norm.das):
            argv.extend(("--da", str(da)))
    if norm.da_kind is not None:
        argv.extend(("--da-kind", norm.da_kind))
    if norm.from_ns is not None:
        argv.extend(("--from-ns", str(norm.from_ns)))
    if norm.to_ns is not None:
        argv.extend(("--to-ns", str(norm.to_ns)))
    return argv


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

    def __init__(self, path: _PathLike, *, launcher: _PathLike | None = None) -> None:
        """Open and validate a ``.canlog`` file at ``path``."""
        self._path = pathlib.Path(path)
        self._abs_path = pathlib.Path(os.path.abspath(self._path))
        self._launcher = launcher
        self._io_lock = threading.Lock()
        self._native_lock = threading.Lock()
        self._closed: bool = False
        self._native_reader: Any = None
        self._fp: BinaryIO | None = None
        self._open_file_id: CanFileIdentity | None = None
        try:
            self._fp = _open_canlog_readonly(self._path)
            id_before = _fstat_identity(self._fp)
        except OSError as exc:
            if self._fp is not None:
                try:
                    self._fp.close()
                finally:
                    self._fp = None
            raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from exc

        if id_before is None:
            self.close()
            raise CanLogError(f"cannot open CAN log file {self._path}: not a regular file")

        try:
            self._open_file_id = id_before
            self._file_size = id_before.size
            if self._file_size < FILE_HEADER_SIZE:
                raise CanLogError(
                    f"CAN log file {self._path} is too small ({self._file_size} bytes < {FILE_HEADER_SIZE})"
                )

            hdr_bytes = self._pread_bytes(0, FILE_HEADER_SIZE)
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
            net_bytes = self._pread_bytes(network_table_offset, net_table_len)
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
        footer_bytes = self._pread_bytes(footer_off, FILE_FOOTER_SIZE)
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

        # Single positional read of the EOF chunk index, then per-network drop table.
        index_bytes = self._pread_bytes(index_offset, chunk_count * CHUNK_HEADER_SIZE)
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

        drop_bytes = self._pread_bytes(drop_table_offset, network_count * DROP_ENTRY_SIZE)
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
            hdr_bytes = self._pread_bytes(pos, CHUNK_HEADER_SIZE)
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
            payload = self._pread_bytes(pos + CHUNK_HEADER_SIZE, meta.payload_size)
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

    @property
    def is_open(self) -> bool:
        """True while the underlying OS file handle is open."""
        return self._fp is not None

    @property
    def open_file_identity(self) -> CanFileIdentity | None:
        """OS file identity ``(dev, ino, size, mtime_ns)`` captured when opened, or ``None`` if closed."""
        return self._open_file_id if self._fp is not None else None

    def live_handle_identity(self) -> CanFileIdentity | None:
        """Live ``fstat`` identity of the currently open OS handle, or ``None`` if closed."""
        fp = self._fp
        return None if fp is None else _fstat_identity(fp)

    def current_path_identity(self) -> CanFileIdentity | None:
        """Current regular-file identity at the opened path on disk, or ``None`` if closed or missing."""
        if self._fp is None:
            return None
        return current_path_identity(self._abs_path)

    def has_changed_on_disk(self) -> bool:
        """True when closed, when the path on disk changed, or when the open handle mutated in place."""
        open_id = self.open_file_identity
        if open_id is None:
            return True
        if self.live_handle_identity() != open_id:
            return True
        return self.current_path_identity() != open_id

    @property
    def file_size(self) -> int:
        """Byte size of the pinned open OS file handle (never reopens by path)."""
        fp = self._require_open()
        live = _fstat_identity(fp)
        if live is None:
            raise CanLogError(f"cannot stat open CAN log handle for {self._path}")
        return live.size

    def file_sha256(self) -> str:
        """Compute lowercase 64-hex-character SHA-256 over the pinned open OS file handle."""
        fp = self._require_open()
        id_before = _fstat_identity(fp)
        if id_before is None:
            raise CanLogError(f"cannot stat open CAN log handle for {self._path}")
        hasher = hashlib.sha256()
        total_size = id_before.size
        offset = 0
        chunk_size = 65536
        while offset < total_size:
            want = min(chunk_size, total_size - offset)
            block = self._pread_bytes(offset, want)
            if len(block) != want:
                raise CanLogError(
                    f"incomplete read while hashing CAN log file {self._path} "
                    f"(expected {want} bytes at offset {offset}, got {len(block)})"
                )
            hasher.update(block)
            offset += want
        id_after = _fstat_identity(fp)
        if id_after is None or id_after != id_before:
            raise CanLogError(
                f"CAN log file {self._path} changed concurrently while computing SHA-256"
            )
        return hasher.hexdigest()

    def close(self) -> None:
        """Close the underlying binary file handle (and any attached native C ABI reader)."""
        with self._native_lock:
            self._closed = True
            native = self._native_reader
            self._native_reader = None
            with self._io_lock:
                fp = self._fp
                self._fp = None
                self._open_file_id = None
        if native is not None:
            native.close()
        if fp is not None:
            fp.close()

    @property
    def latest_backend(self) -> str:
        """Backend identifier used by :meth:`latest` (always ``'native_c_abi'``)."""
        return "native_c_abi"

    def _ensure_native_reader(self) -> Any:
        if self._closed or self._fp is None:
            raise CanLogError(f"CAN log reader for {self._path} is closed")
        native = self._native_reader
        if native is not None:
            return native
        with self._native_lock:
            if self._closed or self._fp is None:
                raise CanLogError(f"CAN log reader for {self._path} is closed")
            if self._native_reader is not None:
                return self._native_reader
            try:
                from . import _native_can_log

                with self._io_lock:
                    fp = self._require_open()
                    os_handle = _get_os_handle(fp)
                    reader = _native_can_log.NativeCanLogReader.from_os_handle(
                        os_handle, str(self._path)
                    )
                expected_chunks = [
                    (c.first_seq, c.file_offset, c.frame_count, c.payload_size, c.payload_crc32)
                    for c in self._chunks
                ]
                actual_chunks = reader.chunk_metas()
                if actual_chunks != expected_chunks:
                    reader.close()
                    raise CanLogError(
                        f"CAN log file {self._path} was modified in place "
                        f"(CRC-32 mismatch / chunk index changed since open)"
                    )
            except CanLogError:
                raise
            except Exception as exc:
                raise CanLogError(f"native CAN log reader error for {self._path}: {exc}") from exc
            self._native_reader = reader
            return reader

    def __enter__(self) -> CanLogReader:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _require_open(self) -> BinaryIO:
        fp = self._fp
        if fp is None:
            raise CanLogError(f"CAN log reader for {self._path} is closed")
        return fp

    def _pread_bytes(self, offset: int, size: int) -> bytes:
        fp = self._require_open()
        if size <= 0:
            return b""
        if hasattr(os, "pread"):
            try:
                fd = fp.fileno()
                parts: list[bytes] = []
                rem = size
                cur = offset
                while rem > 0:
                    chunk = os.pread(fd, rem, cur)
                    if not chunk:
                        break
                    if len(chunk) == size:
                        return chunk
                    parts.append(chunk)
                    got = len(chunk)
                    rem -= got
                    cur += got
                return b"".join(parts)
            except (OSError, ValueError) as exc:
                raise CanLogError(f"failed reading CAN log file {self._path}: {exc}") from exc
        with self._io_lock:
            fp = self._require_open()
            try:
                fp.seek(offset)
                parts = []
                rem = size
                while rem > 0:
                    chunk = fp.read(rem)
                    if not chunk:
                        break
                    if len(chunk) == size:
                        return chunk
                    parts.append(chunk)
                    rem -= len(chunk)
                return b"".join(parts)
            except (OSError, ValueError) as exc:
                raise CanLogError(f"failed reading CAN log file {self._path}: {exc}") from exc

    def _cli_path_if_unchanged(self) -> str | None:
        """Return resolved path for C++ CLI delegation only if it still refers to the opened file."""
        if self.has_changed_on_disk():
            return None
        return str(self._abs_path)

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
        self._require_open()
        if chunk.codec != CODEC_NONE:
            raise CanLogError(
                f"unsupported chunk codec {chunk.codec} at offset {chunk.file_offset} in {self._path}"
            )
        if chunk.payload_size != chunk.uncompressed_size:
            raise CanLogError(
                f"uncompressed chunk size mismatch ({chunk.payload_size} != {chunk.uncompressed_size}) "
                f"at offset {chunk.file_offset}"
            )
        payload = self._pread_bytes(chunk.file_offset + CHUNK_HEADER_SIZE, chunk.payload_size)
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
        _normalized: NormalizedCanFilter | None = None,
    ) -> tuple[NormalizedCanFilter, _CompiledFilter]:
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
                error_cls=CanLogError,
            )
        )

        impossible = norm.impossible
        net_indices: frozenset[int] | None = None
        net_mask_low = 0
        has_high_net = False
        if norm.networks is not None:
            resolved = [self._net_name_to_idx[n] for n in norm.networks if n in self._net_name_to_idx]
            if not resolved:
                impossible = True
            net_indices = frozenset(resolved)
            for idx in resolved:
                if idx < 64:
                    net_mask_low |= 1 << idx
                else:
                    has_high_net = True

        id_bloom_candidates: list[tuple[tuple[int, int, int], ...]] = []
        if norm.can_ids is not None:
            for cid in norm.can_ids:
                variants: list[tuple[int, int, int]] = []
                if norm.extended is not True and cid <= 0x7FF:
                    variants.append(id_bloom_bits(cid, False))
                if norm.extended is not False:
                    variants.append(id_bloom_bits(cid, True))
                if variants:
                    id_bloom_candidates.append(tuple(variants))
            if not id_bloom_candidates:
                impossible = True

        pgn_bloom_candidates = (
            tuple(pgn_bloom_bits(p) for p in norm.pgns) if norm.pgns is not None else ()
        )

        compiled = _CompiledFilter(
            net_indices=net_indices,
            net_mask_low=net_mask_low,
            has_high_net_filter=has_high_net,
            impossible=impossible,
            can_ids=norm.can_ids,
            id_bloom_candidates=tuple(id_bloom_candidates),
            extended=norm.extended,
            rtr=norm.rtr,
            fd=norm.fd,
            pgns=norm.pgns,
            pgn_bloom_candidates=pgn_bloom_candidates,
            sas=norm.sas,
            das=norm.das,
            da_kind=norm.da_kind,
            need_j1939=norm.need_j1939,
            from_ns=norm.from_ns,
            to_ns=norm.to_ns,
        )
        return norm, compiled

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
        _normalized: NormalizedCanFilter | None = None,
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

        _norm, flt = self._compile_filter(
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
            _normalized=_normalized,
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
        _normalized: NormalizedCanFilter | None = None,
        use_cpp: bool | None = None,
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

        norm, flt = self._compile_filter(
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
            _normalized=_normalized,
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

                if use_cpp is not False:
                    cand_chunks = 0
                    for ci in range(ci_lo, ci_hi):
                        ch = self._chunks[ci]
                        if ch.max_at_ns < range_from_ns or ch.min_at_ns > range_to_ns:
                            continue
                        if flt.chunk_may_match(ch):
                            cand_chunks += 1
                            if cand_chunks >= _CPP_EXACT_BUCKETS_MIN_CHUNKS:
                                break
                    if use_cpp is True or cand_chunks >= _CPP_EXACT_BUCKETS_MIN_CHUNKS:
                        cli_path = self._cli_path_if_unchanged()
                        cli_exe = find_can_log_cli(self._launcher) if cli_path is not None else None
                        if cli_exe is not None and cli_path is not None:
                            cli_opts = [
                                *_filter_to_cli_args(norm),
                                "--bucket-count",
                                str(bucket_count),
                                "--scan-limit-chunks",
                                str(eff_scan_limit),
                            ]
                            if after_seq is not None:
                                cli_opts.extend(("--after-seq", str(after_seq)))
                            if exact:
                                cli_opts.append("--exact")
                            cpp_res = _run_can_log_cli_json(cli_exe, "buckets", cli_opts, [cli_path])
                            if cpp_res is not None and not self.has_changed_on_disk():
                                return cpp_res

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

    def latest(
        self,
        *,
        max_keys: int = 4096,
        include_prev_dlc: bool = True,
    ) -> dict[str, Any]:
        """Compute per-``(network, extended, id)`` latest-value summary across all retained chunks.

        Executes in-process via the held ``vehicle_sil_can_log_c`` C ABI reader handle over the
        pinned OS file descriptor/HANDLE, preserving first-seen insertion order, exact nanosecond
        inter-frame intervals, and ``max_keys`` overflow accounting without evicting existing keys.
        """
        self._require_open()
        if not _is_strict_int(max_keys) or max_keys < 1:
            raise CanLogError(f"max_keys must be a positive integer, got {max_keys!r}")
        if not isinstance(include_prev_dlc, bool):
            raise CanLogError(f"include_prev_dlc must be a bool, got {include_prev_dlc!r}")

        native = self._ensure_native_reader()
        try:
            retention, _networks, raw_entries, overflow = native.latest_raw(max_keys)
        except Exception as exc:
            raise CanLogError(f"native CAN log latest() failed for {self._path}: {exc}") from exc

        entries_out: list[dict[str, Any]] = []
        for (
            seq,
            at_ns,
            net_idx,
            cid,
            flags,
            dlc,
            data_bytes,
            prev_bytes,
            prev_dlc,
            count,
            last_interval_ns,
            last_at_ns,
        ) in raw_entries:
            ext = bool(flags & 0x01)
            rtr_flag = bool(flags & 0x02)
            fd_flag = bool(flags & 0x04)
            entry_dict: dict[str, Any] = {
                "latest": self._make_frame_dict(
                    seq, at_ns, net_idx, cid, ext, rtr_flag, fd_flag, dlc, data_bytes
                ),
                "prev_data": None if prev_bytes is None else prev_bytes.hex().upper(),
                "count": count,
                "last_interval_ms": (
                    None if last_interval_ns is None else (last_interval_ns / _NS_PER_MS)
                ),
                "last_at_ms": None if last_at_ns is None else (last_at_ns / _NS_PER_MS),
            }
            if include_prev_dlc:
                entry_dict["prev_dlc"] = prev_dlc
            entries_out.append(entry_dict)

        return {
            "retention": retention,
            "entries": entries_out,
            "overflow": overflow,
        }

    def query_native(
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
        scan_limit_chunks: int | None = 64,
        _normalized: NormalizedCanFilter | None = None,
    ) -> dict[str, Any]:
        """Cursor-paged ``CanLogFileReader::query()`` executed in-process over the held C ABI handle.

        Matches C++ ``CanLogFileReader::query()`` paging bounds: positive ``limit`` values are
        clamped to ``2000`` (``kMaxCanQueryLimit``; ``limit=0`` probes metadata/eviction without
        returning frames), and ``scan_limit_chunks`` defaults to ``64`` (clamped to ``256`` when
        positive, or ``None``/``0`` for C++ default ``256``). 64-bit integer bounds on ``from_ns``,
        ``to_ns`` (signed ``int64``) and ``after_seq``, ``before_seq`` (unsigned ``uint64``) are
        enforced explicitly rather than wrapping.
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

        norm, flt = self._compile_filter(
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
            _normalized=_normalized,
        )
        if flt.impossible:
            return {
                "retention": self._retention_dict(),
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

        native = self._ensure_native_reader()
        try:
            (
                retention,
                res_nets,
                raw_items,
                has_more,
                scan_limited,
                cursor_seq,
                scanned_chunks,
                skipped_chunks,
                total_chunks_in_range,
                requested_evicted,
            ) = native.query_raw(
                networks=tuple(sorted(norm.networks)) if norm.networks is not None else (),
                can_ids=tuple(sorted(norm.can_ids)) if norm.can_ids is not None else (),
                pgns=tuple(sorted(norm.pgns)) if norm.pgns is not None else (),
                sas=tuple(sorted(norm.sas)) if norm.sas is not None else (),
                das=tuple(sorted(norm.das)) if norm.das is not None else (),
                extended=norm.extended,
                rtr=norm.rtr,
                fd=norm.fd,
                da_kind=norm.da_kind,
                from_ns=norm.from_ns,
                to_ns=norm.to_ns,
                direction=direction,
                after_seq=after_seq,
                before_seq=before_seq,
                limit=limit,
                scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
            )
        except Exception as exc:
            raise CanLogError(f"native CAN log query_native() failed for {self._path}: {exc}") from exc

        items = [
            self._make_frame_dict(
                seq,
                at_ns,
                net_idx,
                cid,
                bool(flags & 0x01),
                bool(flags & 0x02),
                bool(flags & 0x04),
                dlc,
                data_bytes,
            )
            for (seq, at_ns, net_idx, cid, flags, dlc, data_bytes) in raw_items
        ]
        return {
            "retention": retention,
            "networks": res_nets,
            "items": items,
            "has_more": has_more,
            "scan_limited": scan_limited,
            "cursor_seq": cursor_seq,
            "scanned_chunks": scanned_chunks,
            "skipped_chunks": skipped_chunks,
            "total_chunks_in_range": total_chunks_in_range,
            "requested_evicted": requested_evicted,
        }

    def stats(
        self,
        *,
        max_ids: int | None = None,
        use_cpp: bool | None = None,
    ) -> dict[str, Any]:
        """Aggregate per-network, per-ID, and per-PGN statistics across 100% of retained chunks.

        Streams binary chunk payloads directly via ``memoryview`` / ``struct.unpack_from`` with zero
        per-frame dict allocations and decodes J1939 fields once per unique extended ID. Delegates
        heavy multi-chunk scans to ``vehicle_sil_launch can-log stats --json`` when available.
        """
        self._require_open()
        if max_ids is not None and (not _is_strict_int(max_ids) or max_ids < 0):
            raise CanLogError(f"max_ids must be a non-negative integer or None, got {max_ids!r}")

        if use_cpp is True or (
            use_cpp is None
            and (len(self._chunks) >= _CPP_STATS_MIN_CHUNKS or self._retained_bytes >= _CPP_STATS_MIN_BYTES)
        ):
            cli_path = self._cli_path_if_unchanged()
            cli_exe = find_can_log_cli(self._launcher) if cli_path is not None else None
            if cli_exe is not None and cli_path is not None:
                cli_opts: list[str] = []
                if max_ids is not None:
                    cli_opts.extend(("--max-ids", str(max_ids)))
                cpp_res = _run_can_log_cli_json(cli_exe, "stats", cli_opts, [cli_path])
                if cpp_res is not None and not self.has_changed_on_disk():
                    return cpp_res

        per_net = [0] * len(self._networks)
        id_acc: dict[tuple[int, int, bool], list[int]] = {}
        scanned_frames = 0
        scanned_chunks = 0
        unpack_from = _FRAME_PREFIX_STRUCT.unpack_from

        for chunk in self._chunks:
            payload = self._read_chunk_payload(chunk)
            scanned_chunks += 1
            mv = memoryview(payload)
            mv_len = len(mv)
            off = 0
            for idx in range(chunk.frame_count):
                if off + FRAME_HEADER_SIZE > mv_len:
                    raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                at_ns, cid, net_idx, flags_dlc, data_len = unpack_from(mv, off)
                off += FRAME_HEADER_SIZE + data_len
                if off > mv_len or data_len > 64:
                    raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                scanned_frames += 1
                if net_idx < len(per_net):
                    per_net[net_idx] += 1
                ext = bool(flags_dlc & FRAME_FLAG_EXTENDED)
                key = (net_idx, cid, ext)
                acc = id_acc.get(key)
                if acc is None:
                    id_acc[key] = [1, at_ns, at_ns]
                else:
                    acc[0] += 1
                    if at_ns < acc[1]:
                        acc[1] = at_ns
                    if at_ns > acc[2]:
                        acc[2] = at_ns

        by_network: dict[str, int] = {
            name: per_net[i] for i, name in enumerate(self._networks) if per_net[i] > 0
        }

        id_groups: list[dict[str, Any]] = []
        pgn_acc: dict[tuple[str, int], dict[str, Any]] = {}
        for (net_idx, cid, ext), (cnt, first_ns, last_ns) in id_acc.items():
            net_name = self._networks[net_idx] if net_idx < len(self._networks) else ""
            j1939 = _decode_j1939_id(cid) if ext else None
            id_groups.append({
                "network": net_name,
                "id": cid,
                "id_hex": _format_can_id_hex(cid, ext),
                "extended": ext,
                "count": cnt,
                "first_at_ns": first_ns,
                "last_at_ns": last_ns,
                "first_ms": first_ns / _NS_PER_MS,
                "last_ms": last_ns / _NS_PER_MS,
                "j1939": j1939,
            })
            if j1939 is not None:
                pgn_val = j1939["pgn"]
                pkey = (net_name, pgn_val)
                pgrp = pgn_acc.get(pkey)
                if pgrp is None:
                    pgn_acc[pkey] = {
                        "network": net_name,
                        "pgn": pgn_val,
                        "pgn_hex": j1939["pgn_hex"],
                        "count": cnt,
                        "sources": {j1939["sa_hex"]},
                        "first_at_ns": first_ns,
                        "last_at_ns": last_ns,
                    }
                else:
                    pgrp["count"] += cnt
                    pgrp["sources"].add(j1939["sa_hex"])
                    if first_ns < pgrp["first_at_ns"]:
                        pgrp["first_at_ns"] = first_ns
                    if last_ns > pgrp["last_at_ns"]:
                        pgrp["last_at_ns"] = last_ns

        id_groups.sort(key=lambda g: (-g["count"], g["network"], g["id"], g["extended"]))
        std_groups = [g for g in id_groups if not g["extended"]]
        pgn_groups: list[dict[str, Any]] = []
        for g in sorted(pgn_acc.values(), key=lambda g: (-g["count"], g["network"], g["pgn"])):
            pgn_groups.append({
                "network": g["network"],
                "pgn": g["pgn"],
                "pgn_hex": g["pgn_hex"],
                "count": g["count"],
                "sources": sorted(g["sources"]),
                "first_at_ns": g["first_at_ns"],
                "last_at_ns": g["last_at_ns"],
                "first_ms": g["first_at_ns"] / _NS_PER_MS,
                "last_ms": g["last_at_ns"] / _NS_PER_MS,
            })

        def _pack(items: list[dict[str, Any]]) -> dict[str, Any]:
            total = len(items)
            sliced = items if max_ids is None else items[:max_ids]
            return {
                "items": sliced,
                "total": total,
                "limit": max_ids,
                "truncated": max_ids is not None and total > max_ids,
            }

        return {
            "format": self._format_version,
            "source": "can_log",
            "complete": self._dropped_frames == 0 and self._clean_close,
            "retention": self._retention_dict(),
            "networks": [st.to_dict() for st in self._net_stats],
            "total": self._retained_frames,
            "scanned_frames": scanned_frames,
            "scanned_chunks": scanned_chunks,
            "by_network": by_network,
            "by_id": _pack(id_groups),
            "by_standard_id": _pack(std_groups),
            "by_pgn": _pack(pgn_groups),
        }

    def frame_counts_in_range(self, from_ns: int, to_ns: int) -> Counter[tuple[Any, ...]]:
        """Stream retained frames in ``[from_ns, to_ns]`` into a canonical frame-tuple multiset."""
        self._require_open()
        counts: Counter[tuple[Any, ...]] = Counter()
        nets = self._networks
        unpack_from = _FRAME_PREFIX_STRUCT.unpack_from
        for chunk in self._chunks:
            if chunk.frame_count == 0 or chunk.max_at_ns < from_ns or chunk.min_at_ns > to_ns:
                continue
            payload = self._read_chunk_payload(chunk)
            mv = memoryview(payload)
            mv_len = len(mv)
            off = 0
            for idx in range(chunk.frame_count):
                if off + FRAME_HEADER_SIZE > mv_len:
                    raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
                at_ns, cid, net_idx, flags_dlc, data_len = unpack_from(mv, off)
                dstart = off + FRAME_HEADER_SIZE
                off = dstart + data_len
                if off > mv_len or data_len > 64:
                    raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
                if at_ns < from_ns or at_ns > to_ns:
                    continue
                net_name = nets[net_idx] if net_idx < len(nets) else ""
                counts[(
                    at_ns / _NS_PER_MS,
                    net_name,
                    cid,
                    bool(flags_dlc & FRAME_FLAG_EXTENDED),
                    flags_dlc & 0x0F,
                    payload[dstart:off].hex().upper(),
                    bool(flags_dlc & FRAME_FLAG_RTR),
                    bool(flags_dlc & FRAME_FLAG_FD),
                )] += 1
        return counts


def _reader_evicted_in_range(
    reader: CanLogReader,
    from_ns: int | None,
    to_ns: int | None,
) -> bool:
    if reader._dropped_frames == 0:
        return False
    if not reader._clean_close or reader._retained_frames == 0 or from_ns is None:
        return True
    if reader._oldest_at_ns is not None and from_ns < reader._oldest_at_ns:
        return True
    for st in reader._net_stats:
        if st.dropped_frames == 0:
            continue
        starts_before_to = to_ns is None or st.dropped_from_ns is None or st.dropped_from_ns <= to_ns
        ends_after_from = st.dropped_before_ns is None or st.dropped_before_ns >= from_ns
        if starts_before_to and ends_after_from:
            return True
    return False


def _make_diff_frame_dict(
    key: tuple[int, int, int, int, int, bytes],
    unified_nets: list[str],
) -> dict[str, Any]:
    at_ns, net_idx, cid, flags, dlc, data_bytes = key
    extended = bool(flags & FRAME_FLAG_EXTENDED)
    rtr = bool(flags & FRAME_FLAG_RTR)
    fd = bool(flags & FRAME_FLAG_FD)
    net_name = unified_nets[net_idx] if net_idx < len(unified_nets) else ""
    return {
        "at_ns": at_ns,
        "at_ms": at_ns / _NS_PER_MS,
        "network": net_name,
        "id": cid,
        "id_hex": _format_can_id_hex(cid, extended),
        "extended": extended,
        "dlc": dlc,
        "data": data_bytes.hex().upper(),
        "rtr": rtr,
        "fd": fd,
        "j1939": _decode_j1939_id(cid) if extended else None,
    }


def diff_can_logs(
    before: CanLogReader,
    after: CanLogReader,
    *,
    from_ns: int | None = None,
    to_ns: int | None = None,
    max_diffs: int = 20,
    launcher: _PathLike | None = None,
    use_cpp: bool | None = None,
) -> dict[str, Any]:
    """Compare two ``CanLogReader`` instances across 100% of chunks in ``[from_ns, to_ns]``.

    Uses chunk-level CRC-32 + exact payload byte-compare fast-skip and suffix-min timestamp
    watermark flushing so memory stays O(1 chunk) with no 256-chunk cap. Sets ``identical=False``
    whenever any frame differs OR either side evicted frames in ``[from_ns, to_ns]``.
    Delegates heavily diverging multi-chunk diffs to ``vehicle_sil_launch can-log diff --json``
    when available.
    """
    if not isinstance(before, CanLogReader) or not isinstance(after, CanLogReader):
        raise CanLogError("before and after must be CanLogReader instances")
    before._require_open()
    after._require_open()
    if from_ns is not None:
        from_ns = _validate_ns(from_ns, "from_ns")
    if to_ns is not None:
        to_ns = _validate_ns(to_ns, "to_ns")
    if not _is_strict_int(max_diffs) or max_diffs < 0:
        raise CanLogError(f"max_diffs must be a non-negative integer, got {max_diffs!r}")
    if from_ns is not None and to_ns is not None and from_ns > to_ns:
        return {
            "identical": True,
            "source_before": "can_log",
            "source_after": "can_log",
            "scan_limited": False,
            "requested_evicted_before": False,
            "requested_evicted_after": False,
            "only_before": [],
            "only_after": [],
            "total_before": 0,
            "total_after": 0,
            "total": 0,
            "limit": max_diffs,
            "truncated": False,
            "fast_skipped_chunks": 0,
            "scanned_chunks_before": 0,
            "scanned_chunks_after": 0,
        }

    evicted_before = _reader_evicted_in_range(before, from_ns, to_ns)
    evicted_after = _reader_evicted_in_range(after, from_ns, to_ns)

    def _select_chunks(chunks: list[ChunkMeta]) -> list[ChunkMeta]:
        out: list[ChunkMeta] = []
        for ch in chunks:
            if ch.frame_count == 0:
                continue
            if from_ns is not None and ch.max_at_ns < from_ns:
                continue
            if to_ns is not None and ch.min_at_ns > to_ns:
                continue
            out.append(ch)
        return out

    chunks_a = _select_chunks(before._chunks)
    chunks_b = _select_chunks(after._chunks)
    same_networks = before._networks == after._networks

    def _fully_inside(ch: ChunkMeta) -> bool:
        return (from_ns is None or ch.min_at_ns >= from_ns) and (to_ns is None or ch.max_at_ns <= to_ns)

    if use_cpp is not False:
        diverging_chunks = 0
        diverging_bytes = 0
        if not same_networks:
            diverging_chunks = len(chunks_a) + len(chunks_b)
            diverging_bytes = sum(c.payload_size for c in chunks_a) + sum(c.payload_size for c in chunks_b)
        else:
            min_len = min(len(chunks_a), len(chunks_b))
            for idx in range(min_len):
                ca = chunks_a[idx]
                cb = chunks_b[idx]
                if not (
                    _fully_inside(ca)
                    and _fully_inside(cb)
                    and ca.frame_count == cb.frame_count
                    and ca.payload_size == cb.payload_size
                    and ca.payload_crc32 == cb.payload_crc32
                    and ca.min_at_ns == cb.min_at_ns
                    and ca.max_at_ns == cb.max_at_ns
                ):
                    diverging_chunks += 2
                    diverging_bytes += ca.payload_size + cb.payload_size
            for ca in chunks_a[min_len:]:
                diverging_chunks += 1
                diverging_bytes += ca.payload_size
            for cb in chunks_b[min_len:]:
                diverging_chunks += 1
                diverging_bytes += cb.payload_size

        if use_cpp is True or (
            diverging_chunks >= _CPP_DIFF_MIN_DIVERGING_CHUNKS
            or diverging_bytes >= _CPP_DIFF_MIN_DIVERGING_BYTES
        ):
            cli_path_a = before._cli_path_if_unchanged()
            cli_path_b = after._cli_path_if_unchanged()
            cli_exe = (
                find_can_log_cli(launcher or before._launcher or after._launcher)
                if (cli_path_a is not None and cli_path_b is not None)
                else None
            )
            if cli_exe is not None and cli_path_a is not None and cli_path_b is not None:
                cli_opts = ["--max-diffs", str(max_diffs)]
                if from_ns is not None:
                    cli_opts.extend(("--from-ns", str(from_ns)))
                if to_ns is not None:
                    cli_opts.extend(("--to-ns", str(to_ns)))
                cpp_res = _run_can_log_cli_json(
                    cli_exe, "diff", cli_opts, [cli_path_a, cli_path_b]
                )
                if (
                    cpp_res is not None
                    and not before.has_changed_on_disk()
                    and not after.has_changed_on_disk()
                ):
                    return cpp_res

    unified_nets: list[str] = list(before._networks)
    net_to_unified: dict[str, int] = {name: i for i, name in enumerate(unified_nets)}
    map_a = list(range(len(before._networks)))
    map_b: list[int] = []
    for name in after._networks:
        uid = net_to_unified.get(name)
        if uid is None:
            uid = len(unified_nets)
            unified_nets.append(name)
            net_to_unified[name] = uid
        map_b.append(uid)

    inf_ns = (1 << 63) - 1

    def _suffix_min(chunks: list[ChunkMeta]) -> list[int]:
        smin = [inf_ns] * (len(chunks) + 1)
        for k in range(len(chunks) - 1, -1, -1):
            v = chunks[k].min_at_ns
            smin[k] = v if v < smin[k + 1] else smin[k + 1]
        return smin

    smin_a = _suffix_min(chunks_a)
    smin_b = _suffix_min(chunks_b)

    balance: dict[tuple[int, int, int, int, int, bytes], int] = {}
    only_before: list[dict[str, Any]] = []
    only_after: list[dict[str, Any]] = []
    total_before = 0
    total_after = 0
    fast_skipped = 0
    scanned_a = 0
    scanned_b = 0
    unpack_from = _FRAME_PREFIX_STRUCT.unpack_from

    def _key_sort(item: tuple[tuple[int, int, int, int, int, bytes], int]) -> tuple[Any, ...]:
        k = item[0]
        return (k[0], unified_nets[k[1]] if k[1] < len(unified_nets) else "", k[2], k[5], k[3], k[4])

    def _flush(watermark: int, *, flush_all: bool = False) -> None:
        nonlocal total_before, total_after
        if not balance:
            return
        to_remove: list[tuple[int, int, int, int, int, bytes]] = []
        batch_b: list[tuple[tuple[int, int, int, int, int, bytes], int]] = []
        batch_a: list[tuple[tuple[int, int, int, int, int, bytes], int]] = []
        need_b = len(only_before) < max_diffs
        need_a = len(only_after) < max_diffs
        for k, cnt in balance.items():
            if flush_all or k[0] < watermark:
                to_remove.append(k)
                if cnt > 0:
                    total_before += cnt
                    if need_b:
                        batch_b.append((k, cnt))
                elif cnt < 0:
                    acnt = -cnt
                    total_after += acnt
                    if need_a:
                        batch_a.append((k, acnt))
        for k in to_remove:
            del balance[k]
        if batch_b:
            batch_b.sort(key=_key_sort)
            for k, cnt in batch_b:
                rem = max_diffs - len(only_before)
                if rem <= 0:
                    break
                take = cnt if cnt < rem else rem
                d = _make_diff_frame_dict(k, unified_nets)
                only_before.append(d)
                for _ in range(take - 1):
                    dup = dict(d)
                    if d["j1939"] is not None:
                        dup["j1939"] = dict(d["j1939"])
                    only_before.append(dup)
        if batch_a:
            batch_a.sort(key=_key_sort)
            for k, cnt in batch_a:
                rem = max_diffs - len(only_after)
                if rem <= 0:
                    break
                take = cnt if cnt < rem else rem
                d = _make_diff_frame_dict(k, unified_nets)
                only_after.append(d)
                for _ in range(take - 1):
                    dup = dict(d)
                    if d["j1939"] is not None:
                        dup["j1939"] = dict(d["j1939"])
                    only_after.append(dup)

    def _ingest(chunk: ChunkMeta, payload: bytes, net_map: list[int], delta: int) -> None:
        mv = memoryview(payload)
        mv_len = len(mv)
        off = 0
        fallback_net = len(unified_nets)
        for idx in range(chunk.frame_count):
            if off + FRAME_HEADER_SIZE > mv_len:
                raise CanLogError(f"corrupt frame record {idx} in chunk at offset {chunk.file_offset}")
            at_ns, cid, raw_net, flags_dlc, data_len = unpack_from(mv, off)
            dstart = off + FRAME_HEADER_SIZE
            off = dstart + data_len
            if off > mv_len or data_len > 64:
                raise CanLogError(f"corrupt frame payload {idx} in chunk at offset {chunk.file_offset}")
            if from_ns is not None and at_ns < from_ns:
                continue
            if to_ns is not None and at_ns > to_ns:
                continue
            u_net = net_map[raw_net] if raw_net < len(net_map) else fallback_net
            k = (at_ns, u_net, cid, flags_dlc & 0x70, flags_dlc & 0x0F, payload[dstart:off])
            prev = balance.get(k)
            if prev is None:
                balance[k] = delta
            else:
                nxt = prev + delta
                if nxt == 0:
                    del balance[k]
                else:
                    balance[k] = nxt

    ia = 0
    ib = 0
    na = len(chunks_a)
    nb = len(chunks_b)
    last_wm = -(1 << 63)

    while ia < na or ib < nb:
        if ia < na and ib < nb:
            ca = chunks_a[ia]
            cb = chunks_b[ib]
            if (
                same_networks
                and _fully_inside(ca)
                and _fully_inside(cb)
                and ca.frame_count == cb.frame_count
                and ca.payload_size == cb.payload_size
                and ca.payload_crc32 == cb.payload_crc32
                and ca.min_at_ns == cb.min_at_ns
                and ca.max_at_ns == cb.max_at_ns
            ):
                pa = before._read_chunk_payload(ca)
                pb = after._read_chunk_payload(cb)
                if pa == pb:
                    fast_skipped += 1
                    ia += 1
                    ib += 1
                    wm = smin_a[ia] if smin_a[ia] < smin_b[ib] else smin_b[ib]
                    if balance and wm > last_wm:
                        _flush(wm)
                        last_wm = wm
                    continue
                scanned_a += 1
                scanned_b += 1
                _ingest(ca, pa, map_a, 1)
                _ingest(cb, pb, map_b, -1)
                ia += 1
                ib += 1
                wm = smin_a[ia] if smin_a[ia] < smin_b[ib] else smin_b[ib]
                if balance and wm > last_wm:
                    _flush(wm)
                    last_wm = wm
                continue

        if ia < na and (ib >= nb or chunks_a[ia].min_at_ns <= chunks_b[ib].min_at_ns):
            ca = chunks_a[ia]
            pa = before._read_chunk_payload(ca)
            scanned_a += 1
            _ingest(ca, pa, map_a, 1)
            ia += 1
        else:
            cb = chunks_b[ib]
            pb = after._read_chunk_payload(cb)
            scanned_b += 1
            _ingest(cb, pb, map_b, -1)
            ib += 1

        wm = smin_a[ia] if smin_a[ia] < smin_b[ib] else smin_b[ib]
        if balance and wm > last_wm:
            _flush(wm)
            last_wm = wm

    _flush(inf_ns, flush_all=True)
    diff_total = total_before + total_after
    identical = diff_total == 0 and not evicted_before and not evicted_after
    return {
        "identical": identical,
        "source_before": "can_log",
        "source_after": "can_log",
        "scan_limited": False,
        "requested_evicted_before": evicted_before,
        "requested_evicted_after": evicted_after,
        "only_before": only_before,
        "only_after": only_after,
        "total_before": total_before,
        "total_after": total_after,
        "total": diff_total,
        "limit": max_diffs,
        "truncated": total_before > max_diffs or total_after > max_diffs,
        "fast_skipped_chunks": fast_skipped,
        "scanned_chunks_before": scanned_a,
        "scanned_chunks_after": scanned_b,
    }
