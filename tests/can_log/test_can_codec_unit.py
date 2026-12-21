# SPDX-License-Identifier: MIT
"""Stdlib-only (`python -S` safe) end-to-end unit tests for `vehicle_sil_control.can_codec`."""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

import vehicle_sil_control
from vehicle_sil_control import (
    CanCodecConflictError,
    CanCodecDbcError,
    CanCodecError,
    CanCodecNotFoundError,
    CanCodecRegistry,
)


class TestCanCodecRegistryStdlib(unittest.TestCase):
    def test_lazy_imports_stay_stdlib_only(self) -> None:
        self.assertIn("CanCodecRegistry", vehicle_sil_control.__all__)
        env = dict(os.environ)
        env["PYTHONPATH"] = str(pathlib.Path(__file__).resolve().parents[2] / "python")
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys, vehicle_sil_control as c; "
                "from vehicle_sil_control import CanCodecRegistry, CanCodecError, CanCodecConflictError, "
                "CanCodecDbcError, dbc_to_codec_json; "
                "assert 'grpc' not in sys.modules and 'yaml' not in sys.modules "
                "and 'vehicle_sil_control.client' not in sys.modules "
                "and 'vehicle_sil_control._native_can_log' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_register_dbc_decode_raw_and_j1939_and_conflict(self) -> None:
        raw_dbc = """
BO_ 256 EngineRaw: 8 Engine
 SG_ Speed : 0|16@1+ (0.125,0) [0|8000] "rpm" Cab
 SG_ InvTemp : 16|8@1+ (-0.5,100) [-25|100] "C" Cab
 SG_ Gear : 24|4@1+ (1,0) [0|0] "" Cab
VAL_ 256 Gear 0 "Park" 1 "Reverse" 2 "Neutral" 3 "Drive" ;
"""
        propa_id = 0x80000000 | 0x18EF2180
        j1939_dbc = f"""
BO_ {propa_id} PropA: 12 Controller
 SG_ Head : 0|8@1+ (1,0) [0|250] "" Vector__XXX
 SG_ Tail : 80|16@1+ (0.125,0) [0|8000] "rpm" Vector__XXX
BA_ "ProtocolType" "J1939";
BA_ "VFrameFormat" BO_ {propa_id} 3;
"""
        with CanCodecRegistry() as reg:
            self.assertTrue(reg.is_open)
            self.assertTrue(reg.library_path.is_file())

            s1 = reg.register_dbc("CAN1", text=raw_dbc, filename="raw.dbc", source_id="c-raw")
            self.assertEqual(s1["id"], "c-raw")
            self.assertEqual(s1["network"], "CAN1")
            self.assertEqual(s1["filename"], "raw.dbc")
            self.assertEqual(s1["raw_count"], 1)
            self.assertEqual(s1["j1939_count"], 0)

            s2 = reg.register_dbc("CAN1", text=j1939_dbc, filename="j1939.dbc")
            self.assertEqual(s2["j1939_count"], 1)

            listed = reg.list("CAN1")
            self.assertEqual(len(listed), 2)
            self.assertEqual(reg.list("CAN2"), [])

            # Decode raw via decode_raw() and decode_frame() convenience wrapper.
            # Speed=1600 (0x0640 -> 200.0 rpm), InvTemp=200 (0xC8 -> 0.0 C), Gear=3 ("Drive")
            frame_hex = "4006C80300000000"
            dec = reg.decode_raw(network="CAN1", can_id=256, extended=False, data=frame_hex)
            self.assertTrue(dec["matched"])
            self.assertEqual(dec["status"], "decoded")
            self.assertEqual(dec["filename"], "raw.dbc")
            by_name = {s["name"]: s for s in dec["signals"]}
            self.assertEqual(by_name["Speed"]["raw"], "1600")
            self.assertEqual(by_name["Speed"]["physical"], 200.0)
            self.assertEqual(by_name["InvTemp"]["physical"], 0.0)
            self.assertEqual(by_name["Gear"]["state"], "valid")
            self.assertEqual(by_name["Gear"]["enum_name"], "Drive")
            self.assertIsNone(by_name["Gear"]["physical"])

            dec2 = reg.decode_frame({
                "network": "CAN1",
                "id": 256,
                "extended": False,
                "rtr": False,
                "data": frame_hex,
            })
            self.assertEqual(dec2["status"], "decoded")

            # Decode 12-byte complete J1939 TP message (PGN 0xEF00, SA=0x80, DA=0x21).
            tp_payload = bytes([0x2A, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xE8, 0x03])
            jdec = reg.decode_j1939_message({
                "network": "CAN1",
                "pgn": 0xEF00,
                "sa": 0x80,
                "da": 0x21,
                "transport": "rts_cts",
                "status": "complete",
                "expected_length": 12,
                "data": tp_payload.hex().upper(),
            })
            self.assertTrue(jdec["matched"])
            self.assertEqual(jdec["status"], "decoded")
            j_sigs = {s["name"]: s for s in jdec["signals"]}
            self.assertEqual(j_sigs["Head"]["raw"], "42")
            self.assertEqual(j_sigs["Tail"]["physical"], 125.0)

            # Non-complete J1939 TP -> transfer_incomplete, zero signals (Q3).
            jinc = reg.decode_j1939(
                network="CAN1",
                pgn=0xEF00,
                sa=0x80,
                da=0x21,
                transport="rts_cts",
                status="aborted_by_sender",
                expected_length=12,
                data=b"",
            )
            self.assertEqual(jinc["status"], "transfer_incomplete")
            self.assertEqual(jinc["transfer_status"], "aborted_by_sender")
            self.assertEqual(jinc["signals"], [])

            # Q8 conflict detection on same bus reports both filenames & definition names.
            conflict_json = {
                "schema_version": 1,
                "messages": [
                    {
                        "name": "OverlapPropA",
                        "kind": "j1939",
                        "pgn": 0xEF00,
                        "length": 12,
                        "signals": [],
                    }
                ],
            }
            with self.assertRaises(CanCodecConflictError) as ctx:
                reg.register_json("CAN1", conflict_json, filename="conflict.json")
            self.assertEqual(len(ctx.exception.conflicts), 1)
            c0 = ctx.exception.conflicts[0]
            self.assertEqual(c0["existing_file"], "j1939.dbc")
            self.assertEqual(c0["existing_definition"], "PropA")
            self.assertEqual(c0["incoming_file"], "conflict.json")
            self.assertEqual(c0["incoming_definition"], "OverlapPropA")

            # Same definition succeeds on another bus CAN2 (Q7).
            s3 = reg.register_json("CAN2", conflict_json, filename="conflict.json")
            self.assertEqual(s3["network"], "CAN2")

            # Unregister + not found + clear.
            reg.unregister("c-raw")
            with self.assertRaises(CanCodecNotFoundError):
                reg.unregister("c-raw")

            removed_can1 = reg.clear("CAN1")
            self.assertEqual(removed_can1, [s2["id"]])
            removed_rest = reg.clear()
            self.assertEqual(removed_rest, [s3["id"]])
            self.assertEqual(reg.list(), [])

        self.assertFalse(reg.is_open)

    def test_register_file_dispatch_and_yaml_if_available(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p_json = pathlib.Path(tmp) / "m.json"
            p_json.write_text(
                '{"schema_version":1,"messages":[{"name":"M","kind":"raw","can_id":1,"extended":false,"length":8,"signals":[]}]}',
                encoding="utf-8",
            )
            p_dbc = pathlib.Path(tmp) / "m.dbc"
            p_dbc.write_text('BO_ 2 M2: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n', encoding="utf-8")
            p_mux = pathlib.Path(tmp) / "mux.dbc"
            p_mux.write_text('BO_ 3 MuxM: 8 ECU\n SG_ S M : 0|8@1+ (1,0) [0|0] "" ECU\n', encoding="utf-8")
            p_bad = pathlib.Path(tmp) / "m.txt"
            p_bad.write_text("hi", encoding="utf-8")

            with CanCodecRegistry() as reg:
                self.assertEqual(reg.register_file("CAN1", p_json)["filename"], "m.json")
                self.assertEqual(reg.register_file("CAN1", p_dbc)["filename"], "m.dbc")
                with self.assertRaises(CanCodecDbcError):
                    reg.register_file("CAN1", p_mux)
                with self.assertRaises(CanCodecError):
                    reg.register_file("CAN1", p_bad)

    def test_register_yaml_lazy_behavior(self) -> None:
        from vehicle_sil_control import CanCodecYamlError

        yaml_text = """
vehicle_sil_codec: 1
messages:
  - name: BrakeRaw
    can_id: 0x300
    signals:
      - {name: pressure, start_bit: 0, length: 8, scale: -1, offset: 255, unit: kPa}
"""
        try:
            import yaml  # noqa: F401
            has_yaml = True
        except ImportError:
            has_yaml = False

        with CanCodecRegistry() as reg:
            if has_yaml:
                summary = reg.register_yaml("CAN1", text=yaml_text, filename="brake.yaml")
                self.assertEqual(summary["filename"], "brake.yaml")
                dec = reg.decode_raw(network="CAN1", can_id=0x300, extended=False, data=bytes([55, 0, 0, 0, 0, 0, 0, 0]))
                self.assertEqual(dec["status"], "decoded")
                self.assertEqual(dec["signals"][0]["physical"], 200.0)

                # Atomicity: failed YAML registration (missing header / forbidden spelling) preserves existing codecs.
                for bad_yaml in (
                    "messages:\n  - {name: LegacyNoHeader, can_id: 0x301}\n",
                    "vehicle_sil_codec: 1\nmessages:\n  - {name: BadBin, can_id: 0b101}\n",
                ):
                    with self.assertRaises(CanCodecYamlError):
                        reg.register_yaml("CAN1", text=bad_yaml, filename="bad.yaml")
                still_dec = reg.decode_raw(network="CAN1", can_id=0x300, extended=False, data=bytes([55, 0, 0, 0, 0, 0, 0, 0]))
                self.assertEqual(still_dec["status"], "decoded")
                self.assertEqual(still_dec["signals"][0]["physical"], 200.0)
            else:
                with self.assertRaises(CanCodecYamlError):
                    reg.register_yaml("CAN1", text=yaml_text, filename="brake.yaml")

    def test_18byte_golden_j1939_and_raw_11_29_bit_distinction(self) -> None:
        try:
            import yaml  # noqa: F401
        except ImportError:
            self.skipTest("PyYAML not available")

        golden_yaml = """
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
        with CanCodecRegistry() as reg:
            reg.register_yaml("CAN1", text=golden_yaml, filename="golden.yaml")
            dec = reg.decode_j1939(network="CAN1", pgn=0xFF0A, sa=0x80, da=0xFF, data=payload)
            self.assertEqual(dec["status"], "decoded")
            self.assertEqual(dec["definition"]["name"], "Golden18")
            sigs = {s["name"]: s for s in dec["signals"]}
            self.assertEqual(sigs["wide_enum"]["raw"], "9007199254740993")
            self.assertEqual(sigs["wide_enum"]["enum_name"], "hi_id")
            self.assertEqual(sigs["be_scaled"]["raw"], "24")
            self.assertEqual(sigs["be_scaled"]["physical"], 2.0)

            # Same numeric can_id 0x123 resolves distinctly by extended flag (11-bit vs 29-bit).
            d11 = reg.decode_raw(network="CAN1", can_id=0x123, extended=False, data=bytes([10, 0, 0, 0, 0, 0, 0, 0]))
            d29 = reg.decode_raw(network="CAN1", can_id=0x123, extended=True, data=bytes([10, 0, 0, 0, 0, 0, 0, 0]))
            self.assertEqual(d11["definition"]["name"], "Raw11")
            self.assertEqual(d11["signals"][0]["physical"], 10.0)
            self.assertEqual(d29["definition"]["name"], "Raw29")
            self.assertEqual(d29["signals"][0]["physical"], 20.0)

    def test_embedded_nul_bytes_in_payloads_and_rejected_in_ids(self) -> None:
        raw_def = {
            "schema_version": 1,
            "messages": [
                {
                    "name": "NulRaw",
                    "kind": "raw",
                    "can_id": 0x123,
                    "extended": False,
                    "length": 8,
                    "signals": [
                        {
                            "name": "head",
                            "start_bit": 0,
                            "length": 8,
                            "byte_order": "little",
                            "signed": False,
                            "kind": "numeric",
                            "scale": 1.0,
                            "offset": 0.0,
                            "raw_min": "0",
                            "raw_max": "255",
                        },
                        {
                            "name": "after_nul",
                            "start_bit": 48,
                            "length": 16,
                            "byte_order": "little",
                            "signed": False,
                            "kind": "numeric",
                            "scale": 1.0,
                            "offset": 0.0,
                            "raw_min": "0",
                            "raw_max": "65535",
                        },
                    ],
                },
                {
                    "name": "NulTp",
                    "kind": "j1939",
                    "pgn": 0xFF20,
                    "length": 12,
                    "signals": [
                        {
                            "name": "tail",
                            "start_bit": 80,
                            "length": 16,
                            "byte_order": "little",
                            "signed": False,
                            "kind": "numeric",
                            "scale": 1.0,
                            "offset": 0.0,
                            "raw_min": "0",
                            "raw_max": "65535",
                        },
                    ],
                },
            ],
        }
        with CanCodecRegistry() as reg:
            reg.register_json("CAN1", raw_def, filename="nul.json", source_id="s1")

            # Raw payload starting with embedded NUL bytes must not truncate through ctypes.
            raw_payload = b"\x00\x00\x00\x00\x00\x00\x34\x12"
            dec_raw = reg.decode_raw(network="CAN1", can_id=0x123, extended=False, data=raw_payload)
            self.assertEqual(dec_raw["status"], "decoded")
            raw_sigs = {s["name"]: s for s in dec_raw["signals"]}
            self.assertEqual(raw_sigs["head"]["raw"], "0")
            self.assertEqual(raw_sigs["after_nul"]["raw"], str(0x1234))

            # J1939 TP payload with leading NUL bytes must not truncate through ctypes.
            tp_payload = b"\x00" * 10 + b"\x78\x56"
            dec_tp = reg.decode_j1939(
                network="CAN1",
                pgn=0xFF20,
                sa=0x10,
                transport="bam",
                status="complete",
                expected_length=12,
                data=tp_payload,
            )
            self.assertEqual(dec_tp["status"], "decoded")
            self.assertEqual(dec_tp["signals"][0]["raw"], str(0x5678))

            # Reject embedded NUL in network, filename, and source_id.
            with self.assertRaises(CanCodecError):
                reg.register_json("CAN\x001", raw_def, filename="ok.json")
            with self.assertRaises(CanCodecError):
                reg.register_json("CAN2", raw_def, filename="bad\x00.json")
            with self.assertRaises(CanCodecError):
                reg.register_json("CAN2", raw_def, filename="ok.json", source_id="id\x001")
            with self.assertRaises(CanCodecError):
                reg.register_dbc("CAN\x001", text='BO_ 1 M: 8 E\n')
            with self.assertRaises(CanCodecError):
                reg.register_dbc("CAN2", text='BO_ 1 M: 8 E\n', filename="bad\x00.dbc")
            with self.assertRaises(CanCodecError):
                reg.register_dbc("CAN2", text='BO_ 1 M: 8 E\n', source_id="bad\x00id")
            with self.assertRaises(CanCodecError):
                reg.unregister("s\x001")
            with self.assertRaises(CanCodecError):
                reg.clear("CAN\x001")
            with self.assertRaises(CanCodecError):
                reg.list("CAN\x001")
            with self.assertRaises(CanCodecError):
                reg.decode_raw(network="CAN\x001", can_id=0x123, extended=False, data=b"\x00" * 8)
            with self.assertRaises(CanCodecError):
                reg.decode_j1939(network="CAN\x001", pgn=0xFF20, sa=0x10, data=b"\x00" * 12)

    def test_hex_whitespace_normalization_consistency(self) -> None:
        from vehicle_sil_control.can_codec import _normalize_payload

        self.assertEqual(_normalize_payload("", max_len=64), b"")
        self.assertEqual(_normalize_payload("   \t\n ", max_len=64), b"")
        self.assertEqual(_normalize_payload("01 02", max_len=64), b"\x01\x02")
        self.assertEqual(_normalize_payload("01 02 03", max_len=64), b"\x01\x02\x03")
        self.assertEqual(_normalize_payload(" 0a\t0b\r\n0c ", max_len=64), b"\x0a\x0b\x0c")
        with self.assertRaises(CanCodecError):
            _normalize_payload("01 2", max_len=64)
        with self.assertRaises(CanCodecError):
            _normalize_payload("01\u00a002", max_len=64)
        with self.assertRaises(CanCodecError):
            _normalize_payload("01 GG", max_len=64)

    def test_revision_and_decode_summary_batch_stdlib(self) -> None:
        raw_def = {
            "schema_version": 1,
            "messages": [
                {
                    "name": "BigSig",
                    "kind": "raw",
                    "can_id": 0x100,
                    "extended": False,
                    "length": 8,
                    "signals": [
                        {"name": "u64", "start_bit": 0, "length": 64, "signed": False, "scale": 1.0, "offset": 0.0}
                    ],
                },
                {
                    "name": "TpMax",
                    "kind": "j1939",
                    "pgn": 0xFF40,
                    "length": 1785,
                    "signals": [
                        {"name": "head", "start_bit": 0, "length": 8, "signed": False, "scale": 1.0, "offset": 0.0},
                        {"name": "tail", "start_bit": 1784 * 8, "length": 8, "signed": False, "scale": 1.0, "offset": 0.0},
                    ],
                },
            ],
        }
        with CanCodecRegistry() as reg:
            self.assertEqual(reg.revision(), 0)
            rev_empty_clear, removed_empty = reg.clear_with_revision()
            self.assertEqual(rev_empty_clear, 0)
            self.assertEqual(removed_empty, [])

            sum_reg = reg.register_json("CAN1", raw_def, filename="big.json", source_id="s1")
            self.assertEqual(sum_reg["codec_revision"], 1)
            self.assertEqual(reg.revision(), 1)
            rev_list, items = reg.list_with_revision()
            self.assertEqual(rev_list, 1)
            self.assertEqual(len(items), 1)

            # Empty batch succeeds and returns current codec_revision.
            self.assertEqual(reg.decode_summary_batch([]), {"codec_revision": 1, "items": []})

            # Contiguous arena batch across Raw (including leading NUL bytes & `id` alias),
            # 1785-byte J1939 TP Complete, non-Complete J1939 TP (A-B1), RTR, and Unmatched.
            tp_payload = b"\x00" * 1784 + b"\xAB"
            batch = reg.decode_summary_batch(
                [
                    {
                        "kind": "raw",
                        "network": "CAN1",
                        "can_id": 0x100,
                        "extended": False,
                        "data": bytes.fromhex("FFFFFFFFFFFF3F00"),
                    },
                    {
                        "kind": "raw",
                        "network": "CAN1",
                        "id": 0x100,
                        "extended": False,
                        "data": b"\x00\x00\x00\x00\x00\x00\x20\x00",
                    },
                    {
                        "kind": "j1939",
                        "network": "CAN1",
                        "pgn": 0xFF40,
                        "sa": 0x10,
                        "status": "complete",
                        "data": tp_payload,
                    },
                    {
                        "kind": "j1939",
                        "network": "CAN1",
                        "pgn": 0xFF40,
                        "sa": 0x10,
                        "status": "incomplete",
                        "data": tp_payload,
                    },
                    {
                        "kind": "raw",
                        "network": "CAN1",
                        "can_id": 0x100,
                        "extended": False,
                        "rtr": True,
                        "data": b"",
                    },
                    {
                        "kind": "raw",
                        "network": "CAN1",
                        "can_id": 0x200,
                        "extended": False,
                        "data": b"\x00" * 8,
                    },
                ],
                max_signals=6,
            )
            self.assertEqual(batch["codec_revision"], 1)
            self.assertEqual(batch["items"][0]["signals"][0]["exact"], "18014398509481983")
            # Leading NUL bytes in arena item #1 must not truncate 2^53 = 9007199254740992.
            self.assertEqual(batch["items"][1]["signals"][0]["exact"], "9007199254740992")
            self.assertEqual(batch["items"][2]["status"], "decoded")
            self.assertEqual(batch["items"][2]["signals"][1]["physical"], float(0xAB))
            # Non-Complete J1939 TP invariant (A-B1).
            self.assertEqual(batch["items"][3]["status"], "transfer_incomplete")
            self.assertEqual(batch["items"][3]["total_signals"], 0)
            self.assertEqual(batch["items"][3]["error_count"], 0)
            self.assertEqual(batch["items"][3]["signals"], [])
            # Matched RTR retains definition total_signals.
            self.assertEqual(batch["items"][4]["status"], "rtr_frame")
            self.assertEqual(batch["items"][4]["total_signals"], 1)
            self.assertEqual(batch["items"][4]["signals"], [])
            self.assertIsNone(batch["items"][5])

            # Stringified benchmark mode.
            str_batch = reg.decode_summary_batch(
                [{"kind": "raw", "network": "CAN1", "can_id": 0x100, "data": "FFFFFFFFFFFF3F00"}],
                max_signals=1,
                stringified=True,
            )
            self.assertIn("18014398509481983", str_batch["items"][0]["summary_text"])

            # Input validation rejections (max_signals outside 1..64, non-sequence items, bad fields).
            for bad_ms in (0, -1, 65, True, "6"):
                with self.assertRaises(CanCodecError):
                    reg.decode_summary_batch([], max_signals=bad_ms)  # type: ignore[arg-type]
            with self.assertRaises(CanCodecError):
                reg.decode_summary_batch([], stringified=1)  # type: ignore[arg-type]
            for bad_seq in ("", b"", {}, 123):
                with self.assertRaises(CanCodecError):
                    reg.decode_summary_batch(bad_seq)  # type: ignore[arg-type]
            for bad_item in (
                "not-a-dict",
                {"kind": "other", "network": "CAN1"},
                {"kind": "raw", "network": "CAN\x001", "can_id": 1},
                {"kind": "raw", "network": "CAN1", "can_id": 0x800, "extended": False},
                {"kind": "raw", "network": "CAN1", "can_id": 1, "data": b"\x00" * 65},
                {"kind": "j1939", "network": "CAN1", "pgn": 0x40000, "sa": 0},
                {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 256},
                {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 0, "status": "bogus"},
                {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 0, "data": b"\x00" * 1786},
            ):
                with self.assertRaises(CanCodecError):
                    reg.decode_summary_batch([bad_item])  # type: ignore[list-item]

            # Single-row decode_raw / decode_j1939 also include codec_revision.
            self.assertEqual(
                reg.decode_raw(network="CAN1", can_id=0x100, extended=False, data=b"\x00" * 8)["codec_revision"],
                1,
            )
            self.assertEqual(
                reg.decode_j1939(network="CAN1", pgn=0xFF40, sa=0x10, status="incomplete")["codec_revision"],
                1,
            )

            self.assertEqual(reg.unregister_with_revision("s1"), 2)
            self.assertEqual(reg.revision(), 2)

            reg.register_json("CAN1", raw_def, filename="big2.json", source_id="s2")
            rev_clear, removed_ids = reg.clear_with_revision("CAN1")
            self.assertEqual(rev_clear, 4)
            self.assertEqual(removed_ids, ["s2"])

        # Closed registry raises CanCodecError cleanly.
        with self.assertRaises(CanCodecError):
            reg.revision()
        with self.assertRaises(CanCodecError):
            reg.decode_summary_batch([])

    def test_failed_dbc_registration_preserves_revision_and_allows_reload(self) -> None:
        valid_initial = (
            'BO_ 512 InitialMsg: 8 ECU\n'
            ' SG_ Count : 0|16@1+ (1,0) [0|0] "" ECU\n'
        )
        n03_bad_dbc = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'SIG_VALTYPE_ 256 V :\n'
            ' 1;\n'
        )
        malformed_dbc = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'SIG_VALTYPE_ 256 V : 0\n'
        )
        valid_reloaded = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'SIG_VALTYPE_ 256 V :\n'
            ' 0;\n'
        )
        with CanCodecRegistry() as reg:
            self.assertEqual(reg.revision(), 0)
            s1 = reg.register_dbc("CAN1", text=valid_initial, filename="initial.dbc", source_id="src-init")
            self.assertEqual(s1["codec_revision"], 1)
            self.assertEqual(reg.revision(), 1)

            # Failed DBC registrations (multiline float + missing semicolon) preserve revision & existing codecs.
            for bad_text, fname, expected_reason in (
                (n03_bad_dbc, "repro_n03.dbc", "float-signal-unsupported"),
                (malformed_dbc, "missing_semi.dbc", "syntax-error"),
            ):
                with self.assertRaises(CanCodecDbcError) as ctx:
                    reg.register_dbc("CAN1", text=bad_text, filename=fname, source_id="src-bad")
                self.assertEqual(ctx.exception.reason, expected_reason)
                self.assertEqual(reg.revision(), 1)
                rev_list, items = reg.list_with_revision("CAN1")
                self.assertEqual(rev_list, 1)
                self.assertEqual([it["id"] for it in items], ["src-init"])

            # Existing registration continues to decode normally after failures.
            dec1 = reg.decode_raw(network="CAN1", can_id=512, extended=False, data=bytes([42, 0, 0, 0, 0, 0, 0, 0]))
            self.assertEqual(dec1["status"], "decoded")
            self.assertEqual(dec1["codec_revision"], 1)
            self.assertEqual(dec1["signals"][0]["physical"], 42.0)

            # Re-registration with fixed valid DBC succeeds and advances revision to 2.
            s2 = reg.register_dbc("CAN1", text=valid_reloaded, filename="fixed_n03.dbc", source_id="src-fixed")
            self.assertEqual(s2["codec_revision"], 2)
            self.assertEqual(reg.revision(), 2)
            dec2 = reg.decode_raw(network="CAN1", can_id=256, extended=False, data=bytes([100, 0, 0, 0, 0, 0, 0, 0]))
            self.assertEqual(dec2["status"], "decoded")
            self.assertEqual(dec2["codec_revision"], 2)
            self.assertEqual(dec2["signals"][0]["physical"], 100.0)


if __name__ == "__main__":
    unittest.main()
