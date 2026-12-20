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
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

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
        smoke_state: dict[str, object] = {
            "variables_state": "ready",
            "all_writes_applied": True,
            "speed_val": 1800,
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
                                "peers": [{"name": "Engine", "connected": True, "step0_eligible": True}],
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
                if length:
                    self.rfile.read(length)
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
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)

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

            # Control smoke failure cases must fail and still attempt stop-session cleanup.
            for label, override in (
                ("variables_off", {"variables_state": "off"}),
                ("variables_failed", {"variables_state": "failed"}),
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


if __name__ == "__main__":
    unittest.main()
