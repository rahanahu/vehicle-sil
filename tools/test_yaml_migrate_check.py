# SPDX-License-Identifier: MIT
"""Unit tests for the read-only YAML migration checker (`tools/yaml_migrate_check.py`)."""

from __future__ import annotations

import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import yaml_migrate_check as ymc  # noqa: E402


class TestYamlMigrateCheck(unittest.TestCase):
    def test_dashboard_silent_diffs_come_first_and_010_is_not_auto_patched(self) -> None:
        yaml_text = (
            "vehicle_sil_dashboard: 1\n"
            "sections:\n"
            "  - title: Bench\n"
            "    collapsed: on\n"
            "    items:\n"
            "      - variable: Engine.speed\n"
            "        options:\n"
            "          v_on: on\n"
            "          v_sci: 1e3\n"
            "          v_sexagesimal: 1:10\n"
            "          v_date: 2026-12-07\n"
            "          v_octal: 010\n"
            "          v_big_int: 9007199254740993\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sim.dashboard.yaml"
            p.write_text(yaml_text, encoding="utf-8")
            before_bytes = p.read_bytes()

            checked, findings = ymc.inspect_paths([p], base_dir=Path(tmp))
            self.assertEqual(checked, ["sim.dashboard.yaml"])
            # Strictly read-only: file contents untouched.
            self.assertEqual(p.read_bytes(), before_bytes)

            categories = [f.category for f in findings]
            # All both_ok_diff findings must precede new_error and version_header.
            first_err = categories.index("new_error")
            first_ver = categories.index("version_header")
            last_diff = len(categories) - 1 - categories[::-1].index("both_ok_diff")
            self.assertLess(last_diff, first_err)
            self.assertLess(first_err, first_ver)

            by_path = {f.path: f for f in findings}
            self.assertEqual(by_path["sections[0].collapsed"].category, "both_ok_diff")
            self.assertIn("bool true", by_path["sections[0].collapsed"].legacy)
            self.assertIn("string 'on'", by_path["sections[0].collapsed"].proposed)

            self.assertEqual(by_path["sections[0].items[0].options.v_on"].category, "both_ok_diff")
            self.assertEqual(by_path["sections[0].items[0].options.v_sci"].category, "both_ok_diff")
            self.assertIn("string '1e3'", by_path["sections[0].items[0].options.v_sci"].legacy)
            self.assertIn("real 1000.0", by_path["sections[0].items[0].options.v_sci"].proposed)

            self.assertEqual(by_path["sections[0].items[0].options.v_sexagesimal"].category, "both_ok_diff")
            self.assertIn("int 70", by_path["sections[0].items[0].options.v_sexagesimal"].legacy)
            self.assertIn("string '1:10'", by_path["sections[0].items[0].options.v_sexagesimal"].proposed)

            self.assertEqual(by_path["sections[0].items[0].options.v_date"].category, "both_ok_diff")

            # 010 is reported as explicit error with legacy octal 8 context, never guessed away.
            f_010 = by_path["sections[0].items[0].options.v_octal"]
            self.assertEqual(f_010.category, "new_error")
            self.assertIn("int 8", f_010.legacy)
            self.assertIn("yaml-number-spelling", f_010.proposed)
            self.assertIn("Do not auto-replace", f_010.fix)

            # Big int outside JS safe integer range in dashboard options.
            f_big = by_path["sections[0].items[0].options.v_big_int"]
            self.assertEqual(f_big.category, "new_error")
            self.assertIn("JS safe range", f_big.proposed)

            # Format header update.
            self.assertEqual(by_path["vehicle_sil_dashboard"].category, "version_header")

            # Report places BOTH SUCCEED BUT DIFFER section first.
            report = ymc.format_report(checked, findings)
            self.assertLess(
                report.index("BOTH SUCCEED BUT DIFFER"),
                report.index("REJECTED BY NEW YAML CONTRACT"),
            )

    def test_codec_binary_underscore_merge_and_exact_decimal_min(self) -> None:
        yaml_text = (
            "namespace: bench\n"
            "defaults: &base\n"
            "  length: 0b100\n"
            "  priority: 6\n"
            "messages:\n"
            "  - <<: *base\n"
            "    name: Status\n"
            "    proprietary_b: 0x0A\n"
            "    priority: 3\n"
            "    signals:\n"
            "      - name: x\n"
            "        start_bit: 0\n"
            "        length: 0b100\n"
            "        scale: \" 1/8 \"\n"
            "        min: 1.00000000000000001\n"
            "      - name: y\n"
            "        start_bit: 1_0\n"
            "        length: 8\n"
            "        scale: 1e3\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(yaml_text, file_display="defs.yaml")
        self.assertEqual(kind, "codec")

        # 1. Exact decimal precision diff on min: 1.00000000000000001 (both_ok_diff!)
        min_findings = [f for f in findings if f.path == "messages[0].signals[0].min"]
        self.assertEqual(len(min_findings), 1)
        self.assertEqual(min_findings[0].category, "both_ok_diff")
        self.assertIn("1.00000000000000001", min_findings[0].raw)
        self.assertIn("exact decimal", min_findings[0].proposed)

        # 2. scale: 1e3 (legacy codec string '1e3' vs new real 1000.0 -> both_ok_diff)
        sci_findings = [f for f in findings if f.path == "messages[0].signals[1].scale"]
        self.assertEqual(len(sci_findings), 1)
        self.assertEqual(sci_findings[0].category, "both_ok_diff")

        # 3. scale: " 1/8 " (legacy Fraction.strip() accepted, strict new grammar rejects)
        ws_scale = [f for f in findings if f.path == "messages[0].signals[0].scale"]
        self.assertEqual(len(ws_scale), 1)
        self.assertEqual(ws_scale[0].category, "new_error")

        # 4. 0b100 and 1_0 flagged as yaml-number-spelling
        raws = {f.raw for f in findings if f.category == "new_error"}
        self.assertIn("0b100", raws)
        self.assertIn("1_0", raws)
        self.assertIn("<<", raws)
        self.assertIn("&base", raws)
        self.assertIn("*base", raws)

        # 5. Merge finding previews the expanded effective mapping (priority overridden to 3)
        merge_findings = [f for f in findings if f.raw == "<<"]
        self.assertEqual(len(merge_findings), 1)
        self.assertIn("priority: 3", merge_findings[0].legacy)
        self.assertIn("length: 4", merge_findings[0].legacy)

        # 6. Missing vehicle_sil_codec: 1 header
        hdr = [f for f in findings if f.category == "version_header"]
        self.assertEqual(len(hdr), 1)
        self.assertEqual(hdr[0].path, "vehicle_sil_codec")

    def test_simulation_and_scenario_legacy_spellings_and_directives(self) -> None:
        sim_text = (
            "%YAML 1.1\n"
            "---\n"
            "vehicle_sil_simulation: 2\n"
            "time_step_ms: 010\n"
            "params:\n"
            "  flag: True\n"
            "---\n"
            "{}\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(sim_text, file_display="sim.yaml")
        self.assertEqual(kind, "simulation")
        self.assertTrue(any(f.raw == "%YAML 1.1" and f.category == "new_error" for f in findings))
        self.assertTrue(any(f.raw == "010" and f.category == "new_error" for f in findings))
        self.assertTrue(any(f.path == "params.flag" and f.category == "both_ok_diff" for f in findings))
        self.assertTrue(any(f.raw == "---" and f.category == "new_error" for f in findings))
        self.assertTrue(any(f.path == "vehicle_sil_simulation" and f.category == "version_header" for f in findings))

        scen_text = (
            "vehicle_sil_scenario: 1\n"
            "name: enum_test\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    set:\n"
            "      Ecu.mode: 0X1F\n"
        )
        skind, sfindings, _ = ymc.inspect_yaml_text(scen_text, file_display="scen.yaml")
        self.assertEqual(skind, "scenario")
        hex_err = [f for f in sfindings if f.raw == "0X1F"]
        self.assertEqual(len(hex_err), 1)
        self.assertEqual(hex_err[0].category, "new_error")
        self.assertIn("int 31", hex_err[0].legacy)

    def test_follows_project_simulation_dashboard_scenario_and_template_references(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "scenarios" / "templates").mkdir(parents=True)
            (root / "vehicle-sil.yaml").write_text(
                "vehicle_sil_project: 1\n"
                "simulation: simulation.yaml\n"
                "paths:\n"
                "  dashboard: simulation.dashboard.yaml\n"
                "  scenarios: scenarios\n",
                encoding="utf-8",
            )
            (root / "simulation.yaml").write_text(
                "vehicle_sil_simulation: 2\ntime_step_ms: 10\n",
                encoding="utf-8",
            )
            (root / "simulation.dashboard.yaml").write_text(
                "vehicle_sil_dashboard: 1\nsections: []\n",
                encoding="utf-8",
            )
            (root / "scenarios" / "run.yaml").write_text(
                "vehicle_sil_scenario: 1\n"
                "steps:\n"
                "  - template: templates/step.yaml\n",
                encoding="utf-8",
            )
            (root / "scenarios" / "templates" / "step.yaml").write_text(
                "vehicle_sil_scenario_template: 1\n"
                "steps:\n"
                "  - at_ms: 010\n",
                encoding="utf-8",
            )

            checked, findings = ymc.inspect_paths([root / "vehicle-sil.yaml"], base_dir=root)
            self.assertEqual(
                set(checked),
                {
                    "vehicle-sil.yaml",
                    "simulation.yaml",
                    "simulation.dashboard.yaml",
                    "scenarios/run.yaml",
                    "scenarios/templates/step.yaml",
                },
            )
            self.assertTrue(
                any(f.file == "scenarios/templates/step.yaml" and f.raw == "010" for f in findings)
            )

    def test_upgraded_clean_files_produce_zero_findings_and_exit_0(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "codec.yaml").write_text(
                "vehicle_sil_codec: 1\n"
                "namespace: bench\n"
                "messages:\n"
                "  - name: Status\n"
                "    proprietary_b: 0x0A\n"
                "    signals:\n"
                "      - {name: mode, start_bit: 0, length: 2, values: {off: 0, on: 1}}\n",
                encoding="utf-8",
            )
            (root / "dash.dashboard.yaml").write_text(
                "vehicle_sil_dashboard: 2\n"
                "title: Bench\n"
                "sections:\n"
                "  - title: Main\n"
                "    collapsed: false\n"
                "    items:\n"
                "      - variable: Engine.speed\n"
                "        options:\n"
                "          step: 5\n",
                encoding="utf-8",
            )
            buf = io.StringIO()
            with mock.patch.object(sys, "stdout", buf):
                rc = ymc.main([str(root), "--json"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertEqual(len(payload["checked_files"]), 2)
            self.assertEqual(payload["findings"], [])

    def test_float_version_and_explicit_tag_reported(self) -> None:
        yaml_text = (
            "vehicle_sil_dashboard: 1.0\n"
            "sections:\n"
            "  - title: !!str 123\n"
            "    items: []\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(yaml_text, file_display="dash.yaml")
        self.assertEqual(kind, "dashboard")
        self.assertTrue(any(f.path == "vehicle_sil_dashboard" and f.category == "new_error" for f in findings))
        self.assertTrue(any(f.path == "sections[0].title" and f.category == "new_error" for f in findings))

    def test_no_crash_on_local_tag_cyclic_alias_or_giant_forbidden_int(self) -> None:
        for label, text in (
            ("local_tag", "vehicle_sil_dashboard: 1\nsections:\n  - title: !local hello\n"),
            ("cyclic_alias", "vehicle_sil_dashboard: 1\nsections: &a\n  - *a\n"),
            ("giant_int", "vehicle_sil_dashboard: 1\nsections:\n  - x: 0" + "1" * 5000 + "\n"),
        ):
            with self.subTest(case=label):
                kind, findings, _ = ymc.inspect_yaml_text(text, file_display="dash.yaml")
                self.assertEqual(kind, "dashboard")
                self.assertTrue(any(f.category == "new_error" for f in findings), findings)

    def test_contract_errors_never_swallowed_and_first_key_tag_and_string_version(self) -> None:
        for label, text in (
            ("flow_q", "vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    items: [ ?foo ]\n"),
            ("raw_tab_comment", "vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on # \tbad\n"),
            ("raw_nel", 'vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    title: "a\u0085b"\n'),
            ("key_xE9", 'vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    "\\xE9": 1\n'),
            ("surr_dup_key", 'vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    "🚀": 1\n    "\\uD83D\\uDE80": 2\n'),
            ("second_key_tag", "vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    !!str title: ok\n"),
            ("explicit_block_key", "vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n    ? title\n    : ok\n"),
            ("double_doc_end", "vehicle_sil_dashboard: 1\nsections:\n  - collapsed: on\n...\n...\n"),
        ):
            with self.subTest(case=label):
                _, findings, _ = ymc.inspect_yaml_text(text, file_display="dash.yaml")
                self.assertTrue(any(f.category == "both_ok_diff" for f in findings), findings)
                self.assertTrue(any(f.category == "new_error" for f in findings), findings)

        # First-key tag must not skip inspecting the mapping body.
        _, findings, _ = ymc.inspect_yaml_text(
            "vehicle_sil_dashboard: 1\nsections:\n  - !!str collapsed: on\n",
            file_display="dash.yaml",
        )
        self.assertTrue(any(f.category == "both_ok_diff" and f.raw == "on" for f in findings), findings)
        self.assertTrue(any(f.category == "new_error" and "!!str" in f.raw for f in findings), findings)

        # String version header must be rejected.
        _, findings, _ = ymc.inspect_yaml_text(
            'vehicle_sil_dashboard: "1"\nsections: []\n',
            file_display="dash.yaml",
        )
        self.assertTrue(any(f.path == "vehicle_sil_dashboard" and f.category == "new_error" for f in findings))

    def test_multi_doc_include_following_and_unheadered_codec_anchor_helper(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "inc_target.yaml").write_text("vehicle_sil_simulation: 2\ntime_step_ms: 010\n", encoding="utf-8")
            (root / "sim.yaml").write_text(
                "vehicle_sil_simulation: 2\ninclude: inc_target.yaml\n---\n{}\n",
                encoding="utf-8",
            )
            checked, findings = ymc.inspect_paths([root / "sim.yaml"], base_dir=root)
            self.assertEqual(set(checked), {"sim.yaml", "inc_target.yaml"})
            self.assertTrue(any(f.file == "inc_target.yaml" and f.raw == "010" for f in findings))

        kind, findings, _ = ymc.inspect_yaml_text(
            "val: &v 0b100\nmessages:\n  - name: M\n    pgn: 0xFF00\n    signals:\n      - {name: s, start_bit: 0, length: *v}\n",
            file_display="custom.yaml",
        )
        self.assertEqual(kind, "codec")
        self.assertTrue(any(f.raw == "0b100" and f.category == "new_error" for f in findings), findings)

    def test_codec_huge_exponent_string_scale_does_not_crash(self) -> None:
        for bad_scale in ('"1e50000"', '"1e99999999"', '"1e500"', '"1e-500"'):
            with self.subTest(scale=bad_scale):
                text = (
                    "namespace: bench\n"
                    "messages:\n"
                    "  - name: M\n"
                    "    signals:\n"
                    f"      - {{name: s, scale: {bad_scale}}}\n"
                )
                kind, findings, _ = ymc.inspect_yaml_text(text, file_display="codec.yaml")
                self.assertEqual(kind, "codec")
                # Legacy fits_double also rejected non-finite / underflowing scales; no crash or false diff.
                self.assertFalse(any(f.path == "messages[0].signals[0].scale" for f in findings), findings)


if __name__ == "__main__":
    unittest.main()
