# SPDX-License-Identifier: MIT
"""Unit tests for .canlog-backed Timeline and CLI operations against vehicle_sil_can_log_c."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_CONTROL_SERVER_TESTS = _REPO_ROOT / "tests" / "control_server"
for _p in (str(_PYTHON_DIR), str(_CONTROL_SERVER_TESTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from test_can_log_unit import _RawFrame, write_test_canlog  # noqa: E402
from vehicle_sil_control import Timeline, TimelineError  # noqa: E402
from vehicle_sil_control.can_log import CanLogReader, diff_can_logs  # noqa: E402


def _minimal_timeline(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "vehicle_sil_timeline": 2,
        "vehicle_sil": "0.8.0",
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


class TimelineCanLogSidecarTest(unittest.TestCase):
    """Tests for Timeline & CLI paths backed by real binary .canlog sidecars."""

    def _run_cli_s(self, *args: str, real: bool = False) -> subprocess.CompletedProcess[str]:
        """The CLI in-process (a real `python -S` process only when `real`)."""
        if not real:
            from vehicle_sil_control.__main__ import main

            out_buf, err_buf = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                try:
                    rc = main(list(args))
                except SystemExit as exc:
                    rc = exc.code if isinstance(exc.code, int) else 1
            return subprocess.CompletedProcess(
                args=["python", "-m", "vehicle_sil_control", *args], returncode=rc, stdout=out_buf.getvalue(), stderr=err_buf.getvalue()
            )
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        return subprocess.run(
            [sys.executable, "-S", "-m", "vehicle_sil_control", *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_timeline_canlog_sidecar_and_cli(self) -> None:
        chunks = [
            [
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, data=b"\x01\x02"),
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x101, data=b"\x03\x04"),
            ],
            [
                _RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x11" * 8),
                _RawFrame(at_ns=90_000_000, net_idx=0, can_id=0x102, data=b"\x05\x06"),
            ],
        ]
        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "run.timeline.json"
            canlog_path = pathlib.Path(tmp) / "run.timeline.canlog"
            write_test_canlog(canlog_path, ["CAN0"], chunks)
            tl_doc = _minimal_timeline(
                recorded_to_ms=100,
                # Inline preview intentionally has only 1 frame while .canlog has all 4 frames.
                can_frames=[
                    {"at_ms": 90.0, "network": "CAN0", "id": 0x102, "extended": False, "dlc": 2, "data": "0506"}
                ],
                can_log={
                    "format": 1,
                    "max_bytes": 67108864,
                    "total_frames": 4,
                    "retained_frames": 4,
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "oldest_seq": 1,
                    "latest_seq": 4,
                    "oldest_ms": 10.0,
                    "latest_ms": 90.0,
                },
            )
            tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")

            with Timeline.load(tl_path) as tl:
                self.assertEqual(tl.source_path, tl_path)
                self.assertEqual(tl.can_log_path, canlog_path)
                self.assertEqual(tl.can_log["total_frames"], 4)  # type: ignore[index]
                self.assertEqual(tl.summary()["can"]["can_log"]["total_frames"], 4)
                # Queries transparently read all 4 frames from .canlog (not just the 1 inline preview).
                all_res = tl.can_frames(limit=10)
                self.assertEqual([fr["seq"] for fr in all_res["items"]], [1, 2, 3, 4])
                self.assertEqual(tl.can_summary()["retention"]["retained_frames"], 4)
                bk = tl.can_buckets(from_ms=0.0, to_ms=100.0, bucket_count=5)
                self.assertEqual(sum(x["count"] for x in bk["buckets"]), 4)

            # CLI on both .timeline.json and .canlog directly under python -S.
            for target in (str(tl_path), str(canlog_path)):
                r_sum = self._run_cli_s("timeline", "can", target, "--summary", "--json")
                self.assertEqual(r_sum.returncode, 0, r_sum.stderr)
                self.assertEqual(json.loads(r_sum.stdout)["retention"]["retained_frames"], 4)

                r_sum_txt = self._run_cli_s("timeline", "can", target, "--summary")
                self.assertEqual(r_sum_txt.returncode, 0, r_sum_txt.stderr)
                self.assertIn("retained=4/4", r_sum_txt.stdout)

                r_bk = self._run_cli_s("timeline", "can", target, "--buckets", "5", "--json")
                self.assertEqual(r_bk.returncode, 0, r_bk.stderr)
                bk_json = json.loads(r_bk.stdout)
                self.assertTrue(bk_json["approximate"])
                self.assertEqual(sum(x["count"] for x in bk_json["buckets"]), 4)

                r_bk_exact = self._run_cli_s("timeline", "can", target, "--buckets", "5", "--exact", "--json")
                self.assertEqual(r_bk_exact.returncode, 0, r_bk_exact.stderr)
                bk_exact_json = json.loads(r_bk_exact.stdout)
                self.assertFalse(bk_exact_json["approximate"])
                self.assertEqual(sum(x["count"] for x in bk_exact_json["buckets"]), 4)

                r_bad_exact = self._run_cli_s("timeline", "can", target, "--exact", "--json")
                self.assertEqual(r_bad_exact.returncode, 2)

                r_bk_txt = self._run_cli_s("timeline", "can", target, "--buckets", "5")
                self.assertEqual(r_bk_txt.returncode, 0, r_bk_txt.stderr)
                self.assertIn("can_buckets (5,", r_bk_txt.stdout)

                r_bwd = self._run_cli_s(
                    "timeline", "can", target, "--direction", "backward", "--before-seq", "4", "--limit", "2", "--json"
                )
                self.assertEqual(r_bwd.returncode, 0, r_bwd.stderr)
                bwd_data = json.loads(r_bwd.stdout)
                self.assertEqual([fr["seq"] for fr in bwd_data["items"]], [2, 3])
                self.assertEqual(bwd_data["cursor_seq"], 2)
                self.assertTrue(bwd_data["has_more"])

                r_scan = self._run_cli_s(
                    "timeline", "can", target, "--after-seq", "0", "--scan-limit-chunks", "1", "--limit", "10", "--json"
                )
                self.assertEqual(r_scan.returncode, 0, r_scan.stderr)
                scan_data = json.loads(r_scan.stdout)
                self.assertTrue(scan_data["scan_limited"])
                self.assertEqual([fr["seq"] for fr in scan_data["items"]], [1, 2])
                self.assertEqual(scan_data["cursor_seq"], 2)

    def test_canlog_backed_summary_window_diff_and_plural_filters(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # 270 chunks (>256) in .canlog sidecar while inline preview has only 1 frame.
            chunks = [
                [
                    _RawFrame(
                        at_ns=(c + 1) * 1_000_000,
                        net_idx=c & 1,
                        can_id=0x0CF00400 if (c & 1) == 0 else 0x123,
                        extended=(c & 1) == 0,
                        dlc=4,
                        data=bytes([c & 0xFF, 1, 2, 3]),
                    )
                ]
                for c in range(270)
            ]
            tl_a_path = tmp_dir / "a.timeline.json"
            write_test_canlog(tmp_dir / "a.timeline.canlog", ["J1939_CAN", "AUX_CAN"], chunks)
            tl_doc = _minimal_timeline(
                recorded_to_ms=300,
                can_frames=[{"at_ms": 270.0, "network": "AUX_CAN", "id": 0x123, "extended": False, "dlc": 4, "data": "0D010203"}],
                can_log={
                    "format": 1, "max_bytes": 67108864, "total_frames": 270, "retained_frames": 270,
                    "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 270,
                    "oldest_ms": 1.0, "latest_ms": 270.0, "chunk_count": 270,
                },
            )
            tl_a_path.write_text(json.dumps(tl_doc), encoding="utf-8")

            with Timeline.load(tl_a_path) as tl_a:
                # summary() scans 100% of .canlog chunks (270 frames, not inline preview's 1 frame).
                s = tl_a.summary()
                self.assertEqual(s["can"]["total"], 270)
                self.assertEqual(s["can"]["by_network"], {"J1939_CAN": 135, "AUX_CAN": 135})

                # window(include_can=True, limit=5) returns truncated items + exact int total for window!
                w = tl_a.window(from_ms=10.0, to_ms=50.0, include_can=True, limit=5)
                self.assertEqual(len(w["can_frames"]["items"]), 5)
                self.assertTrue(w["can_frames"]["truncated"])
                self.assertIsInstance(w["can_frames"]["total"], int)
                self.assertEqual(w["can_frames"]["total"], 41)  # 10..50 ms inclusive = 41 frames

                # Plural and nanosecond kwargs on can_frames() and can_buckets() across >256 chunks.
                q_ns = tl_a.can_frames(networks=["AUX_CAN"], can_ids=[0x123], from_ns=10_000_000, to_ns=20_000_000)
                self.assertTrue(all(f["network"] == "AUX_CAN" and 10_000_000 <= f["at_ns"] <= 20_000_000 for f in q_ns["items"]))
                q_late = tl_a.can_frames(networks=["AUX_CAN"], can_ids=[0x123], from_ns=265_000_000, to_ns=270_000_000)
                self.assertEqual(len(q_late["items"]), 3)
                b_ns = tl_a.can_buckets(networks=["J1939_CAN"], from_ns=1_000_000, to_ns=100_000_000, bucket_count=5)
                self.assertEqual(sum(x["count"] for x in b_ns["buckets"]), 50)

                # 270-chunk Timeline self-diff MUST return identical=True!
                d_self = tl_a.diff(tl_a)
                self.assertTrue(d_self["identical"])
                self.assertEqual(d_self["can"]["total_before"], 0)
                self.assertEqual(d_self["can"]["total_after"], 0)
                self.assertFalse(d_self["can"]["scan_limited"])

            # Evicted .canlog sidecar forces Timeline.diff() identical=False!
            tl_ev_path = tmp_dir / "ev.timeline.json"
            write_test_canlog(
                tmp_dir / "ev.timeline.canlog",
                ["CAN0"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=21,
                total_frames=21,
                net_drops=[(21, 20, 0, 1_000_000, 50_000_000)],
                max_bytes=1024,
            )
            tl_ev_path.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=100,
                        can_frames=[],
                        can_log={
                            "format": 1, "max_bytes": 1024, "total_frames": 21, "retained_frames": 1,
                            "dropped_frames": 20, "untimed_dropped": 0, "oldest_seq": 21, "latest_seq": 21,
                            "oldest_ms": 50.0, "latest_ms": 50.0, "chunk_count": 1,
                        },
                    )
                ),
                encoding="utf-8",
            )
            with Timeline.load(tl_ev_path) as tl_ev:
                d_ev = tl_ev.diff(tl_ev)
                self.assertFalse(d_ev["identical"])
                self.assertTrue(d_ev["can"]["requested_evicted_before"])
                self.assertTrue(d_ev["can"]["requested_evicted_after"])

            # B1: Unclean-close evicted .canlog sidecar with oldest_at_ns == 0:
            # - Direct CanLogReader + diff_can_logs() detects eviction and forces identical=False.
            # - Via Timeline.load(), the ownership contract rejects an unclean-close sidecar with TimelineError.
            tl_ev_u_path = tmp_dir / "ev_unclean.timeline.json"
            ev_u_canlog = tmp_dir / "ev_unclean.timeline.canlog"
            write_test_canlog(
                ev_u_canlog,
                ["CAN0"],
                [[_RawFrame(at_ns=0, net_idx=0, can_id=0x100, data=b"\x01")]],
                first_seq=78,
                total_frames=80,
                max_bytes=600,
                write_footer=False,
            )

            with CanLogReader(ev_u_canlog) as r_ev_u:
                d_direct = diff_can_logs(r_ev_u, r_ev_u)
                self.assertFalse(d_direct["identical"])
                self.assertTrue(d_direct["requested_evicted_before"])
                self.assertTrue(d_direct["requested_evicted_after"])

            tl_ev_u_path.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=100,
                        can_frames=[],
                        can_log={
                            "format": 1, "max_bytes": 600, "total_frames": 80, "retained_frames": 1,
                            "dropped_frames": 77, "untimed_dropped": 0, "oldest_seq": 78, "latest_seq": 78,
                            "oldest_ms": 0.0, "latest_ms": 0.0, "chunk_count": 1,
                        },
                    )
                ),
                encoding="utf-8",
            )
            with Timeline.load(tl_ev_u_path) as tl_ev_u:
                with self.assertRaisesRegex(TimelineError, "incomplete or corrupted CAN log sidecar"):
                    tl_ev_u.diff(tl_ev_u)

    def test_can_log_ownership_contract_with_real_sidecar(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "run.timeline.json"
            canlog_path = tmp_dir / "run.timeline.canlog"
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[
                    _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x18EEFF00, extended=True, data=b"\x01" * 8),
                    _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x18FF1000, extended=True, data=b"\x02" * 8),
                ]],
            )
            raw_bytes = canlog_path.read_bytes()
            raw_sha = hashlib.sha256(raw_bytes).hexdigest()

            # Explicit .canlog open works directly via CanLogReader and CLI.
            with CanLogReader(canlog_path) as direct_r:
                self.assertEqual(direct_r.summary()["retention"]["retained_frames"], 2)
                self.assertEqual([f["id"] for f in direct_r.query()["items"]], [0x18EEFF00, 0x18FF1000])
            proc_direct = self._run_cli_s("timeline", "can", str(canlog_path), "--json", real=True)
            self.assertEqual(proc_direct.returncode, 0, proc_direct.stderr)
            self.assertEqual(len(json.loads(proc_direct.stdout)["items"]), 2)

            # Undeclared adjacent .canlog MUST NEVER be opened or read by Timeline.load().
            from unittest import mock

            from vehicle_sil_control import _native_can_log, can_log as can_log_mod

            tl_undecl_path = tmp_dir / "run.timeline.json"
            tl_undecl_path.write_text(
                json.dumps(_minimal_timeline(recorded_to_ms=100, can_frames=[])),
                encoding="utf-8",
            )
            with mock.patch.object(
                can_log_mod, "CanLogReader", side_effect=AssertionError("Timeline must not open undeclared .canlog")
            ):
                with Timeline.load(tl_undecl_path) as tl_undecl:
                    self.assertIsNone(tl_undecl.can_log_path)
                    self.assertEqual(tl_undecl.can_frames()["items"], [])
                    self.assertEqual(tl_undecl.can_summary()["retention"]["total_frames"], 0)
                    self.assertEqual(tl_undecl.can_latest()["entries"], [])
                    self.assertEqual(tl_undecl.summary()["can"]["total"], 0)

            # Valid sidecar attachment succeeds on ONE single OS handle (size + SHA-256 + reads, zero reopen),
            # while mismatched / incomplete / missing sidecars raise distinct errors.
            good_contract = {
                "format": 1,
                "max_bytes": 67108864,
                "total_frames": 2,
                "retained_frames": 2,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 2,
                "oldest_ms": 10.0,
                "latest_ms": 20.0,
                "bytes": len(raw_bytes),
                "sha256": raw_sha,
            }
            tl_path.write_text(
                json.dumps(_minimal_timeline(recorded_to_ms=100, can_log=good_contract)),
                encoding="utf-8",
            )
            orig_from_path = _native_can_log.NativeCanLogReader.from_path
            opened_paths: list[str] = []

            def track_from_path(p: os.PathLike[str] | str) -> _native_can_log.NativeCanLogReader:
                opened_paths.append(str(p))
                return orig_from_path(p)

            with (
                mock.patch.object(_native_can_log.NativeCanLogReader, "from_path", side_effect=track_from_path),
                mock.patch.object(
                    _native_can_log.NativeCanLogReader,
                    "from_os_handle",
                    side_effect=AssertionError("unexpected from_os_handle"),
                ),
            ):
                with Timeline.load(tl_path) as tl_ok:
                    self.assertEqual(tl_ok.can_log_path, canlog_path)
                    self.assertEqual([f["id"] for f in tl_ok.can_frames()["items"]], [0x18EEFF00, 0x18FF1000])
                    self.assertEqual(tl_ok.can_summary()["retention"]["retained_frames"], 2)
                    self.assertEqual(len(tl_ok.can_latest()["entries"]), 2)
                    self.assertEqual(sum(b["count"] for b in tl_ok.can_buckets(bucket_count=4)["buckets"]), 2)
                    self.assertEqual(tl_ok.summary()["can"]["total"], 2)
                    self.assertTrue(tl_ok.diff(tl_ok)["identical"])
                    self.assertEqual(len(opened_paths), 1)

            # Wrong-run (mismatched) sidecar: different content at same path
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[_RawFrame(at_ns=15_000_000, net_idx=0, can_id=0x18FF9999, extended=True, data=b"\x99" * 8)]],
            )
            with Timeline.load(tl_path) as tl_mismatch:
                with self.assertRaisesRegex(TimelineError, "mismatched CAN log sidecar"):
                    tl_mismatch.can_frames()

            # Incomplete (unclean-close) sidecar
            write_test_canlog(
                canlog_path,
                ["J1939_CAN"],
                [[_RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x18EEFF00, extended=True, data=b"\x01" * 8)]],
                write_footer=False,
            )
            with Timeline.load(tl_path) as tl_unclean:
                with self.assertRaisesRegex(TimelineError, "incomplete or corrupted CAN log sidecar"):
                    tl_unclean.can_frames()

            # Corrupted bytes sidecar
            canlog_path.write_bytes(b"NOT_A_VALID_CANLOG")
            with Timeline.load(tl_path) as tl_corrupt:
                with self.assertRaisesRegex(TimelineError, "incomplete or corrupted CAN log sidecar"):
                    tl_corrupt.can_frames()

            # Missing sidecar (must not expose raw FileNotFoundError as __cause__)
            # CAN-requiring CLI operations detect the missing .canlog, while non-CAN variable/event queries keep working.
            canlog_path.unlink()
            with Timeline.load(tl_path) as tl_missing:
                with self.assertRaisesRegex(TimelineError, "missing sibling CAN log sidecar") as cm:
                    tl_missing.can_frames()
                self.assertIsNone(cm.exception.__cause__)
                self.assertEqual(tl_missing.stats()["total"], 0)
                self.assertEqual(tl_missing.events()["total"], 0)
                self.assertEqual(tl_missing.window(from_ms=0, to_ms=100, include_can=False)["series"], [])

            proc_missing_can = self._run_cli_s("timeline", "can", str(tl_path), real=True)
            self.assertNotEqual(proc_missing_can.returncode, 0)
            self.assertIn("missing sibling CAN log sidecar", proc_missing_can.stderr)

            proc_missing_j1939 = self._run_cli_s("timeline", "j1939", str(tl_path), real=True)
            self.assertNotEqual(proc_missing_j1939.returncode, 0)
            self.assertIn("missing sibling CAN log sidecar", proc_missing_j1939.stderr)

            proc_missing_stats = self._run_cli_s("timeline", "stats", str(tl_path), real=True)
            self.assertEqual(proc_missing_stats.returncode, 0, proc_missing_stats.stderr)

            proc_missing_events = self._run_cli_s("timeline", "events", str(tl_path), real=True)
            self.assertEqual(proc_missing_events.returncode, 0, proc_missing_events.stderr)

            proc_missing_win_nocan = self._run_cli_s(
                "timeline", "window", str(tl_path), "--from-ms", "0", "--to-ms", "100", real=True
            )
            self.assertEqual(proc_missing_win_nocan.returncode, 0, proc_missing_win_nocan.stderr)

            proc_missing_win_can = self._run_cli_s(
                "timeline", "window", str(tl_path), "--from-ms", "0", "--to-ms", "100", "--can", real=True
            )
            self.assertNotEqual(proc_missing_win_can.returncode, 0)
            self.assertIn("missing sibling CAN log sidecar", proc_missing_win_can.stderr)

    def test_mixed_canlog_and_inline_timeline_diff_over_256_chunks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            # 260 chunks * 10 frames = 2600 frames (>256 chunks and >2000 query page limit!)
            chunks = [
                [
                    _RawFrame(
                        at_ns=(c * 10 + k + 1) * 1_000_000,
                        net_idx=0,
                        can_id=0x100 + (k % 2),
                        dlc=2,
                        data=bytes([c & 0xFF, k]),
                    )
                    for k in range(10)
                ]
                for c in range(260)
            ]
            tl_cl_path = tmp_dir / "cl.timeline.json"
            cl_path = tmp_dir / "cl.timeline.canlog"
            write_test_canlog(cl_path, ["CAN0"], chunks)
            tl_cl_doc = _minimal_timeline(
                recorded_to_ms=3000,
                can_frames=[],
                can_log={
                    "format": 1,
                    "max_bytes": 67108864,
                    "total_frames": 2600,
                    "retained_frames": 2600,
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "oldest_seq": 1,
                    "latest_seq": 2600,
                    "oldest_ms": 1.0,
                    "latest_ms": 2600.0,
                },
            )
            tl_cl_path.write_text(json.dumps(tl_cl_doc), encoding="utf-8")

            # Legacy inline timeline with the exact same 2600 frames except last frame modified!
            inline_frames = [
                {
                    "at_ms": float(c * 10 + k + 1),
                    "network": "CAN0",
                    "id": 0x100 + (k % 2),
                    "extended": False,
                    "dlc": 2,
                    "data": bytes([c & 0xFF, k]).hex().upper(),
                }
                for c in range(260)
                for k in range(10)
            ]
            inline_frames[-1]["data"] = "FFFF"
            tl_inline = Timeline.from_dict(_minimal_timeline(recorded_to_ms=3000, can_frames=inline_frames))

            with Timeline.load(tl_cl_path) as tl_cl:
                d = tl_cl.diff(tl_inline)
                self.assertFalse(d["identical"])
                self.assertEqual(d["can"]["source_before"], "can_log")
                self.assertEqual(d["can"]["source_after"], "inline_preview")
                self.assertEqual(d["can"]["total_before"], 1)
                self.assertEqual(d["can"]["total_after"], 1)
                self.assertFalse(d["can"]["requested_evicted_before"])
                self.assertFalse(d["can"]["requested_evicted_after"])

                # Symmetric direction (inline before, can_log after)
                d_rev = tl_inline.diff(tl_cl)
                self.assertFalse(d_rev["identical"])
                self.assertEqual(d_rev["can"]["source_before"], "inline_preview")
                self.assertEqual(d_rev["can"]["source_after"], "can_log")
                self.assertEqual(d_rev["can"]["total_before"], 1)
                self.assertEqual(d_rev["can"]["total_after"], 1)

    def test_timeline_can_j1939_messages_and_detail_with_sidecar_and_inline_error(self) -> None:
        bam_payload = bytes(range(0x10, 0x10 + 20))
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "bam.timeline.json"
            cl_path = tmp_dir / "bam.timeline.canlog"
            write_test_canlog(
                cl_path,
                ["CAN1", "CAN2"],
                [
                    [
                        _RawFrame(at_ns=1_000_000, net_idx=0, can_id=0x1CECFF21, extended=True, dlc=8,
                                  data=bytes([0x20, 0x14, 0x00, 0x03, 0xFF, 0xCA, 0xFE, 0x00])),
                        _RawFrame(at_ns=4_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                                  data=bytes([0x01]) + bam_payload[0:7]),
                    ],
                    [
                        _RawFrame(at_ns=6_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                                  data=bytes([0x02]) + bam_payload[7:14]),
                        _RawFrame(at_ns=8_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                                  data=bytes([0x03]) + bam_payload[14:20] + b"\xFF"),
                    ],
                ],
            )
            tl_doc = _minimal_timeline(
                recorded_to_ms=20,
                can_frames=[],
                can_log={
                    "format": 1,
                    "max_bytes": 67108864,
                    "total_frames": 4,
                    "retained_frames": 4,
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "oldest_seq": 1,
                    "latest_seq": 4,
                    "oldest_ms": 1.0,
                    "latest_ms": 8.0,
                },
            )
            tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")

            with Timeline.load(tl_path) as tl:
                res = tl.can_j1939_messages(pgn=0xFECA)
                self.assertEqual(len(res["items"]), 1)
                self.assertEqual(res["items"][0]["data"], bam_payload.hex().upper())
                self.assertEqual(res["items"][0]["length"], 20)
                self.assertEqual(res["items"][0]["transport"], "bam")
                self.assertEqual(res["items"][0]["status"], "complete")

                det = tl.can_j1939_message_detail(1)
                self.assertTrue(det["found"])
                self.assertEqual([cf["frame"]["seq"] for cf in det["frames"]], [1, 2, 3, 4])

            # Inline-only timeline must fail cleanly (never duplicate TP state machine in Python).
            tl_inline = Timeline.from_dict(_minimal_timeline(recorded_to_ms=20, can_frames=[]))
            with self.assertRaises(TimelineError):
                tl_inline.can_j1939_messages()
            with self.assertRaises(TimelineError):
                tl_inline.can_j1939_message_detail(1)

    def test_can_id_prefix_parity_between_canlog_and_inline_timeline(self) -> None:
        """Arch F6: can_id_prefix matches identical 3-rule results on C++ .canlog and inline timeline."""
        raw_frames = [
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x123, extended=False, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x012, extended=False, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=30_000_000, net_idx=0, can_id=0x01234567, extended=True, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=40_000_000, net_idx=0, can_id=0x00123456, extended=True, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x00000012, extended=True, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=60_000_000, net_idx=0, can_id=0x456, extended=False, dlc=2, data=b"\x01\x02"),
        ]
        inline_frames = [
            {
                "at_ms": fr.at_ns / 1_000_000.0,
                "network": "CAN0",
                "id": fr.can_id,
                "extended": fr.extended,
                "dlc": fr.dlc,
                "data": fr.data.hex().upper(),
            }
            for fr in raw_frames
        ]
        tl_inline = Timeline.from_dict(_minimal_timeline(recorded_to_ms=60, can_frames=inline_frames))

        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "prefix.timeline.json"
            canlog_path = pathlib.Path(tmp) / "prefix.timeline.canlog"
            write_test_canlog(canlog_path, ["CAN0"], [raw_frames])
            tl_doc = _minimal_timeline(
                recorded_to_ms=60,
                can_frames=[],
                can_log={
                    "format": 1,
                    "max_bytes": 67108864,
                    "total_frames": len(raw_frames),
                    "retained_frames": len(raw_frames),
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "oldest_seq": 1,
                    "latest_seq": len(raw_frames),
                    "oldest_ms": 10.0,
                    "latest_ms": 60.0,
                },
            )
            tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")

            cases = [
                ({"can_id_prefix": "123"}, [1, 3, 4]),
                ({"can_id_prefix": "0123"}, [1, 3]),
                ({"can_id_prefix": "01"}, [2, 3]),
                ({"can_id_prefix": "0000001"}, [5]),
                ({"can_id_prefix": "12", "extended": False}, [1, 2]),
                ({"can_id_prefix": "800", "extended": False}, []),
                ({"can_id_prefix": "ZZZ"}, []),
            ]
            with Timeline.load(tl_path) as tl_canlog:
                for kwargs, expected_seqs in cases:
                    r_log = tl_canlog.can_frames(**kwargs)
                    r_inl = tl_inline.can_frames(**kwargs)
                    self.assertEqual([it["seq"] for it in r_log["items"]], expected_seqs, kwargs)
                    self.assertEqual([it["seq"] for it in r_inl["items"]], expected_seqs, kwargs)
                    b_log = tl_canlog.can_buckets(bucket_count=6, **kwargs)
                    b_inl = tl_inline.can_buckets(bucket_count=6, **kwargs)
                    self.assertEqual(sum(b["count"] for b in b_log["buckets"]), len(expected_seqs), kwargs)
                    self.assertEqual(sum(b["count"] for b in b_inl["buckets"]), len(expected_seqs), kwargs)

    def test_can_id_prefix_and_pgn_prefix_reject_nul_bytes(self) -> None:
        raw_frames = [
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\x01" * 8),
            _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x123, extended=False, dlc=2, data=b"\x02\x03"),
        ]
        inline_frames = [
            {
                "at_ms": fr.at_ns / 1_000_000.0,
                "network": "CAN0",
                "id": fr.can_id,
                "extended": fr.extended,
                "dlc": fr.dlc,
                "data": fr.data.hex().upper(),
            }
            for fr in raw_frames
        ]
        tl_inline = Timeline.from_dict(_minimal_timeline(recorded_to_ms=30, can_frames=inline_frames))

        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "nul.timeline.json"
            canlog_path = pathlib.Path(tmp) / "nul.timeline.canlog"
            write_test_canlog(canlog_path, ["CAN0"], [raw_frames])
            tl_doc = _minimal_timeline(
                recorded_to_ms=30,
                can_frames=[],
                can_log={
                    "format": 1,
                    "max_bytes": 67108864,
                    "total_frames": len(raw_frames),
                    "retained_frames": len(raw_frames),
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "oldest_seq": 1,
                    "latest_seq": len(raw_frames),
                    "oldest_ms": 10.0,
                    "latest_ms": 20.0,
                },
            )
            tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")

            with Timeline.load(tl_path) as tl_canlog:
                self.assertEqual([it["id"] for it in tl_canlog.can_frames(can_id_prefix="18F")["items"]], [0x18F00400])
                self.assertEqual([it["pgn"] for it in tl_canlog.can_j1939_messages(pgn_prefix="F00")["items"]], [0xF004])

                for bad_can in ("\x00", "18F\x00XYZ", " \x00 "):
                    with self.assertRaises(TimelineError, msg=f"canlog can_frames({bad_can!r})"):
                        tl_canlog.can_frames(can_id_prefix=bad_can)
                    with self.assertRaises(TimelineError, msg=f"canlog can_buckets({bad_can!r})"):
                        tl_canlog.can_buckets(can_id_prefix=bad_can, bucket_count=3)
                    with self.assertRaises(TimelineError, msg=f"inline can_frames({bad_can!r})"):
                        tl_inline.can_frames(can_id_prefix=bad_can)
                    with self.assertRaises(TimelineError, msg=f"inline can_buckets({bad_can!r})"):
                        tl_inline.can_buckets(can_id_prefix=bad_can, bucket_count=3)
                    with self.assertRaises(TimelineError, msg=f"canlog can_frames pgn_prefix({bad_can!r})"):
                        tl_canlog.can_frames(pgn_prefix=bad_can)
                    with self.assertRaises(TimelineError, msg=f"canlog can_buckets pgn_prefix({bad_can!r})"):
                        tl_canlog.can_buckets(pgn_prefix=bad_can, bucket_count=3)
                    with self.assertRaises(TimelineError, msg=f"inline can_frames pgn_prefix({bad_can!r})"):
                        tl_inline.can_frames(pgn_prefix=bad_can)
                    with self.assertRaises(TimelineError, msg=f"inline can_buckets pgn_prefix({bad_can!r})"):
                        tl_inline.can_buckets(pgn_prefix=bad_can, bucket_count=3)

                # Positive pgn_prefix parity between canlog sidecar and inline timeline fallback
                self.assertEqual([it["id"] for it in tl_canlog.can_frames(pgn_prefix="F00")["items"]], [0x18F00400])
                self.assertEqual([it["id"] for it in tl_inline.can_frames(pgn_prefix="F00")["items"]], [0x18F00400])
                self.assertEqual(
                    sum(b["count"] for b in tl_canlog.can_buckets(pgn_prefix="F00", bucket_count=2)["buckets"]),
                    1,
                )
                self.assertEqual(
                    sum(b["count"] for b in tl_inline.can_buckets(pgn_prefix="F00", bucket_count=2)["buckets"]),
                    1,
                )
                self.assertEqual(tl_canlog.can_frames(pgn_prefix="F00", extended=False)["items"], [])
                self.assertEqual(tl_inline.can_frames(pgn_prefix="F00", extended=False)["items"], [])

                for bad_pgn in ("\x00", "F00\x00XYZ", " \x00 "):
                    with self.assertRaises(TimelineError, msg=f"canlog can_j1939_messages({bad_pgn!r})"):
                        tl_canlog.can_j1939_messages(pgn_prefix=bad_pgn)

    def test_run_attributed_sidecar_verification_same_size_swap_and_zero_frame_distinction(self) -> None:
        """Run-attributed Timeline requires can_log bytes+sha256, rejects pre-first-read swaps, and distinguishes 0-frame CAN runs."""
        from unittest import mock

        from vehicle_sil_control import can_log as can_log_mod

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "attr.timeline.json"
            canlog_path = tmp_dir / "attr.timeline.canlog"

            # 1. Valid Run A .canlog vs same-size, same-retention Run B .canlog (only frame payload differs!).
            frames_a = [
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\x11" * 8),
                _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\x22" * 8),
            ]
            frames_b = [
                _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\xAA" * 8),
                _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x18F00400, extended=True, dlc=8, data=b"\xBB" * 8),
            ]
            write_test_canlog(canlog_path, ["J1939_CAN"], [frames_a])
            bytes_a = canlog_path.read_bytes()
            sha_a = hashlib.sha256(bytes_a).hexdigest()

            alt_canlog = tmp_dir / "alt.canlog"
            write_test_canlog(alt_canlog, ["J1939_CAN"], [frames_b])
            bytes_b = alt_canlog.read_bytes()
            self.assertEqual(len(bytes_a), len(bytes_b))
            self.assertNotEqual(bytes_a, bytes_b)

            can_meta_a = {
                "format": 1,
                "max_bytes": 67108864,
                "total_frames": 2,
                "retained_frames": 2,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 2,
                "oldest_ms": 10.0,
                "latest_ms": 20.0,
                "bytes": len(bytes_a),
                "sha256": sha_a,
            }
            raw_json_a = json.dumps(_minimal_timeline(recorded_to_ms=30, can_log=can_meta_a)).encode("utf-8")
            tl_path.write_bytes(raw_json_a)

            # Valid Run-attributed Timeline opens .canlog lazily on CAN query and closes cleanly on __exit__.
            with Timeline._from_verified_bytes(bytearray(raw_json_a), source_path=tl_path, require_sidecar_hash=True) as tl_ok:
                self.assertIsNone(tl_ok._can_log_reader)
                self.assertEqual(tl_ok.stats()["total"], 0)
                self.assertIsNone(tl_ok._can_log_reader)
                items = tl_ok.can_frames()["items"]
                self.assertEqual([it["data"] for it in items], ["11" * 8, "22" * 8])
                self.assertIsNotNone(tl_ok._can_log_reader)
            self.assertIsNone(tl_ok._can_log_reader)

            # Pre-first-CAN-read swap of .canlog to same-size, same-retention Run B .canlog:
            # Non-CAN JSON queries still succeed, while CAN read rejects via SHA-256 mismatch!
            with Timeline._from_verified_bytes(bytearray(raw_json_a), source_path=tl_path, require_sidecar_hash=True) as tl_swapped:
                os.replace(alt_canlog, canlog_path)
                self.assertEqual(tl_swapped.stats()["total"], 0)
                self.assertEqual(tl_swapped.events()["total"], 0)
                self.assertEqual(tl_swapped.window(from_ms=0.0, to_ms=30.0, include_can=False)["series"], [])
                with self.assertRaisesRegex(TimelineError, "mismatched CAN log sidecar"):
                    tl_swapped.can_frames()

            # 2. Missing bytes/sha256 in can_log: Run-attributed handle rejects with "unverified CAN log sidecar"
            #    without touching native CanLogReader, while offline Timeline.load() stays legacy-compatible!
            write_test_canlog(canlog_path, ["J1939_CAN"], [frames_a])
            legacy_meta = {k: v for k, v in can_meta_a.items() if k not in ("bytes", "sha256")}
            raw_legacy = json.dumps(_minimal_timeline(recorded_to_ms=30, can_log=legacy_meta)).encode("utf-8")
            tl_path.write_bytes(raw_legacy)

            with mock.patch.object(can_log_mod, "CanLogReader", side_effect=AssertionError("must not open unverified sidecar")):
                with Timeline._from_verified_bytes(bytearray(raw_legacy), source_path=tl_path, require_sidecar_hash=True) as tl_unver:
                    self.assertEqual(tl_unver.stats()["total"], 0)
                    with self.assertRaisesRegex(TimelineError, "unverified CAN log sidecar"):
                        tl_unver.can_frames()

            with Timeline.load(tl_path) as tl_offline:
                self.assertEqual(len(tl_offline.can_frames()["items"]), 2)

            # 3. Genuine 0-frame CAN run (valid .canlog with 0 frames + bytes/sha256) succeeds and is
            #    distinct from missing, incomplete, unverified, and mismatched sidecars.
            tl_zero_path = tmp_dir / "zero.timeline.json"
            can_zero_path = tmp_dir / "zero.timeline.canlog"
            write_test_canlog(can_zero_path, ["J1939_CAN"], [])
            zero_bytes = can_zero_path.read_bytes()
            zero_meta = {
                "format": 1,
                "max_bytes": 67108864,
                "total_frames": 0,
                "retained_frames": 0,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 0,
                "latest_seq": 0,
                "oldest_ms": None,
                "latest_ms": None,
                "bytes": len(zero_bytes),
                "sha256": hashlib.sha256(zero_bytes).hexdigest(),
            }
            raw_zero = json.dumps(_minimal_timeline(recorded_to_ms=30, can_log=zero_meta)).encode("utf-8")
            tl_zero_path.write_bytes(raw_zero)
            with Timeline._from_verified_bytes(bytearray(raw_zero), source_path=tl_zero_path, require_sidecar_hash=True) as tl_zero:
                self.assertEqual(tl_zero.can_frames()["items"], [])
                self.assertEqual(tl_zero.can_summary()["retention"]["total_frames"], 0)

            # Unclean-close 0-frame sidecar -> incomplete/corrupted.
            write_test_canlog(can_zero_path, ["J1939_CAN"], [], write_footer=False)
            with Timeline._from_verified_bytes(bytearray(raw_zero), source_path=tl_zero_path, require_sidecar_hash=True) as tl_zero_bad:
                with self.assertRaisesRegex(TimelineError, "incomplete or corrupted CAN log sidecar"):
                    tl_zero_bad.can_frames()

            # Missing 0-frame sidecar -> missing sibling (never treated as 0 frames).
            can_zero_path.unlink()
            with Timeline._from_verified_bytes(bytearray(raw_zero), source_path=tl_zero_path, require_sidecar_hash=True) as tl_zero_miss:
                with self.assertRaisesRegex(TimelineError, "missing sibling CAN log sidecar"):
                    tl_zero_miss.can_frames()

            # 4. Undeclared can_log with stale .canlog beside it: never probed or opened.
            tl_undecl_path = tmp_dir / "undecl_attr.timeline.json"
            write_test_canlog(tmp_dir / "undecl_attr.timeline.canlog", ["J1939_CAN"], [frames_a])
            raw_undecl = json.dumps(_minimal_timeline(recorded_to_ms=30)).encode("utf-8")
            tl_undecl_path.write_bytes(raw_undecl)
            with mock.patch.object(can_log_mod, "CanLogReader", side_effect=AssertionError("must not probe undeclared .canlog")):
                with Timeline._from_verified_bytes(bytearray(raw_undecl), source_path=tl_undecl_path, require_sidecar_hash=True) as tl_u:
                    self.assertIsNone(tl_u.can_log_path)
                    self.assertEqual(tl_u.can_frames()["items"], [])


if __name__ == "__main__":
    unittest.main()
