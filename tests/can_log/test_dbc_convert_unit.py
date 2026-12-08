# SPDX-License-Identifier: MIT
"""Stdlib-only (`python -S` safe) unit tests for `vehicle_sil_control.dbc_convert`."""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

from vehicle_sil_control.dbc_convert import (
    CanCodecDbcError,
    CanCodecError,
    dbc_file_to_codec_json,
    dbc_to_codec_json,
)


class TestDbcConvertStdlib(unittest.TestCase):
    def test_stdlib_only_imports(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(pathlib.Path(__file__).resolve().parents[2] / "python")
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "import sys, vehicle_sil_control.dbc_convert, vehicle_sil_control.codec_yaml; "
                "assert 'yaml' not in sys.modules and 'grpc' not in sys.modules",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_standard_and_extended_raw_messages(self) -> None:
        ext_raw_id = 0x80000000 | 0x18F00400
        dbc = f"""
VERSION ""

BO_ 3221225472 VECTOR__INDEPENDENT_SIG_MSG: 0 Vector__XXX
 SG_ OrphanSig : 0|8@1+ (1,0) [0|0] "" Vector__XXX

BO_ 256 EngineRaw: 8 Engine
 SG_ Speed : 0|16@1+ (0.125,0) [0|8000] "rpm" Cab
 SG_ InvTemp : 16|8@1+ (-0.5,100) [-25|100] "C" Cab
 SG_ BigSigned : 31|16@0- (1,0) [0|0] "" Cab
 SG_ Gear : 48|4@1+ (1,0) [0|0] "" Cab

BO_ {ext_raw_id} ExtFrame: 8 Engine
 SG_ Counter : 0|64@1+ (1,0) [0|0] "" Cab

VAL_ 256 Gear 0 "Park" 1 "Reverse" 2 "Neutral" 3 "Drive" ;
CM_ BO_ 256 "Primary engine frame
multiline comment";
CM_ SG_ 256 Speed "Crankshaft speed";
"""
        doc = dbc_to_codec_json(dbc, filename="vehicle.dbc")
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(doc["source_name"], "vehicle.dbc")
        self.assertEqual(len(doc["messages"]), 2)

        m0 = doc["messages"][0]
        self.assertEqual(m0["name"], "EngineRaw")
        self.assertEqual(m0["kind"], "raw")
        self.assertEqual(m0["can_id"], 256)
        self.assertFalse(m0["extended"])
        self.assertEqual(m0["length"], 8)
        self.assertIn("multiline comment", m0["comment"])

        s_speed, s_inv, s_big, s_gear = m0["signals"]
        self.assertEqual(s_speed["byte_order"], "little")
        self.assertEqual(s_speed["scale"], 0.125)
        self.assertEqual(s_speed["raw_min"], "0")
        self.assertEqual(s_speed["raw_max"], "64000")
        self.assertEqual(s_speed["comment"], "Crankshaft speed")

        # Negative scale [-25|100] with scale=-0.5, offset=100:
        # max=100 -> (100-100)/(-0.5)=0 (raw_min), min=-25 -> (-25-100)/(-0.5)=250 (raw_max).
        self.assertEqual(s_inv["scale"], -0.5)
        self.assertEqual(s_inv["offset"], 100.0)
        self.assertEqual(s_inv["raw_min"], "0")
        self.assertEqual(s_inv["raw_max"], "250")

        # [0|0] unconstrained 16-bit signed Motorola.
        self.assertEqual(s_big["byte_order"], "big")
        self.assertTrue(s_big["signed"])
        self.assertEqual(s_big["raw_min"], "-32768")
        self.assertEqual(s_big["raw_max"], "32767")

        # Pure enum from VAL_ with [0|0], unsigned, scale=1, offset=0, no unit.
        self.assertEqual(s_gear["kind"], "enum")
        self.assertEqual(s_gear["raw_min"], "0")
        self.assertEqual(s_gear["raw_max"], "3")
        self.assertEqual(
            s_gear["enumerators"],
            [
                {"name": "Park", "value": "0"},
                {"name": "Reverse", "value": "1"},
                {"name": "Neutral", "value": "2"},
                {"name": "Drive", "value": "3"},
            ],
        )

        # 64-bit unsigned raw_max must be exact decimal string (exceeds 53 bits).
        m1 = doc["messages"][1]
        self.assertEqual(m1["kind"], "raw")
        self.assertTrue(m1["extended"])
        self.assertEqual(m1["can_id"], 0x18F00400)
        self.assertEqual(m1["signals"][0]["raw_max"], str((1 << 64) - 1))

    def test_j1939_auto_and_explicit_modes_and_spn(self) -> None:
        eec1_id = 0x80000000 | 0x18F004FE
        propa_id = 0x80000000 | 0x18EF2180
        dbc = f"""
VERSION ""
BO_ {eec1_id} EEC1: 8 Engine
 SG_ EngineSpeed : 24|16@1+ (0.125,0) [0|8031.875] "rpm" Vector__XXX

BO_ {propa_id} PropA: 12 Controller
 SG_ LongSignal : 80|16@1+ (1,0) [0|0] "" Vector__XXX

BA_ "ProtocolType" "J1939";
BA_ "VFrameFormat" BO_ {eec1_id} 3;
BA_ "VFrameFormat" BO_ {propa_id} 3;
BA_ "SPN" SG_ {eec1_id} EngineSpeed 190;
"""
        doc = dbc_to_codec_json(dbc, filename="j1939.dbc", mode="auto")
        m0, m1 = doc["messages"]
        self.assertEqual(m0["kind"], "j1939")
        self.assertEqual(m0["pgn"], 0xF004)
        self.assertNotIn("sa", m0)
        self.assertNotIn("da", m0)
        self.assertEqual(m0["signals"][0]["spn"], 190)

        self.assertEqual(m1["kind"], "j1939")
        self.assertEqual(m1["pgn"], 0xEF00)
        self.assertEqual(m1["sa"], 0x80)
        self.assertEqual(m1["da"], 0x21)
        self.assertEqual(m1["length"], 12)

        # mode="raw" forces raw output even when ProtocolType is J1939 (for <=64B messages).
        doc_raw = dbc_to_codec_json(dbc, filename="j1939.dbc", mode="raw")
        self.assertEqual(doc_raw["messages"][0]["kind"], "raw")
        self.assertTrue(doc_raw["messages"][0]["extended"])
        self.assertEqual(doc_raw["messages"][0]["can_id"], 0x18F004FE)

        # mode="j1939" rejects 11-bit standard messages.
        with self.assertRaises(CanCodecDbcError):
            dbc_to_codec_json('BO_ 256 StdMsg: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n', mode="j1939")

    def test_q4_multiplexing_rejected_explicitly(self) -> None:
        dbc_mux = """
BO_ 512 MuxMsg: 8 ECU
 SG_ MuxSwitch M : 0|8@1+ (1,0) [0|0] "" ECU
 SG_ SigA m0 : 8|8@1+ (1,0) [0|0] "" ECU
"""
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_mux, filename="mux.dbc")
        err = ctx.exception
        self.assertIsInstance(err, CanCodecError)
        self.assertEqual(err.reason, "multiplexing-unsupported")
        self.assertEqual(err.filename, "mux.dbc")
        self.assertEqual(err.message_name, "MuxMsg")
        self.assertEqual(err.signal_name, "MuxSwitch")
        self.assertIn("MuxMsg", str(err))
        self.assertIn("multiplexing", str(err).lower())
        self.assertIn("selector", str(err))

    def test_q4_extended_multiplexing_sg_mul_val_rejected(self) -> None:
        dbc_ext_mux = """
BO_ 512 ExtMuxMsg: 8 ECU
 SG_ SigA : 0|8@1+ (1,0) [0|0] "" ECU
SG_MUL_VAL_ 512 SigA MuxSwitch 0-3;
"""
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_ext_mux, filename="ext_mux.dbc")
        self.assertEqual(ctx.exception.reason, "multiplexing-unsupported")
        self.assertEqual(ctx.exception.message_name, "ExtMuxMsg")
        self.assertEqual(ctx.exception.signal_name, "SigA")

    def test_sig_valtype_float_rejected_explicitly(self) -> None:
        dbc_float = """
BO_ 512 FloatMsg: 8 ECU
 SG_ FloatSig : 0|32@1- (1,0) [0|0] "" ECU
SIG_VALTYPE_ 512 FloatSig : 1;
"""
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_float, filename="float.dbc")
        self.assertEqual(ctx.exception.reason, "float-signal-unsupported")
        self.assertEqual(ctx.exception.message_name, "FloatMsg")
        self.assertEqual(ctx.exception.signal_name, "FloatSig")

    def test_zero_scale_and_overlaps_and_cp1252_file(self) -> None:
        with self.assertRaises(CanCodecDbcError):
            dbc_to_codec_json('BO_ 256 Bad: 8 ECU\n SG_ S : 0|8@1+ (0,0) [0|0] "" ECU\n')
        with self.assertRaises(CanCodecDbcError):
            dbc_to_codec_json(
                'BO_ 256 Bad: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n SG_ B : 4|8@1+ (1,0) [0|0] "" ECU\n'
            )

        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "latin.dbc"
            p.write_bytes('BO_ 256 TempMsg: 8 ECU\n SG_ Temp : 0|8@1+ (1,-40) [-40|215] "\xb0C" ECU\n'.encode("cp1252"))
            doc = dbc_file_to_codec_json(p)
            self.assertEqual(doc["source_name"], "latin.dbc")
            self.assertEqual(doc["messages"][0]["signals"][0]["unit"], "°C")

    def test_reject_reserved_bits_29_30_in_bo_ids(self) -> None:
        for bad_id in (0x20000001, 0x40000000, 0x60000123, 0xA0000123):
            with self.subTest(bad_id=hex(bad_id)):
                dbc = f'BO_ {bad_id} BadIdMsg: 8 ECU\n SG_ Sig : 0|8@1+ (1,0) [0|0] "" ECU\n'
                with self.assertRaises(CanCodecDbcError) as ctx:
                    dbc_to_codec_json(dbc, filename="bad_id.dbc")
                self.assertEqual(ctx.exception.reason, "invalid-id")
                self.assertEqual(ctx.exception.message_name, "BadIdMsg")

    def test_tab_delimited_statements_parsed_and_rejected(self) -> None:
        tab_dbc = (
            'VERSION ""\n'
            'BO_\t256\tTabMsg:\t8\tECU\n'
            '\tSG_\tSpeed\t:\t0|16@1+\t(0.125,0)\t[0|8000]\t"rpm"\tCab\n'
            'VAL_\t256\tSpeed\t0\t"Idle"\t;\n'
            'CM_\tBO_\t256\t"Tab comment";\n'
            'BA_\t"SPN"\tSG_\t256\tSpeed\t190;\n'
        )
        doc = dbc_to_codec_json(tab_dbc, filename="tab.dbc")
        self.assertEqual(len(doc["messages"]), 1)
        m = doc["messages"][0]
        self.assertEqual(m["name"], "TabMsg")
        self.assertEqual(m["comment"], "Tab comment")
        self.assertEqual(m["signals"][0]["name"], "Speed")
        self.assertEqual(m["signals"][0]["spn"], 190)

        tab_mux = (
            'BO_\t512\tTabMux:\t8\tECU\n'
            '\tSG_\tMux\tM\t:\t0|8@1+\t(1,0)\t[0|0]\t""\tECU\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(tab_mux, filename="tab_mux.dbc")
        self.assertEqual(ctx.exception.reason, "multiplexing-unsupported")
        self.assertEqual(ctx.exception.message_name, "TabMux")

        tab_mul_val = (
            'BO_\t512\tTabExtMux:\t8\tECU\n'
            '\tSG_\tSigA\t:\t0|8@1+\t(1,0)\t[0|0]\t""\tECU\n'
            'SG_MUL_VAL_\t512\tSigA\tMux\t0-1;\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(tab_mul_val, filename="tab_ext.dbc")
        self.assertEqual(ctx.exception.reason, "multiplexing-unsupported")
        self.assertEqual(ctx.exception.message_name, "TabExtMux")

        tab_valtype = (
            'BO_\t512\tTabFloat:\t8\tECU\n'
            '\tSG_\tF\t:\t0|32@1-\t(1,0)\t[0|0]\t""\tECU\n'
            'SIG_VALTYPE_\t512\tF\t:\t1;\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(tab_valtype, filename="tab_float.dbc")
        self.assertEqual(ctx.exception.reason, "float-signal-unsupported")
        self.assertEqual(ctx.exception.message_name, "TabFloat")

    def test_utf8_bom_m0m_double_escaped_quotes_and_crlf(self) -> None:
        bom_crlf_dbc = (
            '\ufeffBO_ 256 BomMsg: 8 ECU\r\n'
            ' SG_ Mode : 0|8@1+ (1,0) [0|0] "" ECU\r\n'
            'VAL_ 256 Mode 0 "Say \\"Hi\\"" 1 "Back\\\\slash" ;\r\n'
            'CM_ BO_ 256 "Msg \\"quoted\\" comment";\r\n'
            'CM_ SG_ 256 Mode "Sig \\"quoted\\"";\r\n'
        )
        doc = dbc_to_codec_json(bom_crlf_dbc, filename="bom.dbc")
        self.assertEqual(len(doc["messages"]), 1)
        m = doc["messages"][0]
        self.assertEqual(m["name"], "BomMsg")
        self.assertEqual(m["comment"], 'Msg "quoted" comment')
        sig = m["signals"][0]
        self.assertEqual(sig["comment"], 'Sig "quoted"')
        self.assertEqual(
            sig["enumerators"],
            [
                {"name": 'Say "Hi"', "value": "0"},
                {"name": "Back\\slash", "value": "1"},
            ],
        )

        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "bom_file.dbc"
            p.write_bytes(bom_crlf_dbc.encode("utf-8"))
            doc_file = dbc_file_to_codec_json(p)
            self.assertEqual(doc_file["messages"][0]["name"], "BomMsg")

        # Nested mux indicator m0M rejected.
        dbc_m0m = (
            'BO_ 512 NestedMux: 8 ECU\r\n'
            ' SG_ SubMux m0M : 0|8@1+ (1,0) [0|0] "" ECU\r\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_m0m, filename="m0m.dbc")
        self.assertEqual(ctx.exception.reason, "multiplexing-unsupported")
        self.assertEqual(ctx.exception.message_name, "NestedMux")
        self.assertEqual(ctx.exception.signal_name, "SubMux")

        # SIG_VALTYPE_ 2 (IEEE-754 64-bit double) rejected.
        dbc_double = (
            'BO_ 512 DoubleMsg: 8 ECU\r\n'
            ' SG_ D : 0|64@1- (1,0) [0|0] "" ECU\r\n'
            'SIG_VALTYPE_ 512 D : 2;\r\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_double, filename="double.dbc")
        self.assertEqual(ctx.exception.reason, "float-signal-unsupported")
        self.assertEqual(ctx.exception.message_name, "DoubleMsg")
        self.assertEqual(ctx.exception.signal_name, "D")
        self.assertIn("double", str(ctx.exception).lower())

    def test_duplicate_bo_raw_id_rejected(self) -> None:
        dup_dbc = (
            'BO_ 256 FirstMsg: 8 ECU\n'
            ' SG_ A : 0|8@1+ (1,0) [0|0] "" ECU\n'
            'BO_ 256 SecondMsg: 8 ECU\n'
            ' SG_ B : 0|8@1+ (1,0) [0|0] "" ECU\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dup_dbc, filename="dup_id.dbc")
        self.assertEqual(ctx.exception.reason, "duplicate-id")
        self.assertEqual(ctx.exception.line, 3)
        self.assertIn("FirstMsg", str(ctx.exception))
        self.assertIn("SecondMsg", str(ctx.exception))

    def test_extreme_scientific_exponents_rejected_fast(self) -> None:
        import time

        for bad_num in ("1e999999999", "1e-999999999", "-2.5e+999999999", "1e400", "1e-400"):
            with self.subTest(bad_num=bad_num):
                dbc = f'BO_ 256 HugeExpMsg: 8 ECU\n SG_ HugeExp : 0|8@1+ ({bad_num},0) [0|10] "" ECU\n'
                t0 = time.monotonic()
                with self.assertRaises(CanCodecDbcError) as ctx:
                    dbc_to_codec_json(dbc, filename="huge_exp.dbc")
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 0.5, f"{bad_num} took {elapsed:.3f}s")
                self.assertEqual(ctx.exception.reason, "invalid-number")

        # Zero mantissa with huge exponent resolves to 0 instantaneously (scale=0 -> invalid-scale, offset=0 -> ok).
        t0 = time.monotonic()
        doc = dbc_to_codec_json(
            'BO_ 256 ZeroExpMsg: 8 ECU\n SG_ S : 0|8@1+ (1,0e999999999) [0|0e-999999999] "" ECU\n',
            filename="zero_exp.dbc",
        )
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertEqual(doc["messages"][0]["signals"][0]["offset"], 0.0)

    def test_cp1252_undefined_bytes_and_cp932_rejected_as_can_codec_error(self) -> None:
        # All 5 Windows-1252 undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) and CP932/Shift-JIS DBCs
        # must raise CanCodecDbcError (a CanCodecError subclass), never a raw UnicodeDecodeError.
        with tempfile.TemporaryDirectory() as tmp:
            for bad_byte in (0x81, 0x8D, 0x8F, 0x90, 0x9D):
                with self.subTest(bad_byte=hex(bad_byte)):
                    p = pathlib.Path(tmp) / f"bad_{bad_byte:02x}.dbc"
                    p.write_bytes(
                        b'VERSION ""\n'
                        b"BO_ 256 Engine: 8 ECU\n"
                        b' SG_ Rpm : 0|16@1+ (1,0) [0|8000] "rpm" Vector__XXX\n'
                        + b'CM_ BO_ 256 "bad '
                        + bytes([bad_byte])
                        + b' byte";\n'
                    )
                    with self.assertRaises(CanCodecError) as ctx:
                        dbc_file_to_codec_json(p)
                    self.assertIsInstance(ctx.exception, CanCodecDbcError)
                    self.assertEqual(ctx.exception.reason, "invalid-encoding")
                    self.assertEqual(ctx.exception.filename, p.name)

            # Realistic Japanese CP932 / Shift-JIS DBC ("エンジン回転数・制御信号" + "℃").
            cp932_path = pathlib.Path(tmp) / "japanese_cp932.dbc"
            cp932_bytes = (
                'VERSION ""\n'
                "BO_ 256 Engine: 8 ECU\n"
                ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
                'CM_ BO_ 256 "エンジン回転数・制御信号";\n'
            ).encode("cp932")
            cp932_path.write_bytes(cp932_bytes)
            with self.assertRaises(CanCodecError) as ctx_sjis:
                dbc_file_to_codec_json(cp932_path)
            self.assertIsInstance(ctx_sjis.exception, CanCodecDbcError)
            self.assertEqual(ctx_sjis.exception.reason, "invalid-encoding")

            # Valid UTF-8 Japanese DBC (with BOM and U+FF01 whose UTF-8 includes byte 0x81) -> accepted.
            utf8_path = pathlib.Path(tmp) / "japanese_utf8.dbc"
            utf8_path.write_bytes(
                b"\xef\xbb\xbf"
                + (
                    'VERSION ""\n'
                    "BO_ 256 Engine: 8 ECU\n"
                    ' SG_ Temp : 0|16@1+ (1,0) [0|200] "℃" Vector__XXX\n'
                    'CM_ BO_ 256 "エンジン回転数・制御信号！";\n'
                ).encode("utf-8")
            )
            doc_utf8 = dbc_file_to_codec_json(utf8_path)
            self.assertEqual(doc_utf8["messages"][0]["comment"], "エンジン回転数・制御信号！")
            self.assertEqual(doc_utf8["messages"][0]["signals"][0]["unit"], "℃")

            # Valid Windows-1252 DBC (degree sign, euro, umlaut, en-dash) -> accepted.
            cp1252_path = pathlib.Path(tmp) / "valid_cp1252.dbc"
            cp1252_path.write_bytes(
                (
                    'VERSION ""\n'
                    "BO_ 256 Climate: 8 ECU\n"
                    ' SG_ Temp : 0|16@1+ (0.1,-40) [-40|120] "°C" Vector__XXX\n'
                    'CM_ BO_ 256 "Temperatur € ä – OK";\n'
                ).encode("cp1252")
            )
            doc_cp1252 = dbc_file_to_codec_json(cp1252_path)
            self.assertEqual(doc_cp1252["messages"][0]["signals"][0]["unit"], "°C")
            self.assertEqual(doc_cp1252["messages"][0]["comment"], "Temperatur € ä – OK")

    def test_ns_symbol_block_variants_and_real_sg_mul_val(self) -> None:
        for header in ("NS_ :", "NS_:", "NS_\t:", "NS_  :  "):
            with self.subTest(header=header):
                dbc = (
                    f'VERSION ""\n\n{header}\n'
                    "\tNS_DESC_\n"
                    "\tCM_\n"
                    "\tBA_DEF_\n"
                    "\tBA_\n"
                    "\tVAL_\n"
                    "\tSIG_VALTYPE_\n"
                    "\tSG_MUL_VAL_\n\n"
                    "BS_:\n"
                    "BU_: ECU\n"
                    "BO_ 256 OkMsg: 8 ECU\n"
                    ' SG_ Sig : 0|8@1+ (1,0) [0|255] "" ECU\n'
                )
                doc = dbc_to_codec_json(dbc, filename="ns_variant.dbc")
                self.assertEqual(len(doc["messages"]), 1)
                self.assertEqual(doc["messages"][0]["name"], "OkMsg")

        dbc_real = (
            'VERSION ""\n'
            "NS_ :\n"
            "\tSG_MUL_VAL_\n"
            "BS_:\n"
            "BU_: ECU\n"
            "BO_ 512 ExtMuxMsg: 8 ECU\n"
            ' SG_ SigA : 0|8@1+ (1,0) [0|0] "" ECU\n'
            "SG_MUL_VAL_ 512 SigA MuxSwitch 0-3;\n"
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_real, filename="ns_real_mux.dbc")
        err = ctx.exception
        self.assertEqual(err.reason, "multiplexing-unsupported")
        self.assertEqual(err.filename, "ns_real_mux.dbc")
        self.assertEqual(err.line, 8)
        self.assertEqual(err.message_name, "ExtMuxMsg")
        self.assertEqual(err.signal_name, "SigA")

        for bad_line in (
            "SG_MUL_VAL_ 512 SigA MuxSwitch 0-3\n",
            "SG_MUL_VAL_ bogus SigA MuxSwitch 0-3;\n",
        ):
            with self.subTest(bad_line=bad_line.strip()):
                dbc_bad = (
                    'VERSION ""\n'
                    "NS_ :\n"
                    "\tSG_MUL_VAL_\n"
                    "BS_:\n"
                    "BO_ 512 ExtMuxMsg: 8 ECU\n"
                    ' SG_ SigA : 0|8@1+ (1,0) [0|0] "" ECU\n'
                    + bad_line
                )
                with self.assertRaises(CanCodecDbcError) as bad_ctx:
                    dbc_to_codec_json(dbc_bad, filename="ns_bad_mux.dbc")
                self.assertEqual(bad_ctx.exception.reason, "multiplexing-unsupported")
                self.assertEqual(bad_ctx.exception.line, 7)

    def test_shared_dbc_corpus(self) -> None:
        corpus_path = pathlib.Path(__file__).resolve().parents[1] / "can_codec" / "corpus_dbc.json"
        corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
        self.assertGreater(len(corpus["cases"]), 0)
        for case in corpus["cases"]:
            with self.subTest(case=case["id"]):
                if case["expect"] == "ok":
                    doc = dbc_to_codec_json(case["dbc"], filename=case["filename"], mode=case["mode"])
                    self.assertEqual(doc, case["expected"])
                else:
                    with self.assertRaises(CanCodecDbcError):
                        dbc_to_codec_json(case["dbc"], filename=case["filename"], mode=case["mode"])


if __name__ == "__main__":
    unittest.main()
