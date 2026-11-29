# SPDX-License-Identifier: MIT
"""Version extraction, consistency checks, uv.lock synchronization, and `version` subcommand."""

from __future__ import annotations

import argparse
import re
import sys
import tomllib
from datetime import date
from pathlib import Path

from . import ModuleContext, default_runtime
from .common import Step, StepFailed, Usage

# The pre-release part of a version: SemVer's form, which PEP 440 also takes in pyproject.toml (rc.1 is rc1 there).
PRERELEASE = r"(?:rc|beta|alpha)\.(?:0|[1-9][0-9]*)"  # SemVer: no leading zero in a number
# A version as the template's README names it, with its pre-release part; not the 0.2.0 inside 0.2.0-rc.1.
VERSION_IN_TEXT = re.compile(rf"(?<![\d.])\d+\.\d+\.\d+(?:-{PRERELEASE})?(?!\d|\.\d|-{PRERELEASE})")

WORKSPACE_LOCK_PACKAGES = ("vehicle-sil-gui", "vehicle-sil-control")
_LOCK_TABLE_HEADER_RE = re.compile(r"^\s*\[\[?\s*[A-Za-z0-9_.-]+\s*\]\]?\s*(?:#.*)?$")
_LOCK_PACKAGE_HEADER_RE = re.compile(r"^\s*\[\[package\]\]\s*(?:#.*)?$")
_LOCK_NAME_RE = re.compile(r'^(\s*name\s*=\s*)"([^"]*)"(\s*(?:#.*)?)$')
_LOCK_VERSION_RE = re.compile(r'^(\s*version\s*=\s*)"([^"]*)"(\s*(?:#.*)?)$')


def project_version(*, ctx: ModuleContext | None = None) -> str:
    """The full version: project(vehicle_sil VERSION x.y.z) and VEHICLE_SIL_VERSION_PRERELEASE of CMakeLists.txt."""
    rt = ctx or default_runtime()
    text = (rt.ROOT / "CMakeLists.txt").read_text(encoding="utf-8")
    m = re.search(r"project\(\s*vehicle_sil\s+VERSION\s+(\d+\.\d+\.\d+)", text)
    if not m:
        raise Usage("CMakeLists.txt has no project(vehicle_sil VERSION x.y.z): the version comes from there")
    pre = re.search(r'(?m)^set\(VEHICLE_SIL_VERSION_PRERELEASE "([^"]*)"\)', text)
    if not pre:
        raise Usage('CMakeLists.txt has no set(VEHICLE_SIL_VERSION_PRERELEASE "..."): write it after project(), '
                    'with "" for a release')
    if pre.group(1) == "":
        return m.group(1)
    if not re.fullmatch(PRERELEASE, pre.group(1)):
        raise Usage(f'CMakeLists.txt: VEHICLE_SIL_VERSION_PRERELEASE is "{pre.group(1)}": write rc.<n>, beta.<n> or '
                    'alpha.<n> (the form that both SemVer and PEP 440 take), or "" for a release')
    return f"{m.group(1)}-{pre.group(1)}"


def text_versions(text: str, *, ctx: ModuleContext | None = None) -> set[str]:
    """The versions that a text names (x.y.z, with a pre-release part when it has one)."""
    _ = ctx
    return set(VERSION_IN_TEXT.findall(text))


def pep440_version(version: str, *, ctx: ModuleContext | None = None) -> str:
    """Convert a SemVer version (x.y.z or x.y.z-(rc|beta|alpha).<n>) to PEP 440 for uv.lock."""
    _ = ctx
    m = re.fullmatch(r"(\d+\.\d+\.\d+)(?:-(rc|beta|alpha)\.(0|[1-9][0-9]*))?", version)
    if not m:
        raise ValueError(f"unsupported version format for PEP 440 conversion: {version!r}")
    if not m.group(2):
        return m.group(1)
    short = {"rc": "rc", "beta": "b", "alpha": "a"}[m.group(2)]
    return f"{m.group(1)}{short}{m.group(3)}"


def uv_lock_problems(version: str, *, ctx: ModuleContext | None = None) -> list[str]:
    """Check uv.lock workspace package versions when uv.lock exists (stdlib tomllib only, no uv invocation)."""
    rt = ctx or default_runtime()
    lock_path = rt.ROOT / "uv.lock"
    if not lock_path.is_file():
        return []
    want = rt.pep440_version(version)
    try:
        data = tomllib.loads(lock_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as e:
        return [f"uv.lock could not be parsed: {e}"]
    raw_packages = data.get("package", [])
    if not isinstance(raw_packages, list):
        return ["uv.lock has non-list 'package' section"]
    packages = {
        pkg.get("name"): pkg.get("version")
        for pkg in raw_packages
        if isinstance(pkg, dict) and isinstance(pkg.get("name"), str)
    }
    problems = []
    for name in WORKSPACE_LOCK_PACKAGES:
        got = packages.get(name)
        if got is None:
            problems.append(f"uv.lock has no package {name!r} (expected {want})")
        elif got != want:
            problems.append(
                f"uv.lock says {name}=={got}, CMakeLists.txt says {version}: "
                f"run `scripts/package.py version --sync` (or `uv lock`) (expected {want})"
            )
    return problems


def _sync_uv_lock_text(text: str, version: str, *, ctx: ModuleContext | None = None) -> tuple[str, list[str]]:
    """Update only WORKSPACE_LOCK_PACKAGES version lines in uv.lock, preserving formatting and pins."""
    rt = ctx or default_runtime()
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError as e:
        return text, [f"uv.lock could not be parsed: {e}"]
    raw_packages = data.get("package", [])
    if not isinstance(raw_packages, list):
        return text, ["uv.lock has non-list 'package' section"]

    parsed_counts = {
        pkg: sum(1 for entry in raw_packages if isinstance(entry, dict) and entry.get("name") == pkg)
        for pkg in WORKSPACE_LOCK_PACKAGES
    }

    lines = text.splitlines(keepends=True)
    found: dict[str, list[list[tuple[int, str, str, str]]]] = {pkg: [] for pkg in WORKSPACE_LOCK_PACKAGES}
    errors: list[str] = []

    in_package = False
    pkg_name: str | None = None
    ver_lines: list[tuple[int, str, str, str]] = []

    def finalize_block() -> None:
        if in_package and pkg_name in WORKSPACE_LOCK_PACKAGES:
            found[pkg_name].append(list(ver_lines))

    for idx, raw_line in enumerate(lines):
        line_no_eol = raw_line.rstrip("\r\n")
        eol = raw_line[len(line_no_eol):]
        if _LOCK_PACKAGE_HEADER_RE.match(line_no_eol):
            finalize_block()
            in_package = True
            pkg_name = None
            ver_lines = []
            continue
        if _LOCK_TABLE_HEADER_RE.match(line_no_eol):
            finalize_block()
            in_package = False
            pkg_name = None
            ver_lines = []
            continue
        if not in_package:
            continue
        name_m = _LOCK_NAME_RE.match(line_no_eol)
        if name_m:
            if pkg_name is not None:
                errors.append("uv.lock: duplicate name in [[package]] block")
            else:
                pkg_name = name_m.group(2)
            continue
        ver_m = _LOCK_VERSION_RE.match(line_no_eol)
        if ver_m:
            ver_lines.append((idx, ver_m.group(1), ver_m.group(3), eol))

    finalize_block()

    for pkg in WORKSPACE_LOCK_PACKAGES:
        block_count = len(found[pkg])
        if parsed_counts[pkg] != 1 or block_count != 1:
            reported = block_count if block_count != 1 else parsed_counts[pkg]
            errors.append(f"uv.lock: expected 1 package entry for {pkg!r}, found {reported}")
            continue
        if len(found[pkg][0]) != 1:
            errors.append(f"uv.lock: expected 1 version line for {pkg!r}, found {len(found[pkg][0])}")

    if errors:
        return text, errors

    want = rt.pep440_version(version)
    for pkg in WORKSPACE_LOCK_PACKAGES:
        idx, prefix, suffix, eol = found[pkg][0][0]
        lines[idx] = f'{prefix}"{want}"{suffix}{eol}'

    new_text = "".join(lines)
    try:
        tomllib.loads(new_text)
    except tomllib.TOMLDecodeError as e:
        return text, [f"uv.lock update produced invalid TOML: {e}"]
    return new_text, []


def changelog_problems(text: str, version: str, release: bool = False, *, ctx: ModuleContext | None = None) -> list[str]:
    """What is wrong with the heading of `version` in CHANGELOG.md (Keep a Changelog: "## [0.1.0] - 2026-01-31", or
    "## [0.1.0] - Unreleased" before the release). `release`: the tag is being made, so the heading needs the date."""
    _ = ctx
    v = re.escape(version)
    want = f"\"## [{version}] - Unreleased\" (\"## [{version}] - YYYY-MM-DD\" in the tagged commit)"
    m = re.search(rf"(?m)^## \[{v}\] - (Unreleased|\d{{4}}-\d{{2}}-\d{{2}})[ \t]*$", text)
    if m is None:
        old = re.search(rf"(?m)^##[ \t]+\[?v?{v}(?![\d.]|-\w).*$", text)  # not 0.2.0-rc.1 for 0.2.0
        if old:
            return [f"CHANGELOG.md has the heading \"{old.group(0).strip()}\", which is not in the form of Keep a "
                    f"Changelog: write it as {want}"]
        return [f"CHANGELOG.md has no heading {want}: add the changes of {version} under it"]
    if m.group(1) == "Unreleased":
        if release:
            return [f"CHANGELOG.md says \"## [{version}] - Unreleased\": write the release date in its place "
                    f"(\"## [{version}] - YYYY-MM-DD\") in the commit that is tagged v{version}"]
        return []
    try:
        date.fromisoformat(m.group(1))
    except ValueError:
        return [f"CHANGELOG.md: the date in \"{m.group(0).strip()}\" is not a date: write it as YYYY-MM-DD"]
    return []


def version_problems(version: str, release: bool = False, *, ctx: ModuleContext | None = None) -> list[str]:
    """Where the version disagrees with CMakeLists.txt, and what to change. `release`: for the tag being made."""
    rt = ctx or default_runtime()
    checks = [
        ("gui/server/pyproject.toml", r'(?m)^version = "([^"]*)"', "{}"),
        ("python/pyproject.toml", r'(?m)^version = "([^"]*)"', "{}"),
        ("python/vehicle_sil_control/__init__.py", r'(?m)^__version__ = "([^"]*)"', "{}"),
        ("template/get_tools.py", r'(?m)^VERSION = "([^"]*)"', "{}"),
        ("gui/server/src/vehicle_sil_gui/__init__.py", r'(?m)^__version__ = "([^"]*)"', "{}"),
        ("template/CMakeLists.txt", r"GIT_TAG\s+(\S+)", "v{}"),
        ("examples/fetchcontent_consumer/CMakeLists.txt", r'set\(VEHICLE_SIL_GIT_TAG\s+"([^"]*)"', "v{}"),
    ]
    problems = []
    for name, pattern, form in checks:
        path = rt.ROOT / name
        m = re.search(pattern, path.read_text(encoding="utf-8")) if path.is_file() else None
        want = form.format(version)
        if not m:
            problems.append(f"{name}: no version found (expected {want})")
        elif m.group(1) != want:
            problems.append(f"{name} says {m.group(1)}, CMakeLists.txt says {version}: make it {want}")
    for readme in sorted((rt.ROOT / "template").glob("README*.md")):  # English and Japanese
        others = sorted(rt.text_versions(readme.read_text(encoding="utf-8")) - {version})
        if others:
            problems.append(f"template/{readme.name} names version {', '.join(others)}, CMakeLists.txt says {version}: "
                            f"make it {version}")
    problems += rt.uv_lock_problems(version)
    changelog = rt.ROOT / "CHANGELOG.md"
    text = changelog.read_text(encoding="utf-8") if changelog.is_file() else ""
    problems += rt.changelog_problems(text, version, release)
    return problems


def sync_versions(version: str, dry_run: bool = False, *, ctx: ModuleContext | None = None) -> int:
    """Sync derived version files and uv.lock from CMakeLists.txt; never modifies CHANGELOG.md."""
    rt = ctx or default_runtime()
    targets = [
        ("gui/server/pyproject.toml", r'(?m)^(version = )"[^"]*"', '"{}"'),
        ("python/pyproject.toml", r'(?m)^(version = )"[^"]*"', '"{}"'),
        ("python/vehicle_sil_control/__init__.py", r'(?m)^(__version__ = )"[^"]*"', '"{}"'),
        ("gui/server/src/vehicle_sil_gui/__init__.py", r'(?m)^(__version__ = )"[^"]*"', '"{}"'),
        ("template/get_tools.py", r'(?m)^(VERSION = )"[^"]*"', '"{}"'),
        ("template/CMakeLists.txt", r"(GIT_TAG\s+)\S+", "v{}"),
        ("examples/fetchcontent_consumer/CMakeLists.txt", r'(set\(VEHICLE_SIL_GIT_TAG\s+)"[^"]*"', '"v{}"'),
    ]
    updates: list[tuple[str, str]] = []
    errors: list[str] = []
    for rel, pattern, form in targets:
        path = rt.ROOT / rel
        if not path.is_file():
            errors.append(f"{rel}: file not found")
            continue
        text = path.read_text(encoding="utf-8")
        want_value = form.format(version)
        new_text, count = re.subn(pattern, lambda m, v=want_value: m.group(1) + v, text)
        if count != 1:
            errors.append(f"{rel}: expected 1 version match, found {count}")
            continue
        if new_text != text:
            updates.append((rel, new_text))

    readmes = sorted((rt.ROOT / "template").glob("README*.md"))
    if not readmes:
        errors.append("template/README*.md: no README files found")
    for readme in readmes:
        rel = f"template/{readme.name}"
        text = readme.read_text(encoding="utf-8")
        if not rt.text_versions(text):
            errors.append(f"{rel}: no version found")
            continue
        new_text = VERSION_IN_TEXT.sub(lambda _: version, text)
        if new_text != text:
            updates.append((rel, new_text))

    lock_path = rt.ROOT / "uv.lock"
    lock_raw = b""
    lock_changed = False
    new_lock_bytes: bytes | None = None
    if lock_path.is_file():
        try:
            lock_raw = lock_path.read_bytes()
            lock_text = lock_raw.decode("utf-8")
        except (OSError, UnicodeDecodeError) as e:
            errors.append(f"uv.lock could not be parsed: {e}")
        else:
            updated_lock_text, lock_errors = rt._sync_uv_lock_text(lock_text, version)
            if lock_errors:
                errors.extend(lock_errors)
            elif updated_lock_text != lock_text:
                lock_changed = True
                new_lock_bytes = updated_lock_text.encode("utf-8")

    if errors:
        for e in errors:
            print(f"error: {e}", file=sys.stderr)
        return 1

    pyproject_changed = any(
        rel in ("gui/server/pyproject.toml", "python/pyproject.toml") for rel, _ in updates
    )
    need_uv_check = lock_path.is_file() and (lock_changed or pyproject_changed)

    if dry_run:
        print(version)
        if not updates and not lock_changed and not need_uv_check:
            print("already in sync")
        else:
            for rel, _ in updates:
                print(f"would update {rel}")
            if lock_changed:
                print("would update uv.lock (and verify via uv lock --check --offline)")
            elif need_uv_check:
                print("would verify uv.lock (via uv lock --check --offline)")
    else:
        uv: str | None = None
        if need_uv_check:
            uv = rt.shutil.which("uv")
            if not uv:
                raise Usage("uv not found: install uv to verify uv.lock")
        snapshots: list[tuple[Path, bytes]] = [(rt.ROOT / rel, (rt.ROOT / rel).read_bytes()) for rel, _ in updates]
        if lock_changed or need_uv_check:
            snapshots.append((lock_path, lock_raw))

        def rollback() -> None:
            for path, raw in snapshots:
                try:
                    path.write_bytes(raw)
                except OSError as exc:
                    print(f"warning: failed to restore {path}: {exc}", file=sys.stderr)

        try:
            for rel, new_text in updates:
                (rt.ROOT / rel).write_text(new_text, encoding="utf-8", newline="\n")
            if lock_changed:
                assert new_lock_bytes is not None
                lock_path.write_bytes(new_lock_bytes)
            if need_uv_check:
                assert uv is not None
                p = rt.subprocess.run([uv, "lock", "--check", "--offline"], cwd=rt.ROOT, capture_output=True, text=True)
                if p.returncode != 0:
                    rollback()
                    msg = (p.stderr or p.stdout or f"exit code {p.returncode}").strip()
                    print(
                        f"error: uv lock --check --offline failed: {msg} (run `uv lock` if dependencies changed)",
                        file=sys.stderr,
                    )
                    return 1
            remaining = [p for p in rt.version_problems(version) if not p.startswith("CHANGELOG.md")]
            if remaining:
                rollback()
                for p in remaining:
                    print(f"error: {p}", file=sys.stderr)
                return 1
        except BaseException:
            rollback()
            raise
        print(version)
        if not updates and not lock_changed and not need_uv_check:
            print("already in sync")
        else:
            for rel, _ in updates:
                print(f"updated {rel}")
            if lock_changed:
                print("updated uv.lock")
            elif need_uv_check:
                print("verified uv.lock")

    changelog = rt.ROOT / "CHANGELOG.md"
    changelog_text = changelog.read_text(encoding="utf-8") if changelog.is_file() else ""
    for p in rt.changelog_problems(changelog_text, version, release=False):
        print(f"warning: {p} (CHANGELOG.md is not modified by --sync)", file=sys.stderr)
    return 0


def check_version(step: Step, *, ctx: ModuleContext | None = None) -> str:
    rt = ctx or default_runtime()
    version = rt.project_version()
    problems = rt.version_problems(version)
    for p in problems:
        step.write(f"error: {p}")
    if problems:
        raise StepFailed(problems[0] + (f" (and {len(problems) - 1} more)" if len(problems) > 1 else ""))
    step.notes.append(version)
    return version


def version_command(args: argparse.Namespace, *, ctx: ModuleContext | None = None) -> int:
    rt = ctx or default_runtime()
    sync = getattr(args, "sync", False)
    dry_run = getattr(args, "dry_run", False)
    check = getattr(args, "check", False)
    expect = getattr(args, "expect", None)
    if dry_run and not sync:
        raise Usage("--dry-run requires --sync")
    if sync and (expect is not None or check):
        raise Usage("--sync cannot be combined with --expect or --check")
    version = rt.project_version()
    if sync:
        return rt.sync_versions(version, dry_run=dry_run)
    problems = rt.version_problems(version, release=expect is not None)
    if expect is not None and expect != f"v{version}":
        problems.append(f"the tag is {expect}, the version {version}: tag v{version}, or change the version "
                        "(CMakeLists.txt and the places this command checks)")
    print(version)
    for p in problems:
        print(f"error: {p}", file=sys.stderr)
    return 1 if problems else 0


__all__ = [
    "PRERELEASE",
    "VERSION_IN_TEXT",
    "WORKSPACE_LOCK_PACKAGES",
    "_LOCK_NAME_RE",
    "_LOCK_PACKAGE_HEADER_RE",
    "_LOCK_TABLE_HEADER_RE",
    "_LOCK_VERSION_RE",
    "_sync_uv_lock_text",
    "changelog_problems",
    "check_version",
    "pep440_version",
    "project_version",
    "sync_versions",
    "text_versions",
    "uv_lock_problems",
    "version_command",
    "version_problems",
]
