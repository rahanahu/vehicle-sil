# SPDX-License-Identifier: MIT
"""Lazy ``ctypes`` binding for the private ``vehicle_sil_can_log_c`` shared library.

Imported ONLY on demand when ``CanLogReader`` opens a binary ``.canlog`` file —
never at ``import vehicle_sil_control``, ``import vehicle_sil_control.can_log``,
``import vehicle_sil_control.timeline``, or ``Timeline.load()``, so JSON-only and
legacy inline ``Timeline`` workflows run under ``python -S`` without gRPC and
without a compiled native library.
"""

from __future__ import annotations

import contextlib
import ctypes
import os
import pathlib
import struct
import sys
import threading
from typing import Any, Iterator, Sequence

if os.name == "nt":
    NATIVE_LIB_FILENAME = "vehicle_sil_can_log_c.dll"
elif sys.platform == "darwin":
    NATIVE_LIB_FILENAME = "libvehicle_sil_can_log_c.dylib"
else:
    NATIVE_LIB_FILENAME = "libvehicle_sil_can_log_c.so"

VSL_CAN_LOG_C_ABI_VERSION = 8
VSL_CAN_LOG_C_ABI_MIN_VERSION = 8

VSL_CAN_LOG_OK = 0
VSL_CAN_LOG_ERR_INVALID_ARG = 1
VSL_CAN_LOG_ERR_NOT_OPEN = 2
VSL_CAN_LOG_ERR_IO = 3
VSL_CAN_LOG_ERR_CORRUPT = 4
VSL_CAN_LOG_ERR_OOM = 5
VSL_CAN_LOG_ERR_INTERNAL = 6
VSL_CAN_LOG_ERR_NOT_FOUND = 7

VSL_CAN_CODEC_OK = 0
VSL_CAN_CODEC_ERR_INVALID_ARG = 1
VSL_CAN_CODEC_ERR_INVALID_SCHEMA = 2
VSL_CAN_CODEC_ERR_CONFLICT = 3
VSL_CAN_CODEC_ERR_NOT_FOUND = 4
VSL_CAN_CODEC_ERR_OOM = 5
VSL_CAN_CODEC_ERR_INTERNAL = 6

VSL_CAN_FRAME_FLAG_EXTENDED = 1 << 0
VSL_CAN_FRAME_FLAG_RTR = 1 << 1
VSL_CAN_FRAME_FLAG_FD = 1 << 2

VSL_CAN_DIRECTION_FORWARD = 0
VSL_CAN_DIRECTION_BACKWARD = 1

VSL_CAN_DA_KIND_ANY = -1
VSL_CAN_DA_KIND_SPECIFIC = 0
VSL_CAN_DA_KIND_GLOBAL = 1
VSL_CAN_DA_KIND_NONE = 2

VSL_CAN_J1939_TRANSPORT_SINGLE = 0
VSL_CAN_J1939_TRANSPORT_BAM = 1
VSL_CAN_J1939_TRANSPORT_RTS_CTS = 2

VSL_CAN_J1939_STATUS_COMPLETE = 0
VSL_CAN_J1939_STATUS_IN_PROGRESS = 1
VSL_CAN_J1939_STATUS_INCOMPLETE = 2
VSL_CAN_J1939_STATUS_ABORTED_BY_SENDER = 3
VSL_CAN_J1939_STATUS_ABORTED_BY_RECEIVER = 4
VSL_CAN_J1939_STATUS_TIMED_OUT = 5
VSL_CAN_J1939_STATUS_REPLACED = 6
VSL_CAN_J1939_STATUS_LOST = 7
VSL_CAN_J1939_STATUS_REFUSED = 8
VSL_CAN_J1939_STATUS_EVICTED = 9
VSL_CAN_J1939_STATUS_ORPHAN = 10

VSL_CAN_J1939_ROLE_SINGLE = 0
VSL_CAN_J1939_ROLE_BAM = 1
VSL_CAN_J1939_ROLE_RTS = 2
VSL_CAN_J1939_ROLE_CTS = 3
VSL_CAN_J1939_ROLE_DATA = 4
VSL_CAN_J1939_ROLE_END_OF_MSG_ACK = 5
VSL_CAN_J1939_ROLE_ABORT = 6
VSL_CAN_J1939_ROLE_ORPHAN_DATA = 7
VSL_CAN_J1939_ROLE_ORPHAN_CONTROL = 8
VSL_CAN_J1939_ROLE_MALFORMED_ANNOUNCEMENT = 9
VSL_CAN_J1939_ROLE_NO_SESSION = 10

_NS_PER_MS = 1_000_000
_SIZE_T_MAX = (1 << (ctypes.sizeof(ctypes.c_size_t) * 8)) - 1
_UINT64_MAX = (1 << 64) - 1
_INT64_MIN = -(1 << 63)
_INT64_MAX = (1 << 63) - 1
_UINT32_MAX = (1 << 32) - 1
_UINT8_MAX = 0xFF


class NativeCanLogUnavailableError(RuntimeError):
    """Raised when ``vehicle_sil_can_log_c`` cannot be located or loaded."""


class NativeCanLogCallError(RuntimeError):
    """Raised when a ``vehicle_sil_can_log_c`` C ABI function returns a non-OK status."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _encode_optional_c_str(value: str, name: str) -> bytes | None:
    """Encode an optional C string, rejecting embedded NUL bytes before passing to ctypes."""
    if not value:
        return None
    if "\x00" in value:
        raise NativeCanLogCallError(
            VSL_CAN_LOG_ERR_INVALID_ARG, f"{name} must not contain NUL bytes"
        )
    return value.encode("utf-8")


class NativeCanCodecCallError(RuntimeError):
    """Raised when a ``vsl_can_codec_*`` C ABI function returns a non-OK status."""

    def __init__(self, status: int, message: str, detail_json: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.detail_json = detail_json


class _VslCanCodecBatchItem(ctypes.Structure):
    _fields_ = [
        ("network", ctypes.c_char_p),
        ("data", ctypes.c_void_p),
        ("data_len", ctypes.c_size_t),
        ("can_id_or_pgn", ctypes.c_uint32),
        ("kind", ctypes.c_uint8),
        ("extended", ctypes.c_uint8),
        ("rtr", ctypes.c_uint8),
        ("has_pgn", ctypes.c_uint8),
        ("sa", ctypes.c_uint8),
        ("has_da", ctypes.c_uint8),
        ("da", ctypes.c_uint8),
        ("transfer_status", ctypes.c_uint8),
    ]


class _VslCanFileIdentity(ctypes.Structure):
    _fields_ = [
        ("dev", ctypes.c_uint64),
        ("ino", ctypes.c_uint64),
        ("size", ctypes.c_uint64),
        ("mtime_ns", ctypes.c_int64),
    ]


class _VslCanChunkMeta(ctypes.Structure):
    _fields_ = [
        ("first_seq", ctypes.c_uint64),
        ("file_offset", ctypes.c_uint64),
        ("frame_count", ctypes.c_uint32),
        ("payload_size", ctypes.c_uint32),
        ("payload_crc32", ctypes.c_uint32),
        ("reserved", ctypes.c_uint32),
    ]


class _VslCanRetention(ctypes.Structure):
    _fields_ = [
        ("max_bytes", ctypes.c_uint64),
        ("retained_bytes", ctypes.c_uint64),
        ("total_frames", ctypes.c_uint64),
        ("retained_frames", ctypes.c_uint64),
        ("dropped_frames", ctypes.c_uint64),
        ("untimed_dropped", ctypes.c_uint64),
        ("oldest_seq", ctypes.c_uint64),
        ("latest_seq", ctypes.c_uint64),
        ("oldest_at_ns", ctypes.c_int64),
        ("latest_at_ns", ctypes.c_int64),
        ("chunk_count", ctypes.c_uint32),
        ("chunk_target_bytes", ctypes.c_uint32),
        ("available", ctypes.c_uint8),
        ("recording", ctypes.c_uint8),
        ("closed", ctypes.c_uint8),
        ("clean_close", ctypes.c_uint8),
        ("has_oldest_at_ns", ctypes.c_uint8),
        ("has_latest_at_ns", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 2),
    ]


class _VslCanNetworkSummary(ctypes.Structure):
    _fields_ = [
        ("name", ctypes.c_char_p),
        ("total_frames", ctypes.c_uint64),
        ("dropped_frames", ctypes.c_uint64),
        ("untimed_dropped", ctypes.c_uint64),
        ("dropped_from_ns", ctypes.c_int64),
        ("dropped_before_ns", ctypes.c_int64),
        ("has_dropped_from_ns", ctypes.c_uint8),
        ("has_dropped_before_ns", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 6),
    ]


class _VslCanSummaryResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(_VslCanNetworkSummary)),
        ("network_count", ctypes.c_size_t),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanFrameRecord(ctypes.Structure):
    _fields_ = [
        ("seq", ctypes.c_uint64),
        ("at_ns", ctypes.c_int64),
        ("id", ctypes.c_uint32),
        ("net_idx", ctypes.c_uint16),
        ("flags", ctypes.c_uint8),
        ("dlc", ctypes.c_uint8),
        ("data_len", ctypes.c_uint8),
        ("data", ctypes.c_uint8 * 64),
        ("reserved", ctypes.c_uint8 * 7),
    ]


class _VslCanLatestEntry(ctypes.Structure):
    _fields_ = [
        ("latest", _VslCanFrameRecord),
        ("count", ctypes.c_uint64),
        ("last_interval_ns", ctypes.c_int64),
        ("last_at_ns", ctypes.c_int64),
        ("has_prev_data", ctypes.c_uint8),
        ("prev_data_len", ctypes.c_uint8),
        ("prev_data", ctypes.c_uint8 * 64),
        ("has_prev_dlc", ctypes.c_uint8),
        ("prev_dlc", ctypes.c_uint8),
        ("has_last_interval_ns", ctypes.c_uint8),
        ("has_last_at_ns", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 2),
    ]


class _VslCanLatestResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("entries", ctypes.POINTER(_VslCanLatestEntry)),
        ("entry_count", ctypes.c_size_t),
        ("overflow", ctypes.c_uint64),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanQueryRequest(ctypes.Structure):
    _fields_ = [
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("can_ids", ctypes.POINTER(ctypes.c_uint32)),
        ("can_id_count", ctypes.c_size_t),
        ("can_id_prefix", ctypes.c_char_p),
        ("pgns", ctypes.POINTER(ctypes.c_uint32)),
        ("pgn_count", ctypes.c_size_t),
        ("pgn_prefix", ctypes.c_char_p),
        ("sas", ctypes.POINTER(ctypes.c_uint8)),
        ("sa_count", ctypes.c_size_t),
        ("das", ctypes.POINTER(ctypes.c_uint8)),
        ("da_count", ctypes.c_size_t),
        ("from_ns", ctypes.c_int64),
        ("to_ns", ctypes.c_int64),
        ("after_seq", ctypes.c_uint64),
        ("before_seq", ctypes.c_uint64),
        ("limit", ctypes.c_uint32),
        ("scan_limit_chunks", ctypes.c_uint32),
        ("direction", ctypes.c_int32),
        ("da_kind", ctypes.c_int32),
        ("extended", ctypes.c_int8),
        ("rtr", ctypes.c_int8),
        ("fd", ctypes.c_int8),
        ("has_from_ns", ctypes.c_uint8),
        ("has_to_ns", ctypes.c_uint8),
        ("has_after_seq", ctypes.c_uint8),
        ("has_before_seq", ctypes.c_uint8),
        ("zero_limit_probe", ctypes.c_uint8),
        ("allow_unbounded", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 7),
    ]


class _VslCanQueryResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("items", ctypes.POINTER(_VslCanFrameRecord)),
        ("item_count", ctypes.c_size_t),
        ("cursor_seq", ctypes.c_uint64),
        ("scanned_chunks", ctypes.c_uint32),
        ("skipped_chunks", ctypes.c_uint32),
        ("total_chunks_in_range", ctypes.c_uint32),
        ("has_more", ctypes.c_uint8),
        ("scan_limited", ctypes.c_uint8),
        ("has_cursor_seq", ctypes.c_uint8),
        ("requested_evicted", ctypes.c_uint8),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanBucketsRequest(ctypes.Structure):
    _fields_ = [
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("can_ids", ctypes.POINTER(ctypes.c_uint32)),
        ("can_id_count", ctypes.c_size_t),
        ("can_id_prefix", ctypes.c_char_p),
        ("pgns", ctypes.POINTER(ctypes.c_uint32)),
        ("pgn_count", ctypes.c_size_t),
        ("pgn_prefix", ctypes.c_char_p),
        ("sas", ctypes.POINTER(ctypes.c_uint8)),
        ("sa_count", ctypes.c_size_t),
        ("das", ctypes.POINTER(ctypes.c_uint8)),
        ("da_count", ctypes.c_size_t),
        ("from_ns", ctypes.c_int64),
        ("to_ns", ctypes.c_int64),
        ("after_seq", ctypes.c_uint64),
        ("bucket_count", ctypes.c_uint32),
        ("scan_limit_chunks", ctypes.c_uint32),
        ("da_kind", ctypes.c_int32),
        ("extended", ctypes.c_int8),
        ("rtr", ctypes.c_int8),
        ("fd", ctypes.c_int8),
        ("has_from_ns", ctypes.c_uint8),
        ("has_to_ns", ctypes.c_uint8),
        ("has_after_seq", ctypes.c_uint8),
        ("exact", ctypes.c_uint8),
        ("force_empty", ctypes.c_uint8),
        ("allow_unbounded", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 3),
    ]


class _VslCanBucket(ctypes.Structure):
    _fields_ = [
        ("from_ns", ctypes.c_int64),
        ("to_ns", ctypes.c_int64),
        ("count", ctypes.c_uint64),
        ("first_seq", ctypes.c_uint64),
        ("last_seq", ctypes.c_uint64),
    ]


class _VslCanBucketsResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("range_from_ns", ctypes.c_int64),
        ("range_to_ns", ctypes.c_int64),
        ("buckets", ctypes.POINTER(_VslCanBucket)),
        ("bucket_count", ctypes.c_size_t),
        ("cursor_seq", ctypes.c_uint64),
        ("scanned_chunks", ctypes.c_uint32),
        ("skipped_chunks", ctypes.c_uint32),
        ("approximate", ctypes.c_uint8),
        ("complete", ctypes.c_uint8),
        ("has_cursor_seq", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 5),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanIdStats(ctypes.Structure):
    _fields_ = [
        ("count", ctypes.c_uint64),
        ("first_at_ns", ctypes.c_int64),
        ("last_at_ns", ctypes.c_int64),
        ("network", ctypes.c_char_p),
        ("id", ctypes.c_uint32),
        ("extended", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 3),
    ]


class _VslCanPgnStats(ctypes.Structure):
    _fields_ = [
        ("network", ctypes.c_char_p),
        ("sources", ctypes.POINTER(ctypes.c_uint8)),
        ("count", ctypes.c_uint64),
        ("first_at_ns", ctypes.c_int64),
        ("last_at_ns", ctypes.c_int64),
        ("pgn", ctypes.c_uint32),
        ("source_count", ctypes.c_uint32),
    ]


class _VslCanStatsResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(_VslCanNetworkSummary)),
        ("network_count", ctypes.c_size_t),
        ("by_network_names", ctypes.POINTER(ctypes.c_char_p)),
        ("by_network_counts", ctypes.POINTER(ctypes.c_uint64)),
        ("by_network_count", ctypes.c_size_t),
        ("by_id", ctypes.POINTER(_VslCanIdStats)),
        ("by_id_count", ctypes.c_size_t),
        ("by_pgn", ctypes.POINTER(_VslCanPgnStats)),
        ("by_pgn_count", ctypes.c_size_t),
        ("scanned_frames", ctypes.c_uint64),
        ("scanned_chunks", ctypes.c_uint32),
        ("complete", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 3),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanDiffRequest(ctypes.Structure):
    _fields_ = [
        ("from_ns", ctypes.c_int64),
        ("to_ns", ctypes.c_int64),
        ("max_diffs", ctypes.c_uint64),
        ("has_from_ns", ctypes.c_uint8),
        ("has_to_ns", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 6),
    ]


class _VslCanDiffFrame(ctypes.Structure):
    _fields_ = [
        ("at_ns", ctypes.c_int64),
        ("network", ctypes.c_char_p),
        ("id", ctypes.c_uint32),
        ("flags", ctypes.c_uint8),
        ("dlc", ctypes.c_uint8),
        ("data_len", ctypes.c_uint8),
        ("data", ctypes.c_uint8 * 64),
        ("reserved", ctypes.c_uint8),
    ]


class _VslCanDiffResult(ctypes.Structure):
    _fields_ = [
        ("only_before", ctypes.POINTER(_VslCanDiffFrame)),
        ("only_before_count", ctypes.c_size_t),
        ("only_after", ctypes.POINTER(_VslCanDiffFrame)),
        ("only_after_count", ctypes.c_size_t),
        ("total_before", ctypes.c_uint64),
        ("total_after", ctypes.c_uint64),
        ("fast_skipped_chunks", ctypes.c_uint32),
        ("scanned_chunks_before", ctypes.c_uint32),
        ("scanned_chunks_after", ctypes.c_uint32),
        ("identical", ctypes.c_uint8),
        ("requested_evicted_before", ctypes.c_uint8),
        ("requested_evicted_after", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanJ1939MessagesRequest(ctypes.Structure):
    _fields_ = [
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("pgns", ctypes.POINTER(ctypes.c_uint32)),
        ("pgn_count", ctypes.c_size_t),
        ("pgn_prefix", ctypes.c_char_p),
        ("sas", ctypes.POINTER(ctypes.c_uint8)),
        ("sa_count", ctypes.c_size_t),
        ("das", ctypes.POINTER(ctypes.c_uint8)),
        ("da_count", ctypes.c_size_t),
        ("transports", ctypes.POINTER(ctypes.c_uint8)),
        ("transport_count", ctypes.c_size_t),
        ("statuses", ctypes.POINTER(ctypes.c_uint8)),
        ("status_count", ctypes.c_size_t),
        ("from_ns", ctypes.c_int64),
        ("to_ns", ctypes.c_int64),
        ("after_at_ns", ctypes.c_int64),
        ("after_seq", ctypes.c_uint64),
        ("before_at_ns", ctypes.c_int64),
        ("before_seq", ctypes.c_uint64),
        ("limit", ctypes.c_uint32),
        ("scan_limit_chunks", ctypes.c_uint32),
        ("direction", ctypes.c_int32),
        ("da_kind", ctypes.c_int32),
        ("has_from_ns", ctypes.c_uint8),
        ("has_to_ns", ctypes.c_uint8),
        ("has_after_at_ns", ctypes.c_uint8),
        ("has_after_seq", ctypes.c_uint8),
        ("has_before_at_ns", ctypes.c_uint8),
        ("has_before_seq", ctypes.c_uint8),
        ("zero_limit_probe", ctypes.c_uint8),
        ("allow_unbounded", ctypes.c_uint8),
    ]


class _VslCanJ1939Message(ctypes.Structure):
    _fields_ = [
        ("first_seq", ctypes.c_uint64),
        ("last_seq", ctypes.c_uint64),
        ("at_ns", ctypes.c_int64),
        ("started_at_ns", ctypes.c_int64),
        ("ack_at_ns", ctypes.c_int64),
        ("data", ctypes.POINTER(ctypes.c_uint8)),
        ("pgn", ctypes.c_uint32),
        ("length", ctypes.c_uint32),
        ("expected_length", ctypes.c_uint32),
        ("frame_count", ctypes.c_uint32),
        ("retransmit_count", ctypes.c_uint32),
        ("conflicting_packets", ctypes.c_uint32),
        ("net_idx", ctypes.c_uint16),
        ("packets_expected", ctypes.c_uint16),
        ("packets_received", ctypes.c_uint16),
        ("transport", ctypes.c_uint8),
        ("status", ctypes.c_uint8),
        ("abort_reason", ctypes.c_uint8),
        ("priority", ctypes.c_uint8),
        ("has_pgn", ctypes.c_uint8),
        ("pdu1", ctypes.c_uint8),
        ("sa", ctypes.c_uint8),
        ("has_da", ctypes.c_uint8),
        ("da", ctypes.c_uint8),
        ("da_kind", ctypes.c_uint8),
        ("has_ack_at_ns", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 7),
    ]


class _VslCanJ1939MessagesResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("items", ctypes.POINTER(_VslCanJ1939Message)),
        ("item_count", ctypes.c_size_t),
        ("cursor_at_ns", ctypes.c_int64),
        ("cursor_seq", ctypes.c_uint64),
        ("skipped_non_j1939_frames", ctypes.c_uint64),
        ("scanned_chunks", ctypes.c_uint32),
        ("skipped_chunks", ctypes.c_uint32),
        ("total_chunks_in_range", ctypes.c_uint32),
        ("has_more", ctypes.c_uint8),
        ("scan_limited", ctypes.c_uint8),
        ("has_cursor_at_ns", ctypes.c_uint8),
        ("has_cursor_seq", ctypes.c_uint8),
        ("requested_evicted", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 7),
        ("_owner", ctypes.c_void_p),
    ]


class _VslCanJ1939ConstituentFrame(ctypes.Structure):
    _fields_ = [
        ("frame", _VslCanFrameRecord),
        ("role", ctypes.c_uint8),
        ("has_tp_seq", ctypes.c_uint8),
        ("tp_seq", ctypes.c_uint8),
        ("retransmit", ctypes.c_uint8),
        ("conflicting", ctypes.c_uint8),
        ("bad_packet", ctypes.c_uint8),
        ("from_responder", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8),
    ]


class _VslCanJ1939MessageDetailResult(ctypes.Structure):
    _fields_ = [
        ("retention", _VslCanRetention),
        ("networks", ctypes.POINTER(ctypes.c_char_p)),
        ("network_count", ctypes.c_size_t),
        ("message", _VslCanJ1939Message),
        ("frames", ctypes.POINTER(_VslCanJ1939ConstituentFrame)),
        ("frame_count", ctypes.c_size_t),
        ("found", ctypes.c_uint8),
        ("evicted", ctypes.c_uint8),
        ("partial_frames_evicted", ctypes.c_uint8),
        ("reserved", ctypes.c_uint8 * 5),
        ("_owner", ctypes.c_void_p),
    ]


_FRAME_RECORD_STRUCT = struct.Struct("=QqIHBBB64s7x")
_FRAME_RECORD_SIZE = _FRAME_RECORD_STRUCT.size
_BUCKET_STRUCT = struct.Struct("=qqQQQ")
_BUCKET_SIZE = _BUCKET_STRUCT.size

if ctypes.sizeof(_VslCanFileIdentity) != 32:  # pragma: no cover
    raise AssertionError(f"_VslCanFileIdentity size mismatch: {ctypes.sizeof(_VslCanFileIdentity)}")
if ctypes.sizeof(_VslCanChunkMeta) != 32:  # pragma: no cover
    raise AssertionError(f"_VslCanChunkMeta size mismatch: {ctypes.sizeof(_VslCanChunkMeta)}")
if ctypes.sizeof(_VslCanRetention) != 96:  # pragma: no cover
    raise AssertionError(f"_VslCanRetention size mismatch: {ctypes.sizeof(_VslCanRetention)}")
if ctypes.sizeof(_VslCanFrameRecord) != 96 or _FRAME_RECORD_SIZE != 96:  # pragma: no cover
    raise AssertionError(
        f"_VslCanFrameRecord size mismatch: ctypes={ctypes.sizeof(_VslCanFrameRecord)}, struct={_FRAME_RECORD_SIZE}"
    )
if (
    _VslCanFrameRecord.seq.offset != 0
    or _VslCanFrameRecord.at_ns.offset != 8
    or _VslCanFrameRecord.id.offset != 16
    or _VslCanFrameRecord.net_idx.offset != 20
    or _VslCanFrameRecord.flags.offset != 22
    or _VslCanFrameRecord.dlc.offset != 23
    or _VslCanFrameRecord.data_len.offset != 24
    or _VslCanFrameRecord.data.offset != 25
):  # pragma: no cover
    raise AssertionError("_VslCanFrameRecord field offset mismatch")
if ctypes.sizeof(_VslCanLatestEntry) != 192:  # pragma: no cover
    raise AssertionError(f"_VslCanLatestEntry size mismatch: {ctypes.sizeof(_VslCanLatestEntry)}")
def _aligned_struct_size(raw_size: int, align: int) -> int:
    return ((raw_size + align - 1) // align) * align


if ctypes.sizeof(_VslCanQueryRequest) != _aligned_struct_size(
    12 * ctypes.sizeof(ctypes.c_void_p), ctypes.alignment(ctypes.c_int64)
) + 64:  # pragma: no cover
    raise AssertionError(f"_VslCanQueryRequest size mismatch: {ctypes.sizeof(_VslCanQueryRequest)}")
if ctypes.sizeof(_VslCanBucketsRequest) != _aligned_struct_size(
    12 * ctypes.sizeof(ctypes.c_void_p), ctypes.alignment(ctypes.c_int64)
) + 48:  # pragma: no cover
    raise AssertionError(f"_VslCanBucketsRequest size mismatch: {ctypes.sizeof(_VslCanBucketsRequest)}")
if ctypes.sizeof(_VslCanBucket) != 40 or _BUCKET_SIZE != 40:  # pragma: no cover
    raise AssertionError(
        f"_VslCanBucket size mismatch: ctypes={ctypes.sizeof(_VslCanBucket)}, struct={_BUCKET_SIZE}"
    )
if (
    _VslCanBucket.from_ns.offset != 0
    or _VslCanBucket.to_ns.offset != 8
    or _VslCanBucket.count.offset != 16
    or _VslCanBucket.first_seq.offset != 24
    or _VslCanBucket.last_seq.offset != 32
):  # pragma: no cover
    raise AssertionError("_VslCanBucket field offset mismatch")


if ctypes.sizeof(_VslCanIdStats) != _aligned_struct_size(
    ctypes.sizeof(ctypes.c_void_p) + 32, ctypes.alignment(_VslCanIdStats)
):  # pragma: no cover
    raise AssertionError(f"_VslCanIdStats size mismatch: {ctypes.sizeof(_VslCanIdStats)}")
if ctypes.sizeof(_VslCanPgnStats) != 2 * ctypes.sizeof(ctypes.c_void_p) + 32:  # pragma: no cover
    raise AssertionError(f"_VslCanPgnStats size mismatch: {ctypes.sizeof(_VslCanPgnStats)}")
if ctypes.sizeof(_VslCanDiffRequest) != 32:  # pragma: no cover
    raise AssertionError(f"_VslCanDiffRequest size mismatch: {ctypes.sizeof(_VslCanDiffRequest)}")
if ctypes.sizeof(_VslCanDiffFrame) != _aligned_struct_size(
    ctypes.sizeof(ctypes.c_void_p) + 80, ctypes.alignment(_VslCanDiffFrame)
):  # pragma: no cover
    raise AssertionError(f"_VslCanDiffFrame size mismatch: {ctypes.sizeof(_VslCanDiffFrame)}")
if ctypes.sizeof(_VslCanJ1939MessagesRequest) != _aligned_struct_size(
    13 * ctypes.sizeof(ctypes.c_void_p), ctypes.alignment(ctypes.c_int64)
) + 72:  # pragma: no cover
    raise AssertionError(
        f"_VslCanJ1939MessagesRequest size mismatch: {ctypes.sizeof(_VslCanJ1939MessagesRequest)}"
    )
if ctypes.sizeof(_VslCanJ1939Message) != _aligned_struct_size(
    ctypes.sizeof(ctypes.c_void_p) + 88, ctypes.alignment(_VslCanJ1939Message)
):  # pragma: no cover
    raise AssertionError(f"_VslCanJ1939Message size mismatch: {ctypes.sizeof(_VslCanJ1939Message)}")
if ctypes.sizeof(_VslCanJ1939ConstituentFrame) != 104:  # pragma: no cover
    raise AssertionError(
        f"_VslCanJ1939ConstituentFrame size mismatch: {ctypes.sizeof(_VslCanJ1939ConstituentFrame)}"
    )


def _is_sanitizer_build_dir(build_dir: pathlib.Path) -> bool:
    """Return True if ``build_dir`` was configured with ASan/TSan/UBSan/MSan.

    Plain Python processes do not preload sanitizer runtimes, so automatic repository
    discovery skips sanitizer build trees (unless explicitly named via ``VEHICLE_SIL_CAN_LOG_LIB``).
    """
    low_name = build_dir.name.lower()
    if any(tok in low_name for tok in ("asan", "tsan", "ubsan", "msan")):
        return True
    cache_file = build_dir / "CMakeCache.txt"
    if cache_file.is_file():
        try:
            with cache_file.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("VEHICLE_SIL_SANITIZERS:"):
                        _, _, val = line.partition("=")
                        return bool(val.strip())
        except OSError:
            pass
    return False


def _native_lib_guidance(packaged: pathlib.Path) -> str:
    return (
        f"Binary .canlog operations require {NATIVE_LIB_FILENAME} "
        f"(checked VEHICLE_SIL_CAN_LOG_LIB, {packaged}, "
        f"build/can-log-c/{NATIVE_LIB_FILENAME}, and build/*/libs/can_log/{NATIVE_LIB_FILENAME}). "
        f"From a source checkout, build it standalone with: "
        f"cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c "
        f"(or unpack a prebuilt vehicle-sil tools archive). "
        f"JSON-only and legacy inline Timeline operations work without this native library."
    )


def resolve_native_lib_path() -> pathlib.Path:
    """Locate ``vehicle_sil_can_log_c`` following the documented discovery order.

    1. ``VEHICLE_SIL_CAN_LOG_LIB`` environment variable (strict; never falls back if set).
    2. Packaged SDK path ``vehicle_sil_control/_native/<lib>``.
    3. Repository standalone build ``build/can-log-c/<lib>`` and CMake preset builds
       ``build/*/libs/can_log/<lib>`` (skipping sanitizer-instrumented build trees).
    """
    pkg_dir = pathlib.Path(__file__).resolve().parent
    packaged = pkg_dir / "_native" / NATIVE_LIB_FILENAME

    env_override = os.environ.get("VEHICLE_SIL_CAN_LOG_LIB", "").strip()
    if env_override:
        cand = pathlib.Path(env_override)
        if not cand.is_file():
            raise NativeCanLogUnavailableError(
                f"VEHICLE_SIL_CAN_LOG_LIB={env_override!r} does not name an existing shared library. "
                + _native_lib_guidance(packaged)
            )
        return cand.resolve()

    if packaged.is_file():
        return packaged

    # Repository layout: <repo>/python/vehicle_sil_control/_native_can_log.py
    parents = pkg_dir.parents
    if len(parents) >= 2:
        repo_root = parents[1]
        build_root = repo_root / "build"
        if build_root.is_dir():
            standalone_dir = build_root / "can-log-c"
            if standalone_dir.is_dir() and not _is_sanitizer_build_dir(standalone_dir):
                for sub in (
                    standalone_dir / NATIVE_LIB_FILENAME,
                    standalone_dir / "Release" / NATIVE_LIB_FILENAME,
                    standalone_dir / "Debug" / NATIVE_LIB_FILENAME,
                ):
                    if sub.is_file():
                        return sub.resolve()

            found: list[tuple[int, int, pathlib.Path]] = []
            try:
                children = list(build_root.iterdir())
            except OSError:
                children = []
            for child in children:
                if not child.is_dir() or child.name == "can-log-c" or _is_sanitizer_build_dir(child):
                    continue
                can_log_dir = child / "libs" / "can_log"
                for sub in (
                    can_log_dir / NATIVE_LIB_FILENAME,
                    can_log_dir / "Release" / NATIVE_LIB_FILENAME,
                    can_log_dir / "Debug" / NATIVE_LIB_FILENAME,
                ):
                    if sub.is_file():
                        try:
                            mtime_ns = sub.stat().st_mtime_ns
                        except OSError:
                            continue
                        # Prefer release/package/static/debug builds deterministically, newest mtime first.
                        cname = child.name.lower()
                        prio = 1 if ("release" in cname or "package" in cname or "static" in cname) else 0
                        found.append((prio, mtime_ns, sub.resolve()))
            if found:
                found.sort(key=lambda item: (item[0], item[1]), reverse=True)
                return found[0][2]

    raise NativeCanLogUnavailableError(
        f"{NATIVE_LIB_FILENAME} was not found. " + _native_lib_guidance(packaged)
    )


class _LoadedNativeLib:
    """Bound ``ctypes.CDLL`` function signatures for ``vehicle_sil_can_log_c``."""

    def _close_dll_dir(self) -> None:
        if self._dll_dir_handle is not None:
            try:
                self._dll_dir_handle.close()
            except OSError:
                pass
            self._dll_dir_handle = None

    def __init__(self, path: pathlib.Path) -> None:
        self.path = path
        self._dll_dir_handle: Any = None
        try:
            if os.name == "nt" and hasattr(os, "add_dll_directory"):
                # Allows developer non-static MinGW builds (`windows-mingw-debug`) with sibling
                # toolchain DLLs in `build/*/libs/can_log/` to load outside an MSYS2 shell;
                # packaged SDK `_native/` holds no extra DLLs and links the C++ runtime statically.
                self._dll_dir_handle = os.add_dll_directory(str(path.parent))
            cdll = ctypes.CDLL(str(path))
            self.cdll = cdll

            cdll.vsl_can_log_c_abi_version.argtypes = []
            cdll.vsl_can_log_c_abi_version.restype = ctypes.c_uint32
            abi_ver = int(cdll.vsl_can_log_c_abi_version())
            if not (VSL_CAN_LOG_C_ABI_MIN_VERSION <= abi_ver <= VSL_CAN_LOG_C_ABI_VERSION):
                raise NativeCanLogUnavailableError(
                    f"incompatible {path.name} C ABI version {abi_ver} "
                    f"(expected {VSL_CAN_LOG_C_ABI_MIN_VERSION}..{VSL_CAN_LOG_C_ABI_VERSION})"
                )
            self.abi_version = abi_ver
            self.has_codec = abi_ver >= 5

            cdll.vsl_can_log_last_error.argtypes = []
            cdll.vsl_can_log_last_error.restype = ctypes.c_char_p

            cdll.vsl_can_log_reader_create.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
            cdll.vsl_can_log_reader_create.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_destroy.argtypes = [ctypes.c_void_p]
            cdll.vsl_can_log_reader_destroy.restype = None

            cdll.vsl_can_log_reader_open.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
            cdll.vsl_can_log_reader_open.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_open_handle.argtypes = [
                ctypes.c_void_p,
                ctypes.c_ssize_t,
                ctypes.c_char_p,
            ]
            cdll.vsl_can_log_reader_open_handle.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_close.argtypes = [ctypes.c_void_p]
            cdll.vsl_can_log_reader_close.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_is_open.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint8)]
            cdll.vsl_can_log_reader_is_open.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_open_file_identity.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint8),
                ctypes.POINTER(_VslCanFileIdentity),
            ]
            cdll.vsl_can_log_reader_open_file_identity.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_live_handle_identity.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint8),
                ctypes.POINTER(_VslCanFileIdentity),
            ]
            cdll.vsl_can_log_reader_live_handle_identity.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_current_path_identity.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint8),
                ctypes.POINTER(_VslCanFileIdentity),
            ]
            cdll.vsl_can_log_reader_current_path_identity.restype = ctypes.c_int32

            cdll.vsl_can_log_current_path_identity.argtypes = [
                ctypes.c_char_p,
                ctypes.POINTER(ctypes.c_uint8),
                ctypes.POINTER(_VslCanFileIdentity),
            ]
            cdll.vsl_can_log_current_path_identity.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_has_changed_on_disk.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint8),
            ]
            cdll.vsl_can_log_reader_has_changed_on_disk.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_file_size.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_uint64),
            ]
            cdll.vsl_can_log_reader_file_size.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_file_sha256.argtypes = [
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_size_t,
            ]
            cdll.vsl_can_log_reader_file_sha256.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_chunk_count.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_size_t),
            ]
            cdll.vsl_can_log_reader_chunk_count.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_copy_chunks.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanChunkMeta),
                ctypes.c_size_t,
                ctypes.POINTER(ctypes.c_size_t),
            ]
            cdll.vsl_can_log_reader_copy_chunks.restype = ctypes.c_int32

            cdll.vsl_can_log_reader_summary.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanSummaryResult),
            ]
            cdll.vsl_can_log_reader_summary.restype = ctypes.c_int32

            cdll.vsl_can_log_summary_result_free.argtypes = [ctypes.POINTER(_VslCanSummaryResult)]
            cdll.vsl_can_log_summary_result_free.restype = None

            cdll.vsl_can_log_reader_latest.argtypes = [
                ctypes.c_void_p,
                ctypes.c_size_t,
                ctypes.POINTER(_VslCanLatestResult),
            ]
            cdll.vsl_can_log_reader_latest.restype = ctypes.c_int32

            cdll.vsl_can_log_latest_result_free.argtypes = [ctypes.POINTER(_VslCanLatestResult)]
            cdll.vsl_can_log_latest_result_free.restype = None

            cdll.vsl_can_log_reader_query.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanQueryRequest),
                ctypes.POINTER(_VslCanQueryResult),
            ]
            cdll.vsl_can_log_reader_query.restype = ctypes.c_int32

            cdll.vsl_can_log_query_result_free.argtypes = [ctypes.POINTER(_VslCanQueryResult)]
            cdll.vsl_can_log_query_result_free.restype = None

            cdll.vsl_can_log_reader_buckets.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanBucketsRequest),
                ctypes.POINTER(_VslCanBucketsResult),
            ]
            cdll.vsl_can_log_reader_buckets.restype = ctypes.c_int32

            cdll.vsl_can_log_buckets_result_free.argtypes = [ctypes.POINTER(_VslCanBucketsResult)]
            cdll.vsl_can_log_buckets_result_free.restype = None

            cdll.vsl_can_log_reader_stats.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanStatsResult),
            ]
            cdll.vsl_can_log_reader_stats.restype = ctypes.c_int32

            cdll.vsl_can_log_stats_result_free.argtypes = [ctypes.POINTER(_VslCanStatsResult)]
            cdll.vsl_can_log_stats_result_free.restype = None

            cdll.vsl_can_log_diff.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanDiffRequest),
                ctypes.POINTER(_VslCanDiffResult),
            ]
            cdll.vsl_can_log_diff.restype = ctypes.c_int32

            cdll.vsl_can_log_diff_result_free.argtypes = [ctypes.POINTER(_VslCanDiffResult)]
            cdll.vsl_can_log_diff_result_free.restype = None

            cdll.vsl_can_log_reader_j1939_messages.argtypes = [
                ctypes.c_void_p,
                ctypes.POINTER(_VslCanJ1939MessagesRequest),
                ctypes.POINTER(_VslCanJ1939MessagesResult),
            ]
            cdll.vsl_can_log_reader_j1939_messages.restype = ctypes.c_int32

            cdll.vsl_can_log_j1939_messages_result_free.argtypes = [
                ctypes.POINTER(_VslCanJ1939MessagesResult)
            ]
            cdll.vsl_can_log_j1939_messages_result_free.restype = None

            cdll.vsl_can_log_reader_j1939_message_detail.argtypes = [
                ctypes.c_void_p,
                ctypes.c_uint64,
                ctypes.POINTER(_VslCanJ1939MessageDetailResult),
            ]
            cdll.vsl_can_log_reader_j1939_message_detail.restype = ctypes.c_int32

            cdll.vsl_can_log_j1939_message_detail_result_free.argtypes = [
                ctypes.POINTER(_VslCanJ1939MessageDetailResult)
            ]
            cdll.vsl_can_log_j1939_message_detail_result_free.restype = None

            if self.has_codec:
                cdll.vsl_can_codec_last_error.argtypes = []
                cdll.vsl_can_codec_last_error.restype = ctypes.c_char_p

                cdll.vsl_can_codec_last_error_json.argtypes = []
                cdll.vsl_can_codec_last_error_json.restype = ctypes.c_char_p

                cdll.vsl_can_codec_registry_create.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
                cdll.vsl_can_codec_registry_create.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_destroy.argtypes = [ctypes.c_void_p]
                cdll.vsl_can_codec_registry_destroy.restype = None

                cdll.vsl_can_codec_registry_register_json.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.c_char_p,
                    ctypes.c_char_p,
                    ctypes.c_char_p,
                    ctypes.c_size_t,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_register_json.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_unregister.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                ]
                cdll.vsl_can_codec_registry_unregister.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_unregister_ex.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.POINTER(ctypes.c_uint64),
                ]
                cdll.vsl_can_codec_registry_unregister_ex.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_revision.argtypes = [
                    ctypes.c_void_p,
                    ctypes.POINTER(ctypes.c_uint64),
                ]
                cdll.vsl_can_codec_registry_revision.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_decode_summary_batch_json.argtypes = [
                    ctypes.c_void_p,
                    ctypes.POINTER(_VslCanCodecBatchItem),
                    ctypes.c_size_t,
                    ctypes.c_size_t,
                    ctypes.c_uint8,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_decode_summary_batch_json.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_clear.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_clear.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_list_json.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_list_json.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_decode_raw_json.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.c_uint32,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_char_p,
                    ctypes.c_size_t,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_decode_raw_json.restype = ctypes.c_int32

                cdll.vsl_can_codec_registry_decode_j1939_json.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_char_p,
                    ctypes.c_uint8,
                    ctypes.c_uint32,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_uint8,
                    ctypes.c_uint32,
                    ctypes.c_char_p,
                    ctypes.c_size_t,
                    ctypes.POINTER(ctypes.c_void_p),
                ]
                cdll.vsl_can_codec_registry_decode_j1939_json.restype = ctypes.c_int32

                cdll.vsl_can_codec_string_free.argtypes = [ctypes.c_void_p]
                cdll.vsl_can_codec_string_free.restype = None
        except NativeCanLogUnavailableError:
            self._close_dll_dir()
            raise
        except (OSError, AttributeError) as exc:
            self._close_dll_dir()
            raise NativeCanLogUnavailableError(f"failed to load {path}: {exc}") from exc
        except BaseException:
            self._close_dll_dir()
            raise

    def check(self, status: int, fallback: str = "C ABI call failed") -> None:
        if status == VSL_CAN_LOG_OK:
            return
        raw_err = self.cdll.vsl_can_log_last_error()
        msg = raw_err.decode("utf-8", errors="replace") if raw_err else fallback
        raise NativeCanLogCallError(int(status), msg or fallback)

    def check_codec(self, status: int, fallback: str = "codec C ABI call failed") -> None:
        if status == VSL_CAN_CODEC_OK:
            return
        raw_err = self.cdll.vsl_can_codec_last_error()
        raw_json = self.cdll.vsl_can_codec_last_error_json()
        msg = raw_err.decode("utf-8", errors="replace") if raw_err else fallback
        detail = raw_json.decode("utf-8", errors="replace") if raw_json else ""
        raise NativeCanCodecCallError(int(status), msg or fallback, detail)


_LOAD_LOCK = threading.Lock()
_LOADED_BY_PATH: dict[str, _LoadedNativeLib] = {}
_DEFAULT_LOADED: _LoadedNativeLib | None = None


def get_native_lib() -> _LoadedNativeLib:
    """Return the lazily loaded ``_LoadedNativeLib`` (honoring ``VEHICLE_SIL_CAN_LOG_LIB``)."""
    global _DEFAULT_LOADED
    env_override = os.environ.get("VEHICLE_SIL_CAN_LOG_LIB", "").strip()
    if not env_override and _DEFAULT_LOADED is not None:
        return _DEFAULT_LOADED

    with _LOAD_LOCK:
        if not env_override and _DEFAULT_LOADED is not None:
            return _DEFAULT_LOADED
        resolved = resolve_native_lib_path()
        key = str(resolved)
        loaded = _LOADED_BY_PATH.get(key)
        if loaded is None:
            loaded = _LoadedNativeLib(resolved)
            _LOADED_BY_PATH[key] = loaded
        if not env_override:
            _DEFAULT_LOADED = loaded
        return loaded


def _unpack_retention(r: _VslCanRetention) -> dict[str, Any]:
    oldest_ns = int(r.oldest_at_ns) if r.has_oldest_at_ns else None
    latest_ns = int(r.latest_at_ns) if r.has_latest_at_ns else None
    return {
        "available": bool(r.available),
        "recording": bool(r.recording),
        "closed": bool(r.closed),
        "clean_close": bool(r.clean_close),
        "max_bytes": int(r.max_bytes),
        "retained_bytes": int(r.retained_bytes),
        "chunk_count": int(r.chunk_count),
        "total_frames": int(r.total_frames),
        "retained_frames": int(r.retained_frames),
        "dropped_frames": int(r.dropped_frames),
        "untimed_dropped": int(r.untimed_dropped),
        "oldest_seq": int(r.oldest_seq),
        "latest_seq": int(r.latest_seq),
        "oldest_at_ns": oldest_ns,
        "latest_at_ns": latest_ns,
        "oldest_ms": (oldest_ns / _NS_PER_MS) if oldest_ns is not None else None,
        "latest_ms": (latest_ns / _NS_PER_MS) if latest_ns is not None else None,
    }


def _unpack_network_summaries(
    networks_ptr: Any, network_count: int
) -> list[dict[str, Any]]:
    nets: list[dict[str, Any]] = []
    for i in range(network_count):
        ns = networks_ptr[i]
        df_ns = int(ns.dropped_from_ns) if ns.has_dropped_from_ns else None
        db_ns = int(ns.dropped_before_ns) if ns.has_dropped_before_ns else None
        nets.append({
            "name": ns.name.decode("utf-8", errors="replace") if ns.name else "",
            "total_frames": int(ns.total_frames),
            "dropped_frames": int(ns.dropped_frames),
            "untimed_dropped": int(ns.untimed_dropped),
            "dropped_from_ns": df_ns,
            "dropped_before_ns": db_ns,
            "dropped_from_ms": (df_ns / _NS_PER_MS) if df_ns is not None else None,
            "dropped_before_ms": (db_ns / _NS_PER_MS) if db_ns is not None else None,
        })
    return nets


def _unpack_diff_frames(
    frames_ptr: Any, frame_count: int
) -> list[tuple[int, str, int, int, int, bytes]]:
    out: list[tuple[int, str, int, int, int, bytes]] = []
    for i in range(frame_count):
        fr = frames_ptr[i]
        dlen = int(fr.data_len)
        data_bytes = bytes(ctypes.string_at(ctypes.addressof(fr.data), dlen)) if dlen > 0 else b""
        net_name = fr.network.decode("utf-8", errors="replace") if fr.network else ""
        out.append((int(fr.at_ns), net_name, int(fr.id), int(fr.flags), int(fr.dlc), data_bytes))
    return out


class NativeCanLogReader:
    """Thread-safe Python wrapper around an opaque ``vsl_can_log_reader*`` C ABI handle."""

    def __init__(self, lib: _LoadedNativeLib, handle: ctypes.c_void_p) -> None:
        self._lib = lib
        self._handle: ctypes.c_void_p | None = handle
        self._lifecycle_lock = threading.Lock()
        self._lifecycle_cond = threading.Condition(self._lifecycle_lock)
        self._active_calls = 0
        self._closing = False

    @classmethod
    def from_path(cls, path: os.PathLike[str] | str) -> NativeCanLogReader:
        lib = get_native_lib()
        handle = ctypes.c_void_p()
        lib.check(lib.cdll.vsl_can_log_reader_create(ctypes.byref(handle)), "failed to create reader")
        utf8 = os.fsencode(os.fspath(path)) if os.name != "nt" else str(path).encode("utf-8")
        try:
            lib.check(lib.cdll.vsl_can_log_reader_open(handle, utf8), "failed to open CAN log file")
        except BaseException:
            lib.cdll.vsl_can_log_reader_destroy(handle)
            raise
        return cls(lib, handle)

    @classmethod
    def from_os_handle(
        cls, os_handle: int, path: os.PathLike[str] | str | None = None
    ) -> NativeCanLogReader:
        if not isinstance(os_handle, int) or isinstance(os_handle, bool):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"os_handle must be an int, got {os_handle!r}"
            )
        ptr_bits = ctypes.sizeof(ctypes.c_ssize_t) * 8
        if os_handle < -(1 << (ptr_bits - 1)) or os_handle >= (1 << ptr_bits):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"os_handle out of pointer range: {os_handle}"
            )
        lib = get_native_lib()
        handle = ctypes.c_void_p()
        lib.check(lib.cdll.vsl_can_log_reader_create(ctypes.byref(handle)), "failed to create reader")
        utf8: bytes | None = None
        if path is not None:
            utf8 = os.fsencode(os.fspath(path)) if os.name != "nt" else str(path).encode("utf-8")
        signed_handle = os_handle
        if signed_handle >= (1 << (ptr_bits - 1)):
            signed_handle -= 1 << ptr_bits
        try:
            lib.check(
                lib.cdll.vsl_can_log_reader_open_handle(handle, ctypes.c_ssize_t(signed_handle), utf8),
                "failed to open CAN log OS handle",
            )
        except BaseException:
            lib.cdll.vsl_can_log_reader_destroy(handle)
            raise
        return cls(lib, handle)

    @property
    def library_path(self) -> pathlib.Path:
        return self._lib.path

    @contextlib.contextmanager
    def _borrow_handle(self) -> Iterator[ctypes.c_void_p]:
        with self._lifecycle_cond:
            h = self._handle
            if self._closing or h is None or not h.value:
                raise NativeCanLogCallError(VSL_CAN_LOG_ERR_NOT_OPEN, "native CAN log reader is closed")
            self._active_calls += 1
        try:
            yield h
        finally:
            with self._lifecycle_cond:
                self._active_calls -= 1
                if self._active_calls == 0:
                    self._lifecycle_cond.notify_all()

    def close(self) -> None:
        h_to_destroy: ctypes.c_void_p | None = None
        with self._lifecycle_cond:
            if self._handle is None and not self._closing:
                return
            self._closing = True
            while self._active_calls > 0:
                self._lifecycle_cond.wait()
            h_to_destroy = self._handle
            self._handle = None
        if h_to_destroy is not None and h_to_destroy.value:
            self._lib.cdll.vsl_can_log_reader_destroy(h_to_destroy)

    def __del__(self) -> None:
        try:
            if getattr(self, "_handle", None) is not None:
                self.close()
        except Exception:
            pass

    def __enter__(self) -> NativeCanLogReader:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    @property
    def is_open(self) -> bool:
        with self._lifecycle_cond:
            h = self._handle
            if self._closing or h is None or not h.value:
                return False
            self._active_calls += 1
        try:
            flag = ctypes.c_uint8(0)
            status = self._lib.cdll.vsl_can_log_reader_is_open(h, ctypes.byref(flag))
            return status == VSL_CAN_LOG_OK and bool(flag.value)
        finally:
            with self._lifecycle_cond:
                self._active_calls -= 1
                if self._active_calls == 0:
                    self._lifecycle_cond.notify_all()

    def open_file_identity(self) -> tuple[int, int, int, int] | None:
        with self._borrow_handle() as h:
            present = ctypes.c_uint8(0)
            ident = _VslCanFileIdentity()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_open_file_identity(
                    h, ctypes.byref(present), ctypes.byref(ident)
                )
            )
            if not present.value:
                return None
            return (int(ident.dev), int(ident.ino), int(ident.size), int(ident.mtime_ns))

    def live_handle_identity(self) -> tuple[int, int, int, int] | None:
        with self._borrow_handle() as h:
            present = ctypes.c_uint8(0)
            ident = _VslCanFileIdentity()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_live_handle_identity(
                    h, ctypes.byref(present), ctypes.byref(ident)
                )
            )
            if not present.value:
                return None
            return (int(ident.dev), int(ident.ino), int(ident.size), int(ident.mtime_ns))

    def current_path_identity(self) -> tuple[int, int, int, int] | None:
        with self._borrow_handle() as h:
            present = ctypes.c_uint8(0)
            ident = _VslCanFileIdentity()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_current_path_identity(
                    h, ctypes.byref(present), ctypes.byref(ident)
                )
            )
            if not present.value:
                return None
            return (int(ident.dev), int(ident.ino), int(ident.size), int(ident.mtime_ns))

    def has_changed_on_disk(self) -> bool:
        with self._lifecycle_cond:
            h = self._handle
            if self._closing or h is None or not h.value:
                return True
            self._active_calls += 1
        try:
            changed = ctypes.c_uint8(1)
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_has_changed_on_disk(h, ctypes.byref(changed))
            )
            return bool(changed.value)
        finally:
            with self._lifecycle_cond:
                self._active_calls -= 1
                if self._active_calls == 0:
                    self._lifecycle_cond.notify_all()

    def file_size(self) -> int:
        with self._borrow_handle() as h:
            out_bytes = ctypes.c_uint64(0)
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_file_size(h, ctypes.byref(out_bytes))
            )
            return int(out_bytes.value)

    def file_sha256(self) -> str:
        with self._borrow_handle() as h:
            buf = ctypes.create_string_buffer(65)
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_file_sha256(h, buf, ctypes.c_size_t(len(buf)))
            )
            return buf.value.decode("ascii")

    def chunk_metas(self) -> list[tuple[int, int, int, int, int]]:
        with self._borrow_handle() as h:
            cnt = ctypes.c_size_t(0)
            self._lib.check(self._lib.cdll.vsl_can_log_reader_chunk_count(h, ctypes.byref(cnt)))
            n = int(cnt.value)
            if n == 0:
                return []
            arr_type = _VslCanChunkMeta * n
            arr = arr_type()
            written = ctypes.c_size_t(0)
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_copy_chunks(h, arr, cnt, ctypes.byref(written))
            )
            return [
                (
                    int(arr[i].first_seq),
                    int(arr[i].file_offset),
                    int(arr[i].frame_count),
                    int(arr[i].payload_size),
                    int(arr[i].payload_crc32),
                )
                for i in range(int(written.value))
            ]

    def summary(self) -> dict[str, Any]:
        with self._borrow_handle() as h:
            c_res = _VslCanSummaryResult()
            self._lib.check(self._lib.cdll.vsl_can_log_reader_summary(h, ctypes.byref(c_res)))
            try:
                retention = _unpack_retention(c_res.retention)
                nets = _unpack_network_summaries(c_res.networks, int(c_res.network_count))
                return {
                    "format": 1,
                    "retention": retention,
                    "networks": nets,
                }
            finally:
                self._lib.cdll.vsl_can_log_summary_result_free(ctypes.byref(c_res))

    def latest_raw(
        self, max_keys: int
    ) -> tuple[
        dict[str, Any],
        tuple[str, ...],
        list[
            tuple[
                int,
                int,
                int,
                int,
                int,
                int,
                bytes,
                bytes | None,
                int | None,
                int,
                int | None,
                int | None,
            ]
        ],
        int,
    ]:
        if not isinstance(max_keys, int) or isinstance(max_keys, bool) or max_keys < 1:
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"max_keys must be >= 1, got {max_keys!r}"
            )
        eff_max_keys = min(max_keys, _SIZE_T_MAX)
        with self._borrow_handle() as h:
            c_res = _VslCanLatestResult()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_latest(
                    h, ctypes.c_size_t(eff_max_keys), ctypes.byref(c_res)
                )
            )
            try:
                retention = _unpack_retention(c_res.retention)
                networks = tuple(
                    (c_res.networks[i].decode("utf-8", errors="replace") if c_res.networks[i] else "")
                    for i in range(int(c_res.network_count))
                )
                raw_entries: list[
                    tuple[
                        int,
                        int,
                        int,
                        int,
                        int,
                        int,
                        bytes,
                        bytes | None,
                        int | None,
                        int,
                        int | None,
                        int | None,
                    ]
                ] = []
                for i in range(int(c_res.entry_count)):
                    ent = c_res.entries[i]
                    fr = ent.latest
                    dlen = int(fr.data_len)
                    data_bytes = (
                        bytes(ctypes.string_at(ctypes.addressof(fr.data), dlen)) if dlen > 0 else b""
                    )
                    prev_bytes: bytes | None = None
                    if ent.has_prev_data:
                        plen = int(ent.prev_data_len)
                        prev_bytes = (
                            bytes(ctypes.string_at(ctypes.addressof(ent.prev_data), plen))
                            if plen > 0
                            else b""
                        )
                    prev_dlc = int(ent.prev_dlc) if ent.has_prev_dlc else None
                    last_interval_ns = int(ent.last_interval_ns) if ent.has_last_interval_ns else None
                    last_at_ns = int(ent.last_at_ns) if ent.has_last_at_ns else None
                    raw_entries.append((
                        int(fr.seq),
                        int(fr.at_ns),
                        int(fr.net_idx),
                        int(fr.id),
                        int(fr.flags),
                        int(fr.dlc),
                        data_bytes,
                        prev_bytes,
                        prev_dlc,
                        int(ent.count),
                        last_interval_ns,
                        last_at_ns,
                    ))
                return retention, networks, raw_entries, int(c_res.overflow)
            finally:
                self._lib.cdll.vsl_can_log_latest_result_free(ctypes.byref(c_res))

    def query_raw(
        self,
        *,
        networks: Sequence[str] = (),
        can_ids: Sequence[int] = (),
        can_id_prefix: str = "",
        pgns: Sequence[int] = (),
        pgn_prefix: str = "",
        sas: Sequence[int] = (),
        das: Sequence[int] = (),
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        da_kind: str | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: str = "forward",
        after_seq: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int | None = 64,
        allow_unbounded: bool = False,
    ) -> tuple[
        dict[str, Any],
        list[str],
        list[tuple[int, int, int, int, int, int, bytes]],
        bool,
        bool,
        int | None,
        int,
        int,
        int,
        bool,
    ]:
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 0:
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"limit must be >= 0, got {limit!r}"
            )
        if scan_limit_chunks is not None and (
            not isinstance(scan_limit_chunks, int)
            or isinstance(scan_limit_chunks, bool)
            or scan_limit_chunks < 0
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG,
                f"scan_limit_chunks must be >= 0 or None, got {scan_limit_chunks!r}",
            )
        if from_ns is not None and (
            not isinstance(from_ns, int)
            or isinstance(from_ns, bool)
            or not (_INT64_MIN <= from_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"from_ns out of int64 range: {from_ns!r}"
            )
        if to_ns is not None and (
            not isinstance(to_ns, int)
            or isinstance(to_ns, bool)
            or not (_INT64_MIN <= to_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"to_ns out of int64 range: {to_ns!r}"
            )
        if after_seq is not None and (
            not isinstance(after_seq, int)
            or isinstance(after_seq, bool)
            or not (0 <= after_seq <= _UINT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"after_seq out of uint64 range: {after_seq!r}"
            )
        if before_seq is not None and (
            not isinstance(before_seq, int)
            or isinstance(before_seq, bool)
            or not (1 <= before_seq <= _UINT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG,
                f"before_seq out of positive uint64 range: {before_seq!r}",
            )
        for cid in can_ids:
            if not isinstance(cid, int) or isinstance(cid, bool) or not (0 <= cid <= _UINT32_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"can_id out of uint32 range: {cid!r}"
                )
        for pgn in pgns:
            if not isinstance(pgn, int) or isinstance(pgn, bool) or not (0 <= pgn <= _UINT32_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"pgn out of uint32 range: {pgn!r}"
                )
        for sa in sas:
            if not isinstance(sa, int) or isinstance(sa, bool) or not (0 <= sa <= _UINT8_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"sa out of uint8 range: {sa!r}"
                )
        for da in das:
            if not isinstance(da, int) or isinstance(da, bool) or not (0 <= da <= _UINT8_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"da out of uint8 range: {da!r}"
                )

        req = _VslCanQueryRequest()

        # Keep encoded byte buffers and ctypes arrays alive for the duration of the C call.
        net_encoded = [s.encode("utf-8") for s in networks]
        net_arr = (ctypes.c_char_p * len(net_encoded))(*net_encoded) if net_encoded else None
        id_arr = (ctypes.c_uint32 * len(can_ids))(*can_ids) if can_ids else None
        id_prefix_bytes = _encode_optional_c_str(can_id_prefix, "can_id_prefix")
        pgn_arr = (ctypes.c_uint32 * len(pgns))(*pgns) if pgns else None
        pgn_prefix_bytes = _encode_optional_c_str(pgn_prefix, "pgn_prefix")
        sa_arr = (ctypes.c_uint8 * len(sas))(*sas) if sas else None
        da_arr = (ctypes.c_uint8 * len(das))(*das) if das else None

        req.networks = net_arr if net_arr is not None else ctypes.POINTER(ctypes.c_char_p)()
        req.network_count = len(net_encoded)
        req.can_ids = id_arr if id_arr is not None else ctypes.POINTER(ctypes.c_uint32)()
        req.can_id_count = len(can_ids)
        req.can_id_prefix = id_prefix_bytes
        req.pgns = pgn_arr if pgn_arr is not None else ctypes.POINTER(ctypes.c_uint32)()
        req.pgn_count = len(pgns)
        req.pgn_prefix = pgn_prefix_bytes
        req.sas = sa_arr if sa_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.sa_count = len(sas)
        req.das = da_arr if da_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.da_count = len(das)

        req.extended = -1 if extended is None else (1 if extended else 0)
        req.rtr = -1 if rtr is None else (1 if rtr else 0)
        req.fd = -1 if fd is None else (1 if fd else 0)

        if da_kind is None:
            req.da_kind = VSL_CAN_DA_KIND_ANY
        elif da_kind == "specific":
            req.da_kind = VSL_CAN_DA_KIND_SPECIFIC
        elif da_kind == "global":
            req.da_kind = VSL_CAN_DA_KIND_GLOBAL
        elif da_kind == "none":
            req.da_kind = VSL_CAN_DA_KIND_NONE
        else:
            raise NativeCanLogCallError(VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid da_kind: {da_kind!r}")

        if direction == "forward":
            req.direction = VSL_CAN_DIRECTION_FORWARD
        elif direction == "backward":
            req.direction = VSL_CAN_DIRECTION_BACKWARD
        else:
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid direction: {direction!r}"
            )

        if from_ns is not None:
            req.has_from_ns = 1
            req.from_ns = from_ns
        if to_ns is not None:
            req.has_to_ns = 1
            req.to_ns = to_ns
        if after_seq is not None:
            req.has_after_seq = 1
            req.after_seq = after_seq
        if before_seq is not None:
            req.has_before_seq = 1
            req.before_seq = before_seq

        req.allow_unbounded = 1 if allow_unbounded else 0
        if limit == 0:
            req.limit = 0
            req.zero_limit_probe = 1
        else:
            req.limit = min(limit, _UINT32_MAX) if allow_unbounded else min(limit, 2000)
            req.zero_limit_probe = 0
        eff_scan = 0 if scan_limit_chunks is None else scan_limit_chunks
        if allow_unbounded:
            req.scan_limit_chunks = min(eff_scan, _UINT32_MAX) if eff_scan > 0 else 0
        else:
            req.scan_limit_chunks = min(eff_scan, 256) if eff_scan > 0 else 0

        with self._borrow_handle() as h:
            c_res = _VslCanQueryResult()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_query(h, ctypes.byref(req), ctypes.byref(c_res))
            )
            try:
                retention = _unpack_retention(c_res.retention)
                res_nets = [
                    (c_res.networks[i].decode("utf-8", errors="replace") if c_res.networks[i] else "")
                    for i in range(int(c_res.network_count))
                ]
                n_items = int(c_res.item_count)
                if n_items > 0:
                    raw_buf = ctypes.string_at(c_res.items, n_items * _FRAME_RECORD_SIZE)
                    raw_items: list[tuple[int, int, int, int, int, int, bytes]] = [
                        (seq, at_ns, net_idx, cid, flags, dlc, data[:dlen] if dlen else b"")
                        for seq, at_ns, cid, net_idx, flags, dlc, dlen, data in _FRAME_RECORD_STRUCT.iter_unpack(
                            raw_buf
                        )
                    ]
                else:
                    raw_items = []
                cursor_seq = int(c_res.cursor_seq) if c_res.has_cursor_seq else None
                return (
                    retention,
                    res_nets,
                    raw_items,
                    bool(c_res.has_more),
                    bool(c_res.scan_limited),
                    cursor_seq,
                    int(c_res.scanned_chunks),
                    int(c_res.skipped_chunks),
                    int(c_res.total_chunks_in_range),
                    bool(c_res.requested_evicted),
                )
            finally:
                self._lib.cdll.vsl_can_log_query_result_free(ctypes.byref(c_res))

    def buckets_raw(
        self,
        *,
        networks: Sequence[str] = (),
        can_ids: Sequence[int] = (),
        can_id_prefix: str = "",
        pgns: Sequence[int] = (),
        pgn_prefix: str = "",
        sas: Sequence[int] = (),
        das: Sequence[int] = (),
        extended: bool | None = None,
        rtr: bool | None = None,
        fd: bool | None = None,
        da_kind: str | None = None,
        from_ns: int | None = None,
        to_ns: int | None = None,
        after_seq: int | None = None,
        bucket_count: int = 120,
        scan_limit_chunks: int | None = None,
        exact: bool = False,
        force_empty: bool = False,
        allow_unbounded: bool = False,
    ) -> tuple[
        dict[str, Any],
        int,
        int,
        list[tuple[int, int, int, int, int]],
        bool,
        bool,
        int | None,
        int,
        int,
    ]:
        if not isinstance(bucket_count, int) or isinstance(bucket_count, bool) or not (1 <= bucket_count <= 500):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"bucket_count must be in 1..500, got {bucket_count!r}"
            )
        if scan_limit_chunks is not None and (
            not isinstance(scan_limit_chunks, int)
            or isinstance(scan_limit_chunks, bool)
            or scan_limit_chunks < 0
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG,
                f"scan_limit_chunks must be >= 0 or None, got {scan_limit_chunks!r}",
            )
        if from_ns is not None and (
            not isinstance(from_ns, int)
            or isinstance(from_ns, bool)
            or not (_INT64_MIN <= from_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"from_ns out of int64 range: {from_ns!r}"
            )
        if to_ns is not None and (
            not isinstance(to_ns, int)
            or isinstance(to_ns, bool)
            or not (_INT64_MIN <= to_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"to_ns out of int64 range: {to_ns!r}"
            )
        if after_seq is not None and (
            not isinstance(after_seq, int)
            or isinstance(after_seq, bool)
            or not (0 <= after_seq <= _UINT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"after_seq out of uint64 range: {after_seq!r}"
            )
        for cid in can_ids:
            if not isinstance(cid, int) or isinstance(cid, bool) or not (0 <= cid <= _UINT32_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"can_id out of uint32 range: {cid!r}"
                )
        for pgn in pgns:
            if not isinstance(pgn, int) or isinstance(pgn, bool) or not (0 <= pgn <= _UINT32_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"pgn out of uint32 range: {pgn!r}"
                )
        for sa in sas:
            if not isinstance(sa, int) or isinstance(sa, bool) or not (0 <= sa <= _UINT8_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"sa out of uint8 range: {sa!r}"
                )
        for da in das:
            if not isinstance(da, int) or isinstance(da, bool) or not (0 <= da <= _UINT8_MAX):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"da out of uint8 range: {da!r}"
                )

        req = _VslCanBucketsRequest()

        net_encoded = [s.encode("utf-8") for s in networks]
        net_arr = (ctypes.c_char_p * len(net_encoded))(*net_encoded) if net_encoded else None
        id_arr = (ctypes.c_uint32 * len(can_ids))(*can_ids) if can_ids else None
        id_prefix_bytes = _encode_optional_c_str(can_id_prefix, "can_id_prefix")
        pgn_arr = (ctypes.c_uint32 * len(pgns))(*pgns) if pgns else None
        pgn_prefix_bytes = _encode_optional_c_str(pgn_prefix, "pgn_prefix")
        sa_arr = (ctypes.c_uint8 * len(sas))(*sas) if sas else None
        da_arr = (ctypes.c_uint8 * len(das))(*das) if das else None

        req.networks = net_arr if net_arr is not None else ctypes.POINTER(ctypes.c_char_p)()
        req.network_count = len(net_encoded)
        req.can_ids = id_arr if id_arr is not None else ctypes.POINTER(ctypes.c_uint32)()
        req.can_id_count = len(can_ids)
        req.can_id_prefix = id_prefix_bytes
        req.pgns = pgn_arr if pgn_arr is not None else ctypes.POINTER(ctypes.c_uint32)()
        req.pgn_count = len(pgns)
        req.pgn_prefix = pgn_prefix_bytes
        req.sas = sa_arr if sa_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.sa_count = len(sas)
        req.das = da_arr if da_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.da_count = len(das)

        req.extended = -1 if extended is None else (1 if extended else 0)
        req.rtr = -1 if rtr is None else (1 if rtr else 0)
        req.fd = -1 if fd is None else (1 if fd else 0)

        if da_kind is None:
            req.da_kind = VSL_CAN_DA_KIND_ANY
        elif da_kind == "specific":
            req.da_kind = VSL_CAN_DA_KIND_SPECIFIC
        elif da_kind == "global":
            req.da_kind = VSL_CAN_DA_KIND_GLOBAL
        elif da_kind == "none":
            req.da_kind = VSL_CAN_DA_KIND_NONE
        else:
            raise NativeCanLogCallError(VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid da_kind: {da_kind!r}")

        if from_ns is not None:
            req.has_from_ns = 1
            req.from_ns = from_ns
        if to_ns is not None:
            req.has_to_ns = 1
            req.to_ns = to_ns
        if after_seq is not None:
            req.has_after_seq = 1
            req.after_seq = after_seq

        req.bucket_count = bucket_count
        req.exact = 1 if exact else 0
        req.force_empty = 1 if force_empty else 0
        req.allow_unbounded = 1 if allow_unbounded else 0
        eff_scan = 0 if scan_limit_chunks is None else scan_limit_chunks
        if allow_unbounded:
            req.scan_limit_chunks = min(eff_scan, _UINT32_MAX) if eff_scan > 0 else 0
        else:
            req.scan_limit_chunks = min(eff_scan, 256) if eff_scan > 0 else 0

        with self._borrow_handle() as h:
            c_res = _VslCanBucketsResult()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_buckets(h, ctypes.byref(req), ctypes.byref(c_res))
            )
            try:
                retention = _unpack_retention(c_res.retention)
                n_buckets = int(c_res.bucket_count)
                if n_buckets > 0:
                    raw_buf = ctypes.string_at(c_res.buckets, n_buckets * _BUCKET_SIZE)
                    raw_buckets: list[tuple[int, int, int, int, int]] = list(
                        _BUCKET_STRUCT.iter_unpack(raw_buf)
                    )
                else:
                    raw_buckets = []
                cursor_seq = int(c_res.cursor_seq) if c_res.has_cursor_seq else None
                return (
                    retention,
                    int(c_res.range_from_ns),
                    int(c_res.range_to_ns),
                    raw_buckets,
                    bool(c_res.approximate),
                    bool(c_res.complete),
                    cursor_seq,
                    int(c_res.scanned_chunks),
                    int(c_res.skipped_chunks),
                )
            finally:
                self._lib.cdll.vsl_can_log_buckets_result_free(ctypes.byref(c_res))

    def stats_raw(
        self,
    ) -> tuple[
        dict[str, Any],
        list[dict[str, Any]],
        dict[str, int],
        list[tuple[str, int, bool, int, int, int]],
        list[tuple[str, int, int, bytes, int, int]],
        int,
        int,
        bool,
    ]:
        with self._borrow_handle() as h:
            c_res = _VslCanStatsResult()
            self._lib.check(self._lib.cdll.vsl_can_log_reader_stats(h, ctypes.byref(c_res)))
            try:
                retention = _unpack_retention(c_res.retention)
                nets = _unpack_network_summaries(c_res.networks, int(c_res.network_count))
                by_network: dict[str, int] = {}
                for i in range(int(c_res.by_network_count)):
                    raw_name = c_res.by_network_names[i]
                    name = raw_name.decode("utf-8", errors="replace") if raw_name else ""
                    by_network[name] = int(c_res.by_network_counts[i])
                raw_by_id: list[tuple[str, int, bool, int, int, int]] = []
                for i in range(int(c_res.by_id_count)):
                    it = c_res.by_id[i]
                    net_name = it.network.decode("utf-8", errors="replace") if it.network else ""
                    raw_by_id.append((
                        net_name,
                        int(it.id),
                        bool(it.extended),
                        int(it.count),
                        int(it.first_at_ns),
                        int(it.last_at_ns),
                    ))
                raw_by_pgn: list[tuple[str, int, int, bytes, int, int]] = []
                for i in range(int(c_res.by_pgn_count)):
                    pg = c_res.by_pgn[i]
                    net_name = pg.network.decode("utf-8", errors="replace") if pg.network else ""
                    scnt = int(pg.source_count)
                    src_bytes = bytes(ctypes.string_at(pg.sources, scnt)) if scnt > 0 else b""
                    raw_by_pgn.append((
                        net_name,
                        int(pg.pgn),
                        int(pg.count),
                        src_bytes,
                        int(pg.first_at_ns),
                        int(pg.last_at_ns),
                    ))
                return (
                    retention,
                    nets,
                    by_network,
                    raw_by_id,
                    raw_by_pgn,
                    int(c_res.scanned_frames),
                    int(c_res.scanned_chunks),
                    bool(c_res.complete),
                )
            finally:
                self._lib.cdll.vsl_can_log_stats_result_free(ctypes.byref(c_res))

    @staticmethod
    def diff_raw(
        before: NativeCanLogReader,
        after: NativeCanLogReader,
        *,
        from_ns: int | None = None,
        to_ns: int | None = None,
        max_diffs: int = 20,
    ) -> tuple[
        bool,
        bool,
        bool,
        list[tuple[int, str, int, int, int, bytes]],
        list[tuple[int, str, int, int, int, bytes]],
        int,
        int,
        int,
        int,
        int,
    ]:
        if not isinstance(before, NativeCanLogReader) or not isinstance(after, NativeCanLogReader):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, "before and after must be NativeCanLogReader instances"
            )
        if before._lib.cdll is not after._lib.cdll:
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG,
                "before and after were opened with different native CAN log library instances",
            )
        if not isinstance(max_diffs, int) or isinstance(max_diffs, bool) or max_diffs < 0:
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"max_diffs must be >= 0, got {max_diffs!r}"
            )
        if from_ns is not None and (
            not isinstance(from_ns, int)
            or isinstance(from_ns, bool)
            or not (_INT64_MIN <= from_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"from_ns out of int64 range: {from_ns!r}"
            )
        if to_ns is not None and (
            not isinstance(to_ns, int)
            or isinstance(to_ns, bool)
            or not (_INT64_MIN <= to_ns <= _INT64_MAX)
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"to_ns out of int64 range: {to_ns!r}"
            )

        req = _VslCanDiffRequest()
        if from_ns is not None:
            req.has_from_ns = 1
            req.from_ns = from_ns
        if to_ns is not None:
            req.has_to_ns = 1
            req.to_ns = to_ns
        req.max_diffs = min(max_diffs, _UINT64_MAX)

        lib = before._lib

        def _invoke(ha: ctypes.c_void_p, hb: ctypes.c_void_p) -> tuple[
            bool,
            bool,
            bool,
            list[tuple[int, str, int, int, int, bytes]],
            list[tuple[int, str, int, int, int, bytes]],
            int,
            int,
            int,
            int,
            int,
        ]:
            c_res = _VslCanDiffResult()
            lib.check(lib.cdll.vsl_can_log_diff(ha, hb, ctypes.byref(req), ctypes.byref(c_res)))
            try:
                only_before = _unpack_diff_frames(c_res.only_before, int(c_res.only_before_count))
                only_after = _unpack_diff_frames(c_res.only_after, int(c_res.only_after_count))
                return (
                    bool(c_res.identical),
                    bool(c_res.requested_evicted_before),
                    bool(c_res.requested_evicted_after),
                    only_before,
                    only_after,
                    int(c_res.total_before),
                    int(c_res.total_after),
                    int(c_res.fast_skipped_chunks),
                    int(c_res.scanned_chunks_before),
                    int(c_res.scanned_chunks_after),
                )
            finally:
                lib.cdll.vsl_can_log_diff_result_free(ctypes.byref(c_res))

        if before is after:
            with before._borrow_handle() as ha:
                return _invoke(ha, ha)
        if id(before) < id(after):
            with before._borrow_handle() as ha, after._borrow_handle() as hb:
                return _invoke(ha, hb)
        with after._borrow_handle() as hb, before._borrow_handle() as ha:
            return _invoke(ha, hb)

    @staticmethod
    def _unpack_j1939_message(m: _VslCanJ1939Message) -> tuple[Any, ...]:
        dlen = int(m.length)
        data_bytes = bytes(ctypes.string_at(m.data, dlen)) if dlen > 0 and m.data else b""
        return (
            int(m.first_seq),
            int(m.last_seq),
            int(m.at_ns),
            int(m.started_at_ns),
            int(m.ack_at_ns) if m.has_ack_at_ns else None,
            int(m.net_idx),
            int(m.transport),
            int(m.status),
            int(m.abort_reason),
            int(m.priority),
            int(m.pgn) if m.has_pgn else None,
            bool(m.pdu1),
            int(m.sa),
            int(m.da) if m.has_da else None,
            int(m.da_kind),
            dlen,
            int(m.expected_length),
            int(m.packets_expected),
            int(m.packets_received),
            int(m.frame_count),
            int(m.retransmit_count),
            int(m.conflicting_packets),
            data_bytes,
        )

    def j1939_messages_raw(
        self,
        *,
        networks: Sequence[str] = (),
        pgns: Sequence[int] = (),
        pgn_prefix: str = "",
        sas: Sequence[int] = (),
        das: Sequence[int] = (),
        da_kind: str | None = None,
        transports: Sequence[int] = (),
        statuses: Sequence[int] = (),
        from_ns: int | None = None,
        to_ns: int | None = None,
        direction: str = "forward",
        after_at_ns: int | None = None,
        after_seq: int | None = None,
        before_at_ns: int | None = None,
        before_seq: int | None = None,
        limit: int = 500,
        scan_limit_chunks: int = 0,
        allow_unbounded: bool = False,
    ) -> tuple[
        dict[str, Any],
        list[str],
        list[tuple[Any, ...]],
        bool,
        bool,
        int | None,
        int | None,
        int,
        int,
        int,
        bool,
        int,
    ]:
        if direction not in ("forward", "backward"):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"direction must be 'forward' or 'backward', got {direction!r}"
            )
        for name, val in (
            ("from_ns", from_ns),
            ("to_ns", to_ns),
            ("after_at_ns", after_at_ns),
            ("before_at_ns", before_at_ns),
        ):
            if val is not None and (
                not isinstance(val, int) or isinstance(val, bool) or not (_INT64_MIN <= val <= _INT64_MAX)
            ):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"{name} out of int64 range: {val!r}"
                )
        for name, val in (("after_seq", after_seq), ("before_seq", before_seq)):
            if val is not None and (
                not isinstance(val, int) or isinstance(val, bool) or not (0 <= val <= _UINT64_MAX)
            ):
                raise NativeCanLogCallError(
                    VSL_CAN_LOG_ERR_INVALID_ARG, f"{name} out of uint64 range: {val!r}"
                )
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 0 or limit > _UINT32_MAX:
            raise NativeCanLogCallError(VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid limit: {limit!r}")
        if (
            not isinstance(scan_limit_chunks, int)
            or isinstance(scan_limit_chunks, bool)
            or scan_limit_chunks < 0
            or scan_limit_chunks > _UINT32_MAX
        ):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid scan_limit_chunks: {scan_limit_chunks!r}"
            )

        req = _VslCanJ1939MessagesRequest()
        net_encoded = [s.encode("utf-8") for s in networks]
        net_arr = (ctypes.c_char_p * len(net_encoded))(*net_encoded) if net_encoded else None
        pgn_arr = (ctypes.c_uint32 * len(pgns))(*pgns) if pgns else None
        prefix_bytes = _encode_optional_c_str(pgn_prefix, "pgn_prefix")
        sa_arr = (ctypes.c_uint8 * len(sas))(*sas) if sas else None
        da_arr = (ctypes.c_uint8 * len(das))(*das) if das else None
        tr_arr = (ctypes.c_uint8 * len(transports))(*transports) if transports else None
        st_arr = (ctypes.c_uint8 * len(statuses))(*statuses) if statuses else None

        req.networks = net_arr if net_arr is not None else ctypes.POINTER(ctypes.c_char_p)()
        req.network_count = len(net_encoded)
        req.pgns = pgn_arr if pgn_arr is not None else ctypes.POINTER(ctypes.c_uint32)()
        req.pgn_count = len(pgns)
        req.pgn_prefix = prefix_bytes
        req.sas = sa_arr if sa_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.sa_count = len(sas)
        req.das = da_arr if da_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.da_count = len(das)
        req.transports = tr_arr if tr_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.transport_count = len(transports)
        req.statuses = st_arr if st_arr is not None else ctypes.POINTER(ctypes.c_uint8)()
        req.status_count = len(statuses)

        if da_kind is None:
            req.da_kind = VSL_CAN_DA_KIND_ANY
        elif da_kind == "specific":
            req.da_kind = VSL_CAN_DA_KIND_SPECIFIC
        elif da_kind == "global":
            req.da_kind = VSL_CAN_DA_KIND_GLOBAL
        elif da_kind == "none":
            req.da_kind = VSL_CAN_DA_KIND_NONE
        else:
            raise NativeCanLogCallError(VSL_CAN_LOG_ERR_INVALID_ARG, f"invalid da_kind: {da_kind!r}")

        req.direction = VSL_CAN_DIRECTION_BACKWARD if direction == "backward" else VSL_CAN_DIRECTION_FORWARD
        if from_ns is not None:
            req.has_from_ns = 1
            req.from_ns = from_ns
        if to_ns is not None:
            req.has_to_ns = 1
            req.to_ns = to_ns
        if after_at_ns is not None:
            req.has_after_at_ns = 1
            req.after_at_ns = after_at_ns
        if after_seq is not None:
            req.has_after_seq = 1
            req.after_seq = after_seq
        if before_at_ns is not None:
            req.has_before_at_ns = 1
            req.before_at_ns = before_at_ns
        if before_seq is not None:
            req.has_before_seq = 1
            req.before_seq = before_seq
        if limit == 0:
            req.zero_limit_probe = 1
            req.limit = 0
        else:
            req.limit = limit
        req.scan_limit_chunks = scan_limit_chunks
        req.allow_unbounded = 1 if allow_unbounded else 0

        with self._borrow_handle() as h:
            c_res = _VslCanJ1939MessagesResult()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_j1939_messages(h, ctypes.byref(req), ctypes.byref(c_res))
            )
            try:
                retention = _unpack_retention(c_res.retention)
                res_nets = [
                    c_res.networks[i].decode("utf-8", errors="replace") if c_res.networks[i] else ""
                    for i in range(int(c_res.network_count))
                ]
                raw_items = [
                    self._unpack_j1939_message(c_res.items[i]) for i in range(int(c_res.item_count))
                ]
                cursor_at_ns = int(c_res.cursor_at_ns) if c_res.has_cursor_at_ns else None
                cursor_seq = int(c_res.cursor_seq) if c_res.has_cursor_seq else None
                return (
                    retention,
                    res_nets,
                    raw_items,
                    bool(c_res.has_more),
                    bool(c_res.scan_limited),
                    cursor_at_ns,
                    cursor_seq,
                    int(c_res.scanned_chunks),
                    int(c_res.skipped_chunks),
                    int(c_res.total_chunks_in_range),
                    bool(c_res.requested_evicted),
                    int(c_res.skipped_non_j1939_frames),
                )
            finally:
                self._lib.cdll.vsl_can_log_j1939_messages_result_free(ctypes.byref(c_res))

    def j1939_message_detail_raw(
        self, first_seq: int
    ) -> tuple[
        dict[str, Any],
        list[str],
        bool,
        bool,
        bool,
        tuple[Any, ...] | None,
        list[tuple[int, int, int, int, int, int, bytes, int, int | None, bool, bool, bool, bool]],
    ]:
        if not isinstance(first_seq, int) or isinstance(first_seq, bool) or not (0 <= first_seq <= _UINT64_MAX):
            raise NativeCanLogCallError(
                VSL_CAN_LOG_ERR_INVALID_ARG, f"first_seq out of uint64 range: {first_seq!r}"
            )
        with self._borrow_handle() as h:
            c_res = _VslCanJ1939MessageDetailResult()
            self._lib.check(
                self._lib.cdll.vsl_can_log_reader_j1939_message_detail(
                    h, ctypes.c_uint64(first_seq), ctypes.byref(c_res)
                )
            )
            try:
                retention = _unpack_retention(c_res.retention)
                res_nets = [
                    c_res.networks[i].decode("utf-8", errors="replace") if c_res.networks[i] else ""
                    for i in range(int(c_res.network_count))
                ]
                found = bool(c_res.found)
                msg_tuple = self._unpack_j1939_message(c_res.message) if found else None
                raw_frames: list[
                    tuple[int, int, int, int, int, int, bytes, int, int | None, bool, bool, bool, bool]
                ] = []
                for i in range(int(c_res.frame_count)):
                    cf = c_res.frames[i]
                    fr = cf.frame
                    dlen = int(fr.data_len)
                    data_bytes = bytes(ctypes.string_at(ctypes.addressof(fr.data), dlen)) if dlen > 0 else b""
                    raw_frames.append((
                        int(fr.seq),
                        int(fr.at_ns),
                        int(fr.net_idx),
                        int(fr.id),
                        int(fr.flags),
                        int(fr.dlc),
                        data_bytes,
                        int(cf.role),
                        int(cf.tp_seq) if cf.has_tp_seq else None,
                        bool(cf.retransmit),
                        bool(cf.conflicting),
                        bool(cf.bad_packet),
                        bool(cf.from_responder),
                    ))
                return (
                    retention,
                    res_nets,
                    found,
                    bool(c_res.evicted),
                    bool(c_res.partial_frames_evicted),
                    msg_tuple,
                    raw_frames,
                )
            finally:
                self._lib.cdll.vsl_can_log_j1939_message_detail_result_free(ctypes.byref(c_res))


class NativeCanCodecRegistry:
    """Thread-safe wrapper over an opaque ``vsl_can_codec_registry*`` handle (ABI v5+)."""

    def __init__(self) -> None:
        self._lib = get_native_lib()
        if not self._lib.has_codec:
            raise NativeCanLogUnavailableError(
                f"{self._lib.path.name} has C ABI version {self._lib.abi_version}, "
                f"but CAN signal codec decoding requires C ABI version 5+; "
                f"rebuild vehicle_sil_can_log_c (`cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`)"
            )
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._active_calls = 0
        self._closing = False
        handle = ctypes.c_void_p()
        self._lib.check_codec(
            self._lib.cdll.vsl_can_codec_registry_create(ctypes.byref(handle)),
            "failed to create codec registry",
        )
        self._handle: ctypes.c_void_p | None = handle

    @property
    def library_path(self) -> pathlib.Path:
        return self._lib.path

    @property
    def is_open(self) -> bool:
        with self._lock:
            return self._handle is not None and not self._closing

    def close(self) -> None:
        with self._lock:
            if self._handle is None:
                return
            self._closing = True
            while self._active_calls > 0:
                self._cond.wait()
            handle = self._handle
            self._handle = None
        self._lib.cdll.vsl_can_codec_registry_destroy(handle)

    def __del__(self) -> None:  # pragma: no cover - defensive GC cleanup
        try:
            self.close()
        except Exception:
            pass

    @contextlib.contextmanager
    def _borrow_handle(self) -> Iterator[ctypes.c_void_p]:
        with self._lock:
            if self._handle is None or self._closing:
                raise NativeCanCodecCallError(VSL_CAN_CODEC_ERR_INVALID_ARG, "codec registry is closed")
            handle = self._handle
            self._active_calls += 1
        try:
            yield handle
        finally:
            with self._lock:
                self._active_calls -= 1
                if self._active_calls == 0:
                    self._cond.notify_all()

    def _take_utf8(self, out_ptr: ctypes.c_void_p) -> str:
        try:
            if not out_ptr.value:
                return ""
            return ctypes.string_at(out_ptr.value).decode("utf-8")
        finally:
            if out_ptr.value:
                self._lib.cdll.vsl_can_codec_string_free(out_ptr)

    def register_json(
        self,
        network: str,
        filename: str,
        definition_json: str,
        *,
        source_id: str | None = None,
    ) -> str:
        net_b = network.encode("utf-8")
        file_b = filename.encode("utf-8")
        id_b = source_id.encode("utf-8") if source_id is not None else None
        json_b = definition_json.encode("utf-8")
        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            status = self._lib.cdll.vsl_can_codec_registry_register_json(
                h,
                net_b,
                id_b,
                file_b,
                json_b,
                ctypes.c_size_t(len(json_b)),
                ctypes.byref(out_ptr),
            )
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "register_json failed")
            return self._take_utf8(out_ptr)

    def unregister(self, source_id: str) -> None:
        id_b = source_id.encode("utf-8")
        with self._borrow_handle() as h:
            status = self._lib.cdll.vsl_can_codec_registry_unregister(h, id_b)
            self._lib.check_codec(status, "unregister failed")

    def unregister_ex(self, source_id: str) -> int:
        id_b = source_id.encode("utf-8")
        rev = ctypes.c_uint64()
        with self._borrow_handle() as h:
            status = self._lib.cdll.vsl_can_codec_registry_unregister_ex(h, id_b, ctypes.byref(rev))
            self._lib.check_codec(status, "unregister_ex failed")
        return int(rev.value)

    def revision(self) -> int:
        rev = ctypes.c_uint64()
        with self._borrow_handle() as h:
            status = self._lib.cdll.vsl_can_codec_registry_revision(h, ctypes.byref(rev))
            self._lib.check_codec(status, "revision failed")
        return int(rev.value)

    def decode_summary_batch_json(
        self,
        items: Sequence[tuple[int, str, int, bool, bool, bool, int, int | None, int, bytes]],
        *,
        max_signals: int = 6,
        stringified: bool = False,
    ) -> str:
        n = len(items)
        arr = (_VslCanCodecBatchItem * n)()
        net_cache: dict[str, bytes] = {}
        arena = bytearray()
        offsets: list[tuple[int, int]] = []
        for idx, it in enumerate(items):
            kind, network, can_id_or_pgn, extended, rtr, has_pgn, sa, da, transfer_status, data = it
            net_b = net_cache.get(network)
            if net_b is None:
                net_b = network.encode("utf-8")
                net_cache[network] = net_b
            off = len(arena)
            dlen = len(data)
            if dlen:
                arena.extend(data)
            offsets.append((off, dlen))
            c_item = arr[idx]
            c_item.network = net_b
            c_item.data_len = dlen
            c_item.can_id_or_pgn = can_id_or_pgn
            c_item.kind = kind
            c_item.extended = 1 if extended else 0
            c_item.rtr = 1 if rtr else 0
            c_item.has_pgn = 1 if has_pgn else 0
            c_item.sa = sa
            c_item.has_da = 1 if da is not None else 0
            c_item.da = 0 if da is None else da
            c_item.transfer_status = transfer_status

        if arena:
            arena_buf = (ctypes.c_uint8 * len(arena)).from_buffer(arena)
            base_addr = ctypes.addressof(arena_buf)
            for idx, (off, dlen) in enumerate(offsets):
                arr[idx].data = (base_addr + off) if dlen > 0 else None
        else:
            arena_buf = None

        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            items_ptr = arr if n > 0 else ctypes.POINTER(_VslCanCodecBatchItem)()
            status = self._lib.cdll.vsl_can_codec_registry_decode_summary_batch_json(
                h,
                items_ptr,
                ctypes.c_size_t(n),
                ctypes.c_size_t(max_signals),
                ctypes.c_uint8(1 if stringified else 0),
                ctypes.byref(out_ptr),
            )
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "decode_summary_batch_json failed")
            _ = (arena_buf, net_cache)  # keep buffers alive across FFI call
            return self._take_utf8(out_ptr)

    def clear_json(self, network: str | None = None) -> str:
        net_b = network.encode("utf-8") if network is not None else None
        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            status = self._lib.cdll.vsl_can_codec_registry_clear(h, net_b, ctypes.byref(out_ptr))
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "clear failed")
            return self._take_utf8(out_ptr)

    def list_json(self, network: str | None = None) -> str:
        net_b = network.encode("utf-8") if network is not None else None
        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            status = self._lib.cdll.vsl_can_codec_registry_list_json(h, net_b, ctypes.byref(out_ptr))
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "list_json failed")
            return self._take_utf8(out_ptr)

    def decode_raw_json(
        self,
        network: str,
        can_id: int,
        extended: bool,
        rtr: bool,
        data: bytes,
    ) -> str:
        net_b = network.encode("utf-8")
        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            status = self._lib.cdll.vsl_can_codec_registry_decode_raw_json(
                h,
                net_b,
                ctypes.c_uint32(can_id),
                ctypes.c_uint8(1 if extended else 0),
                ctypes.c_uint8(1 if rtr else 0),
                data if data else None,
                ctypes.c_size_t(len(data)),
                ctypes.byref(out_ptr),
            )
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "decode_raw_json failed")
            return self._take_utf8(out_ptr)

    def decode_j1939_json(
        self,
        network: str,
        has_pgn: bool,
        pgn: int,
        sa: int,
        has_da: bool,
        da: int,
        transport: int,
        status_code: int,
        has_expected_length: bool,
        expected_length: int,
        data: bytes,
    ) -> str:
        net_b = network.encode("utf-8")
        with self._borrow_handle() as h:
            out_ptr = ctypes.c_void_p()
            status = self._lib.cdll.vsl_can_codec_registry_decode_j1939_json(
                h,
                net_b,
                ctypes.c_uint8(1 if has_pgn else 0),
                ctypes.c_uint32(pgn),
                ctypes.c_uint8(sa),
                ctypes.c_uint8(1 if has_da else 0),
                ctypes.c_uint8(da),
                ctypes.c_uint8(transport),
                ctypes.c_uint8(status_code),
                ctypes.c_uint8(1 if has_expected_length else 0),
                ctypes.c_uint32(expected_length),
                data if data else None,
                ctypes.c_size_t(len(data)),
                ctypes.byref(out_ptr),
            )
            if status != VSL_CAN_CODEC_OK:
                if out_ptr.value:
                    self._lib.cdll.vsl_can_codec_string_free(out_ptr)
                self._lib.check_codec(status, "decode_j1939_json failed")
            return self._take_utf8(out_ptr)
