#!/usr/bin/env python3
"""Say whether this computer has what building and testing vehicle-sil needs. Reads only, changes nothing.

  scripts/doctor.py           one line per item: ok, MISSING (needed for every build), or absent (needed for one part)
  scripts/doctor.py --json    the same as JSON, for a script or an AI

Each line that is not ok says what the item is for and how to get it. Exit codes: 0 everything needed for a
build and its tests is there, 1 something of that is missing, 2 usage error. Items for one part only (the GUI,
the sanitizer presets, ...) do not change the exit code. Requires Python 3.11+ (standard library only); runs on
Linux and in MSYS2 on Windows.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WINDOWS = os.name == "nt" or sys.platform in ("msys", "cygwin")


def run(*command: str, input_text: str | None = None) -> tuple[int, str]:
    try:
        kwargs: dict[str, object] = {
            "cwd": ROOT,
            "capture_output": True,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "timeout": 30,
        }
        if input_text is None:
            kwargs["stdin"] = subprocess.DEVNULL
        else:
            kwargs["input"] = input_text
        proc = subprocess.run(command, **kwargs)
    except (OSError, subprocess.TimeoutExpired) as error:
        return 127, str(error)
    return proc.returncode, (proc.stdout + proc.stderr).strip()


def version_of(text: str) -> tuple[int, ...]:
    found = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", text)
    return tuple(int(part) for part in found.groups() if part is not None) if found else ()


def shown(version: tuple[int, ...]) -> str:
    return ".".join(str(part) for part in version)


class Report:
    def __init__(self) -> None:
        self.items: list[dict[str, object]] = []

    def add(self, name: str, ok: bool, detail: str, *, needed: bool, purpose: str = "", fix: str = "") -> None:
        self.items.append({"name": name, "ok": ok, "needed": needed, "detail": detail,
                           "for": purpose, "fix": "" if ok else fix})

    def tool(self, name: str, command: str, *, at_least: tuple[int, ...] = (),
             ranges: tuple[tuple[tuple[int, ...], tuple[int, ...]], ...] = (), needed: bool, purpose: str,
             fix: str) -> bool:
        path = shutil.which(command)
        if path is None:
            self.add(name, False, f"{command} is not on the PATH", needed=needed, purpose=purpose, fix=fix)
            return False
        code, text = run(path, "--version")
        version = version_of(text)
        if code != 0 or not version:
            self.add(name, False, f"{path} --version did not answer with a version", needed=needed,
                     purpose=purpose, fix=fix)
            return False
        if at_least and version < at_least:
            self.add(name, False, f"{shown(version)} at {path}, but {shown(at_least)} or newer is needed",
                     needed=needed, purpose=purpose, fix=fix)
            return False
        if ranges and not any(low <= version < high for low, high in ranges):
            allowed = " or ".join(f"{low[0]}.x ({shown(low)} or later)" if len(low) > 1 else f"{low[0]}.x" for low, _ in ranges)
            self.add(name, False, f"{shown(version)} at {path}, which is not usable; usable: {allowed}",
                     needed=needed, purpose=purpose, fix=fix)
            return False
        self.add(name, True, f"{shown(version)} at {path}", needed=needed, purpose=purpose)
        return True


def compiler(report: Report) -> str | None:
    """The C++ compiler CMake would take: $CXX, else g++ (and clang++ on non-Windows)."""
    env_cxx = os.environ.get("CXX", "").strip()
    if WINDOWS:
        names = [env_cxx] if env_cxx else ["g++"]
        fix = ("open the 'MSYS2 UCRT64' shell and run: pacman -S --needed mingw-w64-ucrt-x86_64-gcc "
               "(MSVC and non-MSYS2 MinGW toolchains are unsupported)")
    else:
        names = [env_cxx] if env_cxx else ["g++", "clang++"]
        fix = ("install GCC or Clang (Fedora: dnf install gcc-c++; Ubuntu: apt install g++; "
               "MSYS2 UCRT64: pacman -S mingw-w64-ucrt-x86_64-gcc; MSVC is unsupported)")
    for name in names:
        path = shutil.which(name)
        if path is None:
            continue
        stem = Path(path).stem.lower()
        if WINDOWS and stem == "cl":
            report.add("C++ compiler", False, f"MSVC ({path}) is officially unsupported; use MSYS2 UCRT64 GCC",
                       needed=True, purpose="every build", fix=fix)
            return None
        if WINDOWS and (stem == "gcc" or stem.endswith("-gcc")):
            report.add("C++ compiler", False,
                       f"{path} is the C compiler driver (gcc); use MSYS2 UCRT64 g++",
                       needed=True, purpose="every build", fix=fix)
            return None
        code, text = run(path, "--version")
        first = text.splitlines()[0] if text else ""
        if code != 0:
            continue
        # C++20 is what the code needs: ask the compiler itself instead of comparing version numbers.
        code, _ = run(path, "-std=c++20", "-fsyntax-only", "-x", "c++", os.devnull)
        if code != 0:
            report.add("C++ compiler", False, f"{first} at {path} does not take -std=c++20", needed=True,
                       purpose="every build", fix=fix)
            return None
        if WINDOWS:
            macro_code, macros = run(path, "-E", "-dM", "-x", "c++", "-", input_text="#include <stdio.h>\n")

            def has_macro(macro: str) -> bool:
                return macro_code == 0 and bool(re.search(rf"^#define\s+{macro}\b", macros, re.MULTILINE))

            if has_macro("__clang__"):
                report.add("C++ compiler", False,
                           f"{first} at {path} is Clang (unsupported on Windows presets; use MSYS2 UCRT64 GCC g++)",
                           needed=True, purpose="every build", fix=fix)
                return None
            if not (has_macro("__GNUC__") and has_macro("__MINGW64__")):
                report.add("C++ compiler", False,
                           f"{first} at {path} is not MinGW-w64 GCC (__GNUC__/__MINGW64__ not defined); "
                           "MSYS2 UCRT64 GCC is required",
                           needed=True, purpose="every build", fix=fix)
                return None
            if not has_macro("_UCRT"):
                report.add("C++ compiler", False,
                           f"{first} at {path} does not target UCRT (_UCRT is not defined); MSYS2 UCRT64 GCC is required",
                           needed=True, purpose="every build", fix=fix)
                return None
            norm_path = path.replace("\\", "/").lower()
            wrong_msys_env = any(seg in norm_path for seg in ("/mingw64/", "/clang64/", "/mingw32/"))
            is_msys2_ucrt = ("msys2" in first.lower()) and ("/ucrt64/" in norm_path) and not wrong_msys_env
            if not is_msys2_ucrt:
                report.add("C++ compiler", False,
                           f"{first} at {path} is not MSYS2 UCRT64 GCC",
                           needed=True, purpose="every build", fix=fix)
                return None
            msystem = os.environ.get("MSYSTEM", "")
            if msystem != "UCRT64":
                report.add("C++ compiler", False,
                           f"{first} at {path} (outside the MSYS2 UCRT64 shell; MSYSTEM={msystem or '(not set)'})",
                           needed=True, purpose="every build", fix=fix)
                return None
        report.add("C++ compiler", True, f"{first} at {path}", needed=True, purpose="every build")
        return path
    report.add("C++ compiler", False, f"none of {', '.join(names)} is on the PATH", needed=True,
               purpose="every build", fix=fix)
    return None


def links(report: Report, cxx: str | None, name: str, flags: list[str], *, purpose: str, fix: str) -> None:
    """Whether <cxx> links an empty program with <flags>: the only sure sign that the libraries are there."""
    if cxx is None:
        return
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory) / "empty.cpp"
        source.write_text("int main() { return 0; }\n", encoding="utf-8")
        code, text = run(cxx, *flags, str(source), "-o", str(Path(directory) / "empty"))
    last = text.splitlines()[-1] if text else ""
    report.add(name, code == 0, f"{Path(cxx).name} {' '.join(flags)} links" if code == 0 else
               f"{Path(cxx).name} {' '.join(flags)} does not link: {last}", needed=False, purpose=purpose, fix=fix)


def pyyaml(report: Report) -> None:
    """Whether PyYAML is installed in MSYS2 UCRT64 Python (what CMake uses on Windows, skipping .venv).

    Probes out-of-process without `-S` so running `python -S scripts/doctor.py` produces the same result.
    """
    name = "PyYAML"
    purpose = "building tests/examples and typed message generation"
    fix = "MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-python-yaml"
    msystem = os.environ.get("MSYSTEM", "")
    if msystem != "UCRT64":
        report.add(name, False,
                   f"outside the MSYS2 UCRT64 shell (MSYSTEM={msystem or '(not set)'}); "
                   "CMake uses MSYS2 UCRT64 Python, not .venv",
                   needed=True, purpose=purpose, fix=fix)
        return
    py = shutil.which("python3") or shutil.which("python")
    if py is None:
        report.add(name, False, "python3 / python is not on the PATH", needed=True, purpose=purpose, fix=fix)
        return
    norm_py = py.replace("\\", "/").lower()
    parts = [p.lower() for p in Path(py).parts]
    wrong_msys_env = any(seg in norm_py for seg in ("/mingw64/", "/clang64/", "/mingw32/"))
    if ".venv" in parts or "venv" in parts or "/ucrt64/" not in norm_py or wrong_msys_env:
        report.add(name, False,
                   f"{py} is not MSYS2 UCRT64 Python (CMake skips .venv and non-UCRT64 Pythons)",
                   needed=True, purpose=purpose, fix=fix)
        return
    code, text = run(
        py, "-c",
        "import yaml; print(getattr(yaml, '__version__', '')); print(getattr(yaml, '__file__', '') or '')",
    )
    if code != 0:
        last = text.splitlines()[-1] if text else "import yaml failed"
        report.add(name, False, f"cannot import yaml in {py} ({last})", needed=True, purpose=purpose, fix=fix)
        return
    lines = text.splitlines()
    ver = lines[0].strip() if len(lines) >= 1 else ""
    where = lines[1].strip() if len(lines) >= 2 else ""
    detail = f"{ver} at {where}" if (ver and where) else (where or ver or f"installed in {py}")
    report.add(name, True, detail, needed=True, purpose=purpose)


def msys2_grpc(report: Report, cxx: str | None) -> None:
    """Whether MSYS2 UCRT64 gRPC is installed (optional; avoids slow FetchContent gRPC build)."""
    name = "gRPC (MSYS2)"
    purpose = "the windows-mingw-control preset (avoids slow FetchContent gRPC build)"
    fix = "MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-grpc"
    candidates: list[Path] = []
    if cxx is not None:
        candidates.append(Path(cxx).parent.parent / "lib" / "cmake" / "grpc" / "gRPCConfig.cmake")
    plugin = shutil.which("grpc_cpp_plugin")
    if plugin is not None:
        norm_plugin = plugin.replace("\\", "/").lower()
        if "/ucrt64/" in norm_plugin:
            candidates.append(Path(plugin).parent.parent / "lib" / "cmake" / "grpc" / "gRPCConfig.cmake")
    for cfg in candidates:
        if cfg.is_file():
            report.add(name, True, f"gRPCConfig.cmake at {cfg}", needed=False, purpose=purpose)
            return
    report.add(name, False, "MSYS2 UCRT64 gRPCConfig.cmake not found", needed=False, purpose=purpose, fix=fix)


def chromium(report: Report) -> None:
    """Whether Playwright can start the headless Chromium that the unit tests of the GUI parts use (the same call)."""
    name, purpose = "Playwright Chromium", "the unit tests of the GUI parts (gui/client) and the GUI end-to-end tests"
    if WINDOWS:
        fix = "run in gui/web (from regular PowerShell): npx playwright install --only-shell chromium"
        missing_fix = "run npm ci in gui/web (from regular PowerShell), then: npx playwright install --only-shell chromium"
    else:
        fix = "run in gui/web: npx playwright install --with-deps --only-shell chromium (without --with-deps if you have no root)"
        missing_fix = "run npm ci in gui/web, then: npx playwright install --with-deps --only-shell chromium"
    node, web = shutil.which("node"), ROOT / "gui" / "web"
    if node is None or not (web / "node_modules" / "playwright").is_dir():
        report.add(name, False, "gui/web/node_modules has no Playwright (or node is missing)", needed=False,
                   purpose=purpose, fix=missing_fix)
        return
    script = ("require(process.argv[1] + '/node_modules/playwright').chromium.launch({headless: true})"
              ".then(b => b.close(), e => { console.log(String(e.message).split('\\n')[0]); process.exit(1); })")
    code, text = run(node, "-e", script, str(web))
    report.add(name, code == 0, "starts headless" if code == 0 else (text or "does not start"), needed=False,
               purpose=purpose, fix=fix)


def submodules(report: Report) -> None:
    fix = "git submodule update --init --recursive"
    if not (ROOT / ".git").exists():
        present = (ROOT / "external" / "sil-kit" / "CMakeLists.txt").is_file()
        report.add("SIL Kit sources", present, "external/sil-kit" if present else "external/sil-kit is empty",
                   needed=True, purpose="every build",
                   fix="this is not a git checkout: put the SIL Kit sources of the pinned commit "
                       "(docs/dependencies.md) in external/sil-kit")
        return
    code, text = run("git", "submodule", "status", "--recursive")
    if code != 0:
        report.add("submodules", False, "git submodule status failed", needed=True, purpose="every build", fix=fix)
        return
    lines = [line for line in text.splitlines() if line.strip()]
    absent = [line.split()[1] for line in lines if line.startswith("-")]
    moved = [line.split()[1] for line in lines if line.startswith("+")]
    if absent or not lines:
        report.add("submodules", False, "not checked out: " + (", ".join(absent) or "external/sil-kit"),
                   needed=True, purpose="every build", fix=fix)
    elif moved:
        report.add("submodules", True, "checked out, but not at the commit the repository records: " +
                   ", ".join(moved) + f" (to go back: {fix})", needed=True, purpose="every build")
    else:
        report.add("submodules", True, f"{len(lines)} checked out", needed=True, purpose="every build")


def check() -> Report:
    report = Report()
    python_fix = ("MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-python (or install Python 3.11 or newer)"
                  if WINDOWS else "install Python 3.11 or newer")
    git_fix = ("MSYS2 UCRT64: pacman -S --needed git (or install Git for Windows)"
               if WINDOWS else "install git")
    cmake_fix = ("MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-cmake"
                 if WINDOWS else
                 "install CMake 3.21 or newer (Fedora: dnf install cmake; Ubuntu: apt install cmake; "
                 "MSYS2 UCRT64: pacman -S mingw-w64-ucrt-x86_64-cmake)")
    ninja_fix = ("MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-ninja"
                 if WINDOWS else
                 "install Ninja (Fedora: dnf install ninja-build; Ubuntu: apt install ninja-build; "
                 "MSYS2 UCRT64: pacman -S mingw-w64-ucrt-x86_64-ninja)")
    report.add("Python", sys.version_info >= (3, 11), f"{sys.version.split()[0]} at {sys.executable}", needed=True,
               purpose="the scripts in scripts/", fix=python_fix)
    report.tool("git", "git", needed=True, purpose="the SIL Kit submodule and its patches", fix=git_fix)
    report.tool("CMake", "cmake", at_least=(3, 21), needed=True, purpose="every build", fix=cmake_fix)
    report.tool("Ninja", "ninja", needed=True, purpose="every preset in CMakePresets.json", fix=ninja_fix)
    cxx = compiler(report)
    submodules(report)

    if WINDOWS:
        system = os.environ.get("MSYSTEM", "")
        report.add("MSYS2 shell", system == "UCRT64", f"MSYSTEM={system or '(not set)'}", needed=True,
                   purpose="the windows-mingw-* presets",
                   fix="start the 'MSYS2 UCRT64' shell: the presets expect the UCRT64 toolchain")
        pyyaml(report)

    uv_fix = ("install uv (https://docs.astral.sh/uv/); run GUI, Node.js, and uv commands from regular PowerShell "
              "if absent in MSYS2 UCRT64"
              if WINDOWS else "install uv (https://docs.astral.sh/uv/)")
    report.tool("uv", "uv", needed=False, purpose="scripts/verify-python.py, the GUI server and its tests",
                fix=uv_fix)
    node_fix = ("install the Windows build of Node.js 24.x (24.15 or later) or 26.x "
                "(the engines of gui/web/package.json; npm ci refuses other versions); "
                "run GUI/Node commands from regular PowerShell if absent in MSYS2 UCRT64"
                if WINDOWS else
                "install Node.js 24.x (24.15 or later) or 26.x (the engines of gui/web/package.json; npm ci refuses other versions)")
    report.tool("Node.js", "node", ranges=(((24, 15), (25,)), ((26,), (27,))), needed=False,
                purpose="the GUI screen and client library (gui/)", fix=node_fix)
    npm_fix = ("npm comes with Node.js; update it with: npm install -g npm "
               "(run GUI/Node commands from regular PowerShell if absent in MSYS2 UCRT64)"
               if WINDOWS else "npm comes with Node.js; update it with: npm install -g npm")
    report.tool("npm", "npm", at_least=(11, 12), needed=False, purpose="the GUI screen and client library (gui/)",
                fix=npm_fix)
    chromium(report)
    if not WINDOWS:
        report.tool("clang++", "clang++", needed=False,
                    purpose="the linux-clang-* presets, three of the five that scripts/verify.py --linux runs",
                    fix="install Clang (Fedora: dnf install clang; Ubuntu: apt install clang)")
    # The control server's pinned gRPC is built with FetchContent, which needs a newer CMake than the rest
    # (cmake/VehicleSilGrpc.cmake); a gRPC that find_package(gRPC CONFIG) finds does not.
    if WINDOWS:
        msys2_grpc(report, cxx)
        report.tool("CMake for gRPC", "cmake", at_least=(3, 28), needed=False,
                    purpose="the windows-mingw-control preset and other builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON "
                            "that build gRPC themselves",
                    fix="MSYS2 UCRT64: pacman -S --needed mingw-w64-ucrt-x86_64-grpc "
                        "(or install CMake 3.28 or newer; docs/dependencies.md)")
    else:
        report.tool("CMake for gRPC", "cmake", at_least=(3, 28), needed=False,
                    purpose="the linux-gcc-control preset and other builds with VEHICLE_SIL_BUILD_CONTROL_SERVER=ON "
                            "that build gRPC themselves",
                    fix="install CMake 3.28 or newer, or install gRPC so that find_package(gRPC CONFIG) finds it "
                        "(docs/dependencies.md)")
    if not WINDOWS:
        links(report, shutil.which("g++"), "libstdc++ (static)", ["-static-libstdc++", "-static-libgcc"],
              purpose="the linux-gcc-static preset", fix="Fedora: dnf install libstdc++-static (Ubuntu has it with g++)")
        links(report, shutil.which("g++"), "GCC sanitizers", ["-fsanitize=address,undefined"],
              purpose="the linux-gcc-asan preset", fix="Fedora: dnf install libasan libubsan (Ubuntu has them with g++)")
        links(report, shutil.which("g++"), "GCC ThreadSanitizer", ["-fsanitize=thread"],
              purpose="the linux-gcc-tsan preset", fix="Fedora: dnf install libtsan (Ubuntu has it with g++)")
        links(report, shutil.which("clang++"), "Clang sanitizers", ["-fsanitize=address,undefined"],
              purpose="the linux-clang-asan preset, one that scripts/verify.py --linux runs",
              fix="Fedora: dnf install compiler-rt (Ubuntu: apt install libclang-rt-dev)")
        links(report, shutil.which("clang++"), "Clang ThreadSanitizer", ["-fsanitize=thread"],
              purpose="the linux-clang-tsan preset, one that scripts/verify.py --linux runs",
              fix="Fedora: dnf install compiler-rt (Ubuntu: apt install libclang-rt-dev)")
    return report


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--json", action="store_true", help="write the report as JSON")
    args = parser.parse_args(argv)

    report = check()
    missing = [item for item in report.items if item["needed"] and not item["ok"]]
    if args.json:
        print(json.dumps({"vehicle_sil_doctor": 1, "result": "missing" if missing else "ok",
                          "items": report.items}, indent=2))
        return 1 if missing else 0

    width = max(len(str(item["name"])) for item in report.items)
    for item in report.items:
        state = "ok" if item["ok"] else ("MISSING" if item["needed"] else "absent")
        print(f"{str(item['name']).ljust(width)}  {state.ljust(7)}  {item['detail']}")
        if not item["ok"]:
            print(f"{' ' * width}           for: {item['for']}")
            print(f"{' ' * width}           fix: {item['fix']}")
    absent = sum(1 for item in report.items if not item["needed"] and not item["ok"])
    if missing:
        print(f"doctor: {len(missing)} missing: no build is possible yet")
    else:
        print("doctor: ok" + (f" ({absent} absent: each is needed for one part only)" if absent else ""))
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
