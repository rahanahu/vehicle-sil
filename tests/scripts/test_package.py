# SPDX-License-Identifier: MIT
"""Tests of scripts/package.py: MSYS2 license staging creates missing parent directories and
`tools --build-only` on Windows exports binaries, compiler metadata, and MSYS2/gRPC licenses.

    python tests/scripts/test_package.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import importlib.util
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

THIS_DIR = Path(__file__).resolve().parent
ROOT = THIS_DIR.parents[1]
PACKAGE = ROOT / "scripts" / "package.py"

for _path in (str(THIS_DIR), str(PACKAGE.parent)):
    if _path not in sys.path:
        sys.path.insert(0, _path)

from _package import common as pkg_common  # noqa: E402
from _package import deps as pkg_deps  # noqa: E402
from _package import templates as pkg_templates  # noqa: E402
from _package import tools as pkg_tools  # noqa: E402
from _package import verify as pkg_verify  # noqa: E402
from _package import version as pkg_version  # noqa: E402
from test_package_archives import ControlOnlyRequirementsTest  # noqa: E402, F401
from test_package_version import PackageVersionSyncTest  # noqa: E402, F401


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
            [sys.executable, "-S", str(PACKAGE), "tools", "--grpc-prefix", ""],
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
            "app": (
                200,
                json.dumps({
                    "vehicle_sil_gui": 7,
                    "version": "0.7.0-rc.1",
                    "instance": "inst-1",
                    "launcher": {
                        "usable": True,
                        "version": {"features": ["events", "control-server", "initial-control-v1"]},
                    },
                }).encode(),
            ),
        }

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/":
                    body = b'<script src="main.js"></script><script src="/vsil/vehicle-sil-gui-elements.mjs"></script>'
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path.startswith("/vsil/"):
                    name = self.path.removeprefix("/vsil/")
                    if name in pkg_common.CLIENT_BUNDLES:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(f"// {name}\n".encode())
                    else:
                        self.send_response(404)
                        self.end_headers()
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
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        proto_holder = {"ver": 7}

        class FakeProc:
            def __init__(self):
                self.pid = 999999
                ready = json.dumps({
                    "vehicle_sil_gui": proto_holder["ver"],
                    "port": port,
                    "url": f"http://127.0.0.1:{port}/#token=t",
                })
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

            # Legacy protocol v6 ready line must fail immediately
            proto_holder["ver"] = 6
            step_v5 = pkg_common.Step("test", "gui-v6")
            try:
                with self.assertRaises(pkg_common.StepFailed):
                    pkg_verify.verify_gui(step_v5, tools, project, ["vehicle-sil-gui"], "0.7.0-rc.1", web=starter)
            finally:
                step_v5.close()
            proto_holder["ver"] = 7

            # Failure modes for both --web and default modes
            valid_launcher = {
                "usable": True,
                "version": {"features": ["events", "control-server", "initial-control-v1"]},
            }
            bad_payloads = [
                ("version_mismatch", json.dumps({"vehicle_sil_gui": 7, "version": "0.6.0", "launcher": valid_launcher}).encode()),
                ("version_missing", json.dumps({"vehicle_sil_gui": 7, "launcher": valid_launcher}).encode()),
                ("protocol_mismatch", json.dumps({"vehicle_sil_gui": 6, "version": "0.7.0-rc.1", "launcher": valid_launcher}).encode()),
                ("legacy_variables_key", json.dumps({"vehicle_sil_gui": 7, "version": "0.7.0-rc.1", "launcher": valid_launcher, "variables": {"available": True}}).encode()),
                ("missing_control_feature", json.dumps({"vehicle_sil_gui": 7, "version": "0.7.0-rc.1", "launcher": {"usable": True, "version": {"features": ["events"]}}}).encode()),
                ("missing_initial_control_feature", json.dumps({"vehicle_sil_gui": 7, "version": "0.7.0-rc.1", "launcher": {"usable": True, "version": {"features": ["events", "control-server"]}}}).encode()),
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

    def test_sanitized_child_env_strips_python_and_uv_vars_without_mutating_caller(self) -> None:
        import os

        sample_env = {
            "PATH": "/usr/bin",
            "PYTHONUTF8": "1",
            "PythonPath": "/old/path",
            "PythonHome": "/bogus/pyhome",
            "__pyvenv_launcher__": "/bogus/launcher",
            "Virtual_Env": "/bogus/venv",
            "uv_python": "3.99",
            "Uv_Python_Preference": "only-system",
            "uv_no_managed_python": "1",
        }
        snapshot = dict(sample_env)
        os_snapshot = dict(os.environ)

        # Windows (mocked os.name == 'nt'): case-insensitive stripping and override deduplication.
        with mock.patch.object(pkg_verify.os, "name", "nt"):
            py_only = pkg_verify.sanitized_child_env(sample_env, isolate_uv=False)
            self.assertNotIn("PythonHome", py_only)
            self.assertNotIn("__pyvenv_launcher__", py_only)
            self.assertEqual(py_only["Virtual_Env"], "/bogus/venv")
            self.assertEqual(py_only["uv_python"], "3.99")
            self.assertEqual(py_only["PYTHONUTF8"], "1")
            self.assertEqual(py_only["PythonPath"], "/old/path")

            uv_env = pkg_verify.sanitized_child_env(
                sample_env, isolate_uv=True, overrides={"PYTHONPATH": r"C:\tools\python"}
            )
            for forbidden in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
                self.assertFalse(any(k.upper() == forbidden for k in uv_env), (forbidden, uv_env))
            self.assertEqual(uv_env["PYTHONUTF8"], "1")
            self.assertEqual(uv_env["PYTHONPATH"], r"C:\tools\python")
            self.assertNotIn("PythonPath", uv_env)

        # POSIX (mocked os.name == 'posix'): exact-case stripping only.
        posix_env = {
            "PATH": "/usr/bin",
            "PYTHONUTF8": "1",
            "PYTHONPATH": "/keep/me",
            "PYTHONHOME": "/bogus/pyhome",
            "__PYVENV_LAUNCHER__": "/bogus/launcher",
            "VIRTUAL_ENV": "/bogus/venv",
            "UV_PYTHON": "3.99",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
            "PythonHome": "/preserve-mixed-case-on-posix",
        }
        with mock.patch.object(pkg_verify.os, "name", "posix"):
            uv_posix = pkg_verify.sanitized_child_env(posix_env, isolate_uv=True)
            for forbidden in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
                self.assertNotIn(forbidden, uv_posix)
            self.assertEqual(uv_posix["PythonHome"], "/preserve-mixed-case-on-posix")
            self.assertEqual(uv_posix["PYTHONPATH"], "/keep/me")
            self.assertEqual(uv_posix["PYTHONUTF8"], "1")

        # Neither input dict nor os.environ is mutated.
        self.assertEqual(sample_env, snapshot)
        self.assertEqual(dict(os.environ), os_snapshot)

    def test_isolated_windows_uv_path_excludes_colocated_python(self) -> None:
        import ntpath
        import os
        import shutil

        coloc = self.dir / "dir with spaces" / "bin"
        coloc.mkdir(parents=True)
        (coloc / "python.exe").write_bytes(b"MZ")
        (coloc / "python3.exe").write_bytes(b"MZ")
        uv_target = coloc / "uv.exe"
        uv_target.write_bytes(b"MZ")

        shim_dir = self.dir / "uv-only-shim"
        base_win_path = r"C:\Windows\System32;C:\Windows;C:\Windows\System32\Wbem"
        uv_only_path = pkg_verify.isolated_windows_uv_path(uv_target, shim_dir, base_path=base_win_path)

        # Shim dir contains ONLY uv.cmd; co-located parent dir is never added to PATH.
        def win_norm(p: str | Path) -> str:
            return ntpath.normpath(str(p)).replace("/", "\\")

        self.assertEqual([p.name for p in shim_dir.iterdir()], ["uv.cmd"])
        entries = uv_only_path.split(";")
        self.assertEqual(entries[:3], [r"C:\Windows\System32", r"C:\Windows", r"C:\Windows\System32\Wbem"])
        self.assertEqual(entries[-1].lower(), win_norm(shim_dir).lower())
        self.assertNotIn(win_norm(coloc).lower(), [e.lower() for e in entries])
        cmd_text = (shim_dir / "uv.cmd").read_text(encoding="ascii")
        self.assertIn(f'"{win_norm(uv_target)}" %*', cmd_text)
        self.assertIn("exit /b %ERRORLEVEL%", cmd_text)

        if sys.platform == "win32":
            win_base = pkg_common.minimal_path()
            coloc_exec = self.dir / "coloc exec dir"
            coloc_exec.mkdir()
            spy_log = self.dir / "coloc_spy.txt"
            py_spy = coloc_exec / "python.cmd"
            py_spy.write_text(
                f'@echo off\r\necho PY_LEAKED>>"{win_norm(spy_log)}"\r\nexit /b 0\r\n',
                encoding="ascii",
                newline="",
            )
            (coloc_exec / "python3.cmd").write_text(
                f'@echo off\r\necho PY3_LEAKED>>"{win_norm(spy_log)}"\r\nexit /b 0\r\n',
                encoding="ascii",
                newline="",
            )
            uv_spy = coloc_exec / "uv.cmd"
            uv_spy.write_text(
                f'@echo off\r\necho UV_ARGS=%*>>"{win_norm(spy_log)}"\r\n'
                'if "%~1"=="--fail" exit /b 7\r\nexit /b 0\r\n',
                encoding="ascii",
                newline="",
            )
            iso_dir = self.dir / "iso-exec-uv"
            iso_path = pkg_verify.isolated_windows_uv_path(uv_spy, iso_dir, base_path=win_base)
            self.assertIsNone(shutil.which("python", path=iso_path))
            self.assertIsNone(shutil.which("python3", path=iso_path))
            self.assertEqual(
                win_norm(shutil.which("uv", path=iso_path) or "").lower(),
                win_norm(iso_dir / "uv.cmd").lower(),
            )
            env_iso = dict(os.environ, PATH=iso_path)
            for py_name in ("python", "python3"):
                p_where = subprocess.run(["where", py_name], env=env_iso, capture_output=True, text=True)
                self.assertNotEqual(p_where.returncode, 0, (py_name, p_where.stdout))
            p_ok = subprocess.run(
                ["cmd", "/c", "uv", "arg with spaces"], env=env_iso, capture_output=True, text=True
            )
            self.assertEqual(p_ok.returncode, 0, (p_ok.stdout, p_ok.stderr))
            p_fail = subprocess.run(["cmd", "/c", "uv", "--fail"], env=env_iso, capture_output=True, text=True)
            self.assertEqual(p_fail.returncode, 7, (p_fail.stdout, p_fail.stderr))
            log_text = spy_log.read_text(encoding="utf-8")
            self.assertIn('UV_ARGS="arg with spaces"', log_text)
            self.assertIn("UV_ARGS=--fail", log_text)
            self.assertNotIn("PY_LEAKED", log_text)
            self.assertNotIn("PY3_LEAKED", log_text)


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
        for non_cli in ("scripts/_package/__init__.py", "scripts/_package/version.py", r"scripts\_package\tools.py", "tests/scripts/test_package.py"):
            self.assertFalse(vp.is_cli_script(non_cli), non_cli)

        log_dir = self.dir / "logs"
        log_dir.mkdir()
        ran_cmds: list[list[str]] = []
        sample_files = ["scripts/package.py", "scripts/_package/__init__.py", "scripts/_package/version.py", "tests/scripts/test_package.py"]
        with (
            mock.patch.object(vp, "LOG_DIR", log_dir),
            mock.patch.object(vp, "ENV_DIR", self.dir / "envs"),
            mock.patch.object(vp.Step, "run", lambda _s, cmd, cwd=ROOT: ran_cmds.append(list(cmd)) or True),
        ):
            ok, text, _, _ = vp.check_version("/fake/uv", "3.11", "t", sample_files, lowest=False, selected=["syntax", "scripts"])
        self.assertTrue(ok, text)
        syntax_cmds = [cmd for cmd in ran_cmds if "-c" in cmd]
        self.assertEqual(len(syntax_cmds), 1)
        self.assertIn("scripts/_package/version.py", syntax_cmds[0])
        self.assertEqual([cmd[1] for cmd in ran_cmds if len(cmd) == 3 and cmd[2] == "--help"], ["scripts/package.py"])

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
        (client_dir / "chunks").mkdir()
        bundle_bytes = {
            "vehicle-sil-gui-client.mjs": b"export { connect } from './chunks/chunk-AbCd1234.mjs';\n",
            "vehicle-sil-gui-ui.mjs": b"export { createWaveforms } from './chunks/chunk-AbCd1234.mjs';\n",
            "vehicle-sil-gui-can.mjs": b"export { exportCan } from './chunks/chunk-AbCd1234.mjs';\n",
            "vehicle-sil-gui-low.mjs": b"export { createClient } from './chunks/chunk-AbCd1234.mjs';\n",
            "vehicle-sil-gui-protocol.mjs": b"export const PROTOCOL_VERSION = 7;\n",
            "vehicle-sil-gui-elements.mjs": b"// elements\n",
            "vehicle-sil-gui-panel.mjs": b"export const definePanel = () => {};\n",
            "vehicle-sil-elements.css": b"[hidden] { display: none !important; }\n",
            "panel.d.ts": b"export interface DashboardPanelProps {}\n",
        }
        chunk_rel = "chunks/chunk-AbCd1234.mjs"
        chunk_bytes = b"export const connect = () => {};\n"
        self.assertEqual(tuple(bundle_bytes), pkg_common.CLIENT_BUNDLES)
        for name, content in bundle_bytes.items():
            (client_dir / name).write_bytes(content)
        (client_dir / chunk_rel).write_bytes(chunk_bytes)
        (client_dir / pkg_common.CLIENT_MANIFEST).write_text(
            json.dumps({"chunks": [chunk_rel]}) + "\n", encoding="utf-8"
        )
        project.mkdir()

        served_files = {**bundle_bytes, chunk_rel: chunk_bytes}
        requested_vsil: list[str] = []
        omitted: set[str] = set()
        expose_manifest = False
        smoke_calls: list[str] = []
        step_and_read_bodies: list[dict[str, object]] = []
        smoke_state: dict[str, object] = {
            "variables_state": "ready",
            "all_writes_applied": True,
            "speed_val": 1800,
            "engine_incarnation": "inc-eng-1",
            "engine_connection_id": 7,
        }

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
                    if expose_manifest and name == pkg_common.CLIENT_MANIFEST:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b"{}")
                    elif name in served_files and name not in omitted:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(served_files[name])
                    else:
                        self.send_response(404)
                        self.end_headers()
                elif self.path == "/api/app":
                    payload = {
                        "vehicle_sil_gui": 7,
                        "version": "0.11.0",
                        "instance": "inst-1",
                        "launcher": {
                            "usable": True,
                            "path": str(launcher_path),
                            "version": {
                                "features": ["events", "stdin-commands", "control-server", "initial-control-v1"],
                            },
                        },
                    }
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(payload).encode())
                elif self.path == "/api/session":
                    smoke_calls.append("session")
                    payload = {
                        "instance": "inst-1",
                        "session": {
                            "id": "inst-1-1",
                            "state": "running",
                            "launcher_state": {"paused_at_ns": 0},
                            "variables": {
                                "state": smoke_state["variables_state"],
                                "initial": {"state": "ready"},
                                "peers": [{
                                    "name": "Engine",
                                    "incarnation": smoke_state["engine_incarnation"],
                                    "connection_id": smoke_state["engine_connection_id"],
                                    "connected": True,
                                    "step0_eligible": True,
                                }],
                            },
                        },
                    }
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(payload).encode())
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length else b""
                if self.path.startswith("/api/check"):
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({"exit_code": 0}).encode())
                elif self.path == "/api/run":
                    smoke_calls.append("run")
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({"run_id": "inst-1-1", "instance": "inst-1"}).encode())
                elif self.path == "/api/runs/inst-1-1/step-and-read":
                    smoke_calls.append("step-and-read")
                    body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
                    step_and_read_bodies.append(body)
                    expected_targets = {
                        "Engine": {
                            "incarnation": smoke_state["engine_incarnation"],
                            "connection_id": smoke_state["engine_connection_id"],
                        }
                    }
                    if body.get("targets") != expected_targets:
                        self.send_response(400)
                        self.end_headers()
                        self.wfile.write(json.dumps({"error": {"code": "invalid-field", "message": "targets mismatch"}}).encode())
                        return
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({
                        "status": "ok",
                        "all_writes_applied": smoke_state["all_writes_applied"],
                        "readings": {
                            "throttle": {"status": "observed", "value": 50},
                            "speed": {"status": "observed", "value": smoke_state["speed_val"]},
                        },
                    }).encode())
                elif self.path == "/api/stop-session":
                    smoke_calls.append("stop-session")
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({"run_id": "inst-1-1", "instance": "inst-1"}).encode())
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        class FakeProc:
            def __init__(self):
                self.pid = 999999
                ready = json.dumps({"vehicle_sil_gui": 7, "port": port, "url": f"http://127.0.0.1:{port}/#token=t"})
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
            self.assertEqual(
                requested_vsil,
                [*pkg_common.CLIENT_BUNDLES, chunk_rel, pkg_common.CLIENT_MANIFEST, "chunks/chunk-deadbeef.mjs"],
            )
            self.assertEqual(smoke_calls, ["run", "session", "step-and-read", "stop-session"])
            self.assertEqual(len(step_and_read_bodies), 1)
            self.assertEqual(
                step_and_read_bodies[0].get("targets"),
                {"Engine": {"incarnation": "inc-eng-1", "connection_id": 7}},
            )

            # Control smoke failure cases must fail and still attempt stop-session cleanup.
            for label, override in (
                ("variables_off", {"variables_state": "off"}),
                ("variables_failed", {"variables_state": "failed"}),
                ("missing_incarnation", {"engine_incarnation": ""}),
                ("invalid_connection_id", {"engine_connection_id": 0}),
                ("bool_connection_id", {"engine_connection_id": True}),
                ("write_not_applied", {"all_writes_applied": False}),
                ("speed_too_low", {"speed_val": 800}),
            ):
                with self.subTest(smoke_fail=label):
                    smoke_calls.clear()
                    saved = dict(smoke_state)
                    smoke_state.update(override)
                    step_fail = pkg_common.Step("test", f"gui-smoke-{label}")
                    try:
                        with self.assertRaises(pkg_common.StepFailed):
                            pkg_verify.verify_gui(step_fail, tools, project, ["vehicle-sil-gui"], "0.11.0", web=None)
                    finally:
                        step_fail.close()
                        smoke_state.update(saved)
                    self.assertIn("stop-session", smoke_calls)

            omitted.add("panel.d.ts")
            step_missing = pkg_common.Step("test", "gui-vsil-missing")
            try:
                with self.assertRaises(pkg_common.StepFailed):
                    pkg_verify.verify_gui(step_missing, tools, project, ["vehicle-sil-gui"], "0.11.0", web=None)
            finally:
                step_missing.close()

            omitted.clear()
            expose_manifest = True
            step_manifest_exposed = pkg_common.Step("test", "gui-vsil-manifest-exposed")
            try:
                with self.assertRaises(pkg_common.StepFailed):
                    pkg_verify.verify_gui(step_manifest_exposed, tools, project, ["vehicle-sil-gui"], "0.11.0", web=None)
            finally:
                step_manifest_exposed.close()

    def test_verify_client_archive_layout_checks_two_location_parity_and_stale_chunks(self) -> None:
        import json

        tools = self.dir / "tools-parity"
        src = self.dir / "src-client"
        (src / "chunks").mkdir(parents=True)
        for name in pkg_common.CLIENT_BUNDLES:
            (src / name).write_text(f"// {name}\n", encoding="utf-8")
        chunk_rel = "chunks/chunk-1234abcd.mjs"
        (src / chunk_rel).write_text("export const shared = 1;\n", encoding="utf-8")
        (src / pkg_common.CLIENT_MANIFEST).write_text(json.dumps({"chunks": [chunk_rel]}) + "\n", encoding="utf-8")

        pkg_common.stage_client_dir(src, tools / "python" / "vehicle_sil_gui" / "client", (chunk_rel,))
        pkg_common.stage_client_dir(src, tools / "client", (chunk_rel,))
        self.assertEqual(pkg_verify.verify_client_archive_layout(tools), (chunk_rel,))

        # Stale unlisted chunk in client/chunks/ must fail.
        stale = tools / "client" / "chunks" / "chunk-9999dead.mjs"
        stale.write_text("export const stale = 1;\n", encoding="utf-8")
        with self.assertRaises(pkg_common.StepFailed):
            pkg_verify.verify_client_archive_layout(tools)
        stale.unlink()

        # Byte mismatch between python/vehicle_sil_gui/client/ and client/ must fail.
        (tools / "client" / chunk_rel).write_text("export const shared = 2;\n", encoding="utf-8")
        with self.assertRaises(pkg_common.StepFailed):
            pkg_verify.verify_client_archive_layout(tools)

    def test_verify_external_client_copy_node_with_real_build(self) -> None:
        import shutil
        import subprocess

        node = shutil.which("node")
        esbuild_dir = pkg_common.ROOT / "gui" / "web" / "node_modules" / "esbuild"
        if not node or not esbuild_dir.exists():
            self.skipTest("requires node and gui/web/node_modules (esbuild)")

        built_dir = self.dir / "real-built-client"
        res = subprocess.run(
            [node, str(pkg_common.ROOT / "gui" / "client" / "build-client.mjs"), str(built_dir)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            stdin=subprocess.DEVNULL,
            timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        chunks = pkg_common.read_client_manifest_chunks(built_dir)
        self.assertGreaterEqual(len(chunks), 1)

        tools = self.dir / "real-tools"
        pkg_common.stage_client_dir(built_dir, tools / "python" / "vehicle_sil_gui" / "client", chunks)
        pkg_common.stage_client_dir(built_dir, tools / "client", chunks)
        self.assertEqual(pkg_verify.verify_client_archive_layout(tools), chunks)

        with mock.patch.object(pkg_common, "LOG_DIR", self.dir / "logs"):
            step = pkg_common.Step("test", "ext-client-copy")
            try:
                pkg_verify.verify_external_client_copy_node(step, tools / "client")
            finally:
                step.close()


class PackageWrapperTemplatesTest(unittest.TestCase):
    """Regression tests for generated vehicle-sil-gui[.cmd] and vehicle-sil-control[.cmd] wrappers."""

    SAMPLE_TIMELINE = {
        "vehicle_sil_timeline": 3,
        "vehicle_sil": "0.14.0",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10.0,
        "scenario": None,
        "recorded_to_ms": 100.0,
        "variables": [
            {"name": "Engine.engine.speed", "type": "int", "unit": "rpm"},
        ],
        "steps": [],
        "series": [
            {
                "variable": "Engine.engine.speed",
                "source": "sampled",
                "points": [[0.0, 800], [100.0, 1500]],
            }
        ],
        "lines": [],
        "findings": [],
        "limits": {},
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="vsil-wrap-test-")
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def _stage_tools(self) -> tuple[Path, Path]:
        import json
        import shutil

        tools = self.dir / "tools"
        (tools / "bin").mkdir(parents=True)
        shutil.copytree(ROOT / "python" / "vehicle_sil_control", tools / "python" / "vehicle_sil_control")
        (tools / "python" / "requirements.txt").write_text("# test requirements\n", encoding="utf-8")
        py_ver = pkg_common.python_versions()
        (tools / "bin" / "vehicle-sil-control.cmd").write_text(
            pkg_templates.CONTROL_CMD_WRAPPER.replace("\n", "\r\n"), encoding="ascii", newline=""
        )
        (tools / "bin" / "vehicle-sil-gui.cmd").write_text(
            pkg_templates.CMD_WRAPPER.replace("@PYTHON@", py_ver).replace("\n", "\r\n"), encoding="ascii", newline=""
        )
        ctrl_sh = tools / "bin" / "vehicle-sil-control"
        ctrl_sh.write_text(pkg_templates.CONTROL_SH_WRAPPER, encoding="ascii", newline="\n")
        ctrl_sh.chmod(0o755)
        gui_sh = tools / "bin" / "vehicle-sil-gui"
        gui_sh.write_text(pkg_templates.SH_WRAPPER.replace("@PYTHON@", py_ver), encoding="ascii", newline="\n")
        gui_sh.chmod(0o755)

        space_dir = self.dir / "dir with spaces"
        space_dir.mkdir()
        tl_file = space_dir / "sample run.timeline.json"
        tl_file.write_text(json.dumps(self.SAMPLE_TIMELINE), encoding="utf-8")
        return tools, tl_file

    def _base_clean_env(self, path_val: str) -> dict[str, str]:
        import os

        env = dict(os.environ, PATH=path_val)
        for k in list(env):
            if k.upper() in (
                "PYTHONHOME",
                "PYTHONPATH",
                "VEHICLE_SIL_PYTHON",
                "UV_NO_MANAGED_PYTHON",
                "UV_PYTHON",
                "UV_PYTHON_PREFERENCE",
                "VIRTUAL_ENV",
                "__PYVENV_LAUNCHER__",
            ):
                env.pop(k)
        return env

    def test_verify_gui_passes_extra_env_without_mutating_os_environ(self) -> None:
        import http.server
        import json
        import os
        import threading

        tools = self.dir / "tools-env"
        project = self.dir / "project-env"
        starter = tools / "gui_starter"
        starter.mkdir(parents=True)
        project.mkdir()

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path == "/":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b'<script src="main.js"></script><script src="/vsil/vehicle-sil-gui-elements.mjs"></script>')
                elif self.path.startswith("/vsil/"):
                    name = self.path.removeprefix("/vsil/")
                    self.send_response(200 if name in pkg_common.CLIENT_BUNDLES else 404)
                    self.end_headers()
                    if name in pkg_common.CLIENT_BUNDLES:
                        self.wfile.write(b"// ok\n")
                elif self.path == "/api/app":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps({
                        "vehicle_sil_gui": 7,
                        "version": "0.14.0",
                        "launcher": {"usable": True, "version": {"features": ["control-server", "initial-control-v1"]}},
                    }).encode())
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        seen_envs: list[dict[str, str] | None] = []

        class FakeProc:
            def __init__(self):
                self.pid = 999999
                self.stdout = io.StringIO(
                    json.dumps({"vehicle_sil_gui": 7, "port": port, "url": f"http://127.0.0.1:{port}/#token=t"}) + "\n"
                )

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        def fake_popen(*args, **kwargs):
            seen_envs.append(kwargs.get("env"))
            return FakeProc()

        before = os.environ.get("VSIL_TEST_EXTRA_ENV_MARKER")
        with (
            mock.patch.object(pkg_common, "LOG_DIR", self.dir / "logs"),
            mock.patch.object(pkg_verify.subprocess, "Popen", side_effect=fake_popen),
        ):
            step = pkg_common.Step("test", "gui-extra-env")
            try:
                pkg_verify.verify_gui(
                    step, tools, project, ["vehicle-sil-gui"], "0.14.0", web=starter,
                    extra_env={"VSIL_TEST_EXTRA_ENV_MARKER": "polluted"},
                )
            finally:
                step.close()
        self.assertEqual(os.environ.get("VSIL_TEST_EXTRA_ENV_MARKER"), before)
        self.assertEqual(len(seen_envs), 1)
        assert seen_envs[0] is not None
        self.assertEqual(seen_envs[0].get("VSIL_TEST_EXTRA_ENV_MARKER"), "polluted")

    @unittest.skipUnless(sys.platform == "win32", "Windows .cmd wrapper execution")
    def test_windows_control_and_gui_cmd_wrappers_end_to_end(self) -> None:
        import json
        import ntpath
        import os
        import shutil

        def win_path(p: Path | str) -> str:
            return ntpath.normpath(str(p))

        tools, tl_file = self._stage_tools()
        ctrl_cmd = tools / "bin" / "vehicle-sil-control.cmd"
        gui_cmd = tools / "bin" / "vehicle-sil-gui.cmd"
        win_base = pkg_common.minimal_path()

        # Stage stub vehicle_sil_gui once up front so all independent wrapper checks can run concurrently.
        gui_pkg = tools / "python" / "vehicle_sil_gui"
        gui_pkg.mkdir(parents=True, exist_ok=True)
        (gui_pkg / "__init__.py").write_text("", encoding="utf-8")
        (gui_pkg / "__main__.py").write_text(
            "import json, os; print(json.dumps({k: os.environ.get(k) for k in ("
            "'PYTHONHOME', '__PYVENV_LAUNCHER__', 'VIRTUAL_ENV', 'UV_PYTHON', 'UV_PYTHON_PREFERENCE', "
            "'UV_NO_MANAGED_PYTHON', 'PYTHONUTF8', 'PYTHONPATH')}))\n",
            encoding="utf-8",
        )

        # 1. Fake Windows Store alias on PATH + fake uv shim on PATH (deterministic, zero network):
        #    verifies Store alias rejection, uv fallback, env sanitization, space-in-args, and timeline JSON.
        fake_store = self.dir / "WindowsApps"
        fake_store.mkdir()
        (fake_store / "python.cmd").write_text(
            "@echo off\r\necho Python was not found 1>&2\r\nexit /b 9009\r\n", encoding="ascii", newline=""
        )
        (fake_store / "python3.cmd").write_text(
            "@echo off\r\necho Python was not found 1>&2\r\nexit /b 9009\r\n", encoding="ascii", newline=""
        )
        uv_env_log = self.dir / "uv_env.json"
        fake_uv_dir = self.dir / "fake_uv"
        fake_uv_dir.mkdir()
        # Fake uv records env vars and delegates `... python <args>` to the non-shim base Python
        # (uv's own Windows trampoline shim injects PYTHONHOME on launch, which would mask what uv.cmd saw).
        # Execute `-c` probe calls in-process to avoid extra nested python.exe spawns while preserving full env checks.
        base_exe_raw = getattr(sys, "_base_executable", None) or sys.executable
        helper_py = win_path(base_exe_raw if Path(base_exe_raw).is_file() else sys.executable)
        uv_helper = fake_uv_dir / "uv_helper.py"
        uv_helper.write_text(
            "import json, os, subprocess, sys\n"
            "args = sys.argv[1:]\n"
            "idx = args.index('python')\n"
            f"log_path = os.environ.get('VSIL_TEST_UV_ENV_LOG') or {win_path(uv_env_log)!r}\n"
            "open(log_path, 'w', encoding='utf-8').write(json.dumps({k: os.environ.get(k) for k in ("
            "'PYTHONHOME', '__PYVENV_LAUNCHER__', 'VIRTUAL_ENV', 'UV_PYTHON', 'UV_PYTHON_PREFERENCE', "
            "'UV_NO_MANAGED_PYTHON', 'PYTHONPATH', 'PYTHONUTF8')}))\n"
            "py_args = args[idx + 1:]\n"
            "if '-c' in py_args:\n"
            "    code = py_args[py_args.index('-c') + 1]\n"
            "    exec(compile(code, '<probe>', 'exec'), {'__name__': '__main__'})\n"
            "    raise SystemExit(0)\n"
            f"raise SystemExit(subprocess.call([{helper_py!r}, *py_args]))\n",
            encoding="utf-8",
        )
        (fake_uv_dir / "uv.cmd").write_text(
            f'@echo off\r\n"{helper_py}" -S -P "{win_path(uv_helper)}" %*\r\nexit /b %ERRORLEVEL%\r\n',
            encoding="ascii",
            newline="",
        )

        polluted = {
            "PYTHONHOME": win_path(self.dir / "bogus-pyhome"),
            "__PYVENV_LAUNCHER__": win_path(self.dir / "bogus-launcher"),
            "VIRTUAL_ENV": win_path(self.dir / "bogus-venv"),
            "UV_PYTHON": "3.99",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
            "PYTHONUTF8": "1",
        }
        env_store_uv = dict(
            self._base_clean_env(os.pathsep.join([win_path(fake_store), win_base, win_path(fake_uv_dir)])),
            **polluted,
        )

        # Prepare independent fixtures for Sections 3..8 before concurrent execution.
        env_none = self._base_clean_env(win_base)
        env_exp_bad = dict(env_store_uv, VEHICLE_SIL_PYTHON=win_path(self.dir / "missing-python.exe"))
        env_exp_bad_home = dict(env_store_uv, VEHICLE_SIL_PYTHON=win_path(sys.executable), PYTHONHOME=win_path(self.dir / "bogus-pyhome"))

        spy_log = self.dir / "spy_calls.txt"
        spy_py = self.dir / "spy_python.cmd"
        spy_py.write_text(
            f'@echo off\r\necho CALL %*>> "{win_path(spy_log)}"\r\n"{win_path(sys.executable)}" %*\r\nexit /b %ERRORLEVEL%\r\n',
            encoding="ascii", newline="",
        )
        env_spy = dict(env_store_uv, VEHICLE_SIL_PYTHON=win_path(spy_py))
        env_spy.pop("PYTHONHOME", None)

        sample_yaml = self.dir / "dir with spaces" / "sim config.yaml"
        sample_yaml.write_text("vehicle_sil_simulation: 3\nparticipants: []\n", encoding="utf-8")
        base_py = Path(sys.base_prefix) / "python.exe"
        has_yaml = importlib.util.find_spec("yaml") is not None

        caller = self.dir / "caller.cmd"
        caller.write_text(
            f'@echo off\r\nset "PYTHONHOME=KEEP_ME"\r\ncall "{win_path(gui_cmd)}" >nul\r\necho AFTER=%PYTHONHOME%\r\n',
            encoding="ascii", newline="",
        )

        def _run(cmd: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
            return subprocess.run(cmd, cwd=self.dir, env=env, capture_output=True, text=True)

        # Section 2 setup (real uv, if installed): warm managed Python once first so parallel post-warm checks cannot race.
        real_uv = shutil.which("uv")
        real_uv_jobs: dict[str, tuple[list[str], dict[str, str]]] = {}
        coloc_uv_log = self.dir / "coloc_real_uv_called.txt"
        coloc_py_log = self.dir / "coloc_real_py_called.txt"
        if real_uv:
            uv_only_dir = self.dir / "real_uv_only"
            uv_only_path = pkg_verify.isolated_windows_uv_path(real_uv, uv_only_dir, base_path=win_base)
            self.assertIsNone(shutil.which("python", path=uv_only_path))
            self.assertIsNone(shutil.which("python3", path=uv_only_path))
            self.assertEqual(
                ntpath.normcase(shutil.which("uv", path=uv_only_path) or ""),
                ntpath.normcase(win_path(uv_only_dir / "uv.cmd")),
            )
            env_real_uv = dict(self._base_clean_env(uv_only_path), **polluted)
            p_real = _run([win_path(ctrl_cmd), "timeline", "summary", win_path(tl_file), "--json"], env_real_uv)
            self.assertEqual(p_real.returncode, 0, (p_real.stdout, p_real.stderr))
            real_summary = json.loads(p_real.stdout)
            self.assertEqual(real_summary["recorded_to_ms"], 100.0)
            self.assertEqual(real_summary["variables"]["items"][0]["final"], 1500)

            coloc_real = self.dir / "coloc_real_uv"
            coloc_real.mkdir()
            (coloc_real / "python.cmd").write_text(
                f'@echo off\r\necho PY>>"{win_path(coloc_py_log)}"\r\n"{helper_py}" %*\r\nexit /b %ERRORLEVEL%\r\n',
                encoding="ascii", newline="",
            )
            (coloc_real / "python3.cmd").write_text(
                f'@echo off\r\necho PY3>>"{win_path(coloc_py_log)}"\r\n"{helper_py}" %*\r\nexit /b %ERRORLEVEL%\r\n',
                encoding="ascii", newline="",
            )
            coloc_uv_cmd = coloc_real / "uv.cmd"
            coloc_uv_cmd.write_text(
                f'@echo off\r\necho UV>>"{win_path(coloc_uv_log)}"\r\n"{win_path(real_uv)}" %*\r\nexit /b %ERRORLEVEL%\r\n',
                encoding="ascii", newline="",
            )
            coloc_iso_path = pkg_verify.isolated_windows_uv_path(
                coloc_uv_cmd, self.dir / "coloc_real_uv_only", base_path=win_base
            )
            self.assertIsNone(shutil.which("python", path=coloc_iso_path))
            self.assertIsNone(shutil.which("python3", path=coloc_iso_path))
            env_coloc_iso = dict(self._base_clean_env(coloc_iso_path), **polluted)
            real_uv_jobs = {
                "where_python": (["where", "python"], env_real_uv),
                "where_python3": (["where", "python3"], env_real_uv),
                "real_help": ([win_path(ctrl_cmd), "--help"], env_real_uv),
                "real_tl_help": ([win_path(ctrl_cmd), "timeline", "--help"], env_real_uv),
                "real_coloc": ([win_path(ctrl_cmd), "timeline", "summary", win_path(tl_file), "--json"], env_coloc_iso),
            }

        jobs: dict[str, tuple[list[str], dict[str, str]]] = {
            "store_help": ([win_path(ctrl_cmd), "--help"], {**env_store_uv, "VSIL_TEST_UV_ENV_LOG": win_path(self.dir / "uv_env_help.json")}),
            "store_tl_help": ([win_path(ctrl_cmd), "timeline", "--help"], {**env_store_uv, "VSIL_TEST_UV_ENV_LOG": win_path(self.dir / "uv_env_tl_help.json")}),
            "store_sum": ([win_path(ctrl_cmd), "timeline", "summary", win_path(tl_file), "--json"], {**env_store_uv, "VSIL_TEST_UV_ENV_LOG": win_path(uv_env_log)}),
            "none": ([win_path(ctrl_cmd), "--help"], env_none),
            "exp_bad": ([win_path(ctrl_cmd), "timeline", "--help"], env_exp_bad),
            "exp_home": ([win_path(ctrl_cmd), "timeline", "--help"], env_exp_bad_home),
            "bad_cli": ([win_path(ctrl_cmd), "timeline", "--bogus-flag"], env_spy),
            "gui": ([win_path(gui_cmd)], {**env_store_uv, "VSIL_TEST_UV_ENV_LOG": win_path(self.dir / "uv_env_gui.json")}),
            "caller": ([win_path(caller)], {**env_store_uv, "VSIL_TEST_UV_ENV_LOG": win_path(self.dir / "uv_env_caller.json")}),
            **real_uv_jobs,
        }
        if base_py.is_file():
            env_base_py = dict(self._base_clean_env(os.pathsep.join([win_path(base_py.parent), win_base])), **polluted)
            jobs["no_yaml"] = ([win_path(ctrl_cmd), "migrate-check", "--json", win_path(sample_yaml)], env_base_py)
        if has_yaml:
            env_with_yaml = dict(
                self._base_clean_env(os.pathsep.join([win_path(Path(sys.executable).parent), win_base])),
                **polluted,
            )
            jobs["with_yaml"] = ([win_path(ctrl_cmd), "migrate-check", "--json", win_path(sample_yaml)], env_with_yaml)

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 4)) as pool:
            futs = {name: pool.submit(_run, cmd, env) for name, (cmd, env) in jobs.items()}
            res = {name: fut.result() for name, fut in futs.items()}

        # Assert Section 1 (Store alias rejection + fake uv fallback + env sanitization + timeline JSON).
        for name in ("store_help", "store_tl_help"):
            p = res[name]
            self.assertEqual(p.returncode, 0, (name, p.stdout, p.stderr))
        p_sum = res["store_sum"]
        self.assertEqual(p_sum.returncode, 0, (p_sum.stdout, p_sum.stderr))
        summary = json.loads(p_sum.stdout)
        self.assertEqual(summary["recorded_to_ms"], 100.0)
        self.assertEqual(summary["variables"]["items"][0]["final"], 1500)
        seen_uv_env = json.loads(uv_env_log.read_text(encoding="utf-8"))
        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertIsNone(seen_uv_env[stripped], stripped)
        self.assertEqual(seen_uv_env["PYTHONUTF8"], "1")
        expected_py_dir = ntpath.normcase(win_path(tools / "python"))
        actual_py_paths = [
            ntpath.normcase(win_path(entry))
            for entry in (seen_uv_env["PYTHONPATH"] or "").split(";")
            if entry
        ]
        self.assertIn(expected_py_dir, actual_py_paths, seen_uv_env["PYTHONPATH"])

        # Assert Section 2 (real uv post-warm checks + co-located python isolation).
        if real_uv:
            for name in ("where_python", "where_python3"):
                self.assertNotEqual(res[name].returncode, 0, (name, res[name].stdout))
            for name in ("real_help", "real_tl_help"):
                p_help = res[name]
                self.assertEqual(p_help.returncode, 0, (name, p_help.stdout, p_help.stderr))
            p_coloc = res["real_coloc"]
            self.assertEqual(p_coloc.returncode, 0, (p_coloc.stdout, p_coloc.stderr))
            self.assertEqual(json.loads(p_coloc.stdout)["recorded_to_ms"], 100.0)
            self.assertTrue(coloc_uv_log.is_file(), "expected isolated real uv to be invoked")
            self.assertFalse(coloc_py_log.exists(), "co-located python must never be invoked")

        # Assert Section 3 (neither Python nor uv -> exit 2).
        p_none = res["none"]
        self.assertEqual(p_none.returncode, 2, (p_none.stdout, p_none.stderr))
        self.assertIn("install uv", p_none.stderr.lower())

        # Assert Section 4 (explicit VEHICLE_SIL_PYTHON error paths).
        p_exp_bad = res["exp_bad"]
        self.assertEqual(p_exp_bad.returncode, 2)
        self.assertIn("VEHICLE_SIL_PYTHON", p_exp_bad.stderr)
        p_exp_home = res["exp_home"]
        self.assertEqual(p_exp_home.returncode, 2)
        self.assertIn("VEHICLE_SIL_PYTHON", p_exp_home.stderr)

        # Assert Section 5 (invalid CLI args preserve stderr/exit code without retrying another Python).
        p_bad_cli = res["bad_cli"]
        self.assertEqual(p_bad_cli.returncode, 2)
        self.assertIn("error:", p_bad_cli.stderr)
        m_calls = [line for line in spy_log.read_text(encoding="utf-8").splitlines() if "-m vehicle_sil_control" in line]
        self.assertEqual(len(m_calls), 1, m_calls)

        # Assert Section 6 (migrate-check PyYAML enforcement and polluted PYTHONHOME stripping).
        if "no_yaml" in res and res["no_yaml"].returncode != 0:
            self.assertEqual(res["no_yaml"].returncode, 2)
            self.assertIn("get_tools.py --setup-venv", res["no_yaml"].stderr)
        if "with_yaml" in res:
            p_with_yaml = res["with_yaml"]
            self.assertEqual(p_with_yaml.returncode, 0, (p_with_yaml.stdout, p_with_yaml.stderr))
            self.assertIn("checked_files", json.loads(p_with_yaml.stdout))

        # Assert Section 7 (vehicle-sil-gui.cmd strips conflicting vars in uv child).
        p_gui = res["gui"]
        self.assertEqual(p_gui.returncode, 0, (p_gui.stdout, p_gui.stderr))
        gui_child_env = json.loads(p_gui.stdout)
        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertIsNone(gui_child_env[stripped], stripped)
        self.assertEqual(gui_child_env["PYTHONUTF8"], "1")

        # Assert Section 8 (caller batch environment unchanged via setlocal).
        p_caller = res["caller"]
        self.assertEqual(p_caller.returncode, 0, (p_caller.stdout, p_caller.stderr))
        self.assertIn("AFTER=KEEP_ME", p_caller.stdout)

    @unittest.skipIf(sys.platform == "win32", "POSIX /bin/sh wrapper execution")
    def test_posix_control_and_gui_sh_wrappers_end_to_end(self) -> None:
        import json
        import os

        tools, tl_file = self._stage_tools()
        ctrl_sh = tools / "bin" / "vehicle-sil-control"
        gui_sh = tools / "bin" / "vehicle-sil-gui"

        # 1. Broken python3 shim on PATH + fake uv shim on PATH -> skips broken python3, falls back to uv, strips vars.
        fake_bad = self.dir / "fake_bad"
        fake_bad.mkdir()
        for name in ("python3", "python"):
            p_bad = fake_bad / name
            p_bad.write_text("#!/bin/sh\necho 'not python' >&2\nexit 127\n", encoding="utf-8")
            p_bad.chmod(0o755)

        fake_uv_dir = self.dir / "fake_uv"
        fake_uv_dir.mkdir()
        uv_env_log = self.dir / "uv_env_posix.json"
        uv_helper = fake_uv_dir / "uv_helper.py"
        uv_helper.write_text(
            "import json, os, subprocess, sys\n"
            "args = sys.argv[1:]\n"
            "idx = args.index('python')\n"
            f"log_path = os.environ.get('VSIL_TEST_UV_ENV_LOG') or {str(uv_env_log)!r}\n"
            "open(log_path, 'w', encoding='utf-8').write(json.dumps({k: os.environ.get(k) for k in ("
            "'PYTHONHOME', '__PYVENV_LAUNCHER__', 'VIRTUAL_ENV', 'UV_PYTHON', 'UV_PYTHON_PREFERENCE', "
            "'UV_NO_MANAGED_PYTHON', 'PYTHONPATH', 'PYTHONUTF8')}))\n"
            "py_args = args[idx + 1:]\n"
            "if '-c' in py_args:\n"
            "    code = py_args[py_args.index('-c') + 1]\n"
            "    exec(compile(code, '<probe>', 'exec'), {'__name__': '__main__'})\n"
            "    raise SystemExit(0)\n"
            f"raise SystemExit(subprocess.call([{sys.executable!r}, *py_args]))\n",
            encoding="utf-8",
        )
        uv_shim = fake_uv_dir / "uv"
        uv_shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" -S -P "{uv_helper}" "$@"\n', encoding="utf-8")
        uv_shim.chmod(0o755)

        polluted = {
            "PYTHONHOME": str(self.dir / "bogus-pyhome"),
            "__PYVENV_LAUNCHER__": str(self.dir / "bogus-launcher"),
            "VIRTUAL_ENV": str(self.dir / "bogus-venv"),
            "UV_PYTHON": "3.99",
            "UV_PYTHON_PREFERENCE": "only-system",
            "UV_NO_MANAGED_PYTHON": "1",
            "PYTHONUTF8": "1",
        }
        # Only fake_bad + fake_uv_dir + /usr/bin:/bin (ensure no real python in /usr/bin overrides fake_bad? No, fake_bad is first,
        # if /usr/bin has python3, control.sh would find /usr/bin/python3 after skipping fake_bad! To test uv fallback deterministically,
        # build a tiny posix_bin containing only core POSIX utilities: sh, dirname, readlink, tr, sed, env.)
        posix_bin = self.dir / "posix_bin"
        posix_bin.mkdir()
        for util in ("sh", "dirname", "readlink", "tr", "sed", "env"):
            found = Path("/usr/bin") / util
            if not found.exists():
                found = Path("/bin") / util
            if found.exists():
                (posix_bin / util).symlink_to(found)

        gui_pkg = tools / "python" / "vehicle_sil_gui"
        gui_pkg.mkdir(parents=True, exist_ok=True)
        (gui_pkg / "__init__.py").write_text("", encoding="utf-8")
        (gui_pkg / "__main__.py").write_text(
            "import json, os; print(json.dumps({k: os.environ.get(k) for k in ("
            "'PYTHONHOME', '__PYVENV_LAUNCHER__', 'VIRTUAL_ENV', 'UV_PYTHON', 'UV_PYTHON_PREFERENCE', "
            "'UV_NO_MANAGED_PYTHON', 'PYTHONUTF8')}))\n",
            encoding="utf-8",
        )

        env_uv = dict(self._base_clean_env(f"{fake_bad}:{fake_uv_dir}:{posix_bin}"), **polluted)
        env_none = self._base_clean_env(str(posix_bin))
        env_bad_exp = dict(env_uv, VEHICLE_SIL_PYTHON=str(self.dir / "no-such-python"))
        env_gui = {**env_uv, "VSIL_TEST_UV_ENV_LOG": str(self.dir / "uv_env_posix_gui.json")}

        def _run_sh(cmd: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
            return subprocess.run(cmd, cwd=self.dir, env=env, capture_output=True, text=True)

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            f_sum = pool.submit(_run_sh, ["/bin/sh", str(ctrl_sh), "timeline", "summary", str(tl_file), "--json"], env_uv)
            f_none = pool.submit(_run_sh, ["/bin/sh", str(ctrl_sh), "--help"], env_none)
            f_bad = pool.submit(_run_sh, ["/bin/sh", str(ctrl_sh), "--help"], env_bad_exp)
            f_gui = pool.submit(_run_sh, ["/bin/sh", str(gui_sh)], env_gui)
            p_sum, p_none, p_bad_exp, p_gui = f_sum.result(), f_none.result(), f_bad.result(), f_gui.result()

        self.assertEqual(p_sum.returncode, 0, (p_sum.stdout, p_sum.stderr))
        self.assertEqual(json.loads(p_sum.stdout)["recorded_to_ms"], 100.0)
        seen_uv_env = json.loads(uv_env_log.read_text(encoding="utf-8"))
        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertIsNone(seen_uv_env[stripped], stripped)
        self.assertEqual(seen_uv_env["PYTHONUTF8"], "1")

        # 2. Neither Python nor uv -> exit 2 with clear install message.
        self.assertEqual(p_none.returncode, 2, (p_none.stdout, p_none.stderr))
        self.assertIn("install uv", p_none.stderr.lower())

        # 3. Broken explicit VEHICLE_SIL_PYTHON fails clearly without falling back.
        self.assertEqual(p_bad_exp.returncode, 2)
        self.assertIn("VEHICLE_SIL_PYTHON", p_bad_exp.stderr)

        # 4. vehicle-sil-gui strips all 6 conflicting vars when invoking uv.
        self.assertEqual(p_gui.returncode, 0, (p_gui.stdout, p_gui.stderr))
        gui_env = json.loads(p_gui.stdout)
        for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
            self.assertIsNone(gui_env[stripped], stripped)
        self.assertEqual(gui_env["PYTHONUTF8"], "1")

    def test_control_wrapper_missing_deps_guidance(self) -> None:
        # Both wrappers keep stdlib/uv paths intact and print actionable alternatives when deps are missing.
        self.assertIn("run_uv_stdlib", pkg_templates.CONTROL_SH_WRAPPER)
        self.assertIn("-S -P -m vehicle_sil_control", pkg_templates.CONTROL_SH_WRAPPER)
        self.assertIn(":try_uv_stdlib", pkg_templates.CONTROL_CMD_WRAPPER)
        self.assertIn("-S -P -m vehicle_sil_control", pkg_templates.CONTROL_CMD_WRAPPER)

        cmd_missing = pkg_templates.CONTROL_CMD_WRAPPER.split(":missing_deps", 1)[1]
        self.assertIn("Run: python get_tools.py --setup-venv 1>&2", cmd_missing)
        self.assertIn("VEHICLE_SIL_PYTHON", cmd_missing)
        self.assertIn(
            'python -m pip install --require-hashes -r "%VSIL_TOOLS%\\python\\requirements-control.txt"',
            cmd_missing,
        )
        self.assertIn("%VSIL_IMPORT%", cmd_missing)

        if sys.platform == "win32":
            return

        tools = self.dir / "tools with spaces"
        (tools / "bin").mkdir(parents=True)
        (tools / "python").mkdir(parents=True)
        ctrl_sh = tools / "bin" / "vehicle-sil-control"
        ctrl_sh.write_text(pkg_templates.CONTROL_SH_WRAPPER, encoding="ascii", newline="\n")
        ctrl_sh.chmod(0o755)
        resolved_tools = tools.resolve()

        # Fake Python that passes the stdlib probe (-S -P) but fails third-party imports (yaml / grpc).
        fake_py = self.dir / "stdlib_only_py"
        fake_py.write_text(
            "#!/bin/sh\n"
            'for a in "$@"; do\n'
            '  if [ "$a" = "-S" ]; then exit 0; fi\n'
            "done\n"
            "exit 1\n",
            encoding="utf-8",
        )
        fake_py.chmod(0o755)

        env = dict(self._base_clean_env("/usr/bin:/bin"), VEHICLE_SIL_PYTHON=str(fake_py))
        p_yaml = subprocess.run(
            ["/bin/sh", str(ctrl_sh), "migrate-check", "simulation.yaml"],
            cwd=self.dir,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_yaml.returncode, 2, (p_yaml.stdout, p_yaml.stderr))
        self.assertIn("import yaml", p_yaml.stderr)
        self.assertIn("Run: python3 get_tools.py --setup-venv", p_yaml.stderr)
        self.assertIn("VEHICLE_SIL_PYTHON", p_yaml.stderr)
        self.assertIn(
            f'python3 -m pip install --require-hashes -r "{resolved_tools}/python/requirements-control.txt"',
            p_yaml.stderr,
        )

        p_grpc = subprocess.run(
            ["/bin/sh", str(ctrl_sh), "can", "--summary"],
            cwd=self.dir,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_grpc.returncode, 2, (p_grpc.stdout, p_grpc.stderr))
        self.assertIn("import grpc", p_grpc.stderr)

        # Simulate MSYS2 cygpath on Linux (including XSI echo shells like bash -O xpg_echo / dash)
        # to verify backslashes (\r in \requirements-control.txt) are not corrupted.
        fake_msys_bin = self.dir / "fake_msys_bin"
        fake_msys_bin.mkdir()
        fake_cygpath = fake_msys_bin / "cygpath"
        fake_cygpath.write_text(
            "#!/bin/sh\n"
            'printf \'C:\\\\msys tools\\\\python\\\\requirements-control.txt\\n\'\n',
            encoding="utf-8",
        )
        fake_cygpath.chmod(0o755)
        msys_env = dict(self._base_clean_env(f"{fake_msys_bin}:/usr/bin:/bin"), VEHICLE_SIL_PYTHON=str(fake_py))
        import shutil

        shells: list[list[str]] = [["/bin/sh"]]
        bash = shutil.which("bash")
        if bash:
            shells.append([bash, "-O", "xpg_echo"])
        dash = shutil.which("dash")
        if dash:
            shells.append([dash])
        for shell_cmd in shells:
            p_msys = subprocess.run(
                [*shell_cmd, str(ctrl_sh), "migrate-check", "simulation.yaml"],
                cwd=self.dir,
                env=msys_env,
                capture_output=True,
                text=False,
            )
            stderr_raw = p_msys.stderr
            stderr_text = stderr_raw.decode("utf-8", errors="replace")
            self.assertEqual(p_msys.returncode, 2, (shell_cmd, p_msys.stdout, stderr_raw))
            self.assertNotIn(b"\r", stderr_raw, f"{shell_cmd} corrupted backslash escape into CR: {stderr_raw!r}")
            self.assertIn(
                r'python3 -m pip install --require-hashes -r "C:\msys tools\python\requirements-control.txt"',
                stderr_text,
                f"{shell_cmd}: {stderr_text!r}",
            )

        # Verify VEHICLE_SIL_PYTHON with backslashes is also preserved verbatim under XSI echo shells.
        if bash:
            p_bad_bs = subprocess.run(
                [bash, "-O", "xpg_echo", str(ctrl_sh), "--help"],
                cwd=self.dir,
                env=dict(self._base_clean_env("/usr/bin:/bin"), VEHICLE_SIL_PYTHON=r"C:\new\tools\run\python.exe"),
                capture_output=True,
                text=False,
            )
            self.assertEqual(p_bad_bs.returncode, 2, p_bad_bs.stderr)
            self.assertNotIn(b"\r", p_bad_bs.stderr, f"CR corruption in VEHICLE_SIL_PYTHON: {p_bad_bs.stderr!r}")
            self.assertIn(r"C:\new\tools\run\python.exe", p_bad_bs.stderr.decode("utf-8", errors="replace"))

    def test_stage_licenses_extracts_silkit_and_rapidyaml_notices(self) -> None:
        silkit = ROOT / "external" / "sil-kit"
        if not (silkit / "LICENSE").is_file():
            self.skipTest("external/sil-kit submodule is not initialized")

        prebuilt = self.dir / "prebuilt-silkit-lic"
        (prebuilt / "licenses" / "grpc").mkdir(parents=True)
        (prebuilt / "licenses" / "msys2").mkdir(parents=True)
        web_lic = self.dir / "3rdpartylicenses.txt"
        web_lic.write_text("MIT\n", encoding="utf-8")
        out_lic = self.dir / "staged-licenses"

        with mock.patch.object(pkg_common, "LOG_DIR", self.dir / "logs"):
            step = pkg_common.Step("test", "silkit-licenses")
            try:
                pkg_deps.stage_licenses(
                    step,
                    self.dir / "unused-build",
                    out_lic,
                    web_lic,
                    bundled=[],
                    allow_missing=False,
                    prebuilt=prebuilt,
                )
            finally:
                step.close()

        for rel in pkg_deps.SILKIT_LICENSES:
            self.assertTrue((out_lic / "sil-kit" / rel).is_file(), f"missing staged SIL Kit license: {rel}")
        ryml_notices = out_lic / "sil-kit" / "ThirdParty" / "rapidyaml-notices.txt"
        self.assertTrue(ryml_notices.is_file())
        text = ryml_notices.read_text(encoding="utf-8")
        self.assertIn("rapidyaml", text)
        self.assertIn("Copyright", text)


if __name__ == "__main__":
    unittest.main()
