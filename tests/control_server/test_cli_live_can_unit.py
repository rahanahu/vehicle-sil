# SPDX-License-Identifier: MIT
"""Unit and real-gRPC parity tests for live Control API `can` and `j1939` CLI (PR A2)."""
from __future__ import annotations

from concurrent import futures
import contextlib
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
from unittest import mock

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_CAN_LOG_TESTS = _REPO_ROOT / "tests" / "can_log"
_CONTROL_SERVER_TESTS = _REPO_ROOT / "tests" / "control_server"
_CODEC_TEST_YAML = _REPO_ROOT / "tests" / "j1939" / "codec" / "codec_test_messages.yaml"

for _p in (str(_PYTHON_DIR), str(_CONTROL_SERVER_TESTS), str(_CAN_LOG_TESTS)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

_RAW_DBC = """\
BO_ 256 EngineRaw: 8 Engine
 SG_ Speed : 0|16@1+ (0.125,0) [0|8000] "rpm" Cab
 SG_ InvTemp : 16|8@1+ (-0.5,100) [-25|100] "C" Cab
 SG_ Gear : 24|4@1+ (1,0) [0|0] "" Cab
VAL_ 256 Gear 0 "Park" 1 "Reverse" 2 "Neutral" 3 "Drive" ;
"""

_WIDE_CAN_ID = 0x80000000 | 0x19FF20FE
_PROPA_CAN_ID = 0x80000000 | 0x18EF2180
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

_CONFLICTING_RAW_DBC = """\
BO_ 256 EngineRawConflict: 8 Engine
 SG_ OtherSpeed : 0|16@1+ (1,0) [0|65535] "rpm" Cab
"""


def _build_wide_payload() -> tuple[bytes, int]:
    big_total = (1 << 53) + 1
    distance_raw = 123456
    delta_raw_u24 = (-42) & 0xFFFFFF
    custom_raw = 100
    payload = bytearray(20)
    struct.pack_into("<I", payload, 0, distance_raw)
    struct.pack_into("<Q", payload, 8, big_total)
    payload[16] = delta_raw_u24 & 0xFF
    payload[17] = (delta_raw_u24 >> 8) & 0xFF
    payload[18] = (delta_raw_u24 >> 16) & 0xFF
    payload[19] = custom_raw
    return bytes(payload), big_total


def _build_inverted_payload() -> tuple[bytes, int, int]:
    big_u = (1 << 54) + 7
    big_s = -((1 << 55) + 9)
    payload = bytearray(20)
    payload[0] = 50
    payload[1] = 10
    bias_u12 = (-40) & 0xFFF
    payload[2] = bias_u12 & 0xFF
    payload[3] = (bias_u12 >> 8) & 0x0F
    struct.pack_into("<Q", payload, 4, big_u)
    struct.pack_into("<q", payload, 12, big_s)
    return bytes(payload), big_u, big_s


def _tp_cm_bam(pgn: int, total_bytes: int, packets: int) -> bytes:
    return bytes([0x20, total_bytes & 0xFF, (total_bytes >> 8) & 0xFF, packets, 0xFF,
                  pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])


def _tp_cm_rts(pgn: int, total_bytes: int, packets: int, max_pkts: int = 0xFF) -> bytes:
    return bytes([0x10, total_bytes & 0xFF, (total_bytes >> 8) & 0xFF, packets, max_pkts,
                  pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])


def _tp_cm_cts(pgn: int, num_pkts: int, next_seq: int) -> bytes:
    return bytes([0x11, num_pkts, next_seq, 0xFF, 0xFF,
                  pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])


def _tp_cm_abort(pgn: int, reason: int) -> bytes:
    return bytes([0xFF, reason, 0xFF, 0xFF, 0xFF,
                  pgn & 0xFF, (pgn >> 8) & 0xFF, (pgn >> 16) & 0xFF])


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


def _run_cli_inprocess(argv: list[str]) -> tuple[int, str, str]:
    from vehicle_sil_control.__main__ import main

    out_buf = io.StringIO()
    err_buf = io.StringIO()
    with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
        try:
            rc = main(argv)
        except SystemExit as exc:
            rc = exc.code if isinstance(exc.code, int) else 1
    return rc, out_buf.getvalue(), err_buf.getvalue()


def _run_cli_inprocess_proc(*args: str) -> subprocess.CompletedProcess[str]:
    rc, out, err = _run_cli_inprocess(list(args))
    return subprocess.CompletedProcess(args=["python", "-m", "vehicle_sil_control", *args], returncode=rc, stdout=out, stderr=err)


def _sample_retention(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "available": True,
        "recording": True,
        "closed": False,
        "clean_close": False,
        "max_bytes": 65536,
        "retained_bytes": 512,
        "chunk_count": 1,
        "total_frames": 10,
        "retained_frames": 10,
        "dropped_frames": 0,
        "untimed_dropped": 0,
        "oldest_seq": 1,
        "latest_seq": 10,
        "oldest_at_ns": 10_000_000,
        "latest_at_ns": 96_000_000,
        "oldest_ms": 10.0,
        "latest_ms": 96.0,
    }
    base.update(overrides)
    return base


class TestCliLiveCanPythonSSafety(unittest.TestCase):
    """Verify `python -S` zero-gRPC import safety for `--help`, offline commands, and live arg validation."""

    def _run_subprocess(self, *args: str, isolated: bool = True) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        cmd = [sys.executable]
        if isolated:
            cmd.append("-S")
        cmd.extend(["-m", "vehicle_sil_control", *args])
        return subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)

    def test_python_s_help_and_zero_grpc_imports(self) -> None:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        # Importing CLI modules, printing --help, and validating invalid live args must NEVER import grpc or client.
        script = (
            "import contextlib, io, sys, vehicle_sil_control._cli_can, vehicle_sil_control.__main__ as m\n"
            "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules "
            "and 'vehicle_sil_control._native_can_log' not in sys.modules\n"
            "def run_argv(argv):\n"
            "    out, err = io.StringIO(), io.StringIO()\n"
            "    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):\n"
            "        try:\n"
            "            rc = m.main(argv)\n"
            "        except SystemExit as e:\n"
            "            rc = e.code if isinstance(e.code, int) else 1\n"
            "    return rc, out.getvalue(), err.getvalue()\n"
            "assert run_argv(['can', '--summary', '--codec', 'CAN1=x.dbc'])[0] == 2\n"
            "assert run_argv(['j1939', '--detail', '0'])[0] == 2\n"
            "for h in (['--help'], ['can', '--help'], ['j1939', '--help'], ['timeline', '--help'], "
            "['timeline', 'can', '--help'], ['timeline', 'j1939', '--help']):\n"
            "    rc, out, err = run_argv(h)\n"
            "    assert rc == 0, (h, err)\n"
            "_, can_help, _ = run_argv(['can', '--help'])\n"
            "for tok in ('j1939 --pgn', '0xEC00', '--latest', '--max-keys', '--rtr', '--fd', '--codec', '--dbc-mode'):\n"
            "    assert tok in can_help, tok\n"
            "_, j1939_help, _ = run_argv(['j1939', '--help'])\n"
            "for tok in ('can --pgn', '--detail', '--full-data', '--codec', '--dbc-mode'):\n"
            "    assert tok in j1939_help, tok\n"
            "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules\n"
        )
        proc = subprocess.run(
            [sys.executable, "-S", "-c", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_invalid_live_cli_flags_fail_exit_2_without_grpc(self) -> None:
        bad_invocations = (
            ("can", "--summary", "--codec", "CAN1=x.dbc"),
            ("can", "--buckets", "4", "--codec", "CAN1=x.dbc"),
            ("can", "--buckets", "0"),
            ("can", "--buckets", "501"),
            ("can", "--exact"),
            ("can", "--max-keys", "10"),
            ("can", "--latest", "--max-keys", "0"),
            ("can", "--latest", "--max-keys", "65537"),
            ("can", "--latest", "--from-ms", "10"),
            ("can", "--latest", "--pgn", "0xF004"),
            ("can", "--latest", "--limit", "10"),
            ("can", "--limit", "2001"),
            ("can", "--scan-limit-chunks", "257"),
            ("can", "--id", "-1"),
            ("can", "--id", "0x20000000"),
            ("can", "--pgn", "-1"),
            ("can", "--pgn", "0x40000"),
            ("can", "--sa", "-1"),
            ("can", "--sa", "999"),
            ("can", "--da", "-1"),
            ("can", "--da", "999"),
            ("can", "--da", "0x21", "--da-kind", "none"),
            ("can", "--from-ms", "50", "--to-ms", "10"),
            ("can", "--from-ms", "1e20"),
            ("can", "--to-ms", "1e20"),
            ("can", "--from-ms", "-1e20"),
            ("can", "--from-ms", "1e308"),
            ("can", "--codec", "bare.dbc"),
            ("j1939", "--detail", "0"),
            ("j1939", "--detail", "3", "--pgn", "0x1FF20"),
            ("j1939", "--detail", "3", "--network", "CAN1"),
            ("j1939", "--detail", "3", "--full-data"),
            ("j1939", "--detail", "3", "--codec", "bare.dbc"),
            ("j1939", "--limit", "2001"),
            ("j1939", "--scan-limit-chunks", "257"),
            ("j1939", "--pgn", "0x40000"),
            ("j1939", "--sa", "999"),
            ("j1939", "--da", "0xFF", "--da-kind", "specific"),
            ("j1939", "--from-ms", "1e20"),
            ("j1939", "--to-ms", "1e308"),
            ("timeline", "can", "nonexistent.canlog", "--pgn", "0x40000"),
            ("timeline", "can", "nonexistent.canlog", "--id", "0x20000000"),
            ("timeline", "can", "nonexistent.canlog", "--from-ms", "1e20"),
        )
        for argv in bad_invocations:
            r = _run_cli_inprocess_proc(*argv)
            self.assertEqual(r.returncode, 2, f"{argv}: rc={r.returncode} out={r.stdout!r} err={r.stderr!r}")
            self.assertEqual(r.stdout, "", f"{argv}: unexpected stdout")
            self.assertIn("error:", r.stderr, f"{argv}: missing error prefix")
            self.assertNotIn("Traceback", r.stderr, f"{argv}: unexpected traceback")

    def test_missing_grpc_or_stubs_exits_1_cleanly_without_traceback(self) -> None:
        # 1. Under `python -S`, `grpc` is unavailable; live commands must emit a clean `error:` and exit 1.
        for argv in (("can", "--summary"), ("j1939",)):
            r = self._run_subprocess(*argv, isolated=True)
            self.assertEqual(r.returncode, 1, f"{argv}: rc={r.returncode} err={r.stderr!r}")
            self.assertEqual(r.stdout, "")
            self.assertIn("error:", r.stderr)
            self.assertNotIn("Traceback", r.stderr)

        # 2. With `grpc` present (non-isolated) but missing stubs dir, also emit clean `error:` and exit 1.
        with tempfile.TemporaryDirectory() as empty_stubs:
            env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR), VEHICLE_SIL_CONTROL_STUBS=empty_stubs)
            r = subprocess.run(
                [sys.executable, "-m", "vehicle_sil_control", "can", "--summary"],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(r.returncode, 1, f"missing stubs: rc={r.returncode} err={r.stderr!r}")
            self.assertEqual(r.stdout, "")
            self.assertIn("error:", r.stderr)
            self.assertNotIn("Traceback", r.stderr)


class TestCliLiveCanMockedControl(unittest.TestCase):
    """Verify connection options forwarding, error exit codes, and ring-retention text formatting via mocked Control."""

    def _make_mock_control(self) -> tuple[mock.MagicMock, mock.MagicMock]:
        instance = mock.MagicMock()
        instance.__enter__.return_value = instance
        instance.__exit__.return_value = None
        cls_mock = mock.MagicMock(return_value=instance)
        return cls_mock, instance

    def test_connection_flags_forwarding_and_error_exit_codes(self) -> None:
        from vehicle_sil_control import client as client_mod

        with tempfile.TemporaryDirectory() as tmp:
            cert_path = pathlib.Path(tmp) / "ca.pem"
            cert_bytes = b"-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n"
            cert_path.write_bytes(cert_bytes)

            cls_mock, inst = self._make_mock_control()
            inst.can_summary.return_value = {
                "format": 1,
                "retention": _sample_retention(),
                "networks": [{"name": "CAN1", "total_frames": 10, "dropped_frames": 0, "untimed_dropped": 0}],
            }
            with mock.patch.object(client_mod, "Control", cls_mock):
                rc, out, err = _run_cli_inprocess([
                    "--server", "127.0.0.1:18510",
                    "--token", "secret-token-value",
                    "--root-cert", str(cert_path),
                    "--run", "run-42",
                    "can", "--summary", "--json",
                ])
            self.assertEqual(rc, 0, err)
            cls_mock.assert_called_once_with(
                "127.0.0.1:18510",
                token="secret-token-value",
                root_certificates=cert_bytes,
                run="run-42",
            )
            parsed = json.loads(out)
            self.assertEqual(parsed["format"], 1)

            # Missing --root-cert file -> exit 1 (OSError).
            rc_cert, out_cert, err_cert = _run_cli_inprocess([
                "--server", "127.0.0.1:18510",
                "--root-cert", str(pathlib.Path(tmp) / "does-not-exist.pem"),
                "can", "--summary",
            ])
            self.assertEqual(rc_cert, 1)
            self.assertEqual(out_cert, "")
            self.assertIn("error:", err_cert)

            # ControlError (e.g., run-changed / permission denied) -> exit 1.
            import grpc

            cls_mock2, inst2 = self._make_mock_control()
            inst2.query_can_j1939_messages.side_effect = client_mod.ControlError(
                grpc.StatusCode.FAILED_PRECONDITION, "server belongs to another run", reason="run-changed"
            )
            with mock.patch.object(client_mod, "Control", cls_mock2):
                rc_err, out_err, err_err = _run_cli_inprocess([
                    "--server", "127.0.0.1:18510", "--run", "old-run", "j1939", "--json"
                ])
            self.assertEqual(rc_err, 1)
            self.assertEqual(out_err, "")
            self.assertIn("FAILED_PRECONDITION", err_err)

    def test_can_query_buckets_latest_and_j1939_flag_forwarding(self) -> None:
        from vehicle_sil_control import client as client_mod

        cls_mock, inst = self._make_mock_control()
        inst.query_can_frames.return_value = {
            "retention": _sample_retention(dropped_frames=5, untimed_dropped=2),
            "networks": ["CAN1"],
            "items": [],
            "has_more": False,
            "scan_limited": False,
            "cursor_seq": None,
            "scanned_chunks": 1,
            "skipped_chunks": 0,
            "total_chunks_in_range": 1,
            "requested_evicted": True,
        }
        with mock.patch.object(client_mod, "Control", cls_mock):
            rc, out, err = _run_cli_inprocess([
                "can",
                "--network", "CAN1",
                "--id", "0x18EF2180",
                "--id-prefix", "18EF",
                "--extended",
                "--rtr",
                "--no-fd",
                "--pgn", "0xEF00",
                "--pgn-prefix", "EF",
                "--sa", "0x80",
                "--da", "0x21",
                "--da-kind", "specific",
                "--from-ms", "10",
                "--to-ms", "90",
                "--after-seq", "2",
                "--before-seq", "50",
                "--direction", "backward",
                "--scan-limit-chunks", "8",
                "--limit", "25",
            ])
        self.assertEqual(rc, 0, err)
        inst.query_can_frames.assert_called_once_with(
            network=["CAN1"],
            can_id=0x18EF2180,
            can_id_prefix="18EF",
            extended=True,
            rtr=True,
            fd=False,
            pgn=0xEF00,
            pgn_prefix="EF",
            sa=0x80,
            da=0x21,
            da_kind="specific",
            from_ms=10.0,
            to_ms=90.0,
            direction="backward",
            after_seq=2,
            before_seq=50,
            limit=25,
            scan_limit_chunks=8,
        )
        self.assertIn("WARNING: requested range overlaps evicted frames", out)
        self.assertIn("dropped=5 untimed_dropped=2", out)

        # Buckets with --exact and --fd.
        cls_mock2, inst2 = self._make_mock_control()
        inst2.can_buckets.return_value = {
            "retention": _sample_retention(),
            "from_ns": 0,
            "to_ns": 100_000_000,
            "from_ms": 0.0,
            "to_ms": 100.0,
            "buckets": [{"from_ns": 0, "to_ns": 50_000_000, "from_ms": 0.0, "to_ms": 50.0, "count": 4, "first_seq": 1, "last_seq": 4}],
            "approximate": False,
            "complete": True,
            "cursor_seq": None,
        }
        with mock.patch.object(client_mod, "Control", cls_mock2):
            rc2, out2, err2 = _run_cli_inprocess([
                "can", "--network", "CAN1", "--fd", "--buckets", "2", "--exact", "--scan-limit-chunks", "4"
            ])
        self.assertEqual(rc2, 0, err2)
        inst2.can_buckets.assert_called_once_with(
            network=["CAN1"],
            can_id=None,
            can_id_prefix=None,
            extended=None,
            rtr=None,
            fd=True,
            pgn=None,
            pgn_prefix=None,
            sa=None,
            da=None,
            da_kind=None,
            from_ms=None,
            to_ms=None,
            bucket_count=2,
            scan_limit_chunks=4,
            after_seq=None,
            exact=True,
        )
        self.assertIn("can_buckets (1, 0 ms..100 ms, complete):", out2)

        # Latest with --max-keys and --network client-side filter + disabled recording note.
        cls_mock3, inst3 = self._make_mock_control()
        inst3.can_latest.return_value = {
            "retention": _sample_retention(available=False, recording=False),
            "entries": [],
            "overflow": 0,
        }
        with mock.patch.object(client_mod, "Control", cls_mock3):
            rc3, out3, err3 = _run_cli_inprocess(["can", "--latest", "--max-keys", "128"])
        self.assertEqual(rc3, 0, err3)
        inst3.can_latest.assert_called_once_with(max_keys=128)
        self.assertIn("live CAN recording is disabled", out3)

        # J1939 evicted detail (exit 0) and partial_frames_evicted detail (exit 0 + WARNING) and not-found (exit 1).
        cls_mock4, inst4 = self._make_mock_control()
        inst4.get_can_j1939_message_detail.return_value = {
            "retention": _sample_retention(oldest_seq=50, latest_seq=100, dropped_frames=49),
            "networks": ["CAN1"],
            "found": False,
            "evicted": True,
            "partial_frames_evicted": False,
            "message": None,
            "frames": [],
        }
        with mock.patch.object(client_mod, "Control", cls_mock4):
            rc4, out4, err4 = _run_cli_inprocess(["j1939", "--detail", "3"])
        self.assertEqual(rc4, 0, err4)
        self.assertIn("evicted", out4)
        self.assertIn("50..100", out4)

        inst4.get_can_j1939_message_detail.return_value = {
            "retention": _sample_retention(oldest_seq=4, latest_seq=100, dropped_frames=3),
            "networks": ["CAN1"],
            "found": True,
            "evicted": False,
            "partial_frames_evicted": True,
            "message": {
                "seq": 3, "first_seq": 3, "last_seq": 8, "at_ns": 36_000_000, "at_ms": 36.0,
                "started_at_ns": 30_000_000, "started_at_ms": 30.0, "ack_at_ns": None, "ack_at_ms": None,
                "network": "CAN1", "transport": "bam", "status": "complete", "abort_reason": 0,
                "priority": 7, "pgn": 0x1FF20, "pgn_hex": "0x1FF20", "pdu1": False,
                "sa": 0x21, "sa_hex": "0x21", "da": None, "da_hex": None, "da_kind": "none",
                "length": 20, "expected_length": 20, "packets_expected": 3, "packets_received": 3,
                "frame_count": 4, "retransmit_count": 0, "conflicting_packets": 0, "data": "AA" * 20,
            },
            "frames": [],
        }
        with mock.patch.object(client_mod, "Control", cls_mock4):
            rc5, out5, err5 = _run_cli_inprocess(["j1939", "--detail", "3"])
        self.assertEqual(rc5, 0, err5)
        self.assertIn("WARNING: some constituent raw frames were evicted", out5)

        inst4.get_can_j1939_message_detail.return_value = {
            "retention": _sample_retention(),
            "networks": ["CAN1"],
            "found": False,
            "evicted": False,
            "partial_frames_evicted": False,
            "message": None,
            "frames": [],
        }
        with mock.patch.object(client_mod, "Control", cls_mock4):
            rc6, out6, err6 = _run_cli_inprocess(["j1939", "--detail", "99999", "--json"])
        self.assertEqual(rc6, 1)
        self.assertFalse(json.loads(out6)["found"])
        self.assertIn("not found", err6)


class TestCliLiveCanRealGrpcParity(unittest.TestCase):
    """Real gRPC ControlService server backed by C++ CanLogReader verifying live/offline CLI parity."""

    @classmethod
    def setUpClass(cls) -> None:
        from vehicle_sil_control._native_can_log import NativeCanLogUnavailableError, get_native_lib

        try:
            get_native_lib()
        except NativeCanLogUnavailableError as exc:
            if os.environ.get("VEHICLE_SIL_CAN_LOG_LIB"):
                raise
            raise unittest.SkipTest(f"vehicle_sil_can_log_c not built in this environment: {exc}") from None

        try:
            import grpc  # noqa: F401
            from vehicle_sil_control._stubs import pb, rpc  # noqa: F401
        except Exception as exc:
            raise unittest.SkipTest(f"gRPC stubs unavailable: {exc}") from None

    def _make_recording(self, tmp_dir: pathlib.Path) -> dict[str, Any]:
        from test_can_log_unit import _RawFrame, write_test_canlog

        wide_payload, big_total = _build_wide_payload()
        wide_dts = _tp_dt_frames(wide_payload)
        inv_payload, big_u, big_s = _build_inverted_payload()
        inv_dts = _tp_dt_frames(inv_payload)

        chunk0 = [
            _RawFrame(at_ns=10_000_000, net_idx=0, can_id=0x100, extended=False, dlc=8,
                      data=bytes.fromhex("4006C80300000000")),
            _RawFrame(at_ns=20_000_000, net_idx=0, can_id=0x0CF00400, extended=True, dlc=8,
                      data=bytes.fromhex("0000004006000000")),
            _RawFrame(at_ns=30_000_000, net_idx=0, can_id=0x1CECFF21, extended=True, dlc=8,
                      data=_tp_cm_bam(0x1FF20, 20, 3)),
            _RawFrame(at_ns=31_000_000, net_idx=1, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=bytes([0x01, 0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x00, 0x00])),
            _RawFrame(at_ns=32_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=wide_dts[0]),
            _RawFrame(at_ns=34_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=wide_dts[1]),
            _RawFrame(at_ns=35_000_000, net_idx=1, can_id=0x18FEF121, extended=True, dlc=8,
                      data=b"\xBB" * 8),
            _RawFrame(at_ns=36_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=wide_dts[2]),
        ]
        chunk1 = [
            _RawFrame(at_ns=60_000_000, net_idx=0, can_id=0x1CEC2180, extended=True, dlc=8,
                      data=_tp_cm_rts(0xEF00, 20, 3)),
            _RawFrame(at_ns=62_000_000, net_idx=0, can_id=0x1CEC8021, extended=True, dlc=8,
                      data=_tp_cm_cts(0xEF00, 3, 1)),
            _RawFrame(at_ns=64_000_000, net_idx=0, can_id=0x1CEB2180, extended=True, dlc=8,
                      data=bytes([0x01, 0x2A, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])),
            _RawFrame(at_ns=66_000_000, net_idx=0, can_id=0x1CEC2180, extended=True, dlc=8,
                      data=_tp_cm_abort(0xEF00, 1)),
            _RawFrame(at_ns=90_000_000, net_idx=0, can_id=0x1CECFF21, extended=True, dlc=8,
                      data=_tp_cm_bam(0xFF12, 20, 3)),
            _RawFrame(at_ns=92_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=inv_dts[0]),
            _RawFrame(at_ns=94_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=inv_dts[1]),
            _RawFrame(at_ns=96_000_000, net_idx=0, can_id=0x1CEBFF21, extended=True, dlc=8,
                      data=inv_dts[2]),
        ]
        canlog_path = tmp_dir / "live_parity.timeline.canlog"
        write_test_canlog(canlog_path, ["CAN1", "CAN2"], [chunk0, chunk1])
        raw_dbc = tmp_dir / "raw.dbc"
        raw_dbc.write_text(_RAW_DBC, encoding="utf-8")
        conflict_dbc = tmp_dir / "conflict.dbc"
        conflict_dbc.write_text(_CONFLICTING_RAW_DBC, encoding="utf-8")
        j1939_dbc = tmp_dir / "wide20.dbc"
        j1939_dbc.write_text(_J1939_20B_DBC, encoding="utf-8")
        return {
            "canlog": canlog_path,
            "raw_dbc": raw_dbc,
            "conflict_dbc": conflict_dbc,
            "j1939_dbc": j1939_dbc,
            "wide_payload": wide_payload,
            "wide_first_seq": 3,
            "aborted_first_seq": 9,
            "inverted_first_seq": 13,
            "big_total": big_total,
            "big_u": big_u,
            "big_s": big_s,
        }

    def _start_can_grpc_server(
        self,
        canlog_path: pathlib.Path,
        *,
        required_token: str | None = None,
        required_run: str | None = None,
        ping_run: str | None = None,
        simulate_open_ring: bool = False,
    ) -> str:
        import grpc
        import vehicle_sil_control
        from vehicle_sil_control._stubs import pb, rpc
        from vehicle_sil_control.can_log import CanLogReader
        from vehicle_sil_control.grpc_helpers import REASON_KEY, RUN_KEY

        reader = CanLogReader(canlog_path)
        self.addCleanup(reader.close)

        tr_to_pb = {
            "single": pb.CAN_J1939_TRANSPORT_SINGLE,
            "bam": pb.CAN_J1939_TRANSPORT_BAM,
            "rts_cts": pb.CAN_J1939_TRANSPORT_RTS_CTS,
        }
        st_to_pb = {
            "complete": pb.CAN_J1939_MESSAGE_STATUS_COMPLETE,
            "in_progress": pb.CAN_J1939_MESSAGE_STATUS_IN_PROGRESS,
            "incomplete": pb.CAN_J1939_MESSAGE_STATUS_INCOMPLETE,
            "aborted_by_sender": pb.CAN_J1939_MESSAGE_STATUS_ABORTED_BY_SENDER,
            "aborted_by_receiver": pb.CAN_J1939_MESSAGE_STATUS_ABORTED_BY_RECEIVER,
            "timed_out": pb.CAN_J1939_MESSAGE_STATUS_TIMED_OUT,
            "replaced": pb.CAN_J1939_MESSAGE_STATUS_REPLACED,
            "lost": pb.CAN_J1939_MESSAGE_STATUS_LOST,
            "refused": pb.CAN_J1939_MESSAGE_STATUS_REFUSED,
            "evicted": pb.CAN_J1939_MESSAGE_STATUS_EVICTED,
            "orphan": pb.CAN_J1939_MESSAGE_STATUS_ORPHAN,
        }
        role_to_pb = {
            "single": pb.CAN_J1939_FRAME_ROLE_SINGLE,
            "bam": pb.CAN_J1939_FRAME_ROLE_BAM,
            "rts": pb.CAN_J1939_FRAME_ROLE_RTS,
            "cts": pb.CAN_J1939_FRAME_ROLE_CTS,
            "dt": pb.CAN_J1939_FRAME_ROLE_DATA,
            "eom_ack": pb.CAN_J1939_FRAME_ROLE_END_OF_MSG_ACK,
            "abort": pb.CAN_J1939_FRAME_ROLE_ABORT,
            "orphan_data": pb.CAN_J1939_FRAME_ROLE_ORPHAN_DATA,
            "orphan_control": pb.CAN_J1939_FRAME_ROLE_ORPHAN_CONTROL,
            "malformed_announcement": pb.CAN_J1939_FRAME_ROLE_MALFORMED_ANNOUNCEMENT,
            "no_session": pb.CAN_J1939_FRAME_ROLE_NO_SESSION,
        }
        pb_to_tr = {v: k for k, v in tr_to_pb.items()}
        pb_to_st = {v: k for k, v in st_to_pb.items()}

        def _check_auth_and_run(context: Any, *, check_run: bool = True) -> None:
            md = {k.lower(): v for k, v in (context.invocation_metadata() or ())}
            if required_token is not None:
                if md.get("authorization") != f"Bearer {required_token}":
                    context.abort(grpc.StatusCode.UNAUTHENTICATED, "missing or invalid token")
            if check_run and required_run is not None:
                got_run = md.get(RUN_KEY)
                if not got_run:
                    context.set_trailing_metadata(((REASON_KEY, "run-required"),))
                    context.abort(grpc.StatusCode.FAILED_PRECONDITION, "run ID required")
                if got_run != required_run:
                    context.set_trailing_metadata(((REASON_KEY, "run-changed"),))
                    context.abort(grpc.StatusCode.FAILED_PRECONDITION, f"expected run {required_run}")

        def _ret_pb(ret: dict[str, Any]) -> Any:
            r = pb.CanRetention(
                available=bool(ret["available"]),
                recording=True if simulate_open_ring else bool(ret["recording"]),
                closed=False if simulate_open_ring else bool(ret["closed"]),
                clean_close=False if simulate_open_ring else bool(ret["clean_close"]),
                max_bytes=int(ret["max_bytes"]),
                retained_bytes=int(ret["retained_bytes"]),
                chunk_count=int(ret["chunk_count"]),
                total_frames=int(ret["total_frames"]),
                retained_frames=int(ret["retained_frames"]),
                dropped_frames=int(ret["dropped_frames"]),
                untimed_dropped=int(ret["untimed_dropped"]),
                oldest_seq=int(ret["oldest_seq"]),
                latest_seq=int(ret["latest_seq"]),
            )
            if ret["oldest_at_ns"] is not None:
                r.oldest_at_ns = int(ret["oldest_at_ns"])
            if ret["latest_at_ns"] is not None:
                r.latest_at_ns = int(ret["latest_at_ns"])
            return r

        def _frame_pb(fr: dict[str, Any], net_index: dict[str, int]) -> Any:
            flags = (1 if fr["extended"] else 0) | (2 if fr["rtr"] else 0) | (4 if fr["fd"] else 0)
            return pb.CanFrameRecord(
                seq=int(fr["seq"]),
                at_ns=int(fr["at_ns"]),
                net_idx=net_index[fr["network"]],
                id=int(fr["id"]),
                flags=flags,
                dlc=int(fr["dlc"]),
                data=bytes.fromhex(fr["data"]) if fr["data"] else b"",
            )

        def _msg_pb(m: dict[str, Any], net_index: dict[str, int]) -> Any:
            out = pb.CanJ1939Message(
                first_seq=int(m["first_seq"]),
                last_seq=int(m["last_seq"]),
                at_ns=int(m["at_ns"]),
                started_at_ns=int(m["started_at_ns"]),
                net_idx=net_index[m["network"]],
                transport=tr_to_pb[m["transport"]],
                status=st_to_pb[m["status"]],
                abort_reason=int(m["abort_reason"]),
                priority=int(m["priority"]),
                pdu1=bool(m["pdu1"]),
                sa=int(m["sa"]),
                da_kind=str(m["da_kind"]),
                length=int(m["length"]),
                expected_length=int(m["expected_length"]),
                packets_expected=int(m["packets_expected"]),
                packets_received=int(m["packets_received"]),
                frame_count=int(m["frame_count"]),
                retransmit_count=int(m["retransmit_count"]),
                conflicting_packets=int(m["conflicting_packets"]),
                data=bytes.fromhex(m["data"]) if m.get("data") else b"",
            )
            if m["ack_at_ns"] is not None:
                out.ack_at_ns = int(m["ack_at_ns"])
            if m["pgn"] is not None:
                out.pgn = int(m["pgn"])
            if m["da"] is not None:
                out.da = int(m["da"])
            return out

        def _filter_kwargs(flt: Any) -> dict[str, Any]:
            return {
                "networks": list(flt.networks) or None,
                "can_ids": list(flt.can_ids) or None,
                "extended": flt.extended if flt.HasField("extended") else None,
                "rtr": flt.rtr if flt.HasField("rtr") else None,
                "fd": flt.fd if flt.HasField("fd") else None,
                "pgns": list(flt.pgns) or None,
                "sas": list(flt.sas) or None,
                "das": list(flt.das) or None,
                "da_kind": flt.da_kind or None,
                "from_ns": int(flt.from_ns) if flt.HasField("from_ns") else None,
                "to_ns": int(flt.to_ns) if flt.HasField("to_ns") else None,
            }

        class Service(rpc.ControlServiceServicer):
            def Ping(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context, check_run=False)
                return pb.PingReply(
                    text=request.text,
                    server_version="vehicle-sil control v1",
                    vehicle_sil=vehicle_sil_control.__version__,
                    run=ping_run if ping_run is not None else (required_run or "live-test-run"),
                )

            def GetCanSummary(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                s = reader.summary()
                nets = []
                for n in s["networks"]:
                    ns = pb.CanNetworkSummary(
                        name=n["name"],
                        total_frames=n["total_frames"],
                        dropped_frames=n["dropped_frames"],
                        untimed_dropped=n["untimed_dropped"],
                    )
                    if n["dropped_from_ns"] is not None:
                        ns.dropped_from_ns = n["dropped_from_ns"]
                    if n["dropped_before_ns"] is not None:
                        ns.dropped_before_ns = n["dropped_before_ns"]
                    nets.append(ns)
                return pb.GetCanSummaryReply(retention=_ret_pb(s["retention"]), networks=nets)

            def QueryCanFrames(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                kw = _filter_kwargs(request.filter)
                direction = "backward" if request.direction == pb.CAN_SCAN_DIRECTION_BACKWARD else "forward"
                res = reader.query(
                    **kw,
                    direction=direction,
                    after_seq=int(request.after_seq) if request.HasField("after_seq") else None,
                    before_seq=int(request.before_seq) if request.HasField("before_seq") else None,
                    limit=int(request.limit) if request.limit else 500,
                    scan_limit_chunks=int(request.scan_limit_chunks) if request.scan_limit_chunks else None,
                )
                net_idx = {name: i for i, name in enumerate(res["networks"])}
                rep = pb.QueryCanFramesReply(
                    retention=_ret_pb(res["retention"]),
                    networks=res["networks"],
                    items=[_frame_pb(fr, net_idx) for fr in res["items"]],
                    has_more=bool(res["has_more"]),
                    scan_limited=bool(res["scan_limited"]),
                    scanned_chunks=int(res["scanned_chunks"]),
                    skipped_chunks=int(res["skipped_chunks"]),
                    total_chunks_in_range=int(res["total_chunks_in_range"]),
                    requested_evicted=bool(res["requested_evicted"]),
                )
                if res["cursor_seq"] is not None:
                    rep.cursor_seq = int(res["cursor_seq"])
                return rep

            def GetCanBuckets(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                kw = _filter_kwargs(request.filter)
                if request.HasField("from_ns"):
                    kw["from_ns"] = int(request.from_ns)
                if request.HasField("to_ns"):
                    kw["to_ns"] = int(request.to_ns)
                res = reader.buckets(
                    **kw,
                    bucket_count=int(request.bucket_count) if request.bucket_count else 120,
                    scan_limit_chunks=int(request.scan_limit_chunks) if request.scan_limit_chunks else None,
                    after_seq=int(request.after_seq) if request.HasField("after_seq") else None,
                    exact=bool(request.exact),
                )
                rep = pb.GetCanBucketsReply(
                    retention=_ret_pb(res["retention"]),
                    buckets=[
                        pb.CanBucket(
                            from_ns=b["from_ns"], to_ns=b["to_ns"],
                            count=b["count"], first_seq=b["first_seq"], last_seq=b["last_seq"],
                        )
                        for b in res["buckets"]
                    ],
                    approximate=bool(res["approximate"]),
                    complete=bool(res["complete"]),
                )
                if res["cursor_seq"] is not None:
                    rep.cursor_seq = int(res["cursor_seq"])
                return rep

            def GetCanLatest(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                max_keys = int(request.max_keys) if request.HasField("max_keys") else 4096
                res = reader.latest(max_keys=max_keys)
                networks = reader.networks
                net_idx = {name: i for i, name in enumerate(networks)}
                entries = []
                for e in res["entries"]:
                    ent = pb.CanLatestEntry(
                        latest=_frame_pb(e["latest"], net_idx),
                        count=int(e["count"]),
                    )
                    if e["prev_data"] is not None:
                        ent.prev_data = bytes.fromhex(e["prev_data"])
                    if e["prev_dlc"] is not None:
                        ent.prev_dlc = int(e["prev_dlc"])
                    if e["last_interval_ms"] is not None:
                        ent.last_interval_ns = int(round(e["last_interval_ms"] * 1_000_000))
                    if e["last_at_ms"] is not None:
                        ent.last_at_ns = int(round(e["last_at_ms"] * 1_000_000))
                    entries.append(ent)
                return pb.GetCanLatestReply(
                    retention=_ret_pb(res["retention"]),
                    networks=networks,
                    entries=entries,
                    overflow=int(res["overflow"]),
                )

            def QueryCanJ1939Messages(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                flt = request.filter
                direction = "backward" if request.direction == pb.CAN_SCAN_DIRECTION_BACKWARD else "forward"
                res = reader.j1939_messages(
                    networks=list(flt.networks) or None,
                    pgns=list(flt.pgns) or None,
                    pgn_prefix=flt.pgn_prefix or None,
                    sas=list(flt.sas) or None,
                    das=list(flt.das) or None,
                    da_kind=flt.da_kind or None,
                    transports=[pb_to_tr[t] for t in flt.transports] or None,
                    statuses=[pb_to_st[s] for s in flt.statuses] or None,
                    from_ns=int(flt.from_ns) if flt.HasField("from_ns") else None,
                    to_ns=int(flt.to_ns) if flt.HasField("to_ns") else None,
                    direction=direction,
                    after_at_ns=int(request.after_at_ns) if request.HasField("after_at_ns") else None,
                    after_seq=int(request.after_seq) if request.HasField("after_seq") else None,
                    before_at_ns=int(request.before_at_ns) if request.HasField("before_at_ns") else None,
                    before_seq=int(request.before_seq) if request.HasField("before_seq") else None,
                    limit=int(request.limit) if request.limit else 500,
                    scan_limit_chunks=int(request.scan_limit_chunks) if request.scan_limit_chunks else None,
                )
                net_idx = {name: i for i, name in enumerate(res["networks"])}
                rep = pb.QueryCanJ1939MessagesReply(
                    retention=_ret_pb(res["retention"]),
                    networks=res["networks"],
                    items=[_msg_pb(m, net_idx) for m in res["items"]],
                    has_more=bool(res["has_more"]),
                    scan_limited=bool(res["scan_limited"]),
                    scanned_chunks=int(res["scanned_chunks"]),
                    skipped_chunks=int(res["skipped_chunks"]),
                    total_chunks_in_range=int(res["total_chunks_in_range"]),
                    requested_evicted=bool(res["requested_evicted"]),
                    skipped_non_j1939_frames=int(res["skipped_non_j1939_frames"]),
                )
                if res["cursor_at_ns"] is not None:
                    rep.cursor_at_ns = int(res["cursor_at_ns"])
                if res["cursor_seq"] is not None:
                    rep.cursor_seq = int(res["cursor_seq"])
                return rep

            def GetCanJ1939MessageDetail(self, request: Any, context: Any) -> Any:
                _check_auth_and_run(context)
                res = reader.j1939_message_detail(int(request.first_seq))
                net_idx = {name: i for i, name in enumerate(res["networks"])}
                frames = []
                for cf in res["frames"]:
                    c = pb.CanJ1939ConstituentFrame(
                        frame=_frame_pb(cf["frame"], net_idx),
                        role=role_to_pb[cf["role"]],
                        retransmit=bool(cf["retransmit"]),
                        conflicting=bool(cf["conflicting"]),
                        bad_packet=bool(cf["bad_packet"]),
                        from_responder=bool(cf["from_responder"]),
                    )
                    if cf["tp_seq"] is not None:
                        c.tp_seq = int(cf["tp_seq"])
                    frames.append(c)
                rep = pb.GetCanJ1939MessageDetailReply(
                    retention=_ret_pb(res["retention"]),
                    networks=res["networks"],
                    found=bool(res["found"]),
                    evicted=bool(res["evicted"]),
                    partial_frames_evicted=bool(res["partial_frames_evicted"]),
                    frames=frames,
                )
                if res["found"] and res["message"] is not None:
                    rep.message.CopyFrom(_msg_pb(res["message"], net_idx))
                return rep

        srv = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
        rpc.add_ControlServiceServicer_to_server(Service(), srv)
        port = srv.add_insecure_port("127.0.0.1:0")
        srv.start()
        self.addCleanup(srv.stop, None)
        return f"127.0.0.1:{port}"

    def _run_cli(self, *args: str, isolated: bool = False) -> subprocess.CompletedProcess[str]:
        return _run_cli_inprocess_proc(*args)

    def _run_cli_subprocess(self, *args: str, isolated: bool = False) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        cmd = [sys.executable]
        if isolated:
            cmd.append("-S")
        cmd.extend(["-m", "vehicle_sil_control", *args])
        return subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)

    def test_real_grpc_auth_and_run_binding_refusals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))
            addr = self._start_can_grpc_server(
                fx["canlog"],
                required_token="tok-live-1234567890",
                required_run="run-live-7",
                simulate_open_ring=True,
            )

            # Missing token -> UNAUTHENTICATED (exit 1).
            r_no_tok = self._run_cli("--server", addr, "--run", "run-live-7", "can", "--summary")
            self.assertEqual(r_no_tok.returncode, 1)
            self.assertIn("UNAUTHENTICATED", r_no_tok.stderr)

            # Valid token, omitted --run -> Owner Decision 4 pins PingReply.run ("run-live-7") on the single initial Ping.
            r_auto_run = self._run_cli("--server", addr, "--token", "tok-live-1234567890", "can", "--summary")
            self.assertEqual(r_auto_run.returncode, 0, r_auto_run.stderr)
            self.assertIn("can_summary:", r_auto_run.stdout)

            # Valid token, wrong --run -> FAILED_PRECONDITION (run-changed, exit 1).
            r_bad_run = self._run_cli(
                "--server", addr, "--token", "tok-live-1234567890", "--run", "other-run", "j1939"
            )
            self.assertEqual(r_bad_run.returncode, 1)
            self.assertIn("FAILED_PRECONDITION", r_bad_run.stderr)

            # Non-conforming server returning empty PingReply.run -> FAILED_PRECONDITION (exit 1), never unbound.
            addr_empty_run = self._start_can_grpc_server(
                fx["canlog"],
                required_token="tok-live-1234567890",
                ping_run="",
                simulate_open_ring=True,
            )
            r_empty_ping_run = self._run_cli(
                "--server", addr_empty_run, "--token", "tok-live-1234567890", "can", "--summary"
            )
            self.assertEqual(r_empty_ping_run.returncode, 1)
            self.assertIn("FAILED_PRECONDITION", r_empty_ping_run.stderr)

            # Valid token + valid --run via real subprocess -> exit 0, and open live ring emits no unclean-close warning.
            r_ok = self._run_cli_subprocess(
                "--server", addr, "--token", "tok-live-1234567890", "--run", "run-live-7", "can", "--summary"
            )
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertIn("can_summary:", r_ok.stdout)
            self.assertNotIn("unclean close", r_ok.stdout)

    def test_live_vs_offline_json_and_decode_parity_20b_bam_and_aborted_tp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fx = self._make_recording(pathlib.Path(tmp))
            addr = self._start_can_grpc_server(fx["canlog"])

            # 1. Raw `can` query + `--codec` + raw `--pgn` parity with `timeline can`.
            for extra in (
                ("--network", "CAN1", "--id", "0x100", "--codec", str(fx["raw_dbc"]), "--json"),
                ("--pgn", "0xEC00", "--json"),
                ("--pgn", "0x1FF20", "--json"),  # raw header PGN does NOT match BAM payload PGN!
                ("--summary", "--json"),
                ("--buckets", "4", "--exact", "--json"),
            ):
                r_live = self._run_cli("--server", addr, "can", *extra)
                r_off = self._run_cli("timeline", "can", str(fx["canlog"]), *extra, isolated=True)
                self.assertEqual(r_live.returncode, 0, f"live {extra}: {r_live.stderr}")
                self.assertEqual(r_off.returncode, 0, f"offline {extra}: {r_off.stderr}")
                self.assertEqual(json.loads(r_live.stdout), json.loads(r_off.stdout), f"parity mismatch on {extra}")

            # Verify raw `can --pgn 0x1FF20` returned 0 items while `can --pgn 0xEC00` returned TP.CM headers.
            raw_bam_pgn = json.loads(self._run_cli("--server", addr, "can", "--pgn", "0x1FF20", "--json").stdout)
            self.assertEqual(raw_bam_pgn["items"], [])
            raw_tpcm = json.loads(self._run_cli("--server", addr, "can", "--pgn", "0xEC00", "--json").stdout)
            self.assertGreaterEqual(len(raw_tpcm["items"]), 5)

            # 2. Live `can --latest` with `--network`, `--max-keys`, and `--codec` (JSON & text).
            r_lat = self._run_cli(
                "--server", addr, "can", "--latest", "--network", "CAN1", "--max-keys", "128",
                "--codec", str(fx["raw_dbc"]), "--json",
            )
            self.assertEqual(r_lat.returncode, 0, r_lat.stderr)
            lat = json.loads(r_lat.stdout)
            self.assertTrue(all(e["latest"]["network"] == "CAN1" for e in lat["entries"]))
            raw_entry = next(e for e in lat["entries"] if e["latest"]["id"] == 0x100)
            self.assertEqual(raw_entry["decoded"]["status"], "decoded")
            raw_sigs = {s["name"]: s for s in raw_entry["decoded"]["signals"]}
            self.assertAlmostEqual(raw_sigs["Speed"]["physical"], 200.0, places=6)
            self.assertEqual(raw_sigs["Gear"]["enum_name"], "Drive")

            r_lat_txt = self._run_cli(
                "--server", addr, "can", "--latest", "--network", "CAN1", "--codec", str(fx["raw_dbc"])
            )
            self.assertEqual(r_lat_txt.returncode, 0, r_lat_txt.stderr)
            self.assertIn("can_latest", r_lat_txt.stdout)
            self.assertIn("EngineRaw", r_lat_txt.stdout)

            # 3. Reconstructed `j1939` list & `--detail` exact parity with `timeline j1939`
            #    across 20-byte BAM (`Wide` 0x1FF20) + aborted RTS/CTS (`PropA20` 0xEF00) + paging.
            j1939_cases = (
                ("--network", "CAN1", "--pgn", "0x1FF20", "--codec", str(fx["j1939_dbc"]), "--json"),
                ("--network", "CAN1", "--pgn", "0x1FF20", "--full-data", "--json"),
                ("--network", "CAN1", "--transport", "rts_cts", "--status", "aborted_by_sender",
                 "--codec", f"CAN1={fx['j1939_dbc']}", "--json"),
                ("--network", "CAN1", "--pgn-prefix", "0x1FF2", "--json"),
                ("--network", "CAN1", "--limit", "2", "--json"),
                ("--detail", str(fx["wide_first_seq"]), "--codec", f"CAN1={fx['j1939_dbc']}", "--json"),
                ("--detail", str(fx["aborted_first_seq"]), "--codec", f"CAN1={fx['j1939_dbc']}", "--json"),
            )
            for extra in j1939_cases:
                r_live = self._run_cli("--server", addr, "j1939", *extra)
                r_off = self._run_cli("timeline", "j1939", str(fx["canlog"]), *extra, isolated=True)
                self.assertEqual(r_live.returncode, 0, f"live j1939 {extra}: {r_live.stderr}")
                self.assertEqual(r_off.returncode, 0, f"offline j1939 {extra}: {r_off.stderr}")
                live_doc = json.loads(r_live.stdout)
                off_doc = json.loads(r_off.stdout)
                # Warm server J1939IndexCache may skip chunks that a cold offline open scans;
                # every semantic field (items, frames, decoded, retention, cursors, flags) must match identically.
                for doc in (live_doc, off_doc):
                    if "scanned_chunks" in doc and "skipped_chunks" in doc:
                        self.assertEqual(
                            doc["scanned_chunks"] + doc["skipped_chunks"],
                            doc["total_chunks_in_range"],
                        )
                        doc.pop("scanned_chunks")
                        doc.pop("skipped_chunks")
                    if "skipped_non_j1939_frames" in doc:
                        self.assertIsInstance(doc["skipped_non_j1939_frames"], int)
                        self.assertGreaterEqual(doc["skipped_non_j1939_frames"], 0)
                        doc.pop("skipped_non_j1939_frames")
                self.assertEqual(live_doc, off_doc, f"j1939 parity mismatch: {extra}")

            # Verify key decode invariants directly on live output:
            live_wide_list = json.loads(
                self._run_cli(
                    "--server", addr, "j1939", "--network", "CAN1", "--pgn", "0x1FF20",
                    "--codec", str(fx["j1939_dbc"]), "--json",
                ).stdout
            )["items"][0]
            self.assertNotIn("data", live_wide_list)
            self.assertNotIn("frames", live_wide_list)
            self.assertTrue(live_wide_list["data_truncated"])
            self.assertEqual(len(live_wide_list["data_preview"]), 32)
            wsigs = {s["name"]: s for s in live_wide_list["decoded"]["signals"]}
            self.assertEqual(wsigs["Total"]["raw"], str(fx["big_total"]))
            self.assertEqual(wsigs["Total"]["raw_hex"], hex(fx["big_total"]))
            self.assertEqual(wsigs["CustomInv"]["physical"], 75.0)

            live_aborted_det = json.loads(
                self._run_cli(
                    "--server", addr, "j1939", "--detail", str(fx["aborted_first_seq"]),
                    "--codec", f"CAN1={fx['j1939_dbc']}", "--json",
                ).stdout
            )
            self.assertEqual(live_aborted_det["decoded"]["status"], "transfer_incomplete")
            self.assertEqual(live_aborted_det["decoded"]["signals"], [])
            self.assertEqual([f["role"] for f in live_aborted_det["frames"]], ["rts", "cts", "dt", "abort"])

            # 4. Composite cursor forward paging on live `j1939`.
            p1 = json.loads(self._run_cli("--server", addr, "j1939", "--network", "CAN1", "--limit", "2", "--json").stdout)
            p2 = json.loads(
                self._run_cli(
                    "--server", addr, "j1939", "--network", "CAN1",
                    "--after-at-ns", str(p1["cursor_at_ns"]),
                    "--after-seq", str(p1["cursor_seq"]),
                    "--limit", "2", "--json",
                ).stdout
            )
            self.assertEqual([m["first_seq"] for m in p1["items"]], [2, 3])
            self.assertEqual([m["first_seq"] for m in p2["items"]], [9, 13])

            # 5. Not-found `--detail` -> exit 1 with JSON payload.
            r_nf = self._run_cli("--server", addr, "j1939", "--detail", "99999", "--json")
            self.assertEqual(r_nf.returncode, 1)
            self.assertFalse(json.loads(r_nf.stdout)["found"])
            self.assertIn("not found", r_nf.stderr)

            # 6. Q8 codec bus conflict fails atomically with exit 1 even when 0 rows match.
            r_conf = self._run_cli(
                "--server", addr, "can", "--network", "CAN1", "--id", "0x7FF",
                "--codec", str(fx["raw_dbc"]),
                "--codec", str(fx["conflict_dbc"]),
                "--json",
            )
            self.assertEqual(r_conf.returncode, 1)
            self.assertEqual(r_conf.stdout, "")
            self.assertIn("EngineRaw", r_conf.stderr)
            self.assertIn("EngineRawConflict", r_conf.stderr)

            # 7. YAML `Wide` + `Inverted` parity if PyYAML is installed.
            try:
                import yaml  # noqa: F401
            except ImportError:
                return
            r_yaml_live = self._run_cli(
                "--server", addr, "j1939", "--detail", str(fx["wide_first_seq"]),
                "--codec", f"CAN1={_CODEC_TEST_YAML}", "--json",
            )
            r_yaml_off = self._run_cli(
                "timeline", "j1939", str(fx["canlog"]), "--detail", str(fx["wide_first_seq"]),
                "--codec", f"CAN1={_CODEC_TEST_YAML}", "--json",
            )
            self.assertEqual(r_yaml_live.returncode, 0, r_yaml_live.stderr)
            self.assertEqual(r_yaml_off.returncode, 0, r_yaml_off.stderr)
            self.assertEqual(json.loads(r_yaml_live.stdout), json.loads(r_yaml_off.stdout))

    def test_real_grpc_evicted_detail_and_ring_drop_reporting(self) -> None:
        from test_can_log_unit import _RawFrame, write_test_canlog

        with tempfile.TemporaryDirectory() as tmp:
            ev_path = pathlib.Path(tmp) / "evicted.canlog"
            write_test_canlog(
                ev_path,
                ["CAN1"],
                [[_RawFrame(at_ns=50_000_000, net_idx=0, can_id=0x0CF00400, extended=True, data=b"\x11" * 8)]],
                first_seq=10,
                total_frames=10,
                net_drops=[(10, 9, 1, 1_000_000, 50_000_000)],
            )
            addr = self._start_can_grpc_server(ev_path, simulate_open_ring=True)

            # Evicted J1939 detail over real gRPC -> exit 0, evicted=True, found=False.
            r_ev_json = self._run_cli("--server", addr, "j1939", "--detail", "3", "--json")
            self.assertEqual(r_ev_json.returncode, 0, r_ev_json.stderr)
            ev_doc = json.loads(r_ev_json.stdout)
            self.assertFalse(ev_doc["found"])
            self.assertTrue(ev_doc["evicted"])
            self.assertEqual(ev_doc["retention"]["dropped_frames"], 9)

            r_ev_txt = self._run_cli("--server", addr, "j1939", "--detail", "3")
            self.assertEqual(r_ev_txt.returncode, 0, r_ev_txt.stderr)
            self.assertIn("evicted", r_ev_txt.stdout.lower())

            # Raw `can` & `j1939` text output show ring eviction/drop summary when ring has drops.
            r_can_txt = self._run_cli("--server", addr, "can", "--from-ms", "1", "--to-ms", "60")
            self.assertEqual(r_can_txt.returncode, 0, r_can_txt.stderr)
            self.assertIn("WARNING: requested range overlaps evicted frames", r_can_txt.stdout)
            self.assertIn("dropped=9 untimed_dropped=1", r_can_txt.stdout)

            r_j_txt = self._run_cli("--server", addr, "j1939", "--from-ms", "1", "--to-ms", "60")
            self.assertEqual(r_j_txt.returncode, 0, r_j_txt.stderr)
            self.assertIn("dropped=9 untimed_dropped=1", r_j_txt.stdout)


if __name__ == "__main__":
    unittest.main()
