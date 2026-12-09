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
  9. ctest-raw-timeout: set_tests_properties(... TIMEOUT <num>) in
     tests/**/CMakeLists.txt uses _vehicle_sil_scaled_ctest_timeout(...) instead
     of a raw numeric literal (allows <= 60 on pure unit tests or opt-out
     comment '# check-repo-rules: allow-raw-timeout').
 10. e2e-wait-for-timeout: gui/web/e2e/** does not call waitForTimeout(...)
     outside comments/strings (unless opted out with
     '// check-repo-rules: allow-wait-for-timeout: <reason>').
 11. test-home-without-userprofile: tests/**/*.py and gui/server/tests/**/*.py
     do not override 'HOME' in an env dict/setenv without also referencing
     'USERPROFILE' in the same scope (Windows Path.home() reads USERPROFILE).
 12. test-min-scaled-cap: tests/**/*.py and gui/server/tests/**/*.py do not
     cap scaled(...)/scaled_timeout(...) inside min(scaled(...), cap).
 13. py-duplicate-def: tracked Python files (excluding external/) do not
     redefine sibling functions/methods with the same name in the same
     statement list (ignoring @overload, .setter, and .deleter).

Each problem is one line, "<path>: <code>: <message>". Exit codes: 0 ok,
1 problem found, 2 usage error. Requires Python 3.11+ (standard library only).
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import subprocess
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
    "_timeline_diff.py",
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


def _prev_nonempty_line(lines: list[str], lineno: int) -> str:
    """Return the nearest non-empty line strictly before 1-based `lineno`, or ''."""
    for idx in range(lineno - 2, -1, -1):
        stripped = lines[idx].strip()
        if stripped:
            return stripped
    return ""


def _iter_cmake_command_calls(text: str, command_name: str) -> list[tuple[int, int, str, str]]:
    """Return (start_lineno, end_lineno, raw_call, comment_stripped_call) for CMake command calls."""
    results: list[tuple[int, int, str, str]] = []
    cmd_re = re.compile(rf"\b{re.escape(command_name)}\s*\(", re.IGNORECASE)
    n = len(text)
    pos = 0
    lineno = 1
    while pos < n:
        if text[pos] == "#":
            nl = text.find("\n", pos)
            if nl == -1:
                break
            pos = nl + 1
            lineno += 1
            continue
        if text[pos] == '"':
            pos += 1
            while pos < n:
                ch = text[pos]
                if ch == "\\" and pos + 1 < n:
                    if text[pos + 1] == "\n":
                        lineno += 1
                    pos += 2
                    continue
                if ch == "\n":
                    lineno += 1
                pos += 1
                if ch == '"':
                    break
            continue
        m = cmd_re.match(text, pos)
        if m:
            start_pos = m.start()
            start_line = lineno
            cur = m.end()
            cur_line = lineno + text[pos : m.end()].count("\n")
            depth = 1
            clean_buf: list[str] = [text[start_pos : m.end()]]
            in_quote = False
            while cur < n and depth > 0:
                ch = text[cur]
                if in_quote:
                    clean_buf.append(ch)
                    if ch == "\\" and cur + 1 < n:
                        cur += 1
                        clean_buf.append(text[cur])
                        if text[cur] == "\n":
                            cur_line += 1
                    elif ch == "\n":
                        cur_line += 1
                    elif ch == '"':
                        in_quote = False
                    cur += 1
                    continue
                if ch == "#":
                    while cur < n and text[cur] != "\n":
                        clean_buf.append(" ")
                        cur += 1
                    continue
                if ch == '"':
                    in_quote = True
                    clean_buf.append(ch)
                    cur += 1
                    continue
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                elif ch == "\n":
                    cur_line += 1
                clean_buf.append(ch)
                cur += 1
            end_line = cur_line
            raw_call = text[start_pos:cur]
            clean_call = "".join(clean_buf)
            results.append((start_line, end_line, raw_call, clean_call))
            pos = cur
            lineno = cur_line
            continue
        if text[pos] == "\n":
            lineno += 1
        pos += 1
    return results


def _tokenize_cmake_args(clean_call: str, start_line: int) -> list[tuple[str, bool, int]]:
    """Tokenize arguments inside a comment-stripped CMake command call into (value, was_quoted, lineno)."""
    open_paren = clean_call.find("(")
    if open_paren == -1:
        return []
    pos = open_paren + 1
    end = len(clean_call) - 1 if clean_call.endswith(")") else len(clean_call)
    lineno = start_line + clean_call[:pos].count("\n")
    tokens: list[tuple[str, bool, int]] = []
    while pos < end:
        ch = clean_call[pos]
        if ch.isspace():
            if ch == "\n":
                lineno += 1
            pos += 1
            continue
        if ch == '"':
            tok_line = lineno
            pos += 1
            buf: list[str] = []
            while pos < end:
                c = clean_call[pos]
                if c == "\\" and pos + 1 < end:
                    nxt = clean_call[pos + 1]
                    if nxt == "\n":
                        lineno += 1
                    buf.append(nxt)
                    pos += 2
                    continue
                if c == "\n":
                    lineno += 1
                    buf.append(c)
                    pos += 1
                    continue
                if c == '"':
                    pos += 1
                    break
                buf.append(c)
                pos += 1
            tokens.append(("".join(buf), True, tok_line))
            continue
        tok_line = lineno
        buf = []
        while pos < end and not clean_call[pos].isspace():
            c = clean_call[pos]
            if c == "\\" and pos + 1 < end:
                nxt = clean_call[pos + 1]
                if nxt == "\n":
                    lineno += 1
                buf.append(nxt)
                pos += 2
                continue
            buf.append(c)
            pos += 1
        tokens.append(("".join(buf), False, tok_line))
    return tokens


def check_ctest_raw_timeout(root: Path) -> list[str]:
    tests_dir = root / "tests"
    if not tests_dir.is_dir():
        return []
    problems: list[str] = []
    num_re = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")
    for path in sorted(tests_dir.rglob("CMakeLists.txt")):
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        for start_line, end_line, _raw_call, clean_call in _iter_cmake_command_calls(
            text, "set_tests_properties"
        ):
            tokens = _tokenize_cmake_args(clean_call, start_line)
            props_idx = next(
                (idx for idx, (tok, was_quoted, _) in enumerate(tokens) if not was_quoted and tok == "PROPERTIES"),
                None,
            )
            if props_idx is None:
                continue
            labels: set[str] = set()
            raw_timeouts: list[tuple[str, int]] = []
            for idx in range(props_idx + 1, len(tokens)):
                tok, was_quoted, _tok_line = tokens[idx]
                if was_quoted or idx + 1 >= len(tokens):
                    continue
                if tok == "LABELS":
                    labels.update(lbl.strip() for lbl in tokens[idx + 1][0].split(";") if lbl.strip())
                elif tok == "TIMEOUT":
                    val_str, _val_quoted, val_line = tokens[idx + 1]
                    if num_re.match(val_str):
                        raw_timeouts.append((val_str, val_line))
            if not raw_timeouts:
                continue
            allow = "check-repo-rules: allow-raw-timeout" in _prev_nonempty_line(lines, start_line) or any(
                "check-repo-rules: allow-raw-timeout" in lines[idx]
                for idx in range(start_line - 1, min(end_line, len(lines)))
            )
            if allow:
                continue
            has_unit = "unit" in labels and not (labels & {"integration", "examples", "benchmark"})
            for val_str, timeout_line in raw_timeouts:
                if not (has_unit and float(val_str) <= 60.0):
                    problems.append(
                        f"{rel}:{timeout_line}: ctest-raw-timeout: set_tests_properties uses raw numeric TIMEOUT "
                        f"{val_str}; use _vehicle_sil_scaled_ctest_timeout(...) "
                        "(or '# check-repo-rules: allow-raw-timeout' for intentional hard caps)"
                    )
    return problems


_JS_REGEX_PREV_TOKENS = frozenset(
    {
        "",
        "(",
        "[",
        "{",
        ",",
        ";",
        ":",
        "=",
        "!",
        "?",
        "&",
        "|",
        "^",
        "~",
        "+",
        "-",
        "*",
        "%",
        "<",
        ">",
        "=>",
        "return",
        "case",
        "throw",
        "typeof",
        "void",
        "delete",
        "in",
        "instanceof",
        "new",
        "of",
        "await",
        "yield",
        "else",
        "do",
    }
)


def _strip_js_comments_and_strings(text: str) -> str:
    """Replace JS/TS comments, strings, regex literals, and template text with spaces, keeping newlines and ${...}."""
    out: list[str] = []
    n = len(text)
    i = 0
    # Stack of brace nesting depths for active template literal ${...} expressions.
    tmpl_depths: list[int] = []
    in_template = False
    prev_token = ""

    while i < n:
        ch = text[i]
        if in_template:
            if ch == "\\" and i + 1 < n:
                nxt = text[i + 1]
                out.append(" ")
                out.append("\n" if nxt == "\n" else " ")
                i += 2
                continue
            if ch == "$" and i + 1 < n and text[i + 1] == "{":
                out.extend((" ", " "))
                tmpl_depths.append(1)
                in_template = False
                prev_token = "{"
                i += 2
                continue
            if ch == "`":
                out.append(" ")
                in_template = False
                prev_token = "STR"
                i += 1
                continue
            out.append("\n" if ch == "\n" else " ")
            i += 1
            continue

        # Normal JS/TS code (including inside template ${...} expressions)
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            out.extend((" ", " "))
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out.extend((" ", " "))
                    i += 2
                    break
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        if ch == "/" and prev_token in _JS_REGEX_PREV_TOKENS:
            out.append(" ")
            i += 1
            in_char_class = False
            while i < n:
                c = text[i]
                if c == "\n":
                    out.append("\n")
                    i += 1
                    break
                if c == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    out.append(" ")
                    out.append("\n" if nxt == "\n" else " ")
                    i += 2
                    continue
                if c == "[":
                    in_char_class = True
                elif c == "]" and in_char_class:
                    in_char_class = False
                elif c == "/" and not in_char_class:
                    out.append(" ")
                    i += 1
                    while i < n and text[i].isalpha():
                        out.append(" ")
                        i += 1
                    break
                out.append(" ")
                i += 1
            prev_token = "REGEX"
            continue
        if ch in ("'", '"'):
            quote = ch
            out.append(" ")
            i += 1
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    out.append(" ")
                    out.append("\n" if nxt == "\n" else " ")
                    i += 2
                    continue
                if c == "\n":
                    out.append("\n")
                    i += 1
                    break
                out.append(" ")
                i += 1
                if c == quote:
                    break
            prev_token = "STR"
            continue
        if ch == "`":
            out.append(" ")
            in_template = True
            i += 1
            continue
        if tmpl_depths:
            if ch == "{":
                tmpl_depths[-1] += 1
            elif ch == "}":
                tmpl_depths[-1] -= 1
                if tmpl_depths[-1] == 0:
                    tmpl_depths.pop()
                    out.append(" ")
                    in_template = True
                    i += 1
                    continue
        if ch.isalpha() or ch in ("_", "$"):
            start_ident = i
            i += 1
            while i < n and (text[i].isalnum() or text[i] in ("_", "$")):
                i += 1
            ident = text[start_ident:i]
            out.append(ident)
            prev_token = ident
            continue
        if ch.isdigit():
            start_num = i
            i += 1
            while i < n and (text[i].isalnum() or text[i] in (".", "_")):
                i += 1
            out.append(text[start_num:i])
            prev_token = "NUM"
            continue
        two = text[i : i + 2]
        if two in ("=>", "++", "--"):
            out.append(two)
            prev_token = two
            i += 2
            continue
        out.append(ch)
        if not ch.isspace():
            prev_token = ch
        i += 1
    return "".join(out)


def check_e2e_wait_for_timeout(root: Path) -> list[str]:
    e2e_dir = root / "gui" / "web" / "e2e"
    if not e2e_dir.is_dir():
        return []
    exts = {".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"}
    wait_re = re.compile(r"\bwaitForTimeout\s*(?:\?\.\s*)?\(")
    problems: list[str] = []
    for path in sorted(e2e_dir.rglob("*")):
        if not path.is_file() or path.suffix not in exts or "node_modules" in path.parts:
            continue
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        stripped = _strip_js_comments_and_strings(text)
        for m in wait_re.finditer(stripped):
            lineno = stripped[: m.start()].count("\n") + 1
            cur_line = lines[lineno - 1] if lineno - 1 < len(lines) else ""
            if (
                "check-repo-rules: allow-wait-for-timeout" in cur_line
                or "check-repo-rules: allow-wait-for-timeout" in _prev_nonempty_line(lines, lineno)
            ):
                continue
            problems.append(
                f"{rel}:{lineno}: e2e-wait-for-timeout: avoid waitForTimeout(); wait for a condition/locator instead "
                "(or add '// check-repo-rules: allow-wait-for-timeout: <reason>' for deliberate dwell/screenshot settle)"
            )
    return problems


def _iter_test_python_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for base in (root / "tests", root / "gui" / "server" / "tests"):
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*.py")):
            if "__pycache__" not in path.parts:
                files.append(path)
    return files


def _iter_scope_nodes(stmts: list[ast.stmt]) -> list[ast.AST]:
    """Collect AST nodes belonging directly to a scope (without descending into nested def/class bodies)."""
    nodes: list[ast.AST] = []
    stack: list[ast.AST] = list(stmts)
    while stack:
        node = stack.pop()
        nodes.append(node)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            # Do not descend into nested scope bodies; defaults/decorators stay in enclosing scope.
            for dec in node.decorator_list:
                stack.append(dec)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for d in node.args.defaults:
                    stack.append(d)
                for kd in node.args.kw_defaults:
                    if kd is not None:
                        stack.append(kd)
            continue
        stack.extend(ast.iter_child_nodes(node))
    return nodes


def _target_has_home_subscript(target: ast.expr) -> bool:
    if isinstance(target, ast.Subscript):
        return isinstance(target.slice, ast.Constant) and target.slice.value == "HOME"
    if isinstance(target, (ast.Tuple, ast.List)):
        return any(_target_has_home_subscript(elt) for elt in target.elts)
    return False


def _is_home_override_call(node: ast.Call) -> bool:
    func = node.func
    if isinstance(func, ast.Attribute) and func.attr == "setenv":
        if node.args and isinstance(node.args[0], ast.Constant) and node.args[0].value == "HOME":
            return True
    if (
        (isinstance(func, ast.Attribute) and func.attr in {"update", "dict"})
        or (isinstance(func, ast.Name) and func.id == "dict")
    ):
        if any(kw.arg == "HOME" for kw in node.keywords):
            return True
    return False


def _scope_home_override_lines(scope_nodes: list[ast.AST]) -> list[int]:
    lines: list[int] = []
    has_userprofile = any(
        (isinstance(n, ast.Constant) and n.value == "USERPROFILE")
        or (isinstance(n, ast.keyword) and n.arg == "USERPROFILE")
        for n in scope_nodes
    )
    if has_userprofile:
        return lines
    for node in scope_nodes:
        if isinstance(node, ast.Dict):
            for key in node.keys:
                if isinstance(key, ast.Constant) and key.value == "HOME":
                    lines.append(key.lineno)
        elif isinstance(node, ast.Assign):
            if any(_target_has_home_subscript(t) for t in node.targets):
                lines.append(node.lineno)
        elif isinstance(node, ast.AnnAssign):
            if _target_has_home_subscript(node.target):
                lines.append(node.lineno)
        elif isinstance(node, ast.Call) and _is_home_override_call(node):
            lines.append(node.lineno)
    return sorted(set(lines))


def check_test_home_without_userprofile(root: Path) -> list[str]:
    problems: list[str] = []
    for path in _iter_test_python_files(root):
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        try:
            tree = ast.parse(text, filename=rel)
        except SyntaxError as exc:
            problems.append(f"{rel}:{exc.lineno}: test-syntax: {exc.msg}")
            continue
        src_lines = text.splitlines()
        scopes: list[list[ast.stmt]] = [tree.body]
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                scopes.append(node.body)
        bad_lines: list[int] = []
        for body in scopes:
            bad_lines.extend(_scope_home_override_lines(_iter_scope_nodes(body)))
        for lineno in sorted(set(bad_lines)):
            cur = src_lines[lineno - 1] if lineno - 1 < len(src_lines) else ""
            if (
                "check-repo-rules: allow-home-only" in cur
                or "check-repo-rules: allow-home-only" in _prev_nonempty_line(src_lines, lineno)
            ):
                continue
            problems.append(
                f"{rel}:{lineno}: test-home-without-userprofile: overriding 'HOME' without 'USERPROFILE' "
                "in the same scope breaks Windows (Path.home() reads USERPROFILE)"
            )
    return problems


def _contains_scaled_call(expr: ast.expr) -> bool:
    scaled_names = {"scaled", "scaled_timeout"}
    for node in ast.walk(expr):
        if isinstance(node, ast.Call):
            fn = node.func
            if (isinstance(fn, ast.Name) and fn.id in scaled_names) or (
                isinstance(fn, ast.Attribute) and fn.attr in scaled_names
            ):
                return True
    return False


def check_test_min_scaled_cap(root: Path) -> list[str]:
    problems: list[str] = []
    for path in _iter_test_python_files(root):
        rel = path.relative_to(root).as_posix()
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=rel)
        except SyntaxError:
            # Syntax errors are already reported by check_test_home_without_userprofile.
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "min":
                if len(node.args) >= 2:
                    has_scaled = [_contains_scaled_call(arg) for arg in node.args]
                    if any(has_scaled) and not all(has_scaled):
                        problems.append(
                            f"{rel}:{node.lineno}: test-min-scaled-cap: min(scaled(...), cap) caps a "
                            "scaled timeout and defeats VEHICLE_SIL_TEST_TIMEOUT_SCALE"
                        )
    return problems


_SKIP_PY_PARTS = frozenset({".git", "external", "build", ".venv", "__pycache__", "node_modules", ".local"})


def _iter_repo_python_files(root: Path) -> list[Path]:
    if (root / ".git").exists():
        proc = subprocess.run(
            ["git", "-c", "core.quotePath=false", "ls-files", "-z", "--", "*.py"],
            cwd=root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if proc.returncode == 0:
            files: list[Path] = []
            for rel in sorted(proc.stdout.split("\0")):
                if not rel or rel.startswith("external/"):
                    continue
                candidate = root / rel
                if candidate.is_file():
                    files.append(candidate)
            return files
    return [
        path
        for path in sorted(root.rglob("*.py"))
        if not (_SKIP_PY_PARTS & set(path.relative_to(root).parts)) and path.is_file()
    ]


def _is_exempt_duplicate_def(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for dec in node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id == "overload":
            return True
        if isinstance(dec, ast.Attribute) and dec.attr in ("overload", "setter", "deleter"):
            return True
    return False


def _collect_duplicate_defs_in_stmts(
    stmts: list[ast.stmt],
    rel: str,
    problems: list[str],
) -> None:
    seen: dict[str, int] = {}
    for stmt in stmts:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and not _is_exempt_duplicate_def(stmt):
            first_lineno = seen.get(stmt.name)
            if first_lineno is not None:
                problems.append(
                    f"{rel}: py-duplicate-def: duplicate function/method '{stmt.name}' "
                    f"at line {stmt.lineno} (first defined at line {first_lineno})"
                )
            else:
                seen[stmt.name] = stmt.lineno
    for stmt in stmts:
        for _field, value in ast.iter_fields(stmt):
            if isinstance(value, list) and value:
                if all(isinstance(item, ast.stmt) for item in value):
                    _collect_duplicate_defs_in_stmts(value, rel, problems)
                else:
                    for item in value:
                        if isinstance(item, ast.AST):
                            for _sub_field, sub_val in ast.iter_fields(item):
                                if (
                                    isinstance(sub_val, list)
                                    and sub_val
                                    and all(isinstance(sub_item, ast.stmt) for sub_item in sub_val)
                                ):
                                    _collect_duplicate_defs_in_stmts(sub_val, rel, problems)


def check_py_duplicate_defs(root: Path) -> list[str]:
    problems: list[str] = []
    for path in _iter_repo_python_files(root):
        rel = path.relative_to(root).as_posix()
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=rel)
        except SyntaxError as exc:
            problems.append(f"{rel}:{exc.lineno}: py-syntax: {exc.msg}")
            continue
        _collect_duplicate_defs_in_stmts(tree.body, rel, problems)
    return problems


CHECKS = (
    check_agents_budget,
    check_challenger_sync,
    check_claude_pointer,
    check_scripts_stdlib,
    check_docs_no_local_links,
    check_tests_cmake_isolation,
    check_control_stdlib,
    check_skill_hygiene,
    check_ctest_raw_timeout,
    check_e2e_wait_for_timeout,
    check_test_home_without_userprofile,
    check_test_min_scaled_cap,
    check_py_duplicate_defs,
)


def run_all(root: Path) -> list[str]:
    problems: list[str] = []
    for check in CHECKS:
        problems.extend(check(root))
    return problems


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(
        prog="scripts/check-repo-rules.py",
        description="Check mechanical repository rules (AGENTS.md size budget, challenger sync, CLAUDE.md pointer, "
        "scripts/ stdlib-only, no .local/ links in docs/, tests/ CMake isolation, stdlib-only control SDK, "
        "skill frontmatter/placement hygiene, CTest raw TIMEOUT, E2E waitForTimeout, test HOME without USERPROFILE, "
        "min(scaled(...), cap), and duplicate sibling Python defs).",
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
    print(f"check-repo-rules: ok ({len(CHECKS)} checks)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
