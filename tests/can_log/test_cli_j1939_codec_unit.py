# SPDX-License-Identifier: MIT
"""Unit tests for offline `timeline j1939` and `--codec` CLI (PR A1, `python -S` safe)."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import pathlib
import struct
import subprocess
import sys
import tempfile
import unittest
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_CONTROL_SERVER_TESTS = _REPO_ROOT / "tests" / "control_server"
_CODEC_TEST_YAML = _REPO_ROOT / "tests" / "j1939" / "codec" / "codec_test_messages.yaml"

for _p in (str(_PYTHON_DIR), str(_CONTROL_SERVER_TESTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from test_can_log_unit import _RawFrame, write_test_canlog  # noqa: E402
from vehicle_sil_control.can_log import CanLogReader  # noqa: E402

_RAW_DBC = """\
BO_ 256 EngineRaw: 8 Engine
 SG_ Speed : 0|16@1+ (0.125,0) [0|8000] "rpm" Cab
 SG_ InvTemp : 16|8@1+ (-0.5,100) [-25|100] "C" Cab
 SG_ Gear : 24|4@1+ (1,0) [0|0] "" Cab
VAL_ 256 Gear 0 "Park" 1 "Reverse" 2 "Neutral" 3 "Drive" ;
"""

# 20-byte J1939 DBC matching `Wide` (PGN 0x1FF20, 20 B) + `PropA20` (PGN 0xEF00, 20 B)
# with >8-byte signals, 64-bit unsigned `Total`, and negative-scale `Decline`.
_WIDE_CAN_ID = 0x80000000 | 0x19FF20FE  # DP=1, PF=0xFF, PS=0x20 -> PGN 0x1FF20, SA=0xFE (wildcard)
_PROPA_CAN_ID = 0x80000000 | 0x18EF2180  # PDU1 PGN 0xEF00, DA=0x21, SA=0x80
_J1939_20B_DBC = f"""\
BO_ {_WIDE_CAN_ID} WideDbc: 20 Ecu
 SG_ Distance : 0|32@1+ (0.005,0) [0|20000000] "km" Vector__XXX
 SG_ Total : 64|64@1+ (1,0) [0|0] "" Vector__XXX
 SG_ Delta : 128|24@1- (1,0) [-8388608|8388607] "" Vector__XXX
 SG_ CustomInv : 152|8@1+ (-0.5,125) [-2.5|125] "C" Vector__XXX
BO_ {_PROPA_CAN_ID} PropA20: 20 Ecu
 SG_ Head : 0|8@1+ (1,0) [0|250] "" Vector__XXX
 SG_ Tail : 144|16@1+ (0.125,0) [0|8000] "rpm" Vector__XXX
BA_ "ProtocolType" "J1939";
BA_ "VFrameFormat" BO_ {_WIDE_CAN_ID} 3;
BA_ "VFrameFormat" BO_ {_PROPA_CAN_ID} 3;
"""

_MULTIPLEX_DBC = """\
BO_ 300 MuxMsg: 8 Ecu
 SG_ Sel M : 0|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ A m0 : 8|8@1+ (1,0) [0|255] "" Vector__XXX
"""


def _minimal_timeline(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "vehicle_sil_timeline": 2,
        "vehicle_sil": "0.10.0",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenario.yaml",
            "name": "cli_j1939_codec",
            "status": "passed",
            "over_at_ms": 200,
            "end_ms": None,
        },
        "recorded_to_ms": 200,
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


def _build_wide_payload() -> tuple[bytes, int]:
    """Build a 20-byte payload for `Wide` (0x1FF20) with exact 64-bit value > 2^53."""
    big_total = (1 << 53) + 1  # 9007199254740993 (exceeds IEEE-754 double exact int range)
    distance_raw = 123456  # * 0.005 = 617.28 km
    delta_raw_u24 = (-42) & 0xFFFFFF  # signed 24-bit -42
    custom_raw = 100  # for DBC CustomInv: 100 * -0.5 + 125 = 75.0 C; for YAML Wide.custom: 100
    payload = bytearray(20)
    struct.pack_into("<I", payload, 0, distance_raw)
    struct.pack_into("<Q", payload, 8, big_total)
    payload[16] = delta_raw_u24 & 0xFF
    payload[17] = (delta_raw_u24 >> 8) & 0xFF
    payload[18] = (delta_raw_u24 >> 16) & 0xFF
    payload[19] = custom_raw
    return bytes(payload), big_total


def _build_inverted_payload() -> tuple[bytes, int, int]:
    """Build a 20-byte payload for `Inverted` (0xFF12) with negative-scale 64-bit signals."""
    big_u = (1 << 54) + 7
    big_s = -((1 << 55) + 9)
    payload = bytearray(20)
    payload[0] = 50  # declining: 50 * -0.5 + 125 = 100.0
    payload[1] = 10  # inverted_j1939: 10 * -1 + 250 = 240.0
    # bias (12-bit signed at bit 16, scale -1/4, offset 10): raw = -40 -> (-40)*(-0.25)+10 = 20.0
    bias_u12 = (-40) & 0xFFF
    payload[2] = bias_u12 & 0xFF
    payload[3] = (bias_u12 >> 8) & 0x0F
    struct.pack_into("<Q", payload, 4, big_u)
    struct.pack_into("<q", payload, 12, big_s)
    return bytes(payload), big_u, big_s


def _tp_cm_bam(pgn: int, total_bytes: int, packets: int) -> bytes:
    return bytes([
        0x20,
        total_bytes & 0xFF,
        (total_bytes >> 8) & 0xFF,
        packets,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])


def _tp_cm_rts(pgn: int, total_bytes: int, packets: int, max_pkts: int = 0xFF) -> bytes:
    return bytes([
        0x10,
        total_bytes & 0xFF,
        (total_bytes >> 8) & 0xFF,
        packets,
        max_pkts,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])


def _tp_cm_cts(pgn: int, num_pkts: int, next_seq: int) -> bytes:
    return bytes([
        0x11,
        num_pkts,
        next_seq,
        0xFF,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])


def _tp_cm_abort(pgn: int, reason: int) -> bytes:
    return bytes([
        0xFF,
        reason,
        0xFF,
        0xFF,
        0xFF,
        pgn & 0xFF,
        (pgn >> 8) & 0xFF,
        (pgn >> 16) & 0xFF,
    ])


def _tp_dt_frames(payload: bytes) -> list[bytes]:
    out: list[bytes] = []
    seq = 1
    for off in range(0, len(payload), 7):
        chunk = payload[off : off + 7]
        if len(chunk) < 7:
            chunk = chunk + b"\xFF" * (7 - len(chunk))
        out.append(bytes([seq]) + chunk)
        seq += 1
    return out


class TestCliJ1939AndCodecOffline(unittest.TestCase):
    """End-to-end tests for `timeline j1939` and `--codec` on `timeline can`/`timeline j1939`."""

    def _run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        """Runs the CLI in-process; the real `python -S` process is the smoke test below."""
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

    def _run_cli_python_s(self, *args: str) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        return subprocess.run(
            [sys.executable, "-S", "-m", "vehicle_sil_control", *args], env=env, capture_output=True, text=True, timeout=30
        )

    def _make_recording(self, tmp_dir: pathlib.Path) -> dict[str, Any]:
        """Create a paired `.canlog` + `.timeline.json` with raw, single, 20 B BAM, and aborted RTS/CTS."""
        wide_payload, big_total = _build_wide_payload()
        wide_dts = _tp_dt_frames(wide_payload)
        inv_payload, big_u, big_s = _build_inverted_payload()
        inv_dts = _tp_dt_frames(inv_payload)

        # Sequence numbers in this recording (1-based):
        #  1: CAN1 raw 11-bit id=0x100 (Speed=200.0 rpm, InvTemp=0.0 C, Gear=3 "Drive")
        #  2: CAN1 single-frame J1939 PGN 0xF004 SA=0x00
        #  3: CAN1 Wide BAM TP.CM (PGN 0x1FF20, 20 B, 3 pkts, SA=0x21)     <- first_seq = 3
        #  4: CAN2 decoy TP.DT SA=0x21 (must NOT mix into CAN1 BAM!)
        #  5: CAN1 Wide BAM TP.DT #1
        #  6: CAN1 Wide BAM TP.DT #2
        #  7: CAN2 decoy single-frame SA=0x21
        #  8: CAN1 Wide BAM TP.DT #3                                        <- last_seq = 8
        #  9: CAN1 Aborted RTS/CTS RTS (PGN 0xEF00, 20 B, SA=0x80, DA=0x21) <- first_seq = 9
        # 10: CAN1 Aborted RTS/CTS CTS (SA=0x21 -> DA=0x80)
        # 11: CAN1 Aborted RTS/CTS DT #1 (SA=0x80 -> DA=0x21)
        # 12: CAN1 Aborted RTS/CTS Abort from sender (SA=0x80 -> DA=0x21, reason=1)
        # 13: CAN1 Inverted BAM TP.CM (PGN 0xFF12, 20 B, 3 pkts, SA=0x21)   <- first_seq = 13
        # 14: CAN1 Inverted BAM TP.DT #1
        # 15: CAN1 Inverted BAM TP.DT #2
        # 16: CAN1 Inverted BAM TP.DT #3
        chunk0 = [
            # seq 1: raw 11-bit frame on CAN1
            _RawFrame(
                at_ns=10_000_000,
                net_idx=0,
                can_id=0x100,
                extended=False,
                dlc=8,
                data=bytes.fromhex("4006C80300000000"),
            ),
            # seq 2: single-frame J1939 PGN 0xF004 SA=0x00
            _RawFrame(
                at_ns=20_000_000,
                net_idx=0,
                can_id=0x0CF00400,
                extended=True,
                dlc=8,
                data=bytes.fromhex("0000004006000000"),
            ),
            # seq 3: Wide BAM TP.CM
            _RawFrame(
                at_ns=30_000_000,
                net_idx=0,
                can_id=0x1CECFF21,
                extended=True,
                dlc=8,
                data=_tp_cm_bam(0x1FF20, 20, 3),
            ),
            # seq 4: CAN2 decoy TP.DT same SA=0x21
            _RawFrame(
                at_ns=31_000_000,
                net_idx=1,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=bytes([0x01, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x00, 0x00]),
            ),
            # seq 5: Wide BAM TP.DT #1
            _RawFrame(
                at_ns=32_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=wide_dts[0],
            ),
            # seq 6: Wide BAM TP.DT #2
            _RawFrame(
                at_ns=34_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=wide_dts[1],
            ),
            # seq 7: CAN2 decoy single frame
            _RawFrame(
                at_ns=35_000_000,
                net_idx=1,
                can_id=0x18FEF121,
                extended=True,
                dlc=8,
                data=b"\xBB" * 8,
            ),
            # seq 8: Wide BAM TP.DT #3
            _RawFrame(
                at_ns=36_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=wide_dts[2],
            ),
        ]
        chunk1 = [
            # seq 9: Aborted RTS/CTS RTS (PGN 0xEF00, 20 B, SA=0x80 -> DA=0x21)
            _RawFrame(
                at_ns=60_000_000,
                net_idx=0,
                can_id=0x1CEC2180,
                extended=True,
                dlc=8,
                data=_tp_cm_rts(0xEF00, 20, 3),
            ),
            # seq 10: CTS from responder (SA=0x21 -> DA=0x80)
            _RawFrame(
                at_ns=62_000_000,
                net_idx=0,
                can_id=0x1CEC8021,
                extended=True,
                dlc=8,
                data=_tp_cm_cts(0xEF00, 3, 1),
            ),
            # seq 11: DT #1 from sender (SA=0x80 -> DA=0x21)
            _RawFrame(
                at_ns=64_000_000,
                net_idx=0,
                can_id=0x1CEB2180,
                extended=True,
                dlc=8,
                data=bytes([0x01, 0x2A, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
            ),
            # seq 12: Abort from sender (SA=0x80 -> DA=0x21, reason=1)
            _RawFrame(
                at_ns=66_000_000,
                net_idx=0,
                can_id=0x1CEC2180,
                extended=True,
                dlc=8,
                data=_tp_cm_abort(0xEF00, 1),
            ),
            # seq 13..16: Inverted 20-byte BAM (PGN 0xFF12, SA=0x21)
            _RawFrame(
                at_ns=90_000_000,
                net_idx=0,
                can_id=0x1CECFF21,
                extended=True,
                dlc=8,
                data=_tp_cm_bam(0xFF12, 20, 3),
            ),
            _RawFrame(
                at_ns=92_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=inv_dts[0],
            ),
            _RawFrame(
                at_ns=94_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=inv_dts[1],
            ),
            _RawFrame(
                at_ns=96_000_000,
                net_idx=0,
                can_id=0x1CEBFF21,
                extended=True,
                dlc=8,
                data=inv_dts[2],
            ),
        ]

        canlog_path = tmp_dir / "run.timeline.canlog"
        tl_path = tmp_dir / "run.timeline.json"
        write_test_canlog(canlog_path, ["CAN1", "CAN2"], [chunk0, chunk1])
        contract = _can_log_contract_for(canlog_path)
        tl_doc = _minimal_timeline(can_frames=[], can_log=contract)
        tl_path.write_text(json.dumps(tl_doc), encoding="utf-8")

        raw_dbc = tmp_dir / "raw.dbc"
        raw_dbc.write_text(_RAW_DBC, encoding="utf-8")
        j1939_dbc = tmp_dir / "wide20.dbc"
        j1939_dbc.write_text(_J1939_20B_DBC, encoding="utf-8")

        return {
            "canlog": canlog_path,
            "timeline": tl_path,
            "raw_dbc": raw_dbc,
            "j1939_dbc": j1939_dbc,
            "wide_payload": wide_payload,
            "wide_first_seq": 3,
            "aborted_first_seq": 9,
            "inverted_first_seq": 13,
            "big_total": big_total,
            "big_u": big_u,
            "big_s": big_s,
        }

    def test_python_s_import_and_help_safety_and_pgn_contrast(self) -> None:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys, vehicle_sil_control._cli_can, vehicle_sil_control.__main__; "
                "assert 'grpc' not in sys.modules and 'yaml' not in sys.modules "
                "and 'vehicle_sil_control.client' not in sys.modules "
                "and 'vehicle_sil_control._native_can_log' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

        # One real `python -S` process (no site-packages) must serve the CLI; the rest run in-process.
        r_s = self._run_cli_python_s("timeline", "j1939", "--help")
        self.assertEqual(r_s.returncode, 0, r_s.stderr)
        self.assertEqual(r_s.stdout, self._run_cli("timeline", "j1939", "--help").stdout)

        for help_args in (
            ("timeline", "--help"),
            ("timeline", "can", "--help"),
        ):
            r = self._run_cli(*help_args)
            self.assertEqual(r.returncode, 0, f"{help_args}: {r.stderr}")

        can_help = self._run_cli("timeline", "can", "--help").stdout
        self.assertIn("timeline j1939", can_help)
        self.assertIn("0xEC00", can_help)
        self.assertIn("--codec", can_help)
        self.assertIn("--dbc-mode", can_help)

        j1939_help = self._run_cli("timeline", "j1939", "--help").stdout
        self.assertIn("timeline can --pgn", j1939_help)
        self.assertIn("--detail", j1939_help)
        self.assertIn("--full-data", j1939_help)
        self.assertIn("--codec", j1939_help)
        self.assertIn("--dbc-mode", j1939_help)

    def test_20b_bam_list_compact_detail_and_dbc_decode_under_python_s(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))
            expected_wide_hex = fx["wide_payload"].hex().upper()

            # Test against BOTH `.timeline.json` (verified sidecar) AND direct `.canlog`.
            for target in (str(fx["timeline"]), str(fx["canlog"])):
                # 1. List mode filtered by reconstructed original PGN 0x1FF20 + bare --codec (single --network).
                r_list = self._run_cli(
                    "timeline",
                    "j1939",
                    target,
                    "--network",
                    "CAN1",
                    "--pgn",
                    "0x1FF20",
                    "--codec",
                    str(fx["j1939_dbc"]),
                    "--json",
                )
                self.assertEqual(r_list.returncode, 0, r_list.stderr)
                data = json.loads(r_list.stdout)
                self.assertEqual(len(data["items"]), 1)
                item = data["items"][0]
                self.assertEqual(item["seq"], fx["wide_first_seq"])
                self.assertEqual(item["first_seq"], fx["wide_first_seq"])
                self.assertEqual(item["last_seq"], 8)
                self.assertEqual(item["transport"], "bam")
                self.assertEqual(item["status"], "complete")
                self.assertEqual(item["pgn"], 0x1FF20)
                self.assertEqual(item["length"], 20)
                self.assertEqual(item["expected_length"], 20)
                self.assertEqual(item["frame_count"], 4)
                # Compact list payload: >16 B full `data` omitted, `data_preview` capped to 16 B (32 hex chars).
                self.assertNotIn("frames", item)
                self.assertNotIn("data", item)
                self.assertTrue(item["data_truncated"])
                self.assertEqual(item["data_preview"], expected_wide_hex[:32])
                # Decoded against FULL 20-byte payload BEFORE compacting!
                dec = item["decoded"]
                self.assertEqual(dec["status"], "decoded")
                self.assertTrue(dec["matched"])
                sigs = {s["name"]: s for s in dec["signals"]}
                self.assertAlmostEqual(sigs["Distance"]["physical"], 617.28, places=6)
                self.assertEqual(sigs["Total"]["raw"], str(fx["big_total"]))
                self.assertEqual(sigs["Total"]["raw_hex"], hex(fx["big_total"]))
                self.assertIsInstance(sigs["Total"]["raw_min"], str)
                self.assertIsInstance(sigs["Total"]["raw_max"], str)
                self.assertEqual(sigs["Delta"]["raw"], "-42")
                self.assertEqual(sigs["Delta"]["physical"], -42.0)
                # Negative scale signal at byte 19 (>8 B): 100 * -0.5 + 125 = 75.0 C.
                self.assertEqual(sigs["CustomInv"]["raw"], "100")
                self.assertEqual(sigs["CustomInv"]["physical"], 75.0)

                # 2. `--full-data` explicitly retains full 20-byte `data` in list mode.
                r_full = self._run_cli(
                    "timeline",
                    "j1939",
                    target,
                    "--network",
                    "CAN1",
                    "--pgn",
                    "0x1FF20",
                    "--full-data",
                    "--json",
                )
                self.assertEqual(r_full.returncode, 0, r_full.stderr)
                full_item = json.loads(r_full.stdout)["items"][0]
                self.assertEqual(full_item["data"], expected_wide_hex)
                self.assertFalse(full_item["data_truncated"])
                self.assertEqual(full_item["data_preview"], expected_wide_hex[:32])

                # 3. Detail mode using canonical `first_seq` handle from list mode.
                r_det = self._run_cli(
                    "timeline",
                    "j1939",
                    target,
                    "--detail",
                    str(item["first_seq"]),
                    "--codec",
                    f"CAN1={fx['j1939_dbc']}",
                    "--json",
                )
                self.assertEqual(r_det.returncode, 0, r_det.stderr)
                det = json.loads(r_det.stdout)
                self.assertTrue(det["found"])
                self.assertFalse(det["evicted"])
                self.assertFalse(det["partial_frames_evicted"])
                self.assertEqual(det["message"]["data"], expected_wide_hex)
                self.assertEqual(det["message"]["status"], "complete")
                self.assertEqual(det["message"]["abort_reason"], 0)
                # Exactly 4 chronological constituent raw frames (CAN2 decoys excluded).
                frames = det["frames"]
                self.assertEqual(len(frames), 4)
                self.assertEqual([f["frame"]["seq"] for f in frames], [3, 5, 6, 8])
                self.assertEqual([f["role"] for f in frames], ["bam", "dt", "dt", "dt"])
                self.assertEqual([f["tp_seq"] for f in frames], [None, 1, 2, 3])
                self.assertTrue(all(f["frame"]["network"] == "CAN1" for f in frames))
                self.assertTrue(all(f["direction"] == "initiator" for f in frames))
                for f in frames:
                    self.assertIn("retransmit", f)
                    self.assertIn("conflicting", f)
                    self.assertIn("bad_packet", f)
                    self.assertIn("at_ms", f["frame"])
                    self.assertIn("id_hex", f["frame"])
                    self.assertIn("dlc", f["frame"])
                    self.assertIn("data", f["frame"])
                # Detail decoded matches list decoded identically.
                self.assertEqual(det["decoded"], dec)

            # 4. Text output smoke checks for list and detail (with and without codec).
            r_list_txt = self._run_cli(
                "timeline", "j1939", str(fx["canlog"]), "--network", "CAN1", "--codec", str(fx["j1939_dbc"])
            )
            self.assertEqual(r_list_txt.returncode, 0, r_list_txt.stderr)
            self.assertIn("j1939_messages", r_list_txt.stdout)
            self.assertIn("WideDbc", r_list_txt.stdout)
            self.assertIn("transfer_incomplete", r_list_txt.stdout)

            r_det_txt = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--detail",
                str(fx["wide_first_seq"]),
                "--codec",
                f"CAN1={fx['j1939_dbc']}",
            )
            self.assertEqual(r_det_txt.returncode, 0, r_det_txt.stderr)
            self.assertIn(expected_wide_hex, r_det_txt.stdout)
            self.assertIn("role=bam", r_det_txt.stdout)
            self.assertIn("tp_seq=3", r_det_txt.stdout)
            self.assertIn("WideDbc", r_det_txt.stdout)

    def test_20b_bam_yaml_wide_and_inverted_if_pyyaml_installed(self) -> None:
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("PyYAML not installed in current interpreter")

        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))
            # Run without `-S` so PyYAML from site-packages is visible.
            r_wide = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--detail",
                str(fx["wide_first_seq"]),
                "--codec",
                f"CAN1={_CODEC_TEST_YAML}",
                "--json",
            )
            self.assertEqual(r_wide.returncode, 0, r_wide.stderr)
            det_wide = json.loads(r_wide.stdout)
            self.assertEqual(det_wide["decoded"]["status"], "decoded")
            self.assertEqual(det_wide["decoded"]["definition"]["name"], "Wide")
            sigs = {s["name"]: s for s in det_wide["decoded"]["signals"]}
            self.assertAlmostEqual(sigs["distance"]["physical"], 617.28, places=6)
            self.assertEqual(sigs["total"]["raw"], str(fx["big_total"]))
            self.assertEqual(sigs["total"]["raw_hex"], hex(fx["big_total"]))
            self.assertEqual(sigs["delta"]["raw"], "-42")
            self.assertEqual(sigs["custom"]["raw"], "100")

            # Negative-scale 64-bit unsigned & signed in `Inverted` (PGN 0xFF12, 20 B).
            r_inv = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--detail",
                str(fx["inverted_first_seq"]),
                "--codec",
                f"CAN1={_CODEC_TEST_YAML}",
                "--json",
            )
            self.assertEqual(r_inv.returncode, 0, r_inv.stderr)
            det_inv = json.loads(r_inv.stdout)
            self.assertEqual(det_inv["decoded"]["status"], "decoded")
            self.assertEqual(det_inv["decoded"]["definition"]["name"], "Inverted")
            isigs = {s["name"]: s for s in det_inv["decoded"]["signals"]}
            self.assertEqual(isigs["declining"]["physical"], 100.0)
            self.assertEqual(isigs["inverted_j1939"]["physical"], 240.0)
            self.assertEqual(isigs["bias"]["physical"], 20.0)
            self.assertEqual(isigs["big_unsigned"]["raw"], str(fx["big_u"]))
            self.assertEqual(isigs["big_signed"]["raw"], str(fx["big_s"]))

    def test_aborted_transfer_suppression_list_and_detail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))

            # List mode filtered by --status aborted_by_sender and --transport rts_cts.
            r_list = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--transport",
                "rts_cts",
                "--status",
                "aborted_by_sender",
                "--codec",
                f"CAN1={fx['j1939_dbc']}",
                "--json",
            )
            self.assertEqual(r_list.returncode, 0, r_list.stderr)
            items = json.loads(r_list.stdout)["items"]
            self.assertEqual(len(items), 1)
            ab = items[0]
            self.assertEqual(ab["first_seq"], fx["aborted_first_seq"])
            self.assertEqual(ab["status"], "aborted_by_sender")
            self.assertEqual(ab["abort_reason"], 1)
            self.assertEqual(ab["data"], "")
            self.assertFalse(ab["data_truncated"])
            # Physical values suppressed on incomplete/aborted transfer (Q3 parity).
            self.assertEqual(ab["decoded"]["status"], "transfer_incomplete")
            self.assertEqual(ab["decoded"]["transfer_status"], "aborted_by_sender")
            self.assertEqual(ab["decoded"]["signals"], [])

            # Detail mode for the aborted transfer.
            r_det = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--detail",
                str(fx["aborted_first_seq"]),
                "--codec",
                f"CAN1={fx['j1939_dbc']}",
                "--json",
            )
            self.assertEqual(r_det.returncode, 0, r_det.stderr)
            det = json.loads(r_det.stdout)
            self.assertTrue(det["found"])
            self.assertEqual(det["message"]["status"], "aborted_by_sender")
            self.assertEqual(det["message"]["abort_reason"], 1)
            self.assertEqual(det["message"]["data"], "")
            self.assertEqual(det["decoded"]["status"], "transfer_incomplete")
            self.assertEqual(det["decoded"]["transfer_status"], "aborted_by_sender")
            self.assertEqual(det["decoded"]["signals"], [])
            # Constituent frames preserve RTS -> CTS -> DT#1 -> Abort order & direction.
            self.assertEqual([f["role"] for f in det["frames"]], ["rts", "cts", "dt", "abort"])
            self.assertEqual(
                [f["direction"] for f in det["frames"]],
                ["initiator", "responder", "initiator", "initiator"],
            )

    def test_j1939_filters_and_cursor_paging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))

            # Repeatable --pgn (decimal and 0x hex) + --pgn-prefix + --sa + --da-kind + time bounds.
            r_multi_pgn = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--pgn",
                "0x1FF20",
                "--pgn",
                str(0xF004),
                "--json",
            )
            self.assertEqual(r_multi_pgn.returncode, 0, r_multi_pgn.stderr)
            seqs = [m["first_seq"] for m in json.loads(r_multi_pgn.stdout)["items"]]
            self.assertEqual(seqs, [2, 3])

            r_prefix = self._run_cli(
                "timeline", "j1939", str(fx["canlog"]), "--network", "CAN1", "--pgn-prefix", "0x1FF2", "--json"
            )
            self.assertEqual(r_prefix.returncode, 0, r_prefix.stderr)
            self.assertEqual([m["pgn"] for m in json.loads(r_prefix.stdout)["items"]], [0x1FF20])

            r_da = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--da",
                "0x21",
                "--da-kind",
                "specific",
                "--sa",
                "0x80",
                "--json",
            )
            self.assertEqual(r_da.returncode, 0, r_da.stderr)
            self.assertEqual([m["first_seq"] for m in json.loads(r_da.stdout)["items"]], [9])

            # Single-frame 8-byte row keeps `data` (<=16 B) and `data_truncated=False`.
            r_single = self._run_cli(
                "timeline", "j1939", str(fx["canlog"]), "--network", "CAN1", "--transport", "single", "--json"
            )
            self.assertEqual(r_single.returncode, 0, r_single.stderr)
            s_items = json.loads(r_single.stdout)["items"]
            self.assertEqual(len(s_items), 1)
            self.assertEqual(s_items[0]["data"], "0000004006000000")
            self.assertFalse(s_items[0]["data_truncated"])

            # Composite cursor forward paging with --limit 2.
            p1 = json.loads(
                self._run_cli("timeline", "j1939", str(fx["canlog"]), "--network", "CAN1", "--limit", "2", "--json").stdout
            )
            self.assertEqual([m["first_seq"] for m in p1["items"]], [2, 3])
            self.assertTrue(p1["has_more"])
            p2 = json.loads(
                self._run_cli(
                    "timeline",
                    "j1939",
                    str(fx["canlog"]),
                    "--network",
                    "CAN1",
                    "--after-at-ns",
                    str(p1["cursor_at_ns"]),
                    "--after-seq",
                    str(p1["cursor_seq"]),
                    "--limit",
                    "2",
                    "--json",
                ).stdout
            )
            self.assertEqual([m["first_seq"] for m in p2["items"]], [9, 13])
            self.assertFalse(p2["has_more"])

            # Backward paging with --before-at-ns / --before-seq.
            pb = json.loads(
                self._run_cli(
                    "timeline",
                    "j1939",
                    str(fx["canlog"]),
                    "--network",
                    "CAN1",
                    "--direction",
                    "backward",
                    "--before-at-ns",
                    str(p2["items"][0]["at_ns"]),
                    "--before-seq",
                    str(p2["items"][0]["first_seq"]),
                    "--limit",
                    "10",
                    "--json",
                ).stdout
            )
            self.assertEqual([m["first_seq"] for m in pb["items"]], [2, 3])

            # Time window filter.
            r_win = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--from-ms",
                "50",
                "--to-ms",
                "80",
                "--json",
            )
            self.assertEqual(r_win.returncode, 0, r_win.stderr)
            self.assertEqual([m["first_seq"] for m in json.loads(r_win.stdout)["items"]], [9])

    def test_detail_not_found_and_evicted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            fx = self._make_recording(tmp_dir)

            # Not found -> exit 1 with clear stderr message; JSON still reports found=False, evicted=False.
            r_nf_json = self._run_cli("timeline", "j1939", str(fx["canlog"]), "--detail", "99999", "--json")
            self.assertEqual(r_nf_json.returncode, 1)
            self.assertIn("not found", r_nf_json.stderr.lower())
            nf_doc = json.loads(r_nf_json.stdout)
            self.assertFalse(nf_doc["found"])
            self.assertFalse(nf_doc["evicted"])

            r_nf_txt = self._run_cli("timeline", "j1939", str(fx["canlog"]), "--detail", "99999")
            self.assertEqual(r_nf_txt.returncode, 1)
            self.assertIn("not found", r_nf_txt.stderr.lower())

            # Evicted first_seq -> clear eviction report (exit 0).
            ev_path = tmp_dir / "evicted.canlog"
            write_test_canlog(
                ev_path,
                ["CAN1"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x11" * 8)]],
                first_seq=10,
                total_frames=10,
                net_drops=[(10, 9, 0, 1_000_000, 50_000_000)],
            )
            r_ev_json = self._run_cli("timeline", "j1939", str(ev_path), "--detail", "3", "--json")
            self.assertEqual(r_ev_json.returncode, 0, r_ev_json.stderr)
            ev_doc = json.loads(r_ev_json.stdout)
            self.assertFalse(ev_doc["found"])
            self.assertTrue(ev_doc["evicted"])

            r_ev_txt = self._run_cli("timeline", "j1939", str(ev_path), "--detail", "3")
            self.assertEqual(r_ev_txt.returncode, 0, r_ev_txt.stderr)
            self.assertIn("evicted", r_ev_txt.stdout.lower())

    def test_raw_timeline_can_pgn_preserved_and_raw_codec_decode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            fx = self._make_recording(tmp_dir)

            # 1. Raw `timeline can --pgn 0x1FF20` must NOT match BAM TP.CM/TP.DT frames (raw header PGNs are 0xEC00/0xEB00).
            r_raw_wide = self._run_cli(
                "timeline", "can", str(fx["canlog"]), "--network", "CAN1", "--pgn", "0x1FF20", "--json"
            )
            self.assertEqual(r_raw_wide.returncode, 0, r_raw_wide.stderr)
            self.assertEqual(json.loads(r_raw_wide.stdout)["items"], [])

            # 2. Raw `timeline can --pgn 0xEC00` matches TP.CM raw wire frames (BAM + RTS + CTS + Abort).
            r_raw_tpcm = self._run_cli(
                "timeline", "can", str(fx["canlog"]), "--network", "CAN1", "--pgn", "0xEC00", "--json"
            )
            self.assertEqual(r_raw_tpcm.returncode, 0, r_raw_tpcm.stderr)
            tpcm_seqs = [f["seq"] for f in json.loads(r_raw_tpcm.stdout)["items"]]
            self.assertEqual(tpcm_seqs, [3, 9, 10, 12, 13])

            # 3. Raw `timeline can --codec` decodes 11-bit raw frame (bare --codec with single --network).
            r_raw_dec = self._run_cli(
                "timeline",
                "can",
                str(fx["timeline"]),
                "--network",
                "CAN1",
                "--id",
                "0x100",
                "--codec",
                str(fx["raw_dbc"]),
                "--json",
            )
            self.assertEqual(r_raw_dec.returncode, 0, r_raw_dec.stderr)
            raw_items = json.loads(r_raw_dec.stdout)["items"]
            self.assertEqual(len(raw_items), 1)
            dec = raw_items[0]["decoded"]
            self.assertEqual(dec["status"], "decoded")
            sigs = {s["name"]: s for s in dec["signals"]}
            self.assertEqual(sigs["Speed"]["physical"], 200.0)
            self.assertEqual(sigs["InvTemp"]["physical"], 0.0)
            self.assertEqual(sigs["Gear"]["enum_name"], "Drive")
            self.assertIsNone(sigs["Gear"]["physical"])

            # Text output with --codec on `timeline can`.
            r_raw_txt = self._run_cli(
                "timeline", "can", str(fx["canlog"]), "--network", "CAN1", "--id", "0x100", "--codec", str(fx["raw_dbc"])
            )
            self.assertEqual(r_raw_txt.returncode, 0, r_raw_txt.stderr)
            self.assertIn("EngineRaw", r_raw_txt.stdout)
            self.assertIn("Speed=200 rpm", r_raw_txt.stdout)
            self.assertIn("Gear=Drive", r_raw_txt.stdout)

            # 4. `--dbc-mode raw` forces a J1939-annotated 29-bit DBC message to decode as raw CAN ID.
            raw_29_dbc = tmp_dir / "ext29.dbc"
            ext_id = 0x80000000 | 0x0CF00400
            raw_29_dbc.write_text(
                f'BO_ {ext_id} Eec1: 8 Engine\n'
                f' SG_ Rpm : 24|16@1+ (0.125,0) [0|8000] "rpm" Cab\n'
                f'BA_ "ProtocolType" "J1939";\n'
                f'BA_ "VFrameFormat" BO_ {ext_id} 3;\n',
                encoding="utf-8",
            )
            r_auto = self._run_cli(
                "timeline",
                "can",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--id",
                "0x0CF00400",
                "--codec",
                str(raw_29_dbc),
                "--json",
            )
            self.assertEqual(r_auto.returncode, 0, r_auto.stderr)
            # In auto mode, ProtocolType=J1939 registers as J1939 definition, so raw frame decode is unmatched.
            self.assertEqual(json.loads(r_auto.stdout)["items"][0]["decoded"]["status"], "unmatched")

            r_forced_raw = self._run_cli(
                "timeline",
                "can",
                str(fx["canlog"]),
                "--network",
                "CAN1",
                "--id",
                "0x0CF00400",
                "--codec",
                str(raw_29_dbc),
                "--dbc-mode",
                "raw",
                "--json",
            )
            self.assertEqual(r_forced_raw.returncode, 0, r_forced_raw.stderr)
            dec_raw29 = json.loads(r_forced_raw.stdout)["items"][0]["decoded"]
            self.assertEqual(dec_raw29["status"], "decoded")
            self.assertEqual(dec_raw29["signals"][0]["physical"], 200.0)

            # 5. Inline-only `.timeline.json` STILL supports raw `timeline can --codec`.
            inline_tl = tmp_dir / "inline.timeline.json"
            inline_tl.write_text(
                json.dumps(
                    _minimal_timeline(
                        can_frames=[
                            {
                                "at_ms": 10.0,
                                "network": "CAN1",
                                "id": 0x100,
                                "extended": False,
                                "dlc": 8,
                                "data": "4006C80300000000",
                            }
                        ]
                    )
                ),
                encoding="utf-8",
            )
            r_inline_can = self._run_cli(
                "timeline", "can", str(inline_tl), "--network", "CAN1", "--codec", str(fx["raw_dbc"]), "--json"
            )
            self.assertEqual(r_inline_can.returncode, 0, r_inline_can.stderr)
            self.assertEqual(json.loads(r_inline_can.stdout)["items"][0]["decoded"]["status"], "decoded")

    def test_timeline_sidecar_ownership_and_inline_only_refusal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            fx = self._make_recording(tmp_dir)

            # 1. Inline-only `.timeline.json` (no `can_log` metadata) -> exit 1 explaining binary `.canlog` sidecar required.
            inline_tl = tmp_dir / "inline_only.timeline.json"
            inline_tl.write_text(
                json.dumps(
                    _minimal_timeline(
                        can_frames=[
                            {
                                "at_ms": 10.0,
                                "network": "CAN1",
                                "id": 0x0CF00400,
                                "extended": True,
                                "dlc": 8,
                                "data": "0000004006000000",
                            }
                        ]
                    )
                ),
                encoding="utf-8",
            )
            for extra in (("--json",), ("--detail", "1", "--json")):
                r_inl = self._run_cli("timeline", "j1939", str(inline_tl), *extra)
                self.assertEqual(r_inl.returncode, 1)
                self.assertIn(".canlog", r_inl.stderr)

            # 2. Tampered / mismatched `can_log.sha256` -> sidecar ownership verification fails with exit 1.
            bad_sha_tl = tmp_dir / "run.timeline.json"
            doc = json.loads(fx["timeline"].read_text(encoding="utf-8"))
            doc["can_log"]["sha256"] = "0" * 64
            bad_sha_tl.write_text(json.dumps(doc), encoding="utf-8")
            r_bad_sha = self._run_cli("timeline", "j1939", str(bad_sha_tl), "--json")
            self.assertEqual(r_bad_sha.returncode, 1)
            self.assertIn("sha256", r_bad_sha.stderr.lower())

            # 3. Missing sibling `.canlog` when `can_log` is declared -> fails with exit 1.
            fx["canlog"].unlink()
            r_missing = self._run_cli("timeline", "j1939", str(bad_sha_tl), "--json")
            self.assertEqual(r_missing.returncode, 1)

    def test_q8_conflict_dbc_error_and_invalid_flag_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            fx = self._make_recording(tmp_dir)

            # Overlapping JSON definition on same bus CAN1 -> Q8 conflict -> exit 1 naming both files & defs.
            conflict_json = tmp_dir / "overlap_wide.json"
            conflict_json.write_text(
                json.dumps({
                    "schema_version": 1,
                    "messages": [
                        {
                            "name": "OverlapWide",
                            "kind": "j1939",
                            "pgn": 0x1FF20,
                            "length": 20,
                            "signals": [],
                        }
                    ],
                }),
                encoding="utf-8",
            )
            r_conflict = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--pgn",
                "0x3FFFE",  # even when 0 rows match, conflicting codecs must fail!
                "--codec",
                f"CAN1={fx['j1939_dbc']}",
                "--codec",
                f"CAN1={conflict_json}",
                "--json",
            )
            self.assertEqual(r_conflict.returncode, 1)
            self.assertIn("wide20.dbc", r_conflict.stderr)
            self.assertIn("overlap_wide.json", r_conflict.stderr)
            self.assertIn("WideDbc", r_conflict.stderr)
            self.assertIn("OverlapWide", r_conflict.stderr)

            # Same overlapping definition on a DIFFERENT bus CAN2 succeeds (Q7 bus isolation).
            r_diff_bus = self._run_cli(
                "timeline",
                "j1939",
                str(fx["canlog"]),
                "--codec",
                f"CAN1={fx['j1939_dbc']}",
                "--codec",
                f"CAN2={conflict_json}",
                "--json",
            )
            self.assertEqual(r_diff_bus.returncode, 0, r_diff_bus.stderr)

            # Unsupported DBC multiplexing -> exit 1.
            mux_dbc = tmp_dir / "mux.dbc"
            mux_dbc.write_text(_MULTIPLEX_DBC, encoding="utf-8")
            r_mux = self._run_cli(
                "timeline", "can", str(fx["canlog"]), "--codec", f"CAN1={mux_dbc}", "--json"
            )
            self.assertEqual(r_mux.returncode, 1)
            self.assertIn("multiplex", r_mux.stderr.lower())

            # Invalid CLI flags -> exit 2.
            bad_invocations = [
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "0"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "-3"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--pgn", "0x1FF20"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--network", "CAN1"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--limit", "10"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--direction", "backward"),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--full-data"),
                # Bare --codec without --network, with 2 --network flags, or with --detail
                ("timeline", "j1939", str(fx["canlog"]), "--codec", str(fx["j1939_dbc"])),
                (
                    "timeline",
                    "j1939",
                    str(fx["canlog"]),
                    "--network",
                    "CAN1",
                    "--network",
                    "CAN2",
                    "--codec",
                    str(fx["j1939_dbc"]),
                ),
                ("timeline", "j1939", str(fx["canlog"]), "--detail", "3", "--codec", str(fx["j1939_dbc"])),
                ("timeline", "j1939", str(fx["canlog"]), "--codec", f"={fx['j1939_dbc']}"),
                ("timeline", "j1939", str(fx["canlog"]), "--codec", "CAN1="),
                # timeline can --codec incompatible with --summary / --buckets
                ("timeline", "can", str(fx["canlog"]), "--summary", "--codec", f"CAN1={fx['raw_dbc']}"),
                ("timeline", "can", str(fx["canlog"]), "--buckets", "5", "--codec", f"CAN1={fx['raw_dbc']}"),
                # Conflicting --da and --da-kind
                ("timeline", "j1939", str(fx["canlog"]), "--da", "0xFF", "--da-kind", "specific"),
                ("timeline", "j1939", str(fx["canlog"]), "--da", "0x21", "--da-kind", "global"),
                ("timeline", "j1939", str(fx["canlog"]), "--da", "0x21", "--da-kind", "none"),
                # Inverted time bounds and out-of-range numeric filters
                ("timeline", "j1939", str(fx["canlog"]), "--from-ms", "100", "--to-ms", "50"),
                ("timeline", "j1939", str(fx["canlog"]), "--pgn", "0x40000"),
                ("timeline", "j1939", str(fx["canlog"]), "--sa", "0x100"),
                ("timeline", "j1939", str(fx["canlog"]), "--limit", "-1"),
            ]
            for inv in bad_invocations:
                r = self._run_cli(*inv)
                self.assertEqual(r.returncode, 2, f"expected exit 2 for {inv}, got {r.returncode}: {r.stderr}")

    def test_18byte_golden_4frame_bam_and_raw_11_29_yaml_v1(self) -> None:
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("PyYAML not available")

        golden_yaml = """\
vehicle_sil_codec: 1
namespace: bench
messages:
  - name: Golden18
    proprietary_b: 0x0A
    length: 18
    selector: {start_bit: 0, length: 64, value: 18446744073709551615}
    signals:
      - {name: wide_enum, start_bit: 64, length: 64, values: {hi_id: 9007199254740993}}
      - {name: be_scaled, start_bit: 135, length: 16, byte_order: big, scale: 1/8, offset: -1}
  - name: Raw11
    can_id: 0x123
    extended: false
    length: 8
    signals:
      - {name: v11, start_bit: 0, length: 8}
  - name: Raw29
    can_id: 0x123
    extended: true
    length: 8
    signals:
      - {name: v29, start_bit: 0, length: 8, scale: 2}
"""
        payload = bytes.fromhex("ffffffffffffffff01000000000020000018")
        # 4-frame BAM sequence for PGN 0x00FF0A from SA 0x80: TP.CM_BAM + 3 TP.DT packets.
        sa = 0x80
        tp_cm_id = 0x18ECFF00 | sa
        tp_dt_id = 0x18EBFF00 | sa
        bam_cm = bytes([32, 18, 0, 3, 0xFF, 0x0A, 0xFF, 0x00])
        dt1 = bytes([1]) + payload[0:7]
        dt2 = bytes([2]) + payload[7:14]
        dt3 = bytes([3]) + payload[14:18] + bytes([0xFF, 0xFF, 0xFF])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            canlog_path = tmp_dir / "golden.canlog"
            codec_path = tmp_dir / "golden.yaml"
            legacy_path = tmp_dir / "legacy.yaml"
            codec_path.write_text(golden_yaml, encoding="utf-8")
            legacy_path.write_text("messages:\n  - {name: Old, can_id: 0x123}\n", encoding="utf-8")

            write_test_canlog(
                canlog_path,
                ["CAN1"],
                [[
                    _RawFrame(at_ns=10_000_000, net_idx=0, can_id=tp_cm_id, extended=True, dlc=8, data=bam_cm),
                    _RawFrame(at_ns=20_000_000, net_idx=0, can_id=tp_dt_id, extended=True, dlc=8, data=dt1),
                    _RawFrame(at_ns=30_000_000, net_idx=0, can_id=tp_dt_id, extended=True, dlc=8, data=dt2),
                    _RawFrame(at_ns=40_000_000, net_idx=0, can_id=tp_dt_id, extended=True, dlc=8, data=dt3),
                    _RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x123, extended=False, dlc=8, data=bytes([10]) + bytes(7)),
                    _RawFrame(at_ns=60_000_000, net_idx=0, can_id=0x123, extended=True, dlc=8, data=bytes([10]) + bytes(7)),
                ]],
            )

            # 1. Offline Trace CLI decodes the 4-frame BAM 18-byte payload identically to C++/SDK/GUI.
            r_j = self._run_cli("timeline", "j1939", str(canlog_path), "--codec", f"CAN1={codec_path}", "--json")
            self.assertEqual(r_j.returncode, 0, r_j.stderr)
            j_out = json.loads(r_j.stdout)
            items = [it for it in j_out["items"] if it["pgn"] == 0xFF0A]
            self.assertEqual(len(items), 1, j_out)
            dec = items[0]["decoded"]
            self.assertEqual(dec["status"], "decoded")
            self.assertEqual(dec["definition"]["name"], "Golden18")
            sigs = {s["name"]: s for s in dec["signals"]}
            self.assertEqual(sigs["wide_enum"]["raw"], "9007199254740993")
            self.assertEqual(sigs["wide_enum"]["enum_name"], "hi_id")
            self.assertEqual(sigs["be_scaled"]["raw"], "24")
            self.assertEqual(sigs["be_scaled"]["physical"], 2.0)

            # 2. Offline Trace CLI distinguishes Raw CAN 11-bit vs 29-bit for same numeric can_id 0x123.
            r_c = self._run_cli("timeline", "can", str(canlog_path), "--codec", f"CAN1={codec_path}", "--json")
            self.assertEqual(r_c.returncode, 0, r_c.stderr)
            c_out = json.loads(r_c.stdout)
            raw_frames = [f for f in c_out["items"] if f["id"] == 0x123]
            self.assertEqual(len(raw_frames), 2, c_out)
            by_ext = {f["extended"]: f["decoded"] for f in raw_frames}
            self.assertEqual(by_ext[False]["definition"]["name"], "Raw11")
            self.assertEqual(by_ext[False]["signals"][0]["physical"], 10.0)
            self.assertEqual(by_ext[True]["definition"]["name"], "Raw29")
            self.assertEqual(by_ext[True]["signals"][0]["physical"], 20.0)

            # 3. Legacy unheadered YAML is rejected with migration hint.
            r_old = self._run_cli("timeline", "can", str(canlog_path), "--codec", f"CAN1={legacy_path}", "--json")
            self.assertEqual(r_old.returncode, 1)
            self.assertIn("vehicle_sil_control migrate-check", r_old.stderr)

    def test_cp932_dbc_exits_with_rc1_and_utf8_cp1252_controls_succeed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            canlog_path = tmp_dir / "enc.canlog"
            write_test_canlog(
                canlog_path,
                ["CAN1"],
                [[
                    _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, extended=False, dlc=8, data=bytes([50]) + bytes(7)),
                ]],
            )

            cp932_dbc = tmp_dir / "japanese_cp932.dbc"
            cp932_dbc.write_bytes(
                (
                    'VERSION ""\n'
                    "BO_ 256 Engine: 8 ECU\n"
                    ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
                    'CM_ BO_ 256 "エンジン回転数・制御信号";\n'
                ).encode("cp932")
            )
            r_bad = self._run_cli("timeline", "can", str(canlog_path), "--codec", f"CAN1={cp932_dbc}", "--json")
            self.assertEqual(r_bad.returncode, 1, r_bad.stderr)
            self.assertIn("UTF-8 or Windows-1252", r_bad.stderr)

            utf8_dbc = tmp_dir / "japanese_utf8.dbc"
            utf8_dbc.write_bytes(
                b"\xef\xbb\xbf"
                + (
                    'VERSION ""\n'
                    "BO_ 256 Engine: 8 ECU\n"
                    ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
                    'CM_ BO_ 256 "エンジン回転数・制御信号！";\n'
                ).encode("utf-8")
            )
            r_utf8 = self._run_cli("timeline", "can", str(canlog_path), "--codec", f"CAN1={utf8_dbc}", "--json")
            self.assertEqual(r_utf8.returncode, 0, r_utf8.stderr)
            self.assertEqual(json.loads(r_utf8.stdout)["items"][0]["decoded"]["signals"][0]["unit"], "℃")

            cp1252_dbc = tmp_dir / "valid_cp1252.dbc"
            cp1252_dbc.write_bytes(
                (
                    'VERSION ""\n'
                    "BO_ 256 Climate: 8 ECU\n"
                    ' SG_ Temp : 0|16@1+ (1,0) [0|200] "°C" Vector__XXX\n'
                    'CM_ BO_ 256 "Temperatur € ä – OK";\n'
                ).encode("cp1252")
            )
            r_cp1252 = self._run_cli("timeline", "can", str(canlog_path), "--codec", f"CAN1={cp1252_dbc}", "--json")
            self.assertEqual(r_cp1252.returncode, 0, r_cp1252.stderr)
            self.assertEqual(json.loads(r_cp1252.stdout)["items"][0]["decoded"]["signals"][0]["unit"], "°C")

    def test_timeline_j1939_rts_cts_delayed_eom_ack_time_window(self) -> None:
        """`timeline j1939 --from-ms 100 --to-ms 250` returns RTS/CTS with DT#3@50ms, EOM_ACK@200ms."""
        payload = bytes(range(1, 21))
        dts = _tp_dt_frames(payload)
        pgn = 0xEF00
        sa = 0x10
        da = 0x20
        cm_tx_id = 0x1CEC0000 | (da << 8) | sa
        cm_rx_id = 0x1CEC0000 | (sa << 8) | da
        dt_tx_id = 0x1CEB0000 | (da << 8) | sa
        eom_ack = bytes([0x13, 20, 0, 3, 0xFF, pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])

        with tempfile.TemporaryDirectory() as tmp:
            canlog_path = pathlib.Path(tmp) / "rts_delayed_ack.canlog"
            # Split across two chunks so chunk 0 has max_at_ns=50ms (< 100ms) while EOM_ACK settles in chunk 1 @200ms.
            write_test_canlog(
                canlog_path,
                ["CAN1"],
                [
                    [
                        _RawFrame(at_ns=10_000_000, net_idx=0, can_id=cm_tx_id, extended=True, dlc=8, data=_tp_cm_rts(pgn, 20, 3)),
                        _RawFrame(at_ns=20_000_000, net_idx=0, can_id=cm_rx_id, extended=True, dlc=8, data=_tp_cm_cts(pgn, 3, 1)),
                        _RawFrame(at_ns=30_000_000, net_idx=0, can_id=dt_tx_id, extended=True, dlc=8, data=dts[0]),
                        _RawFrame(at_ns=40_000_000, net_idx=0, can_id=dt_tx_id, extended=True, dlc=8, data=dts[1]),
                        _RawFrame(at_ns=50_000_000, net_idx=0, can_id=dt_tx_id, extended=True, dlc=8, data=dts[2]),
                    ],
                    [
                        _RawFrame(at_ns=200_000_000, net_idx=0, can_id=cm_rx_id, extended=True, dlc=8, data=eom_ack),
                    ],
                ],
            )

            for direction_args in ([], ["--direction", "backward"]):
                r = self._run_cli(
                    "timeline",
                    "j1939",
                    str(canlog_path),
                    "--from-ms",
                    "100",
                    "--to-ms",
                    "250",
                    *direction_args,
                    "--json",
                )
                self.assertEqual(r.returncode, 0, r.stderr)
                items = json.loads(r.stdout)["items"]
                self.assertEqual(len(items), 1, items)
                self.assertEqual(items[0]["first_seq"], 1)
                self.assertEqual(items[0]["last_seq"], 6)
                self.assertEqual(items[0]["at_ns"], 50_000_000)
                self.assertEqual(items[0]["ack_at_ns"], 200_000_000)

            r_at = self._run_cli("timeline", "j1939", str(canlog_path), "--from-ms", "50", "--to-ms", "50", "--json")
            self.assertEqual(r_at.returncode, 0, r_at.stderr)
            self.assertEqual(len(json.loads(r_at.stdout)["items"]), 1)

            r_gap = self._run_cli("timeline", "j1939", str(canlog_path), "--from-ms", "60", "--to-ms", "199", "--json")
            self.assertEqual(r_gap.returncode, 0, r_gap.stderr)
            self.assertEqual(json.loads(r_gap.stdout)["items"], [])

    def test_timeline_can_and_live_can_prefix_flags(self) -> None:
        from vehicle_sil_control.__main__ import _build_parser
        from vehicle_sil_control._cli_can import parse_raw_can_args, run_live_can

        # 1. Offline `timeline can` with --id-prefix and --pgn-prefix (both .canlog and inline .timeline.json)
        raw_frames = [
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x123, extended=False, dlc=2, data=b"\x01\x02"),
            _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x0CF00400, extended=True, dlc=8, data=b"\x11" * 8),
            _RawFrame(at_ns=30_000_000, net_idx=0, can_id=0x180F2810, extended=True, dlc=8, data=b"\x22" * 8),
            _RawFrame(at_ns=40_000_000, net_idx=0, can_id=0x19FF2021, extended=True, dlc=8, data=b"\x33" * 8),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            canlog_path = pathlib.Path(tmp) / "prefix.canlog"
            write_test_canlog(canlog_path, ["CAN0"], [raw_frames])

            # --id-prefix 12 matches 0x123 (STD)
            r_id = self._run_cli("timeline", "can", str(canlog_path), "--id-prefix", "12", "--json")
            self.assertEqual(r_id.returncode, 0, r_id.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_id.stdout)["items"]], [0x123])

            # --id-prefix 0x0CF0 matches 0x0CF00400 (EXT padded)
            r_ext = self._run_cli("timeline", "can", str(canlog_path), "--id-prefix", "0x0CF0", "--json")
            self.assertEqual(r_ext.returncode, 0, r_ext.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_ext.stdout)["items"]], [0x0CF00400])

            # --pgn-prefix F00 matches 0xF004 (0x0CF00400) and unpadded 0x0F00 (0x180F2810)
            r_pgn = self._run_cli("timeline", "can", str(canlog_path), "--pgn-prefix", "F00", "--json")
            self.assertEqual(r_pgn.returncode, 0, r_pgn.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_pgn.stdout)["items"]], [0x0CF00400, 0x180F2810])

            # --pgn-prefix 0F matches only 0x0F00 (4-digit padded)
            r_pgn_pad = self._run_cli("timeline", "can", str(canlog_path), "--pgn-prefix", "0F", "--json")
            self.assertEqual(r_pgn_pad.returncode, 0, r_pgn_pad.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_pgn_pad.stdout)["items"]], [0x180F2810])

            # --pgn-prefix 1FF2 matches 5-digit PGN 0x1FF20
            r_pgn5 = self._run_cli("timeline", "can", str(canlog_path), "--pgn-prefix", "1FF2", "--json")
            self.assertEqual(r_pgn5.returncode, 0, r_pgn5.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_pgn5.stdout)["items"]], [0x19FF2021])

            # --pgn-prefix with --buckets aggregates only matching frames
            r_bkt = self._run_cli("timeline", "can", str(canlog_path), "--pgn-prefix", "F00", "--buckets", "4", "--json")
            self.assertEqual(r_bkt.returncode, 0, r_bkt.stderr)
            self.assertEqual(sum(b["count"] for b in json.loads(r_bkt.stdout)["buckets"]), 2)

            # Inline-only timeline.json fallback matches the exact same results
            inline_path = pathlib.Path(tmp) / "inline.timeline.json"
            inline_doc = {
                "vehicle_sil_timeline": 2,
                "recorded_to_ms": 50.0,
                "variables": [],
                "steps": [],
                "series": [],
                "can_frames": [
                    {
                        "at_ms": fr.at_ns / 1_000_000.0,
                        "network": "CAN0",
                        "id": fr.can_id,
                        "extended": fr.extended,
                        "dlc": fr.dlc,
                        "data": fr.data.hex().upper(),
                    }
                    for fr in raw_frames
                ],
            }
            inline_path.write_text(json.dumps(inline_doc), encoding="utf-8")
            r_inline = self._run_cli("timeline", "can", str(inline_path), "--pgn-prefix", "F00", "--json")
            self.assertEqual(r_inline.returncode, 0, r_inline.stderr)
            self.assertEqual([it["id"] for it in json.loads(r_inline.stdout)["items"]], [0x0CF00400, 0x180F2810])

        # 2. Live `can` parser + forwarding + --latest conflict + NUL rejection
        parser = _build_parser()
        ns = parser.parse_args(["can", "--id-prefix", " 0x18F0 ", "--pgn-prefix", " F00 ", "--json"])
        parsed = parse_raw_can_args(ns, is_live=True)
        self.assertEqual(parsed["can_id_prefix"], "0x18F0")
        self.assertEqual(parsed["pgn_prefix"], "F00")

        calls: list[tuple[str, dict]] = []

        class _FakeControl:
            def query_can_frames(self, **kw):
                calls.append(("query", kw))
                return {"items": [], "has_more": False}

            def can_buckets(self, **kw):
                calls.append(("buckets", kw))
                return {"buckets": [], "complete": True}

        captured: list[dict] = []
        rc = run_live_can(_FakeControl(), parsed, use_json=True, dump_json=captured.append)
        self.assertEqual(rc, 0)
        self.assertEqual(calls[0][0], "query")
        self.assertEqual(calls[0][1]["can_id_prefix"], "0x18F0")
        self.assertEqual(calls[0][1]["pgn_prefix"], "F00")

        ns_bkt = parser.parse_args(["can", "--id-prefix", "123", "--pgn-prefix", "EC", "--buckets", "5", "--json"])
        parsed_bkt = parse_raw_can_args(ns_bkt, is_live=True)
        rc_bkt = run_live_can(_FakeControl(), parsed_bkt, use_json=True, dump_json=captured.append)
        self.assertEqual(rc_bkt, 0)
        self.assertEqual(calls[1][0], "buckets")
        self.assertEqual(calls[1][1]["can_id_prefix"], "123")
        self.assertEqual(calls[1][1]["pgn_prefix"], "EC")

        # --latest rejects --id-prefix and --pgn-prefix
        for flag in ("--id-prefix", "--pgn-prefix"):
            ns_bad = parser.parse_args(["can", "--latest", flag, "F00"])
            with self.assertRaisesRegex(ValueError, flag):
                parse_raw_can_args(ns_bad, is_live=True)

        # Embedded NUL rejected
        for flag in ("--id-prefix", "--pgn-prefix"):
            ns_nul = parser.parse_args(["can", flag, "F0\x000"])
            with self.assertRaisesRegex(ValueError, "NUL"):
                parse_raw_can_args(ns_nul, is_live=True)


if __name__ == "__main__":
    unittest.main()
