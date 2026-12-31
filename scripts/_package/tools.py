# SPDX-License-Identifier: MIT
"""Tools archive build/staging/packaging (`tools` subcommand) and template archive (`template` subcommand)."""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path

import verify_common

from . import common, deps, templates, verify, version as pkg_version
from .common import Step, StepFailed, Usage


_REL_PARENT_LINK_RE = re.compile(r"\]\(((?:\.\./)+[^)\s]+)\)")


def _rewrite_packaged_readmes(readme_dir: Path, source_rel_dir: str, version: str) -> None:
    """Rewrite repo-relative `../` markdown links in packaged READMEs to tag-pinned GitHub URLs."""
    blob_prefix = f"https://github.com/rahanahu/vehicle-sil/blob/v{version}/"
    for readme in sorted(readme_dir.glob("README*.md")):
        text = readme.read_text(encoding="utf-8")
        in_fence = False
        out_lines: list[str] = []

        def _replace(match: re.Match[str]) -> str:
            target = match.group(1)
            raw_path, sep, fragment = target.partition("#")
            trailing_slash = "/" if raw_path.endswith("/") else ""
            resolved = posixpath.normpath(posixpath.join(source_rel_dir, raw_path))
            if resolved in (".", "..") or resolved.startswith("../") or resolved.startswith("/"):
                raise StepFailed(
                    f"{readme.name}: relative link {target!r} escapes repository root from {source_rel_dir!r}"
                )
            return f"]({blob_prefix}{resolved}{trailing_slash}{sep}{fragment})"

        for line in text.splitlines(keepends=True):
            if line.lstrip().startswith("```"):
                in_fence = not in_fence
                out_lines.append(line)
                continue
            if in_fence:
                out_lines.append(line)
                continue
            rewritten = _REL_PARENT_LINK_RE.sub(_replace, line)
            if "](../" in rewritten:
                raise StepFailed(
                    f"{readme.name}: packaged README still contains a '../' relative link: {rewritten.strip()}"
                )
            out_lines.append(rewritten)
        updated = "".join(out_lines)
        if updated != text:
            readme.write_text(updated, encoding="utf-8")


def _rewrite_gui_starter_readmes(gui_starter_dir: Path, version: str) -> None:
    """Rewrite repo-relative `../` links in packaged gui_starter READMEs to tag-pinned GitHub URLs."""
    _rewrite_packaged_readmes(gui_starter_dir, "examples/gui_starter", version)


def _copy_user_skills(dst_root: Path) -> None:
    """Copy canonical user-facing skills as real files (never symlinks) under dst_root/<name>/."""
    skills_src = common.ROOT / "skills"
    dst_root.mkdir(parents=True, exist_ok=True)
    for skill in common.USER_SKILLS:
        src = skills_src / skill
        if src.is_symlink() or not (src / "SKILL.md").is_file():
            raise StepFailed(f"canonical user skill missing or invalid: {src}")
        for item in src.rglob("*"):
            if item.is_symlink():
                raise StepFailed(f"canonical user skill contains a symbolic link: {item}")
        shutil.copytree(src, dst_root / skill, symlinks=False, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def copy_template(into: Path) -> None:
    def ignore(directory: str, entries: list[str]) -> list[str]:
        top = Path(directory).resolve() == (common.ROOT / "template").resolve()
        return [e for e in entries if e == "__pycache__" or (top and e in ("build", "bin", "tools", "schema", ".agents"))]

    shutil.copytree(common.ROOT / "template", into, ignore=ignore)
    schema_dir = into / "schema"
    schema_dir.mkdir(parents=True, exist_ok=True)
    for name, source in common.TEMPLATE_SCHEMAS.items():
        shutil.copy2(source, schema_dir / name)
    _copy_user_skills(into / ".agents" / "skills")


def tools_command(args: argparse.Namespace) -> int:
    if args.build_only and args.prebuilt:
        raise Usage("--build-only and --prebuilt cannot be used together")
    if args.no_build and (args.build_only or args.prebuilt):
        raise Usage("--no-build cannot be combined with --build-only or --prebuilt")
    grpc_prefix_raw = getattr(args, "grpc_prefix", None)
    if grpc_prefix_raw is not None:
        if args.prebuilt:
            raise Usage("--grpc-prefix and --prebuilt cannot be used together")
        if not str(grpc_prefix_raw).strip():
            raise Usage("--grpc-prefix must not be empty")
        grpc_prefix = Path(grpc_prefix_raw).resolve()
        if not grpc_prefix.is_dir():
            raise Usage(f"--grpc-prefix {grpc_prefix}: directory does not exist")
        missing_grpc_licenses = [
            rel for rel in deps.GRPC_LICENSES if not (grpc_prefix / "licenses" / "grpc" / rel).is_file()
        ]
        if missing_grpc_licenses:
            raise Usage(
                f"--grpc-prefix {grpc_prefix}: missing license files in {grpc_prefix / 'licenses' / 'grpc'}: "
                f"{', '.join(missing_grpc_licenses)}"
            )
    else:
        grpc_prefix = None
    version = pkg_version.project_version()
    top, archive_name = common.names(version)
    build = Path(args.build_dir).resolve() if args.build_dir else common.ROOT / "build" / f"package-{common.PLATFORM}"
    build_only = Path(args.build_only).resolve() if args.build_only else None
    prebuilt = Path(args.prebuilt).resolve() if args.prebuilt else None
    web = Path(args.web).resolve()
    client = Path(args.client).resolve()
    client_package = Path(args.client_package).resolve() if args.client_package else common.client_package_path(version)
    timeline = Path(args.timeline).resolve()
    out = Path(args.out).resolve()
    stage_root = build / "stage"
    stage = stage_root / top
    launcher = build / "tools" / "launch" / common.LAUNCHER
    can_bus_simulator = build / "tools" / "can_bus_simulator" / common.CAN_BUS_SIMULATOR
    bridge = build / "bridges" / "ethernet" / common.ETHERNET_BRIDGE
    socketcan_bridge = build / "bridges" / "socketcan" / common.SOCKETCAN_BRIDGE
    native_lib_name = common.can_log_c_lib()
    can_log_c = build / "libs" / "can_log" / native_lib_name
    required_tools = []
    if not prebuilt:
        required_tools.append(("cmake", "configure and build"))
    if not build_only:
        required_tools.append(("uv", "the Python packages and stubs"))
    if not args.no_build and not prebuilt:
        required_tools.append(("ninja", "the build"))
    if common.WINDOWS:
        if not prebuilt:
            required_tools += [("objdump", "the DLLs of the executables (MSYS2: binutils)"),
                               ("pacman", "the licenses of the DLLs")]
        else:
            required_tools.append(("objdump", "the DLLs of the executables (MSYS2: binutils)"))
    else:
        required_tools += [("readelf", "the libraries of the executables (binutils)"),
                           *([] if build_only else [("objdump", "the glibc versions the executables need (binutils)")])]
    for tool, why in required_tools:
        common.need(tool, why)
    if not common.WINDOWS and not args.shared_runtime and not args.no_build and not prebuilt:
        cxx = os.environ.get("CXX") or "g++"
        found = subprocess.run([cxx, "-print-file-name=libstdc++.a"], capture_output=True, text=True).stdout.strip()
        if not Path(found).is_absolute():
            raise Usage(f"{cxx} has no static libstdc++ (libstdc++.a), which the archive links so that it runs on "
                        "other distributions: install it (Fedora: libstdc++-static; Debian and Ubuntu: it is in "
                        "libstdc++-<n>-dev), or pass --shared-runtime for an archive that needs the system's "
                        "libstdc++ (for a local try, not for a release)")
    # All 9 public /vsil/ files + internal vsil-manifest.json + manifest-registered shared chunks.
    bundles = [client, *(client.with_name(name) for name in common.CLIENT_BUNDLES[1:])]
    client_chunks: tuple[str, ...] = ()
    web_licenses = web.parent / "3rdpartylicenses.txt"
    if not build_only:
        missing_bundles = [b.name for b in bundles if not b.is_file()]
        if not (client.parent / common.CLIENT_MANIFEST).is_file():
            missing_bundles.append(common.CLIENT_MANIFEST)
        if not (web / "index.html").is_file() or missing_bundles:
            raise Usage(f"the built screen ({web}/index.html) or the client bundles ({', '.join(missing_bundles) or client} "
                        f"next to {client}) are missing: build them "
                        "with scripts/verify-web.py --skip-e2e (or in gui/web: npm ci, npm run build, npm run build:client),"
                        " or name them with --web and --client")
        try:
            client_chunks = common.read_client_manifest_chunks(client.parent)
        except ValueError as e:
            raise Usage(f"invalid client chunk manifest next to {client}: {e}") from None
        missing_chunks = [
            rel for rel in client_chunks
            if (client.parent / rel).is_symlink() or not (client.parent / rel).is_file()
        ]
        if missing_chunks:
            raise Usage(
                f"the client chunks listed in {common.CLIENT_MANIFEST} next to {client} are missing "
                f"({', '.join(missing_chunks)}): run `npm run build:client` in gui/web"
            )
        if client_package.name != common.client_package_path(version).name or not client_package.is_file():
            raise Usage(f"the client library's npm package {common.client_package_path(version).name} is missing ({client_package}):"
                        " make it with scripts/verify-web.py --skip-e2e (or in gui/web: npm run pack:client), or name it"
                        " with --client-package")
        if not timeline.is_file():
            raise Usage(f"the bundled timeline element ({timeline}) is missing: build it with "
                        "scripts/verify-web.py --skip-e2e (or in gui/web: npm ci, npm run bundle:timeline), "
                        "or name it with --timeline")
        if not web_licenses.is_file():
            raise Usage(f"{web_licenses} is missing: the screen's build writes the licenses of the packages it bundles "
                        "there (Angular's extractLicenses); build the screen again")
    if prebuilt is not None:
        for req in [prebuilt / "bin" / common.LAUNCHER, prebuilt / "bin" / common.CAN_BUS_SIMULATOR,
                    prebuilt / "bin" / common.ETHERNET_BRIDGE, prebuilt / "native" / native_lib_name,
                    prebuilt / "compiler.txt",
                    *([] if common.WINDOWS else [prebuilt / "bin" / common.SOCKETCAN_BRIDGE]),
                    *([] if not common.WINDOWS else [prebuilt / "licenses" / "msys2" / "PACKAGES.txt"]),
                    *(prebuilt / "licenses" / "grpc" / rel for rel in deps.GRPC_LICENSES)]:
            if not req.is_file():
                raise Usage(f"--prebuilt {prebuilt}: missing {req} (make it with scripts/package.py tools --build-only)")

    def configure(s: Step) -> None:
        command = ["cmake", "-S", common.ROOT, "-B", build, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release",
                   "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON", "-DVEHICLE_SIL_BUILD_TESTS=OFF",
                   "-DVEHICLE_SIL_BUILD_EXAMPLES=OFF", "-DVEHICLE_SIL_BUILD_BENCHMARKS=OFF"]
        if grpc_prefix is not None:
            # Strictly resolve static gRPC from the supplied prebuilt prefix, never a system or MSYS2 package.
            command += ["-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=OFF", f"-DVEHICLE_SIL_GRPC_PREFIX={grpc_prefix.as_posix()}"]
        else:
            # Always the pinned gRPC built here and linked statically, never a system one (MSYS2's is DLLs that
            # need libstdc++-6.dll: a second C++ runtime next to the static one, and DLLs a user's PATH may mix up).
            command += ["-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=ON", "-DVEHICLE_SIL_GRPC_PREFIX="]
        if common.WINDOWS:
            command += ["-DCMAKE_C_COMPILER=gcc", "-DCMAKE_CXX_COMPILER=g++"]
            if grpc_prefix is None:
                # BoringSSL without its assembly (it would need NASM): the control server's TLS is not a hot path.
                command += ["-DOPENSSL_NO_ASM=ON"]
        else:
            command += ["-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON", "-DCMAKE_INSTALL_RPATH=$ORIGIN"]
            if grpc_prefix is None:
                command += ["-DgRPC_USE_SYSTEMD=OFF"]  # no systemd library
        # One executable: SIL Kit and the C++ runtime linked statically (VEHICLE_SIL_STATIC).
        command.append(f"-DVEHICLE_SIL_STATIC={'OFF' if args.shared_runtime else 'ON'}")
        command += args.cmake_arg or []
        # GCC 16's gcc implies gcc_s_asneeded where its g++ implies gcc_s, and CMake before 4.2.6 and 4.3.3 lists
        # the one the linker language does not imply (-lgcc_s_asneeded) for an executable of C and C++: the
        # launcher then needs libgcc_s.so.1 in spite of -static-libgcc (CMake issue 27796). CMake's own way to
        # leave a library out of what it detected (4.1 and newer; older ones do not read it, and a compiler that
        # has no such library is not touched). Not needed once every CMake in use has the fix.
        env = verify_common.sanitized_python_env()
        if not common.WINDOWS and not args.shared_runtime:
            excluded = [e for e in env.get(common.IMPLICIT_EXCLUDE, "").split(";") if e]
            env[common.IMPLICIT_EXCLUDE] = ";".join(dict.fromkeys(excluded + ["gcc_s_asneeded"]))
        s.run(command, env=env)

    def build_step(s: Step) -> None:
        s.run(["cmake", "--build", build, "--target", "vehicle_sil_launch", "vehicle_sil_can_bus_simulator",
               "vehicle_sil_ethernet_bridge", "vehicle_sil_can_log_c",
               *([] if common.WINDOWS else [common.SOCKETCAN_BRIDGE]),
               "--parallel", str(args.jobs)], env=verify_common.sanitized_python_env())

    python_dir = build / "python"
    protocol_dir = build / "protocol"

    def python_step(s: Step) -> None:
        shutil.rmtree(python_dir, ignore_errors=True)
        shutil.rmtree(protocol_dir, ignore_errors=True)
        python_dir.mkdir(parents=True)
        # What the GUI server and the client need (gRPC/protobuf are mandatory GUI dependencies); then stub generation.
        uv_env = verify_common.sanitized_python_env(isolate_uv=True)
        export = ["uv", "export", "--frozen", "--no-dev", "--no-emit-workspace", "--no-header", "--quiet"]
        requirements = s.run(export + ["--package", "vehicle-sil-gui"],
                             cwd=common.ROOT, env=uv_env, capture=True).stdout
        for required_pkg in ("aiohttp", "grpcio", "protobuf", "pydantic", "pyyaml"):
            if not re.search(rf"(?mi)^{re.escape(required_pkg)}==", requirements):
                raise StepFailed(f"exported GUI requirements.txt is missing required package {required_pkg}")
        if re.search(r"(?mi)^grpcio-tools==", requirements):
            raise StepFailed("exported GUI requirements.txt must not include build-time grpcio-tools")
        (python_dir / "requirements.txt").write_text(
            "# The Python packages of the GUI server (vehicle_sil_gui) and of the Control API client\n"
            "# (vehicle_sil_control), pinned with hashes: uv run --with-requirements requirements.txt ...\n"
            "# or python -m pip install --require-hashes -r requirements.txt\n" + requirements, encoding="utf-8")
        control_requirements = s.run(
            export + ["--package", "vehicle-sil-control", "--extra", "grpc", "--extra", "yaml"],
            cwd=common.ROOT, env=uv_env, capture=True,
        ).stdout
        (python_dir / "requirements-control.txt").write_text(
            "# The Python packages of the Control API client (vehicle_sil_control.Control, gRPC + PyYAML for\n"
            "# .yaml codecs and migrate-check), pinned with hashes:\n"
            "# uv run --no-project --no-build --with-requirements requirements-control.txt ...\n"
            "# or python -m pip install --require-hashes -r requirements-control.txt\n"
            "# Launch, Serve, and offline stdlib/native CLI need no packages (`python -S`).\n"
            + control_requirements, encoding="utf-8")
        generator = s.run(export + ["--only-group", "control"], cwd=common.ROOT, env=uv_env, capture=True).stdout
        (build / "generator-requirements.txt").write_text(generator, encoding="utf-8")
        env = {**uv_env, "PYTHONPATH": str(common.ROOT / "python")}
        s.run(["uv", "run", "--quiet", "--no-project", "--no-build", *common.UV_MANAGED, "--python", common.python_versions(),
               "--with-requirements", build / "generator-requirements.txt", "python", "-P", "-m", "vehicle_sil_control.generate",
               "--out", python_dir / "_generated"], cwd=build, env=env)
        for stub_name in ("control_pb2.py", "control_pb2_grpc.py"):
            stub_path = python_dir / "_generated" / "vehicle_sil" / "control" / "v1" / stub_name
            if not stub_path.is_file():
                raise StepFailed(f"generated Control API stubs missing {stub_name} under {python_dir / '_generated'}")
        gui_env = {
            **uv_env,
            "PYTHONPATH": os.pathsep.join([str(common.ROOT / "gui" / "server" / "src"), str(common.ROOT / "python")]),
            "VEHICLE_SIL_CONTROL_STUBS": str(python_dir / "_generated"),
        }
        s.run(["uv", "run", "--quiet", "--no-project", "--no-build", *common.UV_MANAGED, "--python", common.python_versions(),
               "--with-requirements", python_dir / "requirements.txt", "python", "-P", "-m", "vehicle_sil_gui.openapi",
               "--write", "--out", protocol_dir], cwd=build, env=gui_env)
        s.notes.append(f"{requirements.count('==')} GUI packages, {control_requirements.count('==')} control packages pinned")

    def stage_step(s: Step) -> None:
        shutil.rmtree(stage_root, ignore_errors=True)
        (stage / "bin").mkdir(parents=True)
        if prebuilt is not None:
            for item in sorted((prebuilt / "bin").iterdir()):
                if item.is_file():
                    dst = stage / "bin" / item.name
                    shutil.copy2(item, dst)
                    if not common.WINDOWS:
                        dst.chmod(0o755)
            if common.WINDOWS:
                (stage / "bin" / "vehicle-sil-gui.cmd").write_text(
                    templates.CMD_WRAPPER.replace("@PYTHON@", common.python_versions()).replace("\n", "\r\n"),
                    encoding="ascii", newline="")
                (stage / "bin" / "vehicle-sil-control.cmd").write_text(
                    templates.CONTROL_CMD_WRAPPER.replace("\n", "\r\n"),
                    encoding="ascii", newline="")
            else:
                libs = sorted(f.name for f in (stage / "bin").glob("*.so*"))
                s.notes.append("bundled " + ", ".join(libs) if libs else "the executables need no library of their own")
            bundled = []
        else:
            shutil.copy2(launcher, stage / "bin")
            shutil.copy2(can_bus_simulator, stage / "bin")
            shutil.copy2(bridge, stage / "bin")
            if not common.WINDOWS:
                shutil.copy2(socketcan_bridge, stage / "bin")
            if common.WINDOWS:
                bundled = deps.stage_windows_dlls(s, [launcher, can_bus_simulator, bridge], stage / "bin")
                (stage / "bin" / "vehicle-sil-gui.cmd").write_text(
                    templates.CMD_WRAPPER.replace("@PYTHON@", common.python_versions()).replace("\n", "\r\n"),
                    encoding="ascii", newline="")
                (stage / "bin" / "vehicle-sil-control.cmd").write_text(
                    templates.CONTROL_CMD_WRAPPER.replace("\n", "\r\n"),
                    encoding="ascii", newline="")
            else:
                bundled = deps.stage_linux_libraries(
                    s, [launcher, can_bus_simulator, bridge, socketcan_bridge], build, stage / "bin"
                )
        wrapper = stage / "bin" / "vehicle-sil-gui"
        wrapper.write_text(templates.SH_WRAPPER.replace("@PYTHON@", common.python_versions()), encoding="ascii", newline="\n")
        wrapper.chmod(0o755)
        control_wrapper = stage / "bin" / "vehicle-sil-control"
        control_wrapper.write_text(templates.CONTROL_SH_WRAPPER, encoding="ascii", newline="\n")
        control_wrapper.chmod(0o755)
        py = stage / "python"
        common.copy_tree(common.ROOT / "gui" / "server" / "src" / "vehicle_sil_gui", py / "vehicle_sil_gui")
        shutil.copytree(web, py / "vehicle_sil_gui" / "web")
        common.stage_client_dir(client.parent, py / "vehicle_sil_gui" / "client", client_chunks)
        (py / "vehicle_sil_gui" / "timeline").mkdir()
        for name in common.TIMELINE_PAGE:
            src = timeline if name == "vehicle-sil-timeline.js" else common.ROOT / "gui" / "timeline" / name
            shutil.copy2(src, py / "vehicle_sil_gui" / "timeline" / name)
        common.copy_tree(common.ROOT / "python" / "vehicle_sil_control", py / "vehicle_sil_control")
        native_src = (prebuilt / "native" / native_lib_name) if prebuilt is not None else can_log_c
        native_dir = py / "vehicle_sil_control" / "_native"
        native_dir.mkdir(parents=True, exist_ok=True)
        native_dst = native_dir / native_lib_name
        shutil.copyfile(native_src, native_dst, follow_symlinks=True)
        if not common.WINDOWS:
            native_dst.chmod(0o755)
        shutil.copytree(python_dir / "_generated", py / "vehicle_sil_control" / "_generated")
        shutil.copy2(python_dir / "requirements.txt", py / "requirements.txt")
        shutil.copy2(python_dir / "requirements-control.txt", py / "requirements-control.txt")
        common.stage_client_dir(client.parent, stage / "client", client_chunks)
        shutil.copy2(client_package, stage / "client" / client_package.name)
        for name in common.CLIENT_READMES:
            shutil.copy2(common.ROOT / "gui" / "client" / name, stage / "client" / name)
        _rewrite_packaged_readmes(stage / "client", "gui/client", version)
        for name in common.TIMELINE_ELEMENT:
            src = timeline if name == "vehicle-sil-timeline.js" else common.ROOT / "gui" / "timeline" / name
            shutil.copy2(src, stage / "client" / name)
        shutil.copytree(common.ROOT / "examples" / "gui_starter", stage / "gui_starter",
                        ignore=shutil.ignore_patterns(".*"))
        _rewrite_gui_starter_readmes(stage / "gui_starter", version)
        (stage / "schema").mkdir()
        for dst_rel, src in common.ARCHIVE_SCHEMAS.items():
            shutil.copy2(src, stage / dst_rel)
        for dst_rel, src in common.ARCHIVE_HEADERS.items():
            if src.is_symlink() or not src.is_file():
                raise StepFailed(f"canonical archive header missing or is a symbolic link: {src}")
            dst = stage / dst_rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        for rel in common.PROTOCOL_SPECS:
            dst = stage / "protocol" / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(protocol_dir / rel, dst)
        _copy_user_skills(stage / "skills")
        shutil.copy2(common.ROOT / "LICENSE", stage)
        shutil.copy2(common.ROOT / "THIRD_PARTY_NOTICES.md", stage)
        deps.stage_licenses(s, build, stage / "licenses", web_licenses, bundled, args.allow_missing_licenses,
                            prebuilt=prebuilt, grpc_prefix=grpc_prefix)
        socketcan_row = "" if common.WINDOWS else templates.SOCKETCAN_ROW
        python_usage = (templates.README_PYTHON_WINDOWS if common.WINDOWS else templates.README_PYTHON_POSIX).format(
            python_versions=common.python_versions(),
        )
        (stage / "README.md").write_text(templates.README.format(version=version, platform=common.PLATFORM, exe=common.EXE,
                                                                 socketcan_row=socketcan_row, python_usage=python_usage,
                                                                 cmd=" (`.cmd` from the Command Prompt)" if common.WINDOWS else ""),
                                         encoding="utf-8")
        (stage / "VERSION").write_text(version + "\n", encoding="ascii")

    def compiler_step(s: Step) -> None:
        # What this repository hands out is built with GCC (MinGW-w64 included): the C++ runtime linked into
        # the launcher is passed on under the GCC Runtime Library Exception, which was checked for GCC only.
        # Anyone may build with another compiler; the released archive is the thing that must not be.
        found = (prebuilt / "compiler.txt").read_text(encoding="ascii").strip() if prebuilt is not None else common.built_with(build)
        if found != "GNU":
            raise StepFailed(f"the build in {prebuilt or build} was made with {found or 'an unknown compiler'}, and the tools "
                             "archive is made with GCC only (its license notices are written for GCC's runtime): "
                             "configure again with -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ "
                             "(--cmake-arg), in a new --build directory")

    def export_step(s: Step) -> None:
        assert build_only is not None
        shutil.rmtree(build_only, ignore_errors=True)
        bin_out = build_only / "bin"
        bin_out.mkdir(parents=True)
        native_out = build_only / "native"
        native_out.mkdir(parents=True)
        shutil.copy2(launcher, bin_out)
        shutil.copy2(can_bus_simulator, bin_out)
        shutil.copy2(bridge, bin_out)
        if not common.WINDOWS:
            shutil.copy2(socketcan_bridge, bin_out)
        exported_native = native_out / native_lib_name
        shutil.copyfile(can_log_c, exported_native, follow_symlinks=True)
        if not common.WINDOWS:
            exported_native.chmod(0o755)
        if common.WINDOWS:
            non_sys = [dll for dll in deps.pe_imports(s, exported_native) if not deps.windows_system_dll(dll)]
            if non_sys:
                raise StepFailed(
                    f"{native_lib_name} imports non-system DLLs ({', '.join(non_sys)}): "
                    "link libgcc, libstdc++, and winpthread statically (VEHICLE_SIL_STATIC)"
                )
            bundled = deps.stage_windows_dlls(s, [launcher, can_bus_simulator, bridge], bin_out)
            deps.stage_msys2_licenses(s, build_only / "licenses" / "msys2", bundled, args.allow_missing_licenses)
        else:
            deps.stage_linux_libraries(s, [launcher, can_bus_simulator, bridge, socketcan_bridge], build, bin_out)
        (build_only / "compiler.txt").write_text((common.built_with(build) or "") + "\n", encoding="ascii")
        deps.stage_grpc_licenses(build, build_only / "licenses" / "grpc", grpc_prefix=grpc_prefix)
        s.notes.append(str(build_only))

    def portable_step(s: Step) -> None:
        native_staged = stage / "python" / "vehicle_sil_control" / "_native" / native_lib_name
        if native_staged.is_symlink() or not native_staged.is_file():
            raise StepFailed(
                f"python/vehicle_sil_control/_native/{native_lib_name} is missing or is a symbolic link"
            )
        if (stage / "bin" / native_lib_name).exists():
            raise StepFailed(f"bin/{native_lib_name} must not exist; stage it only under python/vehicle_sil_control/_native/")
        # The staged launcher, with a PATH of the system's directories only: it finds its libraries next to it.
        p = s.run([stage / "bin" / launcher.name, "version", "--json"], env=dict(os.environ, PATH=common.minimal_path()),
                  capture=True)
        info = json.loads(p.stdout)
        if info.get("vehicle_sil") != version:
            raise StepFailed(f"the launcher says vehicle-sil {info.get('vehicle_sil')}, not {version}: configure again")
        if "control-server" not in info.get("features", []):
            raise StepFailed("the launcher has no control server (features without control-server): gRPC was not "
                             "built in; see the configure log")
        imports = deps.pe_imports(s, stage / "bin" / common.ETHERNET_BRIDGE) if common.WINDOWS else deps.elf_needed(
            s, stage / "bin" / common.ETHERNET_BRIDGE)
        linked = [n for n in imports if common.PCAP_LIBRARY.match(n)]
        if linked:
            raise StepFailed(f"{common.ETHERNET_BRIDGE} links {', '.join(linked)}: it is to load the pcap library at run "
                             "time (libs/eth_link/src/pcap), so that it starts where Npcap or libpcap is not "
                             "installed and the archive holds none of their files; load it there instead of linking it")
        s.notes.append(verify.check_can_bus_simulator_alone(s, stage / "bin" / common.CAN_BUS_SIMULATOR, version))
        s.notes.append(verify.check_bridge_alone(s, stage / "bin" / common.ETHERNET_BRIDGE, version))
        if not common.WINDOWS:
            s.notes.append(verify.check_socketcan_bridge_alone(s, stage / "bin" / common.SOCKETCAN_BRIDGE, version))
        if common.WINDOWS:
            missing = [f"{pe.name} needs {dll}" for pe in sorted((stage / "bin").glob("*.[de][lx][le]"))
                       for dll in deps.pe_imports(s, pe)
                       if not (stage / "bin" / dll).is_file() and not deps.windows_system_dll(dll)]
            if missing:
                raise StepFailed("DLLs neither in bin/ nor Windows' own: " + ", ".join(missing))
            dlls = sorted(f.name for f in (stage / "bin").glob("*.dll"))
            if dlls:
                # Users put bin/ on PATH: their ECUs would load these instead of their own toolchain's.
                raise StepFailed(f"bin/ holds DLLs ({', '.join(dlls)}): the launcher is to be one executable "
                                 "(VEHICLE_SIL_STATIC, gRPC built here), since bin/ goes on the users' PATH")
            bad_native = [dll for dll in deps.pe_imports(s, native_staged) if not deps.windows_system_dll(dll)]
            if bad_native:
                raise StepFailed(
                    f"{native_staged.name} needs non-system DLLs ({', '.join(bad_native)}): "
                    "link libgcc, libstdc++, and winpthread statically into vehicle_sil_can_log_c"
                )
            s.notes.append("no DLL in bin/")
            return
        newest = (0, 0)
        for elf in [stage / "bin" / common.LAUNCHER, stage / "bin" / common.CAN_BUS_SIMULATOR,
                    stage / "bin" / common.ETHERNET_BRIDGE, stage / "bin" / common.SOCKETCAN_BRIDGE,
                    native_staged,
                    *sorted((stage / "bin").glob("*.so*"))]:
            needed = deps.elf_needed(s, elf)
            allowed = deps.LINUX_SYSTEM_LIBRARIES | ({"libstdc++.so.6", "libgcc_s.so.1"} if args.shared_runtime else set())
            extra = [n for n in needed if n not in allowed and not (stage / "bin" / n).is_file()]
            if extra:
                raise StepFailed(f"{elf.name} needs {', '.join(extra)}, which the archive does not have and a Linux "
                                 "system may not either (libstdc++ and libgcc are to be linked statically)"
                                 + (": GCC 16 with a CMake older than 4.1 does this; use CMake 4.3.3 or newer, or "
                                    "--shared-runtime (an archive that uses the system's libstdc++ and libgcc)"
                                    if "libgcc_s.so.1" in extra else ""))
            symbols = s.run(["objdump", "-T", elf], capture=True).stdout
            for major, minor in re.findall(r"GLIBC_(\d+)\.(\d+)", symbols):
                newest = max(newest, (int(major), int(minor)))
        s.notes.append(f"needs glibc {newest[0]}.{newest[1]} or newer"
                       + (", and the system's libstdc++ (--shared-runtime)" if args.shared_runtime else ""))

    def archive_step(s: Step) -> None:
        out.mkdir(parents=True, exist_ok=True)
        path = out / archive_name
        if common.WINDOWS:
            with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
                for f in sorted(stage.rglob("*")):
                    z.write(f, f.relative_to(stage_root).as_posix())
        else:
            def normal(info: tarfile.TarInfo) -> tarfile.TarInfo:
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                info.mode = 0o755 if info.isdir() or info.mode & 0o111 else 0o644
                return info
            with tarfile.open(path, "w:gz") as t:
                t.add(stage, arcname=top, filter=normal)
        digest = common.sha256_of(path)
        (out / (archive_name + ".sha256")).write_text(f"{digest}  {archive_name}\n", encoding="ascii", newline="\n")
        s.notes.append(f"{path.relative_to(common.ROOT) if path.is_relative_to(common.ROOT) else path}, "
                       f"{path.stat().st_size / 1e6:.1f} MB, sha256 {digest[:12]}...")

    steps = [("version", pkg_version.check_version)]
    if build_only is not None:
        steps += [("configure", configure), ("build", build_step), ("compiler", compiler_step), ("export", export_step)]
    elif prebuilt is not None:
        steps += [("compiler", compiler_step), ("python", python_step), ("stage", stage_step),
                  ("portable", portable_step), ("archive", archive_step)]
    else:
        if not args.no_build:
            steps += [("configure", configure), ("build", build_step)]
        else:
            for built in (launcher, can_bus_simulator, bridge, can_log_c,
                          *([] if common.WINDOWS else [socketcan_bridge])):
                if not built.is_file():
                    raise Usage(f"--no-build, and there is no {built}: build it first (without --no-build)")
        steps += [("compiler", compiler_step), ("python", python_step), ("stage", stage_step),
                  ("portable", portable_step), ("archive", archive_step)]
    print(f"package: tools {version} for {common.PLATFORM} (build {prebuilt or build})", flush=True)
    if not common.run_steps(args.tag, steps):
        print("package: FAILED")
        return 1
    print(f"package: ok {build_only if build_only is not None else out / archive_name}")
    return 0


def template_command(args: argparse.Namespace) -> int:
    version = pkg_version.project_version()
    out = Path(args.out).resolve()
    problems = pkg_version.version_problems(version)
    if problems:
        print("package: FAILED, the version disagrees:\n  " + "\n  ".join(problems))
        return 1
    sums: dict[str, str] = {}
    source = (common.ROOT / "template" / "get_tools.py").read_text(encoding="utf-8")
    for plat, suffix in (("linux-x86_64", ".tar.gz"), ("windows-x86_64", ".zip")):
        name = f"vehicle-sil-tools-{version}-{plat}{suffix}"
        path = out / name
        if not path.is_file():
            raise Usage(f"{path} is missing: the template archive pins the SHA-256 of both tools archives; put them "
                        "in the --out directory first (scripts/package.py tools on each platform)")
        sums[name] = common.sha256_of(path)
        source, n = re.subn(rf'(?m)^(    "{plat}": )""', rf'\1"{sums[name]}"', source)
        if n != 1:
            raise Usage(f'template/get_tools.py has no line `    "{plat}": "",` in SHA256 to fill in')
    client_package = out / common.client_package_path(version).name
    if not client_package.is_file():
        raise Usage(f"{client_package} is missing: the release carries the client library's npm package; copy it "
                    "there from build/gui-client/ (scripts/verify-web.py, or in gui/web: npm run pack:client)")
    sums[client_package.name] = common.sha256_of(client_package)
    top = f"vehicle-sil-template-{version}"
    path = out / f"{top}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        copy_template(Path(tmp) / top)
        (Path(tmp) / top / "get_tools.py").write_text(source, encoding="utf-8", newline="\n")
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted((Path(tmp) / top).rglob("*")):
                z.write(f, f.relative_to(tmp).as_posix())
    required_entries = [f"{top}/.gitignore", *(f"{top}/.agents/skills/{skill}/SKILL.md" for skill in common.USER_SKILLS)]
    with zipfile.ZipFile(path) as z:
        archived = set(z.namelist())
    missing = [entry for entry in required_entries if entry not in archived]
    if missing:
        path.unlink(missing_ok=True)
        print(f"package: FAILED, template archive missing expected dotfiles: {', '.join(missing)}", file=sys.stderr)
        return 1
    sums[path.name] = common.sha256_of(path)
    (out / "SHA256SUMS").write_text("".join(f"{h}  {n}\n" for n, h in sorted(sums.items())), encoding="ascii", newline="\n")
    print(f"package: ok {path} and {out / 'SHA256SUMS'} ({len(sums)} files)")
    return 0


__all__ = [
    "copy_template",
    "template_command",
    "tools_command",
]
