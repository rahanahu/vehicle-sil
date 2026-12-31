# SPDX-License-Identifier: MIT
"""Tests of scripts/package.py archive layout, control-only requirements, and wrappers."""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
PACKAGE = ROOT / "scripts" / "package.py"
if str(PACKAGE.parent) not in sys.path:
    sys.path.insert(0, str(PACKAGE.parent))

from _package import common as pkg_common  # noqa: E402
from _package import deps as pkg_deps  # noqa: E402
from _package import templates as pkg_templates  # noqa: E402
from _package import tools as pkg_tools  # noqa: E402
from _package import verify as pkg_verify  # noqa: E402
from _package import version as pkg_version  # noqa: E402


def _build_prebuilt_tools(base_dir: Path, log_dir: Path, *, windows: bool) -> tuple[Path, Path, list[list[str]]]:
    version = pkg_version.project_version()
    suffix = "win" if windows else "linux"
    exe = ".exe" if windows else ""
    platform = "windows-x86_64" if windows else "linux-x86_64"
    build = base_dir / f"build-pkg-{suffix}"
    prebuilt = base_dir / f"prebuilt-{suffix}"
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

    web_parent = base_dir / f"web-dist-{suffix}"
    web = web_parent / "browser"
    web.mkdir(parents=True)
    (web / "index.html").write_text("<app-root></app-root>\n", encoding="utf-8")
    (web_parent / "3rdpartylicenses.txt").write_text("MIT\n", encoding="utf-8")

    client_dir = base_dir / f"client-{suffix}"
    (client_dir / "chunks").mkdir(parents=True)
    client = client_dir / "vehicle-sil-gui-client.mjs"
    for name in pkg_common.CLIENT_BUNDLES:
        (client_dir / name).write_text(f"// {name}\n", encoding="utf-8")
    chunk_rel = "chunks/chunk-AbCd1234.mjs"
    (client_dir / chunk_rel).write_text("export const shared = 1;\n", encoding="utf-8")
    (client_dir / pkg_common.CLIENT_MANIFEST).write_text(
        f'{{"chunks": ["{chunk_rel}"]}}\n', encoding="utf-8"
    )
    client_pkg = client_dir / f"vehicle-sil-gui-client-{version}.tgz"
    client_pkg.write_bytes(b"tgz")

    timeline_dir = base_dir / f"timeline-{suffix}"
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
                stdout = "grpcio==1.85.1 \\\n    --hash=sha256:aaa\nprotobuf==7.36.2 \\\n    --hash=sha256:bbb\npyyaml==6.0.3 \\\n    --hash=sha256:eee\n"
            elif "--package" in cmd and "vehicle-sil-gui" in cmd:
                stdout = (
                    "aiohttp==3.14.5 \\\n    --hash=sha256:ccc\n"
                    "grpcio==1.85.1 \\\n    --hash=sha256:aaa\n"
                    "protobuf==7.36.2 \\\n    --hash=sha256:bbb\n"
                    "pydantic==2.14.4 \\\n    --hash=sha256:fff\n"
                    "pyyaml==6.0.3 \\\n    --hash=sha256:eee\n"
                )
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
                (gen_dir / "control_pb2_grpc.py").write_text("# grpc stub\n", encoding="utf-8")
        elif prog == f"vehicle_sil_launch{exe}" and "version" in cmd:
            stdout = f'{{"vehicle_sil": "{version}", "features": ["control-server"]}}\n'
        elif prog == f"vehicle_sil_can_bus_simulator{exe}" and "--version" in cmd:
            stdout = f"vehicle-sil CAN bus simulator {version} (SIL Kit 4.0.57)\n"
        elif prog == "readelf":
            stdout = " 0x0000000000000001 (NEEDED) Shared library: [libc.so.6]\n"
        elif prog == "objdump":
            stdout = "        DLL Name: api-ms-win-crt-runtime-l1-1-0.dll\n" if windows else "0000000000000000 DF *UND* 0000000000000000 GLIBC_2.34 main\n"
        else:
            raise AssertionError(f"unexpected command in stubbed Step.run: {cmd}")
        return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

    dist_dir = base_dir / f"dist-{suffix}"
    args = argparse.Namespace(
        build_dir=str(build), no_build=False, build_only=None, prebuilt=str(prebuilt),
        web=str(web), client=str(client), client_package=str(client_pkg), timeline=str(timeline),
        out=str(dist_dir), jobs=1, cmake_arg=None, allow_missing_licenses=False, shared_runtime=False,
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
        mock.patch.object(pkg_common, "LOG_DIR", log_dir),
        mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
        mock.patch.object(pkg_verify, "check_bridge_alone", lambda s, b, v: "eth ok"),
        mock.patch.object(pkg_verify, "check_socketcan_bridge_alone", lambda s, b, v: "can ok"),
        mock.patch.object(pkg_deps, "stage_licenses", lambda *a, **kw: None),
        mock.patch.object(pkg_common.Step, "run", fake_run),
        contextlib.redirect_stdout(stdout),
    ):
        top, _ = pkg_common.names(version)
        rc = pkg_tools.tools_command(args)

    assert rc == 0, stdout.getvalue()
    return build / "stage" / top, dist_dir, recorded


class ControlOnlyRequirementsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._cls_tmp = tempfile.TemporaryDirectory()
        cls.cls_dir = Path(cls._cls_tmp.name)
        cls.cls_log_dir = cls.cls_dir / "logs"
        orig_write_text = Path.write_text

        def windows_newline_write_text(self_path: Path, data: str, encoding=None, errors=None, newline=None) -> int:
            if newline is None:
                return orig_write_text(self_path, data.replace("\n", "\r\n"), encoding=encoding, errors=errors, newline="")
            return orig_write_text(self_path, data, encoding=encoding, errors=errors, newline=newline)

        # Build one Linux and one Windows staged archive once and reuse across all read-only archive checks.
        cls.linux_stage, cls.linux_dist, cls.linux_recorded = _build_prebuilt_tools(cls.cls_dir, cls.cls_log_dir, windows=False)
        with mock.patch.object(Path, "write_text", windows_newline_write_text):
            cls.win_stage, cls.win_dist, cls.win_recorded = _build_prebuilt_tools(cls.cls_dir, cls.cls_log_dir, windows=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._cls_tmp.cleanup()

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

    def test_python_pyproject_and_verify_python_lower_bounds(self) -> None:
        data = tomllib.loads((ROOT / "python" / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(data["project"]["dependencies"], [])
        grpc_extra = data["project"]["optional-dependencies"]["grpc"]
        self.assertTrue(any(dep.startswith("grpcio>=") for dep in grpc_extra) and any(dep.startswith("protobuf>=") for dep in grpc_extra))

        gui_data = tomllib.loads((ROOT / "gui" / "server" / "pyproject.toml").read_text(encoding="utf-8"))
        gui_deps = gui_data["project"]["dependencies"]
        self.assertTrue(any(dep.startswith("grpcio>=") for dep in gui_deps), gui_deps)
        self.assertTrue(any(dep.startswith("protobuf>=") for dep in gui_deps), gui_deps)
        self.assertNotIn("optional-dependencies", gui_data["project"])

        root_data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        gui_group = root_data["dependency-groups"]["gui"]
        self.assertIn("vehicle-sil-gui", gui_group)
        self.assertFalse(any("[variables]" in dep for dep in gui_group), gui_group)
        self.assertTrue(any(dep.startswith("grpcio-tools>=") for dep in gui_group), gui_group)

        vp = self._load_verify_python_module()
        bounds = vp.lower_bounds()
        self.assertIn("grpcio", bounds)
        self.assertIn("protobuf", bounds)

        fake_root = self.dir / "repo"
        (fake_root / "python").mkdir(parents=True)
        (fake_root / "pyproject.toml").write_text('[dependency-groups]\ncontrol = ["grpcio>=1.85.0", "protobuf>=7.35.1"]\n', encoding="utf-8")
        (fake_root / "python" / "pyproject.toml").write_text(
            '[project]\nname = "vehicle-sil-control"\ndependencies = []\n[project.optional-dependencies]\ngrpc = ["grpcio>=1.84.0", "protobuf>=7.35.1"]\n',
            encoding="utf-8",
        )
        with mock.patch.object(vp, "ROOT", fake_root), self.assertRaises(ValueError) as ctx:
            vp.lower_bounds()
        self.assertIn("conflicting lower bounds for grpcio", str(ctx.exception))

        (fake_root / "python" / "pyproject.toml").write_text(
            '[project]\nname = "vehicle-sil-control"\ndependencies = []\n[project.optional-dependencies]\ngrpc = ["grpcio>=1.85.0", "protobuf>=7.35.1", "extra-only>=2.0.0"]\n',
            encoding="utf-8",
        )
        with mock.patch.object(vp, "ROOT", fake_root):
            self.assertEqual(vp.lower_bounds()["extra-only"], "2.0.0")

    def test_linux_and_windows_archive_layout_skills_schemas_and_readmes(self) -> None:
        version = pkg_version.project_version()
        stage, recorded = self.linux_stage, self.linux_recorded

        # GUI requirements export omits removed --extra variables, includes grpcio+protobuf, and excludes grpcio-tools.
        gui_exports = [c for c in recorded if Path(c[0]).name == "uv" and "export" in c and "vehicle-sil-gui" in c]
        self.assertEqual(len(gui_exports), 1, gui_exports)
        self.assertNotIn("--extra", gui_exports[0])
        self.assertNotIn("variables", gui_exports[0])
        gui_reqs = (stage / "python" / "requirements.txt").read_text(encoding="utf-8")
        self.assertTrue(all(x in gui_reqs for x in ("aiohttp==3.14.5", "grpcio==1.85.1", "protobuf==7.36.2")))
        self.assertNotIn("grpcio-tools", gui_reqs)

        # Control requirements exclude GUI-only aiohttp, include pyyaml + grpc extras.
        self.assertTrue(any(Path(c[0]).name == "uv" and "export" in c and "vehicle-sil-control" in c and "grpc" in c and "yaml" in c for c in recorded))
        ctl_reqs = (stage / "python" / "requirements-control.txt").read_text(encoding="utf-8")
        self.assertTrue(all(x in ctl_reqs for x in ("grpcio==1.85.1", "protobuf==7.36.2", "pyyaml==6.0.3")) and "aiohttp" not in ctl_reqs)

        # Linux & Windows READMEs render OS-appropriate python commands and link rewrites.
        readme = (stage / "README.md").read_text(encoding="utf-8")
        self.assertIn("requirements-control.txt", readme)
        self.assertIn("PYTHONPATH=<tools>/python python3 -S your_launcher_script.py", readme)
        self.assertNotIn('set "PYTHONPATH=', readme)
        self.assertIn("migrate-check", readme)

        win_readme = (self.win_stage / "README.md").read_text(encoding="utf-8")
        self.assertIn('set "PYTHONPATH=<tools>\\python"', win_readme)
        self.assertIn("python -S your_launcher_script.py", win_readme)
        self.assertNotIn("python3 -S", win_readme)

        # Schemas, headers, protocol specs, client bundles, timeline bundle, and rewritten starter/client README links.
        self.assertEqual(set(pkg_common.TEMPLATE_SCHEMAS), {Path(rel).name for rel in pkg_common.ARCHIVE_SCHEMAS})
        derived_schema_src = (ROOT / "schema" / "derived.schema.json").read_bytes()
        derived_header_rel = "include/vehicle_sil/scenario/derived_plugin_v1.h"
        derived_header_src = (ROOT / "libs" / "scenario" / "include" / "vehicle_sil" / "scenario" / "derived_plugin_v1.h").read_bytes()
        self.assertIn("schema/derived.schema.json", pkg_common.ARCHIVE_SCHEMAS)
        self.assertIn("derived.schema.json", pkg_common.TEMPLATE_SCHEMAS)
        self.assertEqual(getattr(pkg_common, "ARCHIVE_HEADERS", {}).get(derived_header_rel), ROOT / "libs" / "scenario" / "include" / "vehicle_sil" / "scenario" / "derived_plugin_v1.h")
        for stg in (stage, self.win_stage):
            staged_schema = stg / "schema" / "derived.schema.json"
            staged_header = stg / derived_header_rel
            self.assertTrue(staged_schema.is_file() and not staged_schema.is_symlink(), staged_schema)
            self.assertEqual(staged_schema.read_bytes(), derived_schema_src)
            self.assertTrue(staged_header.is_file() and not staged_header.is_symlink(), staged_header)
            self.assertEqual(staged_header.read_bytes(), derived_header_src)
            stg_readme = (stg / "README.md").read_text(encoding="utf-8")
            self.assertIn(derived_header_rel, stg_readme)
            self.assertIn("derived.schema.json", stg_readme)
        for rel in pkg_common.PROTOCOL_SPECS:
            self.assertTrue((stage / "protocol" / rel).is_file(), rel)
        for rel in (*pkg_common.CLIENT_BUNDLES, pkg_common.CLIENT_MANIFEST, "chunks/chunk-AbCd1234.mjs"):
            self.assertEqual(
                (stage / "python" / "vehicle_sil_gui" / "client" / rel).read_bytes(),
                (stage / "client" / rel).read_bytes(),
                rel,
            )
        self.assertEqual((stage / "client" / "vehicle-sil-timeline.js").read_text(encoding="utf-8"), "// fake timeline bundle\n")

        blob_prefix = f"https://github.com/rahanahu/vehicle-sil/blob/v{version}/"
        for rel_path in ("gui_starter/README.md", "gui_starter/README.ja.md", "client/README.md", "client/README.ja.md"):
            text = (stage / rel_path).read_text(encoding="utf-8")
            self.assertNotIn("](../", text, rel_path)
            self.assertIn(blob_prefix, text, rel_path)

        bad_dir = self.dir / "bad-readme"
        bad_dir.mkdir()
        (bad_dir / "README.md").write_text("[outside](../../../outside.md)\n", encoding="utf-8")
        with self.assertRaises(pkg_common.StepFailed):
            pkg_tools._rewrite_packaged_readmes(bad_dir, "gui/client", version)

        # User skills only (no developer skills, no symlinks) in both tar.gz and zip archives, plus native C ABI placement.
        top_lin = f"vehicle-sil-tools-{version}-linux-x86_64"
        with tarfile.open(self.linux_dist / f"{top_lin}.tar.gz", "r:gz") as tf:
            members = tf.getmembers()
            lin_names = {m.name for m in members}
            self.assertEqual([m.name for m in members if m.issym() or m.islnk()], [])
        self.assertIn(f"{top_lin}/bin/vehicle_sil_can_bus_simulator", lin_names)
        self.assertIn(f"{top_lin}/python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2.py", lin_names)
        self.assertIn(f"{top_lin}/python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2_grpc.py", lin_names)
        self.assertIn(f"{top_lin}/python/vehicle_sil_control/_native/libvehicle_sil_can_log_c.so", lin_names)
        self.assertNotIn(f"{top_lin}/bin/libvehicle_sil_can_log_c.so", lin_names)
        self.assertIn(f"{top_lin}/schema/derived.schema.json", lin_names)
        self.assertIn(f"{top_lin}/{derived_header_rel}", lin_names)

        top_win = f"vehicle-sil-tools-{version}-windows-x86_64"
        with zipfile.ZipFile(self.win_dist / f"{top_win}.zip") as zf:
            win_names = set(zf.namelist())
            self.assertEqual([i.filename for i in zf.infolist() if (i.external_attr >> 16) & 0o170000 == 0o120000], [])
        self.assertIn(f"{top_win}/bin/vehicle_sil_can_bus_simulator.exe", win_names)
        self.assertIn(f"{top_win}/python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2.py", win_names)
        self.assertIn(f"{top_win}/python/vehicle_sil_control/_generated/vehicle_sil/control/v1/control_pb2_grpc.py", win_names)
        self.assertIn(f"{top_win}/python/vehicle_sil_control/_native/vehicle_sil_can_log_c.dll", win_names)
        self.assertNotIn(f"{top_win}/bin/vehicle_sil_can_log_c.dll", win_names)
        self.assertIn(f"{top_win}/schema/derived.schema.json", win_names)
        self.assertIn(f"{top_win}/{derived_header_rel}", win_names)
        win_sha_raw = (self.win_dist / f"{top_win}.zip.sha256").read_bytes()
        self.assertTrue(b"\r" not in win_sha_raw and win_sha_raw.endswith(b"\n"))

        self.assertIn("vehicle-sil-gui", pkg_common.USER_SKILLS)
        self.assertEqual(len(pkg_common.USER_SKILLS), 5)
        for names, top in ((lin_names, top_lin), (win_names, top_win)):
            for skill in pkg_common.USER_SKILLS:
                self.assertIn(f"{top}/skills/{skill}/SKILL.md", names)
            for forbidden in ("agent-prompt-design", "run-challenge"):
                self.assertFalse(any(f"/skills/{forbidden}" in n for n in names))

        staged_tpl = self.dir / "copied-template"
        pkg_tools.copy_template(staged_tpl)
        self.assertEqual({p.name for p in (staged_tpl / "schema").iterdir()}, set(pkg_common.TEMPLATE_SCHEMAS))
        self.assertEqual((staged_tpl / "schema" / "derived.schema.json").read_bytes(), derived_schema_src)
        self.assertFalse((staged_tpl / "include").exists())
        self.assertFalse(any(p.name == "derived_plugin_v1.h" for p in staged_tpl.rglob("*")))

    def test_missing_prebuilt_artifacts_raise_usage(self) -> None:
        version = pkg_version.project_version()
        prebuilt = self.dir / "prebuilt-missing"
        (prebuilt / "bin").mkdir(parents=True)
        for name in ("vehicle_sil_launch", "vehicle_sil_ethernet_bridge", "vehicle_sil_socketcan_bridge"):
            (prebuilt / "bin" / name).write_bytes(b"ELF")
        (prebuilt / "native").mkdir(parents=True)
        (prebuilt / "native" / "libvehicle_sil_can_log_c.so").write_bytes(b"ELF")
        (prebuilt / "compiler.txt").write_text("GNU\n", encoding="ascii")
        for rel in pkg_deps.GRPC_LICENSES:
            p = prebuilt / "licenses" / "grpc" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("MIT\n", encoding="utf-8")

        web_parent = self.dir / "web-missing"
        web = web_parent / "browser"
        web.mkdir(parents=True)
        (web / "index.html").write_text("<app-root></app-root>\n", encoding="utf-8")
        (web_parent / "3rdpartylicenses.txt").write_text("MIT\n", encoding="utf-8")
        client_dir = self.dir / "client-missing"
        (client_dir / "chunks").mkdir(parents=True)
        client = client_dir / "vehicle-sil-gui-client.mjs"
        for name in pkg_common.CLIENT_BUNDLES:
            (client_dir / name).write_text("export {};\n", encoding="utf-8")
        chunk_rel = "chunks/chunk-AbCd1234.mjs"
        (client_dir / chunk_rel).write_text("export const shared = 1;\n", encoding="utf-8")
        (client_dir / pkg_common.CLIENT_MANIFEST).write_text(
            f'{{"chunks": ["{chunk_rel}"]}}\n', encoding="utf-8"
        )
        client_pkg = client_dir / f"vehicle-sil-gui-client-{version}.tgz"
        client_pkg.write_bytes(b"tgz")
        timeline = client_dir / "vehicle-sil-timeline.js"
        timeline.write_text("// tl\n", encoding="utf-8")

        args = argparse.Namespace(
            build_dir=str(self.dir / "build-missing"), no_build=False, build_only=None, prebuilt=str(prebuilt),
            web=str(web), client=str(client), client_package=str(client_pkg), timeline=str(timeline),
            out=str(self.dir / "dist-missing"), jobs=1, cmake_arg=None, allow_missing_licenses=False,
            shared_runtime=False, tag="test-missing",
        )
        patches = (
            mock.patch.object(pkg_common, "WINDOWS", False),
            mock.patch.object(pkg_common, "PLATFORM", "linux-x86_64"),
            mock.patch.object(pkg_common, "EXE", ""),
            mock.patch.object(pkg_common, "LAUNCHER", "vehicle_sil_launch"),
            mock.patch.object(pkg_common, "CAN_BUS_SIMULATOR", "vehicle_sil_can_bus_simulator"),
            mock.patch.object(pkg_common, "ETHERNET_BRIDGE", "vehicle_sil_ethernet_bridge"),
            mock.patch.object(pkg_common, "need", lambda tool, why: f"/usr/bin/{tool}"),
        )
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            with self.assertRaises(pkg_common.Usage) as ctx_sim:
                pkg_tools.tools_command(args)
            self.assertIn("vehicle_sil_can_bus_simulator", str(ctx_sim.exception))

            (prebuilt / "bin" / "vehicle_sil_can_bus_simulator").write_bytes(b"ELF")
            (client_dir / "panel.d.ts").unlink()
            with self.assertRaises(pkg_common.Usage) as ctx_bundle:
                pkg_tools.tools_command(args)
            self.assertIn("panel.d.ts", str(ctx_bundle.exception))

            (client_dir / "panel.d.ts").write_text("export {};\n", encoding="utf-8")
            (client_dir / chunk_rel).unlink()
            with self.assertRaises(pkg_common.Usage) as ctx_chunk:
                pkg_tools.tools_command(args)
            self.assertIn(chunk_rel, str(ctx_chunk.exception))
            (client_dir / chunk_rel).write_text("export const shared = 1;\n", encoding="utf-8")

            (prebuilt / "native" / "libvehicle_sil_can_log_c.so").unlink()
            with self.assertRaises(pkg_common.Usage) as ctx_native:
                pkg_tools.tools_command(args)
            self.assertIn("libvehicle_sil_can_log_c.so", str(ctx_native.exception))

    def test_wrappers_utf8_crlf_subcommand_parity_and_routing(self) -> None:
        # Template parity between POSIX and Windows CMD wrappers.
        for tmpl in (pkg_templates.SH_WRAPPER, pkg_templates.CMD_WRAPPER, pkg_templates.CONTROL_SH_WRAPPER, pkg_templates.CONTROL_CMD_WRAPPER):
            self.assertTrue(tmpl.isascii())
        cmd_lines = pkg_templates.CMD_WRAPPER.splitlines()
        self.assertEqual(cmd_lines[cmd_lines.index("setlocal") + 1], 'set "ERRORLEVEL="')
        self.assertIn(b'set "ERRORLEVEL="\r\n', (self.win_stage / "bin" / "vehicle-sil-gui.cmd").read_bytes())
        self.assertIn(b"-S -P -m vehicle_sil_control %*\r\n", (self.win_stage / "bin" / "vehicle-sil-control.cmd").read_bytes())

        self.assertNotIn("can-log", pkg_templates.CONTROL_SH_WRAPPER)
        self.assertNotIn("can-log", pkg_templates.CONTROL_CMD_WRAPPER)
        sh_stdlib = {t.strip('"') for t in re.search(r'case "\$subcmd" in\s+([^\n)]+)\)\s+use_stdlib=1', pkg_templates.CONTROL_SH_WRAPPER).group(1).split("|")}
        cmd_stdlib = set(re.findall(r'if "%VSIL_SUBCMD%"=="([^"]+)" set "VSIL_STDLIB=1"', pkg_templates.CONTROL_CMD_WRAPPER))
        if 'not defined VSIL_SUBCMD set "VSIL_STDLIB=1"' in pkg_templates.CONTROL_CMD_WRAPPER:
            cmd_stdlib.add("")
        self.assertEqual(sh_stdlib, {"", "timeline", "-h", "--help", "--version"})
        self.assertEqual(cmd_stdlib, sh_stdlib)
        sh_grpc = set(re.search(r'case "\$subcmd" in\s+([^\n)]+)\)\s+need_grpc=1', pkg_templates.CONTROL_SH_WRAPPER).group(1).split("|"))
        cmd_grpc = set(re.search(r'for %%S in \(([^)]+)\) do \(\s+if "%VSIL_SUBCMD%"=="%%S" set "VSIL_NEED_GRPC=1"', pkg_templates.CONTROL_CMD_WRAPPER).group(1).split())
        self.assertEqual(sh_grpc, cmd_grpc)

        # Execute the staged POSIX control wrapper across every routing branch.
        wrapper = self.linux_stage / "bin" / "vehicle-sil-control"
        if os.name != "nt":
            self.assertTrue(wrapper.stat().st_mode & stat.S_IXUSR)
        sh_exe = shutil.which("sh") or "/bin/sh"
        run_wrapper = [sh_exe, str(wrapper)] if os.name == "nt" else [str(wrapper)]

        fake_bin = self.dir / "fake-bin"
        fake_bin.mkdir()
        log_file = self.dir / "py-calls.log"
        fake_py = fake_bin / "python3"
        fake_py.write_text(
            f'#!/bin/sh\nlog="${{FAKE_LOG:-{log_file.as_posix()}}}"\n'
            'printf "PY=%s|PYTHONPATH=%s|PYHOME=%s|ARGS=%s\\n" "$0" "${PYTHONPATH:-}" "${PythonHome:-}" "$*" >> "$log"\n'
            'if [ "${1:-}" = "-P" ] && [ "${2:-}" = "-c" ]; then\n'
            '  case "${3:-}" in *yaml*) [ "${FAKE_HAS_YAML:-0}" = "1" ] || exit 1 ;; esac\n'
            '  case "${3:-}" in *grpc*) [ "${FAKE_HAS_GRPC:-0}" = "1" ] || exit 1 ;; esac\n'
            '  exit 0\nfi\nexit 0\n',
            encoding="utf-8", newline="\n",
        )
        fake_py.chmod(0o755)

        project_dir = self.dir / "proj-wrapper"
        venv_py = project_dir / ".venv" / "bin" / "python"
        venv_py.parent.mkdir(parents=True)
        venv_py.write_text(
            f'#!/bin/sh\nlog="${{FAKE_LOG:-{log_file.as_posix()}}}"\n'
            'printf "VENV=%s|ARGS=%s\\n" "$0" "$*" >> "$log"\nexit 0\n',
            encoding="utf-8", newline="\n",
        )
        venv_py.chmod(0o755)

        unrelated_cwd = self.dir / "unrelated-cwd"
        unrelated_venv = unrelated_cwd / ".venv" / "bin" / "python"
        unrelated_venv.parent.mkdir(parents=True)
        unrelated_venv.write_text(
            f'#!/bin/sh\nlog="${{FAKE_LOG:-{log_file.as_posix()}}}"\n'
            'printf "UNRELATED=%s\\n" "$0" >> "$log"\nexit 1\n',
            encoding="utf-8", newline="\n",
        )
        unrelated_venv.chmod(0o755)

        if os.name == "nt":
            base_env = {
                "PATH": os.pathsep.join([str(fake_bin), str(Path(sh_exe).parent), os.environ.get("SystemRoot", r"C:\Windows") + r"\System32"]),
                "FAKE_HAS_YAML": "0",
                "FAKE_HAS_GRPC": "0",
            }
        else:
            # Isolate POSIX utilities from host /usr/bin/python3 (which may have system PyYAML installed on Linux).
            posix_bin = self.dir / "posix-bin"
            posix_bin.mkdir()
            for util in ("sh", "dirname", "readlink", "tr", "sed", "env", "printf", "pwd"):
                found = Path("/usr/bin") / util
                if not found.exists():
                    found = Path("/bin") / util
                if found.exists():
                    (posix_bin / util).symlink_to(found)
            base_env = {"PATH": f"{fake_bin}:{posix_bin}", "FAKE_HAS_YAML": "0", "FAKE_HAS_GRPC": "0"}

        def _run_case(
            cmd: list[str],
            cwd: Path,
            env_over: dict[str, str],
            case_log: Path | None = None,
            *,
            full_env: dict[str, str] | None = None,
        ) -> tuple[subprocess.CompletedProcess[str], str]:
            env = dict(full_env) if full_env is not None else {**base_env, **env_over}
            if case_log is not None:
                env["FAKE_LOG"] = case_log.as_posix()
            proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
            logged = case_log.read_text(encoding="utf-8") if case_log is not None and case_log.exists() else ""
            return proc, logged

        stdlib_cases = [
            ([], "stdlib_empty"),
            (["timeline", "summary", "a.timeline.json"], "stdlib_tl"),
            (["--server", "127.0.0.1:8510", "timeline", "--help"], "stdlib_srv_help"),
            (["migrate-check", "--help"], "stdlib_mig_help"),
        ]
        dep_cases = [
            (["timeline", "j1939", "a.timeline.json", "--codec", "BUS.YML"], {}, 2, "dep_yml"),
            (["can", "--summary"], {}, 2, "dep_can_none"),
            (["migrate-check", "dir/"], {"FAKE_HAS_YAML": "1"}, 0, "dep_mig_yaml"),
            (["can", "--summary"], {"FAKE_HAS_YAML": "1"}, 2, "dep_can_yaml"),
            (["can", "--summary"], {"FAKE_HAS_GRPC": "1"}, 0, "dep_can_grpc"),
            (["can", "--codec", "bus.yaml"], {"FAKE_HAS_GRPC": "1"}, 2, "dep_can_grpc_yaml"),
        ]

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 4)) as pool:
            futs: dict[str, concurrent.futures.Future[tuple[subprocess.CompletedProcess[str], str]]] = {}
            for args, label in stdlib_cases:
                extra = {"PythonHome": "/bogus-mixed-case"} if os.name == "nt" and label == "stdlib_empty" else {}
                futs[label] = pool.submit(_run_case, [*run_wrapper, *args], self.dir, extra, self.dir / f"{label}.log")
            futs["can_log"] = pool.submit(_run_case, [*run_wrapper, "can-log"], self.dir, {}, self.dir / "can_log.log")
            for args, env_over, _exp_rc, label in dep_cases:
                futs[label] = pool.submit(_run_case, [*run_wrapper, *args], self.dir, env_over, self.dir / f"{label}.log")
            futs["venv"] = pool.submit(_run_case, [*run_wrapper, "migrate-check", "simulation.yaml"], project_dir, {}, self.dir / "venv.log")
            futs["fallthrough"] = pool.submit(
                _run_case, [*run_wrapper, "can", "--summary"], unrelated_cwd,
                {"FAKE_HAS_YAML": "1", "FAKE_HAS_GRPC": "1"}, self.dir / "fall.log",
            )
            if os.name == "nt":
                win_env = dict(os.environ, VEHICLE_SIL_PYTHON=sys.executable)
                win_env.pop("PYTHONPATH", None)
                futs["win_cmd"] = pool.submit(
                    _run_case,
                    ["cmd", "/c", str(self.win_stage / "bin" / "vehicle-sil-control.cmd"), "--token", "", "timeline", "--help"],
                    self.dir, {}, None, full_env=win_env,
                )
            results = {k: f.result() for k, f in futs.items()}

        # Stdlib shortcut (-S -P) for offline/help; nonexistent `can-log` does not hit shortcut.
        for args, label in stdlib_cases:
            p, logged = results[label]
            self.assertEqual(p.returncode, 0, f"{args}: {p.stderr}")
            self.assertIn("|ARGS=-S -P -m vehicle_sil_control", logged)
            if os.name == "nt" and label == "stdlib_empty":
                self.assertIn("|PYHOME=|", logged)

        p_canlog, log_canlog = results["can_log"]
        self.assertEqual(p_canlog.returncode, 0)
        self.assertNotIn("-S -P -m", log_canlog)

        # Missing deps fail with setup hint; YAML-only vs gRPC-only enforce exact requirements.
        for args, env_over, expect_rc, label in dep_cases:
            p, _ = results[label]
            self.assertEqual(p.returncode, expect_rc, (args, env_over, p.stderr))
            if expect_rc != 0:
                self.assertIn("Run: python3 get_tools.py --setup-venv", p.stderr)

        # Nearby .venv used with -P (no -S); unrelated broken .venv falls through to system python3.
        p_venv, log_venv = results["venv"]
        self.assertEqual(p_venv.returncode, 0, p_venv.stderr)
        self.assertIn("|ARGS=-P -m vehicle_sil_control ", log_venv)

        p_fall, log_fall = results["fallthrough"]
        self.assertEqual(p_fall.returncode, 0, p_fall.stderr)
        lines = log_fall.splitlines()
        self.assertTrue(any("UNRELATED=" in ln for ln in lines) and any("PY=" in ln for ln in lines), lines)

        if os.name == "nt":
            p_win, _ = results["win_cmd"]
            self.assertEqual(p_win.returncode, 0, p_win.stderr)

    def test_gui_wrappers_stubs_uv_failure_and_recovery(self) -> None:
        # Unpacked GUI wrappers never suggest repo-only `uv sync`, preserve caller VEHICLE_SIL_CONTROL_STUBS,
        # and document unpacked-tools recovery for uv, Linux/cmd venvs, MSYS2, and stub/launcher mismatch.
        for tmpl in (pkg_templates.SH_WRAPPER, pkg_templates.CMD_WRAPPER):
            self.assertNotIn("uv sync", tmpl)
            self.assertIn("requirements.txt", tmpl)
            self.assertIn("--require-hashes", tmpl)
            self.assertIn("re-unpack", tmpl)
        self.assertIn('if not defined VEHICLE_SIL_CONTROL_STUBS set "VEHICLE_SIL_CONTROL_STUBS=%VSIL_TOOLS%\\python\\vehicle_sil_control\\_generated"', pkg_templates.CMD_WRAPPER)
        self.assertIn(r"venv\Scripts\python.exe", pkg_templates.CMD_WRAPPER)
        self.assertIn("VEHICLE_SIL_PYTHON=venv\\Scripts\\python.exe", pkg_templates.CMD_WRAPPER)
        self.assertIn(":uv_failed", pkg_templates.CMD_WRAPPER)
        self.assertIn("pacman -S mingw-w64-ucrt-x86_64-uv", pkg_templates.SH_WRAPPER)
        self.assertIn("VEHICLE_SIL_PYTHON=venv/bin/python", pkg_templates.SH_WRAPPER)

        if os.name == "nt":
            return

        wrapper = self.linux_stage / "bin" / "vehicle-sil-gui"
        sh_exe = shutil.which("sh") or "/bin/sh"
        expected_stubs = str(self.linux_stage / "python" / "vehicle_sil_control" / "_generated")
        fake_bin = self.dir / "gui-fake-bin"
        fake_bin.mkdir()
        call_log = self.dir / "gui-wrapper-calls.log"
        fake_uv = fake_bin / "uv"
        fake_uv.write_text(
            f'#!/bin/sh\nlog="{call_log.as_posix()}"\n'
            'printf "UV|STUBS=%s|LAUNCH=%s|PYTHONPATH=%s|PYHOME=%s|UVPY=%s|ARGS=%s\\n" '
            '"${VEHICLE_SIL_CONTROL_STUBS:-}" "${VEHICLE_SIL_LAUNCH:-}" "${PYTHONPATH:-}" '
            '"${PythonHome:-}" "${Uv_Python:-}" "$*" >> "$log"\n'
            'if [ "${FAKE_UV_FAIL:-0}" = "1" ]; then\n'
            '  echo "error: simulated uv network failure" >&2\n'
            '  exit 1\n'
            'fi\n'
            'exit 0\n',
            encoding="utf-8",
            newline="\n",
        )
        fake_uv.chmod(0o755)
        uv_env = {"PATH": f"{fake_bin}:/usr/bin:/bin"}

        # 1. With uv: defaults VEHICLE_SIL_CONTROL_STUBS to bundled _generated, preserves caller override.
        call_log.write_text("", encoding="utf-8")
        p_ok = subprocess.run([sh_exe, str(wrapper), "--help"], cwd=self.dir, env=uv_env, capture_output=True, text=True)
        self.assertEqual(p_ok.returncode, 0, p_ok.stderr)
        lines = call_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 2, lines)
        self.assertIn(f"|STUBS={expected_stubs}|", lines[1])
        self.assertIn("-m vehicle_sil_gui --help", lines[1])

        custom_stubs = str(self.dir / "custom-stubs")
        call_log.write_text("", encoding="utf-8")
        p_custom = subprocess.run(
            [sh_exe, str(wrapper), "--help"],
            cwd=self.dir,
            env={**uv_env, "VEHICLE_SIL_CONTROL_STUBS": custom_stubs},
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_custom.returncode, 0, p_custom.stderr)
        self.assertIn(f"|STUBS={custom_stubs}|", call_log.read_text(encoding="utf-8"))

        # 2. When uv stops before Python starts: preserves uv stderr, exits 2, empty stdout, prints unpacked recovery.
        call_log.write_text("", encoding="utf-8")
        p_uv_fail = subprocess.run(
            [sh_exe, str(wrapper)],
            cwd=self.dir,
            env={**uv_env, "FAKE_UV_FAIL": "1"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_uv_fail.returncode, 2)
        self.assertEqual(p_uv_fail.stdout, "")
        self.assertIn("error: simulated uv network failure", p_uv_fail.stderr)
        self.assertIn("uv failed before starting Python (exit 1;", p_uv_fail.stderr)
        self.assertIn("--require-hashes", p_uv_fail.stderr)
        self.assertIn("VEHICLE_SIL_PYTHON=venv/bin/python", p_uv_fail.stderr)
        self.assertIn("re-unpack", p_uv_fail.stderr)
        self.assertNotIn("uv sync", p_uv_fail.stderr)
        self.assertEqual(len(call_log.read_text(encoding="utf-8").splitlines()), 1)

        # 3. Simulated MSYS2 shell (fake cygpath) with missing uv and failing uv.
        msys_bin = self.dir / "msys-bin"
        msys_bin.mkdir()
        fake_cygpath = msys_bin / "cygpath"
        fake_cygpath.write_text('#!/bin/sh\nprintf "C:%s\\n" "$2"\n', encoding="utf-8", newline="\n")
        fake_cygpath.chmod(0o755)
        p_msys_no_uv = subprocess.run(
            [sh_exe, str(wrapper)],
            cwd=self.dir,
            env={"PATH": f"{msys_bin}:/usr/bin:/bin"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_msys_no_uv.returncode, 2)
        self.assertEqual(p_msys_no_uv.stdout, "")
        self.assertIn("pacman -S mingw-w64-ucrt-x86_64-uv", p_msys_no_uv.stderr)
        self.assertNotIn("uv sync", p_msys_no_uv.stderr)

        call_log.write_text("", encoding="utf-8")
        p_msys_uv_fail = subprocess.run(
            [sh_exe, str(wrapper)],
            cwd=self.dir,
            env={
                "PATH": f"{msys_bin}:{fake_bin}:/usr/bin:/bin",
                "FAKE_UV_FAIL": "1",
                "PythonHome": "/bogus-mixed-pyhome",
                "Uv_Python": "3.99",
            },
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_msys_uv_fail.returncode, 2)
        self.assertIn("error: simulated uv network failure", p_msys_uv_fail.stderr)
        msys_log = call_log.read_text(encoding="utf-8")
        self.assertIn("--managed-python", msys_log)
        self.assertIn("|PYHOME=|UVPY=|", msys_log)
        self.assertIn("pacman -S mingw-w64-ucrt-x86_64-uv", p_msys_uv_fail.stderr)

        # 4. Linux without uv: unusable VEHICLE_SIL_PYTHON exits 2 with unpacked venv guidance; usable Python runs -m vehicle_sil_gui.
        no_uv_env = {"PATH": "/usr/bin:/bin"}
        p_bad_py = subprocess.run(
            [sh_exe, str(wrapper)],
            cwd=self.dir,
            env={**no_uv_env, "VEHICLE_SIL_PYTHON": str(self.dir / "missing-python")},
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_bad_py.returncode, 2)
        self.assertEqual(p_bad_py.stdout, "")
        self.assertIn("--require-hashes", p_bad_py.stderr)
        self.assertIn("VEHICLE_SIL_PYTHON=venv/bin/python", p_bad_py.stderr)
        self.assertNotIn("uv sync", p_bad_py.stderr)

        fake_py = self.dir / "fake-py311"
        fake_py.write_text(
            f'#!/bin/sh\nlog="{call_log.as_posix()}"\n'
            'if [ "${3:-}" = "-c" ]; then exit 0; fi\n'
            'printf "PY|STUBS=%s|ARGS=%s\\n" "${VEHICLE_SIL_CONTROL_STUBS:-}" "$*" >> "$log"\n'
            'exit 0\n',
            encoding="utf-8",
            newline="\n",
        )
        fake_py.chmod(0o755)
        call_log.write_text("", encoding="utf-8")
        p_good_py = subprocess.run(
            [sh_exe, str(wrapper), "--help"],
            cwd=self.dir,
            env={**no_uv_env, "VEHICLE_SIL_PYTHON": str(fake_py)},
            capture_output=True,
            text=True,
        )
        self.assertEqual(p_good_py.returncode, 0, p_good_py.stderr)
        py_out = call_log.read_text(encoding="utf-8")
        self.assertIn(f"PY|STUBS={expected_stubs}|", py_out)
        self.assertIn("-m vehicle_sil_gui --help", py_out)

    def test_template_zip_dotfiles_and_lf_checksums_under_windows_text_mode(self) -> None:
        version = pkg_version.project_version()
        orig_write_text = Path.write_text

        def windows_newline_write_text(self_path: Path, data: str, encoding=None, errors=None, newline=None) -> int:
            if newline is None:
                return orig_write_text(self_path, data.replace("\n", "\r\n"), encoding=encoding, errors=errors, newline="")
            return orig_write_text(self_path, data, encoding=encoding, errors=errors, newline=newline)

        out_dir = self.dir / "release-dist"
        out_dir.mkdir()
        (out_dir / f"vehicle-sil-tools-{version}-linux-x86_64.tar.gz").write_bytes(b"linux")
        (out_dir / f"vehicle-sil-tools-{version}-windows-x86_64.zip").write_bytes(b"win")
        (out_dir / pkg_common.client_package_path(version).name).write_bytes(b"client")

        with mock.patch.object(Path, "write_text", windows_newline_write_text), \
             mock.patch.object(pkg_version, "version_problems", return_value=[]), \
             contextlib.redirect_stdout(io.StringIO()):
            rc = pkg_tools.template_command(argparse.Namespace(out=str(out_dir)))
        self.assertEqual(rc, 0)

        top = f"vehicle-sil-template-{version}"
        with zipfile.ZipFile(out_dir / f"{top}.zip") as zf:
            names = set(zf.namelist())
        self.assertIn(f"{top}/.gitignore", names)
        self.assertIn(f"{top}/schema/derived.schema.json", names)
        self.assertFalse(any(n.endswith("derived_plugin_v1.h") or f"{top}/include/" in n for n in names))
        self.assertIn("vehicle-sil-gui", pkg_common.USER_SKILLS)
        for skill in pkg_common.USER_SKILLS:
            self.assertIn(f"{top}/.agents/skills/{skill}/SKILL.md", names)

        sums_raw = (out_dir / "SHA256SUMS").read_bytes()
        self.assertTrue(b"\r" not in sums_raw and sums_raw.endswith(b"\n"))
        for line in sums_raw.decode("ascii").splitlines():
            digest, fname = line.split("  ", 1)
            self.assertEqual(digest, pkg_common.sha256_of(out_dir / fname))

        # Missing .gitignore fails loudly.
        def broken_copy(into: Path) -> None:
            (into / ".agents" / "skills" / "vehicle-sil-scenarios").mkdir(parents=True)
            (into / "get_tools.py").write_text((ROOT / "template" / "get_tools.py").read_text(encoding="utf-8"), encoding="utf-8")

        err = io.StringIO()
        with mock.patch.object(pkg_version, "version_problems", return_value=[]), \
             mock.patch.object(pkg_tools, "copy_template", broken_copy), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            self.assertEqual(pkg_tools.template_command(argparse.Namespace(out=str(out_dir))), 1)
        self.assertIn(".gitignore", err.getvalue())

    def test_py_typed_wheel_and_staged_migrate_check(self) -> None:
        staged_py = self.linux_stage / "python"
        self.assertTrue((staged_py / "vehicle_sil_control" / "py.typed").is_file())
        self.assertTrue((staged_py / "vehicle_sil_control" / "_time_plan.py").is_file())
        self.assertTrue((staged_py / "vehicle_sil_control" / "_write_verify.py").is_file())
        self.assertTrue((staged_py / "vehicle_sil_control" / "yaml_migrate_check.py").is_file())

        env = dict(os.environ, PYTHONPATH=str(staged_py))
        r_help = subprocess.run([sys.executable, "-S", "-P", "-m", "vehicle_sil_control", "migrate-check", "--help"], cwd=self.dir, env=env, capture_output=True, text=True)
        self.assertEqual(r_help.returncode, 0, r_help.stderr)

        if importlib.util.find_spec("yaml") is not None:
            legacy_sim = self.dir / "legacy_sim.yaml"
            legacy_sim.write_text(
                "vehicle_sil_simulation: 2\nnetworks: [{name: CAN1, kind: can}]\n"
                "participants: [{name: ECU, command: [/usr/bin/true, --port, 8080], describe: false}]\n",
                encoding="utf-8",
            )
            r_chk = subprocess.run([sys.executable, "-P", "-m", "vehicle_sil_control", "migrate-check", "--json", str(legacy_sim)], cwd=self.dir, env=env, capture_output=True, text=True)
            self.assertEqual(r_chk.returncode, 1, r_chk.stderr)
            cats = {f["path"]: f["category"] for f in json.loads(r_chk.stdout)["findings"]}
            self.assertEqual((cats.get("participants[0].command[2]"), cats.get("vehicle_sil_simulation")), ("new_error", "version_header"))

        uv = shutil.which("uv")
        if uv is not None:
            wheel_out, empty_cache = self.dir / "wheel-out", self.dir / "empty-uv-cache"
            empty_cache.mkdir()
            proc = subprocess.run(
                [uv, "build", "--wheel", "--package", "vehicle-sil-control", "--python", sys.executable, "--out-dir", str(wheel_out), "--offline"],
                cwd=ROOT, env=dict(os.environ, UV_CACHE_DIR=str(empty_cache)), capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            wheels = list(wheel_out.glob("vehicle_sil_control-*.whl"))
            self.assertEqual(len(wheels), 1)
            with zipfile.ZipFile(wheels[0]) as zf:
                self.assertIn("vehicle_sil_control/py.typed", zf.namelist())
                self.assertIn("vehicle_sil_control/_time_plan.py", zf.namelist())
                self.assertIn("vehicle_sil_control/_write_verify.py", zf.namelist())
                self.assertIn("vehicle_sil_control/yaml_migrate_check.py", zf.namelist())

    def test_staged_linux_control_wrapper_version(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX wrapper execution check runs on Linux")
        version = pkg_version.project_version()
        wrapper = self.linux_stage / "bin" / "vehicle-sil-control"
        env = dict(os.environ, VEHICLE_SIL_PYTHON=sys.executable)
        env.pop("PYTHONPATH", None)
        proc = subprocess.run([str(wrapper), "--version"], cwd=self.dir, env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), f"vehicle-sil-control {version}")

    def test_derived_plugin_docs_reference_packaged_paths(self) -> None:
        required_tokens = (
            "include/vehicle_sil/scenario/derived_plugin_v1.h",
            "schema/derived.schema.json",
        )
        doc_paths = (
            "docs/derived-plugins.md",
            "docs/ja/derived-plugins.md",
            "examples/derived_plugin/README.md",
            "examples/derived_plugin/README.ja.md",
            "skills/vehicle-sil-scenarios/SKILL.md",
        )
        for rel in doc_paths:
            text = (ROOT / rel).read_text(encoding="utf-8")
            for token in required_tokens:
                self.assertIn(token, text, f"{rel} must reference {token}")


if __name__ == "__main__":
    unittest.main()
