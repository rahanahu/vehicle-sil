# SPDX-License-Identifier: MIT
"""Unit tests for scripts/doctor.py on mocked Windows (PowerShell / MSYS2 UCRT64 / MINGW64 / CLANG64 / Choco MinGW)
and mocked Linux environments. Stdlib-only, filesystem-isolated, and runnable on both Linux and Windows (including `-S`).

    python tests/scripts/test_doctor.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path, PureWindowsPath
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
    def setUp(self) -> None:
        # A tool name in the parent directory must not change the mocked version banner.
        self._tmp = tempfile.TemporaryDirectory(prefix="uv-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp_dir = Path(self._tmp.name)
        self.fake_root = self.tmp_dir / "repo"
        self.fake_root.mkdir()
        (self.fake_root / ".git").mkdir()

    def _make_msys2_ucrt64_prefix(self, *, with_grpc_cmake: bool = False) -> Path:
        prefix = self.tmp_dir / "msys64" / "ucrt64"
        (prefix / "bin").mkdir(parents=True, exist_ok=True)
        if with_grpc_cmake:
            cfg = prefix / "lib" / "cmake" / "grpc" / "gRPCConfig.cmake"
            cfg.parent.mkdir(parents=True, exist_ok=True)
            cfg.write_text("# fake gRPCConfig\n", encoding="utf-8")
        return prefix

    def _run_doctor(
        self,
        *,
        windows: bool,
        env: dict[str, str],
        which_map: dict[str, str | None],
        run_handler,
        has_playwright: bool = False,
        json_mode: bool = True,
    ) -> tuple[int, str, dict[str, object] | None]:
        # Fresh repo root per call so node_modules/playwright state never leaks across calls or from the host.
        call_root = Path(tempfile.mkdtemp(dir=self.tmp_dir))
        (call_root / ".git").mkdir()
        if has_playwright:
            (call_root / "gui" / "web" / "node_modules" / "playwright").mkdir(parents=True)
        out = io.StringIO()
        with (
            mock.patch.object(doctor, "ROOT", call_root),
            mock.patch.object(doctor, "WINDOWS", windows),
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(doctor.shutil, "which", side_effect=lambda cmd: which_map.get(cmd)),
            mock.patch.object(doctor, "run", side_effect=run_handler),
            contextlib.redirect_stdout(out),
        ):
            rc = doctor.main(["--json"] if json_mode else [])
        text = out.getvalue()
        payload = json.loads(text) if json_mode else None
        return rc, text, payload

    @staticmethod
    def _base_run_handler(
        *,
        gxx_banner: str = "g++.EXE (Rev4, Built by MSYS2 project) 16.2.0",
        macros_text: str = "#define __GNUC__ 16\n#define __MINGW64__ 1\n#define _UCRT 1\n",
        cmake_version: str = "cmake version 3.31.2",
        clang_ok: bool = True,
        link_ok: bool = True,
        yaml_ok: bool = True,
        playwright_ok: bool = False,
        recorded_calls: list[tuple[str, ...]] | None = None,
    ):
        def handler(*command: str, input_text: str | None = None) -> tuple[int, str]:
            if recorded_calls is not None:
                recorded_calls.append(command)
            exe = command[0]
            args = command[1:]
            if exe == "git" and args == ("submodule", "status", "--recursive"):
                return 0, " 1234567890abcdef external/sil-kit (v4.5.0)"
            if len(args) >= 2 and args[0] == "-c" and "import yaml" in args[1]:
                if yaml_ok:
                    return 0, "6.0.3\nC:/msys64/ucrt64/lib/python3.14/site-packages/yaml/__init__.py"
                return 1, "ModuleNotFoundError: No module named 'yaml'"
            if len(args) >= 2 and args[0] == "-e" and "playwright" in args[1]:
                return (0, "") if playwright_ok else (1, "Executable doesn't exist")
            if args == ("--version",):
                low = PureWindowsPath(exe).name.lower()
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
                    return (0, gxx_banner if "clang" in gxx_banner.lower() else "clang version 19.1.0") if clang_ok else (1, "")
                if "g++" in low or "gcc" in low:
                    return 0, gxx_banner
                return 0, "1.0.0"
            if "-std=c++20" in args and "-fsyntax-only" in args:
                return 0, ""
            if "-E" in args and "-dM" in args:
                if input_text and "#include <stdio.h>" in input_text:
                    return 0, macros_text
                return 0, ""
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
            "python3": r"C:\repo\.venv\Scripts\python.exe",
            "uv": r"C:\Users\dev\.local\bin\uv.exe",
            "node": r"C:\nvm4w\nodejs\node.exe",
            "npm": r"C:\nvm4w\nodejs\npm.cmd",
        }
        run_fn = self._base_run_handler(
            gxx_banner="g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
            macros_text="#define __GNUC__ 15\n#define __MINGW64__ 1\n#define _UCRT 1\n",
            yaml_ok=True,  # even if .venv has PyYAML, outside MSYS2 UCRT64 must fail
            playwright_ok=False,
        )
        for has_playwright in (False, True):
            rc, raw, payload = self._run_doctor(
                windows=True,
                env={},
                which_map=which_map,
                run_handler=run_fn,
                has_playwright=has_playwright,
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
            self.assertFalse(by_name["Playwright Chromium"]["ok"])
            self.assertTrue(str(by_name["Playwright Chromium"]["fix"]))
            self.assertIn("PowerShell", str(by_name["Playwright Chromium"]["fix"]))
            self.assertNotIn("clang++", by_name)

            combined = _all_report_text(payload["items"]) + "\n" + raw
            for forbidden in LINUX_ONLY_TOKENS:
                self.assertNotIn(forbidden, combined, f"Linux-only token {forbidden!r} leaked on Windows")

        rc_txt, txt, _ = self._run_doctor(
            windows=True,
            env={},
            which_map=which_map,
            run_handler=run_fn,
            has_playwright=False,
            json_mode=False,
        )
        self.assertEqual(rc_txt, 1)
        for forbidden in LINUX_ONLY_TOKENS:
            self.assertNotIn(forbidden, txt, f"Linux-only token {forbidden!r} leaked in text mode on Windows")

    def test_windows_msys2_ucrt64_compiler_rejections(self) -> None:
        ucrt_prefix = self._make_msys2_ucrt64_prefix(with_grpc_cmake=False)
        base_which = {
            "git": str(self.tmp_dir / "msys64" / "usr" / "bin" / "git.exe"),
            "cmake": str(ucrt_prefix / "bin" / "cmake.exe"),
            "ninja": str(ucrt_prefix / "bin" / "ninja.exe"),
            "python3": str(ucrt_prefix / "bin" / "python3.exe"),
        }

        ucrt_gxx = str(ucrt_prefix / "bin" / "g++.exe")
        choco_gxx = r"C:\ProgramData\mingw64\mingw64\bin\g++.EXE"
        cases = [
            (
                "choco_mingw_leaking_on_path",
                {"MSYSTEM": "UCRT64"},
                {**base_which, "g++": choco_gxx},
                "g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
                "#define __GNUC__ 15\n#define __MINGW64__ 1\n#define _UCRT 1\n",
                "not MSYS2 UCRT64 GCC",
            ),
            (
                "case_a_cxx_ucrt64_but_path_gxx_is_other_gcc",
                {"MSYSTEM": "UCRT64", "CXX": ucrt_gxx},
                {**base_which, "g++": choco_gxx, ucrt_gxx: ucrt_gxx},
                "g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
                "#define __GNUC__ 15\n#define __MINGW64__ 1\n#define _UCRT 1\n",
                "not MSYS2 UCRT64 GCC",
            ),
            (
                "non_msys2_extracted_to_ucrt64_dir",
                {"MSYSTEM": "UCRT64"},
                {**base_which, "g++": r"C:\ucrt64\bin\g++.exe"},
                "g++.exe (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0",
                "#define __GNUC__ 15\n#define __MINGW64__ 1\n#define _UCRT 1\n",
                "not MSYS2 UCRT64 GCC",
            ),
            (
                "msys2_mingw64_msvcrt",
                {"MSYSTEM": "UCRT64"},
                {**base_which, "g++": r"C:\msys64\mingw64\bin\g++.EXE"},
                "g++.EXE (Rev4, Built by MSYS2 project) 16.2.0",
                "#define __GNUC__ 16\n#define __MINGW64__ 1\n#define __MSVCRT__ 1\n",
                "_UCRT",
            ),
            (
                "ucrt64_gcc_outside_shell",
                {},
                {**base_which, "g++": ucrt_gxx},
                "g++.exe (Rev4, Built by MSYS2 project) 16.2.0",
                "#define __GNUC__ 16\n#define __MINGW64__ 1\n#define _UCRT 1\n",
                "MSYSTEM=(not set)",
            ),
        ]
        for label, env, which_map, banner, macros, expected_detail in cases:
            with self.subTest(label=label):
                base_handler = self._base_run_handler(gxx_banner=banner, macros_text=macros, yaml_ok=True)

                def case_handler(*command: str, input_text: str | None = None) -> tuple[int, str]:
                    # If CXX were mistakenly queried instead of PATH g++, return a valid MSYS2 UCRT64 banner
                    # so Case A genuinely fails unless doctor inspects PATH g++.
                    if label == "case_a_cxx_ucrt64_but_path_gxx_is_other_gcc" and command[0] == ucrt_gxx:
                        if command[1:] == ("--version",):
                            return 0, "g++.exe (Rev4, Built by MSYS2 project) 16.2.0"
                        if "-E" in command[1:] and "-dM" in command[1:]:
                            return 0, "#define __GNUC__ 16\n#define __MINGW64__ 1\n#define _UCRT 1\n"
                    return base_handler(*command, input_text=input_text)

                rc, _raw, payload = self._run_doctor(
                    windows=True,
                    env=env,
                    which_map=which_map,
                    run_handler=case_handler,
                )
                self.assertEqual(rc, 1)
                assert payload is not None
                by_name = {item["name"]: item for item in payload["items"]}
                self.assertFalse(by_name["C++ compiler"]["ok"], by_name["C++ compiler"])
                self.assertTrue(by_name["C++ compiler"]["needed"])
                self.assertIn(expected_detail, str(by_name["C++ compiler"]["detail"]))

    def test_windows_pyyaml_probes_out_of_process_and_rejects_venv_python(self) -> None:
        ucrt_prefix = self._make_msys2_ucrt64_prefix(with_grpc_cmake=False)
        common_which = {
            "git": str(self.tmp_dir / "msys64" / "usr" / "bin" / "git.exe"),
            "cmake": str(ucrt_prefix / "bin" / "cmake.exe"),
            "ninja": str(ucrt_prefix / "bin" / "ninja.exe"),
            "g++": str(ucrt_prefix / "bin" / "g++.exe"),
        }

        # 1. Under MSYS2 UCRT64, PyYAML is probed via MSYS2 python3 subprocess WITHOUT `-S` (safe under `python -S`).
        calls: list[tuple[str, ...]] = []
        msys_py = str(ucrt_prefix / "bin" / "python3.exe")
        run_fn = self._base_run_handler(yaml_ok=True, recorded_calls=calls)
        rc, raw, payload = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64"},
            which_map={**common_which, "python3": msys_py},
            run_handler=run_fn,
        )
        self.assertEqual(rc, 0, raw)
        assert payload is not None
        by_name = {item["name"]: item for item in payload["items"]}
        self.assertTrue(by_name["PyYAML"]["ok"])
        self.assertIn("6.0.3", str(by_name["PyYAML"]["detail"]))
        yaml_calls = [c for c in calls if len(c) >= 3 and c[0] == msys_py and c[1] == "-c" and "import yaml" in c[2]]
        self.assertEqual(len(yaml_calls), 1, calls)
        self.assertNotIn("-S", yaml_calls[0])

        # 2. A .venv Python on PATH inside MSYS2 UCRT64 is rejected (CMake skips .venv on Windows).
        calls_venv: list[tuple[str, ...]] = []
        venv_py = str(self.tmp_dir / "repo" / ".venv" / "Scripts" / "python.exe")
        rc_venv, _raw_v, payload_v = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64"},
            which_map={**common_which, "python3": venv_py},
            run_handler=self._base_run_handler(yaml_ok=True, recorded_calls=calls_venv),
        )
        self.assertEqual(rc_venv, 1)
        assert payload_v is not None
        by_name_v = {item["name"]: item for item in payload_v["items"]}
        self.assertFalse(by_name_v["PyYAML"]["ok"])
        self.assertIn("not MSYS2 UCRT64 Python", str(by_name_v["PyYAML"]["detail"]))
        self.assertEqual([c for c in calls_venv if c[0] == venv_py], [])

        # 3. Missing PyYAML in MSYS2 UCRT64 Python reports MISSING with pacman fix.
        rc_miss, _raw_m, payload_m = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64"},
            which_map={**common_which, "python3": msys_py},
            run_handler=self._base_run_handler(yaml_ok=False),
        )
        self.assertEqual(rc_miss, 1)
        assert payload_m is not None
        by_name_m = {item["name"]: item for item in payload_m["items"]}
        self.assertFalse(by_name_m["PyYAML"]["ok"])
        self.assertIn("mingw-w64-ucrt-x86_64-python-yaml", str(by_name_m["PyYAML"]["fix"]))

    def test_windows_msys2_ucrt64_valid_env_ignores_cxx_and_checks_grpc_cmake(self) -> None:
        # 1. Case B: CXX points to another GCC, while PATH g++ is valid MSYS2 UCRT64 GCC -> doctor passes,
        # matching the windows-mingw-* CMake presets (which set CMAKE_CXX_COMPILER=g++).
        ucrt_prefix = self._make_msys2_ucrt64_prefix(with_grpc_cmake=True)
        other_gxx = r"C:\ProgramData\mingw64\mingw64\bin\g++.EXE"
        which_map = {
            "git": str(self.tmp_dir / "msys64" / "usr" / "bin" / "git.exe"),
            "cmake": str(ucrt_prefix / "bin" / "cmake.exe"),
            "ninja": str(ucrt_prefix / "bin" / "ninja.exe"),
            "g++": str(ucrt_prefix / "bin" / "g++.exe"),
            other_gxx: other_gxx,
            "python3": str(ucrt_prefix / "bin" / "python3.exe"),
        }
        base_run_fn = self._base_run_handler(
            gxx_banner="g++.exe (Rev4, Built by MSYS2 project) 16.2.0",
            cmake_version="cmake version 3.25.0",
            yaml_ok=True,
        )

        def run_fn(*command: str, input_text: str | None = None) -> tuple[int, str]:
            # If CXX were mistakenly queried instead of PATH g++, return a non-MSYS2 banner so Case B fails.
            if command[0] == other_gxx and command[1:] == ("--version",):
                return 0, "g++.EXE (x86_64-posix-seh-rev0, Built by MinGW-Builds project) 15.2.0"
            return base_run_fn(*command, input_text=input_text)

        rc, raw, payload = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64", "MINGW_PREFIX": "/ucrt64", "CXX": other_gxx},
            which_map=which_map,
            run_handler=run_fn,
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
        self.assertIn("gRPCConfig.cmake", str(by_name["gRPC (MSYS2)"]["detail"]))
        self.assertIn("windows-mingw-control", str(by_name["CMake for gRPC"]["for"]))
        self.assertIn("mingw-w64-ucrt-x86_64-grpc", str(by_name["CMake for gRPC"]["fix"]))
        self.assertIn("PowerShell", str(by_name["uv"]["fix"]))
        self.assertIn("PowerShell", str(by_name["Node.js"]["fix"]))
        self.assertIn("PowerShell", str(by_name["Playwright Chromium"]["fix"]))
        self.assertNotIn("clang++", by_name)

        combined = _all_report_text(payload["items"]) + "\n" + raw
        for forbidden in LINUX_ONLY_TOKENS:
            self.assertNotIn(forbidden, combined, f"Linux-only token {forbidden!r} leaked on Windows")

        # 2. Without gRPCConfig.cmake, an arbitrary non-MSYS2 grpc_cpp_plugin on PATH is NOT reported as gRPC (MSYS2) ok.
        ucrt_no_grpc = self.tmp_dir / "msys64_nogrpc" / "ucrt64"
        (ucrt_no_grpc / "bin").mkdir(parents=True)
        which_no_grpc = {
            **which_map,
            "g++": str(ucrt_no_grpc / "bin" / "g++.exe"),
            "python3": str(ucrt_no_grpc / "bin" / "python3.exe"),
            "grpc_cpp_plugin": r"C:\other\bin\grpc_cpp_plugin.exe",
        }
        rc2, _raw2, payload2 = self._run_doctor(
            windows=True,
            env={"MSYSTEM": "UCRT64"},
            which_map=which_no_grpc,
            run_handler=run_fn,
        )
        self.assertEqual(rc2, 0)
        assert payload2 is not None
        by_name2 = {item["name"]: item for item in payload2["items"]}
        self.assertFalse(by_name2["gRPC (MSYS2)"]["ok"])
        self.assertFalse(by_name2["gRPC (MSYS2)"]["needed"])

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
            macros_text="#define __GNUC__ 14\n",
            cmake_version="cmake version 3.26.0",
            link_ok=True,
            playwright_ok=False,
        )
        for has_playwright in (False, True):
            rc, raw, payload = self._run_doctor(
                windows=False,
                env={},
                which_map=which_map,
                run_handler=run_fn,
                has_playwright=has_playwright,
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
            self.assertFalse(by_name["Playwright Chromium"]["ok"])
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
