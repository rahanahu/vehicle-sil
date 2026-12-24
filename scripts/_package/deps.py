# SPDX-License-Identifier: MIT
"""ELF/PE binary dependency inspection and third-party license staging for tools archives."""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path

from . import common
from .common import Step, StepFailed

# The license files of the gRPC source tree that FetchContent builds (Linux): gRPC and what it compiles in.
GRPC_LICENSES = [
    "LICENSE", "NOTICE.txt",
    "third_party/abseil-cpp/LICENSE",
    "third_party/protobuf/LICENSE",
    "third_party/protobuf/third_party/utf8_range/LICENSE",
    "third_party/utf8_range/LICENSE",
    "third_party/re2/LICENSE",
    "third_party/cares/cares/LICENSE.md",
    "third_party/boringssl-with-bazel/LICENSE",
    "third_party/boringssl-with-bazel/src/third_party/fiat/LICENSE",
    "third_party/zlib/LICENSE",
    "third_party/address_sorting/LICENSE",
    "third_party/xxhash/LICENSE",
]
# SIL Kit and the code it compiles in (external/sil-kit/ThirdParty/LICENSES.rst lists them).
SILKIT_LICENSES = [
    "LICENSE",
    "ThirdParty/LICENSES.rst",
    "ThirdParty/asio/asio/LICENSE_1_0.txt",
    "ThirdParty/fmt/LICENSE",
    "ThirdParty/spdlog/LICENSE",
]
# rapidyaml is one amalgamated header; the notices of what it holds (rapidyaml, c4core, fast_float, debugbreak, ...)
# are comments in it.
RAPIDYAML = "SilKitConfig/ThirdParty/rapidyaml/rapidyaml.hpp"
# What a Linux executable of the archive may need besides the libraries in bin/.
LINUX_SYSTEM_LIBRARIES = {
    "libc.so.6", "libm.so.6", "libpthread.so.0", "libdl.so.2", "librt.so.1", "ld-linux-x86-64.so.2",
}
# The MinGW libraries every executable of the archive has inside (linked statically) or loads.
MINGW_STATIC = {
    "libstdc++.a": "the C++ library",
    "libgcc.a": "the GCC runtime",
    "libwinpthread.a": "winpthreads",
    "libmingwex.a": "the mingw-w64 C runtime",
    "crt2.o": "the mingw-w64 start-up code",
}


def license_comments(path: Path) -> str:
    """The comment blocks of a source file that state a copyright or a license (the notices of amalgamated code)."""
    blocks, current, in_block = [], [], False
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = line.strip()
        if in_block or s.startswith("/*"):
            current.append(line)
            in_block = "*/" not in s
            continue
        if s.startswith("//"):
            current.append(line)
            continue
        if current:
            blocks.append("\n".join(current))
            current = []
    keep, seen = [], set()
    for b in blocks:
        if re.search(r"copyright|license", b, re.IGNORECASE) and b.count("\n") >= 3 and b not in seen:
            seen.add(b)
            keep.append(b)
    return "\n\n".join(keep) + "\n"


def elf_needed(s: Step, path: Path) -> list[str]:
    out = s.run(["readelf", "-d", path], capture=True).stdout
    return re.findall(r"\(NEEDED\)\s+Shared library: \[([^\]]+)\]", out)


def stage_linux_libraries(s: Step, executables: list[Path], build: Path, bin_dir: Path) -> list[str]:
    """Copies the vehicle-sil libraries the executables need (libSilKit.so) from the build tree next to them."""
    copied: list[str] = []
    for executable in executables:
        for name in elf_needed(s, executable):
            if name in LINUX_SYSTEM_LIBRARIES or name.startswith(("libstdc++.so", "libgcc_s.so")) or name in copied:
                continue
            found = sorted(build.glob(f"**/{name}"))
            if not found:
                raise StepFailed(f"{executable.name} needs {name}, which is neither a C library nor in {build}")
            shutil.copy2(found[0], bin_dir / name)
            copied.append(name)
    s.notes.append("bundled " + ", ".join(copied) if copied else "the executables need no library of their own")
    return copied


def pe_imports(s: Step, path: Path) -> list[str]:
    out = s.run(["objdump", "-p", path], capture=True).stdout
    return re.findall(r"DLL Name: (\S+)", out)


def windows_system_dll(name: str) -> bool:
    system = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
    return name.lower().startswith(("api-ms-win-", "ext-ms-")) or (system / name).is_file()


def stage_windows_dlls(s: Step, executables: list[Path], bin_dir: Path) -> list[Path]:
    """Copies every DLL the executables load, directly or through other DLLs, that is not Windows' own: from an
    executable's build directory (SilKit.dll and the imported libraries' DLLs) or the MinGW bin directory (the GCC
    runtime, gRPC and its dependencies from MSYS2). Returns the DLLs taken from MinGW (for their licenses).
    The portable step then fails on any DLL in bin/: with VEHICLE_SIL_STATIC there is none."""
    mingw_bin = Path(common.need("gcc", "the MinGW bin directory")).resolve().parent
    from_mingw: list[Path] = []
    todo = [bin_dir / e.name for e in executables]
    build_dirs = list(dict.fromkeys(e.parent for e in executables))
    seen: set[str] = set()
    while todo:
        for dll in pe_imports(s, todo.pop()):
            key = dll.lower()
            if key in seen:
                continue
            seen.add(key)
            for where in (mingw_bin, *build_dirs):
                if (where / dll).is_file():
                    shutil.copy2(where / dll, bin_dir / dll)
                    todo.append(bin_dir / dll)
                    if where == mingw_bin:
                        from_mingw.append(where / dll)
                    break
            else:
                if not windows_system_dll(dll):
                    raise StepFailed(f"a DLL that the executables load is nowhere: {dll} (not in "
                                     f"{', '.join(map(str, build_dirs))}, {mingw_bin} or Windows' System32)")
    s.notes.append(f"{len(from_mingw)} DLLs from {mingw_bin}")
    return from_mingw


def stage_grpc_licenses_from_source(source: Path, into: Path) -> None:
    """Validate and copy all gRPC third-party license files from `source` into `into`."""
    missing = [rel for rel in GRPC_LICENSES if not (source / rel).is_file()]
    if missing:
        raise StepFailed(f"license files missing in {source}: {', '.join(missing)} (the gRPC version changed: update "
                         "GRPC_LICENSES in scripts/_package/deps.py and THIRD_PARTY_NOTICES.md)")
    for rel in GRPC_LICENSES:
        target = into / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / rel, target)


def stage_grpc_licenses(build: Path, into: Path, grpc_prefix: Path | None = None) -> None:
    if grpc_prefix is not None:
        grpc = grpc_prefix / "licenses" / "grpc"
    else:
        grpc = build / "_deps" / "grpc-src"
        cache = (build / "CMakeCache.txt").read_text(encoding="utf-8", errors="replace")
        given_prefix = re.search(r"(?m)^VEHICLE_SIL_GRPC_PREFIX:[A-Z]+=(.+)$", cache)
        if given_prefix and given_prefix.group(1).strip():
            grpc = Path(given_prefix.group(1).strip()) / "licenses" / "grpc"
        else:
            given = re.search(r"(?m)^FETCHCONTENT_SOURCE_DIR_GRPC:[A-Z]+=(.+)$", cache)
            if given and given.group(1).strip():  # a gRPC source tree given to the configure
                grpc = Path(given.group(1).strip())
    stage_grpc_licenses_from_source(grpc, into)


def stage_msys2_licenses(s: Step, into: Path, dlls: list[Path], allow_missing: bool) -> None:
    """The license files that MSYS2 installs for each package whose code is in the archive: the packages of the
    DLLs taken from MinGW, and of the runtime libraries linked statically into every MinGW executable. A package
    without license files fails the step (allow_missing: only noted), so no code goes out without its text."""
    into.mkdir(parents=True, exist_ok=True)
    parts: list[tuple[Path, str]] = [(dll, dll.name) for dll in dlls]
    for name, what in MINGW_STATIC.items():
        found = s.run(["gcc", f"-print-file-name={name}"], capture=True).stdout.strip()
        if not Path(found).is_absolute():
            raise StepFailed(f"gcc does not find {name} ({what}): is this the MSYS2 UCRT64 shell?")
        parts.append((Path(found), f"{name} ({what}, linked in)"))
    packages: dict[str, list[str]] = {}
    for path, label in parts:
        posix = s.run(["cygpath", "-u", path], capture=True).stdout.strip()
        owner = s.run(["pacman", "-Qqo", posix], capture=True).stdout.strip()
        packages.setdefault(owner, []).append(label)
    missing = []
    lines = ["The MinGW code in this archive, by MSYS2 (UCRT64) package, and the license files MSYS2 installs for it:",
             ""]
    for package, labels in sorted(packages.items()):
        listed = s.run(["pacman", "-Qlq", package], capture=True).stdout.splitlines()
        files = [f for f in listed if "/share/licenses/" in f and not f.endswith("/")]
        short = re.sub(r"^mingw-w64-ucrt-x86_64-", "", package)
        if files:
            (into / short).mkdir()
            for f in files:
                native = s.run(["cygpath", "-w", f], capture=True).stdout.strip()
                shutil.copy2(native, into / short / Path(f).name)
            lines.append(f"{package}: {', '.join(sorted(labels))} -> licenses/msys2/{short}/")
        else:
            missing.append(package)
            lines.append(f"{package}: {', '.join(sorted(labels))} -> NO LICENSE FILES (MSYS2 installs none)")
    (into / "PACKAGES.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    if missing and not allow_missing:
        raise StepFailed(f"MSYS2 installs no license files for {', '.join(missing)}, whose code would be in the "
                         "archive: find the license text of each and add it (stage_msys2_licenses in "
                         "scripts/_package/deps.py), or keep the code out; --allow-missing-licenses only for a local try")
    s.notes.append(f"licenses of {len(packages)} MSYS2 packages" + (f"; MISSING for {', '.join(missing)}"
                                                                     if missing else ""))


def stage_licenses(s: Step, build: Path, licenses: Path, web_licenses: Path, bundled: list,
                   allow_missing: bool, prebuilt: Path | None = None,
                   grpc_prefix: Path | None = None) -> None:
    licenses.mkdir()
    silkit = common.ROOT / "external" / "sil-kit"
    for rel in SILKIT_LICENSES:
        target = licenses / "sil-kit" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(silkit / rel, target)
    (licenses / "sil-kit" / "ThirdParty" / "rapidyaml-notices.txt").write_text(
        "The notices in rapidyaml.hpp, the amalgamated rapidyaml of SIL Kit (also used by vehicle_sil_launch and "
        "vehicle_sil_can_bus_simulator):\n\n"
        + license_comments(silkit / RAPIDYAML), encoding="utf-8")
    web_dir = licenses / "web"
    web_dir.mkdir()
    shutil.copy2(web_licenses, web_dir / "3rdpartylicenses.txt")
    if prebuilt is not None:
        if common.WINDOWS:
            shutil.copytree(prebuilt / "licenses" / "msys2", licenses / "msys2")
        shutil.copytree(prebuilt / "licenses" / "grpc", licenses / "grpc")
        return
    if common.WINDOWS:
        stage_msys2_licenses(s, licenses / "msys2", bundled, allow_missing)
    stage_grpc_licenses(build, licenses / "grpc", grpc_prefix=grpc_prefix)


__all__ = [
    "GRPC_LICENSES",
    "LINUX_SYSTEM_LIBRARIES",
    "MINGW_STATIC",
    "RAPIDYAML",
    "SILKIT_LICENSES",
    "elf_needed",
    "license_comments",
    "pe_imports",
    "stage_grpc_licenses",
    "stage_grpc_licenses_from_source",
    "stage_licenses",
    "stage_linux_libraries",
    "stage_msys2_licenses",
    "stage_windows_dlls",
    "windows_system_dll",
]
