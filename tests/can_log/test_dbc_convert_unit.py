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

    def test_error_metadata_fields_for_multiplexing_and_float(self) -> None:
        cases = [
            (
                'BO_ 512 MuxMsg: 8 ECU\n SG_ MuxSwitch M : 0|8@1+ (1,0) [0|0] "" ECU\n',
                "mux.dbc", "multiplexing-unsupported", "MuxMsg", "MuxSwitch",
            ),
            (
                'BO_ 512 ExtMuxMsg: 8 ECU\n SG_ SigA : 0|8@1+ (1,0) [0|0] "" ECU\nSG_MUL_VAL_ 512 SigA MuxSwitch 0-3;\n',
                "ext_mux.dbc", "multiplexing-unsupported", "ExtMuxMsg", "SigA",
            ),
            (
                'BO_ 512 FloatMsg: 8 ECU\n SG_ FloatSig : 0|32@1- (1,0) [0|0] "" ECU\nSIG_VALTYPE_ 512 FloatSig : 1;\n',
                "float.dbc", "float-signal-unsupported", "FloatMsg", "FloatSig",
            ),
        ]
        for dbc_text, fname, reason, msg_name, sig_name in cases:
            with self.subTest(fname=fname), self.assertRaises(CanCodecDbcError) as ctx:
                dbc_to_codec_json(dbc_text, filename=fname)
            err = ctx.exception
            self.assertIsInstance(err, CanCodecError)
            self.assertEqual((err.reason, err.filename, err.message_name, err.signal_name),
                             (reason, fname, msg_name, sig_name))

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

    def test_ns_symbol_block_variants_and_line_metadata(self) -> None:
        for header in ("NS_:", "NS_\t:", "NS_  :  "):
            with self.subTest(header=header):
                dbc = f'VERSION ""\n\n{header}\n\tSG_MUL_VAL_\n\nBS_:\nBU_: ECU\nBO_ 256 OkMsg: 8 ECU\n SG_ Sig : 0|8@1+ (1,0) [0|255] "" ECU\n'
                self.assertEqual(len(dbc_to_codec_json(dbc, filename="ns_variant.dbc")["messages"]), 1)

        dbc_real = 'VERSION ""\nNS_ :\n\tSG_MUL_VAL_\nBS_:\nBU_: ECU\nBO_ 512 ExtMuxMsg: 8 ECU\n SG_ SigA : 0|8@1+ (1,0) [0|0] "" ECU\nSG_MUL_VAL_ 512 SigA MuxSwitch 0-3;\n'
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(dbc_real, filename="ns_real_mux.dbc")
        self.assertEqual((ctx.exception.reason, ctx.exception.filename, ctx.exception.line, ctx.exception.message_name, ctx.exception.signal_name),
                         ("multiplexing-unsupported", "ns_real_mux.dbc", 8, "ExtMuxMsg", "SigA"))

    def test_sig_valtype_multiline_sameline_malformed_and_benign_contexts(self) -> None:
        # Exact N03 reproduction DBC must be rejected with filename, line 3, message 'M', signal 'V'.
        n03_dbc = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'SIG_VALTYPE_ 256 V :\n'
            ' 1;\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx:
            dbc_to_codec_json(n03_dbc, filename="repro_n03.dbc")
        err = ctx.exception
        self.assertEqual(
            (err.reason, err.filename, err.line, err.message_name, err.signal_name),
            ("float-signal-unsupported", "repro_n03.dbc", 3, "M", "V"),
        )
        self.assertIn("SIG_VALTYPE_ 1", str(err))

        # CR-only multiline split for type 2 (double) and unsupported numeric type 3.
        cr_dbc = (
            'BO_ 256 M: 8 ECU\r'
            ' SG_ D : 0|64@1+ (1,0) [0|0] "" ECU\r'
            'SIG_VALTYPE_\r\r 256\r D\r :\r 2\r ;\r'
        )
        with self.assertRaises(CanCodecDbcError) as ctx_cr:
            dbc_to_codec_json(cr_dbc, filename="cr_double.dbc")
        self.assertEqual(
            (ctx_cr.exception.reason, ctx_cr.exception.line, ctx_cr.exception.message_name, ctx_cr.exception.signal_name),
            ("float-signal-unsupported", 3, "M", "D"),
        )

        valtype_3 = 'BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\nSIG_VALTYPE_ 256 V : 3;\n'
        with self.assertRaises(CanCodecDbcError) as ctx_3:
            dbc_to_codec_json(valtype_3, filename="vt3.dbc")
        self.assertEqual(ctx_3.exception.reason, "float-signal-unsupported")
        self.assertIn("SIG_VALTYPE_ 3", str(ctx_3.exception))

        # Same-line non-semicolon preceding declarations (VERSION, BS_:, BU_:, SG_, CM_/VAL_/BA_ missing ';').
        sameline_cases = [
            ('VERSION "" SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\n', 1),
            ('BS_: SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\n', 1),
            ('BU_: ECU SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\n', 1),
            ('BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU SIG_VALTYPE_ 256 V : 1;\n', 2),
            ('BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\nCM_ BO_ 256 "hi" SIG_VALTYPE_ 256 V : 1;\n', 3),
            ('BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\nVAL_ 256 V 0 "z" SIG_VALTYPE_ 256 V : 1;\n', 3),
            ('BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\nBA_ "ProtocolType" "CAN" SIG_VALTYPE_ 256 V : 1;\n', 3),
        ]
        for dbc_text, expected_line in sameline_cases:
            with self.subTest(expected_line=expected_line, dbc=dbc_text):
                with self.assertRaises(CanCodecDbcError) as ctx_s:
                    dbc_to_codec_json(dbc_text, filename="sameline.dbc")
                self.assertEqual(ctx_s.exception.reason, "float-signal-unsupported")
                self.assertEqual(ctx_s.exception.line, expected_line)

        # Malformed / truncated / missing-colon / missing-semicolon declarations rejected with syntax-error + line.
        malformed_decls = [
            "SIG_VALTYPE_",
            "SIG_VALTYPE_;",
            "SIG_VALTYPE_: 1;",
            "SIG_VALTYPE_ 256",
            "SIG_VALTYPE_ 256 V",
            "SIG_VALTYPE_ 256 V :",
            "SIG_VALTYPE_ 256 V : ;",
            "SIG_VALTYPE_ 256 V 0;",
            "SIG_VALTYPE_ 256 V : 0",
            "SIG_VALTYPE_ 256 V : 1",
            "SIG_VALTYPE_ 256 V : -1;",
            "SIG_VALTYPE_ 256 V : float;",
            "SIG_VALTYPE_ 256 V : 0.0;",
            "SIG_VALTYPE_ 256 V : 0 extra;",
            "SIG_VALTYPE_ 256V : 0;",
            "SIG_VALTYPE_ 256 V : 99999999999999999999999999;",
        ]
        for decl in malformed_decls:
            with self.subTest(decl=decl):
                dbc_text = f'BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "" ECU\n{decl}\n'
                with self.assertRaises(CanCodecDbcError) as ctx_m:
                    dbc_to_codec_json(dbc_text, filename="bad_vt.dbc")
                self.assertEqual(ctx_m.exception.reason, "syntax-error")
                self.assertEqual(ctx_m.exception.filename, "bad_vt.dbc")
                self.assertEqual(ctx_m.exception.line, 3)
                self.assertIn("SIG_VALTYPE_", str(ctx_m.exception))

        # Exact line reporting after multiline CM_ missing ';'.
        cm_ml = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'CM_ BO_ 256 "line1\n'
            'line2" SIG_VALTYPE_ 256 V : 1;\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx_ml:
            dbc_to_codec_json(cm_ml, filename="cm_ml.dbc")
        self.assertEqual((ctx_ml.exception.reason, ctx_ml.exception.line), ("float-signal-unsupported", 4))

        # Unterminated quoted string at EOF rejected citing opening quote line.
        unclosed = (
            'BO_ 256 M: 8 ECU\n'
            ' SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            'CM_ "unclosed quote\n'
            'SIG_VALTYPE_ 256 V : 1;\n'
        )
        with self.assertRaises(CanCodecDbcError) as ctx_u:
            dbc_to_codec_json(unclosed, filename="unclosed.dbc")
        self.assertEqual((ctx_u.exception.reason, ctx_u.exception.line), ("syntax-error", 3))
        self.assertIn("unterminated quoted string", str(ctx_u.exception))

        # Double UTF-8 BOM, CP1252 non-ASCII digit, and NBSP parity with C++.
        with tempfile.TemporaryDirectory() as tmp:
            p_bom2 = pathlib.Path(tmp) / "double_bom.dbc"
            p_bom2.write_bytes(
                b"\xef\xbb\xbf\xef\xbb\xbfSIG_VALTYPE_ 256 V : 1;\n"
                b'BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            )
            with self.assertRaises(CanCodecDbcError) as ctx_b2:
                dbc_file_to_codec_json(p_bom2)
            self.assertEqual((ctx_b2.exception.reason, ctx_b2.exception.line), ("float-signal-unsupported", 1))

            p_cp1252_bs = pathlib.Path(tmp) / "cp1252_bs.dbc"
            p_cp1252_bs.write_bytes(
                b"BS_: \xb2 SIG_VALTYPE_ 256 V : 1;\n"
                b'BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] "kPa" ECU\n'
            )
            with self.assertRaises(CanCodecDbcError) as ctx_b1252:
                dbc_file_to_codec_json(p_cp1252_bs)
            self.assertEqual(ctx_b1252.exception.reason, "float-signal-unsupported")

            # ASCII-only NS_ matching: NBSP (\xa0) is NOT treated as ASCII whitespace (matches C++).
            p_nbsp = pathlib.Path(tmp) / "ns_nbsp.dbc"
            p_nbsp.write_bytes(
                b"NS_\xa0:\n\tSIG_VALTYPE_\nBS_:\n"
                b'BO_ 256 M: 8 ECU\n SG_ V : 0|8@1+ (1,0) [0|0] "" ECU\n'
            )
            with self.assertRaises(CanCodecDbcError) as ctx_nbsp:
                dbc_file_to_codec_json(p_nbsp)
            self.assertEqual((ctx_nbsp.exception.reason, ctx_nbsp.exception.line), ("syntax-error", 2))

    def test_shared_dbc_corpus(self) -> None:
        import time

        corpus_path = pathlib.Path(__file__).resolve().parents[1] / "can_codec" / "corpus_dbc.json"
        corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
        self.assertGreater(len(corpus["cases"]), 0)
        for case in corpus["cases"]:
            with self.subTest(case=case["id"]):
                t0 = time.monotonic()
                if case["expect"] == "ok":
                    doc = dbc_to_codec_json(case["dbc"], filename=case["filename"], mode=case["mode"])
                    self.assertEqual(doc, case["expected"])
                else:
                    with self.assertRaises(CanCodecDbcError):
                        dbc_to_codec_json(case["dbc"], filename=case["filename"], mode=case["mode"])
                self.assertLess(time.monotonic() - t0, 0.5, f"{case['id']} took too long")


if __name__ == "__main__":
    unittest.main()
