# SPDX-License-Identifier: MIT
"""Tests of scripts/package.py: MSYS2 license staging creates missing parent directories and
`tools --build-only` on Windows exports binaries, compiler metadata, and MSYS2/gRPC licenses.

    python tests/scripts/test_package.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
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
from _package import deps as pkg_deps  # noqa: E402
from _package import templates as pkg_templates  # noqa: E402
from _package import tools as pkg_tools  # noqa: E402
from _package import verify as pkg_verify  # noqa: E402
from _package import version as pkg_version  # noqa: E402


def read_package_sources() -> str:
    """Read scripts/package.py and all internal scripts/_package/*.py modules."""
    paths = [PACKAGE, *sorted(PACKAGE_DIR.glob("*.py"))]
    return "\n".join(path.read_text(encoding="utf-8") for path in paths)


class PackageWindowsExportTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.log_dir = self.dir / "logs"
        self.addCleanup(self.tmp.cleanup)

    def _make_fake_run(self, *, license_files: dict[str, Path] | None = None, empty_licenses: bool = False):
        mingw_lib = self.dir / "mingw" / "lib"
        mingw_lib.mkdir(parents=True, exist_ok=True)
        license_files = license_files or {}

        def fake_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
            cmd = [str(c) for c in command]
            prog = Path(cmd[0]).name
            stdout = ""
            if prog == "gcc" and len(cmd) >= 2 and cmd[1].startswith("-print-file-name="):
                name = cmd[1].split("=", 1)[1]
                stdout = f"{mingw_lib / name}\n"
            elif prog == "cygpath" and len(cmd) >= 3 and cmd[1] == "-u":
                stdout = f"/ucrt64/lib/{Path(cmd[2]).name}\n"
            elif prog == "cygpath" and len(cmd) >= 3 and cmd[1] == "-w":
                posix = cmd[2]
                if posix not in license_files:
                    raise AssertionError(f"unexpected cygpath -w target: {posix}")
                stdout = f"{license_files[posix]}\n"
            elif prog == "pacman" and len(cmd) >= 3 and cmd[1] == "-Qqo":
                stdout = "mingw-w64-ucrt-x86_64-gcc-libs\n"
            elif prog == "pacman" and len(cmd) >= 3 and cmd[1] == "-Qlq":
                if empty_licenses:
                    stdout = "/ucrt64/lib/libstdc++.a\n"
                else:
                    stdout = "".join(f"{p}\n" for p in sorted(license_files))
            elif prog == "objdump" and len(cmd) >= 2 and cmd[1] == "-p":
                stdout = "        DLL Name: api-ms-win-crt-runtime-l1-1-0.dll\n"
            elif prog == "cmake":
                stdout = ""
            else:
                raise AssertionError(f"unexpected command in stubbed Step.run: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

        return fake_run

    def test_stage_msys2_licenses_creates_missing_parent_dir(self) -> None:
        into = self.dir / "bin-windows" / "licenses" / "msys2"
        self.assertFalse(into.parent.exists())

        src_license = self.dir / "msys2-share" / "RUNTIME.LIBRARY.EXCEPTION"
        src_license.parent.mkdir(parents=True)
        src_license.write_text("GCC Runtime Library Exception\n", encoding="utf-8")
        posix_license = "/ucrt64/share/licenses/gcc-libs/RUNTIME.LIBRARY.EXCEPTION"

        dll_path = self.dir / "mingw" / "bin" / "libstdc++-6.dll"
        dll_path.parent.mkdir(parents=True, exist_ok=True)
        dll_path.write_bytes(b"MZ")

        fake_run = self._make_fake_run(license_files={posix_license: src_license})
        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common.Step, "run", fake_run),
        ):
            step = pkg_common.Step("test", "msys2")
            try:
                pkg_deps.stage_msys2_licenses(step, into, [dll_path], allow_missing=False)
            finally:
                step.close()

        packages_txt = (into / "PACKAGES.txt").read_text(encoding="utf-8")
        self.assertIn("mingw-w64-ucrt-x86_64-gcc-libs:", packages_txt)
        self.assertIn("libstdc++-6.dll", packages_txt)
        self.assertIn("libstdc++.a (the C++ library, linked in)", packages_txt)
        self.assertIn("-> licenses/msys2/gcc-libs/", packages_txt)

        copied = into / "gcc-libs" / "RUNTIME.LIBRARY.EXCEPTION"
        self.assertTrue(copied.is_file())
        self.assertEqual(copied.read_text(encoding="utf-8"), "GCC Runtime Library Exception\n")

    def test_stage_msys2_licenses_missing_license_flag(self) -> None:
        fake_run = self._make_fake_run(empty_licenses=True)
        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common.Step, "run", fake_run),
        ):
            into_fail = self.dir / "missing-fail" / "licenses" / "msys2"
            step_fail = pkg_common.Step("test", "missing-fail")
            try:
                with self.assertRaises(pkg_common.StepFailed) as ctx:
                    pkg_deps.stage_msys2_licenses(step_fail, into_fail, [], allow_missing=False)
            finally:
                step_fail.close()
            self.assertIn("mingw-w64-ucrt-x86_64-gcc-libs", str(ctx.exception))
            self.assertIn("--allow-missing-licenses", str(ctx.exception))

            into_ok = self.dir / "missing-ok" / "licenses" / "msys2"
            step_ok = pkg_common.Step("test", "missing-ok")
            try:
                pkg_deps.stage_msys2_licenses(step_ok, into_ok, [], allow_missing=True)
            finally:
                step_ok.close()
            packages_txt = (into_ok / "PACKAGES.txt").read_text(encoding="utf-8")
            self.assertIn("NO LICENSE FILES", packages_txt)
            self.assertTrue(any("MISSING for" in note for note in step_ok.notes))

    def test_tools_build_only_windows_export_creates_licenses_and_binaries(self) -> None:
        build = self.dir / "build-win"
        (build / "CMakeFiles" / "3.30.0").mkdir(parents=True)
        (build / "CMakeFiles" / "3.30.0" / "CMakeCXXCompiler.cmake").write_text(
            'set(CMAKE_CXX_COMPILER_ID "GNU")\n',
            encoding="utf-8",
        )
        (build / "CMakeCache.txt").write_text("", encoding="utf-8")

        launcher = build / "tools" / "launch" / "vehicle_sil_launch.exe"
        launcher.parent.mkdir(parents=True)
        launcher.write_bytes(b"MZ-launcher")

        can_sim = build / "tools" / "can_bus_simulator" / "vehicle_sil_can_bus_simulator.exe"
        can_sim.parent.mkdir(parents=True)
        can_sim.write_bytes(b"MZ-can-sim")

        bridge = build / "bridges" / "ethernet" / "vehicle_sil_ethernet_bridge.exe"
        bridge.parent.mkdir(parents=True)
        bridge.write_bytes(b"MZ-bridge")

        can_log_c = build / "libs" / "can_log" / "vehicle_sil_can_log_c.dll"
        can_log_c.parent.mkdir(parents=True)
        can_log_c.write_bytes(b"MZ-can-log-c")

        grpc_src = build / "_deps" / "grpc-src"
        for rel in pkg_deps.GRPC_LICENSES:
            target = grpc_src / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f"license text for {rel}\n", encoding="utf-8")

        mingw_bin = self.dir / "mingw" / "bin"
        mingw_bin.mkdir(parents=True)
        (mingw_bin / "gcc.exe").write_bytes(b"")

        src_license = self.dir / "msys2-share" / "COPYING.MinGW-w64-runtime.txt"
        src_license.parent.mkdir(parents=True)
        src_license.write_text("MinGW-w64 license\n", encoding="utf-8")
        posix_license = "/ucrt64/share/licenses/gcc-libs/COPYING.MinGW-w64-runtime.txt"

        build_only = self.dir / "bin-windows"
        fake_run = self._make_fake_run(license_files={posix_license: src_license})

        def fake_need(tool: str, why: str) -> str:
            return str(mingw_bin / f"{tool}.exe")

        args = argparse.Namespace(
            build_dir=str(build),
            no_build=False,
            build_only=str(build_only),
            prebuilt=None,
            web=str(self.dir / "unused-web"),
            client=str(self.dir / "unused-client.mjs"),
            client_package=None,
            timeline=str(self.dir / "unused-timeline.js"),
            out=str(self.dir / "dist"),
            jobs=1,
            cmake_arg=None,
            allow_missing_licenses=False,
            shared_runtime=False,
            tag="test-win-export",
        )

        recorded_cmds: list[list[str]] = []

        def recording_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
            recorded_cmds.append([str(c) for c in command])
            return fake_run(step_self, command, cwd=cwd, env=env, check=check, capture=capture, timeout=timeout)

        stdout = io.StringIO()
        with (
            mock.patch.object(pkg_common, "WINDOWS", True),
            mock.patch.object(pkg_common, "PLATFORM", "windows-x86_64"),
            mock.patch.object(pkg_common, "EXE", ".exe"),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch.exe"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator.exe"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge.exe"),
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common, "need", fake_need),
            mock.patch.object(pkg_common.Step, "run", recording_run),
            contextlib.redirect_stdout(stdout),
        ):
            rc = pkg_tools.tools_command(args)

        self.assertEqual(rc, 0, stdout.getvalue())
        self.assertTrue(
            any(
                cmd[:2] == ["cmake", "--build"]
                and "vehicle_sil_can_bus_simulator" in cmd
                and "vehicle_sil_can_log_c" in cmd
                for cmd in recorded_cmds
            ),
            recorded_cmds,
        )
        self.assertTrue((build_only / "bin" / "vehicle_sil_launch.exe").is_file())
        self.assertTrue((build_only / "bin" / "vehicle_sil_can_bus_simulator.exe").is_file())
        self.assertTrue((build_only / "bin" / "vehicle_sil_ethernet_bridge.exe").is_file())
        self.assertFalse((build_only / "bin" / "vehicle_sil_can_log_c.dll").exists())
        self.assertTrue((build_only / "native" / "vehicle_sil_can_log_c.dll").is_file())
        self.assertEqual((build_only / "compiler.txt").read_text(encoding="ascii").strip(), "GNU")
        self.assertTrue((build_only / "licenses" / "msys2" / "PACKAGES.txt").is_file())
        self.assertEqual(
            (build_only / "licenses" / "msys2" / "gcc-libs" / "COPYING.MinGW-w64-runtime.txt").read_text(
                encoding="utf-8"
            ),
            "MinGW-w64 license\n",
        )
        for rel in pkg_deps.GRPC_LICENSES:
            self.assertTrue((build_only / "licenses" / "grpc" / rel).is_file(), f"missing grpc license {rel}")
        self.assertTrue((self.log_dir / "test-win-export-export.log").is_file())

        # Non-system DLL import in vehicle_sil_can_log_c.dll fails export_step with StepFailed.
        def bad_dll_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
            cmd = [str(c) for c in command]
            if Path(cmd[0]).name == "objdump" and cmd[-1].endswith("vehicle_sil_can_log_c.dll"):
                return subprocess.CompletedProcess(cmd, 0, stdout="        DLL Name: libstdc++-6.dll\n", stderr="")
            return fake_run(step_self, command, cwd=cwd, env=env, check=check, capture=capture, timeout=timeout)

        bad_out = io.StringIO()
        with (
            mock.patch.object(pkg_common, "WINDOWS", True),
            mock.patch.object(pkg_common, "PLATFORM", "windows-x86_64"),
            mock.patch.object(pkg_common, "EXE", ".exe"),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch.exe"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator.exe"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge.exe"),
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common, "need", fake_need),
            mock.patch.object(pkg_common.Step, "run", bad_dll_run),
            contextlib.redirect_stdout(bad_out),
        ):
            rc_bad = pkg_tools.tools_command(args)
        self.assertEqual(rc_bad, 1)
        self.assertIn("libstdc++-6.dll", bad_out.getvalue())

    def _make_fake_grpc_prefix(self, name: str = "grpc-prefix", *, skip_rel: str | None = None) -> Path:
        prefix = self.dir / name
        (prefix / "lib" / "cmake" / "grpc").mkdir(parents=True)
        for rel in pkg_deps.GRPC_LICENSES:
            if rel == skip_rel:
                continue
            target = prefix / "licenses" / "grpc" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f"prebuilt license for {rel}\n", encoding="utf-8")
        return prefix

    def _make_minimal_build_tree(self, build: Path, *, windows: bool) -> None:
        exe = ".exe" if windows else ""
        (build / "CMakeFiles" / "3.30.0").mkdir(parents=True, exist_ok=True)
        (build / "CMakeFiles" / "3.30.0" / "CMakeCXXCompiler.cmake").write_text(
            'set(CMAKE_CXX_COMPILER_ID "GNU")\n',
            encoding="utf-8",
        )
        (build / "CMakeCache.txt").write_text("", encoding="utf-8")
        for rel in (
            f"tools/launch/vehicle_sil_launch{exe}",
            f"tools/can_bus_simulator/vehicle_sil_can_bus_simulator{exe}",
            f"bridges/ethernet/vehicle_sil_ethernet_bridge{exe}",
            *([] if windows else ["bridges/socketcan/vehicle_sil_socketcan_bridge"]),
            f"libs/can_log/{'vehicle_sil_can_log_c.dll' if windows else 'libvehicle_sil_can_log_c.so'}",
        ):
            p = build / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"MZ" if windows else b"ELF")

    def test_tools_grpc_prefix_validation_and_configure_flags(self) -> None:
        # Missing directory raises Usage.
        with (
            mock.patch.object(pkg_common, "WINDOWS", False),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
            mock.patch.object(pkg_tools.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, f"{self.dir / 'libstdc++.a'}\n", "")),
        ):
            args_missing_dir = argparse.Namespace(
                build_dir=str(self.dir / "b1"),
                no_build=False,
                build_only=str(self.dir / "out1"),
                prebuilt=None,
                grpc_prefix=str(self.dir / "does-not-exist"),
                web=str(self.dir / "w"),
                client=str(self.dir / "c.mjs"),
                client_package=None,
                timeline=str(self.dir / "t.js"),
                out=str(self.dir / "d"),
                jobs=1,
                cmake_arg=None,
                allow_missing_licenses=False,
                shared_runtime=False,
                tag="t-missing-dir",
            )
            with self.assertRaises(pkg_common.Usage) as ctx_dir:
                pkg_tools.tools_command(args_missing_dir)
            self.assertIn("--grpc-prefix", str(ctx_dir.exception))

            # Missing license inside prefix/licenses/grpc raises Usage.
            incomplete_prefix = self._make_fake_grpc_prefix("incomplete-prefix", skip_rel=pkg_deps.GRPC_LICENSES[-1])
            args_missing_lic = argparse.Namespace(**{**vars(args_missing_dir), "grpc_prefix": str(incomplete_prefix)})
            with self.assertRaises(pkg_common.Usage) as ctx_lic:
                pkg_tools.tools_command(args_missing_lic)
            self.assertIn(pkg_deps.GRPC_LICENSES[-1], str(ctx_lic.exception))

            # Combining --grpc-prefix with --prebuilt raises Usage.
            valid_prefix = self._make_fake_grpc_prefix("valid-prefix-conflict")
            args_conflict = argparse.Namespace(
                **{**vars(args_missing_dir), "build_only": None, "prebuilt": str(self.dir / "p"), "grpc_prefix": str(valid_prefix)}
            )
            with self.assertRaises(pkg_common.Usage) as ctx_conflict:
                pkg_tools.tools_command(args_conflict)
            self.assertIn("cannot be used together", str(ctx_conflict.exception))

            # Empty --grpc-prefix "" (standalone and with --prebuilt) raises Usage rather than falling back.
            for empty_val in ("", "   "):
                args_empty = argparse.Namespace(**{**vars(args_missing_dir), "grpc_prefix": empty_val})
                with self.assertRaises(pkg_common.Usage) as ctx_empty:
                    pkg_tools.tools_command(args_empty)
                self.assertIn("must not be empty", str(ctx_empty.exception))

                args_empty_conflict = argparse.Namespace(
                    **{**vars(args_missing_dir), "build_only": None, "prebuilt": str(self.dir / "p"), "grpc_prefix": empty_val}
                )
                with self.assertRaises(pkg_common.Usage) as ctx_empty_conflict:
                    pkg_tools.tools_command(args_empty_conflict)
                self.assertIn("cannot be used together", str(ctx_empty_conflict.exception))

        # CLI regression: --grpc-prefix "" exits with usage code 2 (not fallback).
        p_empty = subprocess.run(
            [sys.executable, str(PACKAGE), "tools", "--grpc-prefix", ""],
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_empty.returncode, 2, (p_empty.stdout, p_empty.stderr))
        self.assertIn("must not be empty", p_empty.stderr)

        # Check configure args and license staging with and without --grpc-prefix on Linux & Windows.
        for windows in (False, True):
            for use_prefix in (True, False):
                with self.subTest(windows=windows, use_prefix=use_prefix):
                    exe = ".exe" if windows else ""
                    suffix = f"{'win' if windows else 'lin'}-{'pfx' if use_prefix else 'fc'}"
                    build = self.dir / f"build-{suffix}"
                    self._make_minimal_build_tree(build, windows=windows)
                    grpc_prefix = self._make_fake_grpc_prefix(f"pfx-{suffix}") if use_prefix else None
                    if not use_prefix:
                        fc_src = build / "_deps" / "grpc-src"
                        for rel in pkg_deps.GRPC_LICENSES:
                            t = fc_src / rel
                            t.parent.mkdir(parents=True, exist_ok=True)
                            t.write_text(f"fc license {rel}\n", encoding="utf-8")

                    recorded_cmds: list[list[str]] = []

                    def fake_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
                        cmd = [str(c) for c in command]
                        recorded_cmds.append(cmd)
                        prog = Path(cmd[0]).name
                        if prog == "gcc" and len(cmd) >= 2 and cmd[1].startswith("-print-file-name="):
                            return subprocess.CompletedProcess(cmd, 0, stdout=f"{self.dir / 'mingw' / 'lib' / cmd[1].split('=', 1)[1]}\n", stderr="")
                        if prog == "cygpath" and len(cmd) >= 3 and cmd[1] == "-u":
                            return subprocess.CompletedProcess(cmd, 0, stdout=f"/ucrt64/lib/{Path(cmd[2]).name}\n", stderr="")
                        if prog == "cygpath" and len(cmd) >= 3 and cmd[1] == "-w":
                            return subprocess.CompletedProcess(cmd, 0, stdout=f"{self.dir / 'msys-lic'}\n", stderr="")
                        if prog == "pacman" and len(cmd) >= 3 and cmd[1] == "-Qqo":
                            return subprocess.CompletedProcess(cmd, 0, stdout="mingw-w64-ucrt-x86_64-gcc-libs\n", stderr="")
                        if prog == "pacman" and len(cmd) >= 3 and cmd[1] == "-Qlq":
                            return subprocess.CompletedProcess(cmd, 0, stdout="/ucrt64/share/licenses/gcc-libs/COPYING\n", stderr="")
                        if prog == "objdump":
                            return subprocess.CompletedProcess(cmd, 0, stdout="        DLL Name: api-ms-win-crt-runtime-l1-1-0.dll\n", stderr="")
                        if prog == "readelf":
                            return subprocess.CompletedProcess(cmd, 0, stdout=" 0x0000000000000001 (NEEDED) Shared library: [libc.so.6]\n", stderr="")
                        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

                    msys_lic = self.dir / "msys-lic"
                    msys_lic.write_text("MinGW\n", encoding="utf-8")
                    (self.dir / "mingw" / "bin").mkdir(parents=True, exist_ok=True)
                    export_dir = self.dir / f"export-{suffix}"
                    args = argparse.Namespace(
                        build_dir=str(build),
                        no_build=False,
                        build_only=str(export_dir),
                        prebuilt=None,
                        grpc_prefix=str(grpc_prefix) if grpc_prefix else None,
                        web=str(self.dir / "unused-web"),
                        client=str(self.dir / "unused-client.mjs"),
                        client_package=None,
                        timeline=str(self.dir / "unused-timeline.js"),
                        out=str(self.dir / "unused-dist"),
                        jobs=2,
                        cmake_arg=None,
                        allow_missing_licenses=False,
                        shared_runtime=False,
                        tag=f"test-{suffix}",
                    )
                    stdout = io.StringIO()
                    with (
                        mock.patch.object(pkg_common, "WINDOWS", windows),
                        mock.patch.object(pkg_common, "PLATFORM", "windows-x86_64" if windows else "linux-x86_64"),
                        mock.patch.object(pkg_common, "EXE", exe),
                        mock.patch.object(pkg_common, "LAUNCHER", f"vehicle_sil_launch{exe}"),
                        mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", f"vehicle_sil_can_bus_simulator{exe}"),
                        mock.patch.object(pkg_common, "ETHERNET_BRIDGE", f"vehicle_sil_ethernet_bridge{exe}"),
                        mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
                        mock.patch.object(pkg_common, "need", lambda tool, why: str(self.dir / "mingw" / "bin" / f"{tool}{exe}")),
                        mock.patch.object(pkg_tools.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, f"{self.dir / 'libstdc++.a'}\n", "")),
                        mock.patch.object(pkg_common.Step, "run", fake_run),
                        contextlib.redirect_stdout(stdout),
                    ):
                        rc = pkg_tools.tools_command(args)

                    self.assertEqual(rc, 0, stdout.getvalue())
                    cfg = next(cmd for cmd in recorded_cmds if cmd[:2] == ["cmake", "-S"])
                    if use_prefix:
                        assert grpc_prefix is not None
                        self.assertIn("-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=OFF", cfg)
                        self.assertIn(f"-DVEHICLE_SIL_GRPC_PREFIX={grpc_prefix.as_posix()}", cfg)
                        self.assertNotIn("-DgRPC_USE_SYSTEMD=OFF", cfg)
                        self.assertNotIn("-DOPENSSL_NO_ASM=ON", cfg)
                        expected_text = f"prebuilt license for {pkg_deps.GRPC_LICENSES[0]}\n"
                    else:
                        self.assertIn("-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=ON", cfg)
                        self.assertIn("-DVEHICLE_SIL_GRPC_PREFIX=", cfg)
                        if windows:
                            self.assertIn("-DOPENSSL_NO_ASM=ON", cfg)
                        else:
                            self.assertIn("-DgRPC_USE_SYSTEMD=OFF", cfg)
                        expected_text = f"fc license {pkg_deps.GRPC_LICENSES[0]}\n"
                    self.assertEqual(
                        (export_dir / "licenses" / "grpc" / pkg_deps.GRPC_LICENSES[0]).read_text(encoding="utf-8"),
                        expected_text,
                    )

    def test_stage_grpc_licenses_reads_cmake_cache_prefix_and_rejects_missing_file(self) -> None:
        prefix = self._make_fake_grpc_prefix("cached-prefix")
        build = self.dir / "cached-build"
        build.mkdir()
        (build / "CMakeCache.txt").write_text(
            f"VEHICLE_SIL_GRPC_PREFIX:PATH={prefix.as_posix()}\n",
            encoding="utf-8",
        )
        out = self.dir / "staged-grpc-licenses"
        pkg_deps.stage_grpc_licenses(build, out)
        for rel in pkg_deps.GRPC_LICENSES:
            self.assertTrue((out / rel).is_file(), f"missing {rel}")

        broken_source = self._make_fake_grpc_prefix("broken-source", skip_rel=pkg_deps.GRPC_LICENSES[0])
        with self.assertRaises(pkg_common.StepFailed) as ctx:
            pkg_deps.stage_grpc_licenses_from_source(broken_source / "licenses" / "grpc", self.dir / "unused-out")
        self.assertIn(pkg_deps.GRPC_LICENSES[0], str(ctx.exception))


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


class ControlOnlyRequirementsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.log_dir = self.dir / "logs"
        self.addCleanup(self.tmp.cleanup)

    def _load_verify_python_module(self):
        script = ROOT / "scripts" / "verify-python.py"
        spec = importlib.util.spec_from_file_location("vehicle_sil_test_verify_python", script)
        module = importlib.util.module_from_spec(spec)
        sys.path.insert(0, str(script.parent))
        try:
            spec.loader.exec_module(module)
        finally:
            sys.path.remove(str(script.parent))
        return module

    def test_python_pyproject_keeps_zero_dependencies_and_declares_grpc_extra(self) -> None:
        import tomllib

        data = tomllib.loads((ROOT / "python" / "pyproject.toml").read_text(encoding="utf-8"))
        project = data["project"]
        self.assertEqual(project["dependencies"], [])
        grpc_extra = project["optional-dependencies"]["grpc"]
        self.assertTrue(any(dep.startswith("grpcio>=") for dep in grpc_extra), grpc_extra)
        self.assertTrue(any(dep.startswith("protobuf>=") for dep in grpc_extra), grpc_extra)

    def test_verify_python_lower_bounds_includes_python_optional_dependencies(self) -> None:
        vp = self._load_verify_python_module()
        bounds = vp.lower_bounds()
        self.assertIn("grpcio", bounds)
        self.assertIn("protobuf", bounds)

        # Conflicting lower bound in python/pyproject.toml is caught by lower_bounds().
        fake_root = self.dir / "repo"
        (fake_root / "python").mkdir(parents=True)
        (fake_root / "pyproject.toml").write_text(
            '[dependency-groups]\ncontrol = ["grpcio>=1.85.0", "protobuf>=7.35.1"]\n',
            encoding="utf-8",
        )
        (fake_root / "python" / "pyproject.toml").write_text(
            '[project]\nname = "vehicle-sil-control"\ndependencies = []\n'
            '[project.optional-dependencies]\ngrpc = ["grpcio>=1.84.0", "protobuf>=7.35.1"]\n',
            encoding="utf-8",
        )
        with mock.patch.object(vp, "ROOT", fake_root):
            with self.assertRaises(ValueError) as ctx:
                vp.lower_bounds()
        self.assertIn("conflicting lower bounds for grpcio", str(ctx.exception))
        self.assertIn("python/pyproject.toml", str(ctx.exception))

        # A package declared only in python/pyproject.toml optional-dependencies is extracted.
        (fake_root / "python" / "pyproject.toml").write_text(
            '[project]\nname = "vehicle-sil-control"\ndependencies = []\n'
            '[project.optional-dependencies]\ngrpc = ["grpcio>=1.85.0", "protobuf>=7.35.1", "extra-only>=2.0.0"]\n',
            encoding="utf-8",
        )
        with mock.patch.object(vp, "ROOT", fake_root):
            extracted = vp.lower_bounds()
        self.assertEqual(extracted["extra-only"], "2.0.0")

    def _run_prebuilt_tools(self, *, windows: bool) -> tuple[Path, list[list[str]]]:
        version = pkg_version.project_version()
        suffix = "win" if windows else "linux"
        exe = ".exe" if windows else ""
        platform = "windows-x86_64" if windows else "linux-x86_64"
        build = self.dir / f"build-pkg-{suffix}"
        prebuilt = self.dir / f"prebuilt-{suffix}"
        (prebuilt / "bin").mkdir(parents=True)
        (prebuilt / "bin" / f"vehicle_sil_launch{exe}").write_bytes(b"MZ-launch" if windows else b"ELF-launch")
        (prebuilt / "bin" / f"vehicle_sil_can_bus_simulator{exe}").write_bytes(b"MZ-can-sim" if windows else b"ELF-can-sim")
        (prebuilt / "bin" / f"vehicle_sil_ethernet_bridge{exe}").write_bytes(b"MZ-eth" if windows else b"ELF-eth")
        (prebuilt / "native").mkdir(parents=True)
        native_name = "vehicle_sil_can_log_c.dll" if windows else "libvehicle_sil_can_log_c.so"
        (prebuilt / "native" / native_name).write_bytes(b"MZ-can-log-c" if windows else b"ELF-can-log-c")
        if not windows:
            (prebuilt / "bin" / "vehicle_sil_socketcan_bridge").write_bytes(b"ELF-can")
        else:
            (prebuilt / "licenses" / "msys2").mkdir(parents=True)
            (prebuilt / "licenses" / "msys2" / "PACKAGES.txt").write_text("gcc-libs\n", encoding="utf-8")
        (prebuilt / "compiler.txt").write_text("GNU\n", encoding="ascii")
        for rel in pkg_deps.GRPC_LICENSES:
            p = prebuilt / "licenses" / "grpc" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"license {rel}\n", encoding="utf-8")

        web_parent = self.dir / f"web-dist-{suffix}"
        web = web_parent / "browser"
        web.mkdir(parents=True)
        (web / "index.html").write_text("<app-root></app-root>\n", encoding="utf-8")
        (web_parent / "3rdpartylicenses.txt").write_text("MIT\n", encoding="utf-8")

        client_dir = self.dir / f"client-{suffix}"
        client_dir.mkdir(parents=True)
        client = client_dir / "vehicle-sil-gui-client.mjs"
        client.write_text("export const createClient = () => {};\n", encoding="utf-8")
        (client_dir / "vehicle-sil-gui-elements.mjs").write_text("export {};\n", encoding="utf-8")
        (client_dir / "vehicle-sil-elements.css").write_text("[hidden] { display: none !important; }\n", encoding="utf-8")
        (client_dir / "panel.d.ts").write_text("export interface DashboardPanelProps {}\n", encoding="utf-8")
        client_pkg = client_dir / f"vehicle-sil-gui-client-{version}.tgz"
        client_pkg.write_bytes(b"tgz")

        timeline_dir = self.dir / f"timeline-{suffix}"
        timeline_dir.mkdir(parents=True)
        timeline = timeline_dir / "vehicle-sil-timeline.js"
        timeline.write_text("// fake timeline bundle\n", encoding="utf-8")

        recorded: list[list[str]] = []

        def fake_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
            cmd = [str(c) for c in command]
            recorded.append(cmd)
            prog = Path(cmd[0]).name
            stdout = ""
            if prog == "uv" and len(cmd) >= 2 and cmd[1] == "export":
                if "--package" in cmd and "vehicle-sil-control" in cmd:
                    stdout = (
                        "grpcio==1.85.1 \\\n    --hash=sha256:aaa\n"
                        "protobuf==7.36.2 \\\n    --hash=sha256:bbb\n"
                        "pyyaml==6.0.3 \\\n    --hash=sha256:eee\n"
                    )
                elif "--package" in cmd and "vehicle-sil-gui" in cmd:
                    stdout = "aiohttp==3.14.5 \\\n    --hash=sha256:ccc\ngrpcio==1.85.1 \\\n    --hash=sha256:aaa\n"
                else:
                    stdout = "grpcio-tools==1.85.1 \\\n    --hash=sha256:ddd\n"
            elif prog == "uv" and len(cmd) >= 2 and cmd[1] == "run":
                out_idx = cmd.index("--out") + 1
                if "vehicle_sil_gui.openapi" in cmd:
                    proto_out = Path(cmd[out_idx])
                    for rel in pkg_common.PROTOCOL_SPECS:
                        dst = proto_out / rel
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        dst.write_text(f"# generated {rel}\n", encoding="utf-8")
                else:
                    gen_dir = Path(cmd[out_idx]) / "vehicle_sil" / "control" / "v1"
                    gen_dir.mkdir(parents=True, exist_ok=True)
                    (gen_dir / "control_pb2.py").write_text("# stub\n", encoding="utf-8")
            elif prog == f"vehicle_sil_launch{exe}" and "version" in cmd:
                stdout = f'{{"vehicle_sil": "{version}", "features": ["control-server"]}}\n'
            elif prog == f"vehicle_sil_can_bus_simulator{exe}" and "--version" in cmd:
                stdout = f"vehicle-sil CAN bus simulator {version} (SIL Kit 4.0.57)\n"
            elif prog == "readelf":
                stdout = " 0x0000000000000001 (NEEDED) Shared library: [libc.so.6]\n"
            elif prog == "objdump":
                if windows:
                    stdout = "        DLL Name: api-ms-win-crt-runtime-l1-1-0.dll\n"
                else:
                    stdout = "0000000000000000 DF *UND* 0000000000000000 GLIBC_2.34 main\n"
            else:
                raise AssertionError(f"unexpected command in stubbed Step.run: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

        args = argparse.Namespace(
            build_dir=str(build),
            no_build=False,
            build_only=None,
            prebuilt=str(prebuilt),
            web=str(web),
            client=str(client),
            client_package=str(client_pkg),
            timeline=str(timeline),
            out=str(self.dir / f"dist-{suffix}"),
            jobs=1,
            cmake_arg=None,
            allow_missing_licenses=False,
            shared_runtime=False,
            tag=f"test-control-reqs-{suffix}",
        )

        stdout = io.StringIO()
        with (
            mock.patch.object(pkg_common, "WINDOWS", windows),
            mock.patch.object(pkg_common, "PLATFORM", platform),
            mock.patch.object(pkg_common, "EXE", exe),
            mock.patch.object(pkg_common, "LAUNCHER", f"vehicle_sil_launch{exe}"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", f"vehicle_sil_can_bus_simulator{exe}"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", f"vehicle_sil_ethernet_bridge{exe}"),
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
            mock.patch.object(pkg_verify, "check_bridge_alone", lambda s, b, v: "eth ok"),
            mock.patch.object(pkg_verify, "check_socketcan_bridge_alone", lambda s, b, v: "can ok"),
            mock.patch.object(pkg_deps, "stage_licenses", lambda *a, **kw: None),
            mock.patch.object(pkg_common.Step, "run", fake_run),
            contextlib.redirect_stdout(stdout),
        ):
            top, _ = pkg_common.names(version)
            rc = pkg_tools.tools_command(args)

        self.assertEqual(rc, 0, stdout.getvalue())
        return build / "stage" / top, recorded

    def test_tools_prebuilt_exports_stages_control_requirements_and_renders_readme(self) -> None:
        stage, recorded = self._run_prebuilt_tools(windows=False)
        self.assertTrue(
            any(
                Path(cmd[0]).name == "uv"
                and "export" in cmd
                and "--package" in cmd
                and "vehicle-sil-control" in cmd
                and "grpc" in cmd
                and "yaml" in cmd
                and cmd.count("--extra") >= 2
                for cmd in recorded
            ),
            recorded,
        )

        gui_reqs = (stage / "python" / "requirements.txt").read_text(encoding="utf-8")
        ctl_reqs = (stage / "python" / "requirements-control.txt").read_text(encoding="utf-8")
        self.assertIn("aiohttp==3.14.5", gui_reqs)
        self.assertIn("grpcio==1.85.1", ctl_reqs)
        self.assertIn("protobuf==7.36.2", ctl_reqs)
        self.assertIn("pyyaml==6.0.3", ctl_reqs)
        self.assertNotIn("aiohttp", ctl_reqs)

        readme = (stage / "README.md").read_text(encoding="utf-8")
        self.assertTrue((stage / "bin" / "vehicle_sil_can_bus_simulator").is_file())
        self.assertIn("| `bin/vehicle_sil_can_bus_simulator` |", readme)
        self.assertIn("requirements-control.txt", readme)
        self.assertIn("PYTHONPATH=<tools>/python uv run --no-project --no-build", readme)
        self.assertIn(f"--python '{pkg_common.python_versions()}'", readme)
        self.assertIn("PYTHONPATH=<tools>/python python3 -S your_launcher_script.py", readme)
        self.assertNotIn('set "PYTHONPATH=', readme)
        self.assertIn("Launch", readme)
        self.assertIn("Serve", readme)
        self.assertIn("control-metrics.schema.json", readme)
        self.assertIn("project.schema.json", readme)
        staged_cm = stage / "schema" / "control-metrics.schema.json"
        self.assertTrue(staged_cm.is_file(), "control-metrics.schema.json should be staged in <tools>/schema/")
        self.assertEqual(
            staged_cm.read_text(encoding="utf-8"),
            (ROOT / "schema" / "control-metrics.schema.json").read_text(encoding="utf-8"),
        )
        staged_proj = stage / "schema" / "project.schema.json"
        self.assertTrue(staged_proj.is_file(), "project.schema.json should be staged in <tools>/schema/")
        self.assertEqual(
            staged_proj.read_text(encoding="utf-8"),
            (ROOT / "schema" / "project.schema.json").read_text(encoding="utf-8"),
        )
        expected_template_schemas = {Path(rel).name for rel in pkg_common.ARCHIVE_SCHEMAS}
        self.assertEqual(len(expected_template_schemas), 9)
        self.assertEqual(set(pkg_common.TEMPLATE_SCHEMAS), expected_template_schemas)
        self.assertIn(
            "timeline.schema.json",
            pkg_common.TEMPLATE_SCHEMAS,
            "timeline.schema.json must be staged into template/schema/",
        )
        self.assertIn(
            "control-metrics.schema.json",
            pkg_common.TEMPLATE_SCHEMAS,
            "control-metrics.schema.json must be staged into template/schema/",
        )
        self.assertIn(
            "project.schema.json",
            pkg_common.TEMPLATE_SCHEMAS,
            "project.schema.json must be staged into template/schema/",
        )
        # Generated protocol specs and built timeline bundle are staged cleanly from build outputs.
        self.assertTrue(
            any("vehicle_sil_gui.openapi" in cmd and "--write" in cmd and "--out" in cmd for cmd in recorded),
            recorded,
        )
        for rel in pkg_common.PROTOCOL_SPECS:
            self.assertTrue((stage / "protocol" / rel).is_file(), f"missing staged protocol/{rel}")
        self.assertEqual(
            pkg_common.CLIENT_BUNDLES,
            (
                "vehicle-sil-gui-client.mjs",
                "vehicle-sil-gui-elements.mjs",
                "vehicle-sil-elements.css",
                "panel.d.ts",
            ),
        )
        for bundle_name in pkg_common.CLIENT_BUNDLES:
            py_bundle = stage / "python" / "vehicle_sil_gui" / "client" / bundle_name
            cli_bundle = stage / "client" / bundle_name
            self.assertTrue(py_bundle.is_file(), f"missing staged python/vehicle_sil_gui/client/{bundle_name}")
            self.assertTrue(cli_bundle.is_file(), f"missing staged client/{bundle_name}")
            self.assertEqual(py_bundle.read_bytes(), cli_bundle.read_bytes())
        for staged_tl in (
            stage / "python" / "vehicle_sil_gui" / "timeline" / "vehicle-sil-timeline.js",
            stage / "client" / "vehicle-sil-timeline.js",
        ):
            self.assertEqual(staged_tl.read_text(encoding="utf-8"), "// fake timeline bundle\n")
        version = pkg_version.project_version()
        blob_prefix = f"https://github.com/rahanahu/vehicle-sil/blob/v{version}/"
        for starter_readme, custom_doc in (
            ("README.md", "docs/gui-custom-screen.md"),
            ("README.ja.md", "docs/ja/gui-custom-screen.md"),
        ):
            starter_text = (stage / "gui_starter" / starter_readme).read_text(encoding="utf-8")
            self.assertNotIn("](../../", starter_text, f"{starter_readme} still contains broken repo-relative links")
            self.assertIn("https://github.com/rahanahu/vehicle-sil/blob/v", starter_text)
            self.assertIn(f"]({blob_prefix}{custom_doc}#", starter_text)
        for client_readme, protocol_doc, gui_doc, custom_doc in (
            ("README.md", "gui/protocol/README.md", "docs/gui.md", "docs/gui-custom-screen.md"),
            ("README.ja.md", "gui/protocol/README.ja.md", "docs/ja/gui.md", "docs/ja/gui-custom-screen.md"),
        ):
            staged_readme = stage / "client" / client_readme
            self.assertTrue(staged_readme.is_file(), f"missing staged client/{client_readme}")
            client_text = staged_readme.read_text(encoding="utf-8")
            self.assertNotIn("](../", client_text, f"client/{client_readme} still contains repo-relative '../' links")
            self.assertIn(f"]({blob_prefix}{protocol_doc})", client_text)
            self.assertIn(f"]({blob_prefix}{gui_doc}", client_text)
            self.assertIn(f"]({blob_prefix}{custom_doc}", client_text)
            self.assertIn(f"]({blob_prefix}examples/gui_client/)", client_text)
        self.assertIn("client/README.md", readme)
        self.assertIn("README.ja.md", readme)
        # Escaping relative links fail loudly with StepFailed.
        bad_dir = self.dir / "bad-readme"
        bad_dir.mkdir()
        (bad_dir / "README.md").write_text("[outside](../../../outside.md)\n", encoding="utf-8")
        with self.assertRaises(pkg_common.StepFailed):
            pkg_tools._rewrite_packaged_readmes(bad_dir, "gui/client", version)

        # copy_template() stages all canonical schemas without tracked template/schema/ copies.
        staged_tpl = self.dir / "copied-template"
        pkg_tools.copy_template(staged_tpl)
        self.assertTrue((staged_tpl / "vehicle-sil.yaml").is_file())
        self.assertEqual(
            {p.name for p in (staged_tpl / "schema").iterdir()},
            set(pkg_common.TEMPLATE_SCHEMAS),
        )
        for name, src in pkg_common.TEMPLATE_SCHEMAS.items():
            self.assertEqual((staged_tpl / "schema" / name).read_bytes(), src.read_bytes())

    def test_tools_prebuilt_windows_renders_cmd_python_commands(self) -> None:
        stage, _ = self._run_prebuilt_tools(windows=True)
        self.assertTrue((stage / "bin" / "vehicle_sil_can_bus_simulator.exe").is_file())
        readme = (stage / "README.md").read_text(encoding="utf-8")
        self.assertIn("| `bin/vehicle_sil_can_bus_simulator.exe` |", readme)
        py_ver = pkg_common.python_versions()
        self.assertIn('set "PYTHONPATH=<tools>\\python"', readme)
        self.assertIn(
            f'uv run --no-project --no-build --managed-python --python "{py_ver}" '
            r"--with-requirements <tools>\python\requirements-control.txt python -P your_script.py",
            readme,
        )
        self.assertIn("python -S your_launcher_script.py", readme)
        self.assertNotIn("python3 -S", readme)
        self.assertNotIn(f"--python '{py_ver}'", readme)
        self.assertNotIn("PYTHONPATH=<tools>/python uv run", readme)

    def test_tools_archives_can_bus_simulator_and_rejects_missing_prebuilt(self) -> None:
        import tarfile
        import zipfile

        version = pkg_version.project_version()
        for windows in (False, True):
            with self.subTest(windows=windows):
                exe = ".exe" if windows else ""
                stage, recorded = self._run_prebuilt_tools(windows=windows)
                self.assertTrue(
                    any(
                        Path(cmd[0]).name == f"vehicle_sil_can_bus_simulator{exe}" and "--version" in cmd
                        for cmd in recorded
                    ),
                    recorded,
                )
                if windows:
                    top = f"vehicle-sil-tools-{version}-windows-x86_64"
                    self.assertTrue(
                        (stage / "python" / "vehicle_sil_control" / "_native" / "vehicle_sil_can_log_c.dll").is_file()
                    )
                    self.assertFalse((stage / "bin" / "vehicle_sil_can_log_c.dll").exists())
                    with zipfile.ZipFile(self.dir / "dist-win" / f"{top}.zip") as zf:
                        self.assertIn(f"{top}/bin/vehicle_sil_can_bus_simulator.exe", zf.namelist())
                        self.assertIn(
                            f"{top}/python/vehicle_sil_control/can_export.py",
                            zf.namelist(),
                        )
                        self.assertIn(
                            f"{top}/python/vehicle_sil_control/_native/vehicle_sil_can_log_c.dll",
                            zf.namelist(),
                        )
                        self.assertNotIn(f"{top}/bin/vehicle_sil_can_log_c.dll", zf.namelist())
                else:
                    top = f"vehicle-sil-tools-{version}-linux-x86_64"
                    self.assertTrue(
                        (stage / "python" / "vehicle_sil_control" / "_native" / "libvehicle_sil_can_log_c.so").is_file()
                    )
                    self.assertFalse((stage / "bin" / "libvehicle_sil_can_log_c.so").exists())
                    self.assertTrue(
                        any(
                            Path(cmd[0]).name == "readelf" and cmd[-1].endswith("vehicle_sil_can_bus_simulator")
                            for cmd in recorded
                        ),
                        recorded,
                    )
                    self.assertTrue(
                        any(
                            Path(cmd[0]).name == "readelf" and cmd[-1].endswith("libvehicle_sil_can_log_c.so")
                            for cmd in recorded
                        ),
                        recorded,
                    )
                    with tarfile.open(self.dir / "dist-linux" / f"{top}.tar.gz", "r:gz") as tf:
                        self.assertIn(f"{top}/bin/vehicle_sil_can_bus_simulator", tf.getnames())
                        self.assertIn(
                            f"{top}/python/vehicle_sil_control/can_export.py",
                            tf.getnames(),
                        )
                        self.assertIn(
                            f"{top}/python/vehicle_sil_control/_native/libvehicle_sil_can_log_c.so",
                            tf.getnames(),
                        )
                        self.assertNotIn(f"{top}/bin/libvehicle_sil_can_log_c.so", tf.getnames())

        # Missing vehicle_sil_can_bus_simulator in --prebuilt raises Usage.
        prebuilt_missing = self.dir / "prebuilt-missing-sim"
        (prebuilt_missing / "bin").mkdir(parents=True)
        (prebuilt_missing / "bin" / "vehicle_sil_launch").write_bytes(b"ELF")
        (prebuilt_missing / "bin" / "vehicle_sil_ethernet_bridge").write_bytes(b"ELF")
        (prebuilt_missing / "bin" / "vehicle_sil_socketcan_bridge").write_bytes(b"ELF")
        (prebuilt_missing / "native").mkdir(parents=True)
        (prebuilt_missing / "native" / "libvehicle_sil_can_log_c.so").write_bytes(b"ELF")
        (prebuilt_missing / "compiler.txt").write_text("GNU\n", encoding="ascii")
        for rel in pkg_deps.GRPC_LICENSES:
            p = prebuilt_missing / "licenses" / "grpc" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("MIT\n", encoding="utf-8")

        web_parent = self.dir / "web-missing-sim"
        web = web_parent / "browser"
        web.mkdir(parents=True)
        (web / "index.html").write_text("<app-root></app-root>\n", encoding="utf-8")
        (web_parent / "3rdpartylicenses.txt").write_text("MIT\n", encoding="utf-8")
        client_dir = self.dir / "client-missing-sim"
        client_dir.mkdir(parents=True)
        client = client_dir / "vehicle-sil-gui-client.mjs"
        client.write_text("export {};\n", encoding="utf-8")
        (client_dir / "vehicle-sil-gui-elements.mjs").write_text("export {};\n", encoding="utf-8")
        (client_dir / "vehicle-sil-elements.css").write_text("[hidden] { display: none !important; }\n", encoding="utf-8")
        (client_dir / "panel.d.ts").write_text("export interface DashboardPanelProps {}\n", encoding="utf-8")
        client_pkg = client_dir / f"vehicle-sil-gui-client-{version}.tgz"
        client_pkg.write_bytes(b"tgz")
        timeline = client_dir / "vehicle-sil-timeline.js"
        timeline.write_text("// tl\n", encoding="utf-8")

        args = argparse.Namespace(
            build_dir=str(self.dir / "build-missing-sim"),
            no_build=False,
            build_only=None,
            prebuilt=str(prebuilt_missing),
            web=str(web),
            client=str(client),
            client_package=str(client_pkg),
            timeline=str(timeline),
            out=str(self.dir / "dist-missing-sim"),
            jobs=1,
            cmake_arg=None,
            allow_missing_licenses=False,
            shared_runtime=False,
            tag="test-missing-sim",
        )
        with (
            mock.patch.object(pkg_common, "WINDOWS", False),
            mock.patch.object(pkg_common, "PLATFORM", "linux-x86_64"),
            mock.patch.object(pkg_common, "EXE", ""),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge"),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
        ):
            with self.assertRaises(pkg_common.Usage) as ctx:
                pkg_tools.tools_command(args)
        self.assertIn("vehicle_sil_can_bus_simulator", str(ctx.exception))

        # Missing native/libvehicle_sil_can_log_c.so in --prebuilt also raises Usage.
        (prebuilt_missing / "bin" / "vehicle_sil_can_bus_simulator").write_bytes(b"ELF")
        (prebuilt_missing / "native" / "libvehicle_sil_can_log_c.so").unlink()

        # Missing sibling client bundle (e.g. panel.d.ts or vehicle-sil-elements.css) also raises Usage.
        (client_dir / "panel.d.ts").unlink()
        with (
            mock.patch.object(pkg_common, "WINDOWS", False),
            mock.patch.object(pkg_common, "PLATFORM", "linux-x86_64"),
            mock.patch.object(pkg_common, "EXE", ""),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge"),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
        ):
            with self.assertRaises(pkg_common.Usage) as ctx_bundle:
                pkg_tools.tools_command(args)
        self.assertIn("panel.d.ts", str(ctx_bundle.exception))
        (client_dir / "panel.d.ts").write_text("export interface DashboardPanelProps {}\n", encoding="utf-8")
        with (
            mock.patch.object(pkg_common, "WINDOWS", False),
            mock.patch.object(pkg_common, "PLATFORM", "linux-x86_64"),
            mock.patch.object(pkg_common, "EXE", ""),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge"),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
        ):
            with self.assertRaises(pkg_common.Usage) as ctx_native:
                pkg_tools.tools_command(args)
        self.assertIn("libvehicle_sil_can_log_c.so", str(ctx_native.exception))

    def test_verify_command_checks_control_requirements_and_stdlib_import(self) -> None:
        source = read_package_sources()
        self.assertIn('"python/requirements-control.txt"', source)
        self.assertIn('"schema/control-metrics.schema.json"', source)
        self.assertIn('tools / "python" / "requirements-control.txt"', source)
        self.assertIn('sys.executable, "-S", "-P", "-c"', source)
        self.assertIn('sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "timeline", "--help"', source)
        self.assertIn("from vehicle_sil_control import Serve, RunHandle, ServeError, Launch, LaunchError, control_address", source)
        self.assertIn("from vehicle_sil_control import Timeline, TimelineError, diff_timelines, decode_j1939_id", source)
        self.assertIn("SimTime, ms, ns, s, check_config, CheckResult", source)
        self.assertIn('for gui_only in ("aiohttp", "pydantic"):', source)
        self.assertIn('re.search(r"(?mi)^pyyaml==", control_reqs)', source)
        self.assertIn("expect_can", source)
        self.assertIn('"timeline", "j1939"', source)
        self.assertIn('"--detail"', source)
        self.assertIn('"timeline", "export"', source)
        self.assertIn("CanCodecRegistry", source)

    def test_user_skills_frontmatter_and_staging_exclude_developer_skills(self) -> None:
        import re
        import tarfile
        import zipfile

        self.assertEqual(
            pkg_common.USER_SKILLS,
            ("vehicle-sil-scenarios", "vehicle-sil-debug", "vehicle-sil-probe", "vehicle-sil-ecu"),
        )
        for skill in pkg_common.USER_SKILLS:
            src_dir = ROOT / "skills" / skill
            src_md = src_dir / "SKILL.md"
            self.assertTrue(src_dir.is_dir())
            self.assertFalse(src_dir.is_symlink())
            self.assertTrue(src_md.is_file())
            self.assertFalse(src_md.is_symlink())
            self.assertEqual([p for p in src_dir.rglob("*") if p.is_symlink()], [])
            text = src_md.read_text(encoding="utf-8")
            fm = re.match(r"^---\n(.*?)\n---\n", text, re.DOTALL)
            self.assertIsNotNone(fm, f"{skill}/SKILL.md missing YAML frontmatter")
            assert fm is not None
            self.assertRegex(fm.group(1), rf"(?m)^name:\s*{re.escape(skill)}\s*$")
            self.assertRegex(fm.group(1), r"(?m)^description:\s*\S+")

        version = pkg_version.project_version()
        for windows in (False, True):
            with self.subTest(windows=windows):
                stage, _ = self._run_prebuilt_tools(windows=windows)
                skills_dir = stage / "skills"
                self.assertTrue(skills_dir.is_dir())
                self.assertEqual(sorted(p.name for p in skills_dir.iterdir()), sorted(pkg_common.USER_SKILLS))
                for forbidden in ("agent-prompt-design", "run-challenge"):
                    self.assertFalse((skills_dir / forbidden).exists())
                for skill in pkg_common.USER_SKILLS:
                    dst_dir = skills_dir / skill
                    dst_md = dst_dir / "SKILL.md"
                    self.assertFalse(dst_dir.is_symlink())
                    self.assertTrue(dst_md.is_file())
                    self.assertFalse(dst_md.is_symlink())
                    self.assertEqual([p for p in dst_dir.rglob("*") if p.is_symlink()], [])
                    self.assertEqual(
                        dst_md.read_bytes(),
                        (ROOT / "skills" / skill / "SKILL.md").read_bytes(),
                    )
                if windows:
                    top = f"vehicle-sil-tools-{version}-windows-x86_64"
                    with zipfile.ZipFile(self.dir / "dist-win" / f"{top}.zip") as zf:
                        names = set(zf.namelist())
                        symlinks = [
                            i.filename for i in zf.infolist()
                            if (i.external_attr >> 16) & 0o170000 == 0o120000
                        ]
                    self.assertEqual(symlinks, [])
                else:
                    top = f"vehicle-sil-tools-{version}-linux-x86_64"
                    with tarfile.open(self.dir / "dist-linux" / f"{top}.tar.gz", "r:gz") as tf:
                        members = tf.getmembers()
                        names = {m.name for m in members}
                        self.assertEqual([m.name for m in members if m.issym() or m.islnk()], [])
                for skill in pkg_common.USER_SKILLS:
                    self.assertIn(f"{top}/skills/{skill}/SKILL.md", names)
                for forbidden in ("agent-prompt-design", "run-challenge"):
                    self.assertFalse(any(f"/skills/{forbidden}" in n for n in names))
                readme = (stage / "README.md").read_text(encoding="utf-8")
                self.assertIn("| `skills/` |", readme)
                self.assertIn(".agents/skills/", readme)
                self.assertIn(".claude/skills/", readme)
                self.assertIn("docs/ai-workflow.md", readme)

        source = read_package_sources()
        self.assertIn("common.USER_SKILLS", source)
        self.assertIn("agent-prompt-design", source)
        self.assertIn("run-challenge", source)

    def test_gui_wrappers_enable_utf8_mode_and_clear_cmd_errorlevel(self) -> None:
        self.assertTrue(pkg_templates.SH_WRAPPER.isascii())
        self.assertTrue(pkg_templates.CMD_WRAPPER.isascii())
        self.assertIn('python -X utf8 -P -m vehicle_sil_gui "$@"', pkg_templates.SH_WRAPPER)
        self.assertIn('"$python" -X utf8 -P -c \'import aiohttp, pydantic, yaml\'', pkg_templates.SH_WRAPPER)
        self.assertIn('exec "$python" -X utf8 -P -m vehicle_sil_gui "$@"', pkg_templates.SH_WRAPPER)

        cmd_lines = pkg_templates.CMD_WRAPPER.splitlines()
        setlocal_idx = cmd_lines.index("setlocal")
        self.assertEqual(cmd_lines[setlocal_idx + 1], 'set "ERRORLEVEL="')
        self.assertIn("python -X utf8 -P -m vehicle_sil_gui %*", pkg_templates.CMD_WRAPPER)
        self.assertIn('"%VEHICLE_SIL_PYTHON%" -X utf8 -P -c "import aiohttp, pydantic, yaml"', pkg_templates.CMD_WRAPPER)
        self.assertIn('"%VEHICLE_SIL_PYTHON%" -X utf8 -P -m vehicle_sil_gui %*', pkg_templates.CMD_WRAPPER)

        stage_win, _ = self._run_prebuilt_tools(windows=True)
        staged_cmd = (stage_win / "bin" / "vehicle-sil-gui.cmd").read_bytes()
        self.assertIn(b'set "ERRORLEVEL="\r\n', staged_cmd)
        self.assertIn(b"python -X utf8 -P -m vehicle_sil_gui %*\r\n", staged_cmd)
        staged_sh = (stage_win / "bin" / "vehicle-sil-gui").read_text(encoding="ascii")
        self.assertIn('python -X utf8 -P -m vehicle_sil_gui "$@"', staged_sh)

        self.assertTrue(pkg_templates.CONTROL_SH_WRAPPER.isascii())
        self.assertTrue(pkg_templates.CONTROL_CMD_WRAPPER.isascii())
        staged_ctl_cmd = (stage_win / "bin" / "vehicle-sil-control.cmd").read_bytes()
        self.assertIn(b'set "ERRORLEVEL="\r\n', staged_ctl_cmd)
        self.assertIn(b"-S -P -m vehicle_sil_control %*\r\n", staged_ctl_cmd)
        self.assertIn(b"if [%1]==[] goto arg_done\r\n", staged_ctl_cmd)
        self.assertIn(b"call :try_python && goto run_full\r\n", staged_ctl_cmd)
        self.assertIn(b"Run: python3 get_tools.py --setup-venv", staged_ctl_cmd)
        staged_ctl_sh = (stage_win / "bin" / "vehicle-sil-control").read_text(encoding="ascii")
        self.assertIn('exec "$py" -S -P -m vehicle_sil_control "$@"', staged_ctl_sh)
        self.assertIn("Run: python3 get_tools.py --setup-venv", staged_ctl_sh)

        # Wrapper subcommand parity: neither POSIX nor CMD keeps nonexistent `can-log`, and both
        # classify the exact same stdlib, YAML, and gRPC subcommands.
        self.assertNotIn("can-log", pkg_templates.CONTROL_SH_WRAPPER)
        self.assertNotIn("can-log", pkg_templates.CONTROL_CMD_WRAPPER)
        sh_stdlib_m = re.search(r'case "\$subcmd" in\s+([^\n)]+)\)\s+use_stdlib=1', pkg_templates.CONTROL_SH_WRAPPER)
        self.assertIsNotNone(sh_stdlib_m)
        sh_stdlib = {tok.strip('"') for tok in sh_stdlib_m.group(1).split("|")}
        cmd_stdlib = set(re.findall(r'if "%VSIL_SUBCMD%"=="([^"]+)" set "VSIL_STDLIB=1"', pkg_templates.CONTROL_CMD_WRAPPER))
        if 'not defined VSIL_SUBCMD set "VSIL_STDLIB=1"' in pkg_templates.CONTROL_CMD_WRAPPER:
            cmd_stdlib.add("")
        self.assertEqual(sh_stdlib, {"", "timeline", "-h", "--help", "--version"})
        self.assertEqual(cmd_stdlib, sh_stdlib)

        sh_grpc_m = re.search(r'case "\$subcmd" in\s+([^\n)]+)\)\s+need_grpc=1', pkg_templates.CONTROL_SH_WRAPPER)
        cmd_grpc_m = re.search(r'for %%S in \(([^)]+)\) do \(\s+if "%VSIL_SUBCMD%"=="%%S" set "VSIL_NEED_GRPC=1"', pkg_templates.CONTROL_CMD_WRAPPER)
        self.assertIsNotNone(sh_grpc_m)
        self.assertIsNotNone(cmd_grpc_m)
        self.assertEqual(set(sh_grpc_m.group(1).split("|")), set(cmd_grpc_m.group(1).split()))
        self.assertIn('"$subcmd" = "migrate-check"', pkg_templates.CONTROL_SH_WRAPPER)
        self.assertIn('if "%VSIL_SUBCMD%"=="migrate-check" set "VSIL_NEED_YAML=1"', pkg_templates.CONTROL_CMD_WRAPPER)

    def test_control_wrapper_routing_and_missing_deps(self) -> None:
        import os
        import shutil
        import stat

        stage, _ = self._run_prebuilt_tools(windows=False)
        wrapper = stage / "bin" / "vehicle-sil-control"
        self.assertTrue(wrapper.is_file())
        if os.name != "nt":
            self.assertTrue(wrapper.stat().st_mode & stat.S_IXUSR)

        sh_exe = shutil.which("sh") or "/bin/sh"
        run_wrapper = [sh_exe, str(wrapper)] if os.name == "nt" else [str(wrapper)]

        # Fake `python3` checking FAKE_HAS_YAML and FAKE_HAS_GRPC per requested import.
        fake_bin = self.dir / "fake-bin"
        fake_bin.mkdir()
        log_file = self.dir / "py-calls.log"
        fake_py = fake_bin / "python3"
        fake_py.write_text(
            "#!/bin/sh\n"
            f'log="{log_file.as_posix()}"\n'
            'printf "PY=%s|PYTHONPATH=%s|ARGS=%s\\n" "$0" "${PYTHONPATH:-}" "$*" >> "$log"\n'
            'if [ "${1:-}" = "-P" ] && [ "${2:-}" = "-c" ]; then\n'
            '  case "${3:-}" in\n'
            '    *yaml*) [ "${FAKE_HAS_YAML:-0}" = "1" ] || exit 1 ;;\n'
            '  esac\n'
            '  case "${3:-}" in\n'
            '    *grpc*) [ "${FAKE_HAS_GRPC:-0}" = "1" ] || exit 1 ;;\n'
            '  esac\n'
            '  exit 0\n'
            'fi\n'
            'exit 0\n',
            encoding="utf-8",
            newline="\n",
        )
        fake_py.chmod(0o755)

        project_dir = self.dir / "proj-wrapper"
        project_dir.mkdir()
        venv_py = project_dir / ".venv" / "bin" / "python"
        venv_py.parent.mkdir(parents=True)
        venv_py.write_text(
            "#!/bin/sh\n"
            f'log="{log_file.as_posix()}"\n'
            'printf "VENV=%s|PYTHONPATH=%s|ARGS=%s\\n" "$0" "${PYTHONPATH:-}" "$*" >> "$log"\n'
            'if [ "${1:-}" = "-P" ] && [ "${2:-}" = "-c" ]; then exit 0; fi\n'
            'exit 0\n',
            encoding="utf-8",
            newline="\n",
        )
        venv_py.chmod(0o755)

        unrelated_cwd = self.dir / "unrelated-cwd"
        unrelated_venv_py = unrelated_cwd / ".venv" / "bin" / "python"
        unrelated_venv_py.parent.mkdir(parents=True)
        unrelated_venv_py.write_text(
            "#!/bin/sh\n"
            f'log="{log_file.as_posix()}"\n'
            'printf "UNRELATED=%s|ARGS=%s\\n" "$0" "$*" >> "$log"\n'
            'exit 1\n',
            encoding="utf-8",
            newline="\n",
        )
        unrelated_venv_py.chmod(0o755)

        if os.name == "nt":
            path_entries = [str(fake_bin), str(Path(sh_exe).parent), os.environ.get("SystemRoot", r"C:\Windows") + r"\System32"]
            base_env = {"PATH": os.pathsep.join(path_entries), "FAKE_HAS_YAML": "0", "FAKE_HAS_GRPC": "0"}
        else:
            base_env = {"PATH": f"{fake_bin}:/usr/bin:/bin", "FAKE_HAS_YAML": "0", "FAKE_HAS_GRPC": "0"}
        expected_py_dir = os.path.normcase(str((stage / "python").resolve()))

        # 1. Offline subcommands, empty args, and --help/-h without .yaml/.yml use `python3 -S -P`.
        for args in (
            [],
            ["timeline", "summary", "a.timeline.json"],
            ["--server", "127.0.0.1:8510", "timeline", "--help"],
            ["timeline", "can", "--help"],
            ["migrate-check", "--help"],
            ["can", "--help"],
            ["-h"],
            ["--help"],
            ["--version"],
            ["--bogus"],
        ):
            log_file.write_text("", encoding="utf-8")
            p = subprocess.run([*run_wrapper, *args], cwd=self.dir, env=base_env, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"{args}: {p.stderr}")
            line = log_file.read_text(encoding="utf-8").strip()
            fields = dict(part.split("=", 1) for part in line.split("|"))
            self.assertEqual(os.path.normcase(str(Path(fields["PYTHONPATH"]).resolve())), expected_py_dir)
            self.assertIn("|ARGS=-S -P -m vehicle_sil_control", line)

        # Nonexistent `can-log` does not hit the `-S -P` stdlib shortcut.
        log_file.write_text("", encoding="utf-8")
        p = subprocess.run([*run_wrapper, "can-log"], cwd=self.dir, env=base_env, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertNotIn("-S -P -m", log_file.read_text(encoding="utf-8"))

        # 2. `.yaml`/`.yml` on timeline or non-offline subcommands without .venv and without required pkg exit 2 with hint.
        for args in (
            ["timeline", "j1939", "a.timeline.json", "--codec", "net=bus.yaml"],
            ["timeline", "j1939", "a.timeline.json", "--codec", "BUS.YML"],
            ["migrate-check", "simulation.yaml"],
            ["migrate-check", "dir/"],
            ["can", "--summary"],
            ["j1939", "--pgn", "0xFF10"],
        ):
            log_file.write_text("", encoding="utf-8")
            p = subprocess.run([*run_wrapper, *args], cwd=self.dir, env=base_env, capture_output=True, text=True)
            self.assertNotEqual(p.returncode, 0, f"{args} should fail without required deps")
            self.assertIn("Run: python3 get_tools.py --setup-venv", p.stderr)
            self.assertNotIn("-S -P -m", log_file.read_text(encoding="utf-8"))

        # 3. PyYAML-only works for migrate-check and timeline+--codec .yaml, but fails on live gRPC subcommands.
        yaml_only_env = {**base_env, "FAKE_HAS_YAML": "1"}
        for args in (["migrate-check", "dir/"], ["timeline", "j1939", "a.timeline.json", "--codec", "bus.yaml"]):
            p = subprocess.run([*run_wrapper, *args], cwd=self.dir, env=yaml_only_env, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"yaml-only {args}: {p.stderr}")
        p = subprocess.run([*run_wrapper, "can", "--summary"], cwd=self.dir, env=yaml_only_env,
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 2)
        self.assertIn("Run: python3 get_tools.py --setup-venv", p.stderr)

        # 4. gRPC-only works for live peers/can without .yaml, but fails on migrate-check or --codec .yaml.
        grpc_only_env = {**base_env, "FAKE_HAS_GRPC": "1"}
        for args in (["peers"], ["can", "--summary"]):
            p = subprocess.run([*run_wrapper, *args], cwd=self.dir, env=grpc_only_env, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"grpc-only {args}: {p.stderr}")
        for args in (["migrate-check", "dir/"], ["can", "--codec", "bus.yaml"]):
            p = subprocess.run([*run_wrapper, *args], cwd=self.dir, env=grpc_only_env, capture_output=True, text=True)
            self.assertEqual(p.returncode, 2)
            self.assertIn("Run: python3 get_tools.py --setup-venv", p.stderr)

        # 5. With nearby .venv present, non-offline and YAML-codec runs use .venv Python with -P (no -S).
        for args in (
            ["timeline", "j1939", "a.timeline.json", "--codec", "bus.yaml"],
            ["migrate-check", "simulation.yaml"],
            ["can", "--summary"],
        ):
            log_file.write_text("", encoding="utf-8")
            p = subprocess.run([*run_wrapper, *args], cwd=project_dir, env=base_env, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"{args}: {p.stderr}")
            lines = log_file.read_text(encoding="utf-8").splitlines()
            self.assertTrue(any("VENV=" in ln and "|ARGS=-P -m vehicle_sil_control " in ln for ln in lines), lines)
            self.assertFalse(any("-S -P -m" in ln for ln in lines), lines)

        # 6. An unrelated $PWD/.venv lacking required deps falls through to system python3 (or project .venv).
        env_both = {**base_env, "FAKE_HAS_YAML": "1", "FAKE_HAS_GRPC": "1"}
        log_file.write_text("", encoding="utf-8")
        p = subprocess.run([*run_wrapper, "can", "--summary"], cwd=unrelated_cwd, env=env_both,
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        lines = log_file.read_text(encoding="utf-8").splitlines()
        self.assertTrue(any("UNRELATED=" in ln for ln in lines), lines)
        self.assertTrue(any("PY=" in ln and "|ARGS=-P -m vehicle_sil_control can --summary" in ln for ln in lines), lines)

        # 7. On Windows, also execute the staged .cmd wrapper directly with cmd.exe.
        if os.name == "nt":
            stage_win, _ = self._run_prebuilt_tools(windows=True)
            cmd_wrapper = stage_win / "bin" / "vehicle-sil-control.cmd"
            win_env = dict(os.environ, VEHICLE_SIL_PYTHON=sys.executable)
            win_env.pop("PYTHONPATH", None)
            p_help = subprocess.run(
                ["cmd", "/c", str(cmd_wrapper), "--token", "", "timeline", "--help"],
                cwd=self.dir, env=win_env, capture_output=True, text=True,
            )
            self.assertEqual(p_help.returncode, 0, p_help.stderr)
            self.assertIn("timeline", p_help.stdout)

    def test_template_zip_preserves_dotfiles_and_rejects_missing_dotfiles(self) -> None:
        import zipfile

        version = pkg_version.project_version()
        out_dir = self.dir / "tpl-dist"
        out_dir.mkdir()
        (out_dir / f"vehicle-sil-tools-{version}-linux-x86_64.tar.gz").write_bytes(b"linux")
        (out_dir / f"vehicle-sil-tools-{version}-windows-x86_64.zip").write_bytes(b"win")
        (out_dir / pkg_common.client_package_path(version).name).write_bytes(b"client")

        with (
            mock.patch.object(pkg_version, "version_problems", return_value=[]),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            rc = pkg_tools.template_command(argparse.Namespace(out=str(out_dir)))
        self.assertEqual(rc, 0)
        top = f"vehicle-sil-template-{version}"
        zip_path = out_dir / f"{top}.zip"
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
        self.assertIn(f"{top}/.gitignore", names)
        for skill in pkg_common.USER_SKILLS:
            self.assertIn(f"{top}/.agents/skills/{skill}/SKILL.md", names)

        # If .gitignore is omitted during copy_template, template_command fails loudly.
        def broken_copy_template(into: Path) -> None:
            (into / ".agents" / "skills" / "vehicle-sil-scenarios").mkdir(parents=True)
            (into / "get_tools.py").write_text((ROOT / "template" / "get_tools.py").read_text(encoding="utf-8"),
                                               encoding="utf-8")

        err = io.StringIO()
        with (
            mock.patch.object(pkg_version, "version_problems", return_value=[]),
            mock.patch.object(pkg_tools, "copy_template", broken_copy_template),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(err),
        ):
            rc_fail = pkg_tools.template_command(argparse.Namespace(out=str(out_dir)))
        self.assertEqual(rc_fail, 1)
        self.assertIn(".gitignore", err.getvalue())

    def test_checksum_files_use_lf_even_on_windows(self) -> None:
        orig_write_text = Path.write_text

        def windows_newline_write_text(self_path: Path, data: str, encoding=None, errors=None, newline=None) -> int:
            # Simulate CPython on Windows (os.name == "nt"): newline=None translates '\n' to '\r\n'.
            if newline is None:
                return orig_write_text(self_path, data.replace("\n", "\r\n"), encoding=encoding, errors=errors, newline="")
            return orig_write_text(self_path, data, encoding=encoding, errors=errors, newline=newline)

        version = pkg_version.project_version()
        with mock.patch.object(Path, "write_text", windows_newline_write_text):
            # Confirm the simulated Windows text-mode wrapper produces CRLF when newline is omitted.
            probe = self.dir / "crlf-probe.txt"
            probe.write_text("a\nb\n", encoding="ascii")
            self.assertEqual(probe.read_bytes(), b"a\r\nb\r\n")

            self._run_prebuilt_tools(windows=True)
            dist_win = self.dir / "dist-win"
            archive_name = f"vehicle-sil-tools-{version}-windows-x86_64.zip"
            sha_path = dist_win / f"{archive_name}.sha256"
            self.assertTrue(sha_path.is_file())
            sha_raw = sha_path.read_bytes()
            self.assertNotIn(b"\r\n", sha_raw)
            self.assertNotIn(b"\r", sha_raw)
            self.assertTrue(sha_raw.endswith(b"\n"))
            expected_digest = pkg_common.sha256_of(dist_win / archive_name)
            self.assertEqual(sha_raw, f"{expected_digest}  {archive_name}\n".encode("ascii"))

            # Verify SHA256SUMS written by template_command also uses LF-only line endings.
            out_dir = self.dir / "release-dist"
            out_dir.mkdir()
            linux_name = f"vehicle-sil-tools-{version}-linux-x86_64.tar.gz"
            win_name = f"vehicle-sil-tools-{version}-windows-x86_64.zip"
            client_name = pkg_common.client_package_path(version).name
            (out_dir / linux_name).write_bytes(b"fake-linux-archive")
            (out_dir / win_name).write_bytes(b"fake-win-archive")
            (out_dir / client_name).write_bytes(b"fake-client-tgz")
            stdout = io.StringIO()
            with (
                mock.patch.object(pkg_version, "version_problems", return_value=[]),
                contextlib.redirect_stdout(stdout),
            ):
                rc = pkg_tools.template_command(argparse.Namespace(out=str(out_dir)))
            self.assertEqual(rc, 0, stdout.getvalue())
            sums_path = out_dir / "SHA256SUMS"
            self.assertTrue(sums_path.is_file())
            sums_raw = sums_path.read_bytes()
            self.assertNotIn(b"\r\n", sums_raw)
            self.assertNotIn(b"\r", sums_raw)
            self.assertTrue(sums_raw.endswith(b"\n"))
            lines = sums_raw.decode("ascii").splitlines()
            self.assertEqual(len(lines), 4)
            for line in lines:
                digest, fname = line.split("  ", 1)
                self.assertEqual(digest, pkg_common.sha256_of(out_dir / fname))

    def test_py_typed_preserved_in_copy_tree_staging_and_wheel(self) -> None:
        import os
        import shutil
        import zipfile

        src_pkg = ROOT / "python" / "vehicle_sil_control"
        self.assertTrue((src_pkg / "py.typed").is_file())

        copied = self.dir / "copied-control"
        pkg_common.copy_tree(src_pkg, copied)
        self.assertTrue((copied / "py.typed").is_file())

        stage, _ = self._run_prebuilt_tools(windows=False)
        self.assertTrue((stage / "python" / "vehicle_sil_control" / "py.typed").is_file())
        self.assertIn('"python/vehicle_sil_control/py.typed"', read_package_sources())

        uv = shutil.which("uv")
        if uv is not None:
            wheel_out = self.dir / "wheel-out"
            empty_cache = self.dir / "empty-uv-cache"
            empty_cache.mkdir()
            env = dict(os.environ, UV_CACHE_DIR=str(empty_cache))
            proc = subprocess.run(
                [
                    uv,
                    "build",
                    "--wheel",
                    "--package",
                    "vehicle-sil-control",
                    "--python",
                    sys.executable,
                    "--out-dir",
                    str(wheel_out),
                    "--offline",
                ],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            wheels = list(wheel_out.glob("vehicle_sil_control-*.whl"))
            self.assertEqual(len(wheels), 1, wheels)
            with zipfile.ZipFile(wheels[0]) as zf:
                self.assertIn("vehicle_sil_control/py.typed", zf.namelist())
                self.assertIn("vehicle_sil_control/yaml_migrate_check.py", zf.namelist())

    def test_migrate_check_staged_in_tools_archive_and_runnable_from_staged_python(self) -> None:
        import json
        import os

        stage, _ = self._run_prebuilt_tools(windows=False)
        staged_py = stage / "python"
        self.assertTrue((staged_py / "vehicle_sil_control" / "yaml_migrate_check.py").is_file())
        self.assertIn('"python/vehicle_sil_control/yaml_migrate_check.py"', read_package_sources())
        self.assertIn("migrate-check", (stage / "README.md").read_text(encoding="utf-8"))

        env = dict(os.environ, PYTHONPATH=str(staged_py))
        # Stdlib-only -S --help must work directly from the staged tools archive.
        r_help = subprocess.run(
            [sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "migrate-check", "--help"],
            cwd=self.dir,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        self.assertIn("migrate-check", r_help.stdout)

        # If PyYAML is available in the current interpreter, execute end-to-end against a legacy YAML file.
        has_yaml = subprocess.run([sys.executable, "-c", "import yaml"], capture_output=True).returncode == 0
        if has_yaml:
            legacy_sim = self.dir / "legacy_sim.yaml"
            legacy_sim.write_text(
                "vehicle_sil_simulation: 2\n"
                "networks: [{name: CAN1, kind: can}]\n"
                "participants: [{name: ECU, command: [/usr/bin/true, --port, 8080], describe: false}]\n",
                encoding="utf-8",
            )
            r_chk = subprocess.run(
                [sys.executable, "-P", "-m", "vehicle_sil_control", "migrate-check", "--json", str(legacy_sim)],
                cwd=self.dir,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(r_chk.returncode, 1, r_chk.stderr)
            payload = json.loads(r_chk.stdout)
            self.assertEqual(payload["checked_files"], ["legacy_sim.yaml"])
            cats = {f["path"]: f["category"] for f in payload["findings"]}
            self.assertEqual(cats.get("participants[0].command[2]"), "new_error")
            self.assertEqual(cats.get("vehicle_sil_simulation"), "version_header")


class PackageVerifyChecksTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.log_dir = self.dir / "logs"
        self.addCleanup(self.tmp.cleanup)

    def _make_tgz(self, path: Path, entries: dict[str, bytes] | None = None, *, dir_member: str | None = None) -> None:
        import tarfile

        with tarfile.open(path, "w:gz") as tar:
            if dir_member is not None:
                info = tarfile.TarInfo(dir_member)
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tar.addfile(info)
            for name, data in (entries or {}).items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                info.mode = 0o644
                tar.addfile(info, io.BytesIO(data))

    def test_check_client_package_manifest_accepts_valid_and_rejects_malformed_with_step_failed(self) -> None:
        import json

        for ver in ("0.7.0-rc.1", "0.7.0"):
            valid = self.dir / f"vehicle-sil-gui-client-{ver}.tgz"
            self._make_tgz(valid, {"package/package.json": json.dumps({"name": "@vehicle-sil/gui-client", "version": ver}).encode()})
            pkg_verify.check_client_package_manifest(valid, ver)

        bad_cases: list[tuple[str, bytes | None, str | None]] = [
            ("missing_manifest", None, None),
            ("directory_manifest", None, "package/package.json"),
            ("non_dict_list", b"[]", None),
            ("non_dict_null", b"null", None),
            ("non_dict_str", b'"0.7.0"', None),
            ("non_dict_int", b"123", None),
            ("invalid_json", b"{not-json", None),
            ("invalid_utf8", b"\xff\xfe", None),
            ("wrong_name", json.dumps({"name": "other", "version": "0.7.0-rc.1"}).encode(), None),
            ("wrong_version", json.dumps({"name": "@vehicle-sil/gui-client", "version": "0.6.0"}).encode(), None),
            ("pep440_version", json.dumps({"name": "@vehicle-sil/gui-client", "version": "0.7.0rc1"}).encode(), None),
        ]
        for label, payload, dir_member in bad_cases:
            with self.subTest(label=label):
                tgz = self.dir / f"{label}.tgz"
                entries = {"package/package.json": payload} if payload is not None else {}
                self._make_tgz(tgz, entries, dir_member=dir_member)
                with self.assertRaises(pkg_common.StepFailed):
                    pkg_verify.check_client_package_manifest(tgz, "0.7.0-rc.1")

        # Truncated and corrupt gzip payloads also raise StepFailed rather than EOFError/zlib.error.
        valid_tgz = self.dir / "valid-src.tgz"
        self._make_tgz(
            valid_tgz,
            {"package/package.json": json.dumps({"name": "@vehicle-sil/gui-client", "version": "0.7.0-rc.1"}).encode()},
        )
        raw = valid_tgz.read_bytes()
        truncated = self.dir / "truncated.tgz"
        truncated.write_bytes(raw[: max(10, len(raw) // 2)])
        with self.assertRaises(pkg_common.StepFailed):
            pkg_verify.check_client_package_manifest(truncated, "0.7.0-rc.1")

        corrupt = self.dir / "corrupt.tgz"
        corrupt.write_bytes(b"not a gzip file")
        with self.assertRaises(pkg_common.StepFailed):
            pkg_verify.check_client_package_manifest(corrupt, "0.7.0-rc.1")

    def test_verify_gui_checks_api_app_version_and_json_errors(self) -> None:
        import http.server
        import json
        import threading

        tools = self.dir / "tools"
        project = self.dir / "project"
        tools.mkdir()
        project.mkdir()
        starter = tools / "gui_starter"
        starter.mkdir()

        response_holder: dict[str, tuple[int, bytes]] = {
            "app": (200, json.dumps({"version": "0.7.0-rc.1", "launcher": {"usable": True}}).encode()),
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/":
                    body = b'<script src="main.js"></script><script src="/vsil/vehicle-sil-gui-elements.mjs"></script>'
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/vsil/vehicle-sil-gui-client.mjs":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"export { createClient, takeToken };")
                elif self.path == "/vsil/vehicle-sil-gui-elements.mjs":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"vsil-run-controls")
                elif self.path == "/api/app":
                    code, body = response_holder["app"]
                    self.send_response(code)
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

        class FakeProc:
            def __init__(self):
                self.pid = 999999
                ready = json.dumps({"vehicle_sil_gui": 5, "port": port, "url": f"http://127.0.0.1:{port}/#token=t"})
                self.stdout = io.StringIO(ready + "\n")

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.dir / "logs"),
            mock.patch.object(pkg_verify.subprocess, "Popen", side_effect=lambda *a, **kw: FakeProc()),
        ):
            # Happy path with --web
            step_ok = pkg_common.Step("test", "gui-ok")
            try:
                pkg_verify.verify_gui(step_ok, tools, project, ["vehicle-sil-gui"], "0.7.0-rc.1", web=starter)
            finally:
                step_ok.close()

            # Failure modes for both --web and default modes
            bad_payloads = [
                ("version_mismatch", json.dumps({"version": "0.6.0", "launcher": {"usable": True}}).encode()),
                ("version_missing", json.dumps({"launcher": {"usable": True}}).encode()),
                ("non_dict_json", b"[]"),
                ("invalid_json", b"{bad"),
            ]
            for label, payload in bad_payloads:
                response_holder["app"] = (200, payload)
                for web_arg in (starter, None):
                    with self.subTest(label=label, web=web_arg is not None):
                        step_bad = pkg_common.Step("test", f"gui-{label}")
                        try:
                            with self.assertRaises(pkg_common.StepFailed):
                                pkg_verify.verify_gui(
                                    step_bad, tools, project, ["vehicle-sil-gui"], "0.7.0-rc.1", web=web_arg
                                )
                        finally:
                            step_bad.close()

    def test_check_bridge_alone_and_socketcan_use_list_targets(self) -> None:
        recorded: list[list[str]] = []

        def fake_run_json(step_self, command, env, codes=(0,)):
            cmd = [str(c) for c in command]
            recorded.append(cmd)
            if "--describe" in cmd:
                if "ethernet" in cmd[0]:
                    return {
                        "vehicle_sil": "0.7.0",
                        "name": "bridge.ETH",
                        "networks": [{"name": "ETH", "kind": "ethernet"}],
                    }
                return {
                    "vehicle_sil": "0.7.0",
                    "name": "bridge.CAN",
                    "networks": [{"name": "CAN", "kind": "can"}],
                }
            if "ethernet" in cmd[0]:
                backend = cmd[cmd.index("--backend") + 1] if "--backend" in cmd else "packet"
                return {"vehicle_sil_targets": 1, "tool": "vehicle_sil_ethernet_bridge", "backend": backend, "targets": [], "error": None}
            return {"vehicle_sil_targets": 1, "tool": "vehicle_sil_socketcan_bridge", "backend": None, "targets": [], "error": None}

        step = pkg_common.Step("test", "bridges")
        try:
            with (
                mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
                mock.patch.object(pkg_common, "WINDOWS", False),
                mock.patch.object(pkg_common, "run_json", fake_run_json),
            ):
                eth_note = pkg_verify.check_bridge_alone(step, Path("vehicle_sil_ethernet_bridge"), "0.7.0")
                can_note = pkg_verify.check_socketcan_bridge_alone(step, Path("vehicle_sil_socketcan_bridge"), "0.7.0")
        finally:
            step.close()

        self.assertIn("--list-targets --json", eth_note)
        self.assertIn("--list-targets --json", can_note)
        list_cmds = [cmd for cmd in recorded if "--describe" not in cmd]
        self.assertEqual(len(list_cmds), 3)
        for cmd in list_cmds:
            self.assertIn("--list-targets", cmd)
            self.assertIn("--json", cmd)
            self.assertNotIn("--list-interfaces", cmd)
            self.assertNotIn("--list-channels", cmd)

    def test_check_can_bus_simulator_alone_validates_version_output(self) -> None:
        def make_fake_run(stdout: str):
            def fake_run(step_self, command, cwd=None, env=None, check=True, capture=False, timeout=None):
                cmd = [str(c) for c in command]
                self.assertEqual(cmd[-1], "--version")
                self.assertEqual(env["PATH"], pkg_common.minimal_path())
                return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

            return fake_run

        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
            mock.patch.object(pkg_common.Step, "run", make_fake_run("vehicle-sil CAN bus simulator 0.9.0-rc.1 (SIL Kit 4.0.57)\n")),
        ):
            step = pkg_common.Step("test", "can-sim-ok")
            try:
                note = pkg_verify.check_can_bus_simulator_alone(step, Path("vehicle_sil_can_bus_simulator"), "0.9.0-rc.1")
            finally:
                step.close()
        self.assertIn("vehicle_sil_can_bus_simulator --version", note)
        self.assertIn("0.9.0-rc.1", note)

        for label, bad_out in (
            ("wrong_version", "vehicle-sil CAN bus simulator 0.8.0 (SIL Kit 4.0.57)\n"),
            ("missing_silkit", "vehicle-sil CAN bus simulator 0.9.0-rc.1\n"),
            ("empty", ""),
        ):
            with (
                self.subTest(label=label),
                mock.patch.object(pkg_common, "LOG_DIR", self.log_dir),
                mock.patch.object(pkg_common.Step, "run", make_fake_run(bad_out)),
            ):
                step = pkg_common.Step("test", f"can-sim-{label}")
                try:
                    with self.assertRaises(pkg_common.StepFailed):
                        pkg_verify.check_can_bus_simulator_alone(step, Path("vehicle_sil_can_bus_simulator"), "0.9.0-rc.1")
                finally:
                    step.close()


class PackageModularizationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def _load_verify_python_module(self):
        script = ROOT / "scripts" / "verify-python.py"
        spec = importlib.util.spec_from_file_location("vehicle_sil_test_verify_python_mod", script)
        module = importlib.util.module_from_spec(spec)
        sys.path.insert(0, str(script.parent))
        try:
            spec.loader.exec_module(module)
        finally:
            sys.path.remove(str(script.parent))
        return module

    def test_verify_python_skips_internal_submodules_for_help_but_compiles_them(self) -> None:
        vp = self._load_verify_python_module()
        self.assertTrue(vp.is_cli_script("scripts/package.py"))
        self.assertTrue(vp.is_cli_script("scripts/verify_common.py"))
        self.assertFalse(vp.is_cli_script("scripts/_package/__init__.py"))
        self.assertFalse(vp.is_cli_script("scripts/_package/version.py"))
        self.assertFalse(vp.is_cli_script("scripts/_package/nested/helper.py"))
        self.assertFalse(vp.is_cli_script(r"scripts\_package\tools.py"))
        self.assertFalse(vp.is_cli_script("tests/scripts/test_package.py"))

        log_dir = self.dir / "logs"
        log_dir.mkdir()
        env_dir = self.dir / "envs"
        ran_cmds: list[list[str]] = []

        def fake_run(step_self, cmd: list[str], cwd: Path = ROOT) -> bool:
            ran_cmds.append(list(cmd))
            return True

        sample_files = [
            "scripts/package.py",
            "scripts/_package/__init__.py",
            "scripts/_package/version.py",
            "tests/scripts/test_package.py",
        ]
        with (
            mock.patch.object(vp, "LOG_DIR", log_dir),
            mock.patch.object(vp, "ENV_DIR", env_dir),
            mock.patch.object(vp.Step, "run", fake_run),
        ):
            ok, text, _lines, _log = vp.check_version(
                "/fake/uv", "3.11", "t", sample_files, lowest=False, selected=["syntax", "scripts"]
            )
        self.assertTrue(ok, text)
        syntax_cmds = [cmd for cmd in ran_cmds if "-c" in cmd]
        self.assertEqual(len(syntax_cmds), 1)
        self.assertIn("scripts/_package/__init__.py", syntax_cmds[0])
        self.assertIn("scripts/_package/version.py", syntax_cmds[0])
        help_targets = [cmd[1] for cmd in ran_cmds if len(cmd) == 3 and cmd[2] == "--help"]
        self.assertEqual(help_targets, ["scripts/package.py"])

    def test_direct_submodule_imports_have_no_proxy_context_layer(self) -> None:
        import _package

        self.assertFalse(hasattr(_package, "ModuleContext"))
        self.assertFalse(hasattr(_package, "bind_context"))
        self.assertFalse(hasattr(_package, "default_runtime"))
        self.assertEqual(pkg_version.pep440_version("0.7.0-rc.1"), "0.7.0rc1")
        self.assertTrue(pkg_deps.windows_system_dll("api-ms-win-crt-runtime-l1-1-0.dll"))
        self.assertEqual(pkg_common.names("0.7.0")[0], f"vehicle-sil-tools-0.7.0-{pkg_common.PLATFORM}")

    def test_verify_gui_checks_all_four_vsil_client_bundles(self) -> None:
        import http.server
        import json
        import threading

        tools = self.dir / "tools-vsil"
        project = self.dir / "project-vsil"
        (tools / "bin").mkdir(parents=True)
        launcher_path = tools / "bin" / f"vehicle_sil_launch{pkg_common.EXE}"
        launcher_path.write_bytes(b"bin")
        tl_dir = tools / "python" / "vehicle_sil_gui" / "timeline"
        tl_dir.mkdir(parents=True)
        (tl_dir / "vehicle-sil-timeline.js").write_bytes(b"// timeline\n")
        (tl_dir / "page.js").write_bytes(b"// page\n")
        client_dir = tools / "python" / "vehicle_sil_gui" / "client"
        client_dir.mkdir(parents=True)
        bundle_bytes = {
            "vehicle-sil-gui-client.mjs": b"export const createClient = () => {};\n",
            "vehicle-sil-gui-elements.mjs": b"// elements\n",
            "vehicle-sil-elements.css": b"[hidden] { display: none !important; }\n",
            "panel.d.ts": b"export interface DashboardPanelProps {}\n",
        }
        self.assertEqual(tuple(bundle_bytes), pkg_common.CLIENT_BUNDLES)
        for name, content in bundle_bytes.items():
            (client_dir / name).write_bytes(content)
        project.mkdir()

        requested_vsil: list[str] = []
        omitted: set[str] = set()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"<app-root></app-root>")
                elif self.path == "/timeline/":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'<script src="vehicle-sil-timeline.js"></script><script src="page.js"></script>')
                elif self.path in ("/timeline/vehicle-sil-timeline.js", "/timeline/page.js"):
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write((tl_dir / Path(self.path).name).read_bytes())
                elif self.path.startswith("/vsil/"):
                    name = self.path.removeprefix("/vsil/")
                    requested_vsil.append(name)
                    if name in bundle_bytes and name not in omitted:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(bundle_bytes[name])
                    else:
                        self.send_response(404)
                        self.end_headers()
                elif self.path == "/api/app":
                    payload = {
                        "version": "0.11.0",
                        "launcher": {"usable": True, "path": str(launcher_path)},
                        "variables": {"available": True},
                    }
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(payload).encode())
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                if self.path.startswith("/api/check"):
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({"exit_code": 0}).encode())
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

        class FakeProc:
            def __init__(self):
                self.pid = 999999
                ready = json.dumps({"vehicle_sil_gui": 5, "port": port, "url": f"http://127.0.0.1:{port}/#token=t"})
                self.stdout = io.StringIO(ready + "\n")

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.dir / "logs"),
            mock.patch.object(pkg_verify.subprocess, "Popen", side_effect=lambda *a, **kw: FakeProc()),
        ):
            step = pkg_common.Step("test", "gui-vsil-all")
            try:
                pkg_verify.verify_gui(step, tools, project, ["vehicle-sil-gui"], "0.11.0", web=None)
            finally:
                step.close()
            self.assertEqual(requested_vsil, list(pkg_common.CLIENT_BUNDLES))

            omitted.add("panel.d.ts")
            step_missing = pkg_common.Step("test", "gui-vsil-missing")
            try:
                with self.assertRaises(pkg_common.StepFailed):
                    pkg_verify.verify_gui(step_missing, tools, project, ["vehicle-sil-gui"], "0.11.0", web=None)
            finally:
                step_missing.close()


if __name__ == "__main__":
    unittest.main()
