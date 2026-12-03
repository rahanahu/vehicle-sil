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

from vehicle_sil_control import can_log  # noqa: E402
from vehicle_sil_control.can_log import (  # noqa: E402
    CAN_LOG_CHUNK_MAGIC,
    CAN_LOG_FOOTER_MAGIC,
    CAN_LOG_FORMAT_VERSION,
    CAN_LOG_MAGIC,
    CHUNK_FLAG_HAS_EXT,
    CHUNK_FLAG_HAS_FD,
    CHUNK_FLAG_HAS_HIGH_NET_IDX,
    CHUNK_FLAG_HAS_RTR,
    CHUNK_FLAG_HAS_STD,
    CHUNK_HEADER_SIZE,
    CODEC_NONE,
    FILE_FLAG_LITTLE_ENDIAN,
    FILE_HEADER_SIZE,
    FOOTER_FLAG_CLEAN_CLOSE,
    FRAME_FLAG_EXTENDED,
    FRAME_FLAG_FD,
    FRAME_FLAG_RTR,
    CanLogError,
    CanLogReader,
    can_log_path_for,
    id_bloom_bits,
    pgn_bloom_bits,
    splitmix64,
)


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

        for fn in (can_log.splitmix64, can_log.id_bloom_bits, can_log.pgn_bloom_bits, can_log.can_log_path_for):
            self.assertTrue(fn.__doc__, f"{fn.__name__} missing docstring")
            sig = inspect.signature(fn)
            self.assertIsNot(sig.return_annotation, inspect.Signature.empty)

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
        # 1. Contradictory das + da_kind short-circuits with 0 scanned chunks (matching C++ CompiledFilter).
        chunks = [
            [
                _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x18EF2110, extended=True, data=b"\x01"),  # PDU1 specific
                _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x18EFFF10, extended=True, data=b"\x02"),  # PDU1 global
                _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x0CF00410, extended=True, data=b"\x03"),  # PDU2 none
            ],
            [
                _RawFrame(at_ns=4_000_000, net_idx=0, can_id=0x18EF3310, extended=True, data=b"\x04"),
            ],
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
                    self.assertEqual(res["items"], [], kwargs)
                    self.assertEqual(res["scanned_chunks"], 0, kwargs)
                    self.assertEqual(res["skipped_chunks"], 0, kwargs)
                    self.assertFalse(res["scan_limited"], kwargs)
                    self.assertFalse(res["has_more"], kwargs)
                    self.assertIsNone(res["cursor_seq"], kwargs)

                # Non-contradictory combinations still match accurately.
                res_glob = r.query(das=[0x21, 0xFF], da_kind="global")
                self.assertEqual([fr["seq"] for fr in res_glob["items"]], [2])
                res_spec = r.query(das=[0x21, 0xFF], da_kind="specific")
                self.assertEqual([fr["seq"] for fr in res_spec["items"]], [1])

            # 2. All-evicted (dropped_frames > 0, retained_frames == 0): requested_evicted parity with C++.
            p_all_evicted = write_test_canlog(
                pathlib.Path(tmp) / "all_evicted.canlog",
                ["CAN0"],
                [],
                total_frames=120,
                net_drops=[(120, 120, 0, 1_000_000, -1)],
            )
            with CanLogReader(p_all_evicted) as r:
                s = r.summary()
                self.assertEqual(s["retention"]["dropped_frames"], 120)
                self.assertEqual(s["retention"]["retained_frames"], 0)
                self.assertEqual(s["retention"]["oldest_seq"], 0)

                self.assertTrue(r.query(after_seq=0)["requested_evicted"])
                self.assertTrue(r.query(after_seq=1)["requested_evicted"])
                self.assertTrue(r.query(after_seq=119)["requested_evicted"])
                self.assertTrue(r.query(before_seq=50, direction="backward")["requested_evicted"])
                self.assertTrue(r.query(from_ms=0.0)["requested_evicted"])
                # Unbounded, tailing at/past total_frames, UINT64_MAX, empty/inverted seq ranges, and impossible filters -> False.
                self.assertFalse(r.query()["requested_evicted"])
                self.assertFalse(r.query(after_seq=120)["requested_evicted"])
                self.assertFalse(r.query(after_seq=(1 << 64) - 1)["requested_evicted"])
                self.assertFalse(r.query(before_seq=1, direction="backward")["requested_evicted"])
                self.assertFalse(r.query(after_seq=50, before_seq=10)["requested_evicted"])
                self.assertFalse(r.query(da=0x10, da_kind="none", from_ms=0.0)["requested_evicted"])
                self.assertFalse(r.query(network="NO_SUCH_NET", after_seq=0)["requested_evicted"])

                b_ev = r.buckets(bucket_count=10)
                self.assertEqual(b_ev["buckets"], [])
                self.assertFalse(b_ev["approximate"])
                self.assertTrue(b_ev["complete"])

            # 3. O(chunks) header-only approximate buckets() never reads interior payloads; exact=True always does.
            multi_bucket_chunks = [
                [_RawFrame(at_ns=i * 1_000_000, net_idx=0, can_id=0x100, data=b"\xAA" * 8) for i in range(10)],
                [_RawFrame(at_ns=(10 + i) * 1_000_000, net_idx=0, can_id=0x100, data=b"\xBB" * 8) for i in range(10)],
            ]
            p_corrupt_payload = write_test_canlog(
                pathlib.Path(tmp) / "approx_header_only.canlog", ["CAN0"], multi_bucket_chunks
            )
            raw = bytearray(p_corrupt_payload.read_bytes())
            # Flip a byte inside chunk 0's payload (header 64 + net table 8 + chunk hdr 192 = 264).
            raw[264] ^= 0xFF
            p_corrupt_payload.write_bytes(bytes(raw))
            with CanLogReader(p_corrupt_payload) as r:
                # Default exact=False over full range uses headers only -> succeeds without triggering CRC-32 error.
                b_approx = r.buckets(bucket_count=10)
                self.assertTrue(b_approx["approximate"])
                self.assertTrue(b_approx["complete"])
                self.assertEqual(sum(x["count"] for x in b_approx["buckets"]), 20)
                # exact=True ALWAYS reads chunk payloads (even when bucket_count=1 so every chunk fits in 1 bucket).
                for bc in (1, 10):
                    with self.assertRaisesRegex(CanLogError, "CRC-32 mismatch"):
                        r.buckets(bucket_count=bc, exact=True)
                # Invalid exact type rejected.
                with self.assertRaises(CanLogError):
                    r.buckets(bucket_count=10, exact="yes")  # type: ignore[arg-type]

            # 4. B1 + OCD-1: exact=True & after_seq honor scan_limit_chunks even when chunks fit in 1 bucket;
            #    default scan_limit_chunks caps at 256; sub-window approximate buckets clip straddling boundary chunks.
            ten_chunks = [
                [_RawFrame(at_ns=(c * 10 + i) * 1_000_000, net_idx=0, can_id=0x100, data=b"\x01") for i in range(10)]
                for c in range(10)
            ]
            p_ten = write_test_canlog(pathlib.Path(tmp) / "ten_chunks.canlog", ["CAN0"], ten_chunks)
            with CanLogReader(p_ten) as r:
                b_lim = r.buckets(bucket_count=10, exact=True, scan_limit_chunks=2)
                self.assertFalse(b_lim["approximate"])
                self.assertFalse(b_lim["complete"])
                self.assertEqual(b_lim["cursor_seq"], 20)
                self.assertEqual(sum(x["count"] for x in b_lim["buckets"]), 20)

                b_after = r.buckets(bucket_count=10, after_seq=0, scan_limit_chunks=2)
                self.assertFalse(b_after["approximate"])
                self.assertFalse(b_after["complete"])
                self.assertEqual(b_after["cursor_seq"], 20)

                # Sub-window [5 ms, 24 ms] straddles chunk 0 [0..9ms] and chunk 2 [20..29ms] with chunk 1 interior:
                # exact count in [5..24 ms] = 20 frames (seq 6..25), zero out-of-window frames or seqs!
                b_sub = r.buckets(from_ms=5.0, to_ms=24.0, bucket_count=5)
                self.assertTrue(b_sub["approximate"])
                self.assertTrue(b_sub["complete"])
                self.assertEqual(sum(x["count"] for x in b_sub["buckets"]), 20)
                non_empty = [x for x in b_sub["buckets"] if x["count"] > 0]
                self.assertEqual(min(x["first_seq"] for x in non_empty), 6)
                self.assertEqual(max(x["last_seq"] for x in non_empty), 25)

            # Default scan_limit_chunks cap (256) matches C++ on >256 chunks.
            c260 = [
                [_RawFrame(at_ns=c * 1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]
                for c in range(260)
            ]
            p_260 = write_test_canlog(pathlib.Path(tmp) / "c260.canlog", ["CAN0"], c260)
            with CanLogReader(p_260) as r:
                b_260 = r.buckets(bucket_count=10, exact=True)
                self.assertFalse(b_260["complete"])
                self.assertEqual(b_260["cursor_seq"], 256)
                self.assertEqual(sum(x["count"] for x in b_260["buckets"]), 256)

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

            # Timeline.can_latest() uses sibling .canlog when present, and falls back to inline when absent
            tl_doc = {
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
            tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")
            with Timeline.load(tl_path) as tl:
                from_sidecar = tl.can_latest()
                self.assertEqual(len(from_sidecar["entries"]), 4)
            p.unlink()
            with Timeline.load(tl_path) as tl_inline:
                from_inline = tl_inline.can_latest()
                self.assertEqual(len(from_inline["entries"]), 1)
                self.assertEqual(from_inline["entries"][0]["latest"]["data"], "02")
                self.assertEqual(from_inline["entries"][0]["prev_data"], "01")
                self.assertEqual(from_inline["entries"][0]["count"], 2)
                self.assertAlmostEqual(from_inline["entries"][0]["last_interval_ms"], 4.0)


if __name__ == "__main__":
    unittest.main()
