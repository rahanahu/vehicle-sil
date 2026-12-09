# SPDX-License-Identifier: MIT
"""Unit tests for the shared Python YAML 1.2 Core contract parser against corpus.json."""

from __future__ import annotations

from fractions import Fraction
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from vehicle_sil_control.yaml_contract import (  # noqa: E402
    JS_MAX_SAFE_INT,
    YamlContractError,
    YamlNode,
    check_format_version,
    is_safe_js_int,
    parse_exact_rational,
    parse_yaml,
)

CORPUS_PATH = Path(__file__).resolve().with_name("corpus.json")


def _load_corpus() -> dict:
    return json.loads(CORPUS_PATH.read_text(encoding="utf-8"))


def _resolve_target(root: YamlNode, target_path: str | None) -> YamlNode:
    if not target_path:
        return root
    if root.kind != "mapping":
        raise AssertionError(f"expected mapping root for target_path={target_path!r}, got {root.kind}")
    if target_path not in root.value:
        raise AssertionError(f"target_path={target_path!r} not in root keys {list(root.value)}")
    return root.value[target_path]


class TestYamlContractCorpus(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.corpus = _load_corpus()

    def _assert_case(self, case: dict, *, yaml_text: str | None = None, line_offset: int = 0) -> None:
        text = case["yaml"] if yaml_text is None else yaml_text
        case_id = case["id"]
        if case["expect"] == "ok":
            root = parse_yaml(text, source=f"{case_id}.yaml")
            node = _resolve_target(root, case.get("target_path"))
            self.assertEqual(node.kind, case["kind"], f"{case_id}: kind mismatch")
            if case["kind"] == "int":
                self.assertIsInstance(node.value, int, f"{case_id}: expected Python int")
                self.assertNotIsInstance(node.value, bool, f"{case_id}: int must not be bool")
                self.assertEqual(str(node.value), case["value"], f"{case_id}: exact decimal int mismatch")
            elif case["kind"] == "real":
                self.assertIsInstance(node.value, float, f"{case_id}: expected Python float")
                self.assertEqual(node.value, case["value"], f"{case_id}: float value mismatch")
            elif case["kind"] in ("mapping", "sequence"):
                self.assertEqual(node.to_python(), case["value"], f"{case_id}: container value mismatch")
            else:
                self.assertEqual(node.value, case["value"], f"{case_id}: scalar value mismatch")
            if "raw" in case:
                self.assertEqual(node.raw, case["raw"], f"{case_id}: raw lexeme mismatch")
            if "quoted" in case:
                self.assertEqual(node.quoted, case["quoted"], f"{case_id}: quoted flag mismatch")
            if "line" in case:
                self.assertEqual(node.line, case["line"] + line_offset, f"{case_id}: line mismatch")
            if "column" in case:
                self.assertEqual(node.column, case["column"], f"{case_id}: column mismatch")
        else:
            with self.assertRaises(YamlContractError, msg=f"{case_id}: expected error") as ctx:
                parse_yaml(text, source=f"{case_id}.yaml")
            err = ctx.exception
            self.assertEqual(err.code, case["error_code"], f"{case_id}: error code mismatch ({err})")
            if "line" in case:
                self.assertEqual(err.line, case["line"] + line_offset, f"{case_id}: error line mismatch ({err})")
            if "column" in case:
                self.assertEqual(err.column, case["column"], f"{case_id}: error column mismatch ({err})")
            if "first_line" in case:
                self.assertEqual(err.first_line, case["first_line"] + line_offset, f"{case_id}: first_line mismatch")
            if "first_column" in case:
                self.assertEqual(err.first_column, case["first_column"], f"{case_id}: first_column mismatch")
            if "path" in case:
                self.assertEqual(err.path, case["path"], f"{case_id}: error path mismatch")
            if "raw" in case:
                self.assertEqual(err.raw, case["raw"], f"{case_id}: error raw mismatch")

    def test_scalar_corpus_undeclared_and_yaml_1_2(self) -> None:
        for case in self.corpus["scalar_cases"]:
            with self.subTest(case=case["id"], mode="undeclared"):
                self._assert_case(case)
            with self.subTest(case=case["id"], mode="yaml-1.2"):
                prefixed = "%YAML 1.2\n---\n" + case["yaml"]
                self._assert_case(case, yaml_text=prefixed, line_offset=2)

    def test_document_corpus(self) -> None:
        for case in self.corpus["document_cases"]:
            with self.subTest(case=case["id"]):
                self._assert_case(case)

    def test_csafeloader_invariance(self) -> None:
        """Parsing behavior must be identical with or without CSafeLoader, and must never invoke CSafeLoader."""
        import yaml  # type: ignore[import-untyped]

        def _forbid_c_loader(*args, **kwargs):
            raise AssertionError("CSafeLoader must never be used by yaml_contract.parse_yaml")

        # 1. Fail loudly if CSafeLoader is ever called when present.
        with mock.patch.object(yaml, "CSafeLoader", side_effect=_forbid_c_loader, create=True):
            for case in self.corpus["scalar_cases"] + self.corpus["document_cases"]:
                with self.subTest(phase="forbid_c", case=case["id"]):
                    self._assert_case(case)

        # 2. Simulate an environment without CSafeLoader at all.
        had_c_loader = hasattr(yaml, "CSafeLoader")
        orig_c_loader = getattr(yaml, "CSafeLoader", None)
        try:
            if had_c_loader:
                delattr(yaml, "CSafeLoader")
            for case in self.corpus["scalar_cases"] + self.corpus["document_cases"]:
                with self.subTest(phase="no_c_loader", case=case["id"]):
                    self._assert_case(case)
        finally:
            if had_c_loader:
                setattr(yaml, "CSafeLoader", orig_c_loader)


class TestYamlContractModuleIsolationAndHelpers(unittest.TestCase):
    def test_stdlib_only_import_under_python_S(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(PYTHON_DIR)
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "import sys; "
                    "import vehicle_sil_control; "
                    "import vehicle_sil_control.yaml_contract; "
                    "assert 'yaml' not in sys.modules, 'PyYAML imported eagerly'"
                ),
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")

    def test_standalone_module_load_without_sdk_package(self) -> None:
        module_path = PYTHON_DIR / "vehicle_sil_control" / "yaml_contract.py"
        spec = importlib.util.spec_from_file_location("_standalone_yaml_contract", module_path)
        self.assertIsNotNone(spec)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        try:
            spec.loader.exec_module(mod)
            doc = mod.parse_yaml("a: 0x0A\nb: on\n")
            self.assertEqual(doc.to_python(), {"a": 10, "b": "on"})
        finally:
            sys.modules.pop(spec.name, None)

    def test_bytes_input_and_invalid_utf8(self) -> None:
        doc = parse_yaml(b"\xef\xbb\xbfa: 42\r\n")
        self.assertEqual(doc.to_python(), {"a": 42})
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml(b"a: \xff\xfe\n")
        self.assertEqual(ctx.exception.code, "yaml-syntax")

    def test_empty_and_comment_only_document(self) -> None:
        for text in ("", "   \n", "# comment only\n", "---\n"):
            node = parse_yaml(text)
            self.assertEqual(node.kind, "null")
            self.assertIsNone(node.value)

    def test_resource_budgets(self) -> None:
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("a: " + "x" * 100, max_bytes=32)
        self.assertEqual(ctx.exception.code, "yaml-limit")

        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("[" * 50 + "]" * 50, max_depth=8)
        self.assertEqual(ctx.exception.code, "yaml-limit")

        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("a: [1, 2, 3, 4, 5]\n", max_nodes=4)
        self.assertEqual(ctx.exception.code, "yaml-limit")

        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("a: " + "x" * 20 + "\n", max_scalar_length=10)
        self.assertEqual(ctx.exception.code, "yaml-limit")

    def test_parse_exact_rational_and_js_safe_int(self) -> None:
        doc = parse_yaml("a: 1.00000000000000001\nb: 1/8\nc: \"1e-3\"\nd: \"010\"\ne: \"1/0\"\nf: 0x10\n")
        self.assertEqual(
            parse_exact_rational(doc.value["a"]),
            Fraction("1.00000000000000001"),
        )
        self.assertEqual(parse_exact_rational(doc.value["b"]), Fraction(1, 8))
        self.assertEqual(parse_exact_rational(doc.value["c"]), Fraction(1, 1000))
        self.assertEqual(parse_exact_rational(doc.value["f"]), Fraction(16))
        with self.assertRaises(YamlContractError) as ctx:
            parse_exact_rational(doc.value["d"])
        self.assertEqual(ctx.exception.code, "yaml-type")
        with self.assertRaises(YamlContractError) as ctx:
            parse_exact_rational(doc.value["e"])
        self.assertEqual(ctx.exception.code, "yaml-type")

        self.assertTrue(is_safe_js_int(JS_MAX_SAFE_INT))
        self.assertTrue(is_safe_js_int(-JS_MAX_SAFE_INT))
        self.assertFalse(is_safe_js_int(JS_MAX_SAFE_INT + 1))
        self.assertFalse(is_safe_js_int(-JS_MAX_SAFE_INT - 1))

    def test_check_format_version(self) -> None:
        ok_doc = parse_yaml("vehicle_sil_codec: 1\n")
        self.assertEqual(check_format_version(ok_doc, "vehicle_sil_codec", 1), 1)

        float_doc = parse_yaml("vehicle_sil_dashboard: 2.0\n")
        with self.assertRaises(YamlContractError) as ctx:
            check_format_version(float_doc, "vehicle_sil_dashboard", 2, legacy_versions=(1,))
        self.assertEqual(ctx.exception.code, "yaml-format-version")

        legacy_doc = parse_yaml("vehicle_sil_dashboard: 1\n")
        with self.assertRaises(YamlContractError) as ctx:
            check_format_version(legacy_doc, "vehicle_sil_dashboard", 2, legacy_versions=(1,))
        self.assertEqual(ctx.exception.code, "yaml-format-version")
        self.assertIn("python3 -m vehicle_sil_control migrate-check <file>", ctx.exception.message)
        self.assertIn("PYTHONPATH=<tools>/python", ctx.exception.message)
        self.assertIn("PyYAML", ctx.exception.message)
        self.assertNotIn("migrate with", ctx.exception.message)

        missing_doc = parse_yaml("messages: []\n")
        with self.assertRaises(YamlContractError) as ctx:
            check_format_version(missing_doc, "vehicle_sil_codec", 1)
        self.assertEqual(ctx.exception.code, "yaml-format-version")
        self.assertIn("python3 -m vehicle_sil_control migrate-check <file>", ctx.exception.message)
        self.assertIn("PYTHONPATH=<tools>/python", ctx.exception.message)
        self.assertIn("PyYAML", ctx.exception.message)
        self.assertNotIn("migrate with", ctx.exception.message)

    def test_diagnostic_format(self) -> None:
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("time_step_ms: 010\n", source="sim.yaml")
        formatted = ctx.exception.format()
        self.assertIn("sim.yaml:1:15", formatted)
        self.assertIn("[yaml-number-spelling]", formatted)
        self.assertIn("time_step_ms:", formatted)
        self.assertIn("010", formatted)

    def test_c0_control_characters_and_double_bom_and_early_max_bytes(self) -> None:
        for text in ('a: "x\x01y"\n', "a: x\x07y\n"):
            with self.assertRaises(YamlContractError) as ctx:
                parse_yaml(text)
            self.assertEqual(ctx.exception.code, "yaml-syntax")

        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("\ufeff\ufeffa: 1\n")
        self.assertEqual(ctx.exception.code, "yaml-syntax")

        # str max_bytes is enforced before raw character scanning (consistent with bytes).
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("\t" + "x" * 100, max_bytes=10)
        self.assertEqual(ctx.exception.code, "yaml-limit")
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml(b"\t" + b"x" * 100, max_bytes=10)
        self.assertEqual(ctx.exception.code, "yaml-limit")

    def test_huge_numeric_literals_and_rational_limits(self) -> None:
        # Huge forbidden spellings stay yaml-number-spelling with accurate location & path.
        for text in (
            "v: 0" + "1" * 5000 + "\n",
            "v: 0o" + "7" * 5000 + "\n",
            "v: 0b" + "1" * 15000 + "\n",
            "v: -0x" + "f" * 4000 + "\n",
        ):
            with self.assertRaises(YamlContractError) as ctx:
                parse_yaml(text)
            self.assertEqual(ctx.exception.code, "yaml-number-spelling")
            self.assertEqual((ctx.exception.line, ctx.exception.column, ctx.exception.path), (1, 4, "v"))

        # Huge valid decimal and hex literals fail cleanly with yaml-limit.
        for text in ("v: " + "1" * 5000 + "\n", "v: 0x" + "f" * 4000 + "\n"):
            with self.assertRaises(YamlContractError) as ctx:
                parse_yaml(text)
            self.assertEqual(ctx.exception.code, "yaml-limit")

        # parse_exact_rational enforces length and exponent limits.
        huge_frac = parse_yaml('v: "' + "1" + "0" * 5000 + '/2"\n').value["v"]
        with self.assertRaises(YamlContractError) as ctx:
            parse_exact_rational(huge_frac)
        self.assertEqual(ctx.exception.code, "yaml-limit")

        for exp_s in ('"1e100000"', '"1e-100000"'):
            node = parse_yaml(f"v: {exp_s}\n").value["v"]
            with self.assertRaises(YamlContractError) as ctx:
                parse_exact_rational(node)
            self.assertEqual(ctx.exception.code, "yaml-number-range")

    def test_underscore_boundaries_and_flow_dash_key(self) -> None:
        # Underscores not sandwiched between digits remain plain strings.
        for tok in ("1._", "1.5_", "1e5_", "._5", ".5_", "1_.5", "1_e2", "1_", "_1", "1e_5", "0x10_"):
            node = parse_yaml(f"v: {tok}\n").value["v"]
            self.assertEqual(node.kind, "string", tok)
            self.assertEqual(node.value, tok, tok)

        # Sandwiched underscores in numeric tokens are rejected as yaml-number-spelling.
        for tok in ("1_000", "1_000.5", "1.2_3", ".5_0", "1_000e3", "1e1_0", "0x1_0", "0_1"):
            with self.assertRaises(YamlContractError, msg=tok) as ctx:
                parse_yaml(f"v: {tok}\n")
            self.assertEqual(ctx.exception.code, "yaml-number-spelling")
            if tok == "0_1":
                self.assertNotIn("or 1 for octal", ctx.exception.message)

        # Flow standalone '-' key is rejected in single-pass loader.
        with self.assertRaises(YamlContractError) as ctx:
            parse_yaml("{ -: 1 }\n")
        self.assertEqual(ctx.exception.code, "yaml-syntax")

    def test_missing_pyyaml_error_under_python_S(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(PYTHON_DIR)
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "import json; "
                    "from vehicle_sil_control.yaml_contract import YamlContractError, parse_yaml\n"
                    "try:\n"
                    "    parse_yaml('a: 1\\n')\n"
                    "except YamlContractError as exc:\n"
                    "    print(json.dumps({'code': exc.code, 'message': exc.message}))\n"
                ),
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["code"], "yaml-unavailable")
        msg = payload["message"]
        self.assertIn("bin/vehicle-sil-control", msg)
        self.assertIn("tools/current/bin/vehicle-sil-control", msg)
        self.assertIn("get_tools.py --setup-venv", msg)
        self.assertIn('pip install "vehicle-sil-control[yaml]"', msg)
        self.assertIn("uv sync", msg)
        self.assertIn("-S", msg)


if __name__ == "__main__":
    unittest.main()
