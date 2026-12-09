# SPDX-License-Identifier: MIT
"""Tests of scripts/package.py archive layout, control-only requirements, and wrappers."""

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


if __name__ == "__main__":
    unittest.main()
