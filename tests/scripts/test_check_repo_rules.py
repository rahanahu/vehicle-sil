#!/usr/bin/env python3
"""Unit tests for scripts/check-repo-rules.py."""

from __future__ import annotations

import ntpath
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PosixPath
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent.parent
SCRIPT = ROOT / "scripts" / "check-repo-rules.py"


def run_check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


def write_file(base: Path, rel: str, content: str) -> Path:
    path = base / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


class TestCheckRepoRules(unittest.TestCase):
    def test_real_repository_passes(self) -> None:
        proc = run_check(ROOT)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("check-repo-rules: ok", proc.stdout)

    def test_challenger_sync_detects_drift_and_missing_mirror(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, ".github/agents/challenger.agent.md", "---\nname: challenger\n---\n# Body\nSame.\n")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("challenger-sync", proc.stdout)

            write_file(
                root,
                ".agents/plugins/challenger/agents/challenger.md",
                "---\nname: challenger\nsubagent: true\n---\n<!-- Canonical source: x -->\n# Body\nDifferent.\n",
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("challenger-sync", proc.stdout)

            write_file(
                root,
                ".agents/plugins/challenger/agents/challenger.md",
                "---\nname: challenger\nsubagent: true\n---\n<!-- Canonical source: x -->\n# Body\nSame.\n",
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout)

    def test_claude_pointer_and_skill_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "CLAUDE.md", "# Duplicated instructions\n")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("claude-pointer", proc.stdout)

            write_file(root, "CLAUDE.md", "@AGENTS.md\n")
            write_file(root, ".claude/skills/foo/SKILL.md", "copied")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("claude-skill-copy", proc.stdout)

    def test_scripts_stdlib_rejects_third_party_import(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "scripts/ok.py", "import json\nimport pathlib\n")
            self.assertEqual(run_check(root).returncode, 0)

            write_file(root, "scripts/bad.py", "def f():\n    import requests\n    return requests\n")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("scripts-stdlib", proc.stdout)

    def test_docs_no_local_links(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "docs/spec.md", "See [notes](../.local/decisions/x.md).\n")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("docs-no-local-links", proc.stdout)

            write_file(root, "docs/spec.md", "```sh\nls .local/decisions\n```\n")
            self.assertEqual(run_check(root).returncode, 0)

    def test_tests_cmake_isolation_single_multiline_and_elseif(self) -> None:
        for area_a, snippet in (
            ("add_executable(area_a_tests main.cpp)\n", "if(TARGET area_a_tests)\nendif()\n"),
            ("add_executable(area_a_tests main.cpp)\n", "if(TARGET vehicle_sil_launch AND\n   TARGET area_a_tests)\nendif()\n"),
            ("add_executable(area_a_tests main.cpp)\n", "if(TARGET\n   area_a_tests)\nendif()\n"),
            ("add_executable(area_a_tests main.cpp)\n", "if(WIN32)\nelseif(TARGET area_a_tests)\nendif()\n"),
            ("vehicle_sil_add_harness_tests(area_a_tests PREFIX a SOURCES main.cpp)\n", "if(TARGET area_a_tests)\nendif()\n"),
        ):
            with self.subTest(snippet=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "tests/area_a/CMakeLists.txt", area_a)
                write_file(root, "tests/area_b/CMakeLists.txt", snippet)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, snippet)
                self.assertIn("tests-cmake-isolation", proc.stdout)

    def test_control_stdlib_rejects_top_level_and_try_if_imports(self) -> None:
        for rel, code in (
            ("python/vehicle_sil_control/timeline.py", "import grpc\n"),
            ("python/vehicle_sil_control/timeline.py", "try:\n    import grpc\nexcept ImportError:\n    pass\n"),
            ("python/vehicle_sil_control/timeline.py", "if True:\n    import requests\n"),
            ("python/vehicle_sil_control/__main__.py", "import grpc\n"),
            ("python/vehicle_sil_control/_native_can_log.py", "from . import client\n"),
            ("python/vehicle_sil_control/timeline.py", "from .client import Control\n"),
            ("python/vehicle_sil_control/can_log.py", "from vehicle_sil_control.client import Control\n"),
            ("python/vehicle_sil_control/can_export.py", "from . import client\n"),
            ("python/vehicle_sil_control/serve.py", "import vehicle_sil_control.grpc_helpers\n"),
        ):
            with self.subTest(rel=rel, code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "python/vehicle_sil_control/client.py", "class Control: pass\n")
                write_file(root, rel, code)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertIn("control-stdlib", proc.stdout)

        # Lazy import inside function and TYPE_CHECKING guard are allowed.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "python/vehicle_sil_control/timeline.py",
                "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import grpc\ndef lazy():\n    import grpc\n",
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        # Syntax error produces rc=1 rather than unhandled traceback.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "python/vehicle_sil_control/timeline.py", "def broken(:\n")
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("control-syntax", proc.stdout)

    def test_skill_hygiene_frontmatter_and_symlinks(self) -> None:
        for bad_fm in (
            "---\nname: wrong-name\ndescription: ok\n---\n",
            '---\nname: my-skill\ndescription: ""\n---\n',
            "---\nname: my-skill\ndescription: >-\n---\n",
            "---\nname: my-skill\ndescription: # TODO\n---\n",
        ):
            with self.subTest(bad_fm=bad_fm), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, ".agents/skills/my-skill/SKILL.md", bad_fm)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, bad_fm)
                self.assertIn("skill-hygiene", proc.stdout)

        # Quoted YAML name and UTF-8 BOM are valid.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, ".agents/skills/my-skill/SKILL.md", '\ufeff---\nname: "my-skill"\ndescription: "ok"\n---\n')
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout)

        # Dangling symlink in .agents/skills/ and nested symlink in skills/ are rejected.
        if os.name == "posix":
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "scripts/_package/common.py", 'USER_SKILLS = ("u-skill",)\n')
                write_file(root, "skills/u-skill/SKILL.md", "---\nname: u-skill\ndescription: ok\n---\n")
                (root / ".agents/skills").mkdir(parents=True, exist_ok=True)
                os.symlink("/nonexistent/target", root / ".agents/skills/u-skill")
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1)
                self.assertIn("user-skill-in-repo-skills", proc.stdout)

            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "scripts/_package/common.py", 'USER_SKILLS = ("u-skill",)\n')
                write_file(root, "skills/u-skill/SKILL.md", "---\nname: u-skill\ndescription: ok\n---\n")
                os.symlink("SKILL.md", root / "skills/u-skill/extra.md")
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1)
                self.assertIn("user-skill-symlink", proc.stdout)

    def test_agents_budget_rejects_bloated_agents_md(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "AGENTS.md", "# AGENTS.md\n" + ("x" * 7000))
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("agents-budget", proc.stdout)

    def test_ci_workflow_runs_check_repo_rules_on_docs_only(self) -> None:
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/check-repo-rules.py", ci_text)

    def test_ctest_raw_timeout(self) -> None:
        # Valid: scaled timeout var, harness macro, and <= 60 on pure unit test.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/area/CMakeLists.txt",
                (
                    "_vehicle_sil_scaled_ctest_timeout(_t 120)\n"
                    'set_tests_properties(area.scaled PROPERTIES LABELS "integration" TIMEOUT ${_t})\n'
                    "vehicle_sil_add_harness_tests(area_tests PREFIX area LABELS unit TIMEOUT 120 SOURCES a.cpp)\n"
                    'set_tests_properties(area.unit PROPERTIES LABELS "unit;area" TIMEOUT 60)\n'
                    'set_tests_properties(area.quoted PROPERTIES LABELS "unit" TIMEOUT ${_t} PASS_REGULAR_EXPRESSION "TIMEOUT 120")\n'
                ),
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        # Violations: raw >60, raw <=60 on non-unit/integration, multi-line raw timeout, and quoted masking.
        for snippet in (
            'set_tests_properties(area.int PROPERTIES LABELS "integration" TIMEOUT 60)\n',
            "set_tests_properties(area.slow PROPERTIES LABELS unit TIMEOUT 120)\n",
            'set_tests_properties(\n  area.multi\n  PROPERTIES\n    LABELS "unit"\n    TIMEOUT 300\n)\n',
            'set_tests_properties(area.masked PROPERTIES LABELS unit PASS_REGULAR_EXPRESSION "TIMEOUT 10" TIMEOUT 300)\n',
            'set_tests_properties(area.masked_lbl PROPERTIES PASS_REGULAR_EXPRESSION "LABELS unit " TIMEOUT 30)\n',
        ):
            with self.subTest(snippet=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "tests/area/CMakeLists.txt", snippet)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, snippet)
                self.assertIn("ctest-raw-timeout", proc.stdout)

        # Allowed exception: explicit opt-out comment (preceding line or inline).
        for snippet in (
            "# check-repo-rules: allow-raw-timeout (2h hard cap)\n"
            "set_tests_properties(fc.consumer PROPERTIES LABELS fetchcontent TIMEOUT 7200)\n",
            "set_tests_properties(fc.tpl PROPERTIES LABELS fetchcontent TIMEOUT 7200) # check-repo-rules: allow-raw-timeout\n",
        ):
            with self.subTest(allowed=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "tests/area/CMakeLists.txt", snippet)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_e2e_wait_for_timeout(self) -> None:
        # Valid: condition waits, comments, and string/template literal text.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "gui/web/e2e/ok.spec.ts",
                (
                    "await expect(page.getByTestId('x')).toBeVisible();\n"
                    "// await page.waitForTimeout(100);\n"
                    "/* await page.waitForTimeout(200); */\n"
                    "const s1 = 'page.waitForTimeout(300)';\n"
                    'const s2 = "page.waitForTimeout(400)";\n'
                    "const s3 = `hello ${x} waitForTimeout(500)`;\n"
                    "const r1 = /waitForTimeout(100)/;\n"
                    r"const r2 = /waitForTimeout(?=\()/;" + "\n"
                ),
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        # Violations: direct call, frame call, template-expression call, regex quote state, and optional chaining.
        for snippet in (
            "await page.waitForTimeout(250);\n",
            "await frame.waitForTimeout(100);\n",
            "const bad = `${await page.waitForTimeout(100)}`;\n",
            "const r = /'/;\nawait page.waitForTimeout(500);\n",
            'const r = /"/;\nawait page.waitForTimeout(500);\n',
            "const r = /`/;\nawait page.waitForTimeout(500);\n",
            "const x = `${/'/.test(s)}`;\nawait page.waitForTimeout(100);\n",
            "await page.waitForTimeout?.(250);\n",
        ):
            with self.subTest(snippet=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "gui/web/e2e/bad.spec.ts", snippet)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, snippet)
                self.assertIn("e2e-wait-for-timeout", proc.stdout)

        # Allowed exception: explicit opt-out comment (preceding line or inline).
        for snippet in (
            "// check-repo-rules: allow-wait-for-timeout: deliberate dwell\nawait page.waitForTimeout(300);\n",
            "await page.waitForTimeout(300); // check-repo-rules: allow-wait-for-timeout: settle\n",
        ):
            with self.subTest(allowed=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "gui/web/e2e/allowed.spec.ts", snippet)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_home_without_userprofile(self) -> None:
        # Valid: dict, subscript, setenv with USERPROFILE in same scope, and read-only access.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/unit/test_ok_home.py",
                (
                    "import os\n"
                    "def f(tmp):\n"
                    '    env = {**os.environ, "HOME": tmp, "USERPROFILE": tmp}\n'
                    "    return env\n"
                    "def g(tmp, monkeypatch):\n"
                    '    monkeypatch.setenv("HOME", tmp)\n'
                    '    monkeypatch.setenv("USERPROFILE", tmp)\n'
                    "def h():\n"
                    '    return os.environ["HOME"]\n'
                ),
            )
            write_file(
                root,
                "gui/server/tests/test_ok_srv.py",
                'def k(env, tmp):\n    env["HOME"] = tmp\n    env["USERPROFILE"] = tmp\n',
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        # Violations: missing USERPROFILE in same scope (including when only in another function).
        for rel, code in (
            ("tests/unit/test_bad.py", 'import os\ndef f(tmp):\n    return {**os.environ, "HOME": tmp}\n'),
            ("tests/unit/test_bad.py", 'def f(env, tmp):\n    env["HOME"] = tmp\n'),
            ("tests/unit/test_bad.py", 'def f(mp, tmp):\n    mp.setenv("HOME", tmp)\n'),
            ("tests/unit/test_bad.py", "def f(env, tmp):\n    env.update(HOME=tmp)\n"),
            (
                "tests/unit/test_bad.py",
                'def f(tmp):\n    return {"HOME": tmp}\ndef other(tmp):\n    return {"USERPROFILE": tmp}\n',
            ),
            ("gui/server/tests/test_bad.py", 'def f(tmp):\n    return {"HOME": tmp}\n'),
        ):
            with self.subTest(rel=rel, code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, rel, code)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, code)
                self.assertIn("test-home-without-userprofile", proc.stdout)

        # Allowed exception: explicit opt-out comment.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/unit/test_allow_home.py",
                'def f(tmp):\n    # check-repo-rules: allow-home-only\n    return {"HOME": tmp}\n',
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_min_scaled_cap(self) -> None:
        # Valid: scaled alone, max(scaled, floor), plain min, or min of two scaled calls.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/unit/test_ok_min.py",
                (
                    "t1 = scaled(5.0)\n"
                    "t2 = max(scaled(1.0), 5.0)\n"
                    "t3 = min(a, b)\n"
                    "t4 = min(scaled(5.0), scaled(10.0))\n"
                ),
            )
            proc = run_check(root)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        # Violations: min(scaled(...), cap) in tests/ and gui/server/tests/.
        for rel, code in (
            ("tests/unit/test_bad.py", "t = min(scaled(5.0), 10.0)\n"),
            ("tests/unit/test_bad.py", "t = min(10.0, timeout_scale.scaled(5.0))\n"),
            ("tests/unit/test_bad.py", "t = min(scaled_timeout(5.0), 30.0)\n"),
            ("tests/unit/test_bad.py", "t = min(scaled(5.0) + 1.0, 20.0)\n"),
            ("tests/unit/test_bad.py", "t = str(min(int(scaled(800)), 1500))\n"),
            ("gui/server/tests/test_bad.py", "t = min(scaled(2.0), 5.0)\n"),
        ):
            with self.subTest(rel=rel, code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, rel, code)
                proc = run_check(root)
                self.assertEqual(proc.returncode, 1, code)
                self.assertIn("test-min-scaled-cap", proc.stdout)


class SwarmTelemetryScriptTest(unittest.TestCase):
    """Tests for .agents/scripts/swarm-telemetry.py."""

    @classmethod
    def setUpClass(cls) -> None:
        import datetime as dt
        import importlib.util

        cls.dt = dt
        cls.script_path = ROOT / ".agents" / "scripts" / "swarm-telemetry.py"
        spec = importlib.util.spec_from_file_location("swarm_telemetry_under_test", cls.script_path)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        cls.mod = mod

    @staticmethod
    def _home_env(home_dir: str, *, antigravity_data_dir: str = "") -> dict[str, str]:
        drive, home_path = os.path.splitdrive(home_dir)
        env = {
            **os.environ,
            "HOME": home_dir,
            "USERPROFILE": home_dir,
            "ANTIGRAVITY_DATA_DIR": antigravity_data_dir,
        }
        if drive:
            env["HOMEDRIVE"] = drive
            env["HOMEPATH"] = home_path
        else:
            env.pop("HOMEDRIVE", None)
            env.pop("HOMEPATH", None)
        return env

    def test_cli_ide_desktop_discovery_and_generic_spoof_resistance(self) -> None:
        import json

        dt = self.dt
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        now_z = "2026-12-08T06:25:00Z"
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            f_cli = home / ".gemini/antigravity-cli/brain/c-cli/.system_generated/logs/transcript.jsonl"
            f_cli.parent.mkdir(parents=True)
            f_cli.write_text(
                json.dumps(
                    {
                        "step_index": 35,
                        "type": "PLANNER_RESPONSE",
                        "created_at": now_z,
                        "input_tokens": 270_000,
                        "cache_read_tokens": 40_000,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            f_gen = home / ".gemini/antigravity/brain/c-gen/.system_generated/logs/transcript.jsonl"
            f_gen.parent.mkdir(parents=True)
            lines = [
                json.dumps(
                    {
                        "step_index": 40,
                        "type": "PLANNER_RESPONSE",
                        "created_at": now_z,
                        "input_tokens": 10_000,
                        "cache_read_tokens": 200_000,
                    }
                )
            ]
            for idx in range(120):
                lines.append(
                    json.dumps(
                        {
                            "step_index": 41 + idx,
                            "type": "GENERIC",
                            "created_at": now_z,
                            "content": 'read swarm.md: "PLANNER_RESPONSE" in line',
                        }
                    )
                )
            f_gen.write_text("\n".join(lines) + "\n", encoding="utf-8")

            proc = subprocess.run(
                [sys.executable, str(self.script_path), "c-cli", "c-gen", "c-missing"],
                capture_output=True,
                text=True,
                env=self._home_env(tmp),
                check=True,
            )
            out = [json.loads(line) for line in proc.stdout.strip().splitlines()]
            self.assertEqual(out[0]["ctx"], 310_000)
            self.assertEqual(out[0]["checkpoint_action"], "rotate")
            self.assertEqual(out[0]["wake_action"], "rotate")
            self.assertEqual(out[1]["step"], 40)
            self.assertEqual(out[1]["ctx"], 210_000)
            self.assertEqual(out[1]["checkpoint_action"], "continue")
            self.assertFalse(out[2]["found"])
            self.assertIsNone(out[2]["ctx"])
            self.assertEqual(out[2]["wake_action"], "unknown")
            self.assertEqual(out[2]["escalate_action"], "unknown")

            info = self.mod.inspect_conversation(
                "c-gen",
                data_dirs=[home / ".gemini/antigravity"],
                now=now,
            )
            self.assertEqual(info["idle_min"], 5.0)
            self.assertEqual(info["wake_action"], "reuse")

    def test_partial_json_u2028_large_window_and_thresholds(self) -> None:
        import json

        dt = self.dt
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "custom-agy"
            f_part = root / "brain/c-part/.system_generated/logs/transcript_full.jsonl"
            f_part.parent.mkdir(parents=True)
            f_part.write_text(
                '{"step_index":7,"type":"PLANNER_RESPONSE","model":"gemini-4-hydrogen-high","created_at":"2026-12-08T06:15:00.123456789z","input_tokens":19999,"cache_read_tokens":65000,"content":"raw'
                + "\u2028"
                + 'sep"}\n{"type":"PLANNER_RESPONSE","content":"truncated',
                encoding="utf-8",
            )
            r_part = self.mod.inspect_conversation("c-part", data_dirs=[root], now=now)
            self.assertEqual(r_part["model"], "gemini-4-hydrogen-high")
            self.assertEqual(r_part["ctx"], 84_999)
            self.assertEqual(r_part["idle_min"], 15.0)
            self.assertEqual(r_part["checkpoint_action"], "continue")
            self.assertEqual(r_part["wake_action"], "reuse")

            f_big = root / "brain/c-big/.system_generated/logs/transcript.jsonl"
            f_big.parent.mkdir(parents=True)
            f_big.write_text(
                json.dumps(
                    {
                        "step_index": 99,
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4-neon-high",
                        "created_at": "2026-12-08T06:21:30Z",
                        "input_tokens": 20_000,
                        "cache_read_tokens": 65_000,
                    }
                )
                + "\n"
                + json.dumps({"step_index": 100, "type": "GENERIC", "content": "X" * 400_000})
                + "\n",
                encoding="utf-8",
            )
            r_big = self.mod.inspect_conversation("c-big", data_dirs=[root], now=now)
            self.assertEqual(r_big["step"], 99)
            self.assertEqual(r_big["model"], "gemini-4-neon-high")
            self.assertEqual(r_big["ctx"], 85_000)
            self.assertEqual(r_big["idle_min"], 8.5)
            self.assertEqual(r_big["wake_action"], "rotate")

            self.assertEqual(r_part["escalate_action"], "model")
            self.assertEqual(r_big["escalate_action"], "rotate")

            cases = [
                ("c-e-ok", "gemini-4-hydrogen-high", "2026-12-08T06:26:36Z", 149_999, "continue", "reuse", "model"),
                ("c-e-cap", "gemini-4-neon-high", "2026-12-08T06:29:00Z", 150_000, "continue", "reuse", "rotate"),
                ("c-e-cold", "gemini-4-hydrogen-high", "2026-12-08T06:26:30Z", 120_000, "continue", "rotate", "rotate"),
                ("c-h-warm", "gemini-4-hydrogen-high", "2026-12-08T06:26:36Z", 249_999, "continue", "reuse", "rotate"),
                ("c-h-cold", "gemini-4-hydrogen-high", "2026-12-08T06:26:30Z", 250_000, "rotate", "rotate", "rotate"),
                ("c-n-warm", "gemini-4-carbon-medium", "2026-12-08T06:21:36Z", 379_999, "rotate", "reuse", "rotate"),
                ("c-n-cap", "gemini-4-carbon-medium", "2026-12-08T06:29:00Z", 380_000, "rotate", "rotate", "rotate"),
            ]
            for cid, model_name, created_at, total_ctx, exp_ckpt, exp_wake, exp_esc in cases:
                f_case = root / f"brain/{cid}/.system_generated/logs/transcript.jsonl"
                f_case.parent.mkdir(parents=True)
                f_case.write_text(
                    json.dumps(
                        {
                            "step_index": 12,
                            "type": "PLANNER_RESPONSE",
                            "model": model_name,
                            "created_at": created_at,
                            "input_tokens": 10_000,
                            "cache_read_tokens": total_ctx - 10_000,
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                res = self.mod.inspect_conversation(cid, data_dirs=[root], now=now)
                self.assertEqual(res["checkpoint_action"], exp_ckpt, cid)
                self.assertEqual(res["wake_action"], exp_wake, cid)
                self.assertEqual(res["escalate_action"], exp_esc, cid)

            f_mal = root / "brain/c-mal/.system_generated/logs/transcript.jsonl"
            f_mal.parent.mkdir(parents=True)
            f_mal.write_text(
                '{"step_index":1,"type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","created_at":"2026-12-08T06:28:00Z","input_tokens":50000,"cache_read_tokens":40000}\n'
                '{"step_index":2,"type":"PLANNER_RESPONSE","input_tokens":1e400,"cache_read_tokens":0}\n'
                '{"step_index":3,"type":"PLANNER_RESPONSE","input_tokens":-0.5,"cache_read_tokens":0}\n'
                '{"step_index":4,"type":"PLANNER_RESPONSE","input_tokens":true,"cache_read_tokens":0}\n',
                encoding="utf-8",
            )
            r_mal = self.mod.inspect_conversation("c-mal", data_dirs=[root], now=now)
            self.assertEqual(r_mal["step"], 1)
            self.assertEqual(r_mal["ctx"], 90_000)
            self.assertEqual(r_mal["escalate_action"], "model")

            r_bad = self.mod.inspect_conversation("../outside", data_dirs=[root], now=now)
            self.assertFalse(r_bad["found"])
            self.assertIsNone(r_bad["ctx"])

    def test_windows_home_discovery_prefers_userprofile_and_homedrive_over_home(self) -> None:
        import json

        dt = self.dt
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        now_z = "2026-12-08T06:25:00Z"

        def write_transcript(base: Path, cid: str, tokens: int) -> Path:
            p = base / ".gemini" / "antigravity" / "brain" / cid / ".system_generated" / "logs" / "transcript.jsonl"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(
                json.dumps(
                    {
                        "step_index": 5,
                        "type": "PLANNER_RESPONSE",
                        "created_at": now_z,
                        "input_tokens": tokens,
                        "cache_read_tokens": 0,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            return p

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            posix_decoy = root / "posix-home"
            win_profile = root / "win-userprofile"
            win_homepath = root / "win-homepath"
            custom_data = root / "custom-data"
            write_transcript(posix_decoy, "c-win", 111)
            write_transcript(win_profile, "c-win", 222)
            write_transcript(win_homepath, "c-hp", 333)
            p_custom = custom_data / "brain" / "c-env" / ".system_generated" / "logs" / "transcript.jsonl"
            p_custom.parent.mkdir(parents=True, exist_ok=True)
            p_custom.write_text(
                json.dumps(
                    {
                        "step_index": 9,
                        "type": "PLANNER_RESPONSE",
                        "created_at": now_z,
                        "input_tokens": 444,
                        "cache_read_tokens": 0,
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            hp_drive, hp_path = os.path.splitdrive(str(win_homepath))
            base_env = {k: v for k, v in os.environ.items() if k not in ("HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "ANTIGRAVITY_DATA_DIR")}
            path_cls = Path if os.name == "nt" else PosixPath

            with (
                mock.patch.object(self.mod.os, "name", "nt"),
                mock.patch.object(self.mod, "Path", path_cls),
                mock.patch.object(os.path, "expanduser", ntpath.expanduser),
            ):
                # 1. USERPROFILE takes precedence over HOME on Windows.
                env_up = {**base_env, "HOME": str(posix_decoy), "USERPROFILE": str(win_profile)}
                with mock.patch.dict(os.environ, env_up, clear=True):
                    info = self.mod.inspect_conversation("c-win", now=now)
                    self.assertTrue(info["found"])
                    self.assertEqual(info["ctx"], 222)

                # 2. When USERPROFILE is absent, HOMEDRIVE+HOMEPATH is used rather than HOME.
                env_hp = {**base_env, "HOME": str(posix_decoy), "HOMEDRIVE": hp_drive, "HOMEPATH": hp_path}
                with mock.patch.dict(os.environ, env_hp, clear=True):
                    info_hp = self.mod.inspect_conversation("c-hp", now=now)
                    self.assertTrue(info_hp["found"])
                    self.assertEqual(info_hp["ctx"], 333)
                    self.assertFalse(self.mod.inspect_conversation("c-win", now=now)["found"])

                # 3. Empty USERPROFILE="" does not fall back to CWD; falls back to HOMEPATH.
                cwd_decoy = root / "cwd-decoy"
                write_transcript(cwd_decoy, "c-cwd", 999)
                env_empty_up = {
                    **base_env,
                    "HOME": str(posix_decoy),
                    "USERPROFILE": "   ",
                    "HOMEDRIVE": hp_drive,
                    "HOMEPATH": hp_path,
                }
                orig_cwd = os.getcwd()
                try:
                    os.chdir(cwd_decoy)
                    with mock.patch.dict(os.environ, env_empty_up, clear=True):
                        self.assertFalse(self.mod.inspect_conversation("c-cwd", now=now)["found"])
                        self.assertEqual(self.mod.inspect_conversation("c-hp", now=now)["ctx"], 333)
                finally:
                    os.chdir(orig_cwd)

                # 4. Missing home env still honors ANTIGRAVITY_DATA_DIR and returns found=False cleanly otherwise.
                env_only_data = {**base_env, "ANTIGRAVITY_DATA_DIR": str(custom_data)}
                with mock.patch.dict(os.environ, env_only_data, clear=True):
                    info_env = self.mod.inspect_conversation("c-env", now=now)
                    self.assertTrue(info_env["found"])
                    self.assertEqual(info_env["ctx"], 444)
                    self.assertFalse(self.mod.inspect_conversation("c-missing", now=now)["found"])

                # 5. ANTIGRAVITY_DATA_DIR pointing to USERPROFILE/.gemini/antigravity deduplicates cleanly.
                env_dup = {
                    **base_env,
                    "USERPROFILE": str(win_profile),
                    "ANTIGRAVITY_DATA_DIR": str(win_profile / ".gemini" / "antigravity"),
                }
                with mock.patch.dict(os.environ, env_dup, clear=True):
                    cands = self.mod._candidate_logs("c-win")
                    self.assertEqual(len(cands), 1)
                    self.assertEqual(self.mod.inspect_conversation("c-win", now=now)["ctx"], 222)


if __name__ == "__main__":
    unittest.main()
