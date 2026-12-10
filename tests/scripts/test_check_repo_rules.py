#!/usr/bin/env python3
"""Unit tests for scripts/check-repo-rules.py, .agents/scripts/swarm-telemetry.py, and scripts/run-logged.sh."""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import ntpath
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PosixPath
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent.parent
SCRIPT = ROOT / "scripts" / "check-repo-rules.py"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


CRR = _load_module("check_repo_rules_under_test", SCRIPT)


def write_file(base: Path, rel: str, content: str) -> Path:
    path = base / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


class TestCheckRepoRules(unittest.TestCase):
    """In-process rule tests plus one CLI smoke test (full-repo run is covered by verify-python and CI)."""

    def _assert_fails(self, root: Path, code: str, msg: str = "") -> list[str]:
        problems = CRR.run_all(root)
        self.assertTrue(any(code in p for p in problems), f"expected {code!r} in {problems!r} ({msg})")
        return problems

    def test_cli_smoke_ok_and_failure_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "scripts/ok.py", "import json\n")
            p_ok = subprocess.run([sys.executable, str(SCRIPT), "--root", str(root)], capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(p_ok.returncode, 0, p_ok.stdout + p_ok.stderr)
            self.assertIn("check-repo-rules: ok", p_ok.stdout)

            write_file(root, "AGENTS.md", "x" * 7000)
            p_bad = subprocess.run([sys.executable, str(SCRIPT), "--root", str(root)], capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(p_bad.returncode, 1)
            self.assertIn("agents-budget", p_bad.stdout)

    def test_challenger_sync_claude_pointer_and_docs_no_local_links(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, ".github/agents/challenger.agent.md", "---\nname: challenger\n---\n# Body\nSame.\n")
            self._assert_fails(root, "challenger-sync", "missing mirror")

            write_file(
                root,
                ".agents/plugins/challenger/agents/challenger.md",
                "---\nname: challenger\nsubagent: true\n---\n<!-- Canonical source: x -->\n# Body\nDifferent.\n",
            )
            self._assert_fails(root, "challenger-sync", "body drift")

            write_file(
                root,
                ".agents/plugins/challenger/agents/challenger.md",
                "---\nname: challenger\nsubagent: true\n---\n<!-- Canonical source: x -->\n# Body\nSame.\n",
            )
            self.assertEqual(CRR.check_challenger_sync(root), [])

            write_file(root, "CLAUDE.md", "# Duplicated instructions\n")
            self._assert_fails(root, "claude-pointer")
            write_file(root, "CLAUDE.md", "@AGENTS.md\n")
            write_file(root, ".claude/skills/foo/SKILL.md", "copied")
            self._assert_fails(root, "claude-skill-copy")

            write_file(root, "docs/spec.md", "See [notes](../.local/decisions/x.md).\n")
            self._assert_fails(root, "docs-no-local-links")
            write_file(root, "docs/spec.md", "```sh\nls .local/decisions\n```\n")
            self.assertEqual(CRR.check_docs_no_local_links(root), [])

    def test_scripts_stdlib_and_control_stdlib(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, "scripts/ok.py", "import json\nimport pathlib\n")
            self.assertEqual(CRR.check_scripts_stdlib(root), [])
            write_file(root, "scripts/bad.py", "def f():\n    import requests\n    return requests\n")
            self._assert_fails(root, "scripts-stdlib")

        for rel, code in (
            ("python/vehicle_sil_control/timeline.py", "import grpc\n"),
            ("python/vehicle_sil_control/timeline.py", "try:\n    import grpc\nexcept ImportError:\n    pass\n"),
            ("python/vehicle_sil_control/timeline.py", "if True:\n    import requests\n"),
            ("python/vehicle_sil_control/__main__.py", "import grpc\n"),
            ("python/vehicle_sil_control/_native_can_log.py", "from . import client\n"),
            ("python/vehicle_sil_control/timeline.py", "from .client import Control\n"),
            ("python/vehicle_sil_control/can_log.py", "from vehicle_sil_control.client import Control\n"),
            ("python/vehicle_sil_control/serve.py", "import vehicle_sil_control.grpc_helpers\n"),
        ):
            with self.subTest(rel=rel, code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "python/vehicle_sil_control/client.py", "class Control: pass\n")
                write_file(root, rel, code)
                self._assert_fails(root, "control-stdlib", code)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "python/vehicle_sil_control/timeline.py",
                "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import grpc\ndef lazy():\n    import grpc\n",
            )
            self.assertEqual(CRR.check_control_stdlib(root), [])
            write_file(root, "python/vehicle_sil_control/timeline.py", "def broken(:\n")
            self._assert_fails(root, "control-syntax")

    def test_tests_cmake_isolation_and_ctest_raw_timeout(self) -> None:
        for area_a, snippet in (
            ("add_executable(area_a_tests main.cpp)\n", "if(TARGET area_a_tests)\nendif()\n"),
            ("add_executable(area_a_tests main.cpp)\n", "if(TARGET vehicle_sil_launch AND\n   TARGET area_a_tests)\nendif()\n"),
            ("add_executable(area_a_tests main.cpp)\n", "if(WIN32)\nelseif(TARGET area_a_tests)\nendif()\n"),
            ("vehicle_sil_add_harness_tests(area_a_tests PREFIX a SOURCES main.cpp)\n", "if(TARGET area_a_tests)\nendif()\n"),
        ):
            with self.subTest(iso=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "tests/area_a/CMakeLists.txt", area_a)
                write_file(root, "tests/area_b/CMakeLists.txt", snippet)
                self._assert_fails(root, "tests-cmake-isolation", snippet)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/area/CMakeLists.txt",
                (
                    "_vehicle_sil_scaled_ctest_timeout(_t 120)\n"
                    'set_tests_properties(area.scaled PROPERTIES LABELS "integration" TIMEOUT ${_t})\n'
                    'set_tests_properties(area.unit PROPERTIES LABELS "unit;area" TIMEOUT 60)\n'
                    'set_tests_properties(area.quoted PROPERTIES LABELS "unit" TIMEOUT ${_t} PASS_REGULAR_EXPRESSION "TIMEOUT 120")\n'
                    "# check-repo-rules: allow-raw-timeout (hard cap)\n"
                    "set_tests_properties(fc.consumer PROPERTIES LABELS fetchcontent TIMEOUT 7200)\n"
                    "set_tests_properties(fc.tpl PROPERTIES LABELS fetchcontent TIMEOUT 7200) # check-repo-rules: allow-raw-timeout\n"
                ),
            )
            self.assertEqual(CRR.check_ctest_raw_timeout(root), [])

        for snippet in (
            'set_tests_properties(area.int PROPERTIES LABELS "integration" TIMEOUT 60)\n',
            "set_tests_properties(area.slow PROPERTIES LABELS unit TIMEOUT 120)\n",
            'set_tests_properties(\n  area.multi\n  PROPERTIES\n    LABELS "unit"\n    TIMEOUT 300\n)\n',
            'set_tests_properties(area.masked PROPERTIES LABELS unit PASS_REGULAR_EXPRESSION "TIMEOUT 10" TIMEOUT 300)\n',
            'set_tests_properties(area.masked_lbl PROPERTIES PASS_REGULAR_EXPRESSION "LABELS unit " TIMEOUT 30)\n',
        ):
            with self.subTest(timeout=snippet), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "tests/area/CMakeLists.txt", snippet)
                self._assert_fails(root, "ctest-raw-timeout", snippet)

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
                self._assert_fails(root, "skill-hygiene", bad_fm)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(root, ".agents/skills/my-skill/SKILL.md", '\ufeff---\nname: "my-skill"\ndescription: "ok"\n---\n')
            self.assertEqual(CRR.check_skill_hygiene(root), [])

        if os.name == "posix":
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, "scripts/_package/common.py", 'USER_SKILLS = ("u-skill",)\n')
                write_file(root, "skills/u-skill/SKILL.md", "---\nname: u-skill\ndescription: ok\n---\n")
                (root / ".agents/skills").mkdir(parents=True, exist_ok=True)
                os.symlink("/nonexistent/target", root / ".agents/skills/u-skill")
                self._assert_fails(root, "user-skill-in-repo-skills")
                (root / ".agents/skills/u-skill").unlink()
                os.symlink("SKILL.md", root / "skills/u-skill/extra.md")
                self._assert_fails(root, "user-skill-symlink")

    def test_e2e_wait_for_timeout(self) -> None:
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
                    r"const r1 = /waitForTimeout(?=\()/;" + "\n"
                    "// check-repo-rules: allow-wait-for-timeout: deliberate dwell\nawait page.waitForTimeout(300);\n"
                    "await page.waitForTimeout(300); // check-repo-rules: allow-wait-for-timeout: settle\n"
                ),
            )
            self.assertEqual(CRR.check_e2e_wait_for_timeout(root), [])

        for snippet in (
            "await page.waitForTimeout(250);\n",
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
                self._assert_fails(root, "e2e-wait-for-timeout", snippet)

    def test_home_without_userprofile_and_min_scaled_cap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "tests/unit/test_ok.py",
                (
                    "import os\n"
                    'def f(tmp): return {**os.environ, "HOME": tmp, "USERPROFILE": tmp}\n'
                    'def g(tmp, mp): mp.setenv("HOME", tmp); mp.setenv("USERPROFILE", tmp)\n'
                    'def h(): return os.environ["HOME"]\n'
                    'def allow(tmp):\n    # check-repo-rules: allow-home-only\n    return {"HOME": tmp}\n'
                    "t1, t2, t3 = scaled(5.0), max(scaled(1.0), 5.0), min(scaled(5.0), scaled(10.0))\n"
                ),
            )
            self.assertEqual(CRR.check_test_home_without_userprofile(root), [])
            self.assertEqual(CRR.check_test_min_scaled_cap(root), [])

        for rel, code in (
            ("tests/unit/test_bad.py", 'import os\ndef f(tmp): return {**os.environ, "HOME": tmp}\n'),
            ("tests/unit/test_bad.py", 'def f(env, tmp): env["HOME"] = tmp\n'),
            ("tests/unit/test_bad.py", 'def f(mp, tmp): mp.setenv("HOME", tmp)\n'),
            ("tests/unit/test_bad.py", "def f(env, tmp): env.update(HOME=tmp)\n"),
            ("tests/unit/test_bad.py", 'def f(tmp): return {"HOME": tmp}\ndef other(tmp): return {"USERPROFILE": tmp}\n'),
            ("gui/server/tests/test_bad.py", 'def f(tmp): return {"HOME": tmp}\n'),
        ):
            with self.subTest(home_code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, rel, code)
                self._assert_fails(root, "test-home-without-userprofile", code)

        for rel, code in (
            ("tests/unit/test_bad.py", "t = min(scaled(5.0), 10.0)\n"),
            ("tests/unit/test_bad.py", "t = min(10.0, timeout_scale.scaled(5.0))\n"),
            ("tests/unit/test_bad.py", "t = str(min(int(scaled(800)), 1500))\n"),
            ("gui/server/tests/test_bad.py", "t = min(scaled_timeout(2.0), 5.0)\n"),
        ):
            with self.subTest(min_code=code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, rel, code)
                self._assert_fails(root, "test-min-scaled-cap", code)

    def test_py_duplicate_defs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_file(
                root,
                "pkg/ok.py",
                (
                    "import os, typing\nfrom typing import overload\n"
                    "@overload\ndef parse(x: int) -> int: ...\n"
                    "@overload\ndef parse(x: str) -> str: ...\n"
                    "def parse(x): return x\n"
                    "@typing.overload\ndef fmt(x: int) -> str: ...\n"
                    "def fmt(x) -> str: return str(x)\n"
                    "if os.name == 'nt':\n    def pf(): return 'w'\nelse:\n    def pf(): return 'p'\n"
                    "class P:\n    @property\n    def v(self): return 0\n"
                    "    @v.setter\n    def v(self, x): pass\n"
                    "    @v.deleter\n    def v(self): pass\n"
                ),
            )
            self.assertEqual(CRR.check_py_duplicate_defs(root), [])

        for rel, code, expected in (
            ("tests/test_dup.py", "class C:\n    def test_x(self): pass\n    def test_x(self): pass\n", "duplicate function/method 'test_x' at line 3 (first defined at line 2)"),
            ("pkg/dup_fn.py", "def helper(): return 1\ndef helper(): return 2\n", "duplicate function/method 'helper' at line 2 (first defined at line 1)"),
            ("pkg/dup_async.py", "async def work(): pass\nasync def work(): pass\n", "duplicate function/method 'work' at line 2 (first defined at line 1)"),
            ("pkg/dup_if.py", "if True:\n    def inner(): pass\n    def inner(): pass\n", "duplicate function/method 'inner' at line 3 (first defined at line 2)"),
        ):
            with self.subTest(rel=rel), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                write_file(root, rel, code)
                problems = self._assert_fails(root, "py-duplicate-def", rel)
                self.assertTrue(any(expected in p for p in problems), problems)


class SwarmTelemetryScriptTest(unittest.TestCase):
    """Tests for .agents/scripts/swarm-telemetry.py."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.script_path = ROOT / ".agents" / "scripts" / "swarm-telemetry.py"
        cls.mod = _load_module("swarm_telemetry_under_test", cls.script_path)

    @staticmethod
    def _home_env(home_dir: str, *, antigravity_data_dir: str = "") -> dict[str, str]:
        drive, home_path = os.path.splitdrive(home_dir)
        env = {**os.environ, "HOME": home_dir, "USERPROFILE": home_dir, "ANTIGRAVITY_DATA_DIR": antigravity_data_dir}
        if drive:
            env["HOMEDRIVE"], env["HOMEPATH"] = drive, home_path
        else:
            env.pop("HOMEDRIVE", None)
            env.pop("HOMEPATH", None)
        return env

    def test_cli_discovery_and_generic_spoof_resistance(self) -> None:
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        now_z = "2026-12-08T06:25:00Z"
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            f_cli = home / ".gemini/antigravity-cli/brain/c-cli/.system_generated/logs/transcript.jsonl"
            f_cli.parent.mkdir(parents=True)
            f_cli.write_text(
                json.dumps({"step_index": 35, "type": "PLANNER_RESPONSE", "created_at": now_z, "input_tokens": 270_000, "cache_read_tokens": 40_000}) + "\n",
                encoding="utf-8",
            )
            f_gen = home / ".gemini/antigravity/brain/c-gen/.system_generated/logs/transcript.jsonl"
            f_gen.parent.mkdir(parents=True)
            lines = [
                json.dumps({"step_index": 40, "type": "PLANNER_RESPONSE", "created_at": now_z, "input_tokens": 10_000, "cache_read_tokens": 200_000})
            ] + [
                json.dumps({"step_index": 41 + i, "type": "GENERIC", "created_at": now_z, "content": 'read: "PLANNER_RESPONSE"'})
                for i in range(60)
            ]
            f_gen.write_text("\n".join(lines) + "\n", encoding="utf-8")

            proc = subprocess.run(
                [sys.executable, str(self.script_path), "c-cli", "c-gen", "c-missing"],
                capture_output=True, text=True, env=self._home_env(tmp), check=True,
            )
            out = [json.loads(line) for line in proc.stdout.strip().splitlines()]
            self.assertEqual((out[0]["ctx"], out[0]["checkpoint_action"], out[0]["wake_action"]), (310_000, "rotate", "rotate"))
            self.assertEqual((out[1]["step"], out[1]["ctx"], out[1]["checkpoint_action"]), (40, 210_000, "continue"))
            self.assertEqual((out[2]["found"], out[2]["ctx"], out[2]["wake_action"], out[2]["escalate_action"]), (False, None, "unknown", "unknown"))

            info = self.mod.inspect_conversation("c-gen", data_dirs=[home / ".gemini/antigravity"], now=now)
            self.assertEqual((info["idle_min"], info["wake_action"]), (5.0, "reuse"))

    def test_partial_json_u2028_large_window_thresholds_and_malformed(self) -> None:
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "custom-agy"
            f_part = root / "brain/c-part/.system_generated/logs/transcript_full.jsonl"
            f_part.parent.mkdir(parents=True)
            f_part.write_text(
                '{"step_index":7,"type":"PLANNER_RESPONSE","model":"gemini-4-hydrogen-high","created_at":"2026-12-08T06:15:00.123456789z","input_tokens":19999,"cache_read_tokens":65000,"content":"raw\u2028sep"}\n'
                '{"type":"PLANNER_RESPONSE","content":"truncated',
                encoding="utf-8",
            )
            r_part = self.mod.inspect_conversation("c-part", data_dirs=[root], now=now)
            self.assertEqual((r_part["ctx"], r_part["idle_min"], r_part["wake_action"], r_part["escalate_action"]), (84_999, 15.0, "reuse", "model"))

            f_big = root / "brain/c-big/.system_generated/logs/transcript.jsonl"
            f_big.parent.mkdir(parents=True)
            f_big.write_text(
                json.dumps({"step_index": 99, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "created_at": "2026-12-08T06:18:30Z", "input_tokens": 20_000, "cache_read_tokens": 65_000})
                + "\n"
                + json.dumps({"step_index": 100, "type": "GENERIC", "content": "X" * 400_000})
                + "\n",
                encoding="utf-8",
            )
            r_big = self.mod.inspect_conversation("c-big", data_dirs=[root], now=now)
            self.assertEqual((r_big["step"], r_big["ctx"], r_big["wake_action"], r_big["escalate_action"]), (99, 85_000, "rotate", "rotate"))

            cases = [
                ("c-e-ok", "gemini-4-hydrogen-high", "2026-12-08T06:26:36Z", 149_999, "continue", "reuse", "model"),
                ("c-e-cap", "gemini-4-neon-high", "2026-12-08T06:29:00Z", 150_000, "continue", "reuse", "rotate"),
                ("c-h-warm", "gemini-4-hydrogen-high", "2026-12-08T06:26:36Z", 249_999, "continue", "reuse", "rotate"),
                ("c-h-cold", "gemini-4-hydrogen-high", "2026-12-08T06:26:30Z", 250_000, "rotate", "rotate", "rotate"),
                ("c-n-warm", "gemini-4-carbon-medium", "2026-12-08T06:18:36Z", 379_999, "rotate", "reuse", "rotate"),
                ("c-n-cap", "gemini-4-carbon-medium", "2026-12-08T06:29:00Z", 380_000, "rotate", "rotate", "rotate"),
                ("c-u-cold", None, "2026-12-08T06:18:30Z", 120_000, "continue", "rotate", "rotate"),
            ]
            for cid, model_name, created_at, total_ctx, exp_ckpt, exp_wake, exp_esc in cases:
                f_case = root / f"brain/{cid}/.system_generated/logs/transcript.jsonl"
                f_case.parent.mkdir(parents=True)
                f_case.write_text(
                    json.dumps({"step_index": 12, "type": "PLANNER_RESPONSE", "model": model_name, "created_at": created_at, "input_tokens": 10_000, "cache_read_tokens": total_ctx - 10_000}) + "\n",
                    encoding="utf-8",
                )
                res = self.mod.inspect_conversation(cid, data_dirs=[root], now=now)
                self.assertEqual((res["checkpoint_action"], res["wake_action"], res["escalate_action"]), (exp_ckpt, exp_wake, exp_esc), cid)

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
            self.assertEqual((r_mal["step"], r_mal["ctx"]), (1, 90_000))
            self.assertFalse(self.mod.inspect_conversation("../outside", data_dirs=[root], now=now)["found"])

    def test_windows_home_discovery_prefers_userprofile_and_homedrive_over_home(self) -> None:
        now = dt.datetime(2026, 12, 8, 6, 30, 0, tzinfo=dt.timezone.utc)
        now_z = "2026-12-08T06:25:00Z"

        def write_transcript(base: Path, cid: str, tokens: int) -> None:
            p = base / ".gemini" / "antigravity" / "brain" / cid / ".system_generated" / "logs" / "transcript.jsonl"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(
                json.dumps({"step_index": 5, "type": "PLANNER_RESPONSE", "created_at": now_z, "input_tokens": tokens, "cache_read_tokens": 0}) + "\n",
                encoding="utf-8",
            )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            posix_decoy, win_profile, win_homepath, cwd_decoy = (
                root / "posix-home", root / "win-userprofile", root / "win-homepath", root / "cwd-decoy"
            )
            write_transcript(posix_decoy, "c-win", 111)
            write_transcript(win_profile, "c-win", 222)
            write_transcript(win_homepath, "c-hp", 333)
            write_transcript(cwd_decoy, "c-cwd", 999)
            custom_data = root / "custom-data"
            p_custom = custom_data / "brain" / "c-env" / ".system_generated" / "logs" / "transcript.jsonl"
            p_custom.parent.mkdir(parents=True)
            p_custom.write_text(
                json.dumps({"step_index": 9, "type": "PLANNER_RESPONSE", "created_at": now_z, "input_tokens": 444, "cache_read_tokens": 0}) + "\n",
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
                with mock.patch.dict(os.environ, {**base_env, "HOME": str(posix_decoy), "USERPROFILE": str(win_profile)}, clear=True):
                    self.assertEqual(self.mod.inspect_conversation("c-win", now=now)["ctx"], 222)

                orig_cwd = os.getcwd()
                try:
                    os.chdir(cwd_decoy)
                    env_empty_up = {**base_env, "HOME": str(posix_decoy), "USERPROFILE": "   ", "HOMEDRIVE": hp_drive, "HOMEPATH": hp_path}
                    with mock.patch.dict(os.environ, env_empty_up, clear=True):
                        self.assertFalse(self.mod.inspect_conversation("c-cwd", now=now)["found"])
                        self.assertFalse(self.mod.inspect_conversation("c-win", now=now)["found"])
                        self.assertEqual(self.mod.inspect_conversation("c-hp", now=now)["ctx"], 333)
                finally:
                    os.chdir(orig_cwd)

                with mock.patch.dict(os.environ, {**base_env, "ANTIGRAVITY_DATA_DIR": str(custom_data)}, clear=True):
                    self.assertEqual(self.mod.inspect_conversation("c-env", now=now)["ctx"], 444)
                    self.assertFalse(self.mod.inspect_conversation("c-missing", now=now)["found"])

                env_dup = {**base_env, "USERPROFILE": str(win_profile), "ANTIGRAVITY_DATA_DIR": str(win_profile / ".gemini" / "antigravity")}
                with mock.patch.dict(os.environ, env_dup, clear=True):
                    self.assertEqual(len(self.mod._candidate_logs("c-win")), 1)


class RunLoggedScriptTest(unittest.TestCase):
    """Tests for scripts/run-logged.sh failure tail capping and env handling."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.bash = cls._find_bash()
        if cls.bash is None:
            raise unittest.SkipTest("MSYS2/Git bash not available")
        cls.source_script = ROOT / "scripts" / "run-logged.sh"

    @staticmethod
    def _find_bash() -> str | None:
        bash = shutil.which("bash")
        if os.name == "nt":
            if bash and not (bash.lower().endswith("\\system32\\bash.exe") and not os.environ.get("MSYSTEM")):
                return bash
            candidates = [Path(r"C:\msys64\usr\bin\bash.exe")]
            git_exe = shutil.which("git")
            if git_exe:
                git_root = Path(git_exe).resolve().parent.parent
                candidates.extend([git_root / "usr" / "bin" / "bash.exe", git_root.parent / "usr" / "bin" / "bash.exe"])
            return next((str(c) for c in candidates if c.is_file()), None)
        return bash

    def _run_logged(self, tmp: Path, py_snippet: str, *, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        script_copy = tmp / "scripts" / "run-logged.sh"
        script_copy.parent.mkdir(parents=True, exist_ok=True)
        script_copy.write_bytes(self.source_script.read_bytes())
        script_copy.chmod(0o755)
        env = os.environ.copy()
        env.pop("RUN_LOGGED_MAX_TAIL_BYTES", None)
        if extra_env:
            env.update(extra_env)
        assert self.bash is not None
        return subprocess.run(
            [self.bash, script_copy.as_posix(), sys.executable, "-c", py_snippet],
            cwd=tmp, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
        )

    @staticmethod
    def _single_log_file(tmp: Path) -> Path:
        logs = list((tmp / ".local" / "logs").glob("*.log"))
        assert len(logs) == 1, f"expected 1 log file, got {logs}"
        return logs[0]

    def test_success_and_small_or_empty_failure(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            proc = self._run_logged(tmp, "import sys; sys.stdout.buffer.write(b'S' * 10000)")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertRegex(proc.stdout.strip(), r"^run-logged: PASS \(.+\) log=\.local/logs/.+\.log$")
            self.assertEqual(self._single_log_file(tmp).read_bytes(), b"S" * 10000)

        with tempfile.TemporaryDirectory() as d:
            proc = self._run_logged(Path(d), "import sys; sys.exit(7)")
            self.assertEqual(proc.returncode, 7)
            self.assertIn("run-logged: FAIL (exit=7,", proc.stdout)
            self.assertNotIn("--- tail", proc.stdout)

        with tempfile.TemporaryDirectory() as d:
            proc = self._run_logged(Path(d), "import sys; sys.stdout.buffer.write(b'A' * 8182 + b'EXACT_END\\n'); sys.exit(2)")
            self.assertEqual(proc.returncode, 2)
            self.assertIn("--- tail (max 40 lines) ---\n", proc.stdout)
            self.assertNotIn("truncated at", proc.stdout)
            _, tail_body = proc.stdout.split("--- tail (max 40 lines) ---\n", 1)
            self.assertEqual(len(tail_body.encode("utf-8")), 8192)

    def test_truncation_override_leading_zero_suppress_and_invalid_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            proc = self._run_logged(tmp, "import sys; sys.stdout.buffer.write(b'A' * 19990 + b'TAIL_END!\\n'); sys.exit(4)")
            self.assertEqual(proc.returncode, 4)
            header, tail_body = proc.stdout.split("--- tail ", 1)[1].split(" ---\n", 1)
            self.assertIn("last 8192 of 20000 bytes from last 40 lines", header)
            self.assertIn("truncated at RUN_LOGGED_MAX_TAIL_BYTES=8192", header)
            self.assertEqual(len(tail_body.encode("utf-8")), 8192)
            self.assertTrue(tail_body.endswith("TAIL_END!\n"))
            self.assertEqual(self._single_log_file(tmp).stat().st_size, 20000)

        with tempfile.TemporaryDirectory() as d:
            # Leading zero parses as decimal 256 (not octal) and respects the 40-line cap.
            proc = self._run_logged(
                Path(d),
                "import sys; sys.stdout.buffer.write(b''.join(f'L{i:02d}_'.encode() + b'X'*15 + b'\\n' for i in range(50))); sys.exit(6)",
                extra_env={"RUN_LOGGED_MAX_TAIL_BYTES": "00256"},
            )
            self.assertEqual(proc.returncode, 6)
            self.assertEqual(proc.stderr, "")
            header, tail_body = proc.stdout.split("--- tail ", 1)[1].split(" ---\n", 1)
            self.assertIn("last 256 of 800 bytes from last 40 lines", header)
            self.assertEqual(len(tail_body.encode("utf-8")), 256)
            self.assertTrue(tail_body.endswith("L49_" + "X" * 15 + "\n"))

        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            proc = self._run_logged(
                tmp, "import sys; sys.stdout.buffer.write(b'SECRET\\n'); sys.exit(9)",
                extra_env={"RUN_LOGGED_MAX_TAIL_BYTES": "0"},
            )
            self.assertEqual(proc.returncode, 9)
            self.assertIn("tail suppressed (RUN_LOGGED_MAX_TAIL_BYTES=0;", proc.stdout)
            self.assertNotIn("SECRET", proc.stdout)
            self.assertEqual(self._single_log_file(tmp).read_bytes(), b"SECRET\n")

        with tempfile.TemporaryDirectory() as d:
            proc = self._run_logged(
                Path(d), "import sys; sys.stdout.buffer.write(b'Q' * 10000); sys.exit(11)",
                extra_env={"RUN_LOGGED_MAX_TAIL_BYTES": "abc"},
            )
            self.assertEqual(proc.returncode, 11)
            self.assertIn("run-logged: warning:", proc.stderr)
            self.assertIn("using 8192", proc.stderr)
            header, tail_body = proc.stdout.split("--- tail ", 1)[1].split(" ---\n", 1)
            self.assertIn("last 8192 of 10000 bytes", header)
            self.assertEqual(len(tail_body.encode("utf-8")), 8192)


if __name__ == "__main__":
    unittest.main()
