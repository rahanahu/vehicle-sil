# SPDX-License-Identifier: MIT
"""Tests of template/get_tools.py and of `scripts/package.py template` and `version`, without the network:
archives made here stand in for the release's.

    python tests/template/test_get_tools.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import argparse
import ast
import contextlib
import hashlib
import importlib.util
import io
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path, PureWindowsPath

ROOT = Path(__file__).resolve().parents[2]
GET_TOOLS = ROOT / "template" / "get_tools.py"
PACKAGE = ROOT / "scripts" / "package.py"
VERSION = re.search(r'(?m)^VERSION = "([^"]+)"', GET_TOOLS.read_text(encoding="utf-8")).group(1)
LINUX = f"vehicle-sil-tools-{VERSION}-linux-x86_64"
WINDOWS = f"vehicle-sil-tools-{VERSION}-windows-x86_64"
failures: list[str] = []


def check(condition: bool, what: str) -> None:
    if not condition:
        failures.append(what)
        print(f"FAILED: {what}")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tar_archive(path: Path, top: str, extra: list[tarfile.TarInfo] | None = None, version: str = VERSION) -> Path:
    with tarfile.open(path, "w:gz") as t:
        for name, data, mode in [(f"{top}/VERSION", f"{version}\n".encode(), 0o644),
                                 (f"{top}/bin/vehicle_sil_launch", b"#!/bin/sh\n", 0o755)]:
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(data), mode
            t.addfile(info, io.BytesIO(data))
        for info in extra or []:
            t.addfile(info, io.BytesIO(b"x" * info.size) if info.isfile() else None)
    return path


def zip_archive(path: Path, top: str, extra: list[str] | None = None) -> Path:
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(f"{top}/VERSION", f"{VERSION}\n")
        z.writestr(f"{top}/bin/vehicle_sil_launch.exe", b"MZ")
        for name in extra or []:
            z.writestr(name, b"x")
    return path


_GET_TOOLS_MODULE_CACHE: dict[tuple[Path, int, int], object] = {}


def _load_get_tools_module(script: Path):
    resolved = script.resolve()
    st = resolved.stat()
    key = (resolved, st.st_mtime_ns, st.st_size)
    mod = _GET_TOOLS_MODULE_CACHE.get(key)
    if mod is None:
        spec = importlib.util.spec_from_file_location(f"get_tools_inproc_{len(_GET_TOOLS_MODULE_CACHE)}", resolved)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _GET_TOOLS_MODULE_CACHE[key] = mod
    return mod


def get_tools(script: Path, *args: str | Path, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    """Run template/get_tools.py in-process (capturing stdout/stderr and exit code).
    Real isolated subprocess execution (`python -I`) is smoke-tested in _check_setup_venv."""
    mod = _load_get_tools_module(script)
    argv = [str(a) for a in args]
    out, err = io.StringIO(), io.StringIO()
    saved_env = None
    if env is not None:
        saved_env = dict(os.environ)
        os.environ.clear()
        os.environ.update(env)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = mod.main(argv)
            except SystemExit as exc:
                rc = exc.code if isinstance(exc.code, int) else (1 if exc.code else 0)
    finally:
        if saved_env is not None:
            os.environ.clear()
            os.environ.update(saved_env)
    return subprocess.CompletedProcess([sys.executable, "-I", str(script), *argv], int(rc), out.getvalue(), err.getvalue())


def _run_package_cmd(fn, ns: argparse.Namespace) -> subprocess.CompletedProcess:
    pkg_common, _, _ = package_modules()
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            rc = fn(ns)
        except pkg_common.Usage as exc:
            print(f"package.py: {exc}", file=err)
            rc = 2
        except SystemExit as exc:
            rc = exc.code if isinstance(exc.code, int) else (1 if exc.code else 0)
    return subprocess.CompletedProcess(["package.py"], int(rc), out.getvalue(), err.getvalue())


def _is_current_link(path: Path) -> bool:
    if path.is_symlink():
        return True
    try:
        st = path.lstat()
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))


def _points_to(link: Path, target: Path) -> bool:
    if not _is_current_link(link) or not target.exists():
        return False
    try:
        return os.path.samefile(link, target)
    except OSError:
        return False


def _check_fetch(tmp: Path) -> None:
    archive = tar_archive(tmp / f"{LINUX}.tar.gz", LINUX)
    tools = tmp / "tools"
    common = ["--platform", "linux-x86_64", "--dir", tools, "--archive", archive]

    p = get_tools(GET_TOOLS, *common)
    check(p.returncode == 2 and "--sha256" in p.stderr,
          f"without a SHA-256 in the script or --sha256, exit code 2 and how to give one ({p.returncode}: {p.stderr})")
    check(not (tools / LINUX).exists(), "without a SHA-256, nothing is unpacked")

    p = get_tools(GET_TOOLS, *common, "--sha256", "0" * 64)
    check(p.returncode == 1 and "SHA-256" in p.stderr and "not" in p.stderr,
          f"a wrong SHA-256: exit code 1 and both values ({p.returncode}: {p.stderr})")
    check(not (tools / LINUX).exists(), "a wrong SHA-256 unpacks nothing")

    p = get_tools(GET_TOOLS, *common, "--sha256", "12ab")
    check(p.returncode == 2, f"--sha256 that is not one: exit code 2 ({p.returncode}: {p.stderr})")

    p = get_tools(GET_TOOLS, *common, "--sha256", sha256(archive).upper())
    check(p.returncode == 0, f"the right SHA-256 (in capitals too): exit code 0 ({p.returncode}: {p.stderr})")
    check((tools / LINUX / "VERSION").read_text(encoding="utf-8").strip() == VERSION, "VERSION unpacked")
    launcher = tools / LINUX / "bin" / "vehicle_sil_launch"
    check(launcher.is_file() and (sys.platform == "win32" or launcher.stat().st_mode & 0o100 != 0),
          "the launcher unpacked, executable")
    check(f"{tools / 'current' / 'bin'}" in p.stdout and "PATH" in p.stdout, f"says how to put bin on PATH: {p.stdout}")
    check(_points_to(tools / "current", tools / LINUX) and (tools / "current" / "VERSION").read_text(encoding="utf-8").strip() == VERSION,
          "tools/current points to unpacked tools")
    check(not any(x.name.startswith(".get-tools-") for x in tools.iterdir()), "no work directory left behind")

    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tools)
    check(p.returncode == 0 and "already there" in p.stdout,
          f"a second time: already there, no download ({p.returncode}: {p.stdout} {p.stderr})")
    check(_points_to(tools / "current", tools / LINUX) and (sys.platform == "win32" or os.readlink(tools / "current") == LINUX),
          "tools/current still points to linux-x86_64 after already-there run")

    win_archive = zip_archive(tmp / f"{WINDOWS}.zip", WINDOWS)
    p = get_tools(GET_TOOLS, "--platform", "windows-x86_64", "--dir", tools,
                  "--archive", win_archive, "--sha256", sha256(win_archive))
    check(p.returncode == 0 and _points_to(tools / "current", tools / WINDOWS)
          and (sys.platform == "win32" or os.readlink(tools / "current") == WINDOWS),
          f"tools/current atomically updates to new platform target ({p.returncode}: {p.stderr})")
    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tools)
    check(p.returncode == 0 and "already there" in p.stdout and _points_to(tools / "current", tools / LINUX)
          and (sys.platform == "win32" or os.readlink(tools / "current") == LINUX),
          "tools/current atomically switches back even on already-there run")

    (tmp / "wrong").mkdir()
    wrong = tar_archive(tmp / "wrong" / f"{LINUX}.tar.gz", LINUX, version="9.9.9")
    p =get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tmp / "tools-wrong", "--archive", wrong,
                  "--sha256", sha256(wrong))
    check(p.returncode == 1 and "VERSION" in p.stderr, f"another version inside: exit code 1 ({p.returncode}: {p.stderr})")


def _check_path_lines(tmp: Path) -> None:
    """The PATH and PYTHONPATH lines: on Windows, only the MSYS2 shell's lines when run from one (MSYSTEM is set),
    else the lines of Command Prompt and PowerShell, named; on Linux, the export lines whatever MSYSTEM says. A second
    run (the tools already there) prints the same lines."""
    without = {k: v for k, v in os.environ.items() if k != "MSYSTEM"}
    msys = {**without, "MSYSTEM": "UCRT64"}
    windows = zip_archive(tmp / f"{WINDOWS}.zip", WINDOWS)
    linux = tar_archive(tmp / f"{LINUX}.tar.gz", LINUX)
    cases = [  # (platform, top, archive, environment, builder for lines that must be there, lines that must not)
        ("windows-x86_64", WINDOWS, windows, msys,
         lambda py: [
             "in each new MSYS2 shell:",
             "export PATH=\"$(cygpath -u '",
             "for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:",
             f'export PYTHONPATH="{py.as_posix()}${{PYTHONPATH:+;$PYTHONPATH}}"',
         ],
         ["Command Prompt:", "PowerShell:"]),
        ("windows-x86_64", WINDOWS, windows, without,
         # In-process get_tools() shares the outer interpreter's Path/os.sep even when MSYSTEM is
         # popped from os.environ (unlike a subprocess on MSYS2 Python).
         lambda py: [
             "with the line of your shell:",
             "Command Prompt:     set \"PATH=",
             "PowerShell:         $env:PATH = \"",
             "for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:",
             f'Command Prompt:     if defined PYTHONPATH (set "PYTHONPATH={py};%PYTHONPATH%") else (set "PYTHONPATH={py}")',
             f'PowerShell:         $env:PYTHONPATH = if ($env:PYTHONPATH) {{ "{py};$env:PYTHONPATH" }} else {{ "{py}" }}',
         ],
         ["MSYS2", "cygpath", "export"]),
        ("linux-x86_64", LINUX, linux, msys,
         lambda py: [
             "in each new shell:",
             "export PATH=\"",
             "for the Python client and offline timeline CLI, also add python/ to PYTHONPATH:",
             f'export PYTHONPATH="{py.as_posix()}${{PYTHONPATH:+:$PYTHONPATH}}"',
         ],
         ["MSYS2", "cygpath", "Command Prompt:", "PowerShell:"]),
    ]
    for i, (plat, top, archive, env, want_fn, unwanted) in enumerate(cases):
        tools = tmp / f"tools-{i}"
        python_dir = tools / "current" / "python"
        want = want_fn(python_dir)
        for run in ("unpacked", "already there"):
            p = get_tools(GET_TOOLS, "--platform", plat, "--dir", tools, "--archive", archive,
                          "--sha256", sha256(archive), env=env)
            what = f"{plat}, MSYSTEM {env.get('MSYSTEM', 'unset')}, {run}"
            check(p.returncode == 0 and run in p.stdout, f"{what}: exit code 0 ({p.returncode}: {p.stderr})")
            check(all(w in p.stdout for w in want) and not any(u in p.stdout for u in unwanted),
                  f"{what}: prints {want} and none of {unwanted} ({p.stdout})")

    # Verify Windows backslash Path formatting (native CPython / MSYSTEM-unset subprocess) under mocked os.name == "nt".
    from unittest import mock

    mod = _load_get_tools_module(GET_TOOLS)
    win_target = PureWindowsPath(f"D:\\tools\\{WINDOWS}")
    win_current = PureWindowsPath("D:\\tools\\current")
    win_bin_str = str(win_current / "bin")
    win_py_str = str(win_current / "python")
    out = io.StringIO()
    with (
        mock.patch.object(mod.os, "name", "nt"),
        mock.patch.dict(mod.os.environ, without, clear=True),
        contextlib.redirect_stdout(out),
    ):
        mod.report(win_target, "windows-x86_64", "unpacked", current=win_current, current_is_link=True)
    win_out = out.getvalue()
    check(f'set "PATH={win_bin_str};%PATH%"' in win_out
          and f'set "PYTHONPATH={win_py_str};%PYTHONPATH%"' in win_out
          and f'"{win_py_str};$env:PYTHONPATH"' in win_out,
          f"Windows native backslash report under os.name=nt, MSYSTEM unset: {win_out}")

    out_msys = io.StringIO()
    with (
        mock.patch.object(mod.os, "name", "nt"),
        mock.patch.dict(mod.os.environ, msys, clear=True),
        contextlib.redirect_stdout(out_msys),
    ):
        mod.report(win_target, "windows-x86_64", "unpacked", current=win_current, current_is_link=True)
    msys_out = out_msys.getvalue()
    check('export PYTHONPATH="D:/tools/current/python${PYTHONPATH:+;$PYTHONPATH}"' in msys_out
          and f"cygpath -u '{win_bin_str}'" in msys_out,
          f"Windows MSYS2 report under os.name=nt, MSYSTEM=UCRT64: {msys_out}")


def _check_broken(tmp: Path) -> None:
    archive = tmp / f"{LINUX}.tar.gz"
    archive.write_bytes(b"not a gzip file")
    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tmp / "tools", "--archive", archive,
                  "--sha256", sha256(archive))
    check(p.returncode == 1 and "cannot be read" in p.stderr and "Traceback" not in p.stderr,
          f"an archive that cannot be read: exit code 1, no traceback ({p.returncode}: {p.stderr})")


def _check_not_published() -> None:
    """A download that answers 404 (the version is not on the releases page) names --archive."""
    spec = importlib.util.spec_from_file_location("get_tools", GET_TOOLS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    def not_found(url, timeout=None):
        raise module.urllib.error.HTTPError(url, 404, "Not Found", {}, None)

    module.urllib.request.urlopen, saved = not_found, module.urllib.request.urlopen
    try:
        module.download(module.URL.format(version=VERSION, name=f"{LINUX}.tar.gz"), Path(f"{LINUX}.tar.gz"))
        said = ""
    except module.Failure as e:
        said = str(e)
    finally:
        module.urllib.request.urlopen = saved
    check("HTTP 404" in said and f"have the file {LINUX}.tar.gz" in said and "--archive FILE" in said
          and "from its sources" in said, f"a 404: says to pass the file with --archive or to build from source ({said})")


def _check_unsafe(tmp: Path) -> None:
    outside = tmp / "evil"
    for what, extra in [
        ("a path out of the directory", [tarfile.TarInfo("../evil")]),
        ("an absolute path", [tarfile.TarInfo("/tmp/evil-vehicle-sil")]),
        ("a symbolic link", [tarfile.TarInfo(f"{LINUX}/bin/link")]),
    ]:
        for info in extra:
            if what == "a symbolic link":
                info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
            else:
                info.size = 1
        d = tmp / f"unsafe-{len(what)}"
        d.mkdir()
        archive = tar_archive(d / f"{LINUX}.tar.gz", LINUX, extra)
        p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", d / "tools", "--archive", archive,
                      "--sha256", sha256(archive))
        check(p.returncode == 1 and "do not use it" in p.stderr, f"{what}: refused ({p.returncode}: {p.stderr})")
        check(not (d / "tools" / LINUX).exists(), f"{what}: nothing unpacked")
    check(not outside.exists(), "nothing written outside")

    d = tmp / "unsafe-zip"
    d.mkdir()
    archive = zip_archive(d / f"{WINDOWS}.zip", WINDOWS, ["../evil.txt"])
    p = get_tools(GET_TOOLS, "--platform", "windows-x86_64", "--dir", d / "tools", "--archive", archive,
                  "--sha256", sha256(archive))
    check(p.returncode == 1 and "unsafe path" in p.stderr, f"a zip with ../: refused ({p.returncode}: {p.stderr})")


def _check_template_archive(tmp: Path) -> None:
    """package.py template fills the SHA-256 of both tools archives into get_tools.py; that copy then needs no --sha256."""
    dist = tmp / "dist"
    dist.mkdir()
    linux = tar_archive(dist / f"{LINUX}.tar.gz", LINUX)
    windows = zip_archive(dist / f"{WINDOWS}.zip", WINDOWS)
    client = dist / f"vehicle-sil-gui-client-{VERSION}.tgz"
    pkg_common, pkg_tools, _ = package_modules()
    p = _run_package_cmd(pkg_tools.template_command, argparse.Namespace(out=str(dist)))
    check(p.returncode == 2 and client.name in p.stderr,
          f"the client library's package missing: exit code 2 ({p.returncode}: {p.stderr})")
    client.write_bytes(b"stands for the npm package of the client library")
    p = _run_package_cmd(pkg_tools.template_command, argparse.Namespace(out=str(dist)))
    check(p.returncode == 0, f"package.py template: exit code 0 ({p.returncode}: {p.stdout} {p.stderr})")
    if p.returncode != 0:
        return
    template = dist / f"vehicle-sil-template-{VERSION}.zip"
    sums = (dist / "SHA256SUMS").read_text(encoding="utf-8")
    for path in (linux, windows, template, client):
        check(f"{sha256(path)}  {path.name}\n" in sums, f"SHA256SUMS lists {path.name}")
    unpacked = tmp / "unpacked"
    with zipfile.ZipFile(template) as z:
        names = z.namelist()
        symlinks_in_zip = [
            info.filename for info in z.infolist()
            if (info.external_attr >> 16) & 0o170000 == 0o120000
        ]
        z.extractall(unpacked)
    check(not symlinks_in_zip, f"the template archive contains no symbolic links: {symlinks_in_zip}")
    top = unpacked / f"vehicle-sil-template-{VERSION}"
    readmes = sorted(p.name for p in (ROOT / "template").glob("README*.md"))  # English and Japanese
    check(bool(readmes), "template/ has a README")
    for name in ["LICENSE", "CMakeLists.txt", "CMakePresets.json", *readmes, ".gitignore", "get_tools.py",
                 "simulation.yaml", "simulation.dashboard.yaml",
                 "vehicle-sil.yaml", "schema/project.schema.json",
                 "engine/main.cpp", "dashboard/main.cpp", "scenarios/throttle_step.yaml"]:
        check((top / name).is_file(), f"the template archive has {name}")
    check(not (top / "simulation.live.yaml").exists() and not (top / "simulation.live.dashboard.yaml").exists(),
          "the template archive omits removed simulation.live*.yaml files")
    tpl_skills_dir = top / ".agents" / "skills"
    check(tpl_skills_dir.is_dir(), "the template archive has .agents/skills/")
    if tpl_skills_dir.is_dir():
        tpl_skills = sorted(p.name for p in tpl_skills_dir.iterdir())
        check(tpl_skills == sorted(pkg_common.USER_SKILLS),
              f"the template archive bundles exactly USER_SKILLS ({tpl_skills} != {sorted(pkg_common.USER_SKILLS)})")
        for forbidden in ("agent-prompt-design", "run-challenge"):
            check(not (tpl_skills_dir / forbidden).exists(),
                  f"the template archive must not include developer skill {forbidden}")
        for skill in pkg_common.USER_SKILLS:
            skill_md = tpl_skills_dir / skill / "SKILL.md"
            check(skill_md.is_file() and not skill_md.is_symlink(),
                  f"the template archive has real file .agents/skills/{skill}/SKILL.md")
            check(skill_md.read_bytes() == (ROOT / "skills" / skill / "SKILL.md").read_bytes(),
                  f"the template archive .agents/skills/{skill}/SKILL.md matches canonical source")
    check(not any(re.search(r"/(build|bin|tools|__pycache__)/", n) for n in names), f"no build output in it: {names}")
    check((top / "LICENSE").read_text(encoding="utf-8").startswith("MIT No Attribution"),
          "the template archive's LICENSE is MIT-0")
    script = (top / "get_tools.py").read_text(encoding="utf-8")
    check(f'"linux-x86_64": "{sha256(linux)}"' in script and f'"windows-x86_64": "{sha256(windows)}"' in script,
          "get_tools.py of the template archive has both SHA-256")
    p = get_tools(top / "get_tools.py", "--platform", "linux-x86_64", "--archive", linux)
    check(p.returncode == 0 and (top / "tools" / LINUX / "VERSION").is_file(),
          f"its get_tools.py checks the archive without --sha256 ({p.returncode}: {p.stderr})")

    linux.unlink()
    p = _run_package_cmd(pkg_tools.template_command, argparse.Namespace(out=str(dist)))
    check(p.returncode == 2 and LINUX in p.stderr, f"a tools archive missing: exit code 2 ({p.returncode}: {p.stderr})")


def _check_schemas(tmp: Path) -> None:
    """get_tools.py copies the JSON Schemas of the tools over the project's, and only those."""
    def archive_with(directory: str, schemas: dict[str, bytes]) -> Path:
        (tmp / directory).mkdir()
        path = tmp / directory / f"{LINUX}.tar.gz"
        with tarfile.open(path, "w:gz") as t:
            for name, data in [("VERSION", f"{VERSION}\n".encode()), *((f"schema/{n}", d) for n, d in schemas.items())]:
                info = tarfile.TarInfo(f"{LINUX}/{name}")
                info.size, info.mode = len(data), 0o644
                t.addfile(info, io.BytesIO(data))
        return path

    new = {"simulation.schema.json": b'{"title": "new simulation"}\n', "scenario.schema.json": b'{"title": "new scenario"}\n'}
    archive = archive_with("new", {**new, "notes.txt": b"not a schema\n"})
    tools, schema = tmp / "tools", tmp / "project" / "schema"
    schema.mkdir(parents=True)
    (schema / "simulation.schema.json").write_bytes(b'{"title": "old simulation"}\n')
    (schema / "own.schema.json").write_bytes(b'{"title": "the project\'s own"}\n')
    common = ["--platform", "linux-x86_64", "--dir", tools, "--schema-dir", schema]

    def contents() -> dict[str, bytes]:
        return {p.name: p.read_bytes() for p in sorted(schema.iterdir())}

    def lines(p: subprocess.CompletedProcess) -> list[str]:
        return [line for line in p.stdout.splitlines() if "JSON Schemas" in line]

    p = get_tools(GET_TOOLS, *common, "--archive", archive, "--sha256", sha256(archive))
    check(p.returncode == 0, f"an archive with schema/: exit code 0 ({p.returncode}: {p.stderr})")
    check(contents() == {**new, "own.schema.json": b'{"title": "the project\'s own"}\n'},
          f"the schemas of the tools replace the old one and add the missing one; the project's own file and the "
          f"file that is not .json stay out of it ({contents()})")
    said = lines(p)
    check(len(said) == 1 and "2 updated, 0 unchanged" in said[0]
          and "scenario.schema.json, simulation.schema.json" in said[0] and str(schema) in said[0]
          and "own.schema.json" not in said[0], f"one line says which schemas were copied and counts: {p.stdout}")

    p = get_tools(GET_TOOLS, *common)
    said = lines(p)
    check(p.returncode == 0 and "already there" in p.stdout and len(said) == 1
          and "0 updated, 2 unchanged" in said[0],
          f"a second time, the schemas are the same: reports 0 updated, 2 unchanged ({p.returncode}: {p.stdout} {p.stderr})")

    (schema / "scenario.schema.json").write_bytes(b"{}\n")
    p = get_tools(GET_TOOLS, *common)
    said = lines(p)
    check(p.returncode == 0 and contents()["scenario.schema.json"] == new["scenario.schema.json"] and len(said) == 1
          and "1 updated, 1 unchanged" in said[0]
          and "scenario.schema.json" in said[0] and "simulation.schema.json" not in said[0],
          f"tools already there, one schema differs: that one is written again with updated/unchanged counts ({p.returncode}: {p.stdout} {p.stderr})")

    absent = tmp / "absent" / "schema"
    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tools, "--schema-dir", absent)
    check(p.returncode == 0 and {x.name for x in absent.iterdir()} == set(new),
          f"a project without schema/: the directory is made ({p.returncode}: {p.stdout} {p.stderr})")

    plain = tar_archive(tmp / f"{LINUX}.tar.gz", LINUX)
    none = tmp / "none" / "schema"
    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tmp / "tools-plain", "--schema-dir", none,
                  "--archive", plain, "--sha256", sha256(plain))
    check(p.returncode == 0 and not none.exists() and lines(p) == [],
          f"tools without schema/: nothing copied, no directory made ({p.returncode}: {p.stdout} {p.stderr})")

    blocked = tmp / "blocked"
    blocked.write_bytes(b"a file where the directory would be")
    p = get_tools(GET_TOOLS, "--platform", "linux-x86_64", "--dir", tools, "--schema-dir", blocked)
    check(p.returncode == 1 and "--schema-dir" in p.stderr and "Traceback" not in p.stderr,
          f"schema/ cannot be written: exit code 1 and what to do, no traceback ({p.returncode}: {p.stderr})")

    # What the tools archive must hold (package.py verify looks for these) covers every schema staged for the
    # template, so that none of a project's copies stays at the old version.
    pkg_common, pkg_tools, _ = package_modules()
    template = set(pkg_common.TEMPLATE_SCHEMAS)
    packaged = {Path(rel).name for rel in pkg_common.ARCHIVE_SCHEMAS}
    check(template and template <= packaged,
          f"every schema of TEMPLATE_SCHEMAS is in the tools archive's schema/ (only in the template: "
          f"{sorted(template - packaged)}): add it to ARCHIVE_SCHEMAS in scripts/_package/common.py")
    staged = tmp / "staged-template"
    pkg_tools.copy_template(staged)
    staged_names = {p.name for p in (staged / "schema").iterdir()} if (staged / "schema").is_dir() else set()
    check(staged_names == template,
          f"copy_template() stages exactly TEMPLATE_SCHEMAS ({sorted(staged_names)} != {sorted(template)})")
    for name, source in pkg_common.TEMPLATE_SCHEMAS.items():
        check((staged / "schema" / name).read_bytes() == source.read_bytes(),
              f"copy_template() schema/{name} matches canonical source {source}")


def package_modules():
    """scripts/_package/{common,tools,version} modules."""
    scripts_dir = str(PACKAGE.parent)
    added = scripts_dir not in sys.path
    if added:
        sys.path.insert(0, scripts_dir)
    try:
        from _package import common as pkg_common
        from _package import tools as pkg_tools
        from _package import version as pkg_version
    finally:
        if added and scripts_dir in sys.path:
            sys.path.remove(scripts_dir)
    return pkg_common, pkg_tools, pkg_version


def _check_timeline_page() -> None:
    """The tools archive has the files of the timeline page that the packaged GUI server looks for."""
    pkg_common, _, _ = package_modules()
    spec = importlib.util.spec_from_file_location(
        "timelines", ROOT / "gui" / "server" / "src" / "vehicle_sil_gui" / "timelines.py")
    timelines = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(timelines)
    served = {name for name, _ in timelines.PAGE_FILES.values()}
    check(set(pkg_common.TIMELINE_PAGE) == served,
          f"package's TIMELINE_PAGE {sorted(pkg_common.TIMELINE_PAGE)} is what the GUI server serves "
          f"({sorted(served)}): add the page's files to TIMELINE_PAGE in scripts/_package/common.py")
    built_only = {"vehicle-sil-timeline.js"}
    missing = [name for name in pkg_common.TIMELINE_PAGE if name not in built_only and not (ROOT / "gui" / "timeline" / name).is_file()]
    check(not missing, f"gui/timeline has every source file of TIMELINE_PAGE (missing: {missing})")
    check((ROOT / "gui" / "timeline" / "build.mjs").is_file(), "gui/timeline/build.mjs builds vehicle-sil-timeline.js")


def _check_version() -> None:
    _, _, pkg_version = package_modules()
    p = _run_package_cmd(pkg_version.version_command, argparse.Namespace(expect=None, sync=None, dry_run=False, check_sync=False))
    check(p.returncode == 0 and p.stdout.strip() == VERSION,
          f"package.py version: the version agrees everywhere ({p.returncode}: {p.stdout} {p.stderr})")
    p = _run_package_cmd(pkg_version.version_command, argparse.Namespace(expect="v0.0.0-not", sync=None, dry_run=False, check_sync=False))
    check(p.returncode == 1 and "tag" in p.stderr, f"package.py version --expect another tag: exit code 1 ({p.stderr})")


def _check_prerelease(tmp: Path) -> None:
    """The full version of CMakeLists.txt (project VERSION and VEHICLE_SIL_VERSION_PRERELEASE), and the versions that
    the template's README names: 0.2.0-rc.1 is one version, not also 0.2.0."""
    from unittest import mock

    pkg_common, _, pkg_version = package_modules()
    project = "project(\n  vehicle_sil\n  VERSION 0.2.0\n  LANGUAGES C CXX)\n"
    cases = [  # (CMakeLists.txt, the full version, or what the refusal says)
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "rc.1")\n', "0.2.0-rc.1"),
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "beta.12")\n', "0.2.0-beta.12"),
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "")\n', "0.2.0"),
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "rc1")\n', 'is "rc1": write rc.<n>, beta.<n> or alpha.<n>'),
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "dev")\n', 'is "dev": write rc.<n>'),
        (project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "rc.01")\n', 'is "rc.01": write rc.<n>'),  # SemVer
        (project, 'no set(VEHICLE_SIL_VERSION_PRERELEASE "...")'),
    ]
    with mock.patch.object(pkg_common, "ROOT", tmp):
        for text, want in cases:
            (tmp / "CMakeLists.txt").write_text(text, encoding="utf-8")
            try:
                got = pkg_version.project_version()
            except pkg_common.Usage as e:
                got = f"refused: {e}"
            if want.startswith(("0", "1")):
                check(got == want, f"project_version of {text.splitlines()[-1]!r}: {want} ({got})")
            else:
                check(got.startswith("refused") and want in got,
                      f"project_version of {text.splitlines()[-1]!r}: refused with {want!r} ({got})")
    # Each place that names the version is checked: another version there is a problem that names the file.
    # Root pyproject.toml (vehicle-sil-dev) is development-only and excluded from version checks.
    places = ["gui/server/pyproject.toml", "python/pyproject.toml",
              "gui/server/src/vehicle_sil_gui/__init__.py",
              "python/vehicle_sil_control/__init__.py", "template/get_tools.py", "template/CMakeLists.txt",
              "examples/fetchcontent_consumer/CMakeLists.txt",
              "template/README.md", "template/README.ja.md"]
    copy = tmp / "copy"
    for name in ["CMakeLists.txt", "CHANGELOG.md", "pyproject.toml", *places]:
        (copy / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, copy / name)
    with mock.patch.object(pkg_common, "ROOT", copy):
        root_py_text = (copy / "pyproject.toml").read_text(encoding="utf-8")
        (copy / "pyproject.toml").write_text(root_py_text.replace('version = "0.0.0"', 'version = "9.8.7"'), encoding="utf-8")
        root_py_got = [x for x in pkg_version.version_problems(VERSION) if not x.startswith("CHANGELOG.md")]
        (copy / "pyproject.toml").write_text(root_py_text, encoding="utf-8")
        check(root_py_got == [], f"version_problems ignores root pyproject.toml ({root_py_got})")
        for name in places:
            text = (copy / name).read_text(encoding="utf-8")
            (copy / name).write_text(text.replace(VERSION, "9.8.7"), encoding="utf-8")
            got = [x for x in pkg_version.version_problems(VERSION) if not x.startswith("CHANGELOG.md")]
            (copy / name).write_text(text, encoding="utf-8")
            check(len(got) == 1 and name.split("/")[-1] in got[0] and "9.8.7" in got[0],
                  f"version_problems: 9.8.7 in {name} is a problem that names it ({got})")

    # The release workflow's check of the tag (version --expect) with a pre-release version: every place names
    # 0.2.0-rc.1, and the heading has the date of the tagged commit.
    rc = tmp / "rc"
    for name in places:
        (rc / name).parent.mkdir(parents=True, exist_ok=True)
        (rc / name).write_text((ROOT / name).read_text(encoding="utf-8").replace(VERSION, "0.2.0-rc.1"), encoding="utf-8")
    (rc / "CMakeLists.txt").write_text(project + 'set(VEHICLE_SIL_VERSION_PRERELEASE "rc.1")\n', encoding="utf-8")
    dated = "# Changelog\n\n## [0.2.0-rc.1] - 2026-02-03\n\n- a\n\n## [0.1.0] - 2026-01-02\n\n- b\n"
    tags = [  # (CHANGELOG.md, the tag, the exit code, what stdout or stderr says)
        (dated, "v0.2.0-rc.1", 0, "0.2.0-rc.1"),
        (dated, "v0.2.0", 1, "the tag is v0.2.0, the version 0.2.0-rc.1: tag v0.2.0-rc.1"),
        (dated, "v0.2.0-rc.2", 1, "the tag is v0.2.0-rc.2"),
        (dated.replace("2026-02-03", "Unreleased"), "v0.2.0-rc.1", 1, 'write the release date in its place'),
    ]
    with mock.patch.object(pkg_common, "ROOT", rc):
        for changelog, tag, code, want in tags:
            (rc / "CHANGELOG.md").write_text(changelog, encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                got = pkg_version.version_command(argparse.Namespace(expect=tag))
            check(got == code and want in out.getvalue() + err.getvalue(),
                  f"version --expect {tag} ({changelog.splitlines()[2]!r}): exit code {code}, says {want!r} "
                  f"({got}: {out.getvalue()} {err.getvalue()})")

    text = ("Download `vehicle-sil-template-0.2.0-rc.1.zip`, extract it to `tools/vehicle-sil-tools-0.2.0-rc.1-<OS>/`; "
            "see https://example.invalid/blob/v0.2.0-rc.1/docs. It is 0.2.0-rc.1.")
    check(pkg_version.text_versions(text) == {"0.2.0-rc.1"},
          f"a README that names 0.2.0-rc.1 names no other version ({pkg_version.text_versions(text)})")
    check(pkg_version.text_versions("from 0.1.0 to 0.2.0-rc.2 and 0.2.0, in v0.2.0.zip") == {"0.1.0", "0.2.0-rc.2", "0.2.0"},
          "the other versions that a README names are found, with and without a pre-release part")


def _check_prerelease_flag() -> None:
    """release.yml makes a tag with a pre-release part (v0.2.0-rc.1) a pre-release on GitHub, and v0.2.0 not."""
    workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    m = re.search(r"(?m)^ *(prerelease=\(\))\n *(case \"\$version\" in .*esac)$", workflow)
    check(m is not None, "release.yml sets prerelease=() and then --prerelease with case \"$version\" in ... esac")
    bash = shutil.which("bash")
    if m is None or bash is None:
        return
    for version, want in (("0.2.0-rc.1", "--prerelease"), ("0.2.0", "")):
        script = f'version="{version}"\n{m.group(1)}\n{m.group(2)}\necho "${{prerelease[@]}}"\n'
        p = subprocess.run([bash, "-c", script], capture_output=True, text=True)
        check(p.returncode == 0 and p.stdout.strip() == want,
              f"release.yml: the release of {version} is {'a pre-release' if want else 'no pre-release'} "
              f"({p.returncode}: {p.stdout!r} {p.stderr})")


def _check_changelog() -> None:
    """The CHANGELOG.md heading of a version (Keep a Changelog), and the release notes that release.yml cuts."""
    _, _, pkg_version = package_modules()
    head = "# Changelog\n\nIntro.\n\n"
    body = "The first version.\n\n### Added\n\n#### Launcher\n\n- a\n\n### Fixed\n\n- b\n"
    older = "\n## [0.0.9] - 2026-01-02\n\n### Added\n\n- old\n"
    links = "\n[0.1.0]: https://example.invalid/v0.1.0\n"
    cases = [  # (text, release, what the problem says, or None)
        (head + "## [0.1.0] - Unreleased\n\n" + body, False, None),
        (head + "## [0.1.0] - 2026-02-03\n\n" + body, True, None),
        (head + "## [Unreleased]\n\n## [0.1.0] - 2026-02-03\n\n" + body, True, None),
        (head + "## [0.1.0] - Unreleased\n\n" + body, True, 'write the release date in its place ("## [0.1.0] - YYYY-MM-DD") in the commit that is tagged v0.1.0'),
        (head + "## 0.1.0 (unreleased)\n\n" + body, False, '"## 0.1.0 (unreleased)", which is not in the form'),
        (head + "## [0.1.0]\n\n" + body, False, 'write it as "## [0.1.0] - Unreleased"'),
        (head + "## [0.1.0] - soon\n\n" + body, False, "which is not in the form of Keep a Changelog"),
        (head + "## [0.1.0] - 2026-02-30\n\n" + body, True, "is not a date"),
        (head + "## [0.1.01] - 2026-02-03\n\n" + body, False, 'no heading "## [0.1.0] - Unreleased"'),
        (head, False, 'no heading "## [0.1.0] - Unreleased"'),
    ]
    for text, release, want in cases:
        got = pkg_version.changelog_problems(text, "0.1.0", release)
        first = text.splitlines()[4] if len(text.splitlines()) > 4 else "(no heading)"
        if want is None:
            check(got == [], f"changelog {first!r} (release {release}): accepted ({got})")
        else:
            check(len(got) == 1 and want in got[0], f"changelog {first!r} (release {release}): refused with {want!r} ({got})")
    pre = head + "## [0.2.0-rc.1] - Unreleased\n\n" + body + "\n## [0.2.0] - 2026-02-03\n\n- later\n"
    check(pkg_version.changelog_problems(pre, "0.2.0-rc.1") == [], "changelog: the heading of a pre-release is accepted")
    check(any('no heading "## [0.2.0] - Unreleased"' in x for x in pkg_version.changelog_problems(
              head + "## [0.2.0-rc.1] - Unreleased\n\n" + body, "0.2.0")),
          "changelog: the heading of 0.2.0-rc.1 is not that of 0.2.0")
    check(pkg_version.changelog_problems((ROOT / "CHANGELOG.md").read_text(encoding="utf-8"), VERSION) == [],
          "CHANGELOG.md has the heading of the version")

    # The release notes: the awk program of release.yml on a made-up CHANGELOG.md.
    workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    m = re.search(r"awk -v h=\"## \[\$version\] - \" '([^']*)'", workflow)
    check(m is not None, "release.yml cuts the release notes with awk -v h=\"## [$version] - \" '<program>'")
    awk = shutil.which("awk")
    if m is None or awk is None:
        print("note: no awk here, the release notes are not tried")
        return
    for version, text in (
            ("0.1.0", head + "## [0.1.0] - 2026-02-03\n\n" + body + older + links),
            ("0.1.0", head + "## [Unreleased]\n\n- next\n\n## [0.1.0] - 2026-02-03\n\n" + body + links),
            ("0.2.0-rc.1", head + "## [0.2.0] - 2026-03-04\n\n- final\n\n## [0.2.0-rc.1] - 2026-02-03\n\n" + body
             + older + links)):
        p = subprocess.run([awk, "-v", f"h=## [{version}] - ", m.group(1)], input=text, capture_output=True,
                           text=True, encoding="utf-8")
        check(p.returncode == 0 and p.stdout.strip() == body.strip(),
              f"release.yml's awk cuts the body of \"## [{version}] - <date>\" ({p.returncode}: {p.stdout!r} {p.stderr})")


def _check_windows_current_fallback(tmp: Path) -> None:
    """Windows current pointer tries relative symlink -> NTFS junction -> .cmd shim + VERSION fallback."""
    from unittest import mock

    spec = importlib.util.spec_from_file_location("get_tools_win", GET_TOOLS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    tools_dir = tmp / "tools"
    target = tools_dir / WINDOWS
    (target / "bin").mkdir(parents=True)
    (target / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")
    (target / "bin" / "vehicle_sil_launch.exe").write_bytes(b"MZ")
    (target / "bin" / "vehicle-sil-control.cmd").write_text("@echo off\r\n", encoding="ascii")
    (target / "bin" / "vehicle-sil-control").write_text("#!/bin/sh\n", encoding="utf-8")
    current = tools_dir / "current"

    # 1. Symlink succeeds.
    symlink_calls: list[tuple[str, Path, bool]] = []
    def fake_symlink_ok(src, dst, target_is_directory=False):
        symlink_calls.append((str(src), Path(dst), target_is_directory))

    with mock.patch.object(module.os, "symlink", fake_symlink_ok):
        is_link = module._update_windows_current(target, current)
    check(is_link is True and symlink_calls == [(WINDOWS, current, True)],
          f"Windows relative directory symlink tried first ({symlink_calls})")

    # 2. Symlink denied -> mklink /J junction succeeds with Windows backslash absolute paths & MSYS2_ARG_CONV_EXCL=*.
    junction_calls: list[tuple[list[str], dict[str, str] | None, str | None]] = []
    def fake_symlink_fail(src, dst, target_is_directory=False):
        raise PermissionError("privilege not held")
    def fake_run_junction(cmd, **kwargs):
        junction_calls.append((list(cmd), kwargs.get("env"), kwargs.get("encoding")))
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    space_tools = tmp / "proj with space" / "tools"
    space_target = space_tools / WINDOWS
    (space_target / "bin").mkdir(parents=True)
    (space_target / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")
    space_current = space_tools / "current"

    saved_msys_excl = os.environ.get("MSYS2_ARG_CONV_EXCL")
    os.environ.pop("MSYS2_ARG_CONV_EXCL", None)
    try:
        with (
            mock.patch.object(module.os, "symlink", fake_symlink_fail),
            mock.patch.object(module.subprocess, "run", fake_run_junction),
        ):
            is_link = module._update_windows_current(space_target, space_current)
        check("MSYS2_ARG_CONV_EXCL" not in os.environ, "MSYS2_ARG_CONV_EXCL is not leaked to parent os.environ")
    finally:
        if saved_msys_excl is not None:
            os.environ["MSYS2_ARG_CONV_EXCL"] = saved_msys_excl
    check(is_link is True and len(junction_calls) == 1
          and junction_calls[0][0][:4] == ["cmd", "/c", "mklink", "/J"],
          f"Windows falls back to mklink /J on symlink PermissionError ({junction_calls})")
    mk_cmd, mk_env, mk_enc = junction_calls[0]
    check("/" not in mk_cmd[4] and "/" not in mk_cmd[5] and "proj with space" in mk_cmd[4] and "proj with space" in mk_cmd[5],
          f"mklink /J uses backslash paths even with spaces ({mk_cmd})")
    check(mk_env is not None and mk_env.get("MSYS2_ARG_CONV_EXCL") == "*",
          f"mklink /J child env sets MSYS2_ARG_CONV_EXCL=* ({mk_env and mk_env.get('MSYS2_ARG_CONV_EXCL')!r})")
    check(mk_enc == module._windows_cmd_encoding() and (sys.platform != "win32" or mk_enc == "oem"),
          f"mklink /J decodes cmd.exe output with console/OEM encoding ({mk_enc!r})")

    # Simulate MSYS2 MinGW Python where os.path.abspath returns forward slashes: _win_abs_path must still emit backslashes.
    with mock.patch.object(module.os.path, "abspath", return_value="C:/msys path/tools/current"):
        check(module._win_abs_path(space_current) == r"C:\msys path\tools\current",
              f"_win_abs_path converts MSYS2 forward slashes to backslashes ({module._win_abs_path(space_current)!r})")

    # Volume-root fallback handles drive, extended drive, UNC, and extended UNC paths.
    for raw_path, want_root in (
        (r"C:\Users\dev\tools", "C:\\"),
        (r"\\?\D:\very\long\tools", "D:\\"),
        (r"\\fileserver\share\proj\tools", "\\\\fileserver\\share\\"),
        (r"\\?\UNC\fileserver\share\proj\tools", "\\\\fileserver\\share\\"),
    ):
        got_root = module._fallback_windows_volume_root(raw_path)
        check(got_root == want_root, f"_fallback_windows_volume_root({raw_path!r}) == {want_root!r} (got {got_root!r})")

    if sys.platform == "win32":
        check(module._windows_volume_supports_junctions(tools_dir) is True,
              "real Windows NTFS temp directory reports junction support")
        import ctypes as _ctypes

        for case_label, drive_type, fs_flags, vol_info_ok, want_supported in (
            ("NTFS reparse flag set", 3, 0x00000080, 1, True),
            ("FAT32/exFAT reparse flag unset", 3, 0x00000000, 1, False),
            ("remote UNC drive", 4, 0x00000080, 1, False),
            ("GetVolumeInformationW failure fails closed", 3, 0x00000000, 0, True),
        ):
            fake_k32 = mock.MagicMock()
            def _fake_vol_path(path_in, buf, buf_len):
                buf.value = "C:\\"
                return 1
            def _fake_vol_info(root, _vn, _vns, _sn, _mcl, flags_ptr, _fsn, _fsns, _ok=vol_info_ok, _fl=fs_flags):
                if _ok:
                    flags_ptr._obj.value = _fl
                return _ok
            fake_k32.GetVolumePathNameW.side_effect = _fake_vol_path
            fake_k32.GetDriveTypeW.return_value = drive_type
            fake_k32.GetVolumeInformationW.side_effect = _fake_vol_info
            with mock.patch.object(_ctypes, "WinDLL", return_value=fake_k32):
                got_sup = module._windows_volume_supports_junctions(tools_dir)
            check(got_sup is want_supported, f"_windows_volume_supports_junctions ({case_label}): got {got_sup!r}")

    # 3. Non-reparse volume (FILE_SUPPORTS_REPARSE_POINTS unset) -> .cmd + MSYS2 POSIX shim fallback
    #    works regardless of mklink locale (English or Japanese) and remains Python 3.9 compatible.
    def fake_run_fail(cmd, **kwargs):
        raise subprocess.CalledProcessError(1, cmd, stderr="操作を完了するにはローカル NTFS ボリュームが必要です。")

    orig_write_text = Path.write_text
    def py39_write_text(self_path, data, encoding=None, errors=None):
        return orig_write_text(self_path, data, encoding=encoding, errors=errors)

    with (
        mock.patch.object(module.os, "symlink", fake_symlink_fail),
        mock.patch.object(module.subprocess, "run", fake_run_fail),
        mock.patch.object(module, "_windows_volume_supports_junctions", return_value=False),
        mock.patch.object(Path, "write_text", py39_write_text),
    ):
        is_link = module._update_windows_current(target, current)
    check(is_link is False, "Windows shim fallback on non-reparse volume returns is_link=False")
    check((current / "VERSION").is_file() and (current / "VERSION").read_text(encoding="utf-8").strip() == VERSION,
          "Windows shim fallback writes tools/current/VERSION")
    check((current / module._SHIM_MARKER).is_file(), "Windows shim fallback writes managed shim marker")
    exe_shim = current / "bin" / "vehicle_sil_launch.cmd"
    exe_posix_shim = current / "bin" / "vehicle_sil_launch"
    cmd_shim = current / "bin" / "vehicle-sil-control.cmd"
    posix_shim = current / "bin" / "vehicle-sil-control"
    exe_cmd_text = exe_shim.read_text(encoding="ascii") if exe_shim.is_file() else ""
    check(exe_shim.is_file() and f"..\\..\\{WINDOWS}\\bin\\vehicle_sil_launch.exe" in exe_cmd_text
          and "exit /b %ERRORLEVEL%" in exe_cmd_text,
          f"Windows shim fallback writes .cmd shim preserving exit code for .exe ({exe_cmd_text!r})")
    exe_posix_text = exe_posix_shim.read_text(encoding="utf-8") if exe_posix_shim.is_file() else ""
    check(exe_posix_shim.is_file() and exe_posix_text.startswith("#!/bin/sh\n")
          and f'exec "$(dirname -- "$0")/../../{WINDOWS}/bin/vehicle_sil_launch.exe" "$@"' in exe_posix_text,
          f"Windows shim fallback writes extensionless MSYS2 POSIX wrapper for .exe ({exe_posix_text!r})")
    cmd_shim_text = cmd_shim.read_text(encoding="ascii") if cmd_shim.is_file() else ""
    check(cmd_shim.is_file() and f'call "%~dp0..\\..\\{WINDOWS}\\bin\\vehicle-sil-control.cmd"' in cmd_shim_text
          and "exit /b %ERRORLEVEL%" in cmd_shim_text,
          f"Windows shim fallback writes call .cmd shim preserving exit code ({cmd_shim_text!r})")
    check(posix_shim.is_file() and f'exec "$(dirname -- "$0")/../../{WINDOWS}/bin/vehicle-sil-control" "$@"' in posix_shim.read_text(encoding="utf-8"),
          "Windows shim fallback writes POSIX wrapper for extensionless scripts")

    # Updating an existing managed shim dir on a non-reparse volume refreshes the shim cleanly.
    with (
        mock.patch.object(module.os, "symlink", fake_symlink_fail),
        mock.patch.object(module.subprocess, "run", fake_run_fail),
        mock.patch.object(module, "_windows_volume_supports_junctions", return_value=False),
    ):
        is_link_shim_upd = module._update_windows_current(target, current)
    check(is_link_shim_upd is False and (current / module._SHIM_MARKER).is_file(),
          "existing managed shim on non-reparse volume updates cleanly")

    # Even on a non-reparse volume, OSError spawning cmd must raise Failure (no silent fallback).
    oserr_non_reparse_cur = tools_dir / "oserr-non-reparse-current"
    def fake_run_oserror(cmd, **kwargs):
        raise FileNotFoundError("cmd not found")
    try:
        with (
            mock.patch.object(module.os, "symlink", fake_symlink_fail),
            mock.patch.object(module.subprocess, "run", fake_run_oserror),
            mock.patch.object(module, "_windows_volume_supports_junctions", return_value=False),
        ):
            module._update_windows_current(target, oserr_non_reparse_cur)
        check(False, "OSError spawning cmd must raise Failure even on non-reparse volume")
    except module.Failure as exc:
        check("cmd not found" in str(exc) and not oserr_non_reparse_cur.exists(),
              f"OSError spawning cmd raises Failure cleanly ({exc})")

    # 3b. On a reparse-capable NTFS volume, ANY mklink /J failure (English/localized/Access denied/bad syntax/OSError)
    #     MUST raise Failure and NEVER silently fall back to a shim.
    ntfs_error_cases = (
        ("English invalid switch", lambda cmd, **kw: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, stderr='Invalid switch - "Users".'))),
        ("Japanese invalid switch", lambda cmd, **kw: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, stderr="無効なスイッチです - \"Users\"。"))),
        ("Japanese syntax error", lambda cmd, **kw: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, stderr="コマンドの構文が誤っています。"))),
        ("Access is denied", lambda cmd, **kw: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, stderr="Access is denied."))),
        ("Bad filename syntax (%TMP%)", lambda cmd, **kw: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, cmd, stderr="The filename, directory name, or volume label syntax is incorrect."))),
        ("cmd spawn OSError", fake_run_oserror),
    )
    for idx, (label, runner) in enumerate(ntfs_error_cases):
        err_cur = tools_dir / f"ntfs-err-current-{idx}"
        try:
            with (
                mock.patch.object(module.os, "symlink", fake_symlink_fail),
                mock.patch.object(module.subprocess, "run", runner),
                mock.patch.object(module, "_windows_volume_supports_junctions", return_value=True),
            ):
                module._update_windows_current(target, err_cur)
            check(False, f"NTFS {label} must raise Failure instead of silently creating shim")
        except module.Failure as exc:
            check(not err_cur.exists() and not (err_cur / module._SHIM_MARKER).exists(),
                  f"NTFS {label} raises Failure without creating shim ({exc})")

    # Existing managed shim on a reparse-capable NTFS volume must also raise Failure on mklink error (not silently rewrite shim).
    try:
        with (
            mock.patch.object(module.os, "symlink", fake_symlink_fail),
            mock.patch.object(module.subprocess, "run", lambda cmd, **kw: (_ for _ in ()).throw(
                subprocess.CalledProcessError(1, cmd, stderr="Access is denied."))),
            mock.patch.object(module, "_windows_volume_supports_junctions", return_value=True),
        ):
            module._update_windows_current(target, current)
        check(False, "NTFS Access is denied over existing managed shim must raise Failure")
    except module.Failure as exc:
        check("Access is denied" in str(exc) and (current / module._SHIM_MARKER).is_file(),
              f"NTFS Access is denied over existing managed shim raises Failure and preserves existing shim ({exc})")

    # Python 3.9 compatibility AST guard: template/get_tools.py must never call Path.write_text(..., newline=...).
    get_tools_ast = ast.parse(GET_TOOLS.read_text(encoding="utf-8"), filename=str(GET_TOOLS))
    write_text_newline_lines = [
        node.lineno
        for node in ast.walk(get_tools_ast)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "write_text"
        and any(kw.arg == "newline" for kw in node.keywords)
    ]
    check(not write_text_newline_lines,
          f"template/get_tools.py must not use Python 3.10+ Path.write_text(..., newline=...) (found lines {write_text_newline_lines})")

    # 4. Subsequent symlink/junction update cleanly replaces an existing managed shim directory.
    def fake_symlink_create_dir(src, dst, target_is_directory=False):
        Path(dst).mkdir()
        (Path(dst) / "NEW_LINK_MARKER").write_text(str(src), encoding="utf-8")

    with mock.patch.object(module.os, "symlink", fake_symlink_create_dir):
        is_link = module._update_windows_current(target, current)
    check(is_link is True and (current / "NEW_LINK_MARKER").is_file() and not (current / module._SHIM_MARKER).exists(),
          "existing managed shim dir atomically replaced by new link")
    shutil.rmtree(current)

    # 4b. Safe re-run on already-valid link, version switch, switch failure recovery, and swap rollback.
    v1 = tools_dir / "vehicle-sil-tools-0.12.0-windows-x86_64"
    v2 = tools_dir / "vehicle-sil-tools-0.13.0-windows-x86_64-v2"
    (v1 / "bin").mkdir(parents=True)
    (v1 / "keep.txt").write_text("v1-intact", encoding="utf-8")
    (v2 / "bin").mkdir(parents=True)
    (v2 / "keep.txt").write_text("v2-intact", encoding="utf-8")
    sw_current = tools_dir / "sw-current"

    # Create a real link (symlink on POSIX/devmode, junction on non-admin Windows) to v1.
    is_link_v1 = module._update_windows_current(v1, sw_current)
    check(is_link_v1 is True and _points_to(sw_current, v1),
          f"section 4b requires a real symlink/junction to v1 (is_link_v1={is_link_v1!r})")
    assert is_link_v1 is True, f"section 4b cannot run without a real symlink/junction (got {is_link_v1!r})"

    # Re-run to same target v1 must be a safe no-op (no symlink or mklink subprocess call).
    with (
        mock.patch.object(module.os, "symlink", side_effect=AssertionError("should not recreate valid link")),
        mock.patch.object(module.subprocess, "run", side_effect=AssertionError("should not invoke mklink on valid link")),
    ):
        check(module._update_windows_current(v1, sw_current) is True, "re-run on already-valid link is a no-op")
    check((sw_current / "keep.txt").read_text(encoding="utf-8") == "v1-intact", "v1 still readable after no-op re-run")

    # Switch failure (v1 -> v2) must preserve existing v1 link AND v1 files, and raise Failure (no shim fallback!).
    try:
        with (
            mock.patch.object(module.os, "symlink", fake_symlink_fail),
            mock.patch.object(module.subprocess, "run", fake_run_fail),
        ):
            module._update_windows_current(v2, sw_current)
        check(False, "switch failure on existing link must raise Failure")
    except module.Failure:
        check(_points_to(sw_current, v1) and (v1 / "keep.txt").read_text(encoding="utf-8") == "v1-intact",
              "switch failure preserves old link pointing to v1 and v1 contents")
        check(not (sw_current / module._SHIM_MARKER).exists(), "switch failure does not downgrade link to shim")

    # Swap rename failure must roll back old link to v1.
    real_rename = os.rename
    rename_calls = 0
    def fail_second_rename(src, dst):
        nonlocal rename_calls
        rename_calls += 1
        if rename_calls == 2:
            raise PermissionError("simulated swap failure")
        return real_rename(src, dst)
    try:
        with mock.patch.object(module.os, "rename", side_effect=fail_second_rename):
            module._update_windows_current(v2, sw_current)
        check(False, "swap rename failure must raise Failure")
    except module.Failure:
        check(_points_to(sw_current, v1) and (v1 / "keep.txt").read_text(encoding="utf-8") == "v1-intact",
              "swap rename failure rolls back old link to v1 cleanly")

    # Successful version switch v1 -> v2 leaves v1 target contents untouched.
    check(module._update_windows_current(v2, sw_current) is True and _points_to(sw_current, v2),
          "version switch v1 -> v2 succeeds")
    check((v1 / "keep.txt").read_text(encoding="utf-8") == "v1-intact"
          and (v2 / "keep.txt").read_text(encoding="utf-8") == "v2-intact",
          "version switch never deletes old or new target contents")
    module._remove_existing_current(sw_current)
    check((v2 / "keep.txt").read_text(encoding="utf-8") == "v2-intact",
          "removing link never deletes link target contents")

    # 4c. Markerless normal directory protection (Windows & POSIX): never recursively delete user directories,
    #     even if their layout resembles a legacy shim or references vehicle-sil-tools-..., or if the marker
    #     is a directory or symlink/reparse point rather than a regular file.
    user_dir = tools_dir / "user-normal-current"
    user_dir.mkdir()
    user_file = user_dir / "precious.txt"
    user_file.write_text("do not delete", encoding="utf-8")

    legacy_dir = tools_dir / "legacy-shim-current"
    (legacy_dir / "bin").mkdir(parents=True)
    (legacy_dir / "VERSION").write_text("0.12.0\n", encoding="utf-8")
    legacy_cmd = legacy_dir / "bin" / "vehicle_sil_launch.cmd"
    legacy_cmd_text = (
        "@echo off\r\n"
        '"%~dp0..\\..\\vehicle-sil-tools-0.12.0-windows-x86_64\\bin\\vehicle_sil_launch.exe" %*\r\n'
    )
    legacy_cmd.write_bytes(legacy_cmd_text.encode("ascii"))

    bench_dir = tools_dir / "user-bench-current"
    (bench_dir / "bin").mkdir(parents=True)
    bench_cmd = bench_dir / "bin" / "my-bench.cmd"
    bench_cmd_text = (
        "@echo off\r\n"
        "set BENCH=left\r\n"
        '"%~dp0..\\..\\vehicle-sil-tools-0.12.0-windows-x86_64\\bin\\vehicle_sil_launch.exe" check left.yaml\r\n'
    )
    bench_cmd.write_bytes(bench_cmd_text.encode("ascii"))

    marker_dir_case = tools_dir / "marker-is-dir-current"
    (marker_dir_case / module._SHIM_MARKER).mkdir(parents=True)
    marker_dir_keep = marker_dir_case / "keep.txt"
    marker_dir_keep.write_text("dir marker kept", encoding="utf-8")

    protected_cases: list[tuple[str, Path, Path, bytes]] = [
        ("unknown normal dir", user_dir, user_file, b"do not delete"),
        ("markerless legacy-shim dir", legacy_dir, legacy_cmd, legacy_cmd_text.encode("ascii")),
        ("markerless user my-bench.cmd dir", bench_dir, bench_cmd, bench_cmd_text.encode("ascii")),
        ("directory _SHIM_MARKER", marker_dir_case, marker_dir_keep, b"dir marker kept"),
    ]

    # Marker as symlink (or NTFS junction when unprivileged on Windows) must NOT be treated as a regular file.
    marker_link_case = tools_dir / "marker-is-link-current"
    marker_link_case.mkdir()
    marker_link_keep = marker_link_case / "keep.txt"
    marker_link_keep.write_text("link marker kept", encoding="utf-8")
    marker_target_file = tmp / "outside-marker.txt"
    marker_target_file.write_text("target\n", encoding="utf-8")
    marker_link_path = marker_link_case / module._SHIM_MARKER
    try:
        marker_link_path.symlink_to(marker_target_file)
        protected_cases.append(("symlink _SHIM_MARKER", marker_link_case, marker_link_keep, b"link marker kept"))
    except OSError:
        if sys.platform == "win32":
            marker_target_dir = tmp / "outside-marker-dir"
            marker_target_dir.mkdir()
            ok_ml, _ = module._create_windows_link(marker_target_dir, marker_link_path)
            check(ok_ml, "created NTFS junction at _SHIM_MARKER for non-regular marker test")
            protected_cases.append(("junction _SHIM_MARKER", marker_link_case, marker_link_keep, b"link marker kept"))

    for case_name, pdir, keep_file, want_bytes in protected_cases:
        check(not module._is_managed_shim_dir(pdir), f"_is_managed_shim_dir returns False for {case_name}")
        for label, fn in (
            ("windows", lambda d=pdir: module._update_windows_current(target, d)),
            ("posix", lambda d=pdir: module._update_posix_current(tools_dir, target, d)),
        ):
            try:
                fn()
                check(False, f"{label} update must refuse {case_name}")
            except module.Failure as exc:
                check("regular directory not managed" in str(exc)
                      and keep_file.is_file() and keep_file.read_bytes() == want_bytes,
                      f"{label} update refuses {case_name} and preserves files ({exc})")

    # Even when real file symlinks require elevation on Windows, verify symlink-mode lstat on marker is rejected.
    if _is_current_link(marker_link_path):
        module._remove_link_only(marker_link_path)
    sym_stat_dir = tools_dir / "marker-lstat-symlink"
    sym_stat_dir.mkdir()
    (sym_stat_dir / module._SHIM_MARKER).write_text("x\n", encoding="utf-8")
    fake_lstat = argparse.Namespace(st_mode=stat.S_IFLNK | 0o777, st_file_attributes=0)
    orig_lstat = Path.lstat
    def _lstat_marker_as_symlink(self_p: Path):
        if self_p == sym_stat_dir / module._SHIM_MARKER:
            return fake_lstat
        return orig_lstat(self_p)
    with mock.patch.object(Path, "lstat", _lstat_marker_as_symlink):
        check(not module._is_managed_shim_dir(sym_stat_dir),
              "_is_managed_shim_dir rejects marker whose lstat mode is S_IFLNK")

    # POSIX consistency: managed shim failure rollback (mkdtemp / symlink / replace), auto-update, and broken symlink repair.
    posix_managed = tools_dir / "posix-managed-current"
    module._write_windows_shim(target, posix_managed)
    check(module._is_managed_shim_dir(posix_managed), "_is_managed_shim_dir accepts regular-file _SHIM_MARKER")
    for fail_label, patches in (
        ("mkdtemp", (mock.patch.object(module.tempfile, "mkdtemp", side_effect=OSError(28, "No space left on device")),)),
        ("os.symlink", (mock.patch.object(module.os, "symlink", side_effect=PermissionError(1, "Operation not permitted")),)),
        ("os.replace", (
            mock.patch.object(module.os, "symlink", lambda src, dst: Path(dst).write_text(str(src), encoding="utf-8")),
            mock.patch.object(module.os, "replace", side_effect=OSError(18, "Invalid cross-device link")),
        )),
    ):
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            try:
                module._update_posix_current(tools_dir, target, posix_managed)
                check(False, f"POSIX update with {fail_label} failure must raise OSError")
            except OSError:
                check(posix_managed.is_dir() and (posix_managed / module._SHIM_MARKER).is_file()
                      and not any(x.name.startswith(".get-tools-") for x in tools_dir.iterdir()),
                      f"POSIX {fail_label} failure preserves managed shim dir with no stray temp dirs")
    if sys.platform != "win32":
        check(module._update_posix_current(tools_dir, target, posix_managed) is True
              and posix_managed.is_symlink() and os.readlink(posix_managed) == target.name
              and not any(x.name.startswith(".get-tools-") for x in tools_dir.iterdir()),
              "POSIX update replaces genuine managed shim dir with symlink")
        posix_broken = tools_dir / "posix-broken-current"
        posix_broken.symlink_to("nonexistent-tools-dir")
        check(module._update_posix_current(tools_dir, target, posix_broken) is True
              and posix_broken.is_symlink() and os.readlink(posix_broken) == target.name,
              "POSIX update auto-repairs broken symlink")
    else:
        with mock.patch.object(
            module.os, "symlink", lambda src, dst: Path(dst).write_text(str(src), encoding="utf-8")
        ):
            check(module._update_posix_current(tools_dir, target, posix_managed) is True
                  and posix_managed.is_file() and posix_managed.read_text(encoding="utf-8") == target.name
                  and not any(x.name.startswith(".get-tools-") for x in tools_dir.iterdir()),
                  "POSIX update removes genuine managed shim dir and replaces it")

    # 4d. Windows .cmd shim preserves arguments with spaces and non-zero exit code on real Windows.
    if sys.platform == "win32":
        shim_root = tmp / "shim exec test"
        shim_target = shim_root / WINDOWS
        (shim_target / "bin").mkdir(parents=True)
        (shim_target / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")
        # Use a tiny .cmd target to verify argument forwarding + exit code preservation through shim wrapper.
        (shim_target / "bin" / "echo_exit.cmd").write_text(
            "@echo off\r\necho ARG1=%~1 ARG2=%~2\r\nexit /b 42\r\n", encoding="ascii", newline="",
        )
        shim_cur = shim_root / "current"
        module._write_windows_shim(shim_target, shim_cur)
        p_shim = subprocess.run(
            ["cmd", "/c", "call", str(shim_cur / "bin" / "echo_exit.cmd"), "hello world", "two words"],
            capture_output=True, text=True,
        )
        check(p_shim.returncode == 42 and "ARG1=hello world ARG2=two words" in p_shim.stdout,
              f"Windows .cmd shim preserves spaced args and exit code ({p_shim.returncode}: {p_shim.stdout!r} {p_shim.stderr!r})")

    # 5. Broken directory symlink / NTFS junction removes via os.rmdir() first, not unlink().
    broken = tmp / "broken-current"
    try:
        broken.symlink_to(tmp / "nonexistent-target")
        broken_created_as_symlink = True
    except OSError:
        broken_created_as_symlink = False
        dead_target = tmp / "dead-junction-target"
        dead_target.mkdir()
        ok_brk, _ = module._create_windows_link(dead_target, broken)
        dead_target.rmdir()
        check(ok_brk and module._is_windows_reparse(broken), "created broken NTFS junction for removal test")
    rmdir_calls: list[Path] = []
    orig_rmdir = os.rmdir
    orig_unlink = Path.unlink
    unlink_calls: list[Path] = []
    def fake_rmdir_win(p):
        rmdir_calls.append(Path(p))
        if broken_created_as_symlink:
            orig_unlink(Path(p))
        else:
            orig_rmdir(Path(p))
    def fake_unlink_fail(self_p):
        unlink_calls.append(self_p)
        raise PermissionError("WinError 5: unlink on directory reparse point")
    with (
        mock.patch.object(module.os, "rmdir", fake_rmdir_win),
        mock.patch.object(Path, "unlink", fake_unlink_fail),
    ):
        module._remove_existing_current(broken)
    check(rmdir_calls == [broken] and not unlink_calls and not _is_current_link(broken),
          f"_remove_existing_current tries os.rmdir before unlink on broken symlink/junction ({rmdir_calls}, {unlink_calls})")


def _check_setup_venv(tmp: Path) -> None:
    """--setup-venv installs requirements-control.txt with --require-hashes and writes vehicle_sil_tools.pth."""
    from unittest import mock

    spec = importlib.util.spec_from_file_location("get_tools_venv", GET_TOOLS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    tools_dir = tmp / "tools"
    target = tools_dir / LINUX
    py_pkg = target / "python"
    (py_pkg / "dummy_mod").mkdir(parents=True)
    (py_pkg / "dummy_mod" / "__init__.py").write_text("VALUE = 42\n", encoding="utf-8")
    (py_pkg / "requirements-control.txt").write_text("pyyaml==6.0.3 --hash=sha256:abc\n", encoding="utf-8")
    (target / "VERSION").write_text(f"{VERSION}\n", encoding="utf-8")
    current, is_link = module.update_current_pointer(tools_dir, target)
    check(is_link and current == tools_dir / "current", "current link created for --setup-venv test")

    # Missing requirements-control.txt fails cleanly with Failure.
    empty_py = tmp / "empty-python"
    empty_py.mkdir()
    try:
        module.setup_venv(tmp / "venv-missing", empty_py)
        check(False, "missing requirements-control.txt should raise Failure")
    except module.Failure as exc:
        check("requirements-control.txt" in str(exc), f"missing requirements-control.txt error: {exc}")

    # Real venv + .pth verification (skip network pip/uv install by recording the install cmd).
    real_venv = tmp / "real-venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(real_venv)], check=True)
    recorded_uv: list[tuple[list[str], dict[str, str] | None]] = []

    def fake_run_checked_uv(cmd, what, *, env=None):
        recorded_uv.append((list(cmd), dict(env) if env is not None else None))
        if cmd[0] == "/fake/uv":
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.run(cmd, env=env, check=True, capture_output=True, text=True, encoding="utf-8")

    polluted_env = {
        "PYTHONHOME": "/polluted/3.13",
        "__PYVENV_LAUNCHER__": "/polluted/shim",
        "VIRTUAL_ENV": "/polluted/other-venv",
        "UV_PYTHON": "3.12",
        "UV_PYTHON_PREFERENCE": "only-system",
        "UV_NO_MANAGED_PYTHON": "1",
        "PYTHONPATH": "/keep/python",
        "PYTHONUTF8": "1",
    }
    with (
        mock.patch.dict(os.environ, polluted_env, clear=False),
        mock.patch.object(module.shutil, "which", return_value="/fake/uv"),
        mock.patch.object(module, "_run_checked", fake_run_checked_uv),
    ):
        before_env = dict(os.environ)
        module.setup_venv(real_venv, current / "python")
        check(dict(os.environ) == before_env, "setup_venv must not mutate parent os.environ")

    check(any(c[:2] == ["/fake/uv", "venv"] and "--allow-existing" in c for c, _ in recorded_uv),
          f"uv path invokes uv venv --allow-existing ({recorded_uv})")
    check(any(c[:3] == ["/fake/uv", "pip", "install"] and "--require-hashes" in c
              and str(current / "python" / "requirements-control.txt") in c for c, _ in recorded_uv),
          f"uv path invokes uv pip install --require-hashes ({recorded_uv})")
    uv_envs = [e for c, e in recorded_uv if c[0] == "/fake/uv"]
    check(all(e is not None and all(k not in e for k in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV",
                                                         "UV_PYTHON", "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"))
              and e.get("PYTHONPATH") == "/keep/python" and e.get("PYTHONUTF8") == "1"
              for e in uv_envs),
          f"uv setup_venv commands sanitize Python/uv env without removing PYTHONPATH/PYTHONUTF8 ({uv_envs})")
    py_envs = [e for c, e in recorded_uv if c[0] != "/fake/uv"]
    check(all(e is not None and "PYTHONHOME" not in e and "__PYVENV_LAUNCHER__" not in e
              and e.get("PYTHONPATH") == "/keep/python" for e in py_envs),
          f"venv python query sanitizes PYTHONHOME/__PYVENV_LAUNCHER__ ({py_envs})")

    venv_py = module._find_venv_python(real_venv)
    check(venv_py is not None, f"venv python found in {real_venv}")
    sp = Path(subprocess.check_output([str(venv_py), "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
                                      text=True).strip())
    pth = sp / "vehicle_sil_tools.pth"
    check(pth.is_file() and pth.read_text(encoding="utf-8").strip() == os.path.abspath(current / "python"),
          f".pth points to tools/current/python ({pth.read_text(encoding='utf-8') if pth.is_file() else 'missing'})")
    imported = subprocess.check_output([str(venv_py), "-P", "-c", "import dummy_mod; print(dummy_mod.VALUE)"], text=True)
    check(imported.strip() == "42", f"venv imports module through vehicle_sil_tools.pth ({imported!r})")

    # Verify _find_venv_python supports both Windows CPython (Scripts/python.exe) and MSYS2 (bin/python.exe) layouts.
    for layout_rel in ("Scripts/python.exe", "bin/python.exe", "bin/python"):
        layout_venv = tmp / f"layout-{layout_rel.replace('/', '-')}"
        py_stub = layout_venv / layout_rel
        py_stub.parent.mkdir(parents=True)
        py_stub.write_bytes(b"")
        check(module._find_venv_python(layout_venv) == py_stub,
              f"_find_venv_python detects {layout_rel}")

    # Fallback path without uv (fresh python -m venv + pip --require-hashes + sanitized env + Python 3.9 write_text).
    fresh_venv = tmp / "fresh-no-uv-venv"
    recorded_pip: list[tuple[list[str], dict[str, str] | None]] = []

    def fake_run_checked_pip(cmd, what, *, env=None):
        recorded_pip.append((list(cmd), dict(env) if env is not None else None))
        if "-m" in cmd and "venv" in cmd:
            return subprocess.run(
                [sys.executable, "-m", "venv", "--without-pip", str(fresh_venv)],
                env=env,
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
        if "-m" in cmd and "pip" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.run(cmd, env=env, check=True, capture_output=True, text=True, encoding="utf-8")

    orig_write_text_venv = Path.write_text
    def py39_write_text_venv(self_path, data, encoding=None, errors=None):
        return orig_write_text_venv(self_path, data, encoding=encoding, errors=errors)

    with (
        mock.patch.dict(os.environ, polluted_env, clear=False),
        mock.patch.object(module.shutil, "which", return_value=None),
        mock.patch.object(module, "_run_checked", fake_run_checked_pip),
        mock.patch.object(Path, "write_text", py39_write_text_venv),
    ):
        before_pip_env = dict(os.environ)
        module.setup_venv(fresh_venv, current / "python")
        check(dict(os.environ) == before_pip_env, "no-uv setup_venv must not mutate parent os.environ")
    venv_create_calls = [(c, e) for c, e in recorded_pip if "-m" in c and "venv" in c]
    check(len(venv_create_calls) == 1, f"no-uv fallback invokes python -m venv for fresh venv ({recorded_pip})")
    check(any("-m" in c and "pip" in c and "--require-hashes" in c for c, _ in recorded_pip),
          f"no-uv fallback invokes pip install --require-hashes ({recorded_pip})")
    check(all(e is not None and "PYTHONHOME" not in e and "__PYVENV_LAUNCHER__" not in e
              and e.get("PYTHONPATH") == "/keep/python" and e.get("PYTHONUTF8") == "1"
              for _, e in recorded_pip),
          f"no-uv fallback sanitizes PYTHONHOME/__PYVENV_LAUNCHER__ on python -m venv, pip, and sysconfig ({recorded_pip})")

    # Empty/whitespace --setup-venv is rejected with Usage exit code 2.
    for empty_arg in ("", "   "):
        p_empty = get_tools(GET_TOOLS, "--setup-venv", empty_arg)
        check(p_empty.returncode == 2, f"--setup-venv {empty_arg!r} exits 2 ({p_empty.returncode}: {p_empty.stderr})")

    # Default --setup-venv DIR resolves to HERE/.venv (beside get_tools.py), not caller cwd.
    proj_b = tmp / "proj-b"
    other_cwd = tmp / "other-cwd"
    proj_b.mkdir()
    other_cwd.mkdir()
    script_b = proj_b / "get_tools.py"
    shutil.copy2(GET_TOOLS, script_b)
    archive_b = tar_archive(tmp / f"b-{LINUX}.tar.gz", LINUX)
    # Put requirements-control.txt inside archive_b's python/ and pre-populate tools.
    p_unpack_b = subprocess.run(
        [sys.executable, "-I", str(script_b), "--platform", "linux-x86_64", "--archive", str(archive_b),
         "--sha256", sha256(archive_b)],
        cwd=other_cwd, capture_output=True, text=True, encoding="utf-8",
    )
    check(p_unpack_b.returncode == 0 and _is_current_link(proj_b / "tools" / "current") and not (other_cwd / "tools").exists(),
          f"default --dir places tools under script dir when cwd != script dir ({p_unpack_b.stderr})")
    spec_b = importlib.util.spec_from_file_location("get_tools_b", script_b)
    mod_b = importlib.util.module_from_spec(spec_b)
    spec_b.loader.exec_module(mod_b)
    seen_venv_dirs: list[Path] = []
    with (
        mock.patch.object(mod_b, "setup_venv", lambda vdir, pdir: seen_venv_dirs.append(vdir)),
        mock.patch.object(mod_b, "this_platform", return_value="linux-x86_64"),
    ):
        rc_b = mod_b.main(["--setup-venv"])
    check(rc_b == 0 and seen_venv_dirs == [proj_b.resolve() / ".venv"],
          f"--setup-venv default resolves to script_dir/.venv, not cwd/.venv ({seen_venv_dirs})")


def _check_direct_extract_setup_venv(tmp: Path) -> None:
    """--setup-venv detects valid direct extractions in tools/ and tools/current/ without downloading."""
    from unittest import mock

    mod = _load_get_tools_module(GET_TOOLS)

    def _make_tools(base: Path, *, version: str | None = VERSION, launcher: str | None = "vehicle_sil_launch",
                    with_reqs: bool = True, reqs_is_dir: bool = False, with_schema: bool = False,
                    shim_marker: bool = False) -> Path:
        base.mkdir(parents=True, exist_ok=True)
        if version is not None:
            (base / "VERSION").write_text(f"{version}\n", encoding="utf-8")
        if launcher is not None:
            lp = base / "bin" / launcher
            lp.parent.mkdir(parents=True, exist_ok=True)
            lp.write_bytes(b"#!/bin/sh\n")
        if with_reqs:
            rp = base / "python" / "requirements-control.txt"
            if reqs_is_dir:
                rp.mkdir(parents=True, exist_ok=True)
            else:
                rp.parent.mkdir(parents=True, exist_ok=True)
                rp.write_text("pyyaml==6.0.3 --hash=sha256:abc\n", encoding="utf-8")
        if with_schema:
            sp = base / "schema" / "simulation.schema.json"
            sp.parent.mkdir(parents=True, exist_ok=True)
            sp.write_text('{"title": "direct"}\n', encoding="utf-8")
        if shim_marker:
            (base / mod._SHIM_MARKER).write_text("legacy\n", encoding="utf-8")
        return base

    def _run_direct(tools_dir: Path, venv_dir: Path, *, plat: str = "linux-x86_64",
                    schema_dir: Path | None = None, extra_args: tuple[str, ...] = ()):
        seen_calls: list[tuple[Path, Path]] = []
        out, err = io.StringIO(), io.StringIO()
        argv = ["--platform", plat, "--dir", str(tools_dir), "--setup-venv", str(venv_dir), *extra_args]
        if schema_dir is not None:
            argv.extend(["--schema-dir", str(schema_dir)])
        with (
            mock.patch.object(mod, "download", side_effect=AssertionError("unexpected download")),
            mock.patch.object(mod, "setup_venv", lambda vdir, pdir: seen_calls.append((vdir, pdir))),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            rc = mod.main(argv)
        return rc, out.getvalue(), err.getvalue(), seen_calls

    # 1. Valid direct extraction in tools/ (no versioned subdir, no download, no current link created).
    tools_flat = _make_tools(tmp / "flat-tools", with_schema=True)
    schema_flat = tmp / "flat-schema"
    rc, out, err, calls = _run_direct(tools_flat, tmp / "flat-venv", schema_dir=schema_flat)
    check(rc == 0 and calls == [(tmp / "flat-venv", tools_flat / "python")],
          f"direct extract in tools/ runs setup_venv without download ({rc}: {calls}, {err})")
    check(not (tools_flat / "current").exists() and not (tools_flat / "current").is_symlink(),
          "direct extract in tools/ does not create tools/current")
    check((schema_flat / "simulation.schema.json").is_file() and "already there" in out and "current ->" not in out,
          f"direct extract in tools/ copies schema and reports cleanly ({out})")

    # 2. Valid direct extraction in tools/current/ (regular dir preserved, not turned into a symlink).
    tools_cur = tmp / "cur-tools"
    cur_dir = _make_tools(tools_cur / "current")
    rc, out, err, calls = _run_direct(tools_cur, tmp / "cur-venv")
    check(rc == 0 and calls == [(tmp / "cur-venv", cur_dir / "python")],
          f"direct extract in tools/current/ runs setup_venv without download ({rc}: {calls}, {err})")
    check(cur_dir.is_dir() and not cur_dir.is_symlink() and "current ->" not in out,
          f"direct extract in tools/current/ preserves regular directory ({out})")

    # 3. Symlink safety: tools/current -> external dir preserved; tools/current -> tools/ avoids self-loop path.
    if sys.platform != "win32":
        ext_target = _make_tools(tmp / "ext-tools")
        tools_sym = tmp / "sym-tools"
        tools_sym.mkdir()
        (tools_sym / "current").symlink_to(ext_target)
        rc, _, err, calls = _run_direct(tools_sym, tmp / "sym-venv")
        check(rc == 0 and calls == [(tmp / "sym-venv", tools_sym / "current" / "python")]
              and (tools_sym / "current").is_symlink()
              and os.readlink(tools_sym / "current") == str(ext_target),
              f"external symlink tools/current preserved ({rc}: {calls}, {err})")

        tools_self = _make_tools(tmp / "self-tools")
        (tools_self / "current").symlink_to(".")
        rc, _, err, calls = _run_direct(tools_self, tmp / "self-venv")
        check(rc == 0 and calls == [(tmp / "self-venv", tools_self / "python")]
              and (tools_self / "current").is_symlink()
              and os.readlink(tools_self / "current") == ".",
              f"self-loop tools/current -> . resolves cleanly to tools/ ({rc}: {calls}, {err})")

    # 4. Windows layout: requires vehicle_sil_launch.exe, rejects extensionless launcher.
    tools_win_ok = _make_tools(tmp / "win-ok", launcher="vehicle_sil_launch.exe")
    rc, _, err, calls = _run_direct(tools_win_ok, tmp / "win-venv", plat="windows-x86_64")
    check(rc == 0 and calls == [(tmp / "win-venv", tools_win_ok / "python")],
          f"Windows direct extract with vehicle_sil_launch.exe accepted ({rc}: {calls}, {err})")

    # Also verify report() for a direct Windows extract under mocked os.name == "nt" (no current -> line).
    win_direct_path = PureWindowsPath("D:\\tools")
    win_direct_bin = str(win_direct_path / "bin")
    win_direct_py = str(win_direct_path / "python")
    win_rep_out = io.StringIO()
    with (
        mock.patch.object(mod.os, "name", "nt"),
        mock.patch.dict(mod.os.environ, {k: v for k, v in os.environ.items() if k != "MSYSTEM"}, clear=True),
        contextlib.redirect_stdout(win_rep_out),
    ):
        mod.report(win_direct_path, "windows-x86_64", "already there")
    win_rep_text = win_rep_out.getvalue()
    check(win_direct_bin in win_rep_text and win_direct_py in win_rep_text and "current ->" not in win_rep_text,
          f"Windows direct extract report under os.name=nt ({win_rep_text})")

    tools_win_bad = _make_tools(tmp / "win-bad", launcher="vehicle_sil_launch")
    rc, _, err, calls = _run_direct(tools_win_bad, tmp / "win-bad-venv", plat="windows-x86_64")
    check(rc == 2 and not calls and "vehicle_sil_launch.exe" in err,
          f"Windows direct extract missing .exe rejected ({rc}: {calls}, {err})")

    # 5. Reject version-mismatched, corrupted, and incomplete directories (no silent reuse, no download).
    bad_cases = [
        ("mismatched VERSION in tools/current", tmp / "bad-ver-cur", "current",
         dict(version="9.9.9"), "VERSION"),
        ("mismatched VERSION in tools/", tmp / "bad-ver-flat", "",
         dict(version=f"{VERSION}-rc.3"), "VERSION"),
        ("empty VERSION", tmp / "bad-ver-empty", "",
         dict(version="   "), "VERSION"),
        ("missing requirements-control.txt", tmp / "bad-no-reqs", "",
         dict(with_reqs=False), "requirements-control.txt"),
        ("missing launcher binary", tmp / "bad-no-bin", "",
         dict(launcher=None), "vehicle_sil_launch"),
        ("requirements-control.txt is a directory", tmp / "bad-reqs-dir", "",
         dict(reqs_is_dir=True), "requirements-control.txt"),
        ("managed shim without python dir", tmp / "bad-shim", "current",
         dict(with_reqs=False, shim_marker=True), "requirements-control.txt"),
    ]
    for label, root, sub, kwargs, want_err in bad_cases:
        _make_tools(root / sub if sub else root, **kwargs)
        rc, _, err, calls = _run_direct(root, tmp / f"v-{root.name}")
        check(rc == 2 and not calls and "ignoring" in err and want_err in err,
              f"direct extract rejects {label} ({rc}: {calls}, {err})")

    # Non-UTF-8 VERSION file must fail cleanly without Traceback.
    tools_bin_ver = _make_tools(tmp / "bad-bin-ver", version=None)
    (tools_bin_ver / "VERSION").write_bytes(b"\xff\xfe\x00\x01")
    rc, _, err, calls = _run_direct(tools_bin_ver, tmp / "v-bin-ver")
    check(rc == 2 and not calls and "Traceback" not in err,
          f"non-UTF-8 VERSION rejected cleanly ({rc}: {calls}, {err})")

    # 6. Explicit --archive is NOT bypassed when a valid direct extraction exists.
    tools_arch = _make_tools(tmp / "arch-tools")
    fake_archive = tar_archive(tmp / f"direct-{LINUX}.tar.gz", LINUX)
    rc, _, err, calls = _run_direct(
        tools_arch, tmp / "v-arch",
        extra_args=("--archive", str(fake_archive), "--sha256", "0" * 64),
    )
    check(rc == 1 and not calls and "SHA-256" in err,
          f"--archive SHA-256 check is not bypassed by direct extract ({rc}: {calls}, {err})")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        for test in (_check_fetch, _check_path_lines, _check_broken, _check_unsafe, _check_template_archive,
                     _check_schemas, _check_prerelease, _check_windows_current_fallback,
                     _check_setup_venv, _check_direct_extract_setup_venv):
            d = Path(tmp) / test.__name__
            d.mkdir()
            test(d)
    _check_not_published()
    _check_version()
    _check_timeline_page()
    _check_changelog()
    _check_prerelease_flag()
    print(f"{'FAILED' if failures else 'passed'}: {len(failures)} failures")
    return 1 if failures else 0


class GetToolsTests(unittest.TestCase):
    def test_get_tools(self) -> None:
        failures.clear()
        rc = main()
        self.assertEqual(rc, 0, "\n".join(failures))


if __name__ == "__main__":
    sys.exit(main())
