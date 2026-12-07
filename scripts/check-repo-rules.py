#!/usr/bin/env python3
"""Check mechanical repository rules previously documented only in prose.

  scripts/check-repo-rules.py              check this repository
  scripts/check-repo-rules.py --root DIR   check another checkout (for tests)

Checks:
  1. agents-budget: AGENTS.md stays within 6,144 bytes (move enforceable rules
     to scripts/tests rather than adding prose).
  2. challenger-sync: when either .github/agents/challenger.agent.md or
     .agents/plugins/challenger/agents/challenger.md exists, both exist and
     their markdown bodies match byte-for-byte (ignoring the canonical comment).
  3. claude-pointer: CLAUDE.md delegates to AGENTS.md via '@AGENTS.md', and
     any entry in .claude/skills/ is a symlink to ../../.agents/skills/<name>.
  4. scripts-stdlib: every Python file under scripts/ imports only Python 3.11+
     standard library modules or sibling scripts/ modules.
  5. docs-no-local-links: tracked docs/ and README*.md files contain no
     markdown links pointing into .local/.
  6. tests-cmake-isolation: no tests/<area>/CMakeLists.txt checks
     if(TARGET <target>) or elseif(TARGET <target>) (single- or multi-line)
     for a target defined in another tests/<other>/ area.
  7. control-stdlib: stdlib-only modules of python/vehicle_sil_control/ have no
     module-load non-stdlib imports (including inside top-level try/if/with).
  8. skill-hygiene: every .agents/skills/<name>/SKILL.md and skills/<name>/SKILL.md
     has valid YAML frontmatter with matching name and non-empty description,
     every skill in USER_SKILLS lives under skills/ as real files (no nested
     symlinks), and is not duplicated under .agents/skills/.

Each problem is one line, "<path>: <code>: <message>". Exit codes: 0 ok,
1 problem found, 2 usage error. Requires Python 3.11+ (standard library only).
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

AGENTS_MAX_BYTES = 6144

CHALLENGER_CANONICAL = ".github/agents/challenger.agent.md"
CHALLENGER_PLUGIN = ".agents/plugins/challenger/agents/challenger.md"
CONTROL_STDLIB_MODULES = (
    "__init__.py",
    "__main__.py",
    "_cli_can.py",
    "_native_can_log.py",
    "can_codec.py",
    "can_export.py",
    "can_log.py",
    "codec_yaml.py",
    "dbc_convert.py",
    "sim_time.py",
    "check.py",
    "protocol.py",
    "timeline.py",
    "yaml_contract.py",
    "yaml_migrate_check.py",
    "launcher.py",
    "serve.py",
)

_BLOCK_SCALAR_MARKERS = frozenset({">", ">-", ">+", "|", "|-", "|+"})


def _clean_yaml_scalar(raw: str) -> str:
    """Parse a simple single-line YAML scalar (unquoting and stripping inline comments)."""
    val = raw.strip()
    if not val:
        return ""
    if val[0] in ("'", '"'):
        quote = val[0]
        end = val.find(quote, 1)
        if end != -1:
            return val[1:end].strip()
        return val[1:].strip()
    # Unquoted scalar: strip inline comment preceded by whitespace or at start
    if val.startswith("#"):
        return ""
    val = re.split(r"\s+#", val, maxsplit=1)[0].strip()
    if val in _BLOCK_SCALAR_MARKERS:
        return ""
    return val


def _strip_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Return (simple top-level YAML key->value map, body) for a Markdown file."""
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    end = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end = idx
            break
    if end is None:
        return {}, text
    meta: dict[str, str] = {}
    current_key: str | None = None
    is_block: dict[str, bool] = {}
    for line in lines[1:end]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace() and ":" in line:
            k, v = line.split(":", 1)
            current_key = k.strip()
            raw_v = v.strip()
            # Strip inline comment on block scalar marker like ">- # comment"
            raw_head = re.split(r"\s+#", raw_v, maxsplit=1)[0].strip() if not raw_v.startswith(("#", "'", '"')) else raw_v
            if raw_head in _BLOCK_SCALAR_MARKERS:
                meta[current_key] = ""
                is_block[current_key] = True
            else:
                meta[current_key] = _clean_yaml_scalar(raw_v)
                is_block[current_key] = False
        elif current_key is not None and line[0].isspace():
            piece = line.strip() if is_block.get(current_key) else _clean_yaml_scalar(line)
            if piece:
                prev = meta.get(current_key, "")
                meta[current_key] = f"{prev} {piece}".strip() if prev else piece
    body = "\n".join(lines[end + 1 :])
    return meta, body


def _challenger_body(text: str) -> str:
    _, body = _strip_frontmatter(text)
    body = re.sub(r"<!--\s*Canonical source:.*?-->\s*", "", body, flags=re.DOTALL)
    return body.strip()


def check_challenger_sync(root: Path) -> list[str]:
    canonical = root / CHALLENGER_CANONICAL
    plugin = root / CHALLENGER_PLUGIN
    c_exists = canonical.is_file()
    p_exists = plugin.is_file()
    if not c_exists and not p_exists:
        return []
    if c_exists != p_exists:
        missing = CHALLENGER_PLUGIN if c_exists else CHALLENGER_CANONICAL
        return [f"{missing}: challenger-sync: missing mirror of challenger agent definition"]
    c_text = canonical.read_text(encoding="utf-8", errors="replace")
    p_text = plugin.read_text(encoding="utf-8", errors="replace")
    if _challenger_body(c_text) != _challenger_body(p_text):
        return [
            f"{CHALLENGER_PLUGIN}: challenger-sync: body differs from canonical {CHALLENGER_CANONICAL}"
        ]
    return []


def check_claude_pointer(root: Path) -> list[str]:
    problems: list[str] = []
    claude_md = root / "CLAUDE.md"
    if claude_md.is_file():
        content = claude_md.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff").strip()
        if content != "@AGENTS.md":
            problems.append("CLAUDE.md: claude-pointer: must be '@AGENTS.md' (do not duplicate AGENTS.md)")
    claude_skills = root / ".claude" / "skills"
    if claude_skills.is_dir():
        for entry in sorted(claude_skills.iterdir()):
            expected = f"../../.agents/skills/{entry.name}"
            if not entry.is_symlink():
                problems.append(
                    f".claude/skills/{entry.name}: claude-skill-copy: must be a symlink to {expected}, not a copy"
                )
            else:
                target = os.readlink(entry).replace("\\", "/")
                if target != expected:
                    problems.append(
                        f".claude/skills/{entry.name}: claude-skill-link: symlink target {target!r} != {expected!r}"
                    )
    return problems


def check_scripts_stdlib(root: Path) -> list[str]:
    scripts_dir = root / "scripts"
    if not scripts_dir.is_dir():
        return []
    local_mods = {p.stem for p in scripts_dir.glob("*.py")} | {
        p.name for p in scripts_dir.iterdir() if p.is_dir() and not p.name.startswith(".")
    }
    problems: list[str] = []
    for path in sorted(scripts_dir.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        rel = path.relative_to(root).as_posix()
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=rel)
        except SyntaxError as exc:
            problems.append(f"{rel}:{exc.lineno}: scripts-syntax: {exc.msg}")
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    if top not in sys.stdlib_module_names and top not in local_mods:
                        problems.append(
                            f"{rel}:{node.lineno}: scripts-stdlib: non-stdlib import {top!r} "
                            "(scripts/ must use Python 3.11+ stdlib only)"
                        )
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                top = node.module.split(".")[0]
                if top not in sys.stdlib_module_names and top not in local_mods:
                    problems.append(
                        f"{rel}:{node.lineno}: scripts-stdlib: non-stdlib import {top!r} "
                        "(scripts/ must use Python 3.11+ stdlib only)"
                    )
    return problems


def _strip_fenced_code(text: str) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    in_fence = False
    for lineno, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            out.append((lineno, line))
    return out


def check_docs_no_local_links(root: Path) -> list[str]:
    problems: list[str] = []
    candidates: list[Path] = []
    docs_dir = root / "docs"
    if docs_dir.is_dir():
        candidates.extend(sorted(docs_dir.rglob("*.md")))
    for name in ("README.md", "README.ja.md"):
        p = root / name
        if p.is_file():
            candidates.append(p)
    link_re = re.compile(r"\]\(([^)]+)\)")
    for path in candidates:
        rel = path.relative_to(root).as_posix()
        for lineno, line in _strip_fenced_code(path.read_text(encoding="utf-8", errors="replace")):
            for match in link_re.finditer(line):
                target = match.group(1).strip()
                if target.startswith(".local/") or "/.local/" in target:
                    problems.append(
                        f"{rel}:{lineno}: docs-no-local-links: markdown link to local-only path {target!r}"
                    )
    return problems


def _iter_cmake_if_expressions(text: str) -> list[tuple[int, str]]:
    """Return (start_lineno, full_expr) for balanced if(...) or elseif(...) expressions (comments stripped)."""
    results: list[tuple[int, str]] = []
    if_start = re.compile(r"\b(?:else)?if\s*\(", re.IGNORECASE)
    depth = 0
    start_line = 0
    buf: list[str] = []
    for lineno, raw_line in enumerate(text.splitlines(), 1):
        line = raw_line.split("#", 1)[0]
        pos = 0
        while pos < len(line):
            if depth == 0:
                m = if_start.search(line, pos)
                if not m:
                    break
                start_line = lineno
                buf = []
                # Start right at the opening '(' of if( / elseif(
                pos = m.end() - 1
            ch = line[pos]
            if ch == "(":
                depth += 1
                buf.append(ch)
            elif ch == ")":
                buf.append(ch)
                depth = max(0, depth - 1)
                if depth == 0:
                    results.append((start_line, "".join(buf)))
                    buf = []
            else:
                buf.append(ch)
            pos += 1
        if depth > 0:
            buf.append("\n")
    if buf:
        results.append((start_line, "".join(buf)))
    return results


def check_tests_cmake_isolation(root: Path) -> list[str]:
    tests_dir = root / "tests"
    if not tests_dir.is_dir():
        return []
    area_targets: dict[str, set[str]] = {}
    cmake_files = sorted(tests_dir.glob("*/CMakeLists.txt"))
    def_re = re.compile(
        r"\b(?:add_executable|add_library|vehicle_sil_add_harness_tests|vehicle_sil_add_j1939_codec)\s*\(\s*([A-Za-z0-9_.-]+)"
    )
    for path in cmake_files:
        stripped_text = "\n".join(
            ln.split("#", 1)[0] for ln in path.read_text(encoding="utf-8", errors="replace").splitlines()
        )
        area_targets[path.parent.name] = set(def_re.findall(stripped_text))
    problems: list[str] = []
    target_re = re.compile(r"\bTARGET\s+([A-Za-z0-9_.-]+)")
    for path in cmake_files:
        area = path.parent.name
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        for lineno, expr in _iter_cmake_if_expressions(text):
            for match in target_re.finditer(expr):
                target = match.group(1)
                for other_area, targets in area_targets.items():
                    if other_area != area and target in targets:
                        problems.append(
                            f"{rel}:{lineno}: tests-cmake-isolation: if(TARGET {target}) depends on "
                            f"target from tests/{other_area}/"
                        )
    return problems


def _is_type_checking_guard(test: ast.expr) -> bool:
    if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
        return True
    return False


def _iter_module_load_imports(stmts: list[ast.stmt]) -> list[ast.Import | ast.ImportFrom]:
    """Collect imports executed at module import time (skipping defs/classes and `if TYPE_CHECKING:`)."""
    found: list[ast.Import | ast.ImportFrom] = []
    for node in stmts:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            found.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        elif isinstance(node, ast.If):
            if not _is_type_checking_guard(node.test):
                found.extend(_iter_module_load_imports(node.body))
            found.extend(_iter_module_load_imports(node.orelse))
        elif isinstance(node, (ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While)):
            found.extend(_iter_module_load_imports(node.body))
            if hasattr(node, "orelse"):
                found.extend(_iter_module_load_imports(node.orelse))
        elif isinstance(node, ast.Try) or (hasattr(ast, "TryStar") and isinstance(node, ast.TryStar)):
            found.extend(_iter_module_load_imports(node.body))
            for handler in node.handlers:
                found.extend(_iter_module_load_imports(handler.body))
            found.extend(_iter_module_load_imports(node.orelse))
            found.extend(_iter_module_load_imports(node.finalbody))
        elif hasattr(ast, "Match") and isinstance(node, ast.Match):
            for case in node.cases:
                found.extend(_iter_module_load_imports(case.body))
    return found


def check_control_stdlib(root: Path) -> list[str]:
    pkg_dir = root / "python" / "vehicle_sil_control"
    if not pkg_dir.is_dir():
        return []
    stdlib_stems = {Path(m).stem for m in CONTROL_STDLIB_MODULES}
    non_stdlib_stems = {p.stem for p in pkg_dir.glob("*.py") if p.stem not in stdlib_stems}
    problems: list[str] = []
    for name in CONTROL_STDLIB_MODULES:
        path = pkg_dir / name
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=rel)
        except SyntaxError as exc:
            problems.append(f"{rel}:{exc.lineno}: control-syntax: {exc.msg}")
            continue
        for node in _iter_module_load_imports(tree.body):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    parts = alias.name.split(".")
                    top = parts[0]
                    if top == "vehicle_sil_control":
                        if len(parts) > 1 and parts[1] not in stdlib_stems:
                            problems.append(
                                f"{rel}:{node.lineno}: control-stdlib: top-level import of non-stdlib submodule {alias.name!r}"
                            )
                    elif top not in sys.stdlib_module_names:
                        problems.append(
                            f"{rel}:{node.lineno}: control-stdlib: top-level non-stdlib import {top!r}"
                        )
            elif isinstance(node, ast.ImportFrom):
                if node.level > 1:
                    problems.append(
                        f"{rel}:{node.lineno}: control-stdlib: unsupported relative import level {node.level}"
                    )
                elif node.level == 1:
                    if node.module:
                        sub = node.module.split(".")[0]
                        if sub not in stdlib_stems:
                            problems.append(
                                f"{rel}:{node.lineno}: control-stdlib: top-level relative import from non-stdlib submodule {node.module!r}"
                            )
                    else:
                        for alias in node.names:
                            if alias.name == "*" or alias.name not in stdlib_stems:
                                problems.append(
                                    f"{rel}:{node.lineno}: control-stdlib: top-level relative import of non-stdlib submodule {alias.name!r}"
                                )
                elif node.module:
                    parts = node.module.split(".")
                    top = parts[0]
                    if top == "vehicle_sil_control":
                        if len(parts) > 1 and parts[1] not in stdlib_stems:
                            problems.append(
                                f"{rel}:{node.lineno}: control-stdlib: top-level import from non-stdlib submodule {node.module!r}"
                            )
                        elif len(parts) == 1:
                            for alias in node.names:
                                if alias.name == "*" or alias.name in non_stdlib_stems:
                                    problems.append(
                                        f"{rel}:{node.lineno}: control-stdlib: top-level import of non-stdlib submodule {alias.name!r}"
                                    )
                    elif top not in sys.stdlib_module_names:
                        problems.append(
                            f"{rel}:{node.lineno}: control-stdlib: top-level non-stdlib import {top!r}"
                        )
    return problems


def _extract_user_skills(root: Path) -> tuple[list[str], list[str]]:
    common_py = root / "scripts" / "_package" / "common.py"
    if not common_py.is_file():
        return [], []
    try:
        tree = ast.parse(common_py.read_text(encoding="utf-8", errors="replace"), filename=str(common_py))
    except SyntaxError as exc:
        return [], [f"scripts/_package/common.py:{exc.lineno}: scripts-syntax: {exc.msg}"]
    for node in tree.body:
        targets = []
        value = None
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            targets = [node.target.id]
            value = node.value
        elif isinstance(node, ast.Assign):
            targets = [t.id for t in node.targets if isinstance(t, ast.Name)]
            value = node.value
        if "USER_SKILLS" in targets and isinstance(value, (ast.Tuple, ast.List)):
            out = []
            for elt in value.elts:
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                    out.append(elt.value)
            return out, []
    return [], []


def check_skill_hygiene(root: Path) -> list[str]:
    problems: list[str] = []
    repo_skills_dir = root / ".agents" / "skills"
    user_skills_dir = root / "skills"
    for label, base_dir in ((".agents/skills", repo_skills_dir), ("skills", user_skills_dir)):
        if not base_dir.is_dir():
            continue
        for entry in sorted(base_dir.iterdir()):
            if not entry.is_dir():
                continue
            skill_md = entry / "SKILL.md"
            rel = f"{label}/{entry.name}/SKILL.md"
            if not skill_md.is_file():
                problems.append(f"{rel}: skill-hygiene: missing SKILL.md")
                continue
            meta, _ = _strip_frontmatter(skill_md.read_text(encoding="utf-8", errors="replace"))
            if meta.get("name") != entry.name:
                problems.append(
                    f"{rel}: skill-hygiene: frontmatter name {meta.get('name')!r} != directory {entry.name!r}"
                )
            if not meta.get("description", "").strip():
                problems.append(f"{rel}: skill-hygiene: missing non-empty frontmatter description")
    user_skills, extract_problems = _extract_user_skills(root)
    problems.extend(extract_problems)
    for name in user_skills:
        skill_dir = user_skills_dir / name
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file():
            problems.append(f"skills/{name}/SKILL.md: user-skill-missing: listed in USER_SKILLS but missing")
        elif skill_dir.is_symlink() or skill_md.is_symlink():
            problems.append(f"skills/{name}: user-skill-symlink: USER_SKILLS must be real files, not symlinks")
        else:
            for item in sorted(skill_dir.rglob("*")):
                if item.is_symlink():
                    rel_item = item.relative_to(root).as_posix()
                    problems.append(f"{rel_item}: user-skill-symlink: USER_SKILLS must not contain symlinks")
        dup = repo_skills_dir / name
        if os.path.lexists(dup):
            problems.append(
                f".agents/skills/{name}: user-skill-in-repo-skills: end-user skill belongs in skills/, not .agents/skills/"
            )
    return problems


def check_agents_budget(root: Path) -> list[str]:
    agents_md = root / "AGENTS.md"
    if not agents_md.is_file():
        return []
    size = agents_md.stat().st_size
    if size > AGENTS_MAX_BYTES:
        return [
            f"AGENTS.md: agents-budget: {size} bytes exceeds {AGENTS_MAX_BYTES}-byte budget "
            "(move enforceable rules to scripts/tests rather than adding prose)"
        ]
    return []


def run_all(root: Path) -> list[str]:
    problems: list[str] = []
    problems.extend(check_agents_budget(root))
    problems.extend(check_challenger_sync(root))
    problems.extend(check_claude_pointer(root))
    problems.extend(check_scripts_stdlib(root))
    problems.extend(check_docs_no_local_links(root))
    problems.extend(check_tests_cmake_isolation(root))
    problems.extend(check_control_stdlib(root))
    problems.extend(check_skill_hygiene(root))
    return problems


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(
        prog="scripts/check-repo-rules.py",
        description="Check mechanical repository rules (AGENTS.md size budget, challenger sync, CLAUDE.md pointer, "
        "scripts/ stdlib-only, no .local/ links in docs/, tests/ CMake isolation, stdlib-only control SDK, "
        "and skill frontmatter/placement hygiene).",
        epilog="exit codes: 0 ok, 1 problem found, 2 usage error",
    )
    parser.add_argument("--root", type=Path, default=ROOT, help="repository root to check (default: this repo)")
    args = parser.parse_args()
    root = args.root.resolve()
    if not root.is_dir():
        print(f"check-repo-rules: error: root does not exist: {root}", file=sys.stderr)
        return 2
    problems = run_all(root)
    for line in problems:
        print(line)
    if problems:
        print(f"check-repo-rules: {len(problems)} problem{'s' if len(problems) != 1 else ''}")
        return 1
    print("check-repo-rules: ok (8 checks)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
