#!/usr/bin/env python3
"""Check that the two host adapters for the Challenger run the same instructions."""

from __future__ import annotations

import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CANONICAL = ".github/agents/challenger.agent.md"
MIRROR = ".agents/plugins/challenger/agents/challenger.md"


def parts(source: str) -> tuple[str, str]:
    lines = source.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        raise ValueError("missing YAML frontmatter")
    for index, line in enumerate(lines[1:], 1):
        if line.strip() == "---":
            return "".join(lines[:index + 1]), "".join(lines[index + 1:])
    raise ValueError("unclosed YAML frontmatter")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true",
                        help="copy the canonical body while preserving the other host's frontmatter")
    args = parser.parse_args()

    try:
        _, canonical_body = parts((ROOT / CANONICAL).read_text(encoding="utf-8"))
        mirror = ROOT / MIRROR
        header, body = parts(mirror.read_text(encoding="utf-8"))
        if body == canonical_body:
            print("check-agent-files: ok")
            return 0
        if args.write:
            mirror.write_text(header + canonical_body, encoding="utf-8", newline="\n")
            print(f"check-agent-files: updated {MIRROR}")
            return 0
    except (OSError, ValueError) as exc:
        print(f"check-agent-files: {exc}")
        return 1
    print(f"check-agent-files: {MIRROR} differs from {CANONICAL}; "
          "run python3 scripts/check-agent-files.py --write")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
