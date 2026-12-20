# SPDX-License-Identifier: MIT
"""Unit and regression tests for vehicle_sil_control.can_export and timeline export CLI."""
from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest
from typing import Any
from unittest import mock

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_CONTROL_SERVER_TESTS = _REPO_ROOT / "tests" / "control_server"
_EXAMPLE_TSV = _REPO_ROOT / "examples" / "can_export" / "export_tsv.py"
for _p in (str(_PYTHON_DIR), str(_CONTROL_SERVER_TESTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from test_can_log_unit import _RawFrame, write_test_canlog  # noqa: E402
from vehicle_sil_control import Timeline  # noqa: E402
from vehicle_sil_control.can_export import (  # noqa: E402
    AscWriter,
    CanExportError,
    CanExportFormatError,
    CanFrame,
    ExportContext,
    WriterSummary,
    _default_posix_file_mode,
    _normalize_path_for_compare,
    _paths_refer_to_same_file,
    export_can_log,
    iter_can_frames,
)
from vehicle_sil_control.can_log import (  # noqa: E402
    CanLogError,
    CanLogReader,
    _reader_evicted_in_range,
    assess_can_log_scope_loss,
)


def _minimal_timeline(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "vehicle_sil_timeline": 2,
        "vehicle_sil": "0.9.0",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenario.yaml",
            "name": "basic",
            "status": "passed",
            "over_at_ms": 100,
            "end_ms": None,
        },
        "recorded_to_ms": 100,
        "variables": [],
        "steps": [],
        "series": [],
        "lines": [],
        "findings": [],
        "limits": {
            "points_per_series": 100000,
            "points_total": 1000000,
            "dropped": [],
        },
    }
    base.update(overrides)
    return base


def _can_log_contract_for(canlog_path: pathlib.Path) -> dict[str, Any]:
    raw = canlog_path.read_bytes()
    with CanLogReader(canlog_path) as r:
        ret = r.summary()["retention"]
    return {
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
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
    }


def _run_python_s(*args: str, real: bool = False) -> subprocess.CompletedProcess[str]:
    """`python -S <args>`; `-m vehicle_sil_control ...` runs in-process unless `real` (stdlib-only is proven by the real runs)."""
    if args[:2] == ("-m", "vehicle_sil_control") and not real:
        import contextlib

        from vehicle_sil_control.__main__ import main

        out_buf, err_buf = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            try:
                rc = main(list(args[2:]))
            except SystemExit as exc:
                rc = exc.code if isinstance(exc.code, int) else 1
        return subprocess.CompletedProcess(
            args=["python", *args], returncode=rc, stdout=out_buf.getvalue(), stderr=err_buf.getvalue()
        )
    env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
    return subprocess.run(
        [sys.executable, "-S", *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )


class CanExportContractAndStreamingTest(unittest.TestCase):
    """Tests for CanFrame contract, 3-axis report, empty-page continuation, and multi-bus edge cases."""

    def test_canframe_fields_and_report_excludes_disallowed_keys(self) -> None:
        field_names = tuple(f.name for f in dataclasses.fields(CanFrame))
        self.assertEqual(
            field_names,
            ("seq", "at_ns", "network", "net_index", "can_id", "extended", "rtr", "fd", "dlc", "data"),
        )
        for forbidden in ("j1939", "id_hex", "at_ms"):
            self.assertNotIn(forbidden, field_names)

        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "simple.canlog"
            out = pathlib.Path(tmp) / "simple.asc"
            write_test_canlog(
                p,
                ["CAN0"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01\x02")]],
            )
            rep = export_can_log(p, AscWriter(), out)
            d = rep.to_dict()
            self.assertEqual(set(d.keys()), {"format", "source_path", "output_path", "execution", "source_gaps", "conversion"})
            self.assertNotIn("lossless", d)
            self.assertEqual(
                set(d["execution"].keys()),
                {"complete", "matched_frames", "written_frames", "skipped_frames", "first_seq", "last_seq", "first_at_ns", "last_at_ns"},
            )
            for forbidden_scan in ("pages_fetched", "empty_pages_continued", "scanned_chunks", "skipped_chunks"):
                self.assertNotIn(forbidden_scan, d["execution"])
                self.assertNotIn(forbidden_scan, d)
            self.assertEqual(
                set(d["source_gaps"].keys()),
                {
                    "may_have_gaps",
                    "clean_close",
                    "requested_evicted",
                    "matching_networks_have_untimed_drops",
                    "matching_networks_untimed_dropped",
                    "recording_dropped_frames",
                    "recording_untimed_dropped",
                    "affected_networks",
                },
            )
            self.assertNotIn("requested_untimed_dropped", d["source_gaps"])
            self.assertEqual(
                set(d["conversion"].keys()),
                {
                    "has_value_or_frame_loss",
                    "value_losses",
                    "skipped_frames",
                    "skipped_reasons",
                    "omitted_source_fields",
                    "assumed_target_defaults",
                    "format_metadata",
                },
            )
            self.assertTrue(d["execution"]["complete"])
            self.assertFalse(d["source_gaps"]["may_have_gaps"])
            self.assertFalse(d["conversion"]["has_value_or_frame_loss"])
            self.assertEqual(d["conversion"]["omitted_source_fields"], ["seq", "network_name_per_frame"])
            self.assertEqual(d["conversion"]["assumed_target_defaults"], ["header_epoch_date", "direction_rx"])
            self.assertEqual(d["conversion"]["format_metadata"], {"channel_map": {"1": "CAN0"}})

    def test_empty_scan_limited_pages_continue_without_loss(self) -> None:
        # Chunks 0..9 contain J1939 PDU1 frames with DA=0x11; chunks 10..11 contain DA=0x33.
        # Because DA has no chunk Bloom filter, scan_limit_chunks=2 forces multiple empty pages
        # (items=[], has_more=True) before returning the 12 matching DA=0x33 frames in order.
        chunks: list[list[_RawFrame]] = []
        for c in range(10):
            chunks.append([
                _RawFrame(
                    at_ns=(c * 10 + k + 1) * 1_000_000,
                    net_idx=0,
                    can_id=0x18EF1101,  # PF=0xEF, DA=0x11, SA=0x01
                    extended=True,
                    data=bytes([c, k, 0, 0, 0, 0, 0, 0]),
                )
                for k in range(5)
            ])
        for c in range(2):
            chunks.append([
                _RawFrame(
                    at_ns=(200 + c * 10 + k) * 1_000_000,
                    net_idx=0,
                    can_id=0x18EF3301,  # PF=0xEF, DA=0x33, SA=0x01
                    extended=True,
                    data=bytes([0x33, c * 6 + k, 0, 0, 0, 0, 0, 0]),
                )
                for k in range(6)
            ])

        with tempfile.TemporaryDirectory() as tmp:
            canlog_path = pathlib.Path(tmp) / "empty_pages.canlog"
            out_asc = pathlib.Path(tmp) / "da33.asc"
            write_test_canlog(canlog_path, ["J1939_CAN"], chunks)

            # Confirm directly that a single scan_limit_chunks=2 query returns an empty page with has_more=True.
            with CanLogReader(canlog_path) as r:
                first_page = r.query(network="J1939_CAN", da=0x33, limit=10, scan_limit_chunks=2)
                self.assertEqual(first_page["items"], [])
                self.assertTrue(first_page["has_more"])
                self.assertTrue(first_page["scan_limited"])

                frames = list(iter_can_frames(r, network="J1939_CAN", da=0x33, page_size=4, scan_limit_chunks=2))
                self.assertEqual(len(frames), 12)
                self.assertEqual([f.data[1] for f in frames], list(range(12)))
                self.assertEqual([f.seq for f in frames], list(range(51, 63)))

            rep = export_can_log(
                canlog_path,
                AscWriter(),
                out_asc,
                network="J1939_CAN",
                da=0x33,
                page_size=4,
                scan_limit_chunks=2,
            )
            self.assertTrue(rep.execution.complete)
            self.assertEqual(rep.execution.matched_frames, 12)
            self.assertEqual(rep.execution.written_frames, 12)
            self.assertEqual(rep.execution.skipped_frames, 0)
            self.assertEqual(rep.execution.first_seq, 51)
            self.assertEqual(rep.execution.last_seq, 62)

    def test_multibus_same_timestamp_std_ext_rtr_fd_and_sub_us_across_pages(self) -> None:
        # Same timestamp 10ms on SAME bus (std 0x100 then ext 0x100) + same timestamp across 3 buses
        # + RTR + CAN FD 0B/16B/64B + sub-us timestamp + classic DLC/len mismatch across multiple chunks/pages.
        chunks = [
            [
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, extended=False, data=b"\xAA\xBB"),
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, extended=True, data=b"\xCC\xDD"),
                _RawFrame(at_ns=10_000_000, net_idx=1, can_id=0x200, extended=False, data=b"\x01"),
                _RawFrame(at_ns=10_000_000, net_idx=2, can_id=0x0CF00400, extended=True, data=b"\x10" * 8),
            ],
            [
                _RawFrame(at_ns=15_000_500, net_idx=0, can_id=0x101, rtr=True, dlc=4, data=b""),
                _RawFrame(at_ns=20_000_000, net_idx=1, can_id=0x300, fd=True, dlc=0, data=b""),
                _RawFrame(at_ns=25_000_000, net_idx=1, can_id=0x301, fd=True, dlc=10, data=bytes(range(16))),
                _RawFrame(at_ns=30_000_000, net_idx=2, can_id=0x18FF1000, extended=True, fd=True, dlc=15, data=bytes(range(64))),
            ],
            [
                # Classic DLC mismatch (dlc=8, data=2 bytes)
                _RawFrame(at_ns=35_000_000, net_idx=0, can_id=0x102, dlc=8, data=b"\xDE\xAD"),
            ],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "edge.canlog"
            out = pathlib.Path(tmp) / "edge.asc"
            write_test_canlog(p, ["Powertrain", "Chassis", "J1939_CAN"], chunks)

            # Force unaligned page_size=3 crossing all 3 chunks
            rep = export_can_log(p, AscWriter(), out, page_size=3)
            self.assertTrue(rep.execution.complete)
            self.assertEqual(rep.execution.matched_frames, 9)
            self.assertEqual(rep.execution.written_frames, 9)
            self.assertEqual(rep.execution.skipped_frames, 0)
            self.assertEqual(rep.execution.first_seq, 1)
            self.assertEqual(rep.execution.last_seq, 9)
            self.assertEqual(rep.execution.first_at_ns, 10_000_000)
            self.assertEqual(rep.execution.last_at_ns, 35_000_000)

            # Check Axis 3 separation: actual value losses vs assumed target defaults
            self.assertTrue(rep.conversion.has_value_or_frame_loss)
            self.assertEqual(
                rep.conversion.value_losses,
                {"timestamp_sub_us_rounded": 1, "classic_dlc_len_mismatch": 1},
            )
            self.assertEqual(rep.conversion.skipped_frames, 0)
            self.assertEqual(rep.conversion.skipped_reasons, {})
            self.assertEqual(rep.conversion.omitted_source_fields, ("seq", "network_name_per_frame"))
            self.assertEqual(
                rep.conversion.assumed_target_defaults,
                ("header_epoch_date", "direction_rx", "can_fd_brs_esi_zero"),
            )
            self.assertEqual(
                rep.conversion.format_metadata["channel_map"],
                {"1": "Powertrain", "2": "Chassis", "3": "J1939_CAN"},
            )

            asc_lines = out.read_text(encoding="utf-8").splitlines()
            frame_lines = [ln for ln in asc_lines if ln.startswith("   0.")]
            self.assertEqual(len(frame_lines), 9)
            # Frame 0: std 0x100 on ch 1; Frame 1: ext 0x100x on ch 1 (same timestamp!)
            self.assertIn(" 1  100 ", frame_lines[0])
            self.assertIn(" 1  100x ", frame_lines[1])
            self.assertIn(" 2  200 ", frame_lines[2])
            self.assertIn(" 3  CF00400x ", frame_lines[3])
            # Frame 4: RTR with rounded sub-us timestamp 15.000500ms -> 0.015001s
            self.assertTrue(frame_lines[4].startswith("   0.015001 1  101"))
            self.assertIn(" Rx   r 4", frame_lines[4])
            # Frames 5..7: CANFD
            self.assertIn("CANFD   2 Rx", frame_lines[5])
            self.assertIn("CANFD   2 Rx", frame_lines[6])
            self.assertIn("CANFD   3 Rx", frame_lines[7])

    def test_asc_unsupported_frame_error_and_skip(self) -> None:
        # Negative timestamp or FD+RTR cannot be represented in ASC
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "bad_frame.canlog"
            out = pathlib.Path(tmp) / "out.asc"
            write_test_canlog(
                p,
                ["CAN0"],
                [[
                    _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01"),
                    _RawFrame(at_ns=2_000_000, net_idx=0, can_id=0x101, fd=True, rtr=True, dlc=0, data=b""),
                    _RawFrame(at_ns=3_000_000, net_idx=0, can_id=0x102, data=b"\x02"),
                ]],
            )
            out.write_text("KEEP_SENTINEL\n", encoding="utf-8")
            with self.assertRaises(CanExportFormatError):
                export_can_log(p, AscWriter(on_unsupported="error"), out)
            self.assertEqual(out.read_text(encoding="utf-8"), "KEEP_SENTINEL\n")
            self.assertEqual(list(pathlib.Path(tmp).glob(".vsl-export.*")), [])

            rep = export_can_log(p, AscWriter(on_unsupported="skip"), out)
            self.assertTrue(rep.execution.complete)
            self.assertEqual(rep.execution.matched_frames, 3)
            self.assertEqual(rep.execution.written_frames, 2)
            self.assertEqual(rep.execution.skipped_frames, 1)
            self.assertTrue(rep.conversion.has_value_or_frame_loss)
            self.assertEqual(rep.conversion.value_losses, {})
            self.assertEqual(rep.conversion.skipped_reasons, {"can_fd_rtr_invalid": 1})

    def test_writer_accounting_mismatch_fails_atomically(self) -> None:
        class BadWriter:
            mode = "text"

            def begin(self, ctx: ExportContext, stream: Any) -> None:
                stream.write("partial\n")

            def write_frame(self, frame: CanFrame) -> None:
                pass

            def finish(self) -> WriterSummary:
                return WriterSummary(format_name="bad", written_frames=0, skipped_frames=0)

        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "one.canlog"
            out = pathlib.Path(tmp) / "target.txt"
            write_test_canlog(p, ["CAN0"], [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]])
            out.write_text("ORIGINAL\n", encoding="utf-8")
            with self.assertRaisesRegex(CanExportError, "accounting mismatch"):
                export_can_log(p, BadWriter(), out)  # type: ignore[arg-type]
            self.assertEqual(out.read_text(encoding="utf-8"), "ORIGINAL\n")
            self.assertEqual(list(pathlib.Path(tmp).glob(".vsl-export.*")), [])

    def test_writer_bare_str_fields_rejected_and_duplicate_networks_use_first_index(self) -> None:
        class BareStrWriter:
            mode = "text"

            def __init__(self, *, bad_field: str) -> None:
                self._bad = bad_field

            def begin(self, ctx: ExportContext, stream: Any) -> None:
                pass

            def write_frame(self, frame: CanFrame) -> None:
                pass

            def finish(self) -> WriterSummary:
                if self._bad == "omitted":
                    return WriterSummary(
                        format_name="bad",
                        written_frames=1,
                        omitted_source_fields="seq",  # type: ignore[arg-type]
                    )
                return WriterSummary(
                    format_name="bad",
                    written_frames=1,
                    assumed_target_defaults="direction_rx",  # type: ignore[arg-type]
                )

        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "dup_nets.canlog"
            write_test_canlog(
                p,
                ["CAN0", "CAN0"],
                [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
            )
            out = pathlib.Path(tmp) / "target.asc"
            out.write_text("KEEP\n", encoding="utf-8")
            for bad_field in ("omitted", "defaults"):
                with self.assertRaisesRegex(CanExportError, "must be a sequence of strings"):
                    export_can_log(p, BareStrWriter(bad_field=bad_field), out)  # type: ignore[arg-type]
                self.assertEqual(out.read_text(encoding="utf-8"), "KEEP\n")

            # Duplicate network table entries map to canonical first index 0 -> ASC channel 1
            with CanLogReader(p) as r:
                frames = list(iter_can_frames(r))
                self.assertEqual(len(frames), 1)
                self.assertEqual(frames[0].net_index, 0)
            export_can_log(p, AscWriter(), out)
            frame_lines = [ln for ln in out.read_text(encoding="utf-8").splitlines() if ln.startswith("   0.")]
            self.assertEqual(len(frame_lines), 1)
            self.assertIn(" 1  100 ", frame_lines[0])

    def test_asc_sanitizes_newlines_in_network_names(self) -> None:
        injected_name = "BUS\n0.000001 1 777 Rx d 1 FF\r\n//"
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "evil_net.canlog"
            out = pathlib.Path(tmp) / "evil_net.asc"
            write_test_canlog(
                p,
                [injected_name],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=5,
                total_frames=5,
                net_drops=[(5, 4, 0, 0, 10_000_000)],
                max_bytes=1024,
            )
            rep = export_can_log(p, AscWriter(), out)
            self.assertEqual(rep.execution.written_frames, 1)
            self.assertEqual(rep.conversion.format_metadata["channel_map"]["1"], injected_name)
            lines = out.read_text(encoding="utf-8").splitlines()
            # Every line before Begin Triggerblock must be a valid header or // comment (zero injected frames!)
            trig_idx = next(i for i, ln in enumerate(lines) if ln.startswith("Begin Triggerblock"))
            for hdr_ln in lines[:trig_idx]:
                self.assertNotIn("777 Rx d 1 FF", hdr_ln.removeprefix("// ")) if not hdr_ln.startswith("// ") else None
                self.assertTrue(
                    hdr_ln.startswith(("date ", "base ", "internal ", "// ")),
                    f"unexpected non-comment header line: {hdr_ln!r}",
                )
            body_lines = lines[trig_idx + 1 : -1]
            self.assertEqual(len(body_lines), 1)
            self.assertIn(" 1  100 ", body_lines[0])


class ScopeLossAndCompatibilityTest(unittest.TestCase):
    """Tests for shared scope-loss assessment, CAN0 boundary, untimed drops, Query & Diff preservation."""

    def test_can0_boundary_omitted_from_clean_range_and_query_diff_unchanged(self) -> None:
        # Reproduce exact evict.canlog boundary geometry:
        # - Global oldest_seq=1918, oldest_at_ns=4790ms, dropped_frames=1917, clean_close=True
        # - CAN0: dropped_frames=480, dropped_from_ns=0, dropped_before_ns=4800ms
        # - CAN1: dropped_frames=479, dropped_from_ns=0, dropped_before_ns=4790ms
        # - CAN2: dropped_frames=0 (never dropped), untimed_dropped=3
        chunks = [
            [
                _RawFrame(at_ns=4_790_000_000, net_idx=1, can_id=0x201, data=b"\x01"),
                _RawFrame(at_ns=4_800_000_000, net_idx=0, can_id=0x200, data=b"\x02"),
                _RawFrame(at_ns=5_000_000_000, net_idx=0, can_id=0x200, data=b"\x03"),
                _RawFrame(at_ns=5_500_000_000, net_idx=2, can_id=0x202, data=b"\x04"),
            ]
        ]
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "evict_boundary.canlog"
            write_test_canlog(
                p,
                ["CAN0", "CAN1", "CAN2"],
                chunks,
                first_seq=1918,
                total_frames=1921,
                net_drops=[
                    (482, 480, 0, 0, 4_800_000_000),  # CAN0
                    (480, 479, 0, 0, 4_790_000_000),  # CAN1
                    (1, 0, 3, -1, -1),                # CAN2: 0 evicted, 3 untimed dropped
                ],
                max_bytes=4096,
            )

            with CanLogReader(p) as r:
                summary = r.summary()
                self.assertEqual(summary["retention"]["oldest_at_ns"], 4_790_000_000)
                self.assertEqual(summary["retention"]["dropped_frames"], 1917)
                self.assertEqual(summary["retention"]["untimed_dropped"], 3)

                # 1. Existing Query.requested_evicted semantics MUST remain unchanged:
                #    - unscoped query -> False
                #    - from_ns == oldest_at_ns -> False (even for CAN0!)
                self.assertFalse(r.query(network="CAN0")["requested_evicted"])
                self.assertFalse(r.query(network="CAN0", from_ms=4790.0)["requested_evicted"])
                self.assertTrue(r.query(network="CAN0", from_ms=4780.0)["requested_evicted"])

                # 2. Export scope-loss assessment MUST detect CAN0 boundary & omitted from_ns:
                g_can0_boundary = assess_can_log_scope_loss(summary, networks="CAN0", from_ns=4_790_000_000)
                self.assertTrue(g_can0_boundary.requested_evicted)
                self.assertTrue(g_can0_boundary.may_have_gaps)
                self.assertFalse(g_can0_boundary.matching_networks_have_untimed_drops)
                self.assertEqual(g_can0_boundary.matching_networks_untimed_dropped, 0)
                self.assertEqual(g_can0_boundary.recording_untimed_dropped, 3)
                self.assertEqual(len(g_can0_boundary.affected_networks), 1)
                self.assertEqual(g_can0_boundary.affected_networks[0].network, "CAN0")
                self.assertTrue(g_can0_boundary.affected_networks[0].evicted_in_scope)

                # Omitted from_ns on CAN0 -> leading eviction detected
                g_can0_omitted = assess_can_log_scope_loss(summary, networks="CAN0")
                self.assertTrue(g_can0_omitted.requested_evicted)
                self.assertTrue(g_can0_omitted.may_have_gaps)

                # Clean post-eviction range on CAN0 [5000, 6000] ms -> NO gaps!
                g_can0_clean = assess_can_log_scope_loss(
                    summary, networks="CAN0", from_ns=5_000_000_000, to_ns=6_000_000_000
                )
                self.assertFalse(g_can0_clean.requested_evicted)
                self.assertFalse(g_can0_clean.may_have_gaps)
                self.assertFalse(g_can0_clean.matching_networks_have_untimed_drops)
                self.assertEqual(g_can0_clean.affected_networks, ())

                # Explicit after_seq anchored within retained range (>= oldest_seq - 1) -> NOT evicted
                g_can0_seq_ok = assess_can_log_scope_loss(summary, networks="CAN0", after_seq=1917)
                self.assertFalse(g_can0_seq_ok.requested_evicted)
                self.assertFalse(g_can0_seq_ok.may_have_gaps)

                # Explicit after_seq before oldest_seq - 1 -> evicted
                g_can0_seq_old = assess_can_log_scope_loss(summary, networks="CAN0", after_seq=100)
                self.assertTrue(g_can0_seq_old.requested_evicted)

                # CAN2 has 0 evicted frames but 3 untimed_dropped -> requested_evicted=False,
                # matching_networks_have_untimed_drops=True, may_have_gaps=True even for narrow window!
                g_can2 = assess_can_log_scope_loss(
                    summary, networks="CAN2", from_ns=5_000_000_000, to_ns=6_000_000_000
                )
                self.assertFalse(g_can2.requested_evicted)
                self.assertTrue(g_can2.matching_networks_have_untimed_drops)
                self.assertEqual(g_can2.matching_networks_untimed_dropped, 3)
                self.assertTrue(g_can2.may_have_gaps)
                self.assertEqual(len(g_can2.affected_networks), 1)
                self.assertEqual(g_can2.affected_networks[0].network, "CAN2")
                self.assertFalse(g_can2.affected_networks[0].evicted_in_scope)
                self.assertEqual(g_can2.affected_networks[0].untimed_dropped, 3)

                # 3. Verify _reader_evicted_in_range() delegation preserves exact Diff semantics:
                self.assertTrue(_reader_evicted_in_range(r, None, None))
                self.assertTrue(_reader_evicted_in_range(r, 0, 6_000_000_000))
                self.assertTrue(_reader_evicted_in_range(r, 4_790_000_000, 6_000_000_000))
                self.assertTrue(_reader_evicted_in_range(r, 4_800_000_000, 6_000_000_000))
                self.assertFalse(_reader_evicted_in_range(r, 4_800_000_001, 6_000_000_000))

            # End-to-end export_can_log check on CAN0 boundary & clean range
            rep_b = export_can_log(p, AscWriter(), pathlib.Path(tmp) / "can0_b.asc", network="CAN0", from_ms=4790.0)
            self.assertTrue(rep_b.source_gaps.requested_evicted)
            self.assertTrue(rep_b.source_gaps.may_have_gaps)
            rep_c = export_can_log(
                p, AscWriter(), pathlib.Path(tmp) / "can0_c.asc", network="CAN0", from_ms=5000.0, to_ms=6000.0
            )
            self.assertFalse(rep_c.source_gaps.requested_evicted)
            self.assertFalse(rep_c.source_gaps.may_have_gaps)
            self.assertEqual(rep_c.execution.written_frames, 1)

            # End-to-end export_can_log check on CAN2 with untimed drops (header comment + report)
            can2_asc = pathlib.Path(tmp) / "can2.asc"
            rep_u = export_can_log(p, AscWriter(), can2_asc, network="CAN2", from_ms=5000.0, to_ms=6000.0)
            self.assertFalse(rep_u.source_gaps.requested_evicted)
            self.assertTrue(rep_u.source_gaps.matching_networks_have_untimed_drops)
            self.assertEqual(rep_u.source_gaps.matching_networks_untimed_dropped, 3)
            self.assertTrue(rep_u.source_gaps.may_have_gaps)
            self.assertIn("untimed dropped frames (timestamp unknown)", can2_asc.read_text(encoding="utf-8"))

            # Verify binary-vs-inline mixed Timeline.diff() behavior via _reader_evicted_in_range()
            tl_cl_path = pathlib.Path(tmp) / "evict.timeline.json"
            cl_sidecar = pathlib.Path(tmp) / "evict.timeline.canlog"
            cl_sidecar.write_bytes(p.read_bytes())
            tl_cl_path.write_text(
                json.dumps(_minimal_timeline(recorded_to_ms=6000, can_frames=[], can_log=_can_log_contract_for(cl_sidecar))),
                encoding="utf-8",
            )
            tl_inline = Timeline.from_dict(_minimal_timeline(recorded_to_ms=6000, can_frames=[]))
            with Timeline.load(tl_cl_path) as tl_cl:
                diff_res = tl_cl.diff(tl_inline)
                self.assertFalse(diff_res["identical"])
                self.assertTrue(diff_res["can"]["requested_evicted_before"])
                self.assertFalse(diff_res["can"]["requested_evicted_after"])

    def test_unclean_close_reported_in_source_gaps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p_no_drop = pathlib.Path(tmp) / "unclean_no_drop.canlog"
            write_test_canlog(
                p_no_drop,
                ["CAN0"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                write_footer=False,
            )
            out1 = pathlib.Path(tmp) / "u1.asc"
            rep1 = export_can_log(p_no_drop, AscWriter(), out1)
            self.assertFalse(rep1.source_gaps.clean_close)
            self.assertFalse(rep1.source_gaps.requested_evicted)
            self.assertTrue(rep1.source_gaps.may_have_gaps)
            self.assertIn("not cleanly closed", out1.read_text(encoding="utf-8"))

            # Unclean close WITH leading eviction (first_seq=50): no EOF drop table,
            # so requested_evicted MUST still be True!
            p_ev = pathlib.Path(tmp) / "unclean_evict.canlog"
            write_test_canlog(
                p_ev,
                ["CAN0"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=50,
                total_frames=50,
                max_bytes=1024,
                write_footer=False,
            )
            with CanLogReader(p_ev) as r:
                self.assertTrue(_reader_evicted_in_range(r, 0, 100_000_000))
            rep2 = export_can_log(p_ev, AscWriter(), pathlib.Path(tmp) / "u2.asc", network="CAN0", from_ms=50.0)
            self.assertFalse(rep2.source_gaps.clean_close)
            self.assertTrue(rep2.source_gaps.requested_evicted)
            self.assertTrue(rep2.source_gaps.may_have_gaps)

    def test_scope_loss_before_seq_one_and_fully_evicted_selective_network(self) -> None:
        # 1. before_seq=1 (seq < 1, empty 1-based range) on an evicted log -> requested_evicted=False
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "ev.canlog"
            write_test_canlog(
                p,
                ["CAN0"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=21,
                total_frames=21,
                net_drops=[(21, 20, 0, 1_000_000, 50_000_000)],
                max_bytes=1024,
            )
            with CanLogReader(p) as r:
                summary = r.summary()
                self.assertFalse(r.query(before_seq=1)["requested_evicted"])
                self.assertFalse(assess_can_log_scope_loss(summary, before_seq=1).requested_evicted)
                self.assertFalse(
                    assess_can_log_scope_loss(summary, networks="CAN0", before_seq=1).requested_evicted
                )
                self.assertTrue(assess_can_log_scope_loss(summary, before_seq=2).requested_evicted)
                self.assertTrue(
                    assess_can_log_scope_loss(summary, networks="CAN0", before_seq=2).requested_evicted
                )

        # 2. Clean-closed 100%-evicted log (retained_frames=0, rec_dropped>0):
        #    selective filter on a network with dropped_frames=0 reports requested_evicted=False,
        #    while networks=None (Diff) and dropped network report requested_evicted=True.
        fully_evicted_summary: dict[str, Any] = {
            "retention": {
                "clean_close": True,
                "dropped_frames": 10,
                "untimed_dropped": 0,
                "retained_frames": 0,
                "oldest_seq": 0,
                "oldest_at_ns": None,
            },
            "networks": [
                {
                    "name": "CAN0",
                    "dropped_frames": 10,
                    "dropped_from_ns": 1_000_000,
                    "dropped_before_ns": None,
                    "untimed_dropped": 0,
                },
                {
                    "name": "CAN1",
                    "dropped_frames": 0,
                    "dropped_from_ns": None,
                    "dropped_before_ns": None,
                    "untimed_dropped": 0,
                },
            ],
        }
        self.assertTrue(assess_can_log_scope_loss(fully_evicted_summary).requested_evicted)
        self.assertTrue(assess_can_log_scope_loss(fully_evicted_summary, networks="CAN0").requested_evicted)
        g_can1 = assess_can_log_scope_loss(fully_evicted_summary, networks="CAN1")
        self.assertFalse(g_can1.requested_evicted)
        self.assertFalse(g_can1.may_have_gaps)
        self.assertEqual(g_can1.affected_networks, ())


class SafetyAtomicityAndSidecarTest(unittest.TestCase):
    """Tests for CRC-32 corruption atomicity, permissions, sidecar ownership, and alias rejection."""

    def test_mid_scan_crc32_corruption_leaves_target_untouched(self) -> None:
        chunks = [
            [_RawFrame(at_ns=(c * 10 + k + 1) * 1_000_000, net_idx=0, can_id=0x100 + k, data=bytes([c, k])) for k in range(4)]
            for c in range(6)
        ]
        with tempfile.TemporaryDirectory() as tmp:
            corrupt = pathlib.Path(tmp) / "corrupt.canlog"
            write_test_canlog(corrupt, ["CAN0"], chunks)

            # Flip 1 byte in chunk 3 payload so open() succeeds (footer/index intact) but mid-scan CRC fails
            raw = bytearray(corrupt.read_bytes())
            offsets: list[int] = []
            pos = 64
            while True:
                idx = raw.find(b"CHNK", pos)
                if idx == -1:
                    break
                offsets.append(idx)
                pos = idx + 4
            self.assertGreaterEqual(len(offsets), 6)
            raw[offsets[3] + 192 + 5] ^= 0xFF
            corrupt.write_bytes(raw)

            target = pathlib.Path(tmp) / "existing.asc"
            target.write_text("PREVIOUS_VALID_ASC\n", encoding="utf-8")
            with self.assertRaises(CanLogError) as cm:
                export_can_log(corrupt, AscWriter(), target, page_size=4)
            self.assertRegex(str(cm.exception).lower(), r"crc|corrupt")
            self.assertEqual(target.read_text(encoding="utf-8"), "PREVIOUS_VALID_ASC\n")
            self.assertEqual(list(pathlib.Path(tmp).glob(".vsl-export.*")), [])

    def test_long_output_filename_near_name_max_succeeds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            p = tmp_dir / "in.canlog"
            write_test_canlog(p, ["CAN0"], [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]])
            long_name = ("a" * 246) + ".asc"  # 250 bytes, near 255-byte NAME_MAX
            out = tmp_dir / long_name
            rep = export_can_log(p, AscWriter(), out)
            self.assertEqual(rep.execution.written_frames, 1)
            self.assertTrue(out.is_file())
            self.assertEqual(list(tmp_dir.glob(".vsl-export.*")), [])

    @unittest.skipIf(os.name == "nt", "POSIX umask permissions check")
    def test_posix_output_permissions_follow_umask(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "in.canlog"
            out = pathlib.Path(tmp) / "out.asc"
            write_test_canlog(p, ["CAN0"], [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]])
            export_can_log(p, AscWriter(), out)
            expected_mode = _default_posix_file_mode()
            actual_mode = stat.S_IMODE(out.stat().st_mode)
            self.assertEqual(actual_mode, expected_mode)

    def test_timeline_json_sidecar_verification_valid_and_failures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "run.timeline.json"
            canlog_path = tmp_dir / "run.timeline.canlog"
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[
                    _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x01" * 8),
                    _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x02" * 8),
                ]],
            )
            good_contract = _can_log_contract_for(canlog_path)
            tl_path.write_text(json.dumps(_minimal_timeline(can_log=good_contract)), encoding="utf-8")

            # Valid .timeline.json path & Timeline object both export cleanly
            out1 = tmp_dir / "from_tl.asc"
            rep1 = export_can_log(tl_path, AscWriter(), out1)
            self.assertEqual(rep1.execution.written_frames, 2)
            with Timeline.load(tl_path) as tl:
                out2 = tmp_dir / "from_tl_obj.asc"
                rep2 = export_can_log(tl, AscWriter(), out2)
                self.assertEqual(rep2.execution.written_frames, 2)
            self.assertEqual(out1.read_bytes(), out2.read_bytes())

            # Timeline without can_log metadata fails explicitly
            no_cl_tl = tmp_dir / "inline_only.timeline.json"
            no_cl_tl.write_text(json.dumps(_minimal_timeline(can_frames=[])), encoding="utf-8")
            with self.assertRaisesRegex(CanExportError, "does not declare binary can_log"):
                export_can_log(no_cl_tl, AscWriter(), tmp_dir / "nope.asc")

            # Wrong-run (mismatched) sidecar fails explicitly
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[_RawFrame(at_ns=99_000_000, net_idx=0, can_id=0x18FF9999, extended=True, data=b"\x99" * 8)]],
            )
            with self.assertRaisesRegex(CanLogError, "mismatched CAN log sidecar"):
                export_can_log(tl_path, AscWriter(), tmp_dir / "fail_mismatch.asc")
            self.assertFalse((tmp_dir / "fail_mismatch.asc").exists())

            # Unclean-close sidecar fails explicitly
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x01" * 8)]],
                write_footer=False,
            )
            with self.assertRaisesRegex(CanLogError, "incomplete or corrupted CAN log sidecar"):
                export_can_log(tl_path, AscWriter(), tmp_dir / "fail_unclean.asc")

            # Corrupt bytes sidecar fails explicitly
            canlog_path.write_bytes(b"CORRUPT_NOT_CANLOG")
            with self.assertRaisesRegex(CanLogError, "incomplete or corrupted CAN log sidecar"):
                export_can_log(tl_path, AscWriter(), tmp_dir / "fail_corrupt.asc")

            # Missing sidecar fails explicitly
            canlog_path.unlink()
            with self.assertRaisesRegex(CanLogError, "missing sibling CAN log sidecar"):
                export_can_log(tl_path, AscWriter(), tmp_dir / "fail_missing.asc")

    def test_output_alias_input_rejection_and_windows_normalization(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            sub = tmp_dir / "sub"
            sub.mkdir()
            canlog_path = tmp_dir / "run.timeline.canlog"
            tl_path = tmp_dir / "run.timeline.json"
            write_test_canlog(
                canlog_path,
                ["CAN0"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01\x02")]],
            )
            orig_canlog_bytes = canlog_path.read_bytes()
            tl_path.write_text(
                json.dumps(_minimal_timeline(can_log=_can_log_contract_for(canlog_path))),
                encoding="utf-8",
            )
            orig_tl_bytes = tl_path.read_bytes()

            # Direct, relative with .., directory output
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(canlog_path, AscWriter(), canlog_path)
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(canlog_path, AscWriter(), sub / ".." / "run.timeline.canlog")
            with self.assertRaisesRegex(CanExportError, "output path is a directory"):
                export_can_log(canlog_path, AscWriter(), sub)

            # .timeline.json input rejecting BOTH itself AND its sidecar .canlog
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(tl_path, AscWriter(), tl_path)
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(tl_path, AscWriter(), canlog_path)
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(tl_path, AscWriter(), sub / ".." / "run.timeline.canlog")

            # Hardlink alias
            hard_alias = tmp_dir / "hard_alias.asc"
            os.link(canlog_path, hard_alias)
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(canlog_path, AscWriter(), hard_alias)
            with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                export_can_log(tl_path, AscWriter(), hard_alias)

            # Symlink aliases (file symlink, input-as-symlink, symlinked parent directory)
            try:
                sym_out = tmp_dir / "sym_out.asc"
                os.symlink(canlog_path, sym_out)
                sym_dir = tmp_dir / "dir_link"
                os.symlink(tmp_dir, sym_dir)
                sym_in = tmp_dir / "sym_in.canlog"
                os.symlink(canlog_path, sym_in)
            except OSError:
                sym_out = None
            if sym_out is not None:
                with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                    export_can_log(canlog_path, AscWriter(), sym_out)
                with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                    export_can_log(tl_path, AscWriter(), sym_out)
                with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                    export_can_log(canlog_path, AscWriter(), sym_dir / "run.timeline.canlog")
                with self.assertRaisesRegex(CanExportError, "refusing to overwrite input"):
                    export_can_log(sym_in, AscWriter(), canlog_path)

            # Inputs must remain completely untouched
            self.assertEqual(canlog_path.read_bytes(), orig_canlog_bytes)
            self.assertEqual(tl_path.read_bytes(), orig_tl_bytes)

        # Cross-platform / Windows-safe case-insensitive normalization unit tests
        self.assertEqual(
            _normalize_path_for_compare(r"C:\Logs\Sub\..\RUN.CANLOG", case_insensitive=True),
            _normalize_path_for_compare(r"c:/logs/run.canlog", case_insensitive=True),
        )
        self.assertEqual(
            _normalize_path_for_compare(r"\\?\C:\Logs\Run.canlog", case_insensitive=True),
            _normalize_path_for_compare(r"c:\logs\RUN.CANLOG", case_insensitive=True),
        )
        self.assertEqual(
            _normalize_path_for_compare(r"\\?\UNC\server\share\Sub\..\Run.canlog", case_insensitive=True),
            _normalize_path_for_compare(r"\\SERVER\SHARE\run.canlog", case_insensitive=True),
        )
        self.assertEqual(
            _normalize_path_for_compare(r"\\?\unc\server\share\run.canlog", case_insensitive=True),
            _normalize_path_for_compare(r"\\SERVER\SHARE\run.canlog", case_insensitive=True),
        )
        self.assertEqual(
            _normalize_path_for_compare(r"\\.\UNC\server\share\Sub\..\run.canlog", case_insensitive=True),
            _normalize_path_for_compare(r"\\SERVER\SHARE\run.canlog", case_insensitive=True),
        )
        self.assertEqual(
            _normalize_path_for_compare(r"\\.\C:\Logs\run.canlog", case_insensitive=True),
            _normalize_path_for_compare(r"C:\Logs\run.canlog", case_insensitive=True),
        )
        self.assertTrue(
            _paths_refer_to_same_file(
                r"\\?\unc\server\share\run.canlog",
                r"\\SERVER\SHARE\run.canlog",
                case_insensitive=True,
            )
        )
        self.assertTrue(
            _paths_refer_to_same_file(
                r"\\.\C:\Logs\Sub\..\RUN.CANLOG",
                r"\\?\c:/logs/run.canlog",
                case_insensitive=True,
            )
        )
        self.assertTrue(
            _paths_refer_to_same_file(
                r"C:\Data\Sub\..\RUN.CANLOG",
                r"c:/data/run.canlog",
                case_insensitive=True,
            )
        )
        self.assertFalse(
            _paths_refer_to_same_file(
                r"C:\Data\RUN.ASC",
                r"c:/data/run.canlog",
                case_insensitive=True,
            )
        )


class CliStdlibAndExampleTest(unittest.TestCase):
    """Tests for CLI timeline export, -o - + --json pre-flight, python -S, and custom TSV example."""

    def test_python_s_module_import_has_no_grpc_or_native(self) -> None:
        proc = _run_python_s(
            "-c",
            "import sys, vehicle_sil_control.can_export as ce; "
            "assert 'grpc' not in sys.modules; "
            "assert 'vehicle_sil_control.client' not in sys.modules; "
            "assert 'vehicle_sil_control._native_can_log' not in sys.modules; "
            "print('ok', ce.AscWriter.__name__)",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("ok AscWriter", proc.stdout)

    def test_cli_stdout_json_preflight_error_before_export(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = pathlib.Path(tmp) / "does_not_exist.canlog"
            first_argv = ["-m", "vehicle_sil_control", "timeline", "export", str(missing), "--format", "asc", "-o", "-", "--json"]
            for argv in (
                first_argv,
                ["-m", "vehicle_sil_control", "--json", "timeline", "export", str(missing), "--format", "asc", "-o", "-"],
                ["-m", "vehicle_sil_control", "timeline", "--json", "export", str(missing), "--format", "asc", "-o", "-"],
            ):
                proc = _run_python_s(*argv, real=argv is first_argv)
                self.assertEqual(proc.returncode, 2, (argv, proc.stdout, proc.stderr))
                self.assertEqual(proc.stdout, "", f"stdout must be empty on pre-flight error: {proc.stdout!r}")
                self.assertIn("cannot combine '-o -'", proc.stderr)

    def test_preflight_before_seq_zero_and_int64_time_bounds_reject_before_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            p = tmp_dir / "base.canlog"
            write_test_canlog(p, ["CAN0"], [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x100, data=b"\x01")]])

            # Direct Python API: eager validation in iter_can_frames & export_can_log (even with impossible filter)
            with CanLogReader(p) as r:
                with self.assertRaisesRegex(CanExportError, "before_seq must be a positive integer"):
                    iter_can_frames(r, network="NOPE", before_seq=0)
                with self.assertRaisesRegex(CanExportError, "from_ns out of int64 range"):
                    iter_can_frames(r, network="NOPE", from_ms=1e20)
                with self.assertRaisesRegex(CanExportError, "to_ns out of int64 range"):
                    iter_can_frames(r, network="NOPE", to_ms=-1e20)

            for bad_kwargs in (
                {"before_seq": 0},
                {"from_ms": 1e20},
                {"to_ms": 1e20},
                {"from_ms": -1e20},
                {"network": "NOPE", "before_seq": 0},
                {"network": "NOPE", "from_ms": 1e20},
            ):
                buf = io.StringIO()
                with self.assertRaises(CanExportError):
                    export_can_log(p, AscWriter(), buf, **bad_kwargs)
                self.assertEqual(buf.getvalue(), "", f"stream must stay empty for {bad_kwargs}")

            # CLI: -o - emits 0 stdout bytes; impossible filter + invalid bound fails with rc=1 and no file created
            for idx, extra in enumerate((
                ["--before-seq", "0"],
                ["--from-ms", "1e20"],
                ["--to-ms", "-1e20"],
                ["--to-ms=-1e20"],
            )):
                proc_std = _run_python_s(
                    "-m", "vehicle_sil_control", "timeline", "export", str(p),
                    "--format", "asc", "-o", "-", *extra,
                )
                self.assertEqual(proc_std.returncode, 1, (extra, proc_std.stderr))
                self.assertEqual(proc_std.stdout, "", f"stdout must be empty for {extra}: {proc_std.stdout!r}")

                out_file = tmp_dir / f"no_file_{idx}.asc"
                proc_imp = _run_python_s(
                    "-m", "vehicle_sil_control", "timeline", "export", str(p),
                    "--format", "asc", "-o", str(out_file), "--network", "NOPE", *extra,
                )
                self.assertEqual(proc_imp.returncode, 1, (extra, proc_imp.stdout, proc_imp.stderr))
                self.assertFalse(out_file.exists(), f"file must not be created for {extra}")

    def test_cli_timeline_export_filters_json_stdout_and_alias_rejection(self) -> None:
        chunks = [[
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, extended=False, data=b"\x01\x02"),
            _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x11" * 8),
            _RawFrame(at_ns=30_000_000, net_idx=1, can_id=0x18EF3301, extended=True, data=b"\x22" * 8),
            _RawFrame(at_ns=40_000_000, net_idx=1, can_id=0x18EF3301, extended=True, fd=True, rtr=True, dlc=0, data=b""),
        ]]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            canlog_path = tmp_dir / "cli.timeline.canlog"
            tl_path = tmp_dir / "cli.timeline.json"
            write_test_canlog(canlog_path, ["CAN0", "J1939_CAN"], chunks)
            tl_path.write_text(
                json.dumps(_minimal_timeline(can_log=_can_log_contract_for(canlog_path))),
                encoding="utf-8",
            )

            # 1. File export with --json on .timeline.json + filter (--pgn, --sa, --da, --da-kind)
            out_asc = tmp_dir / "filtered.asc"
            proc = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(tl_path),
                "--format", "asc", "-o", str(out_asc),
                "--network", "J1939_CAN", "--extended", "--pgn", "0xEF00",
                "--sa", "0x01", "--da", "0x33", "--da-kind", "specific",
                "--from-ms", "25", "--to-ms", "35", "--json",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            rep = json.loads(proc.stdout)
            self.assertEqual(rep["format"], "asc")
            self.assertEqual(rep["execution"]["written_frames"], 1)
            self.assertEqual(rep["execution"]["first_seq"], 3)
            self.assertFalse(rep["source_gaps"]["may_have_gaps"])
            self.assertFalse(rep["conversion"]["has_value_or_frame_loss"])

            # 2. Stdout export (-o - without --json): pure ASC on stdout, summary on stderr
            proc_std = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(canlog_path),
                "--format", "asc", "-o", "-", "--standard",
            )
            self.assertEqual(proc_std.returncode, 0, proc_std.stderr)
            self.assertTrue(proc_std.stdout.startswith("date Thu Jan 01"))
            self.assertIn(" 1  100 ", proc_std.stdout)
            self.assertIn("End TriggerBlock", proc_std.stdout)
            self.assertIn("exported 1 frames to stdout", proc_std.stderr)

            # 3. --on-unsupported error vs skip
            proc_err = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(canlog_path),
                "--format", "asc", "-o", str(tmp_dir / "bad.asc"),
            )
            self.assertEqual(proc_err.returncode, 1)
            self.assertFalse((tmp_dir / "bad.asc").exists())

            proc_skip = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(canlog_path),
                "--format", "asc", "-o", str(tmp_dir / "skip.asc"),
                "--on-unsupported", "skip", "--json",
            )
            self.assertEqual(proc_skip.returncode, 0, proc_skip.stderr)
            skip_rep = json.loads(proc_skip.stdout)
            self.assertEqual(skip_rep["execution"]["written_frames"], 3)
            self.assertEqual(skip_rep["execution"]["skipped_frames"], 1)
            self.assertEqual(skip_rep["conversion"]["skipped_reasons"], {"can_fd_rtr_invalid": 1})

            # 4. Conflicting --da / --da-kind exits with code 2
            proc_bad_da = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(canlog_path),
                "--format", "asc", "-o", str(tmp_dir / "bad_da.asc"),
                "--da", "0x33", "--da-kind", "none",
            )
            self.assertEqual(proc_bad_da.returncode, 2)

            # 5. CLI rejects output == input sidecar
            proc_alias = _run_python_s(
                "-m", "vehicle_sil_control", "timeline", "export", str(tl_path),
                "--format", "asc", "-o", str(canlog_path),
            )
            self.assertEqual(proc_alias.returncode, 1)
            self.assertIn("refusing to overwrite input", proc_alias.stderr)

    def test_custom_tsv_example_end_to_end_under_python_s(self) -> None:
        chunks = [[
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01\x02"),
            _RawFrame(at_ns=20_000_500, net_idx=1, can_id=0x200, data=b"\xAA\xBB"),
            _RawFrame(at_ns=25_000_000, net_idx=1, can_id=0x201, fd=True, dlc=10, data=bytes(range(16))),
            _RawFrame(at_ns=30_000_000, net_idx=1, can_id=0x202, data=b"\xCC\xDD"),
        ]]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            p = tmp_dir / "sample.canlog"
            out_tsv = tmp_dir / "bus1.tsv"
            write_test_canlog(p, ["CAN0", "CAN1"], chunks)

            # --help works under python -S
            proc_help = _run_python_s(str(_EXAMPLE_TSV), "--help")
            self.assertEqual(proc_help.returncode, 0, proc_help.stderr)

            # Default fails on CAN FD
            proc_fail = _run_python_s(
                str(_EXAMPLE_TSV), str(p), "--network", "CAN1", "--from-ms", "15", "--to-ms", "35",
                "-o", str(out_tsv),
            )
            self.assertEqual(proc_fail.returncode, 1)
            self.assertFalse(out_tsv.exists())

            # --on-unsupported skip succeeds, writes exact TSV, prints 3-axis JSON report
            proc_ok = _run_python_s(
                str(_EXAMPLE_TSV), str(p), "--network", "CAN1", "--from-ms", "15", "--to-ms", "35",
                "--on-unsupported", "skip", "-o", str(out_tsv), "--json",
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr)
            rep = json.loads(proc_ok.stdout)
            self.assertEqual(rep["format"], "custom-tsv")
            self.assertEqual(rep["execution"]["matched_frames"], 3)
            self.assertEqual(rep["execution"]["written_frames"], 2)
            self.assertEqual(rep["execution"]["skipped_frames"], 1)
            self.assertEqual(rep["conversion"]["value_losses"], {"timestamp_sub_us_truncated": 1})
            self.assertEqual(rep["conversion"]["skipped_reasons"], {"can_fd_unsupported": 1})

            lines = out_tsv.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], "# custom-can-tsv v1")
            self.assertEqual(lines[1], "# networks: CAN1")
            self.assertEqual(lines[2], "time_us\tbus\tseq\tcan_id\textended\trtr\tdlc\tpayload_hex")
            self.assertEqual(lines[3], "20000\tCAN1\t2\t0x200\t0\t0\t2\tAABB")
            self.assertEqual(lines[4], "30000\tCAN1\t4\t0x202\t0\t0\t2\tCCDD")

    def test_cli_negative_scientific_notation_across_subcommands(self) -> None:
        from vehicle_sil_control.__main__ import _build_parser

        parser = _build_parser()
        for argv in (
            ["timeline", "export", "run.canlog", "--format", "asc", "-o", "-", "--from-ms", "-1e-5"],
            ["timeline", "export", "run.canlog", "--format", "asc", "-o", "-", "--from-ms=-1e-5"],
            ["timeline", "export", "run.canlog", "--format", "asc", "-o", "-", "--to-ms", "-1e20"],
            ["timeline", "export", "run.canlog", "--format", "asc", "-o", "-", "--to-ms=-1e20"],
            ["timeline", "can", "run.canlog", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["timeline", "j1939", "run.canlog", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["timeline", "window", "run.timeline.json", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["timeline", "stats", "run.timeline.json", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["timeline", "events", "run.timeline.json", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["can", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
            ["j1939", "--from-ms", "-1e-5", "--to-ms", "-1e-6"],
        ):
            ns = parser.parse_args(argv)
            self.assertTrue((ns.from_ms is not None and ns.from_ms < 0.0) or (ns.to_ms is not None and ns.to_ms < 0.0), argv)

        chunks = [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x11" * 8)]]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            canlog_path = tmp_dir / "sci.timeline.canlog"
            tl_path = tmp_dir / "sci.timeline.json"
            write_test_canlog(canlog_path, ["J1939_CAN"], chunks)
            tl_path.write_text(
                json.dumps(_minimal_timeline(can_log=_can_log_contract_for(canlog_path))),
                encoding="utf-8",
            )
            for idx, extra in enumerate((["--from-ms", "-1e-5"], ["--from-ms=-1e-5"])):
                out_asc = tmp_dir / f"sci_{idx}.asc"
                proc = _run_python_s(
                    "-m", "vehicle_sil_control", "timeline", "export", str(tl_path),
                    "--format", "asc", "-o", str(out_asc), *extra, "--json",
                )
                self.assertEqual(proc.returncode, 0, (extra, proc.stderr))
                rep = json.loads(proc.stdout)
                self.assertEqual(rep["execution"]["written_frames"], 1)
            for subcmd in ("can", "j1939", "window", "stats", "events"):
                proc = _run_python_s(
                    "-m", "vehicle_sil_control", "timeline", subcmd, str(tl_path),
                    "--from-ms", "-1e-5", "--json",
                )
                self.assertEqual(proc.returncode, 0, (subcmd, proc.stderr))

    def test_in_memory_stream_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "mem.canlog"
            write_test_canlog(p, ["CAN0"], [[_RawFrame(at_ns=5_000_000, net_idx=0, can_id=0x123, data=b"\xFE\xED")]])
            buf = io.StringIO()
            rep = export_can_log(p, AscWriter(), buf)
            self.assertIsNone(rep.output_path)
            self.assertEqual(rep.execution.written_frames, 1)
            self.assertIn("123", buf.getvalue())
            self.assertIn("FE ED", buf.getvalue())

    def test_run_attributed_timeline_enforces_sidecar_hash_and_reuses_pinned_reader(self) -> None:
        from vehicle_sil_control import _native_can_log, can_log as can_log_mod

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp).resolve()

            # 1. Run-attributed Timeline (require_sidecar_hash=True) with can_log missing bytes/sha256
            # must be rejected by export_can_log() without invoking CanLogReader.
            canlog_unverified = tmp_dir / "unverified.timeline.canlog"
            tl_unverified_path = tmp_dir / "unverified.timeline.json"
            write_test_canlog(
                canlog_unverified,
                ["CAN0"],
                [[_RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x111, data=b"\xAA\xBB")]],
            )
            legacy_meta = _can_log_contract_for(canlog_unverified)
            legacy_meta.pop("bytes", None)
            legacy_meta.pop("sha256", None)
            raw_unverified = json.dumps(_minimal_timeline(can_log=legacy_meta)).encode("utf-8")
            tl_unverified_path.write_bytes(raw_unverified)

            with Timeline._from_verified_bytes(
                bytearray(raw_unverified),
                source_path=tl_unverified_path,
                require_sidecar_hash=True,
            ) as tl_unverified:
                with mock.patch.object(
                    can_log_mod,
                    "CanLogReader",
                    side_effect=AssertionError("export_can_log must reject unverified sidecar before opening CanLogReader"),
                ):
                    with self.assertRaisesRegex(CanExportError, "unverified CAN log sidecar"):
                        export_can_log(tl_unverified, AscWriter(), io.StringIO())

            # 2. Run-attributed Timeline with already-pinned .canlog reader exports Run A's pinned frames
            # even after an atomic .canlog replacement on disk, without re-opening .canlog by path,
            # and leaves the cached reader open for subsequent Timeline queries.
            canlog_a = tmp_dir / "pinned.timeline.canlog"
            canlog_b_tmp = tmp_dir / "run_b.canlog.tmp"
            tl_a_path = tmp_dir / "pinned.timeline.json"
            write_test_canlog(
                canlog_a,
                ["CAN0"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x1A1, data=b"\x11\x22")]],
            )
            write_test_canlog(
                canlog_b_tmp,
                ["CAN0"],
                [[_RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x2B2, data=b"\x33\x44")]],
            )
            meta_a = _can_log_contract_for(canlog_a)
            raw_a = json.dumps(_minimal_timeline(can_log=meta_a)).encode("utf-8")
            tl_a_path.write_bytes(raw_a)

            real_from_path = _native_can_log.NativeCanLogReader.from_path
            with mock.patch.object(
                _native_can_log.NativeCanLogReader,
                "from_path",
                wraps=real_from_path,
            ) as from_path_spy:
                with Timeline._from_verified_bytes(
                    bytearray(raw_a),
                    source_path=tl_a_path,
                    require_sidecar_hash=True,
                ) as tl_pinned:
                    # Pin Run A's .canlog handle first.
                    q1 = tl_pinned.can_frames()
                    self.assertEqual([item["id"] for item in q1["items"]], [0x1A1])
                    self.assertEqual(from_path_spy.call_count, 1)

                    # Atomically replace .canlog on disk with Run B's file (on POSIX; on Windows open
                    # mmap/handle prevents replace, so test reuse on all platforms and atomic swap on POSIX).
                    if os.name != "nt":
                        os.replace(canlog_b_tmp, canlog_a)

                    buf = io.StringIO()
                    rep = export_can_log(tl_pinned, AscWriter(), buf)
                    self.assertEqual(rep.execution.written_frames, 1)
                    self.assertIn("1a1", buf.getvalue().lower())
                    self.assertNotIn("2b2", buf.getvalue().lower())
                    # NativeCanLogReader.from_path was called only ONCE total (zero re-open!).
                    self.assertEqual(from_path_spy.call_count, 1)

                    # Next valid operation: Timeline's cached reader was NOT closed by export_can_log.
                    q2 = tl_pinned.can_frames()
                    self.assertEqual([item["id"] for item in q2["items"]], [0x1A1])
                    self.assertEqual(from_path_spy.call_count, 1)


if __name__ == "__main__":
    unittest.main()
