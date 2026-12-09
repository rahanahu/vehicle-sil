# SPDX-License-Identifier: MIT
"""Tests of scripts/package.py version synchronization and rollback."""

from __future__ import annotations

import argparse
import contextlib
import io
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PACKAGE = ROOT / "scripts" / "package.py"
PACKAGE_DIR = ROOT / "scripts" / "_package"

if str(PACKAGE.parent) not in sys.path:
    sys.path.insert(0, str(PACKAGE.parent))

from _package import common as pkg_common  # noqa: E402
from _package import templates as pkg_templates  # noqa: E402
from _package import version as pkg_version  # noqa: E402


def read_package_sources() -> str:
    """Read scripts/package.py and all internal scripts/_package/*.py modules."""
    paths = [PACKAGE, *sorted(PACKAGE_DIR.glob("*.py"))]
    return "\n".join(path.read_text(encoding="utf-8") for path in paths)


class PackageVersionSyncTest(unittest.TestCase):
    VERSION_FILES = (
        "CMakeLists.txt",
        "CHANGELOG.md",
        "pyproject.toml",
        "gui/server/pyproject.toml",
        "python/pyproject.toml",
        "python/vehicle_sil_control/__init__.py",
        "gui/server/src/vehicle_sil_gui/__init__.py",
        "template/get_tools.py",
        "template/CMakeLists.txt",
        "examples/fetchcontent_consumer/CMakeLists.txt",
        "template/README.md",
        "template/README.ja.md",
    )

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def _copy_version_tree(self, *, with_uv_lock: bool = True) -> Path:
        tree = self.dir / "repo"
        names = [*self.VERSION_FILES]
        if with_uv_lock:
            names.append("uv.lock")
        for rel in names:
            dst = tree / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_text((ROOT / rel).read_text(encoding="utf-8"), encoding="utf-8", newline="\n")
        return tree

    def _set_cmake_version(self, tree: Path, base: str, prerelease: str = "") -> None:
        text = (
            f"cmake_minimum_required(VERSION 3.21)\n"
            f"project(\n  vehicle_sil\n  VERSION {base}\n  LANGUAGES C CXX)\n"
            f'set(VEHICLE_SIL_VERSION_PRERELEASE "{prerelease}")\n'
        )
        (tree / "CMakeLists.txt").write_text(text, encoding="utf-8", newline="\n")

    def test_pep440_version_conversions_and_rejection(self) -> None:
        self.assertEqual(pkg_version.pep440_version("0.4.0"), "0.4.0")
        self.assertEqual(pkg_version.pep440_version("0.4.0-rc.1"), "0.4.0rc1")
        self.assertEqual(pkg_version.pep440_version("0.4.0-rc.10"), "0.4.0rc10")
        self.assertEqual(pkg_version.pep440_version("1.2.3-beta.2"), "1.2.3b2")
        self.assertEqual(pkg_version.pep440_version("1.2.3-alpha.0"), "1.2.3a0")
        with self.assertRaises(ValueError):
            pkg_version.pep440_version("0.4.0-rc.01")

    def test_uv_lock_problems_checks_workspace_packages_without_uv(self) -> None:
        tree = self.dir / "lock-only"
        tree.mkdir()
        with mock.patch.object(pkg_common, "ROOT", tree):
            self.assertEqual(pkg_version.uv_lock_problems("0.4.0-rc.1"), [])
            (tree / "uv.lock").write_text(
                'version = 1\n\n[[package]]\nname = "vehicle-sil-dev"\nversion = "0.0.0"\n\n'
                '[[package]]\nname = "vehicle-sil-gui"\nversion = "0.4.0rc1"\n\n'
                '[[package]]\nname = "vehicle-sil-control"\nversion = "0.4.0rc1"\n',
                encoding="utf-8",
            )
            self.assertEqual(pkg_version.uv_lock_problems("0.4.0-rc.1"), [])
            self.assertEqual(len(pkg_version.uv_lock_problems("0.4.0")), 2)

            (tree / "uv.lock").write_text(
                'version = 1\n\n[[package]]\nname = "vehicle-sil-dev"\nversion = "0.0.0"\n\n'
                '[[package]]\nname = "vehicle-sil-control"\nversion = "0.4.0"\n',
                encoding="utf-8",
            )
            problems = pkg_version.uv_lock_problems("0.4.0")
            self.assertEqual(len(problems), 1)
            self.assertIn("vehicle-sil-gui", problems[0])

    def test_sync_dry_run_does_not_modify_files_and_warns_on_changelog(self) -> None:
        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "9.8.7", "rc.1")
        before = {rel: (tree / rel).read_text(encoding="utf-8") for rel in (*self.VERSION_FILES, "uv.lock")}

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=True))

        self.assertEqual(rc, 0, err.getvalue())
        self.assertIn("9.8.7-rc.1", out.getvalue())
        self.assertNotIn("would update pyproject.toml", out.getvalue())
        self.assertIn("would update gui/server/pyproject.toml", out.getvalue())
        self.assertIn("would update python/pyproject.toml", out.getvalue())
        self.assertIn("would update examples/fetchcontent_consumer/CMakeLists.txt", out.getvalue())
        self.assertIn("would update template/README.ja.md", out.getvalue())
        self.assertIn("would update uv.lock (and verify via uv lock --check --offline)", out.getvalue())
        self.assertIn("warning: CHANGELOG.md", err.getvalue())
        self.assertIn("not modified by --sync", err.getvalue())
        for rel, content in before.items():
            self.assertEqual((tree / rel).read_text(encoding="utf-8"), content, f"{rel} was modified during --dry-run")

    def test_sync_updates_derived_files_and_uv_lock_and_is_idempotent(self) -> None:
        import tomllib

        tree = self._copy_version_tree(with_uv_lock=True)
        root_pyproject_before = (tree / "pyproject.toml").read_bytes()
        before_lock = tomllib.loads((tree / "uv.lock").read_text(encoding="utf-8"))
        before_third_party = sorted(
            (p["name"], p["version"])
            for p in before_lock["package"]
            if p["name"] not in ("vehicle-sil-dev", "vehicle-sil-gui", "vehicle-sil-control")
        )

        def fake_uv_run(cmd, cwd=None, capture_output=False, text=False):
            self.assertEqual(Path(cmd[0]).name, "uv")
            self.assertEqual(cmd[1:], ["lock", "--check", "--offline"])
            self.assertEqual(Path(cwd), tree)
            ver = pkg_version.project_version()
            pep = pkg_version.pep440_version(ver)
            lock_data = tomllib.loads((tree / "uv.lock").read_text(encoding="utf-8"))
            pkgs = {p["name"]: p["version"] for p in lock_data["package"]}
            self.assertEqual(pkgs["vehicle-sil-dev"], "0.0.0")
            self.assertEqual(pkgs["vehicle-sil-gui"], pep)
            self.assertEqual(pkgs["vehicle-sil-control"], pep)
            after_third_party = sorted(
                (p["name"], p["version"])
                for p in lock_data["package"]
                if p["name"] not in ("vehicle-sil-dev", "vehicle-sil-gui", "vehicle-sil-control")
            )
            self.assertEqual(after_third_party, before_third_party)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        for base, pre, expected_ver in (("9.8.7", "rc.1", "9.8.7-rc.1"), ("9.8.7", "", "9.8.7")):
            changelog_before = (tree / "CHANGELOG.md").read_text(encoding="utf-8")
            self._set_cmake_version(tree, base, pre)
            out, err = io.StringIO(), io.StringIO()
            with (
                mock.patch.object(pkg_common, "ROOT", tree),
                mock.patch.object(pkg_version.shutil, "which", return_value="/usr/bin/uv"),
                mock.patch.object(pkg_version.subprocess, "run", side_effect=fake_uv_run) as run_mock,
                contextlib.redirect_stdout(out),
                contextlib.redirect_stderr(err),
            ):
                rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
                self.assertEqual(rc, 0, err.getvalue())
                self.assertEqual(run_mock.call_count, 1)
                self.assertEqual((tree / "CHANGELOG.md").read_text(encoding="utf-8"), changelog_before)
                self.assertEqual((tree / "pyproject.toml").read_bytes(), root_pyproject_before)
                self.assertIn("warning: CHANGELOG.md", err.getvalue())

                non_changelog = [p for p in pkg_version.version_problems(expected_ver) if not p.startswith("CHANGELOG.md")]
                self.assertEqual(non_changelog, [])
                self.assertIn(
                    f'set(VEHICLE_SIL_GIT_TAG "v{expected_ver}"',
                    (tree / "examples" / "fetchcontent_consumer" / "CMakeLists.txt").read_text(encoding="utf-8"),
                )

                # Second run is a no-op and does not re-run uv lock.
                after_first = {rel: (tree / rel).read_bytes() for rel in (*self.VERSION_FILES, "uv.lock")}
                out2, err2 = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out2), contextlib.redirect_stderr(err2):
                    rc2 = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
                self.assertEqual(rc2, 0, err2.getvalue())
                self.assertEqual(run_mock.call_count, 1)
                self.assertIn("already in sync", out2.getvalue())
                after_second = {rel: (tree / rel).read_bytes() for rel in (*self.VERSION_FILES, "uv.lock")}
                self.assertEqual(after_second, after_first)

            # Adding the heading makes read-only --check exit 0.
            (tree / "CHANGELOG.md").write_text(
                f"# Changelog\n\n## [{expected_ver}] - Unreleased\n\n- note\n",
                encoding="utf-8",
                newline="\n",
            )
            with mock.patch.object(pkg_common, "ROOT", tree):
                out3, err3 = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out3), contextlib.redirect_stderr(err3):
                    rc3 = pkg_version.version_command(argparse.Namespace(check=True))
                self.assertEqual(rc3, 0, err3.getvalue())
                self.assertEqual(out3.getvalue().strip(), expected_ver)

    def test_sync_missing_uv_fails_before_modifying_any_files_and_dry_run_still_succeeds(self) -> None:
        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "9.8.7", "rc.1")
        tracked = (*self.VERSION_FILES, "uv.lock")
        before = {rel: (tree / rel).read_bytes() for rel in tracked}

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            mock.patch.object(pkg_version.shutil, "which", return_value=None),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            dry_rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=True))
            self.assertEqual(dry_rc, 0, err.getvalue())
            self.assertIn("would update uv.lock", out.getvalue())
            for rel, content in before.items():
                self.assertEqual((tree / rel).read_bytes(), content, f"{rel} changed during --dry-run")

            with self.assertRaises(pkg_common.Usage) as ctx:
                pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
            self.assertIn("uv not found", str(ctx.exception))

        for rel, content in before.items():
            self.assertEqual((tree / rel).read_bytes(), content, f"{rel} was modified when uv was missing")

    def test_sync_rolls_back_all_files_when_uv_lock_fails(self) -> None:
        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "9.8.7", "rc.1")
        tracked = (*self.VERSION_FILES, "uv.lock")
        before = {rel: (tree / rel).read_bytes() for rel in tracked}

        def failing_uv(cmd, cwd=None, capture_output=False, text=False):
            self.assertEqual(cmd[1:], ["lock", "--check", "--offline"])
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated offline failure")

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            mock.patch.object(pkg_version.shutil, "which", return_value="/usr/bin/uv"),
            mock.patch.object(pkg_version.subprocess, "run", side_effect=failing_uv),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))

        self.assertEqual(rc, 1)
        self.assertIn("uv lock --check --offline failed: simulated offline failure", err.getvalue())
        for rel, content in before.items():
            self.assertEqual((tree / rel).read_bytes(), content, f"{rel} was not rolled back after uv failure")

    def test_sync_rolls_back_all_files_when_post_sync_check_fails(self) -> None:
        import re

        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "9.8.7", "rc.1")
        tracked = (*self.VERSION_FILES, "uv.lock")
        before = {rel: (tree / rel).read_bytes() for rel in tracked}

        def corrupting_uv(cmd, cwd=None, capture_output=False, text=False):
            lock_file = Path(cwd) / "uv.lock"
            tampered, count = re.subn(
                r'(?m)^(name = "vehicle-sil-gui"\r?\nversion = ")[^"]*(")',
                r"\g<1>0.0.1\2",
                lock_file.read_text(encoding="utf-8"),
                count=1,
            )
            self.assertEqual(count, 1)
            lock_file.write_text(tampered, encoding="utf-8", newline="\n")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            mock.patch.object(pkg_version.shutil, "which", return_value="/usr/bin/uv"),
            mock.patch.object(pkg_version.subprocess, "run", side_effect=corrupting_uv),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))

        self.assertEqual(rc, 1)
        self.assertIn("uv.lock", err.getvalue())
        for rel, content in before.items():
            self.assertEqual((tree / rel).read_bytes(), content, f"{rel} was not rolled back on post-sync error")

    def test_sync_rollback_continues_when_one_restore_raises_oserror(self) -> None:
        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "9.8.7", "rc.1")
        tracked = (*self.VERSION_FILES, "uv.lock")
        before = {rel: (tree / rel).read_bytes() for rel in tracked}
        fail_rel = "gui/server/pyproject.toml"
        fail_path = tree / fail_rel
        orig_write_bytes = Path.write_bytes

        def failing_uv(cmd, cwd=None, capture_output=False, text=False):
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="simulated offline failure")

        def guarded_write_bytes(self_path: Path, data: bytes) -> int:
            if self_path == fail_path:
                raise OSError("simulated restore permission error")
            return orig_write_bytes(self_path, data)

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            mock.patch.object(pkg_version.shutil, "which", return_value="/usr/bin/uv"),
            mock.patch.object(pkg_version.subprocess, "run", side_effect=failing_uv),
            mock.patch.object(Path, "write_bytes", guarded_write_bytes),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))

        self.assertEqual(rc, 1)
        stderr_text = err.getvalue()
        self.assertIn(f"warning: failed to restore {fail_path}: simulated restore permission error", stderr_text)
        self.assertIn("error: uv lock --check --offline failed: simulated offline failure", stderr_text)
        for rel, content in before.items():
            if rel == fail_rel:
                continue
            self.assertEqual((tree / rel).read_bytes(), content, f"{rel} was not restored after {fail_rel} failed")

    def test_version_flag_validation_and_cli_exit_code_2(self) -> None:
        with self.assertRaises(pkg_common.Usage):
            pkg_version.version_command(argparse.Namespace(dry_run=True))
        with self.assertRaises(pkg_common.Usage):
            pkg_version.version_command(argparse.Namespace(sync=True, expect="v1.0.0"))
        with self.assertRaises(pkg_common.Usage):
            pkg_version.version_command(argparse.Namespace(sync=True, check=True))

        for bad_args in (["--dry-run"], ["--sync", "--expect", "v1.0.0"], ["--sync", "--check"]):
            p = subprocess.run([sys.executable, str(PACKAGE), "version", *bad_args], capture_output=True, text=True)
            self.assertEqual(p.returncode, 2, (bad_args, p.stdout, p.stderr))
            self.assertIn("package: error:", p.stderr)

    def test_sync_uv_lock_text_preserves_crlf_comments_and_rejects_malformed_lock(self) -> None:
        sample = (
            'version = 1\r\n'
            '\r\n'
            '[[package]]\r\n'
            'name = "aiohttp"\r\n'
            'version = "3.14.5"\r\n'
            'dependencies = [\r\n'
            '    { name = "attrs" },\r\n'
            ']\r\n'
            '\r\n'
            '[[package]]\r\n'
            'name = "vehicle-sil-control"\r\n'
            'version = "0.6.0"  # control comment\r\n'
            'provides-extras = ["grpc"]\r\n'
            '\r\n'
            '[[package]]\r\n'
            'name = "vehicle-sil-dev"\r\n'
            'version = "0.0.0"\r\n'
            '\r\n'
            '[[package]]\r\n'
            'name = "vehicle-sil-gui"\r\n'
            'version = "0.6.0" # gui comment\r\n'
        )
        updated, errs = pkg_version._sync_uv_lock_text(sample, "0.7.0-rc.1")
        self.assertEqual(errs, [])
        expected = sample.replace('version = "0.6.0"', 'version = "0.7.0rc1"')
        self.assertEqual(updated, expected)
        self.assertIn("\r\n", updated)

        for label, bad_text in (
            ("invalid-toml", "[[package]\nname = 'broken'\n"),
            ("non-list-package", "package = 123\n"),
            (
                "missing-workspace-pkg",
                'version = 1\n\n[[package]]\nname = "vehicle-sil-control"\nversion = "0.6.0"\n',
            ),
            (
                "duplicate-workspace-pkg",
                'version = 1\n\n'
                '[[package]]\nname = "vehicle-sil-control"\nversion = "0.6.0"\n\n'
                '[[package]]\nname = "vehicle-sil-control"\nversion = "0.6.0"\n\n'
                '[[package]]\nname = "vehicle-sil-gui"\nversion = "0.6.0"\n',
            ),
            (
                "missing-version-line",
                'version = 1\n\n'
                '[[package]]\nname = "vehicle-sil-control"\n\n'
                '[[package]]\nname = "vehicle-sil-gui"\nversion = "0.6.0"\n',
            ),
        ):
            out_text, bad_errs = pkg_version._sync_uv_lock_text(bad_text, "0.7.0-rc.1")
            self.assertTrue(bad_errs, f"expected error for {label}")
            self.assertEqual(out_text, bad_text)

        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "0.7.0", "rc.1")
        before_gui = (tree / "gui" / "server" / "pyproject.toml").read_bytes()
        (tree / "uv.lock").write_bytes(b"\xff\xfe\xfd")
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(pkg_common, "ROOT", tree),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
        self.assertEqual(rc, 1)
        self.assertIn("uv.lock could not be parsed", err.getvalue())
        self.assertEqual((tree / "gui" / "server" / "pyproject.toml").read_bytes(), before_gui)
        self.assertEqual((tree / "uv.lock").read_bytes(), b"\xff\xfe\xfd")

    def test_sync_with_real_uv_lock_rc_and_release_preserves_root_pyproject(self) -> None:
        import os
        import re
        import shutil
        import tomllib

        uv = shutil.which("uv")
        if uv is None:
            self.skipTest("uv is required for real uv lock --check --offline verification")

        tree = self._copy_version_tree(with_uv_lock=True)
        empty_cache = self.dir / "empty-uv-cache"
        empty_cache.mkdir()
        root_pyproject_before = (tree / "pyproject.toml").read_bytes()
        initial_lock = tomllib.loads((tree / "uv.lock").read_text(encoding="utf-8"))
        third_party_before = sorted(
            (p["name"], p["version"])
            for p in initial_lock["package"]
            if p["name"] not in ("vehicle-sil-dev", "vehicle-sil-gui", "vehicle-sil-control")
        )
        self.assertGreater(len(third_party_before), 10)

        with mock.patch.dict(os.environ, {"UV_CACHE_DIR": str(empty_cache)}):
            for base, pre, expected_ver, expected_pep in (
                ("0.7.0", "rc.1", "0.7.0-rc.1", "0.7.0rc1"),
                ("0.7.0", "", "0.7.0", "0.7.0"),
            ):
                self._set_cmake_version(tree, base, pre)
                out, err = io.StringIO(), io.StringIO()
                with (
                    mock.patch.object(pkg_common, "ROOT", tree),
                    contextlib.redirect_stdout(out),
                    contextlib.redirect_stderr(err),
                ):
                    rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
                    self.assertEqual(rc, 0, err.getvalue())
                    self.assertEqual((tree / "pyproject.toml").read_bytes(), root_pyproject_before)

                    lock_data = tomllib.loads((tree / "uv.lock").read_text(encoding="utf-8"))
                    pkgs = {p["name"]: p["version"] for p in lock_data["package"]}
                    self.assertEqual(pkgs["vehicle-sil-dev"], "0.0.0")
                    self.assertEqual(pkgs["vehicle-sil-gui"], expected_pep)
                    self.assertEqual(pkgs["vehicle-sil-control"], expected_pep)
                    third_party_after = sorted(
                        (p["name"], p["version"])
                        for p in lock_data["package"]
                        if p["name"] not in ("vehicle-sil-dev", "vehicle-sil-gui", "vehicle-sil-control")
                    )
                    self.assertEqual(third_party_after, third_party_before)

                    check_lock = subprocess.run(
                        [uv, "lock", "--check", "--offline"], cwd=tree, capture_output=True, text=True
                    )
                    self.assertEqual(check_lock.returncode, 0, check_lock.stderr)

                    # Re-running --sync is idempotent and leaves every file untouched.
                    snapshot = {rel: (tree / rel).read_bytes() for rel in (*self.VERSION_FILES, "uv.lock")}
                    out2, err2 = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out2), contextlib.redirect_stderr(err2):
                        rc2 = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))
                    self.assertEqual(rc2, 0, err2.getvalue())
                    self.assertIn("already in sync", out2.getvalue())
                    self.assertEqual(
                        {rel: (tree / rel).read_bytes() for rel in (*self.VERSION_FILES, "uv.lock")},
                        snapshot,
                    )

                    # Release tag check passes with a dated CHANGELOG heading.
                    (tree / "CHANGELOG.md").write_text(
                        f"# Changelog\n\n## [{expected_ver}] - 2026-11-29\n\n- change\n",
                        encoding="utf-8",
                        newline="\n",
                    )
                    out3, err3 = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out3), contextlib.redirect_stderr(err3):
                        rc3 = pkg_version.version_command(argparse.Namespace(expect=f"v{expected_ver}"))
                    self.assertEqual(rc3, 0, err3.getvalue())

                    # Mutating root pyproject.toml does not fail version checks.
                    (tree / "pyproject.toml").write_text(
                        root_pyproject_before.decode("utf-8").replace('version = "0.0.0"', 'version = "9.9.9"'),
                        encoding="utf-8",
                        newline="\n",
                    )
                    self.assertEqual(pkg_version.version_problems(expected_ver, release=True), [])
                    (tree / "pyproject.toml").write_bytes(root_pyproject_before)

                    # Intentional mismatches fail and identify the mismatch.
                    out4, err4 = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out4), contextlib.redirect_stderr(err4):
                        rc4 = pkg_version.version_command(argparse.Namespace(expect="v9.9.9"))
                    self.assertEqual(rc4, 1)
                    self.assertIn("v9.9.9", err4.getvalue())

                    saved_lock = (tree / "uv.lock").read_text(encoding="utf-8")
                    drifted_lock, n_sub = re.subn(
                        r'(name = "vehicle-sil-gui"\s*\nversion = ")[^"]*(")',
                        r"\g<1>0.0.1\2",
                        saved_lock,
                        count=1,
                    )
                    self.assertEqual(n_sub, 1)
                    (tree / "uv.lock").write_text(drifted_lock, encoding="utf-8", newline="\n")
                    out5, err5 = io.StringIO(), io.StringIO()
                    with contextlib.redirect_stdout(out5), contextlib.redirect_stderr(err5):
                        rc5 = pkg_version.version_command(argparse.Namespace(expect=f"v{expected_ver}"))
                    self.assertEqual(rc5, 1)
                    self.assertIn("uv.lock", err5.getvalue())
                    (tree / "uv.lock").write_text(saved_lock, encoding="utf-8", newline="\n")

    def test_sync_rolls_back_when_real_uv_lock_check_detects_dependency_change(self) -> None:
        import os
        import shutil

        uv = shutil.which("uv")
        if uv is None:
            self.skipTest("uv is required for real uv lock --check --offline verification")

        tree = self._copy_version_tree(with_uv_lock=True)
        self._set_cmake_version(tree, "0.7.0", "rc.1")
        py_toml = tree / "python" / "pyproject.toml"
        py_toml.write_text(
            py_toml.read_text(encoding="utf-8").replace("grpcio>=1.85.0", "grpcio>=9.99.0"),
            encoding="utf-8",
            newline="\n",
        )
        tracked = (*self.VERSION_FILES, "uv.lock")
        before = {rel: (tree / rel).read_bytes() for rel in tracked}
        empty_cache = self.dir / "empty-uv-cache"
        empty_cache.mkdir()

        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, {"UV_CACHE_DIR": str(empty_cache)}),
            mock.patch.object(pkg_common, "ROOT", tree),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = pkg_version.version_command(argparse.Namespace(sync=True, dry_run=False))

        self.assertEqual(rc, 1)
        self.assertIn("uv lock --check --offline failed", err.getvalue())
        for rel, content in before.items():
            self.assertEqual((tree / rel).read_bytes(), content, f"{rel} was not rolled back")

    def test_uv_lock_problems_handles_invalid_utf8_and_non_list_package(self) -> None:
        tree = self.dir / "bad-lock"
        tree.mkdir()
        with mock.patch.object(pkg_common, "ROOT", tree):
            (tree / "uv.lock").write_bytes(b"\xff\xfe\xfd")
            problems_utf8 = pkg_version.uv_lock_problems("0.6.0")
            self.assertEqual(len(problems_utf8), 1)
            self.assertIn("uv.lock could not be parsed", problems_utf8[0])

            (tree / "uv.lock").write_text("package = 123\n", encoding="utf-8")
            problems_type = pkg_version.uv_lock_problems("0.6.0")
            self.assertEqual(problems_type, ["uv.lock has non-list 'package' section"])

    def test_expect_empty_string_is_rejected(self) -> None:
        with self.assertRaises(pkg_common.Usage):
            pkg_version.version_command(argparse.Namespace(sync=True, expect=""))
        p = subprocess.run(
            [sys.executable, str(PACKAGE), "version", "--expect", ""],
            capture_output=True,
            text=True,
        )
        self.assertEqual(p.returncode, 1, (p.stdout, p.stderr))
        self.assertIn("the tag is ", p.stderr)

    def test_tools_archive_bundles_all_offline_gui_protocol_specs(self) -> None:
        import ast

        openapi_src = ROOT / "gui" / "server" / "src" / "vehicle_sil_gui" / "openapi.py"
        tree = ast.parse(openapi_src.read_text(encoding="utf-8"), filename=str(openapi_src))
        targets = None
        for node in tree.body:
            if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == "TARGETS":
                targets = ast.literal_eval(node.value)
                break
        self.assertIsNotNone(targets, "TARGETS constant not found in openapi.py")
        self.assertEqual(set(pkg_common.PROTOCOL_SPECS), set(targets))
        self.assertIn("| `protocol/` |", pkg_templates.README)
        source = read_package_sources()
        self.assertIn('"vehicle_sil_gui.openapi"', source)
        self.assertIn('stage / "protocol" / rel', source)
        self.assertIn('f"protocol/{rel}" for rel in common.PROTOCOL_SPECS', source)


if __name__ == "__main__":
    unittest.main()
