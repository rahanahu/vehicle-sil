# SPDX-License-Identifier: MIT
"""Unit tests for `vehicle_sil_control.codec_yaml` (lazy PyYAML extended Codec YAML -> canonical JSON)."""
from __future__ import annotations

import pathlib
import sys
import tempfile
import unittest

from vehicle_sil_control.codec_yaml import CanCodecYamlError, yaml_file_to_codec_json, yaml_to_codec_json
from vehicle_sil_control.dbc_convert import CanCodecError


class TestCodecYaml(unittest.TestCase):
    def test_extended_yaml_raw_j1939_profiles_negative_scale_and_64bit(self) -> None:
        text = """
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
        # Duplicate key rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 1\n    can_id: 2\n")

        # YAML 1.1 octal rejected (read as string, fails integer check).
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 010\n")

        # Standard can_id > 0x7FF without extended: true rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 0x800\n")

        # da on PDU2 PGN rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    pgn: 0xF004\n    da: 0x20\n")

        # Mixing can_id and pgn rejected.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 1\n    pgn: 0xF004\n")

        # Zero scale rejected.
        with self.assertRaises(CanCodecYamlError) as ctx:
            yaml_to_codec_json(
                "messages:\n  - name: A\n    can_id: 1\n    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, scale: 0}\n"
            )
        self.assertIsInstance(ctx.exception, CanCodecError)

        # File helper round-trip.
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "m.yaml"
            p.write_text("messages:\n  - name: M\n    can_id: 1\n", encoding="utf-8")
            doc = yaml_file_to_codec_json(p)
            self.assertEqual(doc["source_name"], "m.yaml")

    def test_falsy_non_mapping_values_rejected(self) -> None:
        bad_docs = [
            "indicator_profiles: []\nmessages: []\n",
            "indicator_profiles: false\nmessages: []\n",
            (
                "indicator_profiles:\n"
                "  p:\n"
                "    - when: false\n"
                "      values: {error: 1}\n"
                "messages: []\n"
            ),
            (
                "indicator_profiles:\n"
                "  p:\n"
                "    - when: []\n"
                "      values: {error: 1}\n"
                "messages: []\n"
            ),
            (
                "indicator_profiles:\n"
                "  p:\n"
                "    - when: {length: 8}\n"
                "      values: []\n"
                "messages: []\n"
            ),
            (
                "messages:\n"
                "  - name: M\n"
                "    can_id: 1\n"
                "    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, special_values: []}\n"
            ),
            (
                "messages:\n"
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

    def test_base60_rejection_merge_override_and_64bit_selector_and_signed_specials(self) -> None:
        # YAML 1.1 base-60 (1:10) stays a string and is rejected where an int or number is required.
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json("messages:\n  - name: A\n    can_id: 1:10\n")
        with self.assertRaises(CanCodecYamlError):
            yaml_to_codec_json(
                "messages:\n  - name: A\n    can_id: 1\n    signals:\n"
                "      - {name: s, start_bit: 0, length: 8, scale: 1:30.0}\n"
            )

        # << merge key allows overriding merged keys without triggering duplicate-key error.
        merged = """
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
        doc_m = yaml_to_codec_json(merged, filename="merge.yaml")
        self.assertEqual([m["name"] for m in doc_m["messages"]], ["BaseMsg", "DerivedMsg"])
        self.assertEqual([m["can_id"] for m in doc_m["messages"]], [0x100, 0x101])

        # 64-bit selector.value and signed 64-bit special_values serialize as exact decimal strings.
        u64_max = (1 << 64) - 1
        i64_min = -(1 << 63)
        i64_max = (1 << 63) - 1
        wide_yaml = f"""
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


if __name__ == "__main__":
    unittest.main()
