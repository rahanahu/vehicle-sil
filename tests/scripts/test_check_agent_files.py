#!/usr/bin/env python3
"""Exercise the canonical-body check against two different host frontmatters."""

from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("check_agent_files", ROOT / "scripts/check-agent-files.py")
assert SPEC is not None and SPEC.loader is not None
CHECK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECK)


class AgentAdapters(unittest.TestCase):
    def test_detect_and_repair_drift_without_changing_frontmatter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            canonical = root / CHECK.CANONICAL
            mirror = root / CHECK.MIRROR
            canonical.parent.mkdir(parents=True)
            mirror.parent.mkdir(parents=True)
            head = "---\nsubagent: true\n---\n"
            canonical.write_text("---\nname: challenger\n---\n\nScope changes.\n", encoding="utf-8")
            mirror.write_text(head + "\nOlder body.\n", encoding="utf-8")
            with patch.object(CHECK, "ROOT", root), patch.object(sys, "argv", ["check-agent-files.py"]):
                self.assertEqual(CHECK.main(), 1)
                self.assertEqual(mirror.read_text(encoding="utf-8"), head + "\nOlder body.\n")
                with patch.object(sys, "argv", ["check-agent-files.py", "--write"]):
                    self.assertEqual(CHECK.main(), 0)
                self.assertEqual(CHECK.main(), 0)
            self.assertEqual(mirror.read_text(encoding="utf-8"), head + "\nScope changes.\n")

    def test_unclosed_frontmatter_fails(self) -> None:
        with self.assertRaisesRegex(ValueError, "unclosed"):
            CHECK.parts("---\nname: challenger\n")


if __name__ == "__main__":
    unittest.main()
