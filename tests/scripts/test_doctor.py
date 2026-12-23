# SPDX-License-Identifier: MIT
"""Unit tests for scripts/doctor.py on mocked Windows (PowerShell / MSYS2 UCRT64 / MINGW64 / Choco MinGW)
and mocked Linux environments. Stdlib-only and runnable on both Linux and Windows.

    python tests/scripts/test_doctor.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "doctor.py"
spec = importlib.util.spec_from_file_location("doctor", SCRIPT)
assert spec is not None and spec.loader is not None
doctor = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = doctor
spec.loader.exec_module(doctor)

LINUX_ONLY_TOKENS = ("Fedora", "Ubuntu", "clang++", "--with-deps", "linux-gcc-control")


def _all_report_text(items: list[dict[str, object]]) -> str:
    parts: list[str] = []
    for item in items:
        for key in ("name", "detail", "for", "fix"):
            parts.append(str(item.get(key, "")))
    return "\n".join(parts)


class DoctorTest(unittest.TestCase):
    def _run_doctor(
        self,
        *,
        windows: bool,
        env: dict[str, str],
        which_map: dict[str, str | None],
        run_handler,
        yaml_available: bool = True,
        json_mode: bool = True,
    ) -> tuple[int, str, dict[str, object] | None]:
        out = io.StringIO()
        real_import = doctor.importlib.import_module

        def fake_import(name: str, package: str | None = None):
            if name == "yaml":
                if not yaml_available:
                    raise ModuleNotFoundError("No module named 'yaml'")
                mod = types.ModuleType("yaml")
                mod.__version__ = "6.0.2"
                mod.__file__ = r"C:\msys64\ucrt64\lib\python3.12\site-packages\yaml\__init__.py"
                return mod
            return real_import(name, package)

        with (
            mock.patch.object(doctor, "WINDOWS", windows),
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(doctor.shutil, "which", side_effect=lambda cmd: which_map.get(cmd)),
            mock.patch.object(doctor, "run", side_effect=run_handler),
            mock.patch.object(doctor.importlib, "import_module", side_effect=fake_import),
            contextlib.redirect_stdout(out),
        ):
            rc = doctor.main(["--json"] if json_mode else [])
        text = out.getvalue()
        payload = json.loads(text) if json_mode else None
        return rc, text, payload

    @staticmethod
    def _base_run_handler(
        *,
        gxx_banner: str,
        ucrt_macro: bool,
        cmake_version: str = "cmake version 3.31.2",
        clang_ok: bool = True,
        link_ok: bool = True,
    ):
        def handler(*command: str, input_text: str | None = None) -> tuple[int, str]:
            exe = command[0]
            args = command[1:]
            if exe == "git" and args == ("submodule", "status", "--recursive"):
                return 0, " 1234567890abcdef external/sil-kit (v4.5.0)"
            if args == ("--version",):
                low = exe.lower()
                if "git" in low:
                    return 0, "git version 2.47.0"
                if "cmake" in low:
                    return 0, cmake_version
                if "ninja" in low:
                    return 0, "1.12.1"
                if "uv" in low:
                    return 0, "uv 0.6.0"
                if "node" in low:
                    return 0, "v24.15.0"
                if "npm" in low:
                    return 0, "11.12.1"
                if "clang++" in low:
                    return (0, "clang version 19.1.0") if clang_ok else (1, "")
                if "g++" in low:
                    return 0, gxx_banner
                return 0, "1.0.0"
            if "-std=c++20" in args and "-fsyntax-only" in args:
                return 0, ""
            if "-E" in args and "-dM" in args:
                if input_text and "#include <stdio.h>" in input_text and ucrt_macro:
                    return 0, "#define _UCRT 1\n#define __MINGW64__ 1\n"
                return 0, "#define __MSVCRT__ 1\n#define __MINGW64__ 1\n"
            if any(a.startswith("-fsanitize=") or a == "-static-libstdc++" for a in args):
                return (0, "") if link_ok else (1, "cannot find library")
            return 0, ""

        return handler

    def test_windows_powershell_with_choco_mingw_rejects_compiler_and_omits_linux_strings(self) -> None:
        which_map = {
            "git": r"C:\Program Files\Git\cmd\git.exe",
            "cmake": r"C:\Program Files\CMake\bin\cmake.exe",
            "ninja": r"C:\Tools\ninja.exe",
            "g++": r"C:\ProgramData\mingw64\mingw64\bin\g++.EXE",
            "uv": r"C:\Users\dev\.local\bin\uv.exe",
            "node": r"C:\nvm4w\nodejs\node.exe",
            "npm": r"C:\nvm4w\nodejs\npm.cmd",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
            ucrt_macro=True,
        )
        rc, raw, payload = self._run_doctor(
            windows=True,
            env={},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=False,
            json_mode=True,
        )
        self.assertEqual(rc, 1)
        assert payload is not None
        self.assertEqual(payload["vehicle_sil_doctor"], 1)
        self.assertEqual(payload["result"], "missing")
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertFalse(by_name["C++ compiler"]["ok"])
        self.assertTrue(by_name["C++ compiler"]["needed"])
        self.assertIn("not MSYS2 UCRT64 GCC", str(by_name["C++ compiler"]["detail"]))
        self.assertIn("pacman -S --needed mingw-w64-ucrt-x86_64-gcc", str(by_name["C++ compiler"]["fix"]))
        self.assertFalse(by_name["MSYS2 shell"]["ok"])
        self.assertTrue(by_name["MSYS2 shell"]["needed"])
        self.assertFalse(by_name["PyYAML"]["ok"])
        self.assertTrue(by_name["PyYAML"]["needed"])
        self.assertIn("mingw-w64-ucrt-x86_64-python-yaml", str(by_name["PyYAML"]["fix"]))
        self.assertNotIn("clang++", by_name)

        combined = _all_report_text(payload["items"]) + "\n" + raw
        for forbidden in LINUX_ONLY_TOKENS:
            self.assertNotIn(forbidden, combined, f"Linux-only token {forbidden!r} leaked on Windows")

        # Also check human-readable text mode contains no Linux-only strings.
        rc_txt, txt, _ = self._run_doctor(
            windows=True,
            env={},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=False,
            json_mode=False,
        )
        self.assertEqual(rc_txt, 1)
        for forbidden in LINUX_ONLY_TOKENS:
            self.assertNotIn(forbidden, txt, f"Linux-only token {forbidden!r} leaked in text mode on Windows")

    def test_windows_msys2_ucrt64_with_choco_mingw_leaking_on_path_is_rejected(self) -> None:
        which_map = {
            "git": r"C:\msys64\usr\bin\git.exe",
            "cmake": r"C:\msys64\ucrt64\bin\cmake.exe",
            "ninja": r"C:\msys64\ucrt64\bin\ninja.exe",
            "g++": r"C:\ProgramData\mingw64\mingw64\bin\g++.EXE",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
            ucrt_macro=True,
        )
        rc, _raw, payload = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64", "MINGW_PREFIX": "/ucrt64"},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=True,
        )
        self.assertEqual(rc, 1)
        assert payload is not None
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertTrue(by_name["MSYS2 shell"]["ok"])
        self.assertFalse(by_name["C++ compiler"]["ok"])
        self.assertTrue(by_name["C++ compiler"]["needed"])
        self.assertIn("not MSYS2 UCRT64 GCC", str(by_name["C++ compiler"]["detail"]))

    def test_windows_msys2_ucrt64_with_mingw64_msvcrt_compiler_is_rejected(self) -> None:
        which_map = {
            "git": r"C:\msys64\usr\bin\git.exe",
            "cmake": r"C:\msys64\ucrt64\bin\cmake.exe",
            "ninja": r"C:\msys64\ucrt64\bin\ninja.exe",
            "g++": r"C:\msys64\mingw64\bin\g++.EXE",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (Rev4, Built by MSYS2 project) 16.2.0",
            ucrt_macro=False,
        )
        rc, _raw, payload = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64", "MINGW_PREFIX": "/ucrt64"},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=True,
        )
        self.assertEqual(rc, 1)
        assert payload is not None
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertFalse(by_name["C++ compiler"]["ok"])
        self.assertIn("_UCRT", str(by_name["C++ compiler"]["detail"]))

    def test_windows_msys2_ucrt64_valid_environment_passes_and_guides_powershell_for_absent_gui_tools(self) -> None:
        which_map = {
            "git": r"C:\msys64\usr\bin\git.exe",
            "cmake": r"C:\msys64\ucrt64\bin\cmake.exe",
            "ninja": r"C:\msys64\ucrt64\bin\ninja.exe",
            "g++": r"C:\msys64\ucrt64\bin\g++.EXE",
            "grpc_cpp_plugin": r"C:\msys64\ucrt64\bin\grpc_cpp_plugin.exe",
            # uv, node, npm absent in MSYS2 UCRT64 shell
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (Rev4, Built by MSYS2 project) 16.2.0",
            ucrt_macro=True,
            cmake_version="cmake version 3.25.0",  # triggers CMake for gRPC fix text check
        )
        rc, raw, payload = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64", "MINGW_PREFIX": "/ucrt64"},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=True,
        )
        self.assertEqual(rc, 0, raw)
        assert payload is not None
        self.assertEqual(payload["vehicle_sil_doctor"], 1)
        self.assertEqual(payload["result"], "ok")
        by_name = {item["name"]: item for item in payload["items"]}
        for required in ("Python", "git", "CMake", "Ninja", "C++ compiler", "submodules", "MSYS2 shell", "PyYAML"):
            self.assertTrue(by_name[required]["ok"], f"{required}: {by_name[required]}")
            self.assertTrue(by_name[required]["needed"])
        self.assertTrue(by_name["gRPC (MSYS2)"]["ok"])
        self.assertFalse(by_name["gRPC (MSYS2)"]["needed"])
        self.assertIn("windows-mingw-control", str(by_name["CMake for gRPC"]["for"]))
        self.assertIn("mingw-w64-ucrt-x86_64-grpc", str(by_name["CMake for gRPC"]["fix"]))
        self.assertIn("PowerShell", str(by_name["uv"]["fix"]))
        self.assertIn("PowerShell", str(by_name["Node.js"]["fix"]))
        self.assertIn("PowerShell", str(by_name["Playwright Chromium"]["fix"]))
        self.assertNotIn("clang++", by_name)

        combined = _all_report_text(payload["items"]) + "\n" + raw
        for forbidden in LINUX_ONLY_TOKENS:
            self.assertNotIn(forbidden, combined, f"Linux-only token {forbidden!r} leaked on Windows")

    def test_windows_msys2_ucrt64_compiler_outside_ucrt64_shell_is_rejected(self) -> None:
        which_map = {
            "git": r"C:\Program Files\Git\cmd\git.exe",
            "cmake": r"C:\msys64\ucrt64\bin\cmake.exe",
            "ninja": r"C:\msys64\ucrt64\bin\ninja.exe",
            "g++": r"C:\msys64\ucrt64\bin\g++.EXE",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (Rev4, Built by MSYS2 project) 16.2.0",
            ucrt_macro=True,
        )
        rc, _raw, payload = self._run_doctor(
            windows=True,
            env={},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=True,
        )
        self.assertEqual(rc, 1)
        assert payload is not None
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertFalse(by_name["C++ compiler"]["ok"])
        self.assertIn("MSYSTEM=(not set)", str(by_name["C++ compiler"]["detail"]))

    def test_linux_mode_retains_clang_sanitizers_and_linux_hints(self) -> None:
        which_map = {
            "git": "/usr/bin/git",
            "cmake": "/usr/bin/cmake",
            "ninja": "/usr/bin/ninja",
            "g++": "/usr/bin/g++",
            "clang++": "/usr/bin/clang++",
            "uv": "/usr/local/bin/uv",
            "node": "/usr/bin/node",
            "npm": "/usr/bin/npm",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++ (GCC) 14.2.1 20250110 (Red Hat 14.2.1-7)",
            ucrt_macro=False,
            cmake_version="cmake version 3.26.0",
            link_ok=True,
        )
        rc, raw, payload = self._run_doctor(
            windows=False,
            env={},
            which_map=which_map,
            run_handler=run_fn,
            yaml_available=False,
        )
        self.assertEqual(rc, 0, raw)
        assert payload is not None
        self.assertEqual(payload["result"], "ok")
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertNotIn("MSYS2 shell", by_name)
        self.assertNotIn("PyYAML", by_name)
        self.assertNotIn("gRPC (MSYS2)", by_name)
        self.assertIn("clang++", by_name)
        self.assertTrue(by_name["clang++"]["ok"])
        self.assertIn("linux-gcc-control", str(by_name["CMake for gRPC"]["for"]))
        self.assertIn("--with-deps", str(by_name["Playwright Chromium"]["fix"]))
        for expected in (
            "libstdc++ (static)",
            "GCC sanitizers",
            "GCC ThreadSanitizer",
            "Clang sanitizers",
            "Clang ThreadSanitizer",
        ):
            self.assertIn(expected, by_name)
            self.assertTrue(by_name[expected]["ok"])


if __name__ == "__main__":
    unittest.main()
