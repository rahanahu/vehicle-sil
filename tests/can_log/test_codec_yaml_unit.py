# SPDX-License-Identifier: MIT
"""Unit tests for `vehicle_sil_control.codec_yaml` (lazy PyYAML extended Codec YAML -> canonical JSON)."""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

from vehicle_sil_control.codec_yaml import CanCodecYamlError, yaml_file_to_codec_json, yaml_to_codec_json
from vehicle_sil_control.dbc_convert import CanCodecError


class TestCodecYaml(unittest.TestCase):
    def test_extended_yaml_raw_j1939_profiles_negative_scale_and_64bit(self) -> None:
        text = """
vehicle_sil_codec: 1
indicators: j1939
messages:
  - name: RawBrake
    can_id: 0x123
    length: 8
    signals:
      - name: inv_pressure
        start_bit: 0
        length: 16
        scale: "-1/2"
        offset: 500
        min: 0
        max: 500
        unit: kPa
        indicators: none
      - name: big_u64
        start_bit: 16
        length: 48
        indicators: none
  - name: RawExt
    can_id: 0x18FF1234
    extended: true
    length: 8
    signals:
      - name: mode
        start_bit: 0
        length: 2
        values: {off: 0, on: 1}
        indicators: none
  - name: PropAMsg
    proprietary_a: {}
    sa: 0x80
    da: 0x21
    length: 12
    selector: {start_bit: 0, length: 8, value: 0xA5}
    signals:
      - name: speed
        start_bit: 8
        length: 16
        scale: 0.125
        unit: rpm
      - name: tail_u16
        start_bit: 80
        length: 16
        indicators: none
  - name: PropBMsg
    proprietary_b: {group_extension: 0x10, data_page: 1}
    signals:
      - name: state
        start_bit: 0
        length: 2
        values: {stopped: 0, running: 1}
"""
        doc = yaml_to_codec_json(text, filename="extended.yaml")
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(doc["source_name"], "extended.yaml")
        self.assertEqual(len(doc["messages"]), 4)

        m_raw = doc["messages"][0]
        self.assertEqual(m_raw["kind"], "raw")
        self.assertEqual(m_raw["can_id"], 0x123)
        self.assertFalse(m_raw["extended"])
        s_inv, s_u48 = m_raw["signals"]
        self.assertEqual(s_inv["scale"], -0.5)
        self.assertEqual(s_inv["offset"], 500.0)
        self.assertEqual(s_inv["raw_min"], "0")
        self.assertEqual(s_inv["raw_max"], "1000")
        self.assertEqual(s_u48["raw_max"], str((1 << 48) - 1))

        # Check YAML 1.1 `off`/`on` stayed strings!
        m_ext = doc["messages"][1]
        self.assertTrue(m_ext["extended"])
        self.assertEqual(m_ext["signals"][0]["kind"], "enum")
        self.assertEqual(
            m_ext["signals"][0]["enumerators"],
            [{"name": "off", "value": "0"}, {"name": "on", "value": "1"}],
        )

        # J1939 proprietary_a + sa/da + selector + built-in j1939 profile on 16-bit unsigned speed.
        m_pa = doc["messages"][2]
        self.assertEqual(m_pa["kind"], "j1939")
        self.assertEqual(m_pa["pgn"], 0xEF00)
        self.assertEqual(m_pa["sa"], 0x80)
        self.assertEqual(m_pa["da"], 0x21)
        self.assertEqual(m_pa["selector"], {"start_bit": 0, "length": 8, "byte_order": "little", "value": "165"})
        s_spd = m_pa["signals"][0]
        self.assertEqual(s_spd["raw_min"], "0")
        self.assertEqual(s_spd["raw_max"], str(0xFAFF))
        sv_names = [sv["name"] for sv in s_spd["special_values"]]
        self.assertIn("not_available", sv_names)
        self.assertIn("error", sv_names)

        # Proprietary B with data_page=1 -> 0x1FF10, 2-bit enum inherits j1939 error=2, not_available=3.
        m_pb = doc["messages"][3]
        self.assertEqual(m_pb["pgn"], 0x1FF10)
        self.assertEqual(m_pb["signals"][0]["kind"], "enum")
        self.assertEqual(len(m_pb["signals"][0]["special_values"]), 2)

    def test_existing_codegen_yaml_converts_cleanly(self) -> None:
        repo_root = pathlib.Path(__file__).resolve().parents[2]
        sample = repo_root / "tests" / "j1939" / "codec" / "codec_test_messages.yaml"
        if sample.is_file():
            doc = yaml_file_to_codec_json(sample)
            self.assertEqual(doc["schema_version"], 1)
            self.assertGreater(len(doc["messages"]), 0)

    def test_strict_yaml_and_validation_rejections(self) -> None:
        # Missing, float, string, or unsupported vehicle_sil_codec header rejected with migration hint.
        with self.assertRaises(CanCodecYamlError) as ctx_hdr:
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 1\n")
        self.assertIn("vehicle_sil_control migrate-check", str(ctx_hdr.exception))
        for bad_hdr in ("vehicle_sil_codec: 1.0", 'vehicle_sil_codec: "1"', "vehicle_sil_codec: true", "vehicle_sil_codec: 2"):
            with self.assertRaises(CanCodecYamlError):
                yaml_to_codec_json(f"{bad_hdr}\nmessages: []\n")

        # Duplicate key rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 1\n    can_id: 2\n")

        # YAML 1.1 octal, binary, digit separator, %YAML 1.1, explicit tags rejected.
        for bad_val in ("010", "0o10", "0b100", "1_0", "0X1F", "!!int 1"):
            with self.assertRaises(CanCodecYamlError, msg=bad_val):
                yaml_to_codec_json(f"vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: {bad_val}\n")
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("%YAML 1.1\n---\nvehicle_sil_codec: 1\nmessages: []\n")

        # Standard can_id > 0x7FF without extended: true rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 0x800\n")

        # da on PDU2 PGN rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: A\n    pgn: 0xF004\n    da: 0x20\n")

        # Mixing can_id and pgn rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 1\n    pgn: 0xF004\n")

        # Zero scale rejected.
        with self.assertRaises(CanCodecYamlError) as ctx:
            yaml_to_codec_json(
                "vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 1\n    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, scale: 0}\n"
            )
        self.assertIsInstance(ctx.exception, CanCodecError)

        # File helper round-trip.
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "m.yaml"
            p.write_text("vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n", encoding="utf-8")
            doc = yaml_file_to_codec_json(p)
            self.assertEqual(doc["source_name"], "m.yaml")

    def test_falsy_non_mapping_values_rejected(self) -> None:
        bad_docs = [
            "vehicle_sil_codec: 1\nindicator_profiles: []\nmessages: []\n",
            "vehicle_sil_codec: 1\nindicator_profiles: false\nmessages: []\n",
            (
                "vehicle_sil_codec: 1\nindicator_profiles:\n"
                "  p:\n"
                "    - when: false\n"
                "      values: {error: 1}\n"
                "messages: []\n"
            ),
            (
                "vehicle_sil_codec: 1\nindicator_profiles:\n"
                "  p:\n"
                "    - when: []\n"
                "      values: {error: 1}\n"
                "messages: []\n"
            ),
            (
                "vehicle_sil_codec: 1\nindicator_profiles:\n"
                "  p:\n"
                "    - when: {length: 8}\n"
                "      values: []\n"
                "messages: []\n"
            ),
            (
                "vehicle_sil_codec: 1\nmessages:\n"
                "  - name: M\n"
                "    can_id: 1\n"
                "    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, special_values: []}\n"
            ),
            (
                "vehicle_sil_codec: 1\nmessages:\n"
                "  - name: M\n"
                "    can_id: 1\n"
                "    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, special_values: false}\n"
            ),
        ]
        for bad in bad_docs:
            with self.subTest(bad=bad):
                with self.assertRaises(CanCodecYamlError):
                    yaml_to_codec_json(bad)

    def test_base60_merge_rejection_nulls_exact_min_and_64bit_golden(self) -> None:
        # YAML 1.1 base-60 (1:10) stays a string and is rejected where an int or number is required.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 1:10\n")
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json(
                "vehicle_sil_codec: 1\nmessages:\n  - name: A\n    can_id: 1\n    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, scale: 1:30.0}\n"
            )

        # Anchors, aliases, and << merge keys are rejected under the YAML 1.2 Core contract.
        merged = """
vehicle_sil_codec: 1
messages:
  - &base
    name: BaseMsg
    can_id: 0x100
    length: 8
    signals:
      - {name: a, start_bit: 0, length: 8}
  - <<: *base
    name: DerivedMsg
    can_id: 0x101
"""
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json(merged, filename="merge.yaml")

        # proprietary_a: null shorthand maps to PGN 0xEF00; other optional nulls are rejected with omit guidance.
        pa_doc = yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - {name: A, proprietary_a: null}\n")
        self.assertEqual(pa_doc["messages"][0]["pgn"], 0xEF00)
        for bad_null, field_name in (
            ("vehicle_sil_codec: 1\nnamespace: null\nmessages: []\n", "namespace"),
            ("vehicle_sil_codec: 1\nmessages:\n  - {name: A, pgn: 0xFF00, selector: null}\n", "selector"),
            ("vehicle_sil_codec: 1\nmessages:\n  - {name: A, pgn: 0xFF00, sa: null}\n", "sa"),
            ("vehicle_sil_codec: 1\nmessages:\n  - {name: A, pgn: 0xEF00, da: null}\n", "da"),
            ("vehicle_sil_codec: 1\nmessages:\n  - {name: A, pgn: 0xFF00, signals: [{name: s, start_bit: 0, length: 8, unit: null}]}\n", "unit"),
        ):
            with self.assertRaises(CanCodecYamlError) as ctx_n:
                yaml_to_codec_json(bad_null)
            self.assertIn(f"omit '{field_name}'", str(ctx_n.exception))

        # Exact decimal min: 1.00000000000000001 (scale 1, offset 0) -> raw_min == "2".
        exact_doc = yaml_to_codec_json(
            "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    proprietary_b: 0x0A\n"
            "    signals:\n      - {name: s, start_bit: 0, length: 8, scale: 1, offset: 0, min: 1.00000000000000001}\n"
        )
        self.assertEqual(exact_doc["messages"][0]["signals"][0]["raw_min"], "2")

        # Strict rational strings: "1/8", "1e-3", "10" accepted; "010" and " 1/8 " rejected.
        ok_rat = yaml_to_codec_json(
            "vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n    signals:\n"
            '      - {name: a, start_bit: 0, length: 8, scale: 1/8, offset: "1e-3", max: "10"}\n'
            '      - {name: b, start_bit: 8, length: 8, scale: "1/8"}\n'
        )
        self.assertEqual(ok_rat["messages"][0]["signals"][0]["scale"], 0.125)
        for bad_s in ('"010"', '" 1/8 "', '"1/0"'):
            with self.assertRaises(CanCodecYamlError, msg=bad_s):
                yaml_to_codec_json(
                    f"vehicle_sil_codec: 1\nmessages:\n  - name: M\n    can_id: 1\n"
                    f"    signals:\n      - {{name: a, start_bit: 0, length: 8, scale: {bad_s}}}\n"
                )

        # 18-byte golden J1939 definition + 64-bit selector/enum/specials serialize as exact decimal strings.
        u64_max = (1 << 64) - 1
        i64_min = -(1 << 63)
        i64_max = (1 << 63) - 1
        wide_yaml = f"""
vehicle_sil_codec: 1
messages:
  - name: WideJ1939
    pgn: 0xFF30
    length: 16
    selector:
      start_bit: 0
      length: 64
      value: 0xFFFFFFFFFFFFFFFF
    signals:
      - name: signed64
        start_bit: 64
        length: 64
        signed: true
        special_values:
          error: {i64_min}
          not_available: {i64_max}
  - name: Golden18
    proprietary_b: 0x0A
    length: 18
    selector: {{start_bit: 0, length: 64, value: 18446744073709551615}}
    signals:
      - {{name: wide_enum, start_bit: 64, length: 64, values: {{hi_id: 9007199254740993}}}}
      - {{name: be_scaled, start_bit: 135, length: 16, byte_order: big, scale: 1/8, offset: -1}}
"""
        doc_w = yaml_to_codec_json(wide_yaml, filename="wide.yaml")
        m_w = doc_w["messages"][0]
        self.assertEqual(m_w["selector"]["value"], str(u64_max))
        sig_w = m_w["signals"][0]
        self.assertEqual(sig_w["raw_min"], str(i64_min + 1))
        self.assertEqual(sig_w["raw_max"], str(i64_max - 1))
        sv_map = {sv["name"]: sv for sv in sig_w["special_values"]}
        self.assertEqual(sv_map["error"]["first"], str(i64_min))
        self.assertEqual(sv_map["error"]["last"], str(i64_min))
        self.assertEqual(sv_map["not_available"]["first"], str(i64_max))
        self.assertEqual(sv_map["not_available"]["send"], str(i64_max))

        m_g = doc_w["messages"][1]
        self.assertEqual(m_g["pgn"], 0xFF0A)
        self.assertEqual(m_g["length"], 18)
        self.assertEqual(m_g["selector"]["value"], "18446744073709551615")
        self.assertEqual(m_g["signals"][0]["enumerators"], [{"name": "hi_id", "value": "9007199254740993"}])
        self.assertEqual(m_g["signals"][1]["scale"], 0.125)
        self.assertEqual(m_g["signals"][1]["offset"], -1.0)

    def test_extreme_scientific_exponents_rejected_fast(self) -> None:
        import time

        for bad_val in ("1e999999999", "1e-999999999", '"1.5e+999999999"', '"1e400"', '"1e-400"'):
            with self.subTest(bad_val=bad_val):
                doc_text = (
                    "vehicle_sil_codec: 1\n"
                    "messages:\n"
                    "  - name: HugeExp\n"
                    "    can_id: 1\n"
                    "    signals:\n"
                    f"      - {{name: s, start_bit: 0, length: 8, scale: {bad_val}}}\n"
                )
                t0 = time.monotonic()
                with self.assertRaises(CanCodecYamlError) as ctx:
                    yaml_to_codec_json(doc_text, filename="huge_exp.yaml")
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 0.5, f"{bad_val} took {elapsed:.3f}s")
                msg = str(ctx.exception)
                self.assertTrue(
                    "does not fit in a double" in msg or "yaml-number-range" in msg,
                    f"unexpected error for {bad_val}: {msg}",
                )

    def test_csafeloader_invariance(self) -> None:
        from unittest import mock
        import yaml  # type: ignore[import-untyped]

        sample = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: M\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - {name: mode, start_bit: 0, length: 2, values: {off: 0, on: 1}}\n"
            "      - {name: s, start_bit: 8, length: 8, scale: 1, offset: 0, min: 1.00000000000000001}\n"
        )
        baseline = yaml_to_codec_json(sample)
        with mock.patch.object(yaml, "CSafeLoader", side_effect=AssertionError("CSafeLoader must not be used"), create=True):
            self.assertEqual(yaml_to_codec_json(sample), baseline)
        had_c = hasattr(yaml, "CSafeLoader")
        orig_c = getattr(yaml, "CSafeLoader", None)
        try:
            if had_c:
                delattr(yaml, "CSafeLoader")
            self.assertEqual(yaml_to_codec_json(sample), baseline)
        finally:
            if had_c:
                setattr(yaml, "CSafeLoader", orig_c)

    def test_yaml_parity_bare_cr_reserved_indicators_comment_and_raw_bounds(self) -> None:
        base = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: Status\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: load\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            '        unit: "%"\n'
        )
        # File reader must preserve raw bytes so bare CR (\r) is rejected, while LF and CRLF pass.
        with tempfile.TemporaryDirectory() as tmp:
            p_cr = pathlib.Path(tmp) / "bare_cr.yaml"
            p_cr.write_bytes(base.replace("\n", "\r").encode("utf-8"))
            with self.assertRaises(CanCodecYamlError) as ctx_cr:
                yaml_file_to_codec_json(p_cr)
            self.assertIn("yaml-syntax", str(ctx_cr.exception))

            p_crlf = pathlib.Path(tmp) / "crlf.yaml"
            p_crlf.write_bytes(base.replace("\n", "\r\n").encode("utf-8"))
            doc_crlf = yaml_file_to_codec_json(p_crlf)
            self.assertEqual(doc_crlf["messages"][0]["signals"][0]["unit"], "%")

            p_bad_utf8 = pathlib.Path(tmp) / "bad_utf8.yaml"
            p_bad_utf8.write_bytes(b"vehicle_sil_codec: 1\n# \xff\nmessages: []\n")
            with self.assertRaises(CanCodecError):
                yaml_file_to_codec_json(p_bad_utf8)

        # Unquoted '%', adjacent quoted-scalar '#' comment, '---' same-line block map, and raw_min/raw_max rejected.
        for label, bad_yaml, expected_substr in (
            (
                "block_percent",
                "vehicle_sil_codec: 1\nmessages:\n  - name: S\n    can_id: 1\n"
                "    signals:\n      - name: load\n        start_bit: 0\n        length: 8\n        unit: %\n",
                "yaml-syntax",
            ),
            (
                "flow_percent",
                "vehicle_sil_codec: 1\nmessages:\n  - name: S\n    can_id: 1\n"
                "    signals:\n      - {name: load, start_bit: 0, length: 8, unit: %}\n",
                "yaml-syntax",
            ),
            (
                "adjacent_comment",
                "vehicle_sil_codec: 1\nmessages:\n  - name: S\n    can_id: 1\n"
                '    signals:\n      - name: spd\n        start_bit: 0\n        length: 8\n        unit: "rpm"#speed\n',
                "yaml-syntax",
            ),
            (
                "doc_start_same_line_map",
                "--- vehicle_sil_codec: 1\nmessages: []\n",
                "yaml-syntax",
            ),
            (
                "raw_min",
                "vehicle_sil_codec: 1\nmessages:\n  - name: S\n    can_id: 1\n"
                "    signals:\n      - {name: spd, start_bit: 0, length: 8, raw_min: 10}\n",
                "unknown key 'raw_min'",
            ),
            (
                "raw_max",
                "vehicle_sil_codec: 1\nmessages:\n  - name: S\n    can_id: 1\n"
                "    signals:\n      - {name: spd, start_bit: 0, length: 8, raw_max: 200}\n",
                "unknown key 'raw_max'",
            ),
        ):
            with self.subTest(case=label):
                with self.assertRaises(CanCodecYamlError) as ctx:
                    yaml_to_codec_json(bad_yaml, filename=f"{label}.yaml")
                self.assertIn(expected_substr, str(ctx.exception))

        # Valid controls: quoted '%', spaced comment, next-line '---', and min/max.
        ctrl = yaml_to_codec_json(
            "---\n"
            "vehicle_sil_codec: 1\n"
            "messages:\n"
            "  - name: S\n"
            "    can_id: 1\n"
            "    signals:\n"
            "      - name: spd\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        min: 10\n"
            "        max: 200\n"
            '        unit: "rpm" #speed\n',
            filename="ctrl.yaml",
        )
        sig = ctrl["messages"][0]["signals"][0]
        self.assertEqual(sig["unit"], "rpm")
        self.assertEqual(sig["raw_min"], "10")
        self.assertEqual(sig["raw_max"], "200")

    def test_error_location_metadata_and_min_4_digit_pgn_hex(self) -> None:
        # 1. Signal-level error carries filename, line, message_name, signal_name.
        bad_sig = (
            "vehicle_sil_codec: 1\n"       # 1
            "messages:\n"                  # 2
            "  - name: Engine\n"           # 3
            "    pgn: 0xF004\n"            # 4
            "    length: 8\n"              # 5
            "    signals:\n"               # 6
            "      - name: Speed\n"        # 7
            "        start_bit: 0\n"       # 8
            "        length: 16\n"         # 9
            "        scale: 0\n"           # 10
        )
        with self.assertRaises(CanCodecYamlError) as ctx:
            yaml_to_codec_json(bad_sig, filename="engine.yaml")
        err = ctx.exception
        self.assertEqual(err.filename, "engine.yaml")
        self.assertEqual(err.line, 10)
        self.assertEqual(err.message_name, "Engine")
        self.assertEqual(err.signal_name, "Speed")

        # 2. Message-level PDU2 DA error carries line, message_name, and minimum 4-digit PGN hex.
        bad_da = (
            "vehicle_sil_codec: 1\n"  # 1
            "messages:\n"             # 2
            "  - name: PropBMsg\n"    # 3
            "    pgn: 0xFF20\n"       # 4
            "    da: 0x10\n"          # 5
            "    length: 8\n"         # 6
            "    signals: []\n"       # 7
        )
        with self.assertRaises(CanCodecYamlError) as ctx_da:
            yaml_to_codec_json(bad_da, filename="prop_b.yaml")
        err_da = ctx_da.exception
        self.assertEqual(err_da.filename, "prop_b.yaml")
        self.assertEqual(err_da.line, 5)
        self.assertEqual(err_da.message_name, "PropBMsg")
        self.assertIsNone(err_da.signal_name)
        self.assertIn("0xFF20", str(err_da))
        self.assertNotIn("0x0FF20", str(err_da))

        # 3. YAML syntax error carries filename and line number.
        with self.assertRaises(CanCodecYamlError) as ctx_syn:
            yaml_to_codec_json("vehicle_sil_codec: 1\nmessages:\n  - name: [unclosed\n", filename="syn.yaml")
        self.assertEqual(ctx_syn.exception.filename, "syn.yaml")
        self.assertIsInstance(ctx_syn.exception.line, int)
        self.assertGreaterEqual(ctx_syn.exception.line, 1)

    def test_shared_codec_yaml_corpus(self) -> None:
        corpus_path = pathlib.Path(__file__).resolve().parents[1] / "can_codec" / "corpus_codec_yaml.json"
        corpus = json.loads(corpus_path.read_text(encoding="utf-8"))
        self.assertGreater(len(corpus["cases"]), 0)
        for case in corpus["cases"]:
            with self.subTest(case=case["id"]):
                if case["expect"] == "ok":
                    doc = yaml_to_codec_json(case["yaml"], filename=case["filename"])
                    self.assertEqual(doc, case["expected"])
                else:
                    with self.assertRaises(CanCodecYamlError):
                        yaml_to_codec_json(case["yaml"], filename=case["filename"])

    def test_missing_pyyaml_error_under_python_S(self) -> None:
        python_dir = pathlib.Path(__file__).resolve().parents[2] / "python"
        env = dict(os.environ)
        env["PYTHONPATH"] = str(python_dir)
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "from vehicle_sil_control.codec_yaml import CanCodecYamlError, yaml_to_codec_json\n"
                    "try:\n"
                    "    yaml_to_codec_json('vehicle_sil_codec: 1\\nmessages: []\\n')\n"
                    "except CanCodecYamlError as exc:\n"
                    "    print(str(exc))\n"
                ),
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")
        msg = proc.stdout.strip()
        self.assertIn("bin/vehicle-sil-control", msg)
        self.assertIn("tools/current/bin/vehicle-sil-control", msg)
        self.assertIn("get_tools.py --setup-venv", msg)
        self.assertIn('pip install "vehicle-sil-control[yaml]"', msg)
        self.assertIn("uv sync", msg)
        self.assertIn("-S", msg)
        self.assertIn(".json", msg)
        self.assertIn(".dbc", msg)


if __name__ == "__main__":
    unittest.main()
