# SPDX-License-Identifier: MIT
"""Standard-library-only Python interface for vehicle-sil binary CAN log files (``.canlog``, format 1).

Pure-Python helpers (path derivation, J1939 29-bit decoding, filter normalization, and
``timeline.json`` ``can_log`` metadata validation) have zero gRPC and zero native-library
dependencies and remain safe under ``python -S``.

Opening a binary ``.canlog`` file via :class:`CanLogReader` lazily loads the private
``vehicle_sil_can_log_c`` shared library via ``ctypes`` and owns a single pinned OS file
handle for all verification (``file_size``, ``file_sha256()``, handle/path identity) and
query operations (``summary()``, ``query()``, ``query_native()``, ``buckets()``,
``latest()``, ``stats()``, and :func:`diff_can_logs`) without subprocess spawns or path
reopens.
"""
from __future__ import annotations

from collections import Counter
import dataclasses
import errno
import math
import os
import pathlib
import stat
import sys
import threading
import types
from typing import Any, Literal, Mapping, NamedTuple, Sequence, Union

CAN_LOG_FORMAT_VERSION: int = 1
MAX_SCAN_LIMIT_CHUNKS: int = 256

J1939_TRANSPORTS: tuple[str, ...] = ("single", "bam", "rts_cts")
J1939_TRANSPORT_TO_INT: Mapping[str, int] = types.MappingProxyType(
    {name: i for i, name in enumerate(J1939_TRANSPORTS)}
)
J1939_STATUSES: tuple[str, ...] = (
    "complete",
    "in_progress",
    "incomplete",
    "aborted_by_sender",
    "aborted_by_receiver",
    "timed_out",
    "replaced",
    "lost",
    "refused",
    "evicted",
    "orphan",
)
J1939_STATUS_TO_INT: Mapping[str, int] = types.MappingProxyType(
    {name: i for i, name in enumerate(J1939_STATUSES)}
)

_INT64_MIN: int = -(1 << 63)
_INT64_MAX: int = (1 << 63) - 1
_UINT64_MAX: int = (1 << 64) - 1
_NS_PER_MS: int = 1_000_000

_PathLike = Union[str, os.PathLike[str]]


class CanLogError(ValueError):
    """Raised when a ``.canlog`` file is invalid/corrupt, unavailable, or a query argument is out of range."""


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


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_native_unavailable_error(exc: BaseException | None) -> bool:
    if exc is None:
        return False
    mod = sys.modules.get(f"{__package__}._native_can_log") if __package__ else None
    if mod is None:
        return False
    err_cls = getattr(mod, "NativeCanLogUnavailableError", None)
    return isinstance(err_cls, type) and isinstance(exc, err_cls)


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
    (wrong-run) sidecars, closing the handle on any failure. When the native ``vehicle_sil_can_log_c``
    library is unavailable, re-raises the actionable ``CanLogError`` directly without mislabeling the
    sidecar file as corrupted.
    """
    try:
        reader = CanLogReader(path)
    except CanLogError as exc:
        if isinstance(exc.__cause__, FileNotFoundError):
            raise CanLogError(
                f"missing sibling CAN log sidecar {path}: "
                f"timeline declares can_log metadata but the sidecar file does not exist"
            ) from exc.__cause__
        if _is_native_unavailable_error(exc.__cause__):
            raise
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


def _normalize_prefix_arg(
    value: str | None,
    name: str,
    *,
    max_len: int | None = None,
    printable_only: bool = False,
    error_cls: type[Exception] = CanLogError,
) -> str | None:
    """Validate and normalize an optional hex prefix string, rejecting embedded NUL bytes."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise error_cls(f"{name} must be a string, got {value!r}")
    if printable_only:
        if (max_len is not None and len(value) > max_len) or any(
            ord(c) < 0x20 or ord(c) == 0x7F for c in value
        ):
            if max_len is not None:
                raise error_cls(f"{name} must be a printable string of at most {max_len} characters")
            raise error_cls(f"{name} must be a printable string")
    else:
        if "\x00" in value:
            raise error_cls(f"{name} must not contain NUL bytes")
        if max_len is not None and len(value) > max_len:
            raise error_cls(f"{name} must be at most {max_len} characters")
    stripped = value.strip()
    return stripped if stripped else None


def match_can_id_prefix(can_id: int, extended: bool, prefix: str) -> bool:
    """3-rule Raw CAN ID hex prefix matcher (exact numeric, zero-padded display prefix, unpadded prefix)."""
    if not isinstance(prefix, str):
        return False
    trimmed = prefix.strip()
    if not trimmed:
        return True
    max_id = 0x1FFFFFFF if extended else 0x7FF
    if not _is_strict_int(can_id) or can_id < 0 or can_id > max_id:
        return False
    hex_str = trimmed[2:] if trimmed.startswith(("0x", "0X")) else trimmed
    if not hex_str or len(hex_str) > 8:
        return False
    if not all(c in "0123456789abcdefABCDEF" for c in hex_str):
        return False
    parsed = int(hex_str, 16)
    if parsed <= max_id and can_id == parsed:
        return True
    hex_upper = hex_str.upper()
    padded = f"{can_id:08X}" if extended else f"{can_id:03X}"
    unpadded = f"{can_id:X}"
    return padded.startswith(hex_upper) or unpadded.startswith(hex_upper)


def match_j1939_pgn_prefix(pgn: int, prefix: str) -> bool:
    """3-rule J1939 18-bit PGN hex prefix matcher (exact numeric, 4/5-digit display prefix, unpadded prefix)."""
    if not isinstance(prefix, str):
        return False
    trimmed = prefix.strip()
    if not trimmed:
        return True
    if not _is_strict_int(pgn) or pgn < 0 or pgn > 0x3FFFF:
        return False
    hex_str = trimmed[2:] if trimmed.startswith(("0x", "0X")) else trimmed
    if not hex_str or len(hex_str) > 8:
        return False
    if not all(c in "0123456789abcdefABCDEF" for c in hex_str):
        return False
    parsed = int(hex_str, 16)
    if parsed <= 0x3FFFF and pgn == parsed:
        return True
    hex_upper = hex_str.upper()
    padded = f"{pgn:04X}"
    unpadded = f"{pgn:X}"
    return padded.startswith(hex_upper) or unpadded.startswith(hex_upper)


@dataclasses.dataclass(frozen=True)
class NormalizedCanFilter:
    """Validated, canonical CAN filter shared across ``CanLogReader``, ``Timeline``, and ``Control``."""

    networks: frozenset[str] | None
    can_ids: frozenset[int] | None
    can_id_prefix: str | None
    extended: bool | None
    rtr: bool | None
    fd: bool | None
    pgns: frozenset[int] | None
    pgn_prefix: str | None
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
    can_id_prefix: str | None = None,
    extended: bool | None = None,
    rtr: bool | None = None,
    fd: bool | None = None,
    pgn: int | None = None,
    pgns: Sequence[int] | None = None,
    pgn_prefix: str | None = None,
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

    norm_can_id_prefix = _normalize_prefix_arg(can_id_prefix, "can_id_prefix", error_cls=error_cls)
    norm_pgn_prefix = _normalize_prefix_arg(pgn_prefix, "pgn_prefix", error_cls=error_cls)

    net_set = _normalize_str_set(network, networks, "network", "networks", error_cls=error_cls)
    id_set = _normalize_int_set(can_id, can_ids, "can_id", "can_ids", 0x1FFFFFFF, error_cls=error_cls)
    pgn_set = _normalize_int_set(pgn, pgns, "pgn", "pgns", 0x3FFFF, error_cls=error_cls)
    sa_set = _normalize_int_set(sa, sas, "sa", "sas", 0xFF, error_cls=error_cls)
    da_set = _normalize_int_set(da, das, "da", "das", 0xFF, error_cls=error_cls)

    need_j1939 = (
        pgn_set is not None
        or norm_pgn_prefix is not None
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
        can_id_prefix=norm_can_id_prefix,
        extended=extended,
        rtr=rtr,
        fd=fd,
        pgns=pgn_set,
        pgn_prefix=norm_pgn_prefix,
        sas=sa_set,
        das=da_set,
        da_kind=da_kind,
        from_ns=eff_from_ns,
        to_ns=eff_to_ns,
        need_j1939=need_j1939,
        impossible=impossible,
    )


def _normalize_j1939_enum_values(
    single: str | None,
    plural: Sequence[str] | None,
    mapping: Mapping[str, int],
    singular_name: str,
    plural_name: str,
    error_cls: type[Exception],
) -> tuple[tuple[str, ...] | None, tuple[int, ...]]:
    vals: list[str] = []
    if single is not None:
        if not isinstance(single, str):
            raise error_cls(f"{singular_name} must be a string, got {single!r}")
        vals.append(single)
    if plural is not None:
        if isinstance(plural, (str, bytes)) or not isinstance(plural, Sequence):
            raise error_cls(f"{plural_name} must be a sequence of strings, got {plural!r}")
        for item in plural:
            if not isinstance(item, str):
                raise error_cls(f"{plural_name} entries must be strings, got {item!r}")
            vals.append(item)
    if not vals:
        return None, ()
    names: list[str] = []
    codes: list[int] = []
    seen: set[int] = set()
    for v in vals:
        key = v.strip().lower()
        if key not in mapping:
            raise error_cls(
                f"invalid {singular_name} {v!r}; expected one of {sorted(mapping.keys())}"
            )
        code = mapping[key]
        if code not in seen:
            seen.add(code)
            names.append(key)
            codes.append(code)
    return tuple(names), tuple(codes)


@dataclasses.dataclass(frozen=True)
class NormalizedCanJ1939Query:
    """Validated, canonical reconstructed-J1939 query shared across SDK, CLI, Control client, and GUI server."""

    filter: NormalizedCanFilter
    pgn_prefix: str | None
    transports: tuple[str, ...] | None
    transport_codes: tuple[int, ...]
    statuses: tuple[str, ...] | None
    status_codes: tuple[int, ...]
    direction: Literal["forward", "backward"]
    after_at_ns: int | None
    after_seq: int | None
    before_at_ns: int | None
    before_seq: int | None
    limit: int
    scan_limit_chunks: int | None


def normalize_can_j1939_query_args(
    *,
    network: Union[str, Sequence[str], None] = None,
    networks: Union[str, Sequence[str], None] = None,
    pgn: int | None = None,
    pgns: Sequence[int] | None = None,
    pgn_prefix: str | None = None,
    sa: int | None = None,
    sas: Sequence[int] | None = None,
    da: int | None = None,
    das: Sequence[int] | None = None,
    da_kind: Literal["specific", "global", "none"] | None = None,
    transport: str | None = None,
    transports: Sequence[str] | None = None,
    status: str | None = None,
    statuses: Sequence[str] | None = None,
    from_ns: int | None = None,
    to_ns: int | None = None,
    from_ms: float | None = None,
    to_ms: float | None = None,
    direction: str = "forward",
    after_at_ns: int | None = None,
    after_seq: int | None = None,
    before_at_ns: int | None = None,
    before_seq: int | None = None,
    limit: int = 500,
    scan_limit_chunks: int | None = None,
    max_limit: int | None = None,
    min_scan_limit_chunks: int = 0,
    max_scan_limit_chunks: int | None = None,
    min_before_seq: int = 0,
    max_seq: int = _UINT64_MAX,
    min_ts_ns: int | None = _INT64_MIN,
    max_ts_ns: int | None = _INT64_MAX,
    pgn_prefix_max_len: int | None = None,
    pgn_prefix_printable_only: bool = False,
    error_cls: type[Exception] = CanLogError,
) -> NormalizedCanJ1939Query:
    """Validate and normalize reconstructed-J1939 filter, enum, cursor, and paging arguments once."""
    if direction not in ("forward", "backward"):
        raise error_cls(f"direction must be 'forward' or 'backward', got {direction!r}")
    if not _is_strict_int(limit) or limit < 0 or (max_limit is not None and limit > max_limit):
        if max_limit is not None:
            raise error_cls(f"limit must be an integer in 0..{max_limit}, got {limit!r}")
        raise error_cls(f"limit must be a non-negative integer, got {limit!r}")
    if scan_limit_chunks is not None:
        if (
            not _is_strict_int(scan_limit_chunks)
            or scan_limit_chunks < min_scan_limit_chunks
            or (max_scan_limit_chunks is not None and scan_limit_chunks > max_scan_limit_chunks)
        ):
            if max_scan_limit_chunks is not None:
                raise error_cls(
                    f"scan_limit_chunks must be an integer in "
                    f"{min_scan_limit_chunks}..{max_scan_limit_chunks}, got {scan_limit_chunks!r}"
                )
            raise error_cls(
                f"scan_limit_chunks must be an integer >= {min_scan_limit_chunks}, got {scan_limit_chunks!r}"
            )

    for nm, val in (("after_at_ns", after_at_ns), ("before_at_ns", before_at_ns)):
        if val is not None:
            if not _is_strict_int(val):
                raise error_cls(f"{nm} must be an integer, got {val!r}")
            if (min_ts_ns is not None and val < min_ts_ns) or (max_ts_ns is not None and val > max_ts_ns):
                raise error_cls(f"{nm} out of range: {val!r}")

    if after_seq is not None:
        if not _is_strict_int(after_seq) or after_seq < 0 or after_seq > max_seq:
            raise error_cls(f"after_seq must be an integer in 0..{max_seq}, got {after_seq!r}")
    if before_seq is not None:
        if not _is_strict_int(before_seq) or before_seq < min_before_seq or before_seq > max_seq:
            raise error_cls(
                f"before_seq must be an integer in {min_before_seq}..{max_seq}, got {before_seq!r}"
            )

    norm_pgn_prefix = _normalize_prefix_arg(
        pgn_prefix,
        "pgn_prefix",
        max_len=pgn_prefix_max_len,
        printable_only=pgn_prefix_printable_only,
        error_cls=error_cls,
    )
    flt = normalize_can_filter_args(
        network=network,
        networks=networks,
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
        error_cls=error_cls,
    )
    for nm, val in (("from_ns", flt.from_ns), ("to_ns", flt.to_ns)):
        if val is not None and (
            (min_ts_ns is not None and val < min_ts_ns) or (max_ts_ns is not None and val > max_ts_ns)
        ):
            raise error_cls(f"{nm} out of range: {val!r}")

    tr_names, tr_codes = _normalize_j1939_enum_values(
        transport, transports, J1939_TRANSPORT_TO_INT, "transport", "transports", error_cls
    )
    st_names, st_codes = _normalize_j1939_enum_values(
        status, statuses, J1939_STATUS_TO_INT, "status", "statuses", error_cls
    )

    return NormalizedCanJ1939Query(
        filter=flt,
        pgn_prefix=norm_pgn_prefix,
        transports=tr_names,
        transport_codes=tr_codes,
        statuses=st_names,
        status_codes=st_codes,
        direction=direction,  # type: ignore[arg-type]
        after_at_ns=after_at_ns,
        after_seq=after_seq,
        before_at_ns=before_at_ns,
        before_seq=before_seq,
        limit=limit,
        scan_limit_chunks=scan_limit_chunks,
    )


class CanLogReader:
    """Reader and query engine for ``vehicle-sil`` binary ``.canlog`` files (format 1).

    Opens a single pinned OS file handle in-process via ``vehicle_sil_can_log_c`` (C++
    ``CanLogFileReader``), reading the header, network table, footer/EOF chunk index, and
    per-network drop table once (or falling back to forward chunk recovery with
    ``clean_close = False`` when no clean-close footer is present). Every verification and
    query operation executes directly on that single held OS handle without reopening by path.
    """

    def __init__(self, path: _PathLike) -> None:
        """Open and validate a ``.canlog`` file at ``path`` via ``vehicle_sil_can_log_c``."""
        self._path = pathlib.Path(path)
        self._close_lock = threading.Lock()
        self._native: Any = None
        self._open_file_id: CanFileIdentity | None = None

        from . import _native_can_log

        try:
            native = _native_can_log.NativeCanLogReader.from_path(self._path)
        except _native_can_log.NativeCanLogUnavailableError as exc:
            raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from exc
        except _native_can_log.NativeCanLogCallError as exc:
            if exc.status == _native_can_log.VSL_CAN_LOG_ERR_NOT_FOUND:
                fnf = FileNotFoundError(errno.ENOENT, str(exc), os.fspath(self._path))
                raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from fnf
            raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from exc

        try:
            open_id = native.open_file_identity()
            if open_id is None:
                raise CanLogError(f"cannot open CAN log file {self._path}: not a regular file")
            initial_summary = native.summary()
            ret = initial_summary["retention"]
            self._open_file_id = CanFileIdentity(*open_id)
            self._library_path: pathlib.Path = native.library_path
            self._clean_close: bool = bool(ret["clean_close"])
            self._networks: tuple[str, ...] = tuple(str(n["name"]) for n in initial_summary["networks"])
            self._net_name_set: frozenset[str] = frozenset(self._networks)
            self._chunk_count: int = int(ret["chunk_count"])
            self._oldest_seq: int = int(ret["oldest_seq"])
            self._latest_seq: int = int(ret["latest_seq"])
            self._oldest_at_ns: int | None = ret["oldest_at_ns"]
            self._latest_at_ns: int | None = ret["latest_at_ns"]
            self._initial_retention: dict[str, Any] = dict(ret)
            self._native = native
        except _native_can_log.NativeCanLogCallError as exc:
            native.close()
            raise CanLogError(f"cannot open CAN log file {self._path}: {exc}") from exc
        except BaseException:
            native.close()
            raise

    @property
    def path(self) -> pathlib.Path:
        """Filesystem path of the opened ``.canlog`` file."""
        return self._path

    @property
    def native_library_path(self) -> pathlib.Path:
        """Resolved path of the ``vehicle_sil_can_log_c`` shared library backing this reader."""
        return self._library_path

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
        return self._chunk_count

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
        native = self._native
        return native is not None and bool(native.is_open)

    @property
    def open_file_identity(self) -> CanFileIdentity | None:
        """OS file identity ``(dev, ino, size, mtime_ns)`` captured when opened, or ``None`` if closed."""
        return self._open_file_id if self._native is not None else None

    def live_handle_identity(self) -> CanFileIdentity | None:
        """Live OS identity of the currently open handle, or ``None`` if closed."""
        native = self._native
        if native is None:
            return None
        try:
            ident = native.live_handle_identity()
        except Exception:
            return None
        return None if ident is None else CanFileIdentity(*ident)

    def current_path_identity(self) -> CanFileIdentity | None:
        """Current regular-file identity at the opened path on disk, or ``None`` if closed or missing."""
        native = self._native
        if native is None:
            return None
        try:
            ident = native.current_path_identity()
        except Exception:
            return None
        return None if ident is None else CanFileIdentity(*ident)

    def has_changed_on_disk(self) -> bool:
        """True when closed, when the path on disk changed, or when the open handle mutated in place."""
        native = self._native
        if native is None:
            return True
        return bool(native.has_changed_on_disk())

    @property
    def file_size(self) -> int:
        """Byte size of the pinned open OS file handle (never reopens by path)."""
        native = self._require_native()
        try:
            return int(native.file_size())
        except Exception as exc:
            raise CanLogError(f"cannot stat open CAN log handle for {self._path}: {exc}") from exc

    def file_sha256(self) -> str:
        """Compute lowercase 64-hex-character SHA-256 over the pinned open OS file handle."""
        native = self._require_native()
        try:
            return str(native.file_sha256())
        except Exception as exc:
            raise CanLogError(f"cannot hash open CAN log handle for {self._path}: {exc}") from exc

    def close(self) -> None:
        """Close the native C ABI reader and release its underlying OS file handle."""
        with self._close_lock:
            native = self._native
            self._native = None
            self._open_file_id = None
            if native is not None:
                native.close()

    @property
    def latest_backend(self) -> str:
        """Backend identifier used by :meth:`latest` (always ``'native_c_abi'``)."""
        return "native_c_abi"

    def __enter__(self) -> CanLogReader:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def _require_native(self) -> Any:
        native = self._native
        if native is None:
            raise CanLogError(f"CAN log reader for {self._path} is closed")
        return native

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
            "data": data_bytes.hex().upper() if data_bytes else "",
            "rtr": rtr,
            "fd": fd,
            "j1939": _decode_j1939_id(can_id) if extended else None,
        }

    def summary(self) -> dict[str, Any]:
        """Return retention metadata and per-network frame/drop counters."""
        native = self._require_native()
        try:
            return native.summary()
        except Exception as exc:
            raise CanLogError(f"native CAN log summary() failed for {self._path}: {exc}") from exc

    def _query_via_native(
        self,
        *,
        op_name: str,
        allow_unbounded: bool,
        network: Union[str, Sequence[str], None],
        networks: Union[str, Sequence[str], None],
        can_id: int | None,
        can_ids: Sequence[int] | None,
        can_id_prefix: str | None,
        extended: bool | None,
        rtr: bool | None,
        fd: bool | None,
        pgn: int | None,
        pgns: Sequence[int] | None,
        pgn_prefix: str | None,
        sa: int | None,
        sas: Sequence[int] | None,
        da: int | None,
        das: Sequence[int] | None,
        da_kind: Literal["specific", "global", "none"] | None,
        from_ns: int | None,
        to_ns: int | None,
        from_ms: float | None,
        to_ms: float | None,
        direction: Literal["forward", "backward"],
        after_seq: int | None,
        before_seq: int | None,
        limit: int,
        scan_limit_chunks: int | None,
        _normalized: NormalizedCanFilter | None,
    ) -> dict[str, Any]:
        native = self._require_native()
        if direction not in ("forward", "backward"):
            raise CanLogError(f"direction must be 'forward' or 'backward', got {direction!r}")
        if not _is_strict_int(limit) or limit < 0:
            raise CanLogError(f"limit must be a non-negative integer, got {limit!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise CanLogError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if after_seq is not None and after_seq > _UINT64_MAX:
            raise CanLogError(f"after_seq out of uint64 range: {after_seq!r}")
        if before_seq is not None and (not _is_strict_int(before_seq) or before_seq < 1):
            raise CanLogError(f"before_seq must be a positive integer, got {before_seq!r}")
        if before_seq is not None and before_seq > _UINT64_MAX:
            raise CanLogError(f"before_seq out of positive uint64 range: {before_seq!r}")
        if scan_limit_chunks is not None and (
            not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
        ):
            raise CanLogError(
                f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}"
            )

        norm = (
            _normalized
            if _normalized is not None
            else normalize_can_filter_args(
                network=network,
                networks=networks,
                can_id=can_id,
                can_ids=can_ids,
                can_id_prefix=can_id_prefix,
                extended=extended,
                rtr=rtr,
                fd=fd,
                pgn=pgn,
                pgns=pgns,
                pgn_prefix=pgn_prefix,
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
        if norm.from_ns is not None and not (_INT64_MIN <= norm.from_ns <= _INT64_MAX):
            raise CanLogError(f"from_ns out of int64 range: {norm.from_ns!r}")
        if norm.to_ns is not None and not (_INT64_MIN <= norm.to_ns <= _INT64_MAX):
            raise CanLogError(f"to_ns out of int64 range: {norm.to_ns!r}")

        impossible = norm.impossible or (
            norm.networks is not None and not any(n in self._net_name_set for n in norm.networks)
        )
        if impossible:
            return {
                "retention": dict(self._initial_retention),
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
                can_id_prefix=norm.can_id_prefix or "",
                pgns=tuple(sorted(norm.pgns)) if norm.pgns is not None else (),
                pgn_prefix=norm.pgn_prefix or "",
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
                allow_unbounded=allow_unbounded,
            )
        except Exception as exc:
            raise CanLogError(f"native CAN log {op_name}() failed for {self._path}: {exc}") from exc

        if raw_items:
            nets = self._networks
            n_nets = len(nets)
            ns_per_ms = _NS_PER_MS
            id_hex_cache: dict[int, str] = {}
            j1939_cache: dict[int, dict[str, Any]] = {}
            items: list[dict[str, Any]] = []
            append_item = items.append
            for seq, at_ns, net_idx, cid, flags, dlc, data_bytes in raw_items:
                ext = bool(flags & 0x01)
                id_key = (cid << 1) | (1 if ext else 0)
                id_hex = id_hex_cache.get(id_key)
                if id_hex is None:
                    id_hex = f"0x{cid:08X}" if ext else f"0x{cid:03X}"
                    id_hex_cache[id_key] = id_hex
                if ext:
                    j1939_tpl = j1939_cache.get(cid)
                    if j1939_tpl is None:
                        j1939_tpl = _decode_j1939_id(cid)
                        j1939_cache[cid] = j1939_tpl
                    j1939_val: dict[str, Any] | None = j1939_tpl.copy()
                else:
                    j1939_val = None
                append_item({
                    "seq": seq,
                    "at_ns": at_ns,
                    "at_ms": at_ns / ns_per_ms,
                    "network": nets[net_idx] if net_idx < n_nets else "",
                    "id": cid,
                    "id_hex": id_hex,
                    "extended": ext,
                    "dlc": dlc,
                    "data": data_bytes.hex().upper() if data_bytes else "",
                    "rtr": bool(flags & 0x02),
                    "fd": bool(flags & 0x04),
                    "j1939": j1939_val,
                })
        else:
            items = []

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

    def query(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: int | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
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
        """Query CAN frames in-process via ``vehicle_sil_can_log_c`` with monotonic ``frame_seq`` cursor paging.

        Returned ``items`` are always ordered by ascending ``seq`` regardless of ``direction``.
        ``scan_limit_chunks=None`` or ``0`` scans all matching chunks in range (unbounded); a positive
        value sets the exact chunk decode budget. ``limit=0`` performs a zero-limit probe (stopping on
        the first matching frame with ``items=[]`` and ``cursor_seq=None``), and positive ``limit``
        values (including ``> 2000``) are honored without capping. 64-bit integer bounds on ``from_ns``,
        ``to_ns`` (signed ``int64``) and ``after_seq``, ``before_seq`` (unsigned ``uint64``) are
        enforced explicitly.
        """
        return self._query_via_native(
            op_name="query",
            allow_unbounded=True,
            network=network,
            networks=networks,
            can_id=can_id,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            direction=direction,
            after_seq=after_seq,
            before_seq=before_seq,
            limit=limit,
            scan_limit_chunks=scan_limit_chunks,
            _normalized=_normalized,
        )

    def buckets(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        can_id: int | None = None,
        can_ids: Sequence[int] | None = None,
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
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
    ) -> dict[str, Any]:
        """Compute time-bucket density counts across ``[from_ns, to_ns]`` via ``vehicle_sil_can_log_c``."""
        native = self._require_native()
        if not _is_strict_int(bucket_count) or bucket_count < 1 or bucket_count > 500:
            raise CanLogError(f"bucket_count must be an integer in 1..500, got {bucket_count!r}")
        if after_seq is not None and (not _is_strict_int(after_seq) or after_seq < 0):
            raise CanLogError(f"after_seq must be a non-negative integer, got {after_seq!r}")
        if after_seq is not None and after_seq > _UINT64_MAX:
            raise CanLogError(f"after_seq out of uint64 range: {after_seq!r}")
        if scan_limit_chunks is not None and (
            not _is_strict_int(scan_limit_chunks) or scan_limit_chunks < 0
        ):
            raise CanLogError(
                f"scan_limit_chunks must be a non-negative integer, got {scan_limit_chunks!r}"
            )
        if not isinstance(exact, bool):
            raise CanLogError(f"exact must be a bool, got {exact!r}")

        norm = (
            _normalized
            if _normalized is not None
            else normalize_can_filter_args(
                network=network,
                networks=networks,
                can_id=can_id,
                can_ids=can_ids,
                can_id_prefix=can_id_prefix,
                extended=extended,
                rtr=rtr,
                fd=fd,
                pgn=pgn,
                pgns=pgns,
                pgn_prefix=pgn_prefix,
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
        if norm.from_ns is not None and not (_INT64_MIN <= norm.from_ns <= _INT64_MAX):
            raise CanLogError(f"from_ns out of int64 range: {norm.from_ns!r}")
        if norm.to_ns is not None and not (_INT64_MIN <= norm.to_ns <= _INT64_MAX):
            raise CanLogError(f"to_ns out of int64 range: {norm.to_ns!r}")

        try:
            (
                retention,
                range_from_ns,
                range_to_ns,
                raw_buckets,
                approximate,
                complete,
                cursor_seq,
                _scanned_chunks,
                _skipped_chunks,
            ) = native.buckets_raw(
                networks=tuple(sorted(norm.networks)) if (not norm.impossible and norm.networks is not None) else (),
                can_ids=tuple(sorted(norm.can_ids)) if (not norm.impossible and norm.can_ids is not None) else (),
                can_id_prefix="" if norm.impossible else (norm.can_id_prefix or ""),
                pgns=tuple(sorted(norm.pgns)) if (not norm.impossible and norm.pgns is not None) else (),
                pgn_prefix="" if norm.impossible else (norm.pgn_prefix or ""),
                sas=tuple(sorted(norm.sas)) if (not norm.impossible and norm.sas is not None) else (),
                das=tuple(sorted(norm.das)) if (not norm.impossible and norm.das is not None) else (),
                extended=None if norm.impossible else norm.extended,
                rtr=None if norm.impossible else norm.rtr,
                fd=None if norm.impossible else norm.fd,
                da_kind=None if norm.impossible else norm.da_kind,
                from_ns=norm.from_ns,
                to_ns=norm.to_ns,
                after_seq=after_seq,
                bucket_count=bucket_count,
                scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
                exact=exact,
                force_empty=norm.impossible,
                allow_unbounded=False,
            )
        except Exception as exc:
            raise CanLogError(f"native CAN log buckets() failed for {self._path}: {exc}") from exc

        ns_per_ms = _NS_PER_MS
        bucket_list = [
            {
                "from_ns": b_from,
                "to_ns": b_to,
                "from_ms": b_from / ns_per_ms,
                "to_ms": b_to / ns_per_ms,
                "count": cnt,
                "first_seq": fseq,
                "last_seq": lseq,
            }
            for b_from, b_to, cnt, fseq, lseq in raw_buckets
        ]

        return {
            "retention": retention,
            "from_ns": range_from_ns,
            "to_ns": range_to_ns,
            "from_ms": range_from_ns / ns_per_ms,
            "to_ms": range_to_ns / ns_per_ms,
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
        native = self._require_native()
        if not _is_strict_int(max_keys) or max_keys < 1:
            raise CanLogError(f"max_keys must be a positive integer, got {max_keys!r}")
        if not isinstance(include_prev_dlc, bool):
            raise CanLogError(f"include_prev_dlc must be a bool, got {include_prev_dlc!r}")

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
        can_id_prefix: str | None = None,
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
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
        """Bounded cursor-paged ``CanLogFileReader::query()`` executed in-process over the held C ABI handle.

        Matches bounded C++ ``CanLogFileReader::query()`` paging defaults: positive ``limit`` values are
        clamped to ``2000`` (``kMaxCanQueryLimit``; ``limit=0`` probes metadata/eviction stopping on the
        first matching frame with ``items=[]`` and ``cursor_seq=None``), and ``scan_limit_chunks``
        defaults to ``64`` (clamped to ``256`` when positive; ``None`` or ``0`` uses the C++ default
        ``64``). 64-bit integer bounds on ``from_ns``, ``to_ns`` (signed ``int64``) and ``after_seq``,
        ``before_seq`` (unsigned ``uint64``) are enforced explicitly rather than wrapping.
        """
        return self._query_via_native(
            op_name="query_native",
            allow_unbounded=False,
            network=network,
            networks=networks,
            can_id=can_id,
            can_ids=can_ids,
            can_id_prefix=can_id_prefix,
            extended=extended,
            rtr=rtr,
            fd=fd,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            direction=direction,
            after_seq=after_seq,
            before_seq=before_seq,
            limit=limit,
            scan_limit_chunks=scan_limit_chunks,
            _normalized=_normalized,
        )

    def stats(
        self,
        *,
        max_ids: int | None = None,
    ) -> dict[str, Any]:
        """Aggregate per-network, per-ID, and per-PGN statistics across 100% of retained chunks via ``vehicle_sil_can_log_c``."""
        native = self._require_native()
        if max_ids is not None and (not _is_strict_int(max_ids) or max_ids < 0):
            raise CanLogError(f"max_ids must be a non-negative integer or None, got {max_ids!r}")

        try:
            (
                retention,
                nets,
                by_network,
                raw_by_id,
                raw_by_pgn,
                scanned_frames,
                scanned_chunks,
                complete,
            ) = native.stats_raw()
        except Exception as exc:
            raise CanLogError(f"native CAN log stats() failed for {self._path}: {exc}") from exc

        ns_per_ms = _NS_PER_MS
        id_groups: list[dict[str, Any]] = []
        for net_name, cid, ext, cnt, first_ns, last_ns in raw_by_id:
            id_groups.append({
                "network": net_name,
                "id": cid,
                "id_hex": _format_can_id_hex(cid, ext),
                "extended": ext,
                "count": cnt,
                "first_at_ns": first_ns,
                "last_at_ns": last_ns,
                "first_ms": first_ns / ns_per_ms,
                "last_ms": last_ns / ns_per_ms,
                "j1939": _decode_j1939_id(cid) if ext else None,
            })

        std_groups = [g for g in id_groups if not g["extended"]]
        pgn_groups = [
            {
                "network": net_name,
                "pgn": pgn_val,
                "pgn_hex": f"0x{pgn_val:04X}",
                "count": cnt,
                "sources": [f"0x{sa:02X}" for sa in src_bytes],
                "first_at_ns": first_ns,
                "last_at_ns": last_ns,
                "first_ms": first_ns / ns_per_ms,
                "last_ms": last_ns / ns_per_ms,
            }
            for net_name, pgn_val, cnt, src_bytes, first_ns, last_ns in raw_by_pgn
        ]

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
            "format": CAN_LOG_FORMAT_VERSION,
            "source": "can_log",
            "complete": complete,
            "retention": retention,
            "networks": nets,
            "total": retention["retained_frames"],
            "scanned_frames": scanned_frames,
            "scanned_chunks": scanned_chunks,
            "by_network": by_network,
            "by_id": _pack(id_groups),
            "by_standard_id": _pack(std_groups),
            "by_pgn": _pack(pgn_groups),
        }

    def frame_counts_in_range(self, from_ns: int, to_ns: int) -> Counter[tuple[Any, ...]]:
        """Stream retained frames in ``[from_ns, to_ns]`` into a canonical frame-tuple multiset."""
        self._require_native()
        from_ns = _validate_ns(from_ns, "from_ns")
        to_ns = _validate_ns(to_ns, "to_ns")
        counts: Counter[tuple[Any, ...]] = Counter()
        if from_ns > to_ns:
            return counts
        after_seq: int | None = None
        while True:
            page = self.query(
                from_ns=from_ns,
                to_ns=to_ns,
                after_seq=after_seq,
                limit=2000,
                scan_limit_chunks=0,
            )
            for fr in page["items"]:
                counts[(
                    fr["at_ms"],
                    fr["network"],
                    fr["id"],
                    fr["extended"],
                    fr["dlc"],
                    fr["data"],
                    fr["rtr"],
                    fr["fd"],
                )] += 1
            if not page["has_more"]:
                break
            cursor = page["cursor_seq"]
            if cursor is None or (after_seq is not None and cursor <= after_seq):
                break
            after_seq = cursor
        return counts

    def j1939_messages(
        self,
        *,
        network: Union[str, Sequence[str], None] = None,
        networks: Union[str, Sequence[str], None] = None,
        pgn: int | None = None,
        pgns: Sequence[int] | None = None,
        pgn_prefix: str | None = None,
        sa: int | None = None,
        sas: Sequence[int] | None = None,
        da: int | None = None,
        das: Sequence[int] | None = None,
        da_kind: Literal["specific", "global", "none"] | None = None,
        transport: str | None = None,
        transports: Sequence[str] | None = None,
        status: str | None = None,
        statuses: Sequence[str] | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        from_ms: float | None = None,
        to_ms: float | None = None,
        direction: Literal["forward", "backward"] = "forward",
        after_at_ns: int | None = None,
        after_seq: int | None = None,
        before_at_ns: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = None,
        allow_unbounded: bool = True,
    ) -> dict[str, Any]:
        """Reconstruct and query 1-message=1-row J1939 messages via ``vehicle_sil_can_log_c``.

        Reuses C++ ``vehicle_sil::j1939::TransferSniffer`` per ``(Run, Bus)`` with per-chunk
        checkpoint caching and post-reconstruction filtering (including ``pgn_prefix``).
        """
        native = self._require_native()
        q = normalize_can_j1939_query_args(
            network=network,
            networks=networks,
            pgn=pgn,
            pgns=pgns,
            pgn_prefix=pgn_prefix,
            sa=sa,
            sas=sas,
            da=da,
            das=das,
            da_kind=da_kind,
            transport=transport,
            transports=transports,
            status=status,
            statuses=statuses,
            from_ns=from_ns,
            to_ns=to_ns,
            from_ms=from_ms,
            to_ms=to_ms,
            direction=direction,
            after_at_ns=after_at_ns,
            after_seq=after_seq,
            before_at_ns=before_at_ns,
            before_seq=before_seq,
            limit=limit,
            scan_limit_chunks=scan_limit_chunks,
            error_cls=CanLogError,
        )
        norm = q.filter
        norm_pgn_prefix = q.pgn_prefix
        tr_codes = q.transport_codes
        st_codes = q.status_codes

        impossible = norm.impossible or (
            norm.networks is not None and not any(n in self._net_name_set for n in norm.networks)
        )
        if impossible:
            return {
                "retention": dict(self._initial_retention),
                "networks": list(self._networks),
                "items": [],
                "has_more": False,
                "scan_limited": False,
                "cursor_at_ns": None,
                "cursor_seq": None,
                "scanned_chunks": 0,
                "skipped_chunks": 0,
                "total_chunks_in_range": 0,
                "requested_evicted": False,
                "skipped_non_j1939_frames": 0,
            }

        try:
            (
                retention,
                res_nets,
                raw_items,
                has_more,
                scan_limited,
                cursor_at_ns,
                cursor_seq,
                scanned_chunks,
                skipped_chunks,
                total_chunks_in_range,
                requested_evicted,
                skipped_non_j1939_frames,
            ) = native.j1939_messages_raw(
                networks=tuple(sorted(norm.networks)) if norm.networks is not None else (),
                pgns=tuple(sorted(norm.pgns)) if norm.pgns is not None else (),
                pgn_prefix=norm_pgn_prefix or "",
                sas=tuple(sorted(norm.sas)) if norm.sas is not None else (),
                das=tuple(sorted(norm.das)) if norm.das is not None else (),
                da_kind=norm.da_kind,
                transports=tr_codes,
                statuses=st_codes,
                from_ns=norm.from_ns,
                to_ns=norm.to_ns,
                direction=direction,
                after_at_ns=after_at_ns,
                after_seq=after_seq,
                before_at_ns=before_at_ns,
                before_seq=before_seq,
                limit=limit,
                scan_limit_chunks=0 if scan_limit_chunks is None else scan_limit_chunks,
                allow_unbounded=allow_unbounded,
            )
        except Exception as exc:
            raise CanLogError(f"native CAN log j1939_messages() failed for {self._path}: {exc}") from exc

        items = [_format_j1939_message_dict(raw_m, res_nets) for raw_m in raw_items]
        return {
            "retention": retention,
            "networks": res_nets,
            "items": items,
            "has_more": has_more,
            "scan_limited": scan_limited,
            "cursor_at_ns": cursor_at_ns,
            "cursor_seq": cursor_seq,
            "scanned_chunks": scanned_chunks,
            "skipped_chunks": skipped_chunks,
            "total_chunks_in_range": total_chunks_in_range,
            "requested_evicted": requested_evicted,
            "skipped_non_j1939_frames": skipped_non_j1939_frames,
        }

    def j1939_message_detail(self, first_seq: int) -> dict[str, Any]:
        """Return full reconstructed J1939 message + chronological constituent raw frames for ``first_seq``."""
        native = self._require_native()
        if not _is_strict_int(first_seq) or first_seq < 1 or first_seq > _UINT64_MAX:
            raise CanLogError(f"first_seq must be a positive uint64 integer, got {first_seq!r}")

        try:
            (
                retention,
                res_nets,
                found,
                evicted,
                partial_frames_evicted,
                raw_msg,
                raw_frames,
            ) = native.j1939_message_detail_raw(first_seq)
        except Exception as exc:
            raise CanLogError(
                f"native CAN log j1939_message_detail() failed for {self._path}: {exc}"
            ) from exc

        ns_per_ms = _NS_PER_MS
        message = _format_j1939_message_dict(raw_msg, res_nets) if (found and raw_msg is not None) else None
        frames_out: list[dict[str, Any]] = []
        for (
            seq,
            at_ns,
            net_idx,
            cid,
            flags,
            dlc,
            data_bytes,
            role_i,
            tp_seq,
            retransmit,
            conflicting,
            bad_packet,
            from_responder,
        ) in raw_frames:
            ext = bool(flags & 0x01)
            role_s = _J1939_ROLE_NAMES[role_i] if 0 <= role_i < len(_J1939_ROLE_NAMES) else "dt"
            frames_out.append({
                "frame": {
                    "seq": seq,
                    "at_ns": at_ns,
                    "at_ms": at_ns / ns_per_ms,
                    "network": res_nets[net_idx] if net_idx < len(res_nets) else "",
                    "id": cid,
                    "id_hex": _format_can_id_hex(cid, ext),
                    "extended": ext,
                    "dlc": dlc,
                    "data": data_bytes.hex().upper() if data_bytes else "",
                    "rtr": bool(flags & 0x02),
                    "fd": bool(flags & 0x04),
                    "j1939": _decode_j1939_id(cid) if ext else None,
                },
                "role": role_s,
                "tp_seq": tp_seq,
                "retransmit": retransmit,
                "conflicting": conflicting,
                "bad_packet": bad_packet,
                "from_responder": from_responder,
                "direction": "responder" if from_responder else "initiator",
            })

        return {
            "retention": retention,
            "networks": res_nets,
            "found": found,
            "evicted": evicted,
            "partial_frames_evicted": partial_frames_evicted,
            "message": message,
            "frames": frames_out,
        }


_J1939_TRANSPORT_NAMES: tuple[str, ...] = J1939_TRANSPORTS
_J1939_TRANSPORT_TO_INT: Mapping[str, int] = J1939_TRANSPORT_TO_INT

_J1939_STATUS_NAMES: tuple[str, ...] = J1939_STATUSES
_J1939_STATUS_TO_INT: Mapping[str, int] = J1939_STATUS_TO_INT

_J1939_ROLE_NAMES: tuple[str, ...] = (
    "single",
    "bam",
    "rts",
    "cts",
    "dt",
    "eom_ack",
    "abort",
    "orphan_data",
    "orphan_control",
    "malformed_announcement",
    "no_session",
)

_DA_KIND_INT_TO_NAME: tuple[str, ...] = ("specific", "global", "none")


def _format_j1939_message_dict(
    raw_msg: tuple[Any, ...],
    networks: Sequence[str],
) -> dict[str, Any]:
    (
        first_seq,
        last_seq,
        at_ns,
        started_at_ns,
        ack_at_ns,
        net_idx,
        transport_i,
        status_i,
        abort_reason,
        priority,
        pgn,
        pdu1,
        sa,
        da,
        da_kind_i,
        length,
        expected_length,
        packets_expected,
        packets_received,
        frame_count,
        retransmit_count,
        conflicting_packets,
        data_bytes,
    ) = raw_msg
    ns_per_ms = _NS_PER_MS
    net_name = networks[net_idx] if net_idx < len(networks) else ""
    transport_s = (
        _J1939_TRANSPORT_NAMES[transport_i]
        if 0 <= transport_i < len(_J1939_TRANSPORT_NAMES)
        else "single"
    )
    status_s = (
        _J1939_STATUS_NAMES[status_i]
        if 0 <= status_i < len(_J1939_STATUS_NAMES)
        else "incomplete"
    )
    da_kind_s = (
        _DA_KIND_INT_TO_NAME[da_kind_i]
        if 0 <= da_kind_i < len(_DA_KIND_INT_TO_NAME)
        else "none"
    )
    return {
        "seq": first_seq,
        "first_seq": first_seq,
        "last_seq": last_seq,
        "at_ns": at_ns,
        "at_ms": at_ns / ns_per_ms,
        "started_at_ns": started_at_ns,
        "started_at_ms": started_at_ns / ns_per_ms,
        "ack_at_ns": ack_at_ns,
        "ack_at_ms": (ack_at_ns / ns_per_ms) if ack_at_ns is not None else None,
        "network": net_name,
        "transport": transport_s,
        "status": status_s,
        "abort_reason": abort_reason,
        "priority": priority,
        "pgn": pgn,
        "pgn_hex": f"0x{pgn:04X}" if pgn is not None else None,
        "pdu1": pdu1,
        "sa": sa,
        "sa_hex": f"0x{sa:02X}",
        "da": da,
        "da_hex": f"0x{da:02X}" if da is not None else None,
        "da_kind": da_kind_s,
        "length": length,
        "expected_length": expected_length,
        "packets_expected": packets_expected,
        "packets_received": packets_received,
        "frame_count": frame_count,
        "retransmit_count": retransmit_count,
        "conflicting_packets": conflicting_packets,
        "data": data_bytes.hex().upper() if data_bytes else "",
    }


def _normalize_j1939_enum_list(
    single: str | None,
    plural: Sequence[str] | None,
    mapping: Mapping[str, int],
    singular_name: str,
    plural_name: str,
    error_cls: type[Exception],
) -> tuple[int, ...]:
    _, codes = _normalize_j1939_enum_values(single, plural, mapping, singular_name, plural_name, error_cls)
    return codes


def _reader_evicted_in_range(
    reader: CanLogReader,
    from_ns: int | None,
    to_ns: int | None,
) -> bool:
    summary = reader.summary()
    return assess_can_log_scope_loss(
        summary,
        from_ns=from_ns,
        to_ns=to_ns,
    ).requested_evicted


def diff_can_logs(
    before: CanLogReader,
    after: CanLogReader,
    *,
    from_ns: int | None = None,
    to_ns: int | None = None,
    max_diffs: int = 20,
) -> dict[str, Any]:
    """Compare two ``CanLogReader`` instances across 100% of chunks in ``[from_ns, to_ns]`` via ``vehicle_sil_can_log_c``.

    Uses chunk-level CRC-32 + exact payload byte-compare fast-skip and suffix-min timestamp
    watermark flushing in C++ so memory stays O(1 chunk) with no 256-chunk cap and zero
    subprocess spawns or path reopens. Sets ``identical=False`` whenever any frame differs OR
    either side evicted frames in ``[from_ns, to_ns]``. Raises ``CanLogError`` when both
    ``from_ns`` and ``to_ns`` are provided with ``from_ns > to_ns``.
    """
    if not isinstance(before, CanLogReader) or not isinstance(after, CanLogReader):
        raise CanLogError("before and after must be CanLogReader instances")
    native_a = before._require_native()
    native_b = native_a if before is after else after._require_native()
    if from_ns is not None:
        from_ns = _validate_ns(from_ns, "from_ns")
        if not (_INT64_MIN <= from_ns <= _INT64_MAX):
            raise CanLogError(f"from_ns out of int64 range: {from_ns!r}")
    if to_ns is not None:
        to_ns = _validate_ns(to_ns, "to_ns")
        if not (_INT64_MIN <= to_ns <= _INT64_MAX):
            raise CanLogError(f"to_ns out of int64 range: {to_ns!r}")
    if from_ns is not None and to_ns is not None and from_ns > to_ns:
        raise CanLogError(f"from_ns ({from_ns}) must be <= to_ns ({to_ns})")
    if not _is_strict_int(max_diffs) or max_diffs < 0:
        raise CanLogError(f"max_diffs must be a non-negative integer, got {max_diffs!r}")

    try:
        from . import _native_can_log

        (
            identical,
            evicted_before,
            evicted_after,
            raw_only_before,
            raw_only_after,
            total_before,
            total_after,
            fast_skipped,
            scanned_a,
            scanned_b,
        ) = _native_can_log.NativeCanLogReader.diff_raw(
            native_a,
            native_b,
            from_ns=from_ns,
            to_ns=to_ns,
            max_diffs=max_diffs,
        )
    except Exception as exc:
        raise CanLogError(
            f"native CAN log diff_can_logs() failed for {before._path} vs {after._path}: {exc}"
        ) from exc

    ns_per_ms = _NS_PER_MS
    only_before = [
        {
            "at_ns": at_ns,
            "at_ms": at_ns / ns_per_ms,
            "network": net_name,
            "id": cid,
            "id_hex": _format_can_id_hex(cid, bool(flags & 0x01)),
            "extended": bool(flags & 0x01),
            "dlc": dlc,
            "data": data_bytes.hex().upper() if data_bytes else "",
            "rtr": bool(flags & 0x02),
            "fd": bool(flags & 0x04),
            "j1939": _decode_j1939_id(cid) if (flags & 0x01) else None,
        }
        for at_ns, net_name, cid, flags, dlc, data_bytes in raw_only_before
    ]
    only_after = [
        {
            "at_ns": at_ns,
            "at_ms": at_ns / ns_per_ms,
            "network": net_name,
            "id": cid,
            "id_hex": _format_can_id_hex(cid, bool(flags & 0x01)),
            "extended": bool(flags & 0x01),
            "dlc": dlc,
            "data": data_bytes.hex().upper() if data_bytes else "",
            "rtr": bool(flags & 0x02),
            "fd": bool(flags & 0x04),
            "j1939": _decode_j1939_id(cid) if (flags & 0x01) else None,
        }
        for at_ns, net_name, cid, flags, dlc, data_bytes in raw_only_after
    ]
    diff_total = total_before + total_after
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


@dataclasses.dataclass(frozen=True)
class NetworkGapInfo:
    """Per-network eviction and untimed-drop status from ``CanLogReader.summary()``."""

    network: str
    dropped_frames: int
    dropped_from_ns: int | None
    dropped_before_ns: int | None
    untimed_dropped: int
    evicted_in_scope: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "network": self.network,
            "dropped_frames": self.dropped_frames,
            "dropped_from_ns": self.dropped_from_ns,
            "dropped_before_ns": self.dropped_before_ns,
            "untimed_dropped": self.untimed_dropped,
            "evicted_in_scope": self.evicted_in_scope,
        }


@dataclasses.dataclass(frozen=True)
class SourceGapSummary:
    """Authoritative scope-loss assessment derived from ``CanLogReader.summary()``.

    Distinguishes ring-buffer eviction overlapping the requested scope (``requested_evicted``),
    unclean file closure (``clean_close == False``), recording-wide drop totals, and untimed
    drops on the matching network(s) (which carry no capture timestamp and therefore cannot be
    attributed to a specific time window).
    """

    may_have_gaps: bool
    clean_close: bool
    requested_evicted: bool
    matching_networks_have_untimed_drops: bool
    matching_networks_untimed_dropped: int
    recording_dropped_frames: int
    recording_untimed_dropped: int
    affected_networks: tuple[NetworkGapInfo, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "may_have_gaps": self.may_have_gaps,
            "clean_close": self.clean_close,
            "requested_evicted": self.requested_evicted,
            "matching_networks_have_untimed_drops": self.matching_networks_have_untimed_drops,
            "matching_networks_untimed_dropped": self.matching_networks_untimed_dropped,
            "recording_dropped_frames": self.recording_dropped_frames,
            "recording_untimed_dropped": self.recording_untimed_dropped,
            "affected_networks": [n.to_dict() for n in self.affected_networks],
        }


def assess_can_log_scope_loss(
    summary: Mapping[str, Any],
    *,
    networks: Union[str, Sequence[str], frozenset[str], set[str], None] = None,
    from_ns: int | None = None,
    to_ns: int | None = None,
    after_seq: int | None = None,
    before_seq: int | None = None,
    query_requested_evicted: bool = False,
) -> SourceGapSummary:
    """Assess whether the requested CAN log scope may have missing frames.

    Uses ``CanLogReader.summary()`` (``retention`` + per-network ``networks[]``) as the single
    source of truth. Preserves conservative overlap semantics (``from_ns <= dropped_before_ns``)
    shared with ``diff_can_logs()`` and mixed binary/inline timeline diff, while handling
    per-network eviction boundaries, omitted ``from_ns`` leading eviction, sequence cursor
    anchoring, and timestamp-less ``untimed_dropped`` counters honestly.
    """
    ret = summary["retention"]
    clean_close = bool(ret.get("clean_close", False))
    rec_dropped = int(ret.get("dropped_frames", 0))
    rec_untimed = int(ret.get("untimed_dropped", 0))
    retained_frames = int(ret.get("retained_frames", 0))
    oldest_seq = int(ret.get("oldest_seq", 0))
    oldest_at_ns = ret.get("oldest_at_ns")
    net_entries = list(summary.get("networks", []))

    selected_set: frozenset[str] | None
    if networks is None:
        selected_set = None
    elif isinstance(networks, str):
        selected_set = frozenset((networks,))
    else:
        selected_set = frozenset(networks)

    seq_empty_prefix = before_seq is not None and before_seq <= 1
    seq_anchored_in_retained = (
        clean_close
        and retained_frames > 0
        and oldest_seq > 1
        and after_seq is not None
        and after_seq + 1 >= oldest_seq
    )
    seq_hits_evicted = (
        not seq_empty_prefix
        and oldest_seq > 1
        and (
            (after_seq is not None and after_seq + 1 < oldest_seq)
            or (before_seq is not None and before_seq > 1 and before_seq <= oldest_seq)
        )
    )

    evicted_any = False
    if not seq_empty_prefix:
        if rec_dropped > 0:
            if not clean_close:
                evicted_any = True
            elif selected_set is None:
                if retained_frames == 0:
                    evicted_any = True
                elif not seq_anchored_in_retained:
                    if from_ns is None:
                        evicted_any = True
                    elif oldest_at_ns is not None and from_ns < oldest_at_ns:
                        evicted_any = True
                    elif seq_hits_evicted or query_requested_evicted:
                        evicted_any = True
        elif query_requested_evicted and selected_set is None:
            evicted_any = True

    matching_untimed = 0
    affected: list[NetworkGapInfo] = []
    for entry in net_entries:
        name = str(entry["name"])
        if selected_set is not None and name not in selected_set:
            continue
        ndrop = int(entry.get("dropped_frames", 0))
        nuntimed = int(entry.get("untimed_dropped", 0))
        df_ns = entry.get("dropped_from_ns")
        db_ns = entry.get("dropped_before_ns")
        matching_untimed += nuntimed

        net_evicted = False
        if ndrop > 0 and not seq_empty_prefix:
            if not clean_close or retained_frames == 0:
                net_evicted = True
            elif seq_anchored_in_retained:
                net_evicted = False
            elif seq_hits_evicted:
                net_evicted = True
            elif from_ns is None:
                starts_before_to = to_ns is None or df_ns is None or df_ns <= to_ns
                net_evicted = starts_before_to
            else:
                starts_before_to = to_ns is None or df_ns is None or df_ns <= to_ns
                ends_at_or_after_from = db_ns is None or from_ns <= db_ns
                net_evicted = starts_before_to and ends_at_or_after_from

        if net_evicted:
            evicted_any = True
        if net_evicted or nuntimed > 0:
            affected.append(
                NetworkGapInfo(
                    network=name,
                    dropped_frames=ndrop,
                    dropped_from_ns=df_ns,
                    dropped_before_ns=db_ns,
                    untimed_dropped=nuntimed,
                    evicted_in_scope=net_evicted,
                )
            )

    if selected_set is None:
        matching_untimed = max(matching_untimed, rec_untimed)

    matching_has_untimed = matching_untimed > 0
    may_have_gaps = evicted_any or (not clean_close) or matching_has_untimed

    return SourceGapSummary(
        may_have_gaps=may_have_gaps,
        clean_close=clean_close,
        requested_evicted=evicted_any,
        matching_networks_have_untimed_drops=matching_has_untimed,
        matching_networks_untimed_dropped=matching_untimed,
        recording_dropped_frames=rec_dropped,
        recording_untimed_dropped=rec_untimed,
        affected_networks=tuple(affected),
    )
