# SPDX-License-Identifier: MIT
"""Tools archive build/staging/packaging (`tools` subcommand) and template archive (`template` subcommand)."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import tarfile
import tempfile
import zipfile
from pathlib import Path

from . import ModuleContext, default_runtime
from .common import Step, StepFailed, Usage


def copy_template(into: Path, *, ctx: ModuleContext | None = None) -> None:
    rt = ctx or default_runtime()

    def ignore(directory: str, entries: list[str]) -> list[str]:
        top = Path(directory).resolve() == (rt.ROOT / "template").resolve()
        return [e for e in entries if e == "__pycache__" or (top and e in ("build", "bin", "tools", "schema"))]

    shutil.copytree(rt.ROOT / "template", into, ignore=ignore)
    schema_dir = into / "schema"
    schema_dir.mkdir(parents=True, exist_ok=True)
    for name, source in rt.TEMPLATE_SCHEMAS.items():
        shutil.copy2(source, schema_dir / name)


def tools_command(args: argparse.Namespace, *, ctx: ModuleContext | None = None) -> int:
    rt = ctx or default_runtime()
    if args.build_only and args.prebuilt:
        raise Usage("--build-only and --prebuilt cannot be used together")
    if args.no_build and (args.build_only or args.prebuilt):
        raise Usage("--no-build cannot be combined with --build-only or --prebuilt")
    version = rt.project_version()
    top, archive_name = rt.names(version)
    build = Path(args.build_dir).resolve() if args.build_dir else rt.ROOT / "build" / f"package-{rt.PLATFORM}"
    build_only = Path(args.build_only).resolve() if args.build_only else None
    prebuilt = Path(args.prebuilt).resolve() if args.prebuilt else None
    web = Path(args.web).resolve()
    client = Path(args.client).resolve()
    client_package = Path(args.client_package).resolve() if args.client_package else rt.client_package_path(version)
    timeline = Path(args.timeline).resolve()
    out = Path(args.out).resolve()
    stage_root = build / "stage"
    stage = stage_root / top
    launcher = build / "tools" / "launch" / rt.LAUNCHER
    bridge = build / "bridges" / "ethernet" / rt.ETHERNET_BRIDGE
    socketcan_bridge = build / "bridges" / "socketcan" / rt.SOCKETCAN_BRIDGE
    required_tools = []
    if not prebuilt:
        required_tools.append(("cmake", "configure and build"))
    if not build_only:
        required_tools.append(("uv", "the Python packages and stubs"))
    if not args.no_build and not prebuilt:
        required_tools.append(("ninja", "the build"))
    if rt.WINDOWS:
        if not prebuilt:
            required_tools += [("objdump", "the DLLs of the executables (MSYS2: binutils)"),
                               ("pacman", "the licenses of the DLLs")]
        else:
            required_tools.append(("objdump", "the DLLs of the executables (MSYS2: binutils)"))
    else:
        required_tools += [("readelf", "the libraries of the executables (binutils)"),
                           *([] if build_only else [("objdump", "the glibc versions the executables need (binutils)")])]
    for tool, why in required_tools:
        rt.need(tool, why)
    if not rt.WINDOWS and not args.shared_runtime and not args.no_build and not prebuilt:
        cxx = os.environ.get("CXX") or "g++"
        found = rt.subprocess.run([cxx, "-print-file-name=libstdc++.a"], capture_output=True, text=True).stdout.strip()
        if not Path(found).is_absolute():
            raise Usage(f"{cxx} has no static libstdc++ (libstdc++.a), which the archive links so that it runs on "
                        "other distributions: install it (Fedora: libstdc++-static; Debian and Ubuntu: it is in "
                        "libstdc++-<n>-dev), or pass --shared-runtime for an archive that needs the system's "
                        "libstdc++ (for a local try, not for a release)")
    bundles = [client, client.with_name(rt.CLIENT_BUNDLES[1])]  # the parts: next to the library, under their name
    web_licenses = web.parent / "3rdpartylicenses.txt"
    if not build_only:
        if not (web / "index.html").is_file() or not client.is_file() or not all(b.is_file() for b in bundles):
            raise Usage(f"the built screen ({web}/index.html) or the client library and the parts ({client} and "
                        f"{rt.CLIENT_BUNDLES[1]} next to it) are missing: build them "
                        "with scripts/verify-web.py --skip-e2e (or in gui/web: npm ci, npm run build, npm run build:client),"
                        " or name them with --web and --client")
        if client_package.name != rt.client_package_path(version).name or not client_package.is_file():
            raise Usage(f"the client library's npm package {rt.client_package_path(version).name} is missing ({client_package}):"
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
        for req in [prebuilt / "bin" / rt.LAUNCHER, prebuilt / "bin" / rt.ETHERNET_BRIDGE, prebuilt / "compiler.txt",
                    *([] if rt.WINDOWS else [prebuilt / "bin" / rt.SOCKETCAN_BRIDGE]),
                    *([] if not rt.WINDOWS else [prebuilt / "licenses" / "msys2" / "PACKAGES.txt"]),
                    *(prebuilt / "licenses" / "grpc" / rel for rel in rt.GRPC_LICENSES)]:
            if not req.is_file():
                raise Usage(f"--prebuilt {prebuilt}: missing {req} (make it with scripts/package.py tools --build-only)")

    def configure(s: Step) -> None:
        command = ["cmake", "-S", rt.ROOT, "-B", build, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release",
                   "-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON", "-DVEHICLE_SIL_BUILD_TESTS=OFF",
                   "-DVEHICLE_SIL_BUILD_EXAMPLES=OFF", "-DVEHICLE_SIL_BUILD_BENCHMARKS=OFF"]
        # Always the pinned gRPC built here and linked statically, never a system one (MSYS2's is DLLs that
        # need libstdc++-6.dll: a second C++ runtime next to the static one, and DLLs a user's PATH may mix up).
        command += ["-DCMAKE_DISABLE_FIND_PACKAGE_gRPC=ON"]
        if rt.WINDOWS:
            # BoringSSL without its assembly (it would need NASM): the control server's TLS is not a hot path.
            command += ["-DCMAKE_C_COMPILER=gcc", "-DCMAKE_CXX_COMPILER=g++", "-DOPENSSL_NO_ASM=ON"]
        else:
            command += ["-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON", "-DCMAKE_INSTALL_RPATH=$ORIGIN",
                        "-DgRPC_USE_SYSTEMD=OFF"]  # no systemd library
        # One executable: SIL Kit and the C++ runtime linked statically (VEHICLE_SIL_STATIC).
        command.append(f"-DVEHICLE_SIL_STATIC={'OFF' if args.shared_runtime else 'ON'}")
        command += args.cmake_arg or []
        # GCC 16's gcc implies gcc_s_asneeded where its g++ implies gcc_s, and CMake before 4.2.6 and 4.3.3 lists
        # the one the linker language does not imply (-lgcc_s_asneeded) for an executable of C and C++: the
        # launcher then needs libgcc_s.so.1 in spite of -static-libgcc (CMake issue 27796). CMake's own way to
        # leave a library out of what it detected (4.1 and newer; older ones do not read it, and a compiler that
        # has no such library is not touched). Not needed once every CMake in use has the fix.
        env = None
        if not rt.WINDOWS and not args.shared_runtime:
            excluded = [e for e in os.environ.get(rt.IMPLICIT_EXCLUDE, "").split(";") if e]
            env = dict(os.environ, **{rt.IMPLICIT_EXCLUDE: ";".join(dict.fromkeys(excluded + ["gcc_s_asneeded"]))})
        s.run(command, env=env)

    def build_step(s: Step) -> None:
        s.run(["cmake", "--build", build, "--target", "vehicle_sil_launch", "vehicle_sil_ethernet_bridge",
               *([] if rt.WINDOWS else [rt.SOCKETCAN_BRIDGE]), "--parallel", str(args.jobs)])

    python_dir = build / "python"
    protocol_dir = build / "protocol"

    def python_step(s: Step) -> None:
        shutil.rmtree(python_dir, ignore_errors=True)
        shutil.rmtree(protocol_dir, ignore_errors=True)
        python_dir.mkdir(parents=True)
        # What the GUI server and the client need, with gRPC; then what the stubs are made with.
        export = ["uv", "export", "--frozen", "--no-dev", "--no-emit-workspace", "--no-header", "--quiet"]
        requirements = s.run(export + ["--package", "vehicle-sil-gui", "--extra", "variables"],
                             cwd=rt.ROOT, capture=True).stdout
        (python_dir / "requirements.txt").write_text(
            "# The Python packages of the GUI server (vehicle_sil_gui) and of the Control API client\n"
            "# (vehicle_sil_control), pinned with hashes: uv run --with-requirements requirements.txt ...\n"
            "# or python -m pip install --require-hashes -r requirements.txt\n" + requirements, encoding="utf-8")
        control_requirements = s.run(export + ["--package", "vehicle-sil-control", "--extra", "grpc"],
                                     cwd=rt.ROOT, capture=True).stdout
        (python_dir / "requirements-control.txt").write_text(
            "# The Python packages of the Control API client (vehicle_sil_control.Control, gRPC only),\n"
            "# pinned with hashes: uv run --no-project --no-build --with-requirements requirements-control.txt ...\n"
            "# or python -m pip install --require-hashes -r requirements-control.txt\n"
            "# Launch and Serve use only the Python standard library and need no packages (`python -S`).\n"
            + control_requirements, encoding="utf-8")
        generator = s.run(export + ["--only-group", "control"], cwd=rt.ROOT, capture=True).stdout
        (build / "generator-requirements.txt").write_text(generator, encoding="utf-8")
        env = dict(os.environ, PYTHONPATH=str(rt.ROOT / "python"))
        s.run(["uv", "run", "--quiet", "--no-project", "--no-build", *rt.UV_MANAGED, "--python", rt.python_versions(),
               "--with-requirements", build / "generator-requirements.txt", "python", "-P", "-m", "vehicle_sil_control.generate",
               "--out", python_dir / "_generated"], cwd=build, env=env)
        gui_env = dict(os.environ, PYTHONPATH=os.pathsep.join([str(rt.ROOT / "gui" / "server" / "src"), str(rt.ROOT / "python")]))
        s.run(["uv", "run", "--quiet", "--no-project", "--no-build", *rt.UV_MANAGED, "--python", rt.python_versions(),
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
                    if not rt.WINDOWS:
                        dst.chmod(0o755)
            if rt.WINDOWS:
                (stage / "bin" / "vehicle-sil-gui.cmd").write_text(
                    rt.CMD_WRAPPER.replace("@PYTHON@", rt.python_versions()).replace("\n", "\r\n"),
                    encoding="ascii", newline="")
            else:
                libs = sorted(f.name for f in (stage / "bin").glob("*.so*"))
                s.notes.append("bundled " + ", ".join(libs) if libs else "the executables need no library of their own")
            bundled = []
        else:
            shutil.copy2(launcher, stage / "bin")
            shutil.copy2(bridge, stage / "bin")
            if not rt.WINDOWS:
                shutil.copy2(socketcan_bridge, stage / "bin")
            if rt.WINDOWS:
                bundled = rt.stage_windows_dlls(s, [launcher, bridge], stage / "bin")
                (stage / "bin" / "vehicle-sil-gui.cmd").write_text(
                    rt.CMD_WRAPPER.replace("@PYTHON@", rt.python_versions()).replace("\n", "\r\n"),
                    encoding="ascii", newline="")
            else:
                bundled = rt.stage_linux_libraries(s, [launcher, bridge, socketcan_bridge], build, stage / "bin")
        wrapper = stage / "bin" / "vehicle-sil-gui"
        wrapper.write_text(rt.SH_WRAPPER.replace("@PYTHON@", rt.python_versions()), encoding="ascii", newline="\n")
        wrapper.chmod(0o755)
        py = stage / "python"
        rt.copy_tree(rt.ROOT / "gui" / "server" / "src" / "vehicle_sil_gui", py / "vehicle_sil_gui")
        shutil.copytree(web, py / "vehicle_sil_gui" / "web")
        (py / "vehicle_sil_gui" / "client").mkdir()
        for bundle, name in zip(bundles, rt.CLIENT_BUNDLES):
            shutil.copy2(bundle, py / "vehicle_sil_gui" / "client" / name)
        (py / "vehicle_sil_gui" / "timeline").mkdir()
        for name in rt.TIMELINE_PAGE:
            src = timeline if name == "vehicle-sil-timeline.js" else rt.ROOT / "gui" / "timeline" / name
            shutil.copy2(src, py / "vehicle_sil_gui" / "timeline" / name)
        rt.copy_tree(rt.ROOT / "python" / "vehicle_sil_control", py / "vehicle_sil_control")
        shutil.copytree(python_dir / "_generated", py / "vehicle_sil_control" / "_generated")
        shutil.copy2(python_dir / "requirements.txt", py / "requirements.txt")
        shutil.copy2(python_dir / "requirements-control.txt", py / "requirements-control.txt")
        (stage / "client").mkdir()
        shutil.copy2(client, stage / "client" / "vehicle-sil-gui-client.mjs")
        shutil.copy2(bundles[1], stage / "client" / rt.CLIENT_BUNDLES[1])
        shutil.copy2(client_package, stage / "client" / client_package.name)
        for name in rt.TIMELINE_ELEMENT:
            src = timeline if name == "vehicle-sil-timeline.js" else rt.ROOT / "gui" / "timeline" / name
            shutil.copy2(src, stage / "client" / name)
        shutil.copytree(rt.ROOT / "examples" / "gui_starter", stage / "gui_starter",
                        ignore=shutil.ignore_patterns(".*"))
        (stage / "schema").mkdir()
        for dst_rel, src in rt.ARCHIVE_SCHEMAS.items():
            shutil.copy2(src, stage / dst_rel)
        for rel in rt.PROTOCOL_SPECS:
            dst = stage / "protocol" / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(protocol_dir / rel, dst)
        shutil.copy2(rt.ROOT / "LICENSE", stage)
        shutil.copy2(rt.ROOT / "THIRD_PARTY_NOTICES.md", stage)
        rt.stage_licenses(s, build, stage / "licenses", web_licenses, bundled, args.allow_missing_licenses,
                          prebuilt=prebuilt)
        socketcan_row = "" if rt.WINDOWS else rt.SOCKETCAN_ROW
        python_usage = (rt.README_PYTHON_WINDOWS if rt.WINDOWS else rt.README_PYTHON_POSIX).format(
            python_versions=rt.python_versions(),
        )
        (stage / "README.md").write_text(rt.README.format(version=version, platform=rt.PLATFORM, exe=rt.EXE,
                                                          socketcan_row=socketcan_row, python_usage=python_usage,
                                                          cmd=" (`.cmd` from the Command Prompt)" if rt.WINDOWS else ""),
                                         encoding="utf-8")
        (stage / "VERSION").write_text(version + "\n", encoding="ascii")

    def compiler_step(s: Step) -> None:
        # What this repository hands out is built with GCC (MinGW-w64 included): the C++ runtime linked into
        # the launcher is passed on under the GCC Runtime Library Exception, which was checked for GCC only.
        # Anyone may build with another compiler; the released archive is the thing that must not be.
        found = (prebuilt / "compiler.txt").read_text(encoding="ascii").strip() if prebuilt is not None else rt.built_with(build)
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
        shutil.copy2(launcher, bin_out)
        shutil.copy2(bridge, bin_out)
        if not rt.WINDOWS:
            shutil.copy2(socketcan_bridge, bin_out)
        if rt.WINDOWS:
            bundled = rt.stage_windows_dlls(s, [launcher, bridge], bin_out)
            rt.stage_msys2_licenses(s, build_only / "licenses" / "msys2", bundled, args.allow_missing_licenses)
        else:
            rt.stage_linux_libraries(s, [launcher, bridge, socketcan_bridge], build, bin_out)
        (build_only / "compiler.txt").write_text((rt.built_with(build) or "") + "\n", encoding="ascii")
        rt.stage_grpc_licenses(build, build_only / "licenses" / "grpc")
        s.notes.append(str(build_only))

    def portable_step(s: Step) -> None:
        # The staged launcher, with a PATH of the system's directories only: it finds its libraries next to it.
        p = s.run([stage / "bin" / launcher.name, "version", "--json"], env=dict(os.environ, PATH=rt.minimal_path()),
                  capture=True)
        info = json.loads(p.stdout)
        if info.get("vehicle_sil") != version:
            raise StepFailed(f"the launcher says vehicle-sil {info.get('vehicle_sil')}, not {version}: configure again")
        if "control-server" not in info.get("features", []):
            raise StepFailed("the launcher has no control server (features without control-server): gRPC was not "
                             "built in; see the configure log")
        imports = rt.pe_imports(s, stage / "bin" / rt.ETHERNET_BRIDGE) if rt.WINDOWS else rt.elf_needed(
            s, stage / "bin" / rt.ETHERNET_BRIDGE)
        linked = [n for n in imports if rt.PCAP_LIBRARY.match(n)]
        if linked:
            raise StepFailed(f"{rt.ETHERNET_BRIDGE} links {', '.join(linked)}: it is to load the pcap library at run "
                             "time (libs/eth_link/src/pcap), so that it starts where Npcap or libpcap is not "
                             "installed and the archive holds none of their files; load it there instead of linking it")
        s.notes.append(rt.check_bridge_alone(s, stage / "bin" / rt.ETHERNET_BRIDGE, version))
        if not rt.WINDOWS:
            s.notes.append(rt.check_socketcan_bridge_alone(s, stage / "bin" / rt.SOCKETCAN_BRIDGE, version))
        if rt.WINDOWS:
            missing = [f"{pe.name} needs {dll}" for pe in sorted((stage / "bin").glob("*.[de][lx][le]"))
                       for dll in rt.pe_imports(s, pe)
                       if not (stage / "bin" / dll).is_file() and not rt.windows_system_dll(dll)]
            if missing:
                raise StepFailed("DLLs neither in bin/ nor Windows' own: " + ", ".join(missing))
            dlls = sorted(f.name for f in (stage / "bin").glob("*.dll"))
            if dlls:
                # Users put bin/ on PATH: their ECUs would load these instead of their own toolchain's.
                raise StepFailed(f"bin/ holds DLLs ({', '.join(dlls)}): the launcher is to be one executable "
                                 "(VEHICLE_SIL_STATIC, gRPC built here), since bin/ goes on the users' PATH")
            s.notes.append("no DLL in bin/")
            return
        newest = (0, 0)
        for elf in [stage / "bin" / rt.LAUNCHER, stage / "bin" / rt.ETHERNET_BRIDGE, stage / "bin" / rt.SOCKETCAN_BRIDGE,
                    *sorted((stage / "bin").glob("*.so*"))]:
            needed = rt.elf_needed(s, elf)
            allowed = rt.LINUX_SYSTEM_LIBRARIES | ({"libstdc++.so.6", "libgcc_s.so.1"} if args.shared_runtime else set())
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
        if rt.WINDOWS:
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
        digest = rt.sha256_of(path)
        (out / (archive_name + ".sha256")).write_text(f"{digest}  {archive_name}\n", encoding="ascii")
        s.notes.append(f"{path.relative_to(rt.ROOT) if path.is_relative_to(rt.ROOT) else path}, "
                       f"{path.stat().st_size / 1e6:.1f} MB, sha256 {digest[:12]}...")

    steps = [("version", rt.check_version)]
    if build_only is not None:
        steps += [("configure", configure), ("build", build_step), ("compiler", compiler_step), ("export", export_step)]
    elif prebuilt is not None:
        steps += [("compiler", compiler_step), ("python", python_step), ("stage", stage_step),
                  ("portable", portable_step), ("archive", archive_step)]
    else:
        if not args.no_build:
            steps += [("configure", configure), ("build", build_step)]
        else:
            for built in (launcher, bridge):
                if not built.is_file():
                    raise Usage(f"--no-build, and there is no {built}: build it first (without --no-build)")
        steps += [("compiler", compiler_step), ("python", python_step), ("stage", stage_step),
                  ("portable", portable_step), ("archive", archive_step)]
    print(f"package: tools {version} for {rt.PLATFORM} (build {prebuilt or build})", flush=True)
    if not rt.run_steps(args.tag, steps):
        print("package: FAILED")
        return 1
    print(f"package: ok {build_only if build_only is not None else out / archive_name}")
    return 0


def template_command(args: argparse.Namespace, *, ctx: ModuleContext | None = None) -> int:
    rt = ctx or default_runtime()
    version = rt.project_version()
    out = Path(args.out).resolve()
    problems = rt.version_problems(version)
    if problems:
        print("package: FAILED, the version disagrees:\n  " + "\n  ".join(problems))
        return 1
    sums: dict[str, str] = {}
    source = (rt.ROOT / "template" / "get_tools.py").read_text(encoding="utf-8")
    for plat, suffix in (("linux-x86_64", ".tar.gz"), ("windows-x86_64", ".zip")):
        name = f"vehicle-sil-tools-{version}-{plat}{suffix}"
        path = out / name
        if not path.is_file():
            raise Usage(f"{path} is missing: the template archive pins the SHA-256 of both tools archives; put them "
                        "in the --out directory first (scripts/package.py tools on each platform)")
        sums[name] = rt.sha256_of(path)
        source, n = re.subn(rf'(?m)^(    "{plat}": )""', rf'\1"{sums[name]}"', source)
        if n != 1:
            raise Usage(f'template/get_tools.py has no line `    "{plat}": "",` in SHA256 to fill in')
    client_package = out / rt.client_package_path(version).name
    if not client_package.is_file():
        raise Usage(f"{client_package} is missing: the release carries the client library's npm package; copy it "
                    "there from build/gui-client/ (scripts/verify-web.py, or in gui/web: npm run pack:client)")
    sums[client_package.name] = rt.sha256_of(client_package)
    top = f"vehicle-sil-template-{version}"
    path = out / f"{top}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        rt.copy_template(Path(tmp) / top)
        (Path(tmp) / top / "get_tools.py").write_text(source, encoding="utf-8", newline="\n")
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted((Path(tmp) / top).rglob("*")):
                z.write(f, f.relative_to(tmp).as_posix())
    sums[path.name] = rt.sha256_of(path)
    (out / "SHA256SUMS").write_text("".join(f"{h}  {n}\n" for n, h in sorted(sums.items())), encoding="ascii")
    print(f"package: ok {path} and {out / 'SHA256SUMS'} ({len(sums)} files)")
    return 0


__all__ = [
    "copy_template",
    "template_command",
    "tools_command",
]
