#!/usr/bin/env python3
# SPDX-License-Identifier: MIT-0
"""Fetches the vehicle-sil tools (vehicle_sil_launch, the browser GUI) of this project's vehicle-sil
version into tools/ and maintains tools/current, after checking the archive's SHA-256.

    python get_tools.py                      download from the vehicle-sil release, check, unpack
    python get_tools.py --archive FILE       use an archive you downloaded yourself (checked the same way)
    python get_tools.py --setup-venv [DIR]   also create/update a Python venv (default: .venv)

It also copies the JSON Schemas of the tools (their schema/*.json) over the ones of this project (schema/,
which the first line of each YAML file names), so that an editor knows the keys of the same version as the
launcher. Files of other names in schema/ are left alone.

The tools come only from the release named below (VERSION, URL), never "the latest". The template
archive of a release (vehicle-sil-template-<version>.zip) has the SHA-256 of each tools archive filled
in. A copy of the template from the vehicle-sil repository has none: give --sha256 with the value
from SHA256SUMS on the release page. To move to another vehicle-sil version, take the template
archive of that release (or change VERSION, SHA256 and GIT_TAG in CMakeLists.txt together).

Exit codes: 0 the tools are there, 1 the download, the check or the unpacking failed, 2 usage error
(no tools for this platform, no checksum). Python 3.9 or newer, standard library only.
"""

from __future__ import annotations

import argparse
import codecs
import hashlib
import http.client
import locale
import ntpath
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

VERSION = "0.16.0"
URL = "https://github.com/rahanahu/vehicle-sil/releases/download/v{version}/{name}"
RELEASE_PAGE = "https://github.com/rahanahu/vehicle-sil/releases/tag/v{version}"
ARCHIVES = {  # platform: the archive's name on the release
    "linux-x86_64": "vehicle-sil-tools-{version}-linux-x86_64.tar.gz",
    "windows-x86_64": "vehicle-sil-tools-{version}-windows-x86_64.zip",
}
# The SHA-256 of each archive of VERSION (filled in by the release's template archive).
SHA256 = {
    "linux-x86_64": "",
    "windows-x86_64": "",
}
HERE = Path(__file__).resolve().parent


class Failure(Exception):
    """What went wrong and what to do (exit code 1)."""


class Usage(Exception):
    """A usage error (exit code 2)."""


def this_platform() -> str:
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        if sys.platform.startswith("linux"):
            return "linux-x86_64"
        if sys.platform == "win32":
            return "windows-x86_64"
    raise Usage(f"there are no prebuilt vehicle-sil tools for {sys.platform} {platform.machine()}: build "
                "vehicle_sil_launch from the vehicle-sil sources (README.md of vehicle-sil)")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def download(url: str, to: Path) -> None:
    print(f"get_tools: downloading {url}", flush=True)
    try:
        with urllib.request.urlopen(url, timeout=60) as response, to.open("wb") as out:
            shutil.copyfileobj(response, out)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            raise Failure(f"{url} does not exist (HTTP 404): vehicle-sil v{VERSION} may not be published yet, or has "
                          f"no tools for this platform; see {RELEASE_PAGE.format(version=VERSION)}. If you already "
                          f"have the file {to.name} (for example from a colleague), pass it with --archive FILE; "
                          "otherwise build vehicle-sil from its sources (README.md of vehicle-sil)") from None
        raise Failure(f"cannot download {url} (HTTP {e.code} {e.reason}): try again later, or download the file in "
                      "a browser and pass it with --archive") from None
    except (OSError, http.client.HTTPException) as e:  # URLError is an OSError; IncompleteRead is neither
        raise Failure(f"cannot download {url} ({e}): check the network (a proxy: set HTTPS_PROXY), or download "
                      "the file in a browser and pass it with --archive") from None


def safe_member(name: str) -> PurePosixPath:
    path = PurePosixPath(name.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or (path.parts and ":" in path.parts[0]):
        raise Failure(f"the archive has an unsafe path {name!r}: it is not a vehicle-sil tools archive; "
                      "do not use it")
    return path


def unpack(archive: Path, into: Path) -> None:
    """Unpacks into the directory `into` (new and empty); refuses paths that leave it and links."""
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as z:
            for info in z.infolist():
                safe_member(info.filename)
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    raise Failure(f"the archive has a symbolic link {info.filename!r}: it is not a vehicle-sil "
                                  "tools archive; do not use it")
            z.extractall(into)
        return
    with tarfile.open(archive, "r:gz") as t:
        members = t.getmembers()
        for m in members:
            safe_member(m.name)
            if not (m.isfile() or m.isdir()):
                raise Failure(f"the archive has {m.name!r}, which is not a file or a directory: it is not a "
                              "vehicle-sil tools archive; do not use it")
        if hasattr(tarfile, "data_filter"):
            t.extractall(into, members=members, filter="data")
        else:  # Python before 3.11.4 / 3.12: the checks above stand in for the filter
            t.extractall(into, members=members)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="get_tools.py", description=__doc__.split("\n\n")[0],
        epilog=f"version {VERSION}; the tools go to {HERE / 'tools'}",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--archive", type=Path, metavar="FILE",
                        help="use this archive instead of downloading it (its SHA-256 is checked the same way)")
    parser.add_argument("--sha256", metavar="HEX",
                        help="the archive's SHA-256, when this copy of the template has none (SHA256SUMS of the release)")
    parser.add_argument("--platform", choices=sorted(ARCHIVES), help="the tools of another platform (default: this one)")
    parser.add_argument("--dir", type=Path, default=HERE / "tools", help="where the tools go (default: %(default)s)")
    parser.add_argument("--schema-dir", type=Path, default=HERE / "schema", metavar="DIR",
                        help="where the JSON Schemas of the tools are copied, over the files of the same names "
                             "(default: %(default)s)")
    parser.add_argument("--setup-venv", nargs="?", const=HERE / ".venv", default=None, type=_non_empty_path,
                        metavar="DIR",
                        help="create or update a Python virtual environment (default: %(const)s) with "
                             "requirements-control.txt and a .pth link to tools/current/python")
    args = parser.parse_args(argv)
    try:
        return fetch(args)
    except (tarfile.TarError, zipfile.BadZipFile) as e:
        print(f"get_tools: error: the archive cannot be read ({e}): download it again", file=sys.stderr)
        return 1
    except OSError as e:
        print(f"get_tools: error: {e.strerror or e} ({e.filename or ''}): check that the directory {args.dir} "
              "is writable and that nothing in it is in use", file=sys.stderr)
        return 1
    except Usage as e:
        print(f"get_tools: error: {e}", file=sys.stderr)
        return 2
    except Failure as e:
        print(f"get_tools: error: {e}", file=sys.stderr)
        return 1


def _read_version(directory: Path) -> str | None:
    version_file = directory / "VERSION"
    try:
        if not version_file.is_file():
            return None
        return version_file.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None


def _is_same_path(a: Path, b: Path) -> bool:
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def _find_direct_extracted_tools(tools_dir: Path, plat: str) -> Path | None:
    """Return a directly extracted tools tree at `tools/current` or `tools/`, if valid for VERSION."""
    launcher_name = "vehicle_sil_launch.exe" if plat.startswith("windows") else "vehicle_sil_launch"
    candidates = [tools_dir / "current", tools_dir]
    if _is_same_path(candidates[0], tools_dir):
        candidates = [tools_dir]
    for candidate in candidates:
        if not candidate.is_dir():
            continue
        found_version = _read_version(candidate)
        if found_version is None:
            continue
        if found_version != VERSION:
            print(
                f"get_tools: ignoring {candidate}: VERSION is {found_version!r}, expected {VERSION!r}",
                file=sys.stderr,
            )
            continue
        missing = [
            rel
            for rel in ("python/requirements-control.txt", f"bin/{launcher_name}")
            if not (candidate / rel).is_file()
        ]
        if missing:
            print(
                f"get_tools: ignoring {candidate}: incomplete tools layout (missing {', '.join(missing)})",
                file=sys.stderr,
            )
            continue
        return candidate
    return None


def fetch(args: argparse.Namespace) -> int:
    plat = args.platform or this_platform()
    name = ARCHIVES[plat].format(version=VERSION)
    top = name.removesuffix(".zip").removesuffix(".tar.gz")
    target = args.dir / top
    if _read_version(target) == VERSION:
        copy_schemas(target, args.schema_dir)
        current, current_is_link = update_current_pointer(args.dir, target)
        report(target, plat, "already there", current=current, current_is_link=current_is_link)
        if args.setup_venv is not None:
            python_dir = (current / "python") if current_is_link else (target / "python")
            setup_venv(args.setup_venv, python_dir)
        return 0
    if args.archive is None and args.setup_venv is not None:
        direct_dir = _find_direct_extracted_tools(args.dir, plat)
        if direct_dir is not None:
            copy_schemas(direct_dir, args.schema_dir)
            report(direct_dir, plat, "already there")
            setup_venv(args.setup_venv, direct_dir / "python")
            return 0
    expected = (args.sha256 or SHA256[plat]).strip().lower()
    if not expected:
        raise Usage(f"this copy of the template has no SHA-256 for {name}: pass --sha256 with the value from "
                    f"SHA256SUMS of the release v{VERSION}, or use the template archive of the release "
                    f"(vehicle-sil-template-{VERSION}.zip), which has it")
    if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
        raise Usage(f"--sha256 {args.sha256!r} is not a SHA-256 (64 hexadecimal digits)")

    args.dir.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=".get-tools-", dir=args.dir))
    try:
        if args.archive:
            archive = args.archive
            if not archive.is_file():
                raise Usage(f"--archive {archive}: no such file")
        else:
            archive = work / name
            download(URL.format(version=VERSION, name=name), archive)
        actual = sha256_of(archive)
        if actual != expected:
            raise Failure(f"{archive} has SHA-256 {actual}, not {expected} (the one of {name}): the file is "
                          "damaged or not the release's; download it again, and do not use it if it still differs")
        unpacked = work / "unpacked"
        unpacked.mkdir()
        unpack(archive, unpacked)
        found = unpacked / top
        version = found / "VERSION"
        if not version.is_file() or version.read_text(encoding="utf-8").strip() != VERSION:
            raise Failure(f"{archive} does not hold {top}/VERSION with {VERSION}: it is not the tools archive "
                          f"of vehicle-sil {VERSION}")
        if target.exists():
            shutil.rmtree(target)
        os.replace(found, target)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    copy_schemas(target, args.schema_dir)
    current, current_is_link = update_current_pointer(args.dir, target)
    report(target, plat, "unpacked", current=current, current_is_link=current_is_link)
    if args.setup_venv is not None:
        python_dir = (current / "python") if current_is_link else (target / "python")
        setup_venv(args.setup_venv, python_dir)
    return 0


_SHIM_MARKER = ".vehicle-sil-shim"
_PYTHON_ENV_STRIP = frozenset({"PYTHONHOME", "__PYVENV_LAUNCHER__"})
_UV_ENV_STRIP = frozenset({"VIRTUAL_ENV", "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"})
_FILE_SUPPORTS_REPARSE_POINTS = 0x00000080
_DRIVE_REMOTE = 4


def _write_text(path: Path, text: str, *, encoding: str = "utf-8", newline: str | None = None) -> None:
    """Write text with explicit newline handling (Python 3.9-compatible)."""
    with path.open("w", encoding=encoding, newline=newline) as f:
        f.write(text)


def _windows_cmd_encoding() -> str:
    """Return the console/OEM encoding used by cmd.exe on Windows."""
    if sys.platform == "win32":
        try:
            codecs.lookup("oem")
            return "oem"
        except LookupError:
            pass
    return locale.getpreferredencoding(False) or "utf-8"


def _child_env(*, isolate_uv: bool = False) -> dict[str, str]:
    """Return a copy of os.environ safe for spawning uv or a dedicated venv Python."""
    strip = set(_PYTHON_ENV_STRIP)
    if isolate_uv:
        strip.update(_UV_ENV_STRIP)
    if os.name == "nt":
        strip_upper = {name.upper() for name in strip}
        return {k: v for k, v in os.environ.items() if k.upper() not in strip_upper}
    return {k: v for k, v in os.environ.items() if k not in strip}


def _is_windows_reparse(path: Path) -> bool:
    try:
        st = path.lstat()
    except OSError:
        return False
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))


def _is_link_or_reparse(path: Path) -> bool:
    return path.is_symlink() or _is_windows_reparse(path)


def _is_managed_shim_dir(path: Path) -> bool:
    """Return True only when `path` is a regular directory with a regular-file _SHIM_MARKER."""
    if _is_link_or_reparse(path) or not path.is_dir():
        return False
    marker = path / _SHIM_MARKER
    if _is_link_or_reparse(marker):
        return False
    try:
        return stat.S_ISREG(marker.lstat().st_mode)
    except OSError:
        return False


def _win_abs_path(path: Path) -> str:
    """Convert `path` to a Windows absolute path using backslashes even under MSYS2 (os.sep == '/')."""
    raw = os.path.abspath(os.fspath(path)).replace("/", "\\")
    if raw.startswith("\\\\?\\") and not raw.startswith("\\\\?\\UNC\\"):
        raw = raw[4:]
    return raw


def _link_points_to_target(current: Path, target: Path) -> bool:
    if not _is_link_or_reparse(current) or not target.exists():
        return False
    try:
        return os.path.samefile(current, target)
    except OSError:
        pass
    try:
        cur_resolved = os.path.normcase(_win_abs_path(current.resolve()))
        tgt_resolved = os.path.normcase(_win_abs_path(target.resolve()))
        return cur_resolved == tgt_resolved
    except OSError:
        return False


def _fallback_windows_volume_root(win_path: str) -> str:
    """Derive a volume root with trailing backslash from a Windows path string."""
    if win_path.upper().startswith("\\\\?\\UNC\\"):
        parts = [part for part in win_path[8:].split("\\") if part]
        if len(parts) >= 2:
            return f"\\\\{parts[0]}\\{parts[1]}\\"
        return ""
    if win_path.startswith("\\\\?\\"):
        win_path = win_path[4:]
    drive, _ = ntpath.splitdrive(win_path)
    if drive:
        return drive if drive.endswith("\\") else drive + "\\"
    return ""


def _windows_volume_supports_junctions(path: Path) -> bool:
    """Return False only when the Windows volume is positively known not to support NTFS junctions.

    Fails closed (returns True) on non-Windows or if the Win32 query fails, so unexpected
    mklink /J errors on NTFS never silently downgrade to a shim directory.
    """
    if sys.platform != "win32":
        return True
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetVolumePathNameW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
        kernel32.GetVolumePathNameW.restype = wintypes.BOOL
        kernel32.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetDriveTypeW.restype = wintypes.UINT
        kernel32.GetVolumeInformationW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.LPWSTR,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            ctypes.POINTER(wintypes.DWORD),
            ctypes.POINTER(wintypes.DWORD),
            wintypes.LPWSTR,
            wintypes.DWORD,
        ]
        kernel32.GetVolumeInformationW.restype = wintypes.BOOL

        probe = path
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        win_path = _win_abs_path(probe)
        buf_len = max(len(win_path) + 16, 1024)
        vol_buf = ctypes.create_unicode_buffer(buf_len)
        if kernel32.GetVolumePathNameW(win_path, vol_buf, buf_len) and vol_buf.value:
            vol_root = vol_buf.value
        else:
            vol_root = _fallback_windows_volume_root(win_path)
        if not vol_root:
            return True
        if not vol_root.endswith("\\"):
            vol_root += "\\"
        if kernel32.GetDriveTypeW(vol_root) == _DRIVE_REMOTE:
            return False
        fs_flags = wintypes.DWORD(0)
        if not kernel32.GetVolumeInformationW(vol_root, None, 0, None, None, ctypes.byref(fs_flags), None, 0):
            return True
        return bool(fs_flags.value & _FILE_SUPPORTS_REPARSE_POINTS)
    except (OSError, AttributeError):
        return True


def _non_empty_path(raw: str) -> Path:
    if not raw.strip():
        raise argparse.ArgumentTypeError("path must not be empty")
    return Path(raw)


def _remove_link_only(path: Path) -> None:
    try:
        os.rmdir(path)
    except OSError as exc:
        if sys.platform == "win32" and isinstance(exc, PermissionError):
            raise
        path.unlink()


def _remove_existing_current(current: Path) -> None:
    if _is_link_or_reparse(current):
        _remove_link_only(current)
    elif current.exists():
        if current.is_dir():
            if not _is_managed_shim_dir(current):
                raise Failure(
                    f"{current} is a regular directory not managed by get_tools.py: "
                    "inspect and move or remove it before running get_tools.py again"
                )
            shutil.rmtree(current)
        else:
            current.unlink()


def _write_windows_shim(target: Path, current: Path) -> None:
    bin_dir = current / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    _write_text(current / _SHIM_MARKER, f"{target.name}\n", encoding="utf-8", newline="\n")
    version_file = target / "VERSION"
    version_text = version_file.read_text(encoding="utf-8") if version_file.is_file() else f"{VERSION}\n"
    _write_text(current / "VERSION", version_text, encoding="utf-8", newline="\n")
    src_bin = target / "bin"
    if not src_bin.is_dir():
        return
    existing_names = {p.name for p in src_bin.iterdir() if p.is_file()}
    for item in sorted(src_bin.iterdir()):
        if not item.is_file():
            continue
        suffix = item.suffix.lower()
        if suffix == ".exe":
            _write_text(
                bin_dir / f"{item.stem}.cmd",
                f'@echo off\r\n"%~dp0..\\..\\{target.name}\\bin\\{item.name}" %*\r\nexit /b %ERRORLEVEL%\r\n',
                encoding="ascii",
                newline="",
            )
            if item.stem not in existing_names:
                posix_wrapper = bin_dir / item.stem
                _write_text(
                    posix_wrapper,
                    f'#!/bin/sh\nexec "$(dirname -- "$0")/../../{target.name}/bin/{item.name}" "$@"\n',
                    encoding="utf-8",
                    newline="\n",
                )
                posix_wrapper.chmod(0o755)
        elif suffix == ".cmd":
            _write_text(
                bin_dir / item.name,
                f'@echo off\r\ncall "%~dp0..\\..\\{target.name}\\bin\\{item.name}" %*\r\nexit /b %ERRORLEVEL%\r\n',
                encoding="ascii",
                newline="",
            )
        elif not suffix:
            posix_wrapper = bin_dir / item.name
            _write_text(
                posix_wrapper,
                f'#!/bin/sh\nexec "$(dirname -- "$0")/../../{target.name}/bin/{item.name}" "$@"\n',
                encoding="utf-8",
                newline="\n",
            )
            posix_wrapper.chmod(0o755)


def _update_posix_current(tools_dir: Path, target: Path, current: Path) -> bool:
    is_managed_dir = current.is_dir() and not current.is_symlink()
    if is_managed_dir and not _is_managed_shim_dir(current):
        raise Failure(
            f"{current} is a regular directory not managed by get_tools.py: "
            "inspect and move or remove it before running get_tools.py again"
        )
    work = Path(tempfile.mkdtemp(prefix=".get-tools-current-", dir=tools_dir))
    backup: Path | None = None
    try:
        tmp_link = work / "current"
        os.symlink(target.name, tmp_link)
        if is_managed_dir:
            backup = _unique_sibling_path(tools_dir, ".get-tools-current-old-")
            os.rename(current, backup)
        try:
            os.replace(tmp_link, current)
        except OSError:
            if backup is not None and backup.exists():
                try:
                    os.rename(backup, current)
                except OSError:
                    pass
            raise
        if backup is not None and backup.exists():
            shutil.rmtree(backup)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return True


def _try_create_windows_link(target: Path, dst: Path) -> tuple[bool, str, bool]:
    """Create a directory symlink or NTFS junction at `dst` pointing to `target`.

    Returns `(ok, detail, spawn_error)` where `spawn_error` is True if spawning `cmd` itself failed.
    """
    try:
        os.symlink(target.name, dst, target_is_directory=True)
        return True, "", False
    except OSError:
        pass
    link_win = _win_abs_path(dst)
    target_win = _win_abs_path(target.resolve())
    mklink_env = dict(os.environ)
    mklink_env["MSYS2_ARG_CONV_EXCL"] = "*"
    try:
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", link_win, target_win],
            check=True,
            capture_output=True,
            text=True,
            encoding=_windows_cmd_encoding(),
            errors="replace",
            env=mklink_env,
        )
        return True, "", False
    except subprocess.CalledProcessError as exc:
        detail = "\n".join(part.strip() for part in (exc.stderr or "", exc.stdout or "") if part and part.strip())
        return False, detail or f"exit code {exc.returncode}", False
    except OSError as exc:
        return False, str(exc), True


def _create_windows_link(target: Path, dst: Path) -> tuple[bool, str]:
    """Create a directory symlink or NTFS junction at `dst` pointing to `target`."""
    ok, detail, _ = _try_create_windows_link(target, dst)
    return ok, detail


def _unique_sibling_path(parent: Path, prefix: str) -> Path:
    parent.mkdir(parents=True, exist_ok=True)
    pid = os.getpid()
    for idx in range(1000):
        candidate = parent / f"{prefix}{pid}-{idx}"
        if not candidate.exists() and not _is_link_or_reparse(candidate):
            return candidate
    raise Failure(f"cannot allocate temporary path under {parent}")


def _swap_in_windows_current(staged: Path, current: Path) -> None:
    """Replace `current` with `staged`, rolling back to the old `current` if swap fails."""
    backup: Path | None = None
    if _is_link_or_reparse(current) or current.exists():
        backup = _unique_sibling_path(current.parent, ".get-tools-current-old-")
        try:
            os.rename(current, backup)
        except OSError as exc:
            _remove_existing_current(staged)
            raise Failure(f"cannot replace {current}: {exc.strerror or exc}") from None
    try:
        os.rename(staged, current)
    except OSError as exc:
        if backup is not None and (_is_link_or_reparse(backup) or backup.exists()):
            try:
                os.rename(backup, current)
            except OSError:
                pass
        if _is_link_or_reparse(staged) or staged.exists():
            try:
                _remove_existing_current(staged)
            except OSError:
                pass
        raise Failure(f"cannot activate {current}: {exc.strerror or exc}") from None
    if backup is not None and (_is_link_or_reparse(backup) or backup.exists()):
        _remove_existing_current(backup)


def _update_windows_current(target: Path, current: Path) -> bool:
    if not target.is_dir():
        raise Failure(f"cannot update {current}: target directory {target} does not exist")
    if _link_points_to_target(current, target):
        return True
    had_existing_link = _is_link_or_reparse(current)
    had_existing_entry = had_existing_link or current.exists()
    if had_existing_entry and not had_existing_link and current.is_dir() and not _is_managed_shim_dir(current):
        raise Failure(
            f"{current} is a regular directory not managed by get_tools.py: "
            "inspect and move or remove it before running get_tools.py again"
        )
    if not had_existing_entry:
        ok, detail, spawn_error = _try_create_windows_link(target, current)
        if ok:
            return True
        if _is_link_or_reparse(current) or current.exists():
            _remove_existing_current(current)
        if spawn_error or (
            _windows_volume_supports_junctions(current.parent) and _windows_volume_supports_junctions(target)
        ):
            raise Failure(f"cannot create link {current} -> {target.name}: mklink /J failed ({detail})")
        staged_shim = _unique_sibling_path(current.parent, ".get-tools-shim-new-")
        try:
            _write_windows_shim(target, staged_shim)
            _swap_in_windows_current(staged_shim, current)
        except Exception:
            if staged_shim.exists():
                shutil.rmtree(staged_shim, ignore_errors=True)
            raise
        return False

    staged_link = _unique_sibling_path(current.parent, ".get-tools-current-new-")
    ok, detail, spawn_error = _try_create_windows_link(target, staged_link)
    if ok:
        _swap_in_windows_current(staged_link, current)
        return True
    if _is_link_or_reparse(staged_link) or staged_link.exists():
        _remove_existing_current(staged_link)
    if had_existing_link or spawn_error or (
        _windows_volume_supports_junctions(current.parent) and _windows_volume_supports_junctions(target)
    ):
        raise Failure(
            f"cannot switch {current} to {target.name}: mklink /J failed ({detail}); existing {current} was left intact"
        )
    staged_shim = _unique_sibling_path(current.parent, ".get-tools-shim-new-")
    try:
        _write_windows_shim(target, staged_shim)
        _swap_in_windows_current(staged_shim, current)
    except Exception:
        if staged_shim.exists():
            shutil.rmtree(staged_shim, ignore_errors=True)
        raise
    return False


def update_current_pointer(tools_dir: Path, target: Path) -> tuple[Path, bool]:
    """Creates or atomically updates `<tools_dir>/current` to point at `target`."""
    current = tools_dir / "current"
    if sys.platform == "win32":
        return current, _update_windows_current(target, current)
    return current, _update_posix_current(tools_dir, target, current)


def _run_checked(cmd: list[str], what: str, *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    try:
        p = subprocess.run(cmd, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError as e:
        raise Failure(f"{what} failed ({e})") from None
    if p.returncode != 0:
        detail = (p.stderr or p.stdout or f"exit code {p.returncode}").strip()
        tail = detail.splitlines()[-1] if detail else f"exit code {p.returncode}"
        raise Failure(f"{what} failed: {tail}")
    return p


def _find_venv_python(venv_dir: Path) -> Path | None:
    candidates = (
        venv_dir / "Scripts" / "python.exe",
        venv_dir / "bin" / "python.exe",
        venv_dir / "bin" / "python",
        venv_dir / "bin" / "python3",
    )
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def setup_venv(venv_dir: Path, python_dir: Path) -> None:
    """Creates or updates `venv_dir` with requirements-control.txt and writes vehicle_sil_tools.pth."""
    req_file = python_dir / "requirements-control.txt"
    if not req_file.is_file():
        raise Failure(f"cannot set up Python environment: {req_file} is missing "
                      "(the tools archive does not contain python/requirements-control.txt)")
    uv = shutil.which("uv")
    if uv:
        uv_env = _child_env(isolate_uv=True)
        uv_managed = ["--managed-python"] if sys.platform == "win32" else []
        _run_checked(
            [uv, "venv", "--no-project", "--allow-existing", *uv_managed, "--python", ">=3.11,<3.15", str(venv_dir)],
            "uv venv",
            env=uv_env,
        )
        venv_python = _find_venv_python(venv_dir)
        if venv_python is None:
            raise Failure(f"virtual environment python executable not found in {venv_dir}")
        _run_checked(
            [uv, "pip", "install", "--python", str(venv_python), "--no-build", "--require-hashes", "-r", str(req_file)],
            "uv pip install",
            env=uv_env,
        )
    else:
        if sys.version_info < (3, 11):
            raise Failure("Python 3.11 or newer (or uv) is required for --setup-venv")
        if _find_venv_python(venv_dir) is None:
            _run_checked([sys.executable, "-m", "venv", str(venv_dir)], "python -m venv", env=_child_env())
        venv_python = _find_venv_python(venv_dir)
        if venv_python is None:
            raise Failure(f"virtual environment python executable not found in {venv_dir}")
        _run_checked(
            [str(venv_python), "-m", "pip", "install", "--require-hashes", "-r", str(req_file)],
            "pip install",
            env=_child_env(),
        )
    p = _run_checked(
        [str(venv_python), "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
        "query venv site-packages",
        env=_child_env(),
    )
    site_packages = Path(p.stdout.strip())
    if not site_packages.is_dir():
        raise Failure(f"virtual environment site-packages directory not found: {site_packages}")
    tools_python_abs = os.path.abspath(python_dir)
    pth_path = site_packages / "vehicle_sil_tools.pth"
    _write_text(pth_path, tools_python_abs + "\n", encoding="utf-8", newline="\n")
    print(f"get_tools: Python environment ready in {venv_dir} (added {tools_python_abs} via {pth_path})")


def copy_schemas(target: Path, into: Path) -> None:
    """Copies the JSON Schemas of the tools (<target>/schema/*.json) into `into`, over the files of the same names,
    and reports updated and unchanged counts. Files that are the same already, and files of other names, are left alone."""
    source = target / "schema"
    if not source.is_dir():
        return
    written = []
    unchanged = 0
    for path in sorted(source.glob("*.json")):
        if not path.is_file():
            continue
        data = path.read_bytes()
        copy = into / path.name
        try:
            if copy.is_file() and copy.read_bytes() == data:
                unchanged += 1
                continue
            into.mkdir(parents=True, exist_ok=True)
            copy.write_bytes(data)
        except OSError as e:
            raise Failure(f"the JSON Schema {path} cannot be copied to {copy} ({e.strerror or e}): check that "
                          f"{into} is a directory you can write to, or name another one with --schema-dir") from None
        written.append(path.name)
    if written:
        print(f"get_tools: copied the JSON Schemas of vehicle-sil {VERSION} to {into} "
              f"({len(written)} updated, {unchanged} unchanged): {', '.join(written)} "
              "(editors complete and check the YAML files with them; do not edit these files, the next run "
              "writes them again)")
    elif unchanged:
        print(f"get_tools: JSON Schemas of vehicle-sil {VERSION} in {into} are up to date "
              f"(0 updated, {unchanged} unchanged)")


def report(target: Path, plat: str, what: str, *, current: Path | None = None, current_is_link: bool = True) -> None:
    active = current if current is not None else target
    bin_dir = active / "bin"
    python_dir = (active / "python") if (current is None or current_is_link) else (target / "python")
    print(f"get_tools: vehicle-sil {VERSION} tools {what} in {target}")
    if current is not None:
        kind = "link" if current_is_link else "shim"
        print(f"get_tools: {current} -> {target.name} ({kind})")
    if not plat.startswith("windows"):
        print("get_tools: put their bin directory on PATH, in each new shell:")
        print(f"  export PATH=\"{bin_dir}:$PATH\"")
        print("get_tools: for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:")
        print(f'  export PYTHONPATH="{python_dir.as_posix()}${{PYTHONPATH:+:$PYTHONPATH}}"')
    elif os.environ.get("MSYSTEM"):  # run from an MSYS2 shell (MSYS2 sets MSYSTEM, e.g. UCRT64)
        print("get_tools: put their bin directory on PATH, in each new MSYS2 shell:")
        print(f"  export PATH=\"$(cygpath -u '{bin_dir}'):$PATH\"")
        print("get_tools: for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:")
        print(f'  export PYTHONPATH="{python_dir.as_posix()}${{PYTHONPATH:+;$PYTHONPATH}}"')
    else:  # Command Prompt or PowerShell: which one cannot be told, so both, named
        print("get_tools: put their bin directory on PATH, in each new shell, with the line of your shell:")
        print(f"  Command Prompt:     set \"PATH={bin_dir};%PATH%\"")
        print(f"  PowerShell:         $env:PATH = \"{bin_dir};$env:PATH\"")
        print("get_tools: for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:")
        print(f'  Command Prompt:     if defined PYTHONPATH (set "PYTHONPATH={python_dir};%PYTHONPATH%") else (set "PYTHONPATH={python_dir}")')
        print(f'  PowerShell:         $env:PYTHONPATH = if ($env:PYTHONPATH) {{ "{python_dir};$env:PYTHONPATH" }} else {{ "{python_dir}" }}')


if __name__ == "__main__":
    sys.exit(main())
