# SPDX-License-Identifier: MIT
"""Unit tests for python/vehicle_sil_control/can_log.py (stdlib only, python -S safe)."""
from __future__ import annotations

import dataclasses
import inspect
import json
import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from typing import Any, Sequence

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))


_WIN_TRASH_SEQ = 0


def _unlink_file_while_open(target: pathlib.Path, *, ignore_errors: bool = False) -> None:
    """Unlink ``target`` even when an open ``FILE_SHARE_DELETE`` reader handle exists on Windows."""
    if os.name != "nt":
        try:
            os.unlink(target)
        except OSError:
            if not ignore_errors:
                raise
        return
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    CreateFileW = kernel32.CreateFileW
    CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    CreateFileW.restype = wintypes.HANDLE
    SetFileInformationByHandle = kernel32.SetFileInformationByHandle
    SetFileInformationByHandle.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
    ]
    SetFileInformationByHandle.restype = wintypes.BOOL
    CloseHandle = kernel32.CloseHandle
    CloseHandle.argtypes = [wintypes.HANDLE]
    CloseHandle.restype = wintypes.BOOL
    DeleteFileW = kernel32.DeleteFileW
    DeleteFileW.argtypes = [wintypes.LPCWSTR]
    DeleteFileW.restype = wintypes.BOOL

    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    h = CreateFileW(
        str(target),
        0x00010000,  # DELETE
        0x00000001 | 0x00000002 | 0x00000004,
        None,
        3,  # OPEN_EXISTING
        0x00000080,  # FILE_ATTRIBUTE_NORMAL
        None,
    )
    if h and h != INVALID_HANDLE_VALUE:
        try:
            flags = wintypes.DWORD(0x00000001 | 0x00000002)  # DELETE | POSIX_SEMANTICS
            if SetFileInformationByHandle(h, 21, ctypes.byref(flags), ctypes.sizeof(flags)):
                return
        finally:
            CloseHandle(h)
    if not DeleteFileW(str(target)) and not ignore_errors:
        raise ctypes.WinError(ctypes.get_last_error())


def _replace_file_while_open(staged: pathlib.Path, target: pathlib.Path) -> None:
    """Atomically replace ``target`` with ``staged`` while ``target`` has an open ``FILE_SHARE_DELETE`` handle."""
    if os.name != "nt":
        os.replace(staged, target)
        return
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    CreateFileW = kernel32.CreateFileW
    CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    CreateFileW.restype = wintypes.HANDLE
    SetFileInformationByHandle = kernel32.SetFileInformationByHandle
    SetFileInformationByHandle.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
    ]
    SetFileInformationByHandle.restype = wintypes.BOOL
    CloseHandle = kernel32.CloseHandle
    CloseHandle.argtypes = [wintypes.HANDLE]
    CloseHandle.restype = wintypes.BOOL
    MoveFileExW = kernel32.MoveFileExW
    MoveFileExW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD]
    MoveFileExW.restype = wintypes.BOOL

    class _RenameInfoEx(ctypes.Structure):
        _fields_ = [
            ("Flags", wintypes.DWORD),
            ("RootDirectory", wintypes.HANDLE),
            ("FileNameLength", wintypes.DWORD),
            ("FileName", wintypes.WCHAR * 1),
        ]

    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    dst_utf16 = str(target).encode("utf-16-le")
    h = CreateFileW(
        str(staged),
        0x00010000 | 0x00100000,  # DELETE | SYNCHRONIZE
        0x00000001 | 0x00000002 | 0x00000004,
        None,
        3,  # OPEN_EXISTING
        0x00000080,  # FILE_ATTRIBUTE_NORMAL
        None,
    )
    if h and h != INVALID_HANDLE_VALUE:
        try:
            fn_offset = _RenameInfoEx.FileName.offset
            buf = ctypes.create_string_buffer(fn_offset + len(dst_utf16) + 2)
            hdr = _RenameInfoEx.from_buffer(buf)
            hdr.Flags = 0x00000001 | 0x00000002  # REPLACE_IF_EXISTS | POSIX_SEMANTICS
            hdr.RootDirectory = None
            hdr.FileNameLength = len(dst_utf16)
            ctypes.memmove(ctypes.addressof(buf) + fn_offset, dst_utf16, len(dst_utf16))
            if SetFileInformationByHandle(h, 22, buf, ctypes.sizeof(buf)):
                return
        finally:
            CloseHandle(h)

    global _WIN_TRASH_SEQ
    _WIN_TRASH_SEQ += 1
    trash = target.with_name(f"{target.name}.displaced.{os.getpid()}.{_WIN_TRASH_SEQ}")
    if not MoveFileExW(str(target), str(trash), 0x00000001):
        raise ctypes.WinError(ctypes.get_last_error())
    if not MoveFileExW(str(staged), str(target), 0x00000001):
        raise ctypes.WinError(ctypes.get_last_error())
    _unlink_file_while_open(trash, ignore_errors=True)

from vehicle_sil_control import can_log  # noqa: E402
from vehicle_sil_control.can_log import (  # noqa: E402
    CAN_LOG_FORMAT_VERSION,
    CanLogError,
    CanLogReader,
    NormalizedCanFilter,
    can_log_path_for,
    decode_j1939_id,
    diff_can_logs,
    normalize_can_filter_args,
)

# Test-only .canlog v1 binary format constants and Bloom helpers for write_test_canlog().
CAN_LOG_MAGIC: bytes = b"VSLCAN01"
CAN_LOG_FOOTER_MAGIC: bytes = b"VSLEND01"
CAN_LOG_CHUNK_MAGIC: bytes = b"CHNK"
FILE_HEADER_SIZE: int = 64
CHUNK_HEADER_SIZE: int = 192
FILE_FLAG_LITTLE_ENDIAN: int = 1 << 0
FOOTER_FLAG_CLEAN_CLOSE: int = 1 << 0
CODEC_NONE: int = 0
CHUNK_FLAG_HAS_STD: int = 1 << 0
CHUNK_FLAG_HAS_EXT: int = 1 << 1
CHUNK_FLAG_HAS_RTR: int = 1 << 2
CHUNK_FLAG_HAS_FD: int = 1 << 3
CHUNK_FLAG_HAS_HIGH_NET_IDX: int = 1 << 4
FRAME_FLAG_EXTENDED: int = 1 << 4
FRAME_FLAG_RTR: int = 1 << 5
FRAME_FLAG_FD: int = 1 << 6
_MASK64: int = 0xFFFFFFFFFFFFFFFF


def splitmix64(x: int) -> int:
    x = (x + 0x9E3779B97F4A7C15) & _MASK64
    x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & _MASK64
    x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & _MASK64
    return (x ^ (x >> 31)) & _MASK64


def id_bloom_bits(can_id: int, extended: bool) -> tuple[int, int, int]:
    key = ((1 << 32) if extended else 0) | (can_id & 0x1FFFFFFF)
    h = splitmix64(key)
    return (h & 511, (h >> 9) & 511, (h >> 18) & 511)


def pgn_bloom_bits(pgn: int) -> tuple[int, int, int]:
    h = splitmix64(pgn & 0x3FFFF)
    return (h & 255, (h >> 8) & 255, (h >> 16) & 255)


@dataclasses.dataclass(frozen=True)
class _RawFrame:
    at_ns: int
    net_idx: int
    can_id: int
    extended: bool = False
    rtr: bool = False
    fd: bool = False
    dlc: int | None = None
    data: bytes = b""


def _align8(n: int) -> int:
    return (n + 7) & ~7


def _pad8(buf: bytearray) -> None:
    rem = len(buf) & 7
    if rem:
        buf.extend(b"\x00" * (8 - rem))


def write_test_canlog(
    path: pathlib.Path,
    networks: Sequence[str],
    chunks_frames: Sequence[Sequence[_RawFrame]],
    *,
    first_seq: int = 1,
    total_frames: int | None = None,
    max_bytes: int = 64 * 1024 * 1024,
    chunk_target_bytes: int = 65536,
    net_drops: Sequence[tuple[int, int, int, int, int]] | None = None,
    write_footer: bool = True,
) -> pathlib.Path:
    """Reference v1 ``.canlog`` binary writer matching Section 3 of the format spec."""
    net_table = bytearray()
    for name in networks:
        raw = name.encode("utf-8")
        net_table.extend(struct.pack("<H", len(raw)))
        net_table.extend(raw)
    _pad8(net_table)
    chunks_offset = FILE_HEADER_SIZE + len(net_table)

    out = bytearray()
    out.extend(
        struct.pack(
            "<8sHHIQIIQQ16s",
            CAN_LOG_MAGIC,
            CAN_LOG_FORMAT_VERSION,
            FILE_HEADER_SIZE,
            FILE_FLAG_LITTLE_ENDIAN,
            max_bytes,
            chunk_target_bytes,
            len(networks),
            FILE_HEADER_SIZE,
            chunks_offset,
            b"\x00" * 16,
        )
    )
    out.extend(net_table)
    assert len(out) == chunks_offset

    seq = first_seq
    index_headers: list[bytes] = []
    per_net_counts = [0] * len(networks)
    retained_frames = 0

    for frames in chunks_frames:
        if not frames:
            continue
        chunk_first_seq = seq
        payload = bytearray()
        chunk_flags = 0
        min_at_ns = frames[0].at_ns
        max_at_ns = frames[0].at_ns
        net_mask = 0
        id_bloom = [0] * 8
        pgn_bloom = [0] * 4
        sa_bitmap = [0] * 4

        for fr in frames:
            data = fr.data
            dlc = fr.dlc if fr.dlc is not None else min(15, len(data))
            flags_dlc = (dlc & 0x0F)
            if fr.extended:
                flags_dlc |= FRAME_FLAG_EXTENDED
                chunk_flags |= CHUNK_FLAG_HAS_EXT
            else:
                chunk_flags |= CHUNK_FLAG_HAS_STD
            if fr.rtr:
                flags_dlc |= FRAME_FLAG_RTR
                chunk_flags |= CHUNK_FLAG_HAS_RTR
            if fr.fd:
                flags_dlc |= FRAME_FLAG_FD
                chunk_flags |= CHUNK_FLAG_HAS_FD
            if fr.net_idx < 64:
                net_mask |= 1 << fr.net_idx
            else:
                chunk_flags |= CHUNK_FLAG_HAS_HIGH_NET_IDX
            if fr.net_idx < len(per_net_counts):
                per_net_counts[fr.net_idx] += 1

            min_at_ns = min(min_at_ns, fr.at_ns)
            max_at_ns = max(max_at_ns, fr.at_ns)

            for b in id_bloom_bits(fr.can_id, fr.extended):
                id_bloom[b >> 6] |= 1 << (b & 63)
            if fr.extended:
                pf = (fr.can_id >> 16) & 0xFF
                ps = (fr.can_id >> 8) & 0xFF
                r_dp = (fr.can_id >> 24) & 0x3
                pgn = (r_dp << 16) | (pf << 8) | (0 if pf < 240 else ps)
                for b in pgn_bloom_bits(pgn):
                    pgn_bloom[b >> 6] |= 1 << (b & 63)
                sa = fr.can_id & 0xFF
                sa_bitmap[sa >> 6] |= 1 << (sa & 63)

            payload.extend(struct.pack("<qIHBB", fr.at_ns, fr.can_id, fr.net_idx, flags_dlc, len(data)))
            payload.extend(data)
            seq += 1
            retained_frames += 1

        crc = zlib.crc32(payload) & 0xFFFFFFFF
        file_offset = len(out)
        hdr = struct.pack(
            "<4sBBHQIIIIqqQQ8Q4Q4Q",
            CAN_LOG_CHUNK_MAGIC,
            CODEC_NONE,
            chunk_flags,
            0,
            chunk_first_seq,
            len(frames),
            len(payload),
            len(payload),
            crc,
            min_at_ns,
            max_at_ns,
            net_mask,
            file_offset,
            *id_bloom,
            *pgn_bloom,
            *sa_bitmap,
        )
        assert len(hdr) == CHUNK_HEADER_SIZE
        out.extend(hdr)
        out.extend(payload)
        _pad8(out)
        index_headers.append(hdr)

    if write_footer:
        index_offset = len(out)
        for hdr in index_headers:
            out.extend(hdr)
        drop_table_offset = len(out)
        if net_drops is not None:
            for entry in net_drops:
                out.extend(struct.pack("<QQQqq", *entry))
        else:
            for cnt in per_net_counts:
                out.extend(struct.pack("<QQQqq", cnt, 0, 0, -1, -1))
        oldest_seq = first_seq if retained_frames > 0 else 0
        latest_seq = (seq - 1) if retained_frames > 0 else 0
        eff_total = total_frames if total_frames is not None else (
            retained_frames + (oldest_seq - 1) if retained_frames > 0 else 0
        )
        out.extend(
            struct.pack(
                "<QQIIQQQQ8s",
                index_offset,
                drop_table_offset,
                len(index_headers),
                FOOTER_FLAG_CLEAN_CLOSE,
                eff_total,
                retained_frames,
                oldest_seq,
                latest_seq,
                CAN_LOG_FOOTER_MAGIC,
            )
        )

    path.write_bytes(bytes(out))
    return path


class CanLogUnitTest(unittest.TestCase):
    """Tests for `.canlog` binary parsing, Bloom skipping, cursor paging, buckets, and recovery."""

    def test_can_log_path_for(self) -> None:
        self.assertEqual(
            can_log_path_for("/tmp/brake.timeline.json"),
            pathlib.Path("/tmp/brake.timeline.canlog"),
        )
        self.assertEqual(
            can_log_path_for(pathlib.Path("manual_can.json")),
            pathlib.Path("manual_can.canlog"),
        )
        self.assertEqual(
            can_log_path_for("capture.tl"),
            pathlib.Path("capture.tl.canlog"),
        )

    def test_splitmix64_known_vectors(self) -> None:
        # Canonical SplitMix64 reference vectors (matching C++ uint64_t arithmetic).
        self.assertEqual(splitmix64(0), 0xE220A8397B1DCDAF)
        self.assertEqual(splitmix64(1), 0x910A2DEC89025CC1)
        b0, b1, b2 = id_bloom_bits(0x123, False)
        for b in (b0, b1, b2):
            self.assertTrue(0 <= b < 512)
        p0, p1, p2 = pgn_bloom_bits(0xF004)
        for b in (p0, p1, p2):
            self.assertTrue(0 <= b < 256)

    def test_empty_canlog_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "empty.canlog", ["CAN_A"], [])
            with CanLogReader(p) as r:
                self.assertTrue(r.clean_close)
                self.assertEqual(r.chunk_count, 0)
                self.assertEqual(r.networks, ("CAN_A",))
                s = r.summary()
                self.assertEqual(s["format"], 1)
                self.assertEqual(s["retention"]["total_frames"], 0)
                self.assertEqual(s["retention"]["retained_frames"], 0)
                self.assertEqual(s["retention"]["oldest_seq"], 0)
                self.assertEqual(s["retention"]["latest_seq"], 0)
                self.assertIsNone(s["retention"]["oldest_at_ns"])
                self.assertIsNone(s["retention"]["latest_at_ns"])
                q = r.query()
                self.assertEqual(q["items"], [])
                self.assertFalse(q["has_more"])
                self.assertIsNone(q["cursor_seq"])
                b = r.buckets(bucket_count=10)
                self.assertEqual(b["buckets"], [])
                self.assertFalse(b["approximate"])
                self.assertTrue(b["complete"])

    def test_bloom_sa_netmask_skipping_and_can_fd(self) -> None:
        chunks: list[list[_RawFrame]] = []
        # 20 chunks: chunks 0..18 carry chatter ID 0x100 on CAN_A; chunk 19 carries rare J1939 + CAN FD on CAN_B.
        for c in range(19):
            t0 = c * 10_000_000
            chunks.append([
                _RawFrame(at_ns=t0 + i * 1_000_000, net_idx=0, can_id=0x100, extended=False, dlc=8, data=b"\x11" * 8)
                for i in range(10)
            ])
        fd_payload = bytes(range(64))
        chunks.append([
            _RawFrame(
                at_ns=200_000_000,
                net_idx=1,
                can_id=0x0CF00421,  # PDU2 PGN=0xF004 SA=0x21
                extended=True,
                dlc=8,
                data=b"\x01\x02\x03\x04\x05\x06\x07\x08",
            ),
            _RawFrame(
                at_ns=201_000_000,
                net_idx=1,
                can_id=0x18EF3310,  # PDU1 PGN=0xEF00 DA=0x33 SA=0x10
                extended=True,
                fd=True,
                dlc=15,
                data=fd_payload,
            ),
            _RawFrame(
                at_ns=202_000_000,
                net_idx=1,
                can_id=0x200,
                extended=False,
                rtr=True,
                dlc=0,
                data=b"",
            ),
        ])

        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "sparse.canlog", ["CAN_A", "CAN_B"], chunks)
            with CanLogReader(p) as r:
                # Sparse ID query skips all 19 chatter chunks via Bloom/flags.
                res_pgn = r.query(pgn=0xF004, sa=0x21)
                self.assertEqual(len(res_pgn["items"]), 1)
                self.assertEqual(res_pgn["items"][0]["id"], 0x0CF00421)
                self.assertEqual(res_pgn["items"][0]["seq"], 191)
                self.assertEqual(res_pgn["scanned_chunks"], 1)
                self.assertEqual(res_pgn["skipped_chunks"], 19)

                # CAN FD 64-byte payload round-trip + fd filter.
                res_fd = r.query(fd=True)
                self.assertEqual(len(res_fd["items"]), 1)
                self.assertTrue(res_fd["items"][0]["fd"])
                self.assertEqual(res_fd["items"][0]["dlc"], 15)
                self.assertEqual(res_fd["items"][0]["data"], fd_payload.hex().upper())
                self.assertEqual(res_fd["scanned_chunks"], 1)
                self.assertEqual(res_fd["skipped_chunks"], 19)

                # RTR filter skips all 19 non-RTR chunks.
                res_rtr = r.query(rtr=True)
                self.assertEqual(len(res_rtr["items"]), 1)
                self.assertTrue(res_rtr["items"][0]["rtr"])
                self.assertEqual(res_rtr["items"][0]["data"], "")
                self.assertEqual(res_rtr["scanned_chunks"], 1)
                self.assertEqual(res_rtr["skipped_chunks"], 19)

                # Network mask skips all 19 CAN_A chunks.
                res_net = r.query(network="CAN_B")
                self.assertEqual(len(res_net["items"]), 3)
                self.assertEqual(res_net["scanned_chunks"], 1)
                self.assertEqual(res_net["skipped_chunks"], 19)

    def test_high_network_index_above_63(self) -> None:
        networks = [f"BUS_{i}" for i in range(70)]
        chunks = [
            [_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\xAA")],
            [_RawFrame(at_ns=2_000_000, net_idx=67, can_id=0x101, data=b"\xBB")],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "highnet.canlog", networks, chunks)
            with CanLogReader(p) as r:
                res = r.query(network="BUS_67")
                self.assertEqual([x["id"] for x in res["items"]], [0x101])
                self.assertEqual(res["items"][0]["network"], "BUS_67")
                self.assertEqual(res["skipped_chunks"], 1)
                self.assertEqual(res["scanned_chunks"], 1)

    def test_identical_at_ms_forward_and_backward_cursor_paging(self) -> None:
        # 25 frames all with identical at_ns = 10_000_000 (10.0 ms) split across 3 chunks.
        all_frames = [
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100 + i, data=bytes([i]))
            for i in range(25)
        ]
        chunks = [all_frames[:10], all_frames[10:20], all_frames[20:]]
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "same_ts.canlog", ["CAN0"], chunks)
            with CanLogReader(p) as r:
                # Forward paging with limit=7 -> 7 + 7 + 7 + 4 = 25, zero drops/dups.
                fwd_seqs: list[int] = []
                after_seq: int | None = None
                while True:
                    page = r.query(after_seq=after_seq, limit=7, direction="forward")
                    seqs = [fr["seq"] for fr in page["items"]]
                    self.assertEqual(seqs, sorted(seqs))
                    fwd_seqs.extend(seqs)
                    if not page["has_more"]:
                        break
                    after_seq = page["cursor_seq"]
                self.assertEqual(fwd_seqs, list(range(1, 26)))

                # Backward paging with limit=7 -> always ascending within each page, reassembled == 1..25.
                bwd_pages: list[list[int]] = []
                before_seq: int | None = None
                while True:
                    page = r.query(before_seq=before_seq, limit=7, direction="backward")
                    seqs = [fr["seq"] for fr in page["items"]]
                    self.assertEqual(seqs, sorted(seqs))
                    bwd_pages.append(seqs)
                    if not page["has_more"]:
                        break
                    before_seq = page["cursor_seq"]
                bwd_pages.reverse()
                bwd_seqs = [s for pg in bwd_pages for s in pg]
                self.assertEqual(bwd_seqs, list(range(1, 26)))

    def test_sparse_scan_limit_chunks_continuation_forward_and_backward(self) -> None:
        # 6 chunks of extended PDU1 frames (same PGN=0xEF00, SA=0x10) where DA=0x99 appears only
        # in chunk 0 (seq 3) and chunk 5 (seq 58). Since DA is not in Bloom, chunks must be decoded
        # and scan_limit_chunks=2 exercises continuation cursor across empty & non-empty chunks.
        chunks: list[list[_RawFrame]] = []
        for c in range(6):
            chunk_items: list[_RawFrame] = []
            for i in range(10):
                seq_num = c * 10 + i + 1
                da = 0x99 if seq_num in (3, 58) else 0x21
                can_id = (6 << 26) | (0xEF << 16) | (da << 8) | 0x10
                chunk_items.append(_RawFrame(at_ns=seq_num * 1_000_000, net_idx=0, can_id=can_id, extended=True, data=b"\x00"))
            chunks.append(chunk_items)

        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "scan_limit.canlog", ["J1939"], chunks)
            with CanLogReader(p) as r:
                # Forward continuation
                found_fwd: list[int] = []
                calls_fwd = 0
                saw_scan_limited = False
                after_seq: int | None = None
                while True:
                    calls_fwd += 1
                    res = r.query(da=0x99, after_seq=after_seq, limit=10, scan_limit_chunks=2, direction="forward")
                    self.assertLessEqual(res["scanned_chunks"], 2)
                    if res["scan_limited"]:
                        saw_scan_limited = True
                    found_fwd.extend(fr["seq"] for fr in res["items"])
                    if not res["has_more"]:
                        break
                    after_seq = res["cursor_seq"]
                self.assertTrue(saw_scan_limited)
                self.assertGreaterEqual(calls_fwd, 3)
                self.assertEqual(found_fwd, [3, 58])

                # Backward continuation
                found_bwd_pages: list[list[int]] = []
                saw_scan_limited_bwd = False
                before_seq: int | None = None
                while True:
                    res = r.query(da=0x99, before_seq=before_seq, limit=10, scan_limit_chunks=2, direction="backward")
                    self.assertLessEqual(res["scanned_chunks"], 2)
                    if res["scan_limited"]:
                        saw_scan_limited_bwd = True
                    if res["items"]:
                        found_bwd_pages.append([fr["seq"] for fr in res["items"]])
                    if not res["has_more"]:
                        break
                    before_seq = res["cursor_seq"]
                self.assertTrue(saw_scan_limited_bwd)
                found_bwd_pages.reverse()
                self.assertEqual([s for pg in found_bwd_pages for s in pg], [3, 58])

    def test_eviction_metadata_and_requested_evicted(self) -> None:
        # Simulate ring buffer where seq 1..100 were evicted and 101..120 are retained.
        frames = [
            _RawFrame(at_ns=(100 + i) * 1_000_000, net_idx=0, can_id=0x123, data=b"\xAA")
            for i in range(1, 21)
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(
                pathlib.Path(tmp) / "evicted.canlog",
                ["CAN0"],
                [frames[:10], frames[10:]],
                first_seq=101,
                total_frames=120,
                net_drops=[(120, 100, 3, 1_000_000, 101_000_000)],
            )
            with CanLogReader(p) as r:
                s = r.summary()
                self.assertEqual(s["retention"]["total_frames"], 120)
                self.assertEqual(s["retention"]["retained_frames"], 20)
                self.assertEqual(s["retention"]["dropped_frames"], 100)
                self.assertEqual(s["retention"]["untimed_dropped"], 3)
                self.assertEqual(s["retention"]["oldest_seq"], 101)
                self.assertEqual(s["retention"]["latest_seq"], 120)
                self.assertEqual(s["networks"][0]["dropped_from_ms"], 1.0)
                self.assertEqual(s["networks"][0]["dropped_before_ms"], 101.0)

                # after_seq < oldest_seq - 1 -> requested_evicted True.
                self.assertTrue(r.query(after_seq=50)["requested_evicted"])
                # after_seq == oldest_seq - 1 -> exact boundary, not evicted.
                self.assertFalse(r.query(after_seq=100)["requested_evicted"])
                # before_seq <= oldest_seq -> requested_evicted True, empty result.
                q_old = r.query(before_seq=101, direction="backward")
                self.assertTrue(q_old["requested_evicted"])
                self.assertEqual(q_old["items"], [])
                # from_ms < oldest_ms -> requested_evicted True.
                self.assertTrue(r.query(from_ms=50.0)["requested_evicted"])
                self.assertFalse(r.query(from_ms=101.0)["requested_evicted"])

    def test_buckets_fast_path_filtered_and_scan_limit(self) -> None:
        chunks = [
            [_RawFrame(at_ns=10_000_000 + i * 100_000, net_idx=0, can_id=0x100, data=b"\x01") for i in range(5)],
            [_RawFrame(at_ns=50_000_000 + i * 100_000, net_idx=0, can_id=0x200, data=b"\x02") for i in range(5)],
            [_RawFrame(at_ns=90_000_000 + i * 100_000, net_idx=0, can_id=0x100, data=b"\x03") for i in range(5)],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "buckets.canlog", ["CAN0"], chunks)
            with CanLogReader(p) as r:
                # Unfiltered 4 buckets across [0, 100 ms]:
                b_all = r.buckets(from_ms=0.0, to_ms=100.0, bucket_count=4)
                self.assertTrue(b_all["complete"])
                self.assertEqual(sum(x["count"] for x in b_all["buckets"]), 15)
                self.assertEqual([x["count"] for x in b_all["buckets"]], [5, 0, 5, 5])
                self.assertEqual(b_all["buckets"][0]["first_seq"], 1)
                self.assertEqual(b_all["buckets"][0]["last_seq"], 5)

                # Filtered to 0x100:
                b_100 = r.buckets(can_id=0x100, from_ms=0.0, to_ms=100.0, bucket_count=4)
                self.assertEqual([x["count"] for x in b_100["buckets"]], [5, 0, 0, 5])

                # Bounded scan_limit_chunks=1 on filtered buckets -> partial + cursor_seq.
                b_part = r.buckets(can_id=0x100, from_ms=0.0, to_ms=100.0, bucket_count=4, scan_limit_chunks=1)
                self.assertFalse(b_part["complete"])
                self.assertIsNotNone(b_part["cursor_seq"])
                self.assertEqual(sum(x["count"] for x in b_part["buckets"]), 5)

    def test_crc32_corruption_and_unclean_close_recovery(self) -> None:
        chunks = [
            [_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01\x02")],
            [_RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x101, data=b"\x03\x04")],
            [_RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x102, data=b"\x05\x06")],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            # 1. Clean file with corrupted payload byte -> CRC-32 failure on query.
            p_bad_crc = write_test_canlog(pathlib.Path(tmp) / "bad_crc.canlog", ["CAN0"], chunks)
            raw = bytearray(p_bad_crc.read_bytes())
            # Flip 1 byte in chunk 0 payload (header 64 + net table 8 + chunk hdr 192 = 264).
            raw[264] ^= 0xFF
            p_bad_crc.write_bytes(bytes(raw))
            with CanLogReader(p_bad_crc) as r:
                self.assertTrue(r.clean_close)
                with self.assertRaisesRegex(CanLogError, "CRC-32 mismatch"):
                    r.query()

            # 2. Unclean close (no footer written) -> recovers all 3 chunks with clean_close=False.
            p_unclean = write_test_canlog(
                pathlib.Path(tmp) / "unclean.canlog", ["CAN0"], chunks, write_footer=False
            )
            with CanLogReader(p_unclean) as r:
                self.assertFalse(r.clean_close)
                self.assertEqual(r.chunk_count, 3)
                q = r.query()
                self.assertEqual([fr["id"] for fr in q["items"]], [0x100, 0x101, 0x102])

            # 3. Truncated mid-payload on chunk 2 -> recovers chunks 0 and 1 cleanly.
            p_trunc = pathlib.Path(tmp) / "trunc.canlog"
            full_no_footer = p_unclean.read_bytes()
            p_trunc.write_bytes(full_no_footer[:-10])
            with CanLogReader(p_trunc) as r:
                self.assertFalse(r.clean_close)
                self.assertEqual(r.chunk_count, 2)
                q = r.query()
                self.assertEqual([fr["id"] for fr in q["items"]], [0x100, 0x101])

    def test_invalid_files_and_closed_reader_raise_can_log_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p_missing = pathlib.Path(tmp) / "nope.canlog"
            with self.assertRaises(CanLogError):
                CanLogReader(p_missing)

            p_small = pathlib.Path(tmp) / "small.canlog"
            p_small.write_bytes(b"VSLCAN01")
            with self.assertRaises(CanLogError):
                CanLogReader(p_small)

            p_magic = pathlib.Path(tmp) / "badmagic.canlog"
            p_magic.write_bytes(b"NOTVALID" + b"\x00" * 128)
            with self.assertRaises(CanLogError):
                CanLogReader(p_magic)

            p_ok = write_test_canlog(pathlib.Path(tmp) / "ok.canlog", ["CAN0"], [])
            r = CanLogReader(p_ok)
            r.close()
            with self.assertRaisesRegex(CanLogError, "closed"):
                r.summary()

    def test_python_s_stdlib_only_and_docstrings(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys; from vehicle_sil_control.can_log import CanLogReader, can_log_path_for; "
                "assert 'grpc' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        for fn in (
            can_log.can_log_path_for,
            can_log.current_path_identity,
            can_log.decode_j1939_id,
            can_log.diff_can_logs,
            can_log.normalize_can_filter_args,
            can_log.validate_can_log_metadata,
            can_log.verify_can_log_contract,
            can_log.open_and_verify_can_log,
        ):
            self.assertTrue(fn.__doc__, f"{fn.__name__} missing docstring")
            sig = inspect.signature(fn)
            self.assertIsNot(sig.return_annotation, inspect.Signature.empty)

        # Obsolete pure-Python binary parser symbols and dual-handle helpers are removed.
        for removed_name in (
            "CAN_LOG_MAGIC",
            "CAN_LOG_FOOTER_MAGIC",
            "CAN_LOG_CHUNK_MAGIC",
            "_FILE_HEADER_STRUCT",
            "_FILE_FOOTER_STRUCT",
            "_CHUNK_HEADER_STRUCT",
            "_DROP_ENTRY_STRUCT",
            "_FRAME_PREFIX_STRUCT",
            "_open_canlog_readonly",
            "_get_os_handle",
            "_fstat_identity",
            "_align8",
            "_parse_chunk_header",
            "ChunkMeta",
            "NetworkDropStats",
            "_CompiledFilter",
            "splitmix64",
            "id_bloom_bits",
            "pgn_bloom_bits",
            "_bloom_contains",
            "_sa_bitmap_contains",
            "_make_diff_frame_dict",
        ):
            self.assertFalse(hasattr(can_log, removed_name), f"obsolete symbol still present: {removed_name}")
        for removed_method in (
            "_ensure_native_reader",
            "_try_load_clean_footer",
            "_recover_chunks_forward",
            "_pread_bytes",
            "_read_chunk_payload",
            "_chunk_range_for_seq",
            "_retention_dict",
            "_compile_filter",
        ):
            self.assertFalse(
                hasattr(CanLogReader, removed_method),
                f"obsolete CanLogReader method still present: {removed_method}",
            )

    def test_challenger_regressions_b5_b8_od1_od4(self) -> None:
        # B8: case-insensitive .json suffix matching C++ can_log_path_for
        self.assertEqual(
            can_log_path_for("/tmp/UPPERCASE.timeline.JSON"),
            pathlib.Path("/tmp/UPPERCASE.timeline.canlog"),
        )
        self.assertEqual(
            can_log_path_for("mixed.Json"),
            pathlib.Path("mixed.canlog"),
        )

        with tempfile.TemporaryDirectory() as tmp:
            frames = [
                _RawFrame(at_ns=0, net_idx=0, can_id=0x100, data=b"\x01\x02"),
                _RawFrame(at_ns=40_000_000, net_idx=0, can_id=0x101, data=b"\x03\x04"),
                _RawFrame(at_ns=80_000_000, net_idx=0, can_id=0x102, data=b"\x05\x06"),
                _RawFrame(at_ns=100_000_000, net_idx=0, can_id=0x103, data=b"\x07\x08"),
            ]
            path = write_test_canlog(pathlib.Path(tmp) / "reg.canlog", ["CAN0"], [frames[:2], frames[2:]])
            with CanLogReader(path) as r:
                # OD4: retained_bytes includes CHUNK_HEADER_SIZE (192) per chunk + payload_size
                expected_payload = sum(16 + len(f.data) for f in frames)
                expected_retained = 2 * CHUNK_HEADER_SIZE + expected_payload
                self.assertEqual(r.summary()["retention"]["retained_bytes"], expected_retained)

                # OD1: cursor_seq is None whenever has_more is False or limit == 0
                q_all_fwd = r.query(direction="forward", limit=10)
                self.assertFalse(q_all_fwd["has_more"])
                self.assertIsNone(q_all_fwd["cursor_seq"])

                q_all_bwd = r.query(direction="backward", limit=10)
                self.assertFalse(q_all_bwd["has_more"])
                self.assertIsNone(q_all_bwd["cursor_seq"])

                for direction in ("forward", "backward"):
                    q_zero = r.query(direction=direction, limit=0)
                    self.assertEqual(q_zero["items"], [])
                    self.assertTrue(q_zero["has_more"])
                    self.assertIsNone(q_zero["cursor_seq"])

                # B5: half-open bucket bounds [b_from, b_to) with last bucket closed at range_to_ns
                bk = r.buckets(bucket_count=5, exact=True)
                bounds = [(b["from_ns"], b["to_ns"]) for b in bk["buckets"]]
                self.assertEqual(
                    bounds,
                    [
                        (0, 20_000_000),
                        (20_000_000, 40_000_000),
                        (40_000_000, 60_000_000),
                        (60_000_000, 80_000_000),
                        (80_000_000, 100_000_000),
                    ],
                )
                self.assertFalse(bk["approximate"])
                # 0 -> b0, 40ms -> b2, 80ms -> b4, 100ms -> b4
                self.assertEqual([b["count"] for b in bk["buckets"]], [1, 0, 1, 0, 2])

                # Default exact=False uses O(chunks) proportional distribution matching C++ run_buckets_engine()
                bk_approx = r.buckets(bucket_count=5)
                self.assertTrue(bk_approx["approximate"])
                self.assertTrue(bk_approx["complete"])
                self.assertEqual([(b["from_ns"], b["to_ns"]) for b in bk_approx["buckets"]], bounds)
                # Chunk 0 (0..40ms, 2 frames across b0..b2) -> [1, 1, 0]; Chunk 1 (80..100ms, 2 frames in b4) -> [2]
                self.assertEqual([b["count"] for b in bk_approx["buckets"]], [1, 1, 0, 0, 2])

                # B5: single-sided out-of-range bounds return empty buckets (no CanLogError)
                bk_after = r.buckets(from_ms=999_999.0, bucket_count=5)
                self.assertEqual(bk_after["buckets"], [])
                self.assertTrue(bk_after["complete"])

                bk_before = r.buckets(to_ms=-1.0, bucket_count=5)
                self.assertEqual(bk_before["buckets"], [])
                self.assertTrue(bk_before["complete"])

                # Explicit invalid from_ms > to_ms still raises CanLogError
                with self.assertRaises(CanLogError):
                    r.buckets(from_ms=50.0, to_ms=10.0, bucket_count=5)

    def test_pr590_parity_da_kind_contradictions_all_evicted_and_approximate_buckets(self) -> None:
        # Python ctypes marshalling for contradictory filters, approximate vs exact buckets, and type errors
        # (C++ engine bucket/eviction internals are exhaustively tested in tests/can_log/test_can_log_c_api.cpp).
        chunks = [
            [
                _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x18EF2110, extended=True, data=b"\x01"),
                _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x18EFFF10, extended=True, data=b"\x02"),
            ],
            [_RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x0CF00410, extended=True, data=b"\x03")],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = write_test_canlog(pathlib.Path(tmp) / "j1939_da.canlog", ["J1939"], chunks)
            with CanLogReader(p) as r:
                for kwargs in (
                    {"da": 0x10, "da_kind": "none"},
                    {"das": [0x10, 0x21], "da_kind": "global"},
                    {"da": 0xFF, "da_kind": "specific"},
                ):
                    res = r.query(scan_limit_chunks=1, **kwargs)
                    self.assertEqual((res["items"], res["scanned_chunks"], res["has_more"]), ([], 0, False), kwargs)
                self.assertEqual([fr["seq"] for fr in r.query(das=[0x21, 0xFF], da_kind="global")["items"]], [2])
                self.assertEqual([fr["seq"] for fr in r.query(das=[0x21, 0xFF], da_kind="specific")["items"]], [1])

            # Approximate buckets use headers only (tolerate interior payload corruption); exact=True validates CRC-32.
            p_corrupt = write_test_canlog(pathlib.Path(tmp) / "approx_header_only.canlog", ["CAN0"], chunks)
            raw = bytearray(p_corrupt.read_bytes())
            raw[264] ^= 0xFF
            p_corrupt.write_bytes(bytes(raw))
            with CanLogReader(p_corrupt) as r:
                b_approx = r.buckets(bucket_count=4)
                self.assertTrue(b_approx["approximate"] and b_approx["complete"])
                self.assertEqual(sum(x["count"] for x in b_approx["buckets"]), 3)
                with self.assertRaisesRegex(CanLogError, "CRC-32 mismatch"):
                    r.buckets(bucket_count=1, exact=True)
                with self.assertRaises(CanLogError):
                    r.buckets(bucket_count=4, exact="yes")  # type: ignore[arg-type]

    def test_latest_multi_chunk_order_overflow_and_timeline_fallback(self) -> None:
        from vehicle_sil_control.timeline import Timeline

        chunks = [
            [
                _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x180, data=b"\x10\x00"),
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01"),
                _RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x180, data=b"\x18\xF4"),
            ],
            [
                _RawFrame(at_ns=200_000_000, net_idx=1, can_id=0x100, data=b"\xAA\xBB"),
                _RawFrame(at_ns=2_499_900_000, net_idx=0, can_id=0x100, data=b"\xFF"),
                _RawFrame(at_ns=2_500_000_000, net_idx=0, can_id=0x777, extended=True, fd=True, data=b"\xBE\xEF"),
            ],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "run.timeline.json"
            p = write_test_canlog(pathlib.Path(tmp) / "run.timeline.canlog", ["CAN0", "CAN1"], chunks)
            with CanLogReader(p) as r:
                res = r.latest()
                self.assertEqual(res["overflow"], 0)
                self.assertEqual(res["retention"]["retained_frames"], 6)
                # First-seen (network, extended, id) order preserved across chunks, including stalled early 0x180
                keys = [(e["latest"]["network"], e["latest"]["extended"], e["latest"]["id"]) for e in res["entries"]]
                self.assertEqual(
                    keys,
                    [
                        ("CAN0", False, 0x180),
                        ("CAN0", False, 0x100),
                        ("CAN1", False, 0x100),
                        ("CAN0", True, 0x777),
                    ],
                )
                e180, e100, e100_b1, e777 = res["entries"]
                self.assertEqual(e180["latest"]["data"], "18F4")
                self.assertEqual(e180["prev_data"], "1000")
                self.assertEqual(e180["count"], 2)
                self.assertAlmostEqual(e180["last_interval_ms"], 49.0)
                self.assertAlmostEqual(e180["last_at_ms"], 50.0)

                self.assertEqual(e100["latest"]["data"], "FF")
                self.assertEqual(e100["prev_data"], "01")
                self.assertEqual(e100["count"], 2)
                self.assertAlmostEqual(e100["last_interval_ms"], 2489.9)

                self.assertEqual(e100_b1["prev_data"], None)
                self.assertEqual(e100_b1["count"], 1)
                self.assertIsNone(e100_b1["last_interval_ms"])

                self.assertEqual(e777["latest"]["data"], "BEEF")
                self.assertTrue(e777["latest"]["fd"])
                self.assertIsNotNone(e777["latest"]["j1939"])

                # max_keys caps distinct entries without evicting existing keys
                capped = r.latest(max_keys=2)
                self.assertEqual(len(capped["entries"]), 2)
                self.assertEqual(capped["overflow"], 2)
                self.assertEqual([e["latest"]["id"] for e in capped["entries"]], [0x180, 0x100])

                with self.assertRaises(CanLogError):
                    r.latest(max_keys=0)

            # Timeline.can_latest() uses sibling .canlog ONLY when "can_log" is declared in timeline.json;
            # without "can_log" it ignores any pre-existing sibling .canlog and uses inline can_frames.
            tl_doc_inline = {
                "vehicle_sil_timeline": 2,
                "vehicle_sil": "0.1.0",
                "file": "sim.yaml",
                "recorded_to_ms": 2500.0,
                "variables": [],
                "steps": [],
                "series": [],
                "lines": [],
                "findings": [],
                "limits": {"dropped": []},
                "can_frames": [
                    {"at_ms": 1.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 1, "data": "01"},
                    {"at_ms": 5.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 1, "data": "02"},
                ],
            }
            tl_path.write_text(json.dumps(tl_doc_inline), encoding="utf-8")
            with Timeline.load(tl_path) as tl_inline_with_stale:
                self.assertIsNone(tl_inline_with_stale.can_log_path)
                from_inline = tl_inline_with_stale.can_latest()
                self.assertEqual(len(from_inline["entries"]), 1)
                self.assertEqual(from_inline["entries"][0]["latest"]["data"], "02")
                self.assertEqual(from_inline["entries"][0]["prev_data"], "01")
                self.assertEqual(from_inline["entries"][0]["count"], 2)
                self.assertAlmostEqual(from_inline["entries"][0]["last_interval_ms"], 4.0)

            with CanLogReader(p) as r_meta:
                ret = r_meta.summary()["retention"]
                can_log_contract = {
                    "format": 1,
                    "max_bytes": ret["max_bytes"],
                    "total_frames": ret["total_frames"],
                    "retained_frames": ret["retained_frames"],
                    "dropped_frames": ret["dropped_frames"],
                    "untimed_dropped": ret["untimed_dropped"],
                    "oldest_seq": ret["oldest_seq"],
                    "latest_seq": ret["latest_seq"],
                    "oldest_ms": ret["oldest_ms"],
                    "latest_ms": ret["latest_ms"],
                    "bytes": r_meta.file_size,
                    "sha256": r_meta.file_sha256(),
                }
            tl_doc_sidecar = dict(tl_doc_inline, can_log=can_log_contract)
            tl_path.write_text(json.dumps(tl_doc_sidecar), encoding="utf-8")
            with Timeline.load(tl_path) as tl:
                self.assertEqual(tl.can_log_path, p)
                from_sidecar = tl.can_latest()
                self.assertEqual(len(from_sidecar["entries"]), 4)
            p.unlink()
            from vehicle_sil_control import TimelineError

            with Timeline.load(tl_path) as tl_missing:
                with self.assertRaisesRegex(TimelineError, "missing sibling CAN log sidecar"):
                    tl_missing.can_latest()

    def test_decode_j1939_id_and_canonical_filter_normalizer(self) -> None:
        # PDU2 (PF >= 240, including PS == 0xFF) has da=None and da_kind="none".
        eec1 = decode_j1939_id(0x0CF00400)
        self.assertEqual(eec1["pgn"], 0x0F004)
        self.assertEqual(eec1["pgn_hex"], "0xF004")
        self.assertEqual(eec1["sa"], 0x00)
        self.assertIsNone(eec1["da"])
        self.assertEqual(eec1["da_kind"], "none")

        pdu2_ff = decode_j1939_id(0x18FEFF05)
        self.assertEqual(pdu2_ff["pgn"], 0x0FEFF)
        self.assertIsNone(pdu2_ff["da"])
        self.assertEqual(pdu2_ff["da_kind"], "none")

        # PDU1 specific vs global.
        spec = decode_j1939_id(0x18EF2110)
        self.assertEqual((spec["pgn"], spec["da"], spec["sa"], spec["da_kind"]), (0xEF00, 0x21, 0x10, "specific"))
        glob = decode_j1939_id(0x18EFFF10)
        self.assertEqual((glob["pgn"], glob["da"], glob["sa"], glob["da_kind"]), (0xEF00, 0xFF, 0x10, "global"))

        # Single canonical normalizer validates plural/singular and respects custom error_cls.
        nf = normalize_can_filter_args(
            networks=["CAN_B", "CAN_A", "CAN_A"],
            can_ids=[0x200, 0x100, 0x100],
            pgn=0xF004,
            sa=0x00,
            from_ms=12.5,
            to_ms=25.0,
        )
        self.assertIsInstance(nf, NormalizedCanFilter)
        self.assertEqual(nf.networks, frozenset({"CAN_B", "CAN_A"}))
        self.assertEqual(nf.can_ids, frozenset({0x200, 0x100}))
        self.assertEqual(nf.pgns, frozenset({0xF004}))
        self.assertEqual(nf.sas, frozenset({0x00}))
        self.assertEqual(nf.from_ns, 12_500_000)
        self.assertEqual(nf.to_ns, 25_000_000)

        class _CustomErr(ValueError):
            pass

        with self.assertRaises(_CustomErr):
            normalize_can_filter_args(network="CAN_A", networks=["CAN_B"], error_cls=_CustomErr)
        with self.assertRaises(_CustomErr):
            normalize_can_filter_args(from_ms=1.0, from_ns=1000, error_cls=_CustomErr)
        # Contradictory da + da_kind marks filter impossible without raising; invalid da_kind raises error_cls.
        nf_imp = normalize_can_filter_args(da=0x21, da_kind="global", error_cls=_CustomErr)
        self.assertTrue(nf_imp.impossible)
        with self.assertRaises(_CustomErr):
            normalize_can_filter_args(da_kind="bogus", error_cls=_CustomErr)  # type: ignore[arg-type]
        with self.assertRaises(_CustomErr):
            normalize_can_filter_args(extended="yes", error_cls=_CustomErr)  # type: ignore[arg-type]

    def test_zero_dict_stats_and_diff_over_264_chunks_and_evicted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # 270 chunks (> 256 cap!) with mixed standard + J1939 PDU1/PDU2 frames.
            chunks_270: list[list[_RawFrame]] = []
            for c in range(270):
                t = (c + 1) * 1_000_000
                if c % 3 == 0:
                    fr = _RawFrame(at_ns=t, net_idx=0, can_id=0x0CF00400, extended=True, dlc=8, data=b"\x11" * 8)
                elif c % 3 == 1:
                    fr = _RawFrame(at_ns=t, net_idx=0, can_id=0x18EF2110, extended=True, dlc=8, data=b"\x22" * 8)
                else:
                    fr = _RawFrame(at_ns=t, net_idx=1, can_id=0x123, extended=False, dlc=4, data=b"\xAA\xBB\xCC\xDD")
                chunks_270.append([fr])

            p_270 = write_test_canlog(tmp_dir / "c270.canlog", ["J1939_CAN", "AUX_CAN"], chunks_270)
            with CanLogReader(p_270) as r:
                self.assertEqual(r.chunk_count, 270)
                st = r.stats()
                self.assertTrue(st["complete"])
                self.assertEqual(st["scanned_chunks"], 270)
                self.assertEqual(st["scanned_frames"], 270)
                self.assertEqual(st["by_network"], {"J1939_CAN": 180, "AUX_CAN": 90})
                self.assertEqual(st["by_id"]["total"], 3)
                self.assertEqual(len(st["by_id"]["items"]), 3)
                self.assertEqual(st["by_pgn"]["total"], 2)
                pgns = {x["pgn"]: x for x in st["by_pgn"]["items"]}
                self.assertEqual(pgns[0xF004]["count"], 90)
                self.assertEqual(pgns[0xF004]["sources"], ["0x00"])
                self.assertEqual(pgns[0xEF00]["count"], 90)
                self.assertEqual(pgns[0xEF00]["sources"], ["0x10"])

                # max_ids truncation
                st_trunc = r.stats(max_ids=1)
                self.assertEqual(len(st_trunc["by_id"]["items"]), 1)
                self.assertEqual(len(st_trunc["by_pgn"]["items"]), 1)
                self.assertEqual(st_trunc["by_id"]["total"], 3)
                self.assertEqual(st_trunc["by_pgn"]["total"], 2)
                self.assertTrue(st_trunc["by_id"]["truncated"])
                self.assertTrue(st_trunc["by_pgn"]["truncated"])

                # 270-chunk self-diff MUST return identical=True with 100% fast-skipped chunks!
                d_self = diff_can_logs(r, r)
                self.assertTrue(d_self["identical"])
                self.assertEqual(d_self["total_before"], 0)
                self.assertEqual(d_self["total_after"], 0)
                self.assertEqual(d_self["fast_skipped_chunks"], 270)
                self.assertEqual(d_self["scanned_chunks_before"], 0)
                self.assertEqual(d_self["scanned_chunks_after"], 0)
                self.assertFalse(d_self["requested_evicted_before"])
                self.assertFalse(d_self["requested_evicted_after"])

            # Reversed network table order with identical logical frames -> identical=True.
            chunks_rev = [
                [
                    _RawFrame(
                        at_ns=fr.at_ns,
                        net_idx=1 - fr.net_idx,
                        can_id=fr.can_id,
                        extended=fr.extended,
                        dlc=fr.dlc,
                        data=fr.data,
                    )
                    for fr in ch
                ]
                for ch in chunks_270[:12]
            ]
            p_fwd = write_test_canlog(tmp_dir / "fwd.canlog", ["J1939_CAN", "AUX_CAN"], chunks_270[:12])
            p_rev = write_test_canlog(tmp_dir / "rev.canlog", ["AUX_CAN", "J1939_CAN"], chunks_rev)
            with CanLogReader(p_fwd) as rf, CanLogReader(p_rev) as rr:
                d_rev = diff_can_logs(rf, rr)
                self.assertTrue(d_rev["identical"])
                self.assertEqual(d_rev["total_before"], 0)
                self.assertEqual(d_rev["total_after"], 0)

            # Diverging multi-chunk diff (tests suffix-min watermark flushing + max_diffs + time bounds).
            chunks_mod = [list(ch) for ch in chunks_270[:12]]
            chunks_mod[5] = [_RawFrame(at_ns=6_000_000, net_idx=1, can_id=0x123, dlc=4, data=b"\xDE\xAD\xBE\xEF")]
            chunks_mod[9] = [_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x0CF00400, extended=True, dlc=8, data=b"\x99" * 8)]
            p_mod = write_test_canlog(tmp_dir / "mod.canlog", ["J1939_CAN", "AUX_CAN"], chunks_mod)
            with CanLogReader(p_fwd) as rf, CanLogReader(p_mod) as rm:
                d_mod = diff_can_logs(rf, rm, max_diffs=1)
                self.assertFalse(d_mod["identical"])
                self.assertEqual(d_mod["total_before"], 2)
                self.assertEqual(d_mod["total_after"], 2)
                self.assertEqual(len(d_mod["only_before"]), 1)
                self.assertEqual(len(d_mod["only_after"]), 1)
                self.assertEqual(d_mod["only_before"][0]["at_ns"], 6_000_000)
                self.assertEqual(d_mod["only_after"][0]["data"], "DEADBEEF")
                self.assertGreaterEqual(d_mod["fast_skipped_chunks"], 10)

                d_win = diff_can_logs(rf, rm, from_ns=1_000_000, to_ns=5_000_000)
                self.assertTrue(d_win["identical"])
                self.assertEqual(d_win["total_before"], 0)
                self.assertEqual(d_win["total_after"], 0)

            # Evicted .canlog self-diff MUST force identical=False!
            p_ev = write_test_canlog(
                tmp_dir / "evicted.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=11,
                total_frames=11,
                net_drops=[(11, 10, 0, 1_000_000, 50_000_000)],
            )
            with CanLogReader(p_ev) as rev:
                d_ev = diff_can_logs(rev, rev)
                self.assertFalse(d_ev["identical"])
                self.assertTrue(d_ev["requested_evicted_before"])
                self.assertTrue(d_ev["requested_evicted_after"])
                self.assertEqual(d_ev["only_before"], [])
                self.assertEqual(d_ev["only_after"], [])

                # Restricting from_ns strictly past dropped_before_ns avoids evicted region -> identical=True.
                d_ev_after = diff_can_logs(rev, rev, from_ns=50_000_001)
                self.assertTrue(d_ev_after["identical"])
                self.assertFalse(d_ev_after["requested_evicted_before"])
                self.assertFalse(d_ev_after["requested_evicted_after"])

            # Unclean-close evicted .canlog with oldest_at_ns == 0 MUST force identical=False even with from_ns=0.
            p_ev_unclean = write_test_canlog(
                tmp_dir / "evicted_unclean.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=0, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=78,
                total_frames=80,
                write_footer=False,
            )
            with CanLogReader(p_ev_unclean) as rev_u:
                self.assertFalse(rev_u.clean_close)
                d_ev_u = diff_can_logs(rev_u, rev_u, from_ns=0, to_ns=100_000_000)
                self.assertFalse(d_ev_u["identical"])
                self.assertTrue(d_ev_u["requested_evicted_before"])
                self.assertTrue(d_ev_u["requested_evicted_after"])

    def test_in_process_c_abi_zero_subprocess_and_standalone_cli_parity(self) -> None:
        from unittest import mock

        from vehicle_sil_control import _native_can_log

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            chunks_a = [
                [
                    _RawFrame(at_ns=(c * 10 + i) * 1_000_000, net_idx=i & 1, can_id=0x0CF00400 if i & 1 == 0 else 0x123,
                              extended=(i & 1 == 0), dlc=4, data=bytes([c & 0xFF, i, 0xAA, 0xBB]))
                    for i in range(4)
                ]
                for c in range(8)
            ]
            chunks_b = [list(ch) for ch in chunks_a]
            chunks_b[3][2] = _RawFrame(at_ns=32_000_000, net_idx=0, can_id=0x0CF00400, extended=True, dlc=4, data=b"\xDE\xAD\xBE\xEF")
            pa = write_test_canlog(tmp_dir / "a.canlog", ["J1939_CAN", "AUX_CAN"], chunks_a)
            pb = write_test_canlog(tmp_dir / "b.canlog", ["J1939_CAN", "AUX_CAN"], chunks_b)

            with self.assertRaises(TypeError):
                CanLogReader(pa, launcher="unused")  # type: ignore[call-arg]

            with CanLogReader(pa) as ra, CanLogReader(pb) as rb:
                self.assertEqual(ra.summary()["retention"]["retained_frames"], 32)
                for bad_call in (
                    lambda: ra.buckets(use_cpp=True),  # type: ignore[call-arg]
                    lambda: ra.stats(use_cpp=True),  # type: ignore[call-arg]
                    lambda: diff_can_logs(ra, rb, use_cpp=True),  # type: ignore[call-arg]
                ):
                    with self.assertRaises(TypeError):
                        bad_call()

                # All C ABI read operations run in-process on the already-open handle (zero subprocesses, zero reopens).
                with (
                    mock.patch.object(subprocess, "Popen", side_effect=AssertionError("unexpected Popen")),
                    mock.patch.object(subprocess, "run", side_effect=AssertionError("unexpected subprocess.run")),
                    mock.patch.object(os, "open", side_effect=AssertionError("unexpected os.open")),
                    mock.patch.object(_native_can_log.NativeCanLogReader, "from_path", side_effect=AssertionError("unexpected from_path")),
                    mock.patch.object(_native_can_log.NativeCanLogReader, "from_os_handle", side_effect=AssertionError("unexpected from_os_handle")),
                ):
                    self.assertEqual(ra.summary()["retention"]["retained_frames"], 32)
                    self.assertEqual(sum(x["count"] for x in ra.buckets(bucket_count=4, exact=False)["buckets"]), 32)
                    self.assertEqual(sum(x["count"] for x in ra.buckets(bucket_count=4, exact=True, network="J1939_CAN")["buckets"]), 16)
                    self.assertEqual(ra.stats()["scanned_frames"], 32)
                    self.assertEqual(sum(ra.frame_counts_in_range(0, 100_000_000).values()), 32)
                    self.assertTrue(diff_can_logs(ra, ra)["identical"])
                    d_ab = diff_can_logs(ra, rb, max_diffs=5)
                    self.assertFalse(d_ab["identical"])
                    self.assertEqual((d_ab["total_before"], d_ab["total_after"]), (1, 1))

    def test_grpc_helpers_stdlib_only_converters(self) -> None:
        from types import SimpleNamespace
        from vehicle_sil_control import grpc_helpers

        class _FakeFilter:
            def __init__(self, **kw: Any) -> None:
                for k, v in kw.items():
                    setattr(self, k, v)

        class _FakePb:
            CanFilter = _FakeFilter

        flt = grpc_helpers.build_can_filter_proto(
            _FakePb,
            networks=("CAN_A",),
            can_ids=(0x100,),
            extended=True,
            rtr=False,
            fd=True,
            pgns=(0xF004,),
            sas=(0x00,),
            das=(0xFF,),
            da_kind="global",
            from_ns=1_000_000,
            to_ns=2_000_000,
        )
        self.assertEqual(flt.networks, ["CAN_A"])
        self.assertEqual(flt.can_ids, [0x100])
        self.assertTrue(flt.extended)
        self.assertFalse(flt.rtr)
        self.assertTrue(flt.fd)
        self.assertEqual(flt.da_kind, "global")
        self.assertEqual(flt.from_ns, 1_000_000)
        self.assertEqual(flt.to_ns, 2_000_000)

        class _FakeProto:
            def __init__(self, present: set[str], **kw: Any) -> None:
                self._present = present
                for k, v in kw.items():
                    setattr(self, k, v)

            def HasField(self, name: str) -> bool:
                return name in self._present

        ret_pb = _FakeProto(
            {"oldest_at_ns", "latest_at_ns"},
            available=True,
            recording=False,
            closed=True,
            clean_close=True,
            max_bytes=1024,
            retained_bytes=128,
            chunk_count=1,
            total_frames=2,
            retained_frames=2,
            dropped_frames=0,
            untimed_dropped=0,
            oldest_seq=1,
            latest_seq=2,
            oldest_at_ns=1_000_000,
            latest_at_ns=2_000_000,
        )
        ret = grpc_helpers.can_retention_from_proto(ret_pb)
        self.assertEqual(ret["total_frames"], 2)
        self.assertEqual(ret["oldest_at_ns"], 1_000_000)

        fr_pb = SimpleNamespace(
            seq=1,
            at_ns=1_000_000,
            net_idx=0,
            id=0x0CF00400,
            flags=1,  # extended
            dlc=8,
            data=b"\x01\x02\x03\x04\x05\x06\x07\x08",
        )
        q_pb = _FakeProto(
            {"retention", "cursor_seq"},
            retention=ret_pb,
            networks=["J1939_CAN"],
            items=[fr_pb],
            has_more=True,
            scan_limited=False,
            cursor_seq=1,
            scanned_chunks=1,
            skipped_chunks=0,
            total_chunks_in_range=1,
            requested_evicted=False,
        )
        q_dict = grpc_helpers.can_frames_from_proto(q_pb)
        self.assertEqual(q_dict["items"][0]["network"], "J1939_CAN")
        self.assertEqual(q_dict["items"][0]["j1939"]["pgn"], 0xF004)
        self.assertEqual(q_dict["cursor_seq"], 1)

    def test_public_file_identity_open_handle_lifetime_and_small_inplace_mutation(self) -> None:
        import threading
        from typing import Literal

        from vehicle_sil_control.can_log import CanFileIdentity, current_path_identity

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Directory is not a regular file: current_path_identity -> None, CanLogReader -> CanLogError.
            self.assertIsNone(current_path_identity(tmp_dir))
            with self.assertRaises(CanLogError):
                CanLogReader(tmp_dir)

            if hasattr(os, "mkfifo"):
                fifo_path = tmp_dir / "unwritten.fifo"
                os.mkfifo(fifo_path)
                self.assertIsNone(current_path_identity(fifo_path))
                with self.assertRaises(CanLogError):
                    CanLogReader(fifo_path)

            # 1. Atomic same-name replacement and unlink while open keep serving consistent V1 frames
            #    from the opened OS handle while reporting has_changed_on_disk() == True.
            p_target = write_test_canlog(
                tmp_dir / "target.canlog",
                ["CAN_A"],
                [
                    [_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x101, data=b"\x11\x22")],
                    [_RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x102, data=b"\x33\x44")],
                ],
            )
            p_staged = write_test_canlog(
                tmp_dir / "staged.canlog",
                ["CAN_B"],
                [[_RawFrame(at_ns=9_000_000, net_idx=0, can_id=0x7FF, data=b"\xFF")]],
            )
            with CanLogReader(p_target) as r1:
                self.assertTrue(r1.is_open)
                id_v1 = r1.open_file_identity
                self.assertIsInstance(id_v1, CanFileIdentity)
                assert id_v1 is not None
                self.assertEqual(len(id_v1), 4)
                self.assertEqual(r1.live_handle_identity(), id_v1)
                self.assertEqual(r1.current_path_identity(), id_v1)
                self.assertEqual(current_path_identity(p_target), id_v1)
                self.assertFalse(r1.has_changed_on_disk())

                _replace_file_while_open(p_staged, p_target)
                self.assertTrue(r1.has_changed_on_disk())
                self.assertEqual(r1.live_handle_identity(), id_v1)
                self.assertNotEqual(r1.current_path_identity(), id_v1)

                # Queries on r1 still see V1's exact chunks and frames from the open handle.
                self.assertEqual([it["id"] for it in r1.query()["items"]], [0x101, 0x102])
                self.assertEqual([e["latest"]["id"] for e in r1.latest()["entries"]], [0x101, 0x102])
                self.assertEqual(r1.stats()["total"], 2)

                _unlink_file_while_open(p_target)
                self.assertIsNone(r1.current_path_identity())
                self.assertTrue(r1.has_changed_on_disk())
                self.assertEqual([it["id"] for it in r1.query()["items"]], [0x101, 0x102])

            self.assertFalse(r1.is_open)
            self.assertIsNone(r1.open_file_identity)
            self.assertIsNone(r1.live_handle_identity())
            self.assertIsNone(r1.current_path_identity())
            self.assertTrue(r1.has_changed_on_disk())
            r1.close()  # idempotent

            # 2. Small (<1 KiB, well inside old 8 KiB BufferedReader) in-place overwrite & truncation
            #    are seen immediately by positional OS reads without serving stale userspace buffers.
            p_small_mut = write_test_canlog(
                tmp_dir / "small_mut.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x201, data=b"\xAA\xBB")]],
            )
            self.assertLess(p_small_mut.stat().st_size, 1024)
            with CanLogReader(p_small_mut) as r_mut:
                self.assertEqual([it["data"] for it in r_mut.query()["items"]], ["AABB"])
                # Same-size in-place overwrite on the same inode: unbuffered positional read sees
                # the new payload bytes immediately and raises CRC-32 mismatch regardless of mtime tick.
                write_test_canlog(
                    p_small_mut,
                    ["CAN0"],
                    [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x201, data=b"\xCC\xDD")]],
                )
                with self.assertRaisesRegex(CanLogError, "CRC-32 mismatch"):
                    r_mut.query()

                # Deterministic mtime advance (immune to coarse 4 ms / 15.6 ms OS timestamp ticks)
                # makes has_changed_on_disk() report True even when file size is unchanged.
                st_mut = p_small_mut.stat()
                os.utime(p_small_mut, ns=(st_mut.st_atime_ns, st_mut.st_mtime_ns + 20_000_000))
                self.assertTrue(r_mut.has_changed_on_disk())

                # Truncate in place to 16 bytes -> size change + immediate read error from pinned handle
                os.truncate(p_small_mut, 16)
                self.assertTrue(r_mut.has_changed_on_disk())
                with self.assertRaisesRegex(CanLogError, "failed to read CAN log chunk payload"):
                    r_mut.query()

            # 3. Concurrent multi-threaded positional reads on a single CanLogReader have no cursor race.
            p_conc = write_test_canlog(
                tmp_dir / "conc.canlog",
                ["CAN0"],
                [
                    [_RawFrame(at_ns=(i + 1) * 1_000_000, net_idx=0, can_id=0x300 + (i % 4), data=bytes([i & 0xFF]))]
                    for i in range(16)
                ],
            )
            errors: list[BaseException] = []
            with CanLogReader(p_conc) as r_conc:
                def worker(tid: int) -> None:
                    try:
                        for step in range(20):
                            direction: Literal["forward", "backward"] = "forward" if (step + tid) % 2 == 0 else "backward"
                            q = r_conc.query(direction=direction, limit=50)
                            if len(q["items"]) != 16:
                                raise AssertionError(f"unexpected item count {len(q['items'])}")
                            lat = r_conc.latest()
                            if len(lat["entries"]) != 4:
                                raise AssertionError(f"unexpected latest count {len(lat['entries'])}")
                    except BaseException as exc:  # pragma: no cover
                        errors.append(exc)

                threads = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=10.0)
            self.assertEqual(errors, [])

    def test_native_c_abi_latest_prev_dlc_untimed_cursor_paging_and_lazy_isolation(self) -> None:
        import subprocess
        import sys

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # 1. Verify latest_backend, RTR DLC-only prev_dlc, untimed preservation, and exact ns interval.
            p_edge = write_test_canlog(
                tmp_dir / "edge.canlog",
                ["CAN_A", "CAN_B"],
                [
                    [
                        # RTR DLC-only change: dlc 3 -> 7 with empty data
                        _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x210, rtr=True, dlc=3, data=b""),
                        _RawFrame(at_ns=6_000_000, net_idx=0, can_id=0x210, rtr=True, dlc=7, data=b""),
                        # Untimed (-1) interleaved between timed frames: last_interval_ms stays (25 - 10) = 15.0 ms!
                        _RawFrame(at_ns=-1, net_idx=1, can_id=0x310, dlc=1, data=b"\x01"),
                        _RawFrame(at_ns=10_000_000, net_idx=1, can_id=0x310, dlc=1, data=b"\x02"),
                        _RawFrame(at_ns=-1, net_idx=1, can_id=0x310, dlc=1, data=b"\x03"),
                        _RawFrame(at_ns=25_000_000, net_idx=1, can_id=0x310, dlc=1, data=b"\x04"),
                        _RawFrame(at_ns=-1, net_idx=1, can_id=0x310, dlc=2, data=b"\x05\x06"),
                        # Large timestamp precision: 10,000,000,000,000 ns -> +123,456 ns = 0.123456 ms exact
                        _RawFrame(at_ns=10_000_000_000_000, net_idx=0, can_id=0x410, dlc=1, data=b"\xAA"),
                        _RawFrame(at_ns=10_000_000_123_456, net_idx=0, can_id=0x410, dlc=1, data=b"\xBB"),
                    ]
                ],
                write_footer=False,  # raw negative at_ns via forward recovery
            )
            with CanLogReader(p_edge) as r_edge:
                self.assertEqual(r_edge.latest_backend, "native_c_abi")
                default_lat = r_edge.latest()
                for entry in default_lat["entries"]:
                    self.assertIn("prev_dlc", entry)
                without_dlc = r_edge.latest(include_prev_dlc=False)
                for entry in without_dlc["entries"]:
                    self.assertNotIn("prev_dlc", entry)
                e_rtr, e_untimed, e_prec = default_lat["entries"]
                self.assertEqual(e_rtr["prev_data"], "")
                self.assertEqual(e_rtr["prev_dlc"], 3)
                self.assertEqual(e_rtr["latest"]["dlc"], 7)
                self.assertEqual(e_rtr["count"], 2)
                self.assertEqual(e_rtr["last_interval_ms"], 5.0)

                self.assertEqual(e_untimed["count"], 5)
                self.assertEqual(e_untimed["prev_data"], "04")
                self.assertEqual(e_untimed["prev_dlc"], 1)
                self.assertEqual(e_untimed["last_at_ms"], 25.0)
                self.assertEqual(e_untimed["last_interval_ms"], 15.0)

                self.assertEqual(e_prec["last_interval_ms"], 123_456 / 1_000_000)

            # 2. Verify cursor-paged query_native() over the held C ABI handle matches query() across chunks.
            paged_chunks = [
                [
                    _RawFrame(
                        at_ns=(c * 10 + j + 1) * 1_000_000,
                        net_idx=(c + j) % 2,
                        can_id=(0x0CF00400 | (j & 3)) if j % 2 == 0 else (0x100 + j),
                        extended=(j % 2 == 0),
                        dlc=4,
                        data=bytes([c & 0xFF, j & 0xFF, 0xAA, 0x55]),
                    )
                    for j in range(10)
                ]
                for c in range(12)
            ]
            p_paged = write_test_canlog(tmp_dir / "paged.canlog", ["J1939_CAN", "BODY_CAN"], paged_chunks)
            with CanLogReader(p_paged) as r_paged:
                expected_all = r_paged.query(limit=500)["items"]
                self.assertEqual(len(expected_all), 120)

                collected_fwd: list[dict[str, Any]] = []
                cursor: int | None = None
                pages = 0
                while True:
                    page = r_paged.query_native(
                        direction="forward", after_seq=cursor, limit=17, scan_limit_chunks=2
                    )
                    pages += 1
                    collected_fwd.extend(page["items"])
                    if not page["has_more"]:
                        break
                    self.assertIsNotNone(page["cursor_seq"])
                    cursor = page["cursor_seq"]
                self.assertGreater(pages, 6)
                self.assertEqual(collected_fwd, expected_all)

                # Filtered backward cursor paging over J1939 PGN 0xF004
                expected_pgn = r_paged.query(pgn=0xF004, limit=500)["items"]
                collected_bwd: list[dict[str, Any]] = []
                bcursor: int | None = None
                while True:
                    page = r_paged.query_native(
                        pgn=0xF004,
                        direction="backward",
                        before_seq=bcursor,
                        limit=11,
                        scan_limit_chunks=2,
                    )
                    collected_bwd = page["items"] + collected_bwd
                    if not page["has_more"]:
                        break
                    self.assertIsNotNone(page["cursor_seq"])
                    bcursor = page["cursor_seq"]
                self.assertEqual(collected_bwd, expected_pgn)

            # 3. Subprocess python -S isolation test with VEHICLE_SIL_CAN_LOG_LIB pointing to a missing file:
            #    import, Timeline.load(), JSON-only Timeline queries, and inline Timeline.can_latest() succeed
            #    without loading ctypes or the native library; .canlog latest() fails explicitly with CanLogError.
            tl_inline = tmp_dir / "inline_only.timeline.json"
            tl_inline.write_text(
                json.dumps({
                    "vehicle_sil_timeline": 2,
                    "vehicle_sil": "0.9.0",
                    "file": "sim.yaml",
                    "recorded_to_ms": 50.0,
                    "variables": [{"name": "Engine.engine.speed", "type": "real"}],
                    "steps": [],
                    "series": [
                        {
                            "variable": "Engine.engine.speed",
                            "source": "sampled",
                            "points": [[0.0, 800.0], [20.0, 1200.0]],
                            "last_ms": 50.0,
                        }
                    ],
                    "lines": [],
                    "events": [{"at_ms": 10.0, "participant": "Engine", "level": "info", "message": "started"}],
                    "findings": [],
                    "limits": {"dropped": []},
                    "can_frames": [
                        {"at_ms": 5.0, "network": "CAN0", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "0102030405060708"},
                        {"at_ms": 25.0, "network": "CAN0", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "1112131415161718"},
                    ],
                }),
                encoding="utf-8",
            )
            tl_with_sidecar = tmp_dir / "with_sidecar.timeline.json"
            sc_canlog = tmp_dir / "with_sidecar.timeline.canlog"
            write_test_canlog(
                sc_canlog,
                ["CAN0"],
                [[_RawFrame(at_ns=5_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
            )
            with CanLogReader(sc_canlog) as r_sc:
                r_sc_ret = r_sc.summary()["retention"]
                sc_contract = {
                    "format": 1,
                    "max_bytes": r_sc_ret["max_bytes"],
                    "total_frames": r_sc_ret["total_frames"],
                    "retained_frames": r_sc_ret["retained_frames"],
                    "dropped_frames": r_sc_ret["dropped_frames"],
                    "untimed_dropped": r_sc_ret["untimed_dropped"],
                    "oldest_seq": r_sc_ret["oldest_seq"],
                    "latest_seq": r_sc_ret["latest_seq"],
                    "oldest_ms": r_sc_ret["oldest_ms"],
                    "latest_ms": r_sc_ret["latest_ms"],
                    "bytes": r_sc.file_size,
                    "sha256": r_sc.file_sha256(),
                }
            sc_doc = json.loads(tl_inline.read_text(encoding="utf-8"))
            sc_doc["can_log"] = sc_contract
            tl_with_sidecar.write_text(json.dumps(sc_doc), encoding="utf-8")

            tl_unrecorded = tmp_dir / "unrecorded.timeline.json"
            write_test_canlog(
                tmp_dir / "unrecorded.timeline.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=5_000_000, net_idx=0, can_id=0x777, data=b"\xDE\xAD")]],
            )
            unrec_doc = json.loads(tl_inline.read_text(encoding="utf-8"))
            unrec_doc.pop("can_frames", None)
            tl_unrecorded.write_text(json.dumps(unrec_doc), encoding="utf-8")

            repo_python = str(pathlib.Path(__file__).resolve().parents[2] / "python")
            sub_env = dict(os.environ, PYTHONPATH=repo_python, VEHICLE_SIL_CAN_LOG_LIB=str(tmp_dir / "missing_lib.so"))
            code = (
                "import pathlib, sys\n"
                "import vehicle_sil_control\n"
                "from vehicle_sil_control import Timeline, TimelineError\n"
                "from vehicle_sil_control.can_log import CanLogReader, CanLogError\n"
                "assert 'grpc' not in sys.modules\n"
                "assert 'ctypes' not in sys.modules\n"
                "assert 'vehicle_sil_control._native_can_log' not in sys.modules\n"
                "tl_in = Timeline.load(sys.argv[1])\n"
                "assert 'ctypes' not in sys.modules\n"
                "assert tl_in.value_at('Engine.engine.speed', 25.0) == 1200.0\n"
                "assert len(tl_in.stats()['items']) == 1\n"
                "assert len(tl_in.events()['items']) == 1\n"
                "assert len(tl_in.window(from_ms=0.0, to_ms=30.0, include_can=False)['series']) == 1\n"
                "lat1 = tl_in.can_latest()\n"
                "lat1['entries'][0]['latest']['j1939']['pgn'] = -999\n"
                "lat2 = tl_in.can_latest()\n"
                "assert lat2['entries'][0]['latest']['j1939']['pgn'] == 0xF004\n"
                "assert 'ctypes' not in sys.modules\n"
                "tl_un = Timeline.load(sys.argv[3])\n"
                "assert tl_un.can_log_path is None\n"
                "assert tl_un.can_frames()['items'] == []\n"
                "assert tl_un.can_latest()['entries'] == []\n"
                "assert tl_un.can_summary()['retention']['total_frames'] == 0\n"
                "assert tl_un.window(from_ms=0.0, to_ms=30.0, include_can=True)['can_frames']['items'] == []\n"
                "assert tl_un.summary()['can']['total'] == 0\n"
                "assert 'ctypes' not in sys.modules\n"
                "assert 'vehicle_sil_control._native_can_log' not in sys.modules\n"
                "tl_sc = Timeline.load(sys.argv[2])\n"
                "assert tl_sc.value_at('Engine.engine.speed', 25.0) == 1200.0\n"
                "assert len(tl_sc.window(from_ms=0.0, to_ms=30.0, include_can=False)['series']) == 1\n"
                "assert 'ctypes' not in sys.modules\n"
                "try:\n"
                "    CanLogReader(sys.argv[4])\n"
                "except CanLogError as exc:\n"
                "    msg = str(exc)\n"
                "    assert 'VEHICLE_SIL_CAN_LOG_LIB' in msg, msg\n"
                "    assert 'vehicle_sil_can_log_c' in msg, msg\n"
                "    assert 'cmake -S libs/can_log -B build/can-log-c' in msg, msg\n"
                "    assert 'tools archive' in msg, msg\n"
                "else:\n"
                "    raise AssertionError('expected CanLogError when native lib is missing')\n"
                "try:\n"
                "    tl_sc.can_latest()\n"
                "except TimelineError as exc:\n"
                "    msg = str(exc)\n"
                "    assert 'VEHICLE_SIL_CAN_LOG_LIB' in msg, msg\n"
                "    assert 'cmake -S libs/can_log -B build/can-log-c' in msg, msg\n"
                "    assert 'incomplete or corrupted CAN log sidecar' not in msg, msg\n"
                "else:\n"
                "    raise AssertionError('expected TimelineError when native lib is missing')\n"
                "try:\n"
                "    tl_sc.can_frames()\n"
                "except TimelineError as exc:\n"
                "    msg = str(exc)\n"
                "    assert 'VEHICLE_SIL_CAN_LOG_LIB' in msg, msg\n"
                "    assert 'vehicle_sil_can_log_c' in msg, msg\n"
                "    assert 'incomplete or corrupted CAN log sidecar' not in msg, msg\n"
                "else:\n"
                "    raise AssertionError('expected TimelineError from can_frames() when native lib is missing')\n"
                "tl_sc.close()\n"
            )
            proc = subprocess.run(
                [sys.executable, "-S", "-c", code, str(tl_inline), str(tl_with_sidecar), str(tl_unrecorded), str(sc_canlog)],
                env=sub_env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)

            # 4. 64-bit ctypes integer bounds (never silently wrap mod 2^64).
            with CanLogReader(p_paged) as r_bounds:
                all_entries = r_bounds.latest()["entries"]
                for huge_max in ((1 << 64), (1 << 64) + 1, (1 << 100)):
                    res_huge = r_bounds.latest(max_keys=huge_max)
                    self.assertEqual(res_huge["overflow"], 0)
                    self.assertEqual(len(res_huge["entries"]), len(all_entries))
                for bad_kw in (
                    {"after_seq": 1 << 64},
                    {"before_seq": (1 << 64) + 5},
                    {"from_ns": 1 << 63},
                    {"from_ns": -(1 << 63) - 1},
                    {"to_ns": 1 << 63},
                    {"to_ns": -(1 << 63) - 1},
                ):
                    with self.assertRaises(CanLogError, msg=f"expected CanLogError for {bad_kw}"):
                        r_bounds.query_native(**bad_kw)

            # 5. Concurrent summary()/latest()/query()/buckets()/stats()/diff_can_logs() racing with close()
            #    must never UAF, crash, or leak handles, and close() releases the OS handle immediately.
            import threading

            p_race = write_test_canlog(
                tmp_dir / "close_race.canlog",
                ["CAN_A", "CAN_B"],
                [
                    [
                        _RawFrame(
                            at_ns=(c * 16 + j + 1) * 1_000_000,
                            net_idx=j & 1,
                            can_id=0x100 + (j % 8),
                            dlc=8,
                            data=b"\x11\x22\x33\x44\x55\x66\x77\x88",
                        )
                        for j in range(16)
                    ]
                    for c in range(40)
                ],
            )
            for _round_idx in range(12):
                r_race = CanLogReader(p_race)
                self.assertTrue(r_race.native_library_path.is_file())
                barrier = threading.Barrier(7)
                unexpected: list[BaseException] = []

                def reader_worker(tid: int) -> None:
                    try:
                        barrier.wait(timeout=5.0)
                        for step in range(25):
                            try:
                                mode = (tid + step) % 6
                                if mode == 0:
                                    res = r_race.latest()
                                    if len(res["entries"]) != 8:
                                        raise AssertionError(f"bad latest count: {len(res['entries'])}")
                                elif mode == 1:
                                    q = r_race.query_native(limit=20, scan_limit_chunks=4)
                                    if len(q["items"]) != 20:
                                        raise AssertionError(f"bad query_native count: {len(q['items'])}")
                                elif mode == 2:
                                    qp = r_race.query(limit=20, scan_limit_chunks=4)
                                    if len(qp["items"]) != 20:
                                        raise AssertionError(f"bad query count: {len(qp['items'])}")
                                elif mode == 3:
                                    bk = r_race.buckets(bucket_count=8, exact=True)
                                    if sum(b["count"] for b in bk["buckets"]) != 640:
                                        raise AssertionError(f"bad bucket sum: {bk}")
                                elif mode == 4:
                                    st = r_race.stats()
                                    if st["scanned_frames"] != 640:
                                        raise AssertionError(f"bad stats frames: {st['scanned_frames']}")
                                else:
                                    df = diff_can_logs(r_race, r_race)
                                    if not df["identical"]:
                                        raise AssertionError(f"bad self-diff: {df}")
                            except CanLogError:
                                break
                    except BaseException as exc:  # pragma: no cover
                        unexpected.append(exc)

                def closer_worker() -> None:
                    try:
                        barrier.wait(timeout=5.0)
                        r_race.close()
                        r_race.close()
                    except BaseException as exc:  # pragma: no cover
                        unexpected.append(exc)

                workers = [threading.Thread(target=reader_worker, args=(i,)) for i in range(6)]
                workers.append(threading.Thread(target=closer_worker))
                for w in workers:
                    w.start()
                for w in workers:
                    w.join(timeout=10.0)
                self.assertEqual(unexpected, [])
                self.assertFalse(r_race.is_open)
                with self.assertRaises(CanLogError):
                    r_race.latest()
            # Deleting the file immediately after close() succeeds (including on Windows).
            p_race.unlink()
            self.assertFalse(p_race.exists())

            # 6. Missing-symbol shared library or ABI mismatch cleans up _dll_dir_handle and raises
            #    NativeCanLogUnavailableError (wrapped as CanLogError by CanLogReader).
            from unittest import mock
            from vehicle_sil_control import _native_can_log

            fake_dll_dir = mock.MagicMock()
            with (
                mock.patch.object(_native_can_log.ctypes, "CDLL", return_value=object()),
                mock.patch.object(_native_can_log.os, "add_dll_directory", return_value=fake_dll_dir, create=True),
                mock.patch.object(_native_can_log.os, "name", "nt"),
            ):
                with self.assertRaises(_native_can_log.NativeCanLogUnavailableError):
                    _native_can_log._LoadedNativeLib(tmp_dir / "fake.dll")
            fake_dll_dir.close.assert_called_once()

    def test_pinned_file_size_sha256_and_verify_can_log_contract(self) -> None:
        import hashlib
        from vehicle_sil_control.can_log import open_and_verify_can_log, verify_can_log_contract

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            p_a = tmp_dir / "pinned.canlog"
            write_test_canlog(
                p_a,
                ["CAN0"],
                [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x123, data=b"\x11\x22")]],
            )
            raw_a = p_a.read_bytes()
            sha_a = hashlib.sha256(raw_a).hexdigest()

            p_b_tmp = tmp_dir / "pinned.canlog.tmp"
            write_test_canlog(
                p_b_tmp,
                ["CAN0"],
                [[
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x456, data=b"\xAA\xBB\xCC"),
                    _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x457, data=b"\xDD\xEE"),
                ]],
            )
            raw_b = p_b_tmp.read_bytes()
            sha_b = hashlib.sha256(raw_b).hexdigest()
            self.assertNotEqual(sha_a, sha_b)

            # Open reader on A, then atomically replace on disk with B: pinned reader STILL reports A's bytes/sha256.
            with CanLogReader(p_a) as r_a:
                self.assertEqual(r_a.file_size, len(raw_a))
                self.assertEqual(r_a.file_sha256(), sha_a)
                _replace_file_while_open(p_b_tmp, p_a)
                self.assertTrue(r_a.has_changed_on_disk())
                self.assertEqual(r_a.file_size, len(raw_a))
                self.assertEqual(r_a.file_sha256(), sha_a)

                # Native C ABI file_size/file_sha256 parity on the current disk file (B).
                native_lib = os.environ.get("VEHICLE_SIL_CAN_LOG_LIB")
                if native_lib and pathlib.Path(native_lib).is_file():
                    from vehicle_sil_control._native_can_log import NativeCanLogReader

                    with NativeCanLogReader.from_path(p_a) as nr:
                        self.assertEqual(nr.file_size(), len(raw_b))
                        self.assertEqual(nr.file_sha256(), sha_b)

            # Unclean-close sidecar rejected by verify_can_log_contract
            p_unclean = tmp_dir / "unclean.canlog"
            write_test_canlog(
                p_unclean,
                ["CAN0"],
                [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                write_footer=False,
            )
            minimal_valid_contract = {
                "format": 1,
                "max_bytes": 67_108_864,
                "total_frames": 1,
                "retained_frames": 1,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 1,
                "oldest_ms": 1.0,
                "latest_ms": 1.0,
            }
            with self.assertRaisesRegex(CanLogError, "incomplete or corrupted CAN log sidecar"):
                open_and_verify_can_log(p_unclean, minimal_valid_contract)

            # Missing sidecar rejected with distinct message
            with self.assertRaisesRegex(CanLogError, "missing sibling CAN log sidecar"):
                open_and_verify_can_log(tmp_dir / "missing.canlog", minimal_valid_contract)

            # Mismatched bytes / sha256 / retention fields & malformed contracts rejected with CanLogError
            with CanLogReader(p_a) as r_b:
                ret_b = r_b.summary()["retention"]
                good_contract = {
                    "format": 1,
                    "max_bytes": ret_b["max_bytes"],
                    "total_frames": ret_b["total_frames"],
                    "retained_frames": ret_b["retained_frames"],
                    "dropped_frames": ret_b["dropped_frames"],
                    "untimed_dropped": ret_b["untimed_dropped"],
                    "oldest_seq": ret_b["oldest_seq"],
                    "latest_seq": ret_b["latest_seq"],
                    "oldest_ms": ret_b["oldest_ms"],
                    "latest_ms": ret_b["latest_ms"],
                    "bytes": len(raw_b),
                    "sha256": sha_b,
                }
                verify_can_log_contract(r_b, good_contract)
                # Empty / partial / wrong-typed contracts must raise CanLogError (never ValueError/TypeError or pass!)
                for bad_contract in (
                    {},
                    "not-a-dict",
                    {k: v for k, v in good_contract.items() if k != "format"},
                    {k: v for k, v in good_contract.items() if k != "oldest_ms"},
                    dict(good_contract, oldest_ms="corrupt-not-float"),
                    dict(good_contract, latest_ms=float("nan")),
                    dict(good_contract, oldest_ms=True),
                    dict(good_contract, format=True),
                    dict(good_contract, total_frames=False),
                    dict(good_contract, bytes=None),
                    dict(good_contract, sha256=None),
                ):
                    with self.assertRaises(CanLogError, msg=f"expected CanLogError for {bad_contract!r}"):
                        verify_can_log_contract(r_b, bad_contract)
                for bad_field, bad_val in (
                    ("bytes", len(raw_b) + 1),
                    ("sha256", "0" * 64),
                    ("total_frames", 999),
                    ("retained_frames", 1),
                    ("max_bytes", 12345),
                ):
                    bad = dict(good_contract)
                    bad[bad_field] = bad_val
                    with self.assertRaisesRegex(CanLogError, "mismatched CAN log sidecar"):
                        verify_can_log_contract(r_b, bad)

    def test_query_cpp_migration_parity_unbounded_zero_probe_and_j1939_bam(self) -> None:
        """Verify Python query() vs query_native() cap semantics, limit=0 probe, and 64-bit bounds."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            chunks_260 = [
                [
                    _RawFrame(
                        at_ns=(c * 10 + k + 1) * 1_000_000,
                        net_idx=0,
                        can_id=0x18EF7710 if (c == 258 and k == 0) else 0x18EF2110,
                        extended=True,
                        dlc=8,
                        data=bytes([c & 0xFF, k & 0xFF, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF]),
                    )
                    for k in range(10)
                ]
                for c in range(260)
            ]
            p_260 = write_test_canlog(tmp_dir / "chunks260.canlog", ["CAN0"], chunks_260)

            with CanLogReader(p_260) as r:
                # query() honors limit > 2000 & unbounded scan_limit_chunks; query_native() clamps to 2000 & 64/256.
                q_2100 = r.query(limit=2100)
                self.assertEqual((len(q_2100["items"]), q_2100["has_more"], q_2100["cursor_seq"]), (2100, True, 2100))
                qn_2100 = r.query_native(limit=2100, scan_limit_chunks=256)
                self.assertEqual((len(qn_2100["items"]), qn_2100["has_more"], qn_2100["cursor_seq"]), (2000, True, 2000))

                self.assertEqual([f["seq"] for f in r.query(da=0x77, scan_limit_chunks=None)["items"]], [2581])
                for sl_n, exp_chunks in ((None, 64), (0, 64), (300, 256)):
                    qn_far = r.query_native(da=0x77, scan_limit_chunks=sl_n)
                    self.assertEqual((qn_far["items"], qn_far["scan_limited"], qn_far["scanned_chunks"]), ([], True, exp_chunks))

                # limit=0 probe + exact parity between query() and query_native() in bounded mode.
                for fn in (r.query, r.query_native):
                    zf = fn(da=0x21, limit=0, scan_limit_chunks=64)
                    self.assertEqual((zf["items"], zf["has_more"], zf["scan_limited"], zf["cursor_seq"]), ([], True, False, None))
                for kw_p in (
                    {"limit": 100, "scan_limit_chunks": 64, "direction": "forward"},
                    {"limit": 100, "scan_limit_chunks": 64, "direction": "backward"},
                    {"da": 0x77, "limit": 10, "scan_limit_chunks": 64, "direction": "forward"},
                ):
                    self.assertEqual(r.query(**kw_p), r.query_native(**kw_p), kw_p)

                # 64-bit integer bounds enforced before ctypes marshalling.
                for bad_kw in ({"after_seq": 1 << 64}, {"before_seq": (1 << 64) + 1}, {"from_ns": 1 << 63}, {"to_ns": -(1 << 63) - 1}):
                    with self.assertRaises(CanLogError, msg=str(bad_kw)):
                        r.query(**bad_kw)

    def test_pr2_agg_diff_edge_cases_and_not_found_status(self) -> None:
        from vehicle_sil_control import _native_can_log

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Native C ABI status distinction (ERR_NOT_FOUND vs ERR_IO for directory).
            with self.assertRaises(_native_can_log.NativeCanLogCallError) as cm_nf:
                _native_can_log.NativeCanLogReader.from_path(tmp_dir / "missing.canlog")
            self.assertEqual(cm_nf.exception.status, _native_can_log.VSL_CAN_LOG_ERR_NOT_FOUND)
            with self.assertRaises(_native_can_log.NativeCanLogCallError) as cm_dir:
                _native_can_log.NativeCanLogReader.from_path(tmp_dir)
            self.assertEqual(cm_dir.exception.status, _native_can_log.VSL_CAN_LOG_ERR_IO)

            p_st = write_test_canlog(
                tmp_dir / "agg.canlog",
                ["CAN0"],
                [[
                    _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x0CF00401, extended=True, data=b"\x01"),
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x123, extended=False, data=b"\x03"),
                ]],
            )
            with CanLogReader(p_st) as r_st:
                for bad_bc in (0, 501, True):
                    with self.assertRaises(CanLogError):
                        r_st.buckets(bucket_count=bad_bc)  # type: ignore[arg-type]
                for bad_kw in ({"after_seq": 1 << 64}, {"from_ns": 1 << 63}):
                    with self.assertRaises(CanLogError):
                        r_st.buckets(**bad_kw)
                self.assertEqual(sum(r_st.frame_counts_in_range(0, 10_000_000).values()), 2)
                self.assertEqual(len(r_st.frame_counts_in_range(10_000_000, 5_000_000)), 0)
                with self.assertRaises(CanLogError):
                    diff_can_logs(r_st, r_st, from_ns=1 << 63)
                with self.assertRaises(CanLogError):
                    diff_can_logs(r_st, r_st, to_ns=-(1 << 63) - 1)

    def test_pr3_single_native_handle_ownership_and_missing_lib_ux(self) -> None:
        """PR 3 / #620: single C++ OS handle for verify+read, unlink-after-close, and missing-lib guidance."""
        import hashlib
        from unittest import mock

        from vehicle_sil_control import _native_can_log
        from vehicle_sil_control.can_log import open_and_verify_can_log

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            p_orig = write_test_canlog(
                tmp_dir / "single_handle.canlog",
                ["CAN0"],
                [
                    [_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x101, data=b"\x11\x22")],
                    [_RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x102, data=b"\x33\x44")],
                ],
            )
            raw_orig = p_orig.read_bytes()
            sha_orig = hashlib.sha256(raw_orig).hexdigest()
            contract = {
                "format": 1,
                "max_bytes": 67_108_864,
                "total_frames": 2,
                "retained_frames": 2,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 2,
                "oldest_ms": 1.0,
                "latest_ms": 2.0,
                "bytes": len(raw_orig),
                "sha256": sha_orig,
            }

            # 1. open_and_verify_can_log opens ONE C++ OS handle (from_path called once; zero os.open / from_os_handle),
            #    and every verification + query operation reuses that same single handle.
            orig_from_path = _native_can_log.NativeCanLogReader.from_path
            from_path_calls: list[str] = []

            def counting_from_path(path: os.PathLike[str] | str) -> _native_can_log.NativeCanLogReader:
                from_path_calls.append(str(path))
                return orig_from_path(path)

            with (
                mock.patch.object(os, "open", side_effect=AssertionError("unexpected Python os.open")),
                mock.patch.object(
                    _native_can_log.NativeCanLogReader,
                    "from_os_handle",
                    side_effect=AssertionError("unexpected dual-handle from_os_handle"),
                ),
                mock.patch.object(_native_can_log.NativeCanLogReader, "from_path", side_effect=counting_from_path),
            ):
                r = open_and_verify_can_log(p_orig, contract)
                self.assertEqual(len(from_path_calls), 1)
                self.assertTrue(r.native_library_path.is_file())
                self.assertFalse(hasattr(r, "_fp"))

                # Unlink/replace on disk while open: single held handle still serves original bytes/sha256/frames.
                p_other = write_test_canlog(
                    tmp_dir / "other.canlog",
                    ["CAN0"],
                    [[_RawFrame(at_ns=9_000_000, net_idx=0, can_id=0x777, data=b"\xFF")]],
                )
                _replace_file_while_open(p_other, p_orig)
                self.assertTrue(r.has_changed_on_disk())
                self.assertEqual(r.file_size, len(raw_orig))
                self.assertEqual(r.file_sha256(), sha_orig)
                self.assertEqual([it["id"] for it in r.query()["items"]], [0x101, 0x102])
                self.assertEqual(r.stats()["total"], 2)
                self.assertTrue(diff_can_logs(r, r)["identical"])
                self.assertEqual(len(from_path_calls), 1)
                r.close()

            # 2. Explicit CanLogReader recovers valid chunks from an incomplete (unclean-closed) file,
            #    then releasing the handle via close() allows immediate unlink.
            p_inc = write_test_canlog(
                tmp_dir / "incomplete.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=5_000_000, net_idx=0, can_id=0x222, data=b"\xAA\xBB")]],
                write_footer=False,
            )
            r_inc = CanLogReader(p_inc)
            self.assertFalse(r_inc.clean_close)
            self.assertEqual([it["id"] for it in r_inc.query()["items"]], [0x222])

            # Concurrent close() serialization: neither closer may return while an active native call holds the handle.
            import threading

            in_borrow = threading.Event()
            release_borrow = threading.Event()
            closers_done: list[int] = []
            errors: list[BaseException] = []

            def holder() -> None:
                try:
                    with r_inc._native._borrow_handle():
                        in_borrow.set()
                        release_borrow.wait(timeout=5.0)
                except BaseException as exc:  # pragma: no cover
                    errors.append(exc)

            def closer(cid: int) -> None:
                try:
                    r_inc.close()
                    closers_done.append(cid)
                except BaseException as exc:  # pragma: no cover
                    errors.append(exc)

            t_hold = threading.Thread(target=holder)
            t_hold.start()
            self.assertTrue(in_borrow.wait(timeout=5.0))
            t_c1 = threading.Thread(target=closer, args=(1,))
            t_c2 = threading.Thread(target=closer, args=(2,))
            t_c1.start()
            t_c2.start()
            # While holder still owns an active call, neither close() thread may finish early.
            t_c1.join(timeout=0.05)
            t_c2.join(timeout=0.05)
            self.assertEqual(closers_done, [])
            release_borrow.set()
            t_hold.join(timeout=5.0)
            t_c1.join(timeout=5.0)
            t_c2.join(timeout=5.0)
            self.assertEqual(errors, [])
            self.assertEqual(sorted(closers_done), [1, 2])
            self.assertFalse(r_inc.is_open)
            p_inc.unlink()
            self.assertFalse(p_inc.exists())

            # 3. Missing native library when VEHICLE_SIL_CAN_LOG_LIB is unset reports actionable build guidance.
            fake_pkg_file = tmp_dir / "empty_repo" / "python" / "vehicle_sil_control" / "_native_can_log.py"
            fake_pkg_file.parent.mkdir(parents=True)
            fake_pkg_file.write_text("", encoding="utf-8")
            with (
                mock.patch.dict(os.environ, {}, clear=False),
                mock.patch.object(_native_can_log, "__file__", str(fake_pkg_file)),
            ):
                os.environ.pop("VEHICLE_SIL_CAN_LOG_LIB", None)
                with self.assertRaises(_native_can_log.NativeCanLogUnavailableError) as cm_missing:
                    _native_can_log.resolve_native_lib_path()
                msg = str(cm_missing.exception)
                self.assertIn(_native_can_log.NATIVE_LIB_FILENAME, msg)
                self.assertIn("VEHICLE_SIL_CAN_LOG_LIB", msg)
                self.assertIn("build/can-log-c/", msg)
                self.assertIn("cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c", msg)
                self.assertIn("tools archive", msg)
                self.assertIn("Timeline", msg)

    def test_j1939_messages_and_detail_wave5_bam_rts_eviction_and_grpc_schema_parity(self) -> None:
        from vehicle_sil_control import grpc_helpers

        rts_payload = bytes(range(0x30, 0x30 + 20))
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # RTS/CTS + PDU2 single frame: verify Python ctypes marshalling, validation, and grpc_helpers schema parity
            # (deep multi-chunk BAM/RTS reassembly edge cases are tested in tests/can_log/test_j1939_messages.cpp).
            rts_frames = [
                _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x0CF00410, extended=True, dlc=8, data=b"\x02" * 8),
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x1CEC2010, extended=True, dlc=8,
                          data=bytes([0x10, 0x14, 0x00, 0x03, 0x03, 0x00, 0xEF, 0x00])),
                _RawFrame(at_ns=12_000_000, net_idx=0, can_id=0x1CEC1020, extended=True, dlc=8,
                          data=bytes([0x11, 0x03, 0x01, 0xFF, 0xFF, 0x00, 0xEF, 0x00])),
                _RawFrame(at_ns=15_000_000, net_idx=0, can_id=0x1CEB2010, extended=True, dlc=8,
                          data=bytes([0x01]) + rts_payload[0:7]),
                _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x1CEB2010, extended=True, dlc=8,
                          data=bytes([0x02]) + rts_payload[7:14]),
                _RawFrame(at_ns=30_000_000, net_idx=0, can_id=0x1CEB2010, extended=True, dlc=8,
                          data=bytes([0x03]) + rts_payload[14:20] + b"\xFF"),
                _RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x1CEC1020, extended=True, dlc=8,
                          data=bytes([0x13, 0x14, 0x00, 0x03, 0xFF, 0x00, 0xEF, 0x00])),
            ]
            p_rts = write_test_canlog(tmp_dir / "rts_cts.canlog", ["CAN0"], [rts_frames])
            with CanLogReader(p_rts) as r_rts:
                for bad_call in (
                    lambda: r_rts.j1939_messages(transports=["bogus"]),
                    lambda: r_rts.j1939_messages(statuses=["bogus"]),
                    lambda: r_rts.j1939_messages(da_kind="bogus"),
                    lambda: r_rts.j1939_message_detail(0),
                ):
                    with self.assertRaises(ValueError):
                        bad_call()
                probe = r_rts.j1939_messages(limit=0)
                self.assertEqual((probe["items"], probe["has_more"], probe["cursor_seq"]), ([], True, None))

                rts_res = r_rts.j1939_messages(transports=["rts_cts"])
                self.assertEqual(len(rts_res["items"]), 1)
                rm = r_rts.j1939_messages(network="CAN0", pgn_prefix="EF")["items"][0]
                self.assertEqual((rm["at_ns"], rm["ack_at_ns"], rm["data"]), (30_000_000, 50_000_000, rts_payload.hex().upper()))
                rts_det = r_rts.j1939_message_detail(rm["first_seq"])
                self.assertTrue(rts_det["found"])
                self.assertEqual([cf["role"] for cf in rts_det["frames"]], ["rts", "cts", "dt", "dt", "dt", "eom_ack"])

                class _FakeMsg:
                    def __init__(self, **kw: Any) -> None:
                        self.__dict__.update(kw)

                    def HasField(self, name: str) -> bool:
                        return getattr(self, name, None) is not None

                fake_ret = _FakeMsg(**rts_res["retention"])
                fake_item = _FakeMsg(
                    **{k: rm[k] for k in (
                        "first_seq", "last_seq", "at_ns", "started_at_ns", "ack_at_ns", "abort_reason",
                        "priority", "pgn", "pdu1", "sa", "da", "da_kind", "length", "expected_length",
                        "packets_expected", "packets_received", "frame_count", "retransmit_count",
                        "conflicting_packets",
                    )},
                    net_idx=0, transport=3, status=1, data=bytes.fromhex(rm["data"]),
                )
                fake_query_reply = _FakeMsg(
                    retention=fake_ret, items=[fake_item],
                    **{k: rts_res[k] for k in (
                        "networks", "has_more", "scan_limited", "cursor_at_ns", "cursor_seq",
                        "scanned_chunks", "skipped_chunks", "total_chunks_in_range",
                        "requested_evicted", "skipped_non_j1939_frames",
                    )},
                )
                self.assertEqual(grpc_helpers.can_j1939_messages_from_proto(fake_query_reply), rts_res)

                role_to_proto = {"rts": 3, "cts": 4, "dt": 5, "eom_ack": 6}
                fake_frames = [
                    _FakeMsg(
                        frame=_FakeMsg(
                            seq=cf["frame"]["seq"], at_ns=cf["frame"]["at_ns"], net_idx=0,
                            id=cf["frame"]["id"], flags=1, dlc=cf["frame"]["dlc"],
                            data=bytes.fromhex(cf["frame"]["data"]),
                        ),
                        role=role_to_proto[cf["role"]], tp_seq=cf["tp_seq"], retransmit=cf["retransmit"],
                        conflicting=cf["conflicting"], bad_packet=cf["bad_packet"], from_responder=cf["from_responder"],
                    )
                    for cf in rts_det["frames"]
                ]
                fake_detail_reply = _FakeMsg(
                    retention=fake_ret, networks=rts_det["networks"], found=True, evicted=False,
                    partial_frames_evicted=False, message=fake_item, frames=fake_frames,
                )
                self.assertEqual(grpc_helpers.can_j1939_message_detail_from_proto(fake_detail_reply), rts_det)

            # Evicted orphan transfer -> status == "evicted", empty data.
            ev_frames = [
                _RawFrame(at_ns=120_000_000, net_idx=0, can_id=0x1CEB2033, extended=True, dlc=8,
                          data=bytes([0x02]) + rts_payload[7:14]),
                _RawFrame(at_ns=130_000_000, net_idx=0, can_id=0x1CEC3320, extended=True, dlc=8,
                          data=bytes([0x13, 0x14, 0x00, 0x03, 0xFF, 0x00, 0xEF, 0x00])),
            ]
            p_ev = write_test_canlog(
                tmp_dir / "evicted_tp.canlog", ["CAN0"], [ev_frames],
                first_seq=51, total_frames=52, net_drops=[(52, 50, 0, 10_000_000, 120_000_000)], max_bytes=65536,
            )
            with CanLogReader(p_ev) as r_ev:
                ev_item = r_ev.j1939_messages()["items"][0]
                self.assertEqual((ev_item["status"], ev_item["data"], ev_item["length"]), ("evicted", "", 0))

    def test_prefix_nul_bytes_rejected_across_can_log_and_native(self) -> None:
        from vehicle_sil_control import grpc_helpers
        from vehicle_sil_control._native_can_log import NativeCanLogCallError
        from vehicle_sil_control.can_log import CanLogError, CanLogReader, normalize_can_filter_args

        nul_can_prefixes = ("\x00", "18F\x00XYZ", " \x00 ", "0x18F\x001")
        nul_pgn_prefixes = ("\x00", "F00\x00XYZ", " \x00 ", "0xF00\x001")

        for bad in nul_can_prefixes:
            with self.assertRaises(CanLogError, msg=f"normalize_can_filter_args({bad!r})"):
                normalize_can_filter_args(can_id_prefix=bad)
            with self.assertRaises(ValueError, msg=f"normalize_can_filter_args ValueError ({bad!r})"):
                normalize_can_filter_args(can_id_prefix=bad, error_cls=ValueError)

        class _FakeFilter:
            def __init__(self, **kw: Any) -> None:
                for k, v in kw.items():
                    setattr(self, k, v)

        class _FakePb:
            CanFilter = _FakeFilter

        for bad in nul_can_prefixes:
            with self.assertRaises(ValueError, msg=f"build_can_filter_proto({bad!r})"):
                grpc_helpers.build_can_filter_proto(_FakePb, can_id_prefix=bad)

        with tempfile.TemporaryDirectory() as tmp:
            canlog_path = write_test_canlog(
                pathlib.Path(tmp) / "nul_prefix.canlog",
                ["CAN0"],
                [[
                    _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\x01" * 8),
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x0CF00400, extended=True, dlc=8, data=b"\x02" * 8),
                    _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x123, extended=False, dlc=2, data=b"\x03\x04"),
                ]],
            )
            with CanLogReader(canlog_path) as r:
                # Normal valid prefix queries remain intact.
                for pfx in ("18F", " 18F ", "0x18F"):
                    self.assertEqual([it["id"] for it in r.query(can_id_prefix=pfx)["items"]], [0x18F00400])
                    self.assertEqual([it["id"] for it in r.query_native(can_id_prefix=pfx)["items"]], [0x18F00400])
                    self.assertEqual(sum(b["count"] for b in r.buckets(can_id_prefix=pfx, bucket_count=1)["buckets"]), 1)
                for empty_pfx in ("", "   ", None):
                    self.assertEqual(len(r.query(can_id_prefix=empty_pfx)["items"]), 3)
                self.assertEqual(r.query(can_id_prefix="18FXYZ")["items"], [])

                for pfx in ("F004", " F00 ", "0xF00"):
                    self.assertEqual([it["pgn"] for it in r.j1939_messages(pgn_prefix=pfx)["items"]], [0xF004, 0xF004])
                for empty_pfx in ("", "   ", None):
                    self.assertEqual(len(r.j1939_messages(pgn_prefix=empty_pfx)["items"]), 2)
                self.assertEqual(r.j1939_messages(pgn_prefix="F00XYZ")["items"], [])

                # Embedded/leading NUL bytes must be rejected rather than truncated by C const char*.
                for bad in nul_can_prefixes:
                    with self.assertRaises(CanLogError, msg=f"query({bad!r})"):
                        r.query(can_id_prefix=bad)
                    with self.assertRaises(CanLogError, msg=f"query_native({bad!r})"):
                        r.query_native(can_id_prefix=bad)
                    with self.assertRaises(CanLogError, msg=f"buckets({bad!r})"):
                        r.buckets(can_id_prefix=bad, bucket_count=1)
                    assert r._native is not None
                    with self.assertRaises(NativeCanLogCallError, msg=f"query_raw({bad!r})"):
                        r._native.query_raw(can_id_prefix=bad, allow_unbounded=True)
                    with self.assertRaises(NativeCanLogCallError, msg=f"buckets_raw({bad!r})"):
                        r._native.buckets_raw(can_id_prefix=bad, bucket_count=1, allow_unbounded=True)

                for bad in nul_pgn_prefixes:
                    with self.assertRaises(CanLogError, msg=f"j1939_messages({bad!r})"):
                        r.j1939_messages(pgn_prefix=bad)
                    assert r._native is not None
                    with self.assertRaises(NativeCanLogCallError, msg=f"j1939_messages_raw({bad!r})"):
                        r._native.j1939_messages_raw(pgn_prefix=bad, allow_unbounded=True)

    def test_prefix_match_shared_corpus_and_j1939_query_normalization(self) -> None:
        from vehicle_sil_control.can_log import (
            J1939_STATUSES,
            J1939_TRANSPORTS,
            match_can_id_prefix,
            match_j1939_pgn_prefix,
            normalize_can_j1939_query_args,
        )

        corpus_path = pathlib.Path(__file__).resolve().parents[1] / "can_log" / "corpus_prefix_match.json"
        corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
        self.assertGreater(len(corpus["raw_can_id_cases"]), 0)
        self.assertGreater(len(corpus["j1939_pgn_cases"]), 0)

        for case in corpus["raw_can_id_cases"]:
            with self.subTest(case=case["id"]):
                self.assertEqual(
                    match_can_id_prefix(case["can_id"], case["extended"], case["query"]),
                    case["expect"],
                )

        for case in corpus["j1939_pgn_cases"]:
            with self.subTest(case=case["id"]):
                self.assertEqual(
                    match_j1939_pgn_prefix(case["pgn"], case["query"]),
                    case["expect"],
                )

        self.assertEqual(J1939_TRANSPORTS, ("single", "bam", "rts_cts"))
        self.assertEqual(len(J1939_STATUSES), 11)

        q = normalize_can_j1939_query_args(
            network="CAN0",
            pgn_prefix=" 0xF00 ",
            transport="BAM",
            transports=["single", "bam"],
            status="Complete",
            statuses=["timed_out", "complete"],
            limit=2500,
            scan_limit_chunks=0,
            before_seq=0,
        )
        self.assertEqual(q.pgn_prefix, "0xF00")
        self.assertEqual(q.transports, ("bam", "single"))
        self.assertEqual(q.transport_codes, (1, 0))
        self.assertEqual(q.statuses, ("complete", "timed_out"))
        self.assertEqual(q.status_codes, (0, 5))
        self.assertEqual(q.limit, 2500)
        self.assertEqual(q.scan_limit_chunks, 0)
        self.assertEqual(q.before_seq, 0)

        # Strict REST-style bounds parameterized through the same helper.
        for bad_kwargs in (
            {"limit": 2001, "max_limit": 2000},
            {"scan_limit_chunks": 0, "min_scan_limit_chunks": 1, "max_scan_limit_chunks": 256},
            {"scan_limit_chunks": 257, "min_scan_limit_chunks": 1, "max_scan_limit_chunks": 256},
            {"before_seq": 0, "min_before_seq": 1},
            {"after_seq": 1 << 63, "max_seq": (1 << 63) - 1},
            {"before_at_ns": (1 << 62) + 1, "min_ts_ns": -(1 << 62), "max_ts_ns": 1 << 62},
            {"pgn_prefix": "A" * 65, "pgn_prefix_max_len": 64, "pgn_prefix_printable_only": True},
            {"pgn_prefix": "F0\n04", "pgn_prefix_max_len": 64, "pgn_prefix_printable_only": True},
        ):
            with self.assertRaises(CanLogError, msg=repr(bad_kwargs)):
                normalize_can_j1939_query_args(**bad_kwargs)

    def test_diff_can_logs_time_range_validation_and_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Two differing logs with frames at t = 1ms (equal), 2ms (differing), 3ms (differing), 4ms (equal).
            frames_a = [
                [
                    _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\xAA\xBB"),
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x101, data=b"\x01\x02"),
                ],
                [
                    _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x102, data=b"\x03\x04"),
                    _RawFrame(at_ns=4_000_000, net_idx=0, can_id=0x103, data=b"\xCC\xDD"),
                ],
            ]
            frames_b = [
                [
                    _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\xAA\xBB"),
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x101, data=b"\xFF\xFE"),
                ],
                [
                    _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x102, data=b"\xDE\xAD"),
                    _RawFrame(at_ns=4_000_000, net_idx=0, can_id=0x103, data=b"\xCC\xDD"),
                ],
            ]
            pa = write_test_canlog(tmp_dir / "a.canlog", ["CAN0"], frames_a)
            pb = write_test_canlog(tmp_dir / "b.canlog", ["CAN0"], frames_b)
            p_empty_a = write_test_canlog(tmp_dir / "empty_a.canlog", ["CAN0"], [])
            p_empty_b = write_test_canlog(tmp_dir / "empty_b.canlog", ["CAN0"], [])
            p_ev = write_test_canlog(
                tmp_dir / "evicted.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=5_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=6,
                total_frames=6,
                net_drops=[(6, 5, 0, 1_000_000, 5_000_000)],
            )

            with (
                CanLogReader(pa) as ra,
                CanLogReader(pb) as rb,
                CanLogReader(p_empty_a) as rea,
                CanLogReader(p_empty_b) as reb,
                CanLogReader(p_ev) as rev,
            ):
                # 1. Reversed ranges explicitly rejected with exact CanLogError message.
                for lo, hi in ((1, 0), (-1, -2), (0, -1), (2_000_000, 1_999_999)):
                    with self.assertRaises(CanLogError) as cm:
                        diff_can_logs(ra, rb, from_ns=lo, to_ns=hi)
                    self.assertEqual(str(cm.exception), f"from_ns ({lo}) must be <= to_ns ({hi})")

                # Reversed range rejected on empty logs as well.
                with self.assertRaises(CanLogError) as cm_emp:
                    diff_can_logs(rea, reb, from_ns=1, to_ns=0)
                self.assertEqual(str(cm_emp.exception), "from_ns (1) must be <= to_ns (0)")

                # 2. from_ns == to_ns with equal frames at that timestamp -> identical=True.
                d_eq_pt = diff_can_logs(ra, rb, from_ns=1_000_000, to_ns=1_000_000)
                self.assertTrue(d_eq_pt["identical"])
                self.assertEqual((d_eq_pt["total_before"], d_eq_pt["total_after"], d_eq_pt["total"]), (0, 0, 0))

                # 3. from_ns == to_ns with differing frames at that timestamp -> mismatch detected.
                d_diff_pt = diff_can_logs(ra, rb, from_ns=2_000_000, to_ns=2_000_000)
                self.assertFalse(d_diff_pt["identical"])
                self.assertEqual((d_diff_pt["total_before"], d_diff_pt["total_after"], d_diff_pt["total"]), (1, 1, 2))
                self.assertEqual(d_diff_pt["only_before"][0]["at_ns"], 2_000_000)
                self.assertEqual(d_diff_pt["only_after"][0]["data"], "FFFE")

                # 4. from_ns == to_ns with no frames at that timestamp -> identical=True.
                d_no_pt = diff_can_logs(ra, rb, from_ns=1_500_000, to_ns=1_500_000)
                self.assertTrue(d_no_pt["identical"])
                self.assertEqual((d_no_pt["total_before"], d_no_pt["total_after"], d_no_pt["total"]), (0, 0, 0))

                # 5. Single-sided ranges (from_ns only, to_ns only).
                d_from_only_diff = diff_can_logs(ra, rb, from_ns=3_000_000)
                self.assertFalse(d_from_only_diff["identical"])
                self.assertEqual((d_from_only_diff["total_before"], d_from_only_diff["total_after"], d_from_only_diff["total"]), (1, 1, 2))
                self.assertTrue(diff_can_logs(ra, rb, from_ns=4_000_000)["identical"])

                d_to_only_diff = diff_can_logs(ra, rb, to_ns=2_000_000)
                self.assertFalse(d_to_only_diff["identical"])
                self.assertEqual((d_to_only_diff["total_before"], d_to_only_diff["total_after"], d_to_only_diff["total"]), (1, 1, 2))
                self.assertTrue(diff_can_logs(ra, rb, to_ns=1_000_000)["identical"])

                # 6. Valid empty range (0 matching frames) and empty logs compared against each other.
                d_empty_win = diff_can_logs(ra, rb, from_ns=10_000_000, to_ns=20_000_000)
                self.assertTrue(d_empty_win["identical"])
                self.assertEqual((d_empty_win["total_before"], d_empty_win["total_after"], d_empty_win["total"]), (0, 0, 0))
                for kw in ({}, {"from_ns": 0, "to_ns": 0}, {"from_ns": 0, "to_ns": 10_000_000}, {"from_ns": 0}, {"to_ns": 0}):
                    d_emp = diff_can_logs(rea, reb, **kw)
                    self.assertTrue(d_emp["identical"], msg=repr(kw))
                    self.assertEqual(d_emp["total"], 0)

                # 7. Full mismatch detection + counts + max_diffs truncation preserved.
                d_all = diff_can_logs(ra, rb)
                self.assertFalse(d_all["identical"])
                self.assertEqual((d_all["total_before"], d_all["total_after"], d_all["total"]), (2, 2, 4))
                self.assertFalse(d_all["truncated"])
                self.assertFalse(d_all["requested_evicted_before"])
                self.assertFalse(d_all["requested_evicted_after"])

                d_trunc = diff_can_logs(ra, rb, max_diffs=1)
                self.assertFalse(d_trunc["identical"])
                self.assertEqual((d_trunc["total_before"], d_trunc["total_after"], d_trunc["total"]), (2, 2, 4))
                self.assertEqual((len(d_trunc["only_before"]), len(d_trunc["only_after"])), (1, 1))
                self.assertEqual(d_trunc["limit"], 1)
                self.assertTrue(d_trunc["truncated"])

                # 8. Eviction flags preserved across valid bounds (and reversed range still rejected).
                d_ev_hit = diff_can_logs(rev, rev, from_ns=1_000_000, to_ns=5_000_000)
                self.assertFalse(d_ev_hit["identical"])
                self.assertTrue(d_ev_hit["requested_evicted_before"])
                self.assertTrue(d_ev_hit["requested_evicted_after"])
                d_ev_miss = diff_can_logs(rev, rev, from_ns=5_000_001, to_ns=6_000_000)
                self.assertTrue(d_ev_miss["identical"])
                self.assertFalse(d_ev_miss["requested_evicted_before"])
                self.assertFalse(d_ev_miss["requested_evicted_after"])


if __name__ == "__main__":
    unittest.main()
