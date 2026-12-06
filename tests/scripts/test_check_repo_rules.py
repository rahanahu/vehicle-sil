#!/usr/bin/env python3
"""Unit tests for scripts/check-repo-rules.py."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
            write_file(root, "AGENTS.md", "# AGENTS.md\n" + ("x" * 5000))
            proc = run_check(root)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("agents-budget", proc.stdout)

    def test_ci_workflow_runs_check_repo_rules_on_docs_only(self) -> None:
        ci_text = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/check-repo-rules.py", ci_text)


if __name__ == "__main__":
    unittest.main()
