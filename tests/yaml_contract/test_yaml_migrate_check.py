# SPDX-License-Identifier: MIT
"""Unit tests for the read-only YAML migration checker (`tools/yaml_migrate_check.py`)."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

TOOLS_DIR = Path(__file__).resolve().parents[2] / "tools"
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

        # 2. scale: 1e3 (both legacy Fraction("1e3") and new parse_exact_rational produce Fraction(1000) -> no diff)
        sci_findings = [f for f in findings if f.path == "messages[0].signals[1].scale"]
        self.assertEqual(sci_findings, [], sci_findings)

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

    def test_n2_compose_all_failure_retains_unverified_legacy_and_exits_nonzero(self) -> None:
        same_line_doc = (
            "--- vehicle_sil_simulation: 2\n"
            "networks:\n"
            "  - name: CAN1\n"
            "    kind: can\n"
            "participants:\n"
            "  - name: ECU\n"
            "    command: [/usr/bin/true]\n"
            "    describe: false\n"
        )
        codec_pct = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: Status\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: load\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        unit: %\n"
        )
        legacy_codec_pct = codec_pct.replace("vehicle_sil_codec: 1\n", "")
        broken_unowned = "@foo: bar\n"

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            p_sim = root / "sim.yaml"
            p_sim.write_text(same_line_doc, encoding="utf-8")
            p_codec = root / "bus.yaml"
            p_codec.write_text(codec_pct, encoding="utf-8")
            p_legacy_codec = root / "legacy_bus.yaml"
            p_legacy_codec.write_text(legacy_codec_pct, encoding="utf-8")
            p_broken = root / "broken.yaml"
            p_broken.write_text(broken_unowned, encoding="utf-8")

            # Explicit files must never be dropped and must exit 1.
            for p, exp_kind in (
                (p_sim, "simulation"),
                (p_codec, "codec"),
                (p_legacy_codec, "codec"),
                (p_broken, "unknown"),
            ):
                with self.subTest(explicit=p.name):
                    buf = io.StringIO()
                    with mock.patch.object(sys, "stdout", buf):
                        rc = ymc.main([str(p), "--json"])
                    self.assertEqual(rc, 1, buf.getvalue())
                    payload = json.loads(buf.getvalue())
                    self.assertEqual(len(payload["checked_files"]), 1)
                    self.assertTrue(
                        any(f["category"] == "unverified_legacy" and f["file_kind"] == exp_kind for f in payload["findings"]),
                        payload,
                    )

            # Directory scan keeps owned unparseable files and skips unrelated broken non-owned YAML.
            checked, findings = ymc.inspect_paths([root], base_dir=root)
            self.assertEqual(set(checked), {"sim.yaml", "bus.yaml", "legacy_bus.yaml"})
            self.assertEqual(len(findings), 3)
            self.assertTrue(all(f.category == "unverified_legacy" for f in findings), findings)

            # Control: valid newline after `---` parses normally and reports version_header.
            p_ok = root / "sim_newline.yaml"
            p_ok.write_text(same_line_doc.replace("--- vehicle_sil_simulation: 2", "---\nvehicle_sil_simulation: 2"), encoding="utf-8")
            ok_checked, ok_findings = ymc.inspect_paths([p_ok], base_dir=root)
            self.assertEqual(ok_checked, ["sim_newline.yaml"])
            self.assertEqual([f.category for f in ok_findings], ["version_header"])

    def test_n1_params_plus_leading_dot_and_capitalized_booleans_reported_as_both_ok_diff(self) -> None:
        sim_text = (
            "vehicle_sil_simulation: 2\n"
            "params:\n"
            "  a: +5\n"
            "  b: .5\n"
            "  c: 1.\n"
            "  d: True\n"
            "  e: FALSE\n"
            "  f: true\n"
            "networks:\n"
            "  - name: CAN1\n"
            "    kind: can\n"
            "participants:\n"
            "  - name: ECU\n"
            "    command: [/usr/bin/true]\n"
            "    describe: True\n"
            "variants:\n"
            "  v1:\n"
            "    params:\n"
            "      va: +10\n"
            "      vb: .25\n"
            "      vc: False\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(sim_text, file_display="sim.yaml")
        self.assertEqual(kind, "simulation")
        diffs = {f.path: f for f in findings if f.category == "both_ok_diff"}
        for p in ("params.a", "params.b", "params.d", "params.e", "variants.v1.params.va", "variants.v1.params.vb", "variants.v1.params.vc"):
            self.assertIn(p, diffs, findings)
        # Controls: `1.` stayed real, `true` stayed bool, non-params `describe: True` stayed bool.
        self.assertNotIn("params.c", diffs)
        self.assertNotIn("params.f", diffs)
        self.assertNotIn("participants[0].describe", diffs)

        scen_text = (
            "vehicle_sil_scenario: 1\n"
            "name: \"run\"\n"
            "params:\n"
            "  flag: True\n"
            "  flag2: FALSE\n"
            "  a: +5\n"
            "  b: .5\n"
            "  ok_bool: false\n"
            "  ok_real: 1.\n"
            "cases:\n"
            "  fast:\n"
            "    params:\n"
            "      cf: False\n"
            "      ca: +9\n"
            "      cb: .75\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.rpm: 1000 }\n"
        )
        skind, sfindings, _ = ymc.inspect_yaml_text(scen_text, file_display="scen.yaml")
        self.assertEqual(skind, "scenario")
        sdiffs = {f.path: f for f in sfindings if f.category == "both_ok_diff"}
        for p in ("params.flag", "params.flag2", "params.a", "params.b", "cases.fast.params.cf", "cases.fast.params.ca", "cases.fast.params.cb"):
            self.assertIn(p, sdiffs, sfindings)
        self.assertNotIn("params.ok_bool", sdiffs)
        self.assertNotIn("params.ok_real", sdiffs)

    def test_k1_and_n6_string_fields_64bit_params_enum_and_codec_nulls(self) -> None:
        sim_text = (
            "vehicle_sil_simulation: 2\n"
            "params:\n"
            "  big: 99999999999999999999999\n"
            "  ok_i64: 9223372036854775807\n"
            "  ok_u64: 18446744073709551615\n"
            "  ok_str: \"99999999999999999999999\"\n"
            "networks:\n"
            "  - name: 100\n"
            "    kind: can\n"
            "participants:\n"
            "  - name: ECU\n"
            "    command: [/usr/bin/true, --port, 8080, --debug, true, 1.5, 0x10, \"8080\"]\n"
            "    describe: false\n"
            "    network_names:\n"
            "      CAN1: 100\n"
            "      CAN2: \"200\"\n"
            "    variables:\n"
            "      spd:\n"
            "        unit: 100\n"
            "      cleared:\n"
            "        unit: null\n"
            "      mode:\n"
            "        from: raw_mode\n"
            "        map:\n"
            "          \"true\": 1\n"
            "variants:\n"
            "  empty: null\n"
            "  v1:\n"
            "    participants:\n"
            "      ECU:\n"
            "        command: [/usr/bin/true, 9000]\n"
        )
        scen_text = (
            "vehicle_sil_scenario: 1\n"
            "name: 100\n"
            "params:\n"
            "  big: 99999999999999999999999\n"
            "parameters:\n"
            "  label:\n"
            "    type: string\n"
            "    default: true\n"
            "    values: [false, \"ok\"]\n"
            "steps:\n"
            "  - name: 100\n"
            "    set:\n"
            "      ECU.mode: true\n"
            "      ECU.ecu.connected: true\n"
            "  - expect_can:\n"
            "      network: CAN1\n"
            "      within_ms: 100\n"
            "      j1939: { pgn: 0xFF10 }\n"
            "      expect:\n"
            "        sig_mode: true\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            p_sim = root / "sim.yaml"
            p_scen = root / "scen.yaml"
            p_sim.write_text(sim_text, encoding="utf-8")
            p_scen.write_text(scen_text, encoding="utf-8")

            # Pass scenario BEFORE simulation to confirm order-independent enum detection.
            checked, findings = ymc.inspect_paths([p_scen, p_sim], base_dir=root)
            self.assertEqual(set(checked), {"sim.yaml", "scen.yaml"})
            errs = {(f.file, f.path): f for f in findings if f.category == "new_error"}

            for key in (
                ("sim.yaml", "params.big"),
                ("sim.yaml", "networks[0].name"),
                ("sim.yaml", "participants[0].command[2]"),
                ("sim.yaml", "participants[0].command[4]"),
                ("sim.yaml", "participants[0].command[5]"),
                ("sim.yaml", "participants[0].command[6]"),
                ("sim.yaml", "participants[0].network_names.CAN1"),
                ("sim.yaml", "participants[0].variables.spd.unit"),
                ("sim.yaml", "variants.v1.participants.ECU.command[1]"),
                ("scen.yaml", "name"),
                ("scen.yaml", "params.big"),
                ("scen.yaml", "parameters.label.default"),
                ("scen.yaml", "parameters.label.values[0]"),
                ("scen.yaml", "steps[0].name"),
                ("scen.yaml", "steps[0].set[\"ECU.mode\"]"),
                ("scen.yaml", "steps[1].expect_can.expect.sig_mode"),
            ):
                self.assertIn(key, errs, f"missing expected new_error for {key}: {sorted(errs)}")

            # Controls: valid quoted values, nullable unit/variant, valid 64-bit params, valid bool var.
            for ok_key in (
                ("sim.yaml", "params.ok_i64"),
                ("sim.yaml", "params.ok_u64"),
                ("sim.yaml", "params.ok_str"),
                ("sim.yaml", "participants[0].command[7]"),
                ("sim.yaml", "participants[0].network_names.CAN2"),
                ("sim.yaml", "participants[0].variables.cleared.unit"),
                ("sim.yaml", "variants.empty"),
                ("scen.yaml", "parameters.label.values[1]"),
                ("scen.yaml", "steps[0].set[\"ECU.ecu.connected\"]"),
            ):
                self.assertNotIn(ok_key, errs, f"unexpected false positive for {ok_key}")

        # Codec explicit nulls (5 legacy cases) vs allowed `proprietary_a: null`.
        codec_text = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "indicator_profiles: null\n"
            "messages:\n"
            "  - name: PropA\n"
            "    proprietary_a: null\n"
            "    signals: null\n"
            "  - name: Status\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: s\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        values: null\n"
            "        special_values: null\n"
        )
        ckind, cfindings, _ = ymc.inspect_yaml_text(codec_text, file_display="codec.yaml")
        self.assertEqual(ckind, "codec")
        cerrs = {f.path for f in cfindings if f.category == "new_error"}
        self.assertIn("indicator_profiles", cerrs)
        self.assertIn("messages[0].signals", cerrs)
        self.assertIn("messages[1].signals[0].values", cerrs)
        self.assertIn("messages[1].signals[0].special_values", cerrs)
        self.assertNotIn("messages[0].proprietary_a", cerrs)

        codec_when_null = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "indicator_profiles:\n"
            "  custom:\n"
            "    when: null\n"
            "    values: { error: 0xFE }\n"
            "messages: []\n"
        )
        _, wfindings, _ = ymc.inspect_yaml_text(codec_when_null, file_display="codec_when.yaml")
        self.assertTrue(any(f.path == "indicator_profiles.custom.when" and f.category == "new_error" for f in wfindings), wfindings)

    def test_k2_dashboard_options_unsafe_int_under_non_simple_and_nested_keys(self) -> None:
        dash_text = (
            "vehicle_sil_dashboard: 1\n"
            "sections:\n"
            "  - title: Main\n"
            "    items:\n"
            "      - variable: Engine.speed\n"
            "        options:\n"
            "          \"a.b\": 9007199254740993\n"
            "          \"c.d\":\n"
            "            nested: 9007199254740995\n"
            "            arr: [9007199254740997]\n"
            "          \"設定\": -9007199254740993\n"
            "          \"safe.ok\": 9007199254740991\n"
            "          \"quoted.ok\": \"9007199254740993\"\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(dash_text, file_display="sim.dashboard.yaml")
        self.assertEqual(kind, "dashboard")
        errs = {f.path: f for f in findings if f.category == "new_error"}
        for p in (
            'sections[0].items[0].options["a.b"]',
            'sections[0].items[0].options["c.d"].nested',
            'sections[0].items[0].options["c.d"].arr[0]',
            'sections[0].items[0].options["設定"]',
        ):
            self.assertIn(p, errs, sorted(errs))
            self.assertIn("yaml-number-range", errs[p].proposed)
        self.assertNotIn('sections[0].items[0].options["safe.ok"]', errs)
        self.assertNotIn('sections[0].items[0].options["quoted.ok"]', errs)

    def test_n7_empty_codec_with_fill_indicators_and_codec_reference_following(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # (a) Empty-messages legacy codec with fill & indicators and generic filename `bus.yaml`.
            (root / "bus.yaml").write_text(
                "namespace: bench\nfill: 0xFF\nindicators: none\nmessages: []\n",
                encoding="utf-8",
            )
            (root / "bus2.yaml").write_text(
                "namespace: bench\nmessages:\n  - name: M\n    proprietary_b: 0x0A\n"
                "    signals: [{name: s, start_bit: 0, length: 8, scale: 010}]\n",
                encoding="utf-8",
            )
            (root / "sc_bus.yaml").write_text(
                "namespace: bench\nmessages:\n  - name: S\n    proprietary_b: 0x0B\n"
                "    signals: [{name: s, start_bit: 0, length: 8, scale: 010}]\n",
                encoding="utf-8",
            )
            (root / "ignore.dbc").write_text("VERSION \"\"\n", encoding="utf-8")
            (root / "sim.yaml").write_text(
                "vehicle_sil_simulation: 2\n"
                "networks:\n"
                "  - name: CAN1\n"
                "    kind: can\n"
                "    codecs:\n"
                "      - bus.yaml\n"
                "      - { file: bus2.yaml, dbc_mode: j1939 }\n"
                "      - ignore.dbc\n"
                "participants:\n"
                "  - name: ECU\n"
                "    command: [/usr/bin/true]\n"
                "    describe: false\n",
                encoding="utf-8",
            )
            (root / "scen.yaml").write_text(
                "vehicle_sil_scenario: 1\n"
                "codecs:\n"
                "  - { network: CAN1, file: sc_bus.yaml }\n"
                "steps:\n"
                "  - set: { ECU.x: 1 }\n",
                encoding="utf-8",
            )

            # Direct check on bus.yaml detects codec and reports version_header.
            c_bus, f_bus = ymc.inspect_paths([root / "bus.yaml"], base_dir=root)
            self.assertEqual(c_bus, ["bus.yaml"])
            self.assertEqual([f.category for f in f_bus], ["version_header"])

            # Following references from sim.yaml follows networks[].codecs (string and {file: ...}), skips .dbc.
            c_sim, f_sim = ymc.inspect_paths([root / "sim.yaml"], base_dir=root)
            self.assertEqual(set(c_sim), {"sim.yaml", "bus.yaml", "bus2.yaml"})
            self.assertTrue(any(f.file == "bus2.yaml" and f.raw == "010" and f.category == "new_error" for f in f_sim), f_sim)

            # Following references from scen.yaml follows codecs[].file.
            c_scen, f_scen = ymc.inspect_paths([root / "scen.yaml"], base_dir=root)
            self.assertEqual(set(c_scen), {"scen.yaml", "sc_bus.yaml"})
            self.assertTrue(any(f.file == "sc_bus.yaml" and f.raw == "010" and f.category == "new_error" for f in f_scen), f_scen)

            # Control: --no-follow skips referenced codecs.
            c_nf, _ = ymc.inspect_paths([root / "sim.yaml"], base_dir=root, follow_references=False)
            self.assertEqual(c_nf, ["sim.yaml"])

    def test_vehicle_sil_control_migrate_check_cli_and_stdlib_help(self) -> None:
        import os
        import subprocess

        py_root = TOOLS_DIR.parent / "python"
        env = dict(os.environ, PYTHONPATH=str(py_root))
        # -S stdlib-only --help works without PyYAML or gRPC.
        r_help = subprocess.run(
            [sys.executable, "-S", "-m", "vehicle_sil_control", "migrate-check", "--help"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        self.assertIn("migrate-check", r_help.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "old_sim.yaml"
            p.write_text(
                "vehicle_sil_simulation: 2\nnetworks: []\nparticipants: [{name: A, command: [/usr/bin/true], describe: false}]\n",
                encoding="utf-8",
            )
            r_run = subprocess.run(
                [sys.executable, "-m", "vehicle_sil_control", "migrate-check", "--json", str(p)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_run.returncode, 1, r_run.stderr)
            payload = json.loads(r_run.stdout)
            self.assertEqual(len(payload["checked_files"]), 1)
            self.assertEqual(payload["findings"][0]["category"], "version_header")

            # --json before subcommand also works.
            r_pre = subprocess.run(
                [sys.executable, "-m", "vehicle_sil_control", "--json", "migrate-check", str(p)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_pre.returncode, 1, r_pre.stderr)
            self.assertEqual(json.loads(r_pre.stdout)["findings"][0]["category"], "version_header")

    def test_case_a_codec_exact_rational_exponent_no_false_diff(self) -> None:
        py_root = TOOLS_DIR.parent / "python"
        if str(py_root) not in sys.path:
            sys.path.insert(0, str(py_root))
        from vehicle_sil_control import codec_yaml

        # Both legacy codec_yaml (via str -> Fraction) and new codec_yaml (via parse_exact_rational)
        # evaluate `1.00000000000000001e0` exactly -> raw_min == "2".
        codec_no_diff = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: M\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: s\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        min: 1.00000000000000001e0\n"
        )
        converted = codec_yaml.yaml_to_codec_json(codec_no_diff)
        self.assertEqual(converted["messages"][0]["signals"][0]["raw_min"], "2")

        kind, findings, _ = ymc.inspect_yaml_text(codec_no_diff, file_display="codec_e0.yaml")
        self.assertEqual(kind, "codec")
        self.assertEqual(findings, [], findings)

        # Unversioned legacy file with `min: 1.00000000000000001e0` must only report version_header,
        # never advise changing `min` to 1 or 1.0.
        legacy_text = codec_no_diff.replace("vehicle_sil_codec: 1\n", "")
        _, legacy_findings, _ = ymc.inspect_yaml_text(legacy_text, file_display="legacy_e0.yaml")
        self.assertEqual([f.category for f in legacy_findings], ["version_header"], legacy_findings)

        # Contrast: `min: 1.00000000000000001` and `min: 1.00000000000000001e+0` WERE parsed as
        # rounded float 1.0 in legacy (raw_min=1) vs exact Fraction in new (raw_min=2) -> both_ok_diff.
        for lit in ("1.00000000000000001", "1.00000000000000001e+0"):
            with self.subTest(min_literal=lit):
                text = codec_no_diff.replace("1.00000000000000001e0", lit)
                self.assertEqual(
                    codec_yaml.yaml_to_codec_json(text)["messages"][0]["signals"][0]["raw_min"],
                    "2",
                )
                _, fs, _ = ymc.inspect_yaml_text(text, file_display="diff.yaml")
                min_fs = [f for f in fs if f.path == "messages[0].signals[0].min"]
                self.assertEqual(len(min_fs), 1, fs)
                self.assertEqual(min_fs[0].category, "both_ok_diff")
                self.assertIn("Fraction(1)", min_fs[0].legacy)

    def test_case_b_scenario_only_variant_names_require_strings(self) -> None:
        # Unquoted numeric-looking variant names in `only` and `cases.<c>.only` must fail as new_error.
        bad_scen = (
            "vehicle_sil_scenario: 2\n"
            "only: [123, true]\n"
            "cases:\n"
            "  c1:\n"
            "    only: [123]\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Ecu.x: 1 }\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(bad_scen, file_display="only_bad.yaml")
        self.assertEqual(kind, "scenario")
        errs = {f.path: f for f in findings if f.category == "new_error"}
        for expected_path in ("only[0]", "only[1]", "cases.c1.only[0]"):
            self.assertIn(expected_path, errs, findings)
            self.assertIn("yaml-type", errs[expected_path].proposed)

        # Contrast: quoted variant names `only: ["123"]` must produce zero findings.
        ok_scen = (
            "vehicle_sil_scenario: 2\n"
            'only: ["123"]\n'
            "cases:\n"
            "  c1:\n"
            '    only: ["123"]\n'
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Ecu.x: 1 }\n"
        )
        ok_kind, ok_findings, _ = ymc.inspect_yaml_text(ok_scen, file_display="only_ok.yaml")
        self.assertEqual(ok_kind, "scenario")
        self.assertEqual(ok_findings, [], ok_findings)

    def test_codec_schema_validation_unknown_keys_raw_min_max_and_enum_mutual_exclusion(self) -> None:
        bad_codec = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "unknown_top: 1\n"
            "indicator_profiles:\n"
            "  none:\n"
            "    values: { error: 0xFE }\n"
            "  custom:\n"
            "    when: { length: 8, bogus_when: 1 }\n"
            "    values: { error: { value: 0xFE, range: [0xFE, 0xFF] } }\n"
            "messages:\n"
            "  - name: BadRawMin\n"
            "    proprietary_b: 0x0A\n"
            "    unknown_msg: 1\n"
            "    extended: true\n"
            "    selector: { start_bit: 0, length: 4, value: 1, extra_sel: 2 }\n"
            "    signals:\n"
            "      - name: s_raw\n"
            "        start_bit: 8\n"
            "        length: 8\n"
            "        raw_min: 0\n"
            "        raw_max: 200\n"
            "        unknown_sig: 5\n"
            "      - name: s_enum_bad\n"
            "        start_bit: 16\n"
            "        length: 4\n"
            "        signed: true\n"
            "        scale: 2\n"
            "        offset: 1\n"
            "        min: 0\n"
            "        max: 10\n"
            "        unit: rpm\n"
            "        values: { off: 0, on: 1 }\n"
            "  - name: BadAddrMix\n"
            "    can_id: 0x100\n"
            "    pgn: 0xFF00\n"
            "    sa: 0x10\n"
            "    signals:\n"
            "      - name: s_ind\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        indicators: j1939\n"
            "        not_available: 0xFF\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(bad_codec, file_display="bad_codec.yaml")
        self.assertEqual(kind, "codec")
        errs = {f.path: f for f in findings if f.category == "new_error"}
        for expected_path in (
            "unknown_top",
            "indicator_profiles.none",
            "indicator_profiles.custom.when.bogus_when",
            "indicator_profiles.custom.values.error",
            "messages[0].unknown_msg",
            "messages[0].extended",
            "messages[0].selector.extra_sel",
            "messages[0].signals[0].raw_min",
            "messages[0].signals[0].raw_max",
            "messages[0].signals[0].unknown_sig",
            "messages[0].signals[1].signed",
            "messages[0].signals[1].scale",
            "messages[0].signals[1].offset",
            "messages[0].signals[1].min",
            "messages[0].signals[1].max",
            "messages[0].signals[1].unit",
            "messages[1]",
            "messages[1].sa",
            "messages[1].signals[0].indicators",
        ):
            self.assertIn(expected_path, errs, f"missing {expected_path} in {sorted(errs)}")
        self.assertIn("codec-schema", errs["messages[0].signals[0].raw_min"].proposed)
        self.assertIn("min", errs["messages[0].signals[0].raw_min"].fix)

        # `values` with `signed: false` is also rejected (matching codec_yaml / codec.schema.json key-presence rule).
        signed_false_enum = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: BadEnumSignedFalse\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: mode\n"
            "        start_bit: 0\n"
            "        length: 2\n"
            "        signed: false\n"
            "        values: { off: 0, on: 1 }\n"
        )
        sf_kind, sf_findings, _ = ymc.inspect_yaml_text(signed_false_enum, file_display="bad_enum_sf.yaml")
        self.assertEqual(sf_kind, "codec")
        self.assertTrue(
            any(f.category == "new_error" and f.path == "messages[0].signals[0].signed" for f in sf_findings),
            sf_findings,
        )

        # Control: `values` without `signed` or scaling keys is valid and produces zero findings.
        ok_enum_codec = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "messages:\n"
            "  - name: OkEnum\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - name: mode\n"
            "        start_bit: 0\n"
            "        length: 2\n"
            "        values: { off: 0, on: 1 }\n"
        )
        ok_kind, ok_findings, _ = ymc.inspect_yaml_text(ok_enum_codec, file_display="ok_enum.yaml")
        self.assertEqual(ok_kind, "codec")
        self.assertEqual(ok_findings, [], ok_findings)

        # Legacy unheadered codec with raw_min reports both version_header and raw_min new_error.
        legacy_raw_min = (
            "namespace: bench\n"
            "messages:\n"
            "  - name: M\n"
            "    proprietary_b: 0x0A\n"
            "    signals:\n"
            "      - { name: s, start_bit: 0, length: 8, raw_min: 0 }\n"
        )
        _, leg_findings, _ = ymc.inspect_yaml_text(legacy_raw_min, file_display="legacy_raw_min.yaml")
        self.assertTrue(any(f.category == "version_header" and f.path == "vehicle_sil_codec" for f in leg_findings))
        self.assertTrue(any(f.category == "new_error" and f.path == "messages[0].signals[0].raw_min" for f in leg_findings))

    def test_codec_semantic_fallback_catches_codec_yaml_errors(self) -> None:
        cases = [
            (
                "bit_overlap",
                "vehicle_sil_codec: 1\nnamespace: bench\nmessages:\n"
                "  - name: M\n    proprietary_b: 0x0A\n    signals:\n"
                "      - { name: a, start_bit: 0, length: 8 }\n"
                "      - { name: b, start_bit: 4, length: 8 }\n",
                "overlaps",
            ),
            (
                "zero_scale",
                "vehicle_sil_codec: 1\nnamespace: bench\nmessages:\n"
                "  - name: M\n    proprietary_b: 0x0A\n    signals:\n"
                "      - { name: a, start_bit: 0, length: 8, scale: 0 }\n",
                "must not be 0",
            ),
            (
                "bad_byte_order",
                "vehicle_sil_codec: 1\nnamespace: bench\nmessages:\n"
                "  - name: M\n    proprietary_b: 0x0A\n    signals:\n"
                "      - { name: a, start_bit: 0, length: 8, byte_order: middle }\n",
                "little",
            ),
            (
                "pdu1_low_byte",
                "vehicle_sil_codec: 1\nnamespace: bench\nmessages:\n"
                "  - name: M\n    pgn: 0xEF01\n    signals:\n"
                "      - { name: a, start_bit: 0, length: 8 }\n",
                "PDU1",
            ),
            (
                "can_id_range",
                "vehicle_sil_codec: 1\nnamespace: bench\nmessages:\n"
                "  - name: M\n    can_id: 0x800\n    extended: false\n    signals:\n"
                "      - { name: a, start_bit: 0, length: 8 }\n",
                "outside",
            ),
        ]
        for label, text, expected_sub in cases:
            with self.subTest(case=label):
                kind, findings, _ = ymc.inspect_yaml_text(text, file_display=f"{label}.yaml")
                self.assertEqual(kind, "codec")
                errs = [f for f in findings if f.category == "new_error"]
                self.assertEqual(len(errs), 1, findings)
                self.assertIn("codec-schema", errs[0].proposed)
                self.assertIn(expected_sub, errs[0].proposed)

    def test_yaml_11_boolean_words_on_known_boolean_fields(self) -> None:
        sim_text = (
            "vehicle_sil_simulation: 3\n"
            "params:\n"
            "  free_str: yes\n"
            "networks:\n"
            "  - name: on\n"
            "    kind: ethernet\n"
            "    external:\n"
            "      all_frames: Y\n"
            "participants:\n"
            "  - name: yes\n"
            "    command: [/usr/bin/true]\n"
            "    describe: On\n"
            "    required: yes\n"
            "    enabled: n\n"
            "    manual: OFF\n"
            "    variables:\n"
            "      v:\n"
            "        absent: YES\n"
            "  - name: OkEcu\n"
            "    command: [/usr/bin/true]\n"
            "    describe: false\n"
            "    required: True\n"
            "    enabled: TRUE\n"
            "    manual: false\n"
            "variants:\n"
            "  v1:\n"
            "    participants:\n"
            "      OkEcu:\n"
            "        enabled: no\n"
            "        variables:\n"
            "          v:\n"
            "            absent: on\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(sim_text, file_display="sim_bools.yaml")
        self.assertEqual(kind, "simulation")
        errs = {f.path: f for f in findings if f.category == "new_error"}
        expected_sim = {
            "networks[0].external.all_frames": "Write true",
            "participants[0].describe": "Write true",
            "participants[0].required": "Write true",
            "participants[0].enabled": "Write false",
            "participants[0].manual": "Write false",
            "participants[0].variables.v.absent": "Write true",
            "variants.v1.participants.OkEcu.enabled": "Write false",
            "variants.v1.participants.OkEcu.variables.v.absent": "Write true",
        }
        self.assertEqual(set(errs), set(expected_sim), findings)
        for path, fix_prefix in expected_sim.items():
            self.assertIn("YAML 1.1 boolean word", errs[path].proposed)
            self.assertIn(fix_prefix, errs[path].fix)

        scen_text = (
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  flag:\n"
            "    type: boolean\n"
            "    default: Yes\n"
            "    values: [NO, true]\n"
            "  label:\n"
            "    type: string\n"
            "    default: yes\n"
            "inputs:\n"
            "  Ecu.x:\n"
            "    dither:\n"
            "      sawtooth:\n"
            "        amplitude: 1\n"
            "        period_ms: 100\n"
            "        falling: Y\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    dither:\n"
            "      Ecu.x:\n"
            "        sawtooth:\n"
            "          amplitude: 1\n"
            "          period_ms: 100\n"
            "          falling: no\n"
            "    wave:\n"
            "      Ecu.y:\n"
            "        sawtooth: { amplitude: 1, period_ms: 100, falling: ON }\n"
            "        for_ms: 200\n"
            "      Ecu.z:\n"
            "        lag: { from: 0, to: 10, tau_ms: 50, settle: off }\n"
            "        for_ms: 200\n"
            "  - expect_can:\n"
            "      network: CAN1\n"
            "      within_ms: 100\n"
            "      raw:\n"
            "        id: 0x100\n"
            "        extended: yes\n"
        )
        skind, sfindings, _ = ymc.inspect_yaml_text(scen_text, file_display="tpl_bools.yaml")
        self.assertEqual(skind, "template")
        serrs = {f.path: f for f in sfindings if f.category == "new_error"}
        expected_scen = {
            "parameters.flag.default": "Write true",
            "parameters.flag.values[0]": "Write false",
            'inputs["Ecu.x"].dither.sawtooth.falling': "Write true",
            'steps[0].dither["Ecu.x"].sawtooth.falling': "Write false",
            'steps[0].wave["Ecu.y"].sawtooth.falling': "Write true",
            'steps[0].wave["Ecu.z"].lag.settle': "Write false",
            "steps[1].expect_can.raw.extended": "Write true",
        }
        self.assertEqual(set(serrs), set(expected_scen), sfindings)
        for path, fix_prefix in expected_scen.items():
            self.assertIn(fix_prefix, serrs[path].fix)

        codec_text = (
            "vehicle_sil_codec: 1\n"
            "namespace: bench\n"
            "indicator_profiles:\n"
            "  p1:\n"
            "    when: { signed: On }\n"
            "    values: { error: 0xFE }\n"
            "  p2:\n"
            "    - when: { signed: n }\n"
            "      values: { error: 0xFE }\n"
            "messages:\n"
            "  - name: RawMsg\n"
            "    can_id: 0x123\n"
            "    extended: yes\n"
            "    signals:\n"
            "      - name: s\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        signed: OFF\n"
        )
        ckind, cfindings, _ = ymc.inspect_yaml_text(codec_text, file_display="codec_bools.yaml")
        self.assertEqual(ckind, "codec")
        cerrs = {f.path: f for f in cfindings if f.category == "new_error"}
        expected_codec = {
            "indicator_profiles.p1.when.signed": "Write true",
            "indicator_profiles.p2[0].when.signed": "Write false",
            "messages[0].extended": "Write true",
            "messages[0].signals[0].signed": "Write false",
        }
        self.assertEqual(set(cerrs), set(expected_codec), cfindings)
        for path, fix_prefix in expected_codec.items():
            self.assertIn(fix_prefix, cerrs[path].fix)

        # Dashboard: PyYAML 1.1 bool word stays both_ok_diff; mixed-case yEs is caught as new_error.
        dash_text = (
            "vehicle_sil_dashboard: 2\n"
            "sections:\n"
            "  - title: A\n"
            "    collapsed: on\n"
            "    items: []\n"
            "  - title: B\n"
            "    collapsed: yEs\n"
            "    items: []\n"
        )
        dkind, dfindings, _ = ymc.inspect_yaml_text(dash_text, file_display="dash_bools.yaml")
        self.assertEqual(dkind, "dashboard")
        by_path = {f.path: f for f in dfindings}
        self.assertEqual(by_path["sections[0].collapsed"].category, "both_ok_diff")
        self.assertIn("Write true", by_path["sections[0].collapsed"].fix)
        self.assertEqual(by_path["sections[1].collapsed"].category, "new_error")
        self.assertIn("Write true", by_path["sections[1].collapsed"].fix)

    def test_scenario_and_template_availability_boolean_words(self) -> None:
        # Scenario: YAML 1.1 boolean words and non-strings in availability must guide active/inactive/unknown,
        # never "Write true" / "Write false".
        scen_text = (
            "vehicle_sil_scenario: 2\n"
            "params: { expected_avail: active }\n"
            "steps:\n"
            "  - expect:\n"
            "      Aux.lever_pos: { availability: active }\n"
            "      Aux.valve_cmd: { availability: \"${expected_avail}\" }\n"
            "  - expect:\n"
            "      Aux.a: { availability: on }\n"
            "      Aux.b: { availability: OFF }\n"
            "      Aux.c: { availability: yes }\n"
            "      Aux.d: { availability: no }\n"
            "      Aux.e: { availability: true }\n"
            "      Aux.f: { availability: 1 }\n"
            "  - wait_until:\n"
            "      Aux.g: { availability: No }\n"
            "    timeout_ms: 100\n"
        )
        kind, findings, _ = ymc.inspect_yaml_text(scen_text, file_display="avail.yaml")
        self.assertEqual(kind, "scenario")
        by_path = {f.path: f for f in findings}
        expected_paths = {
            'steps[1].expect["Aux.a"].availability',
            'steps[1].expect["Aux.b"].availability',
            'steps[1].expect["Aux.c"].availability',
            'steps[1].expect["Aux.d"].availability',
            'steps[1].expect["Aux.e"].availability',
            'steps[1].expect["Aux.f"].availability',
            'steps[2].wait_until["Aux.g"].availability',
        }
        self.assertEqual(set(by_path), expected_paths, findings)
        for path in expected_paths:
            f = by_path[path]
            self.assertEqual(f.category, "new_error", f)
            self.assertIn("scenario-value", f.proposed)
            self.assertIn('Write "active", "inactive", or "unknown"', f.fix)
            self.assertNotIn("Write true", f.fix)
            self.assertNotIn("Write false", f.fix)

        # Template: same availability guidance applies.
        tpl_text = (
            "vehicle_sil_scenario_template: 2\n"
            "steps:\n"
            "  - expect:\n"
            "      Aux.a: { availability: on }\n"
            "  - wait_until:\n"
            "      Aux.b: { availability: false }\n"
            "    timeout_ms: 50\n"
        )
        tkind, tfindings, _ = ymc.inspect_yaml_text(tpl_text, file_display="avail_tpl.yaml")
        self.assertEqual(tkind, "template")
        tby_path = {f.path: f for f in tfindings}
        self.assertEqual(
            set(tby_path),
            {'steps[0].expect["Aux.a"].availability', 'steps[1].wait_until["Aux.b"].availability'},
            tfindings,
        )
        for f in tby_path.values():
            self.assertEqual(f.category, "new_error", f)
            self.assertIn('Write "active", "inactive", or "unknown"', f.fix)
            self.assertNotIn("Write true", f.fix)
            self.assertNotIn("Write false", f.fix)

    def test_missing_pyyaml_error_includes_unified_tools_and_source_guidance(self) -> None:
        py_root = TOOLS_DIR.parent / "python"
        if str(py_root) not in sys.path:
            sys.path.insert(0, str(py_root))
        from vehicle_sil_control import yaml_migrate_check as mod

        orig_import = __import__

        def _deny_yaml(name: str, *args: object, **kwargs: object) -> object:
            if name == "yaml":
                raise ImportError("No module named 'yaml'")
            return orig_import(name, *args, **kwargs)

        with mock.patch("builtins.__import__", side_effect=_deny_yaml):
            with self.assertRaises(RuntimeError) as ctx:
                mod._get_yaml()
        msg = str(ctx.exception)
        for expected in (
            "bin/vehicle-sil-control",
            "tools/current/bin/vehicle-sil-control",
            "get_tools.py --setup-venv",
            'pip install "vehicle-sil-control[yaml]"',
            "uv sync",
            "-S",
        ):
            self.assertIn(expected, msg)

        env = dict(os.environ)
        env["PYTHONPATH"] = str(py_root)
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "from vehicle_sil_control import yaml_migrate_check as m; m._get_yaml()",
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("bin/vehicle-sil-control", proc.stderr)
        self.assertIn("get_tools.py --setup-venv", proc.stderr)
        self.assertIn('pip install "vehicle-sil-control[yaml]"', proc.stderr)


if __name__ == "__main__":
    unittest.main()
