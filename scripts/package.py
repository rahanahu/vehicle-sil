#!/usr/bin/env python3
"""Make the prebuilt tools archive of vehicle-sil, check it as a user would use it, and make the template archive.

Commands:

  tools     the tools archive of this platform, build/dist/vehicle-sil-tools-<version>-<platform>.tar.gz (Linux) or .zip
            (Windows), and its .sha256. Steps:
              version    the version agrees everywhere (see the command version)
              configure  a Release build of vehicle_sil_launch with its control server (gRPC) in build/package-<platform>,
                         with VEHICLE_SIL_STATIC=ON: SIL Kit, the C++ runtime and gRPC (built here at the pinned
                         version, never a system one) linked into the launcher; SIL Kit and the C++ runtime into
                         the Ethernet bridge
              build      cmake --build --target vehicle_sil_launch vehicle_sil_ethernet_bridge (Linux: and
                         vehicle_sil_socketcan_bridge)
              compiler   the build was made with GCC (MinGW-w64 included): the archive this repository hands out is
                         not made with another compiler (anyone may build so for themselves)
              python     python/requirements.txt (uv export of the GUI server with gRPC, pinned with hashes from uv.lock),
                         python/requirements-control.txt (uv export of vehicle-sil-control[grpc], control-only, pinned
                         with hashes from uv.lock), and the gRPC stubs of the Control API (uv run ... python -m
                         vehicle_sil_control.generate)
              stage      bin/ (the launcher, the Ethernet bridge vehicle_sil_ethernet_bridge, on Linux the SocketCAN
                         bridge vehicle_sil_socketcan_bridge, the libraries they need, vehicle-sil-gui), python/ (vehicle_sil_gui with the
                         built screen, the timeline page of gui/timeline and the client library with the parts, vehicle_sil_control with the stubs), client/ (the bundled client library, the parts and
                         its npm package), gui_starter/ (examples/gui_starter: a screen of your own made of
                         parts, served with vehicle-sil-gui --web; the server serves the library and the parts to it under vsil/),
                         schema/, LICENSE, THIRD_PARTY_NOTICES.md, licenses/ (the license texts of what is inside),
                         README.md, VERSION. Windows: every DLL the executables load that is not Windows' own, found
                         with objdump, and the MSYS2 license files of their packages
              portable   the staged launcher runs with a PATH of the system's directories only, is this version, and
                         its version --json lists control-server; the staged bridge answers --describe and
                         --list-interfaces --json (a list, or the error library-missing where Npcap or libpcap is
                         not installed) and links no pcap library (it loads Npcap or libpcap at run time). Linux:
                         the executables need only the C library (no libstdc++, no other .so); prints the newest
                         glibc symbol version they use. Windows: every DLL they load is in bin/ or Windows' own
              archive    the archive and its .sha256
            The screen and the client library are built by scripts/verify-web.py (or in gui/web: npm ci, npm run build,
            npm run build:client, npm run pack:client); --web, --client and --client-package name them.
  verify    checks a tools archive as a user uses it, in a new empty directory: copies template/ there, unpacks the
            archive with the template's get_tools.py (--archive, its SHA-256), runs the launcher and the Ethernet
            bridge with a PATH of the system's directories only (nothing else may be needed), builds the template
            against this working tree (FETCHCONTENT_SOURCE_DIR_VEHICLE_SIL: no network for vehicle-sil), runs check,
            run and run --scenario with the archive's launcher, runs check --connect on the template with an
            Ethernet network added (the launcher finds the bridge next to it in bin/ and runs its --describe; no
            adapter is opened), checks stdlib-only `Launch`/`Serve` import (`python -S`) from the archive's `python/`,
            runs examples/launch_control/write_before_start.py with the archive's Python client and control-only
            `python/requirements-control.txt` against `run --control` (gRPC: the client's release check, write before
            the start, step, read back), and
            starts the archive's vehicle-sil-gui (its Python packages: uv run, which may download them; on Windows both the .cmd and the
            sh entry) and asks it: the launcher usable, the variables available, the built screen, the timeline
            page (timeline/) and the client files (vsil/), both without the token, a check of simulation.yaml; then starts it with --web gui_starter (the archive's starter screen) and gets its page
            and, from vsil/, the client library and the parts it loads, and api/app with the token. Keeps the directory when a step fails (--keep:
            always).
  template  build/dist/vehicle-sil-template-<version>.zip: template/ with the SHA-256 of both tools archives there
            filled into get_tools.py, and build/dist/SHA256SUMS of the archives and of the client library's npm
            package build/dist/vehicle-sil-gui-client-<version>.tgz (put there from build/gui-client), which the
            release carries on its own (npm install <its URL>).
  version   prints the version and checks that every place that names it agrees: CMakeLists.txt (the source:
            project VERSION and VEHICLE_SIL_VERSION_PRERELEASE, x.y.z or x.y.z-rc.<n>),
            gui/server/pyproject.toml, python/pyproject.toml, uv.lock (when present, PEP 440 form),
            gui/server/src/vehicle_sil_gui/__init__.py (__version__), python/vehicle_sil_control/__init__.py
            (__version__), template/get_tools.py (VERSION), the versions that template/README*.md name,
            template/CMakeLists.txt (GIT_TAG v<version>), examples/fetchcontent_consumer/CMakeLists.txt
            (VEHICLE_SIL_GIT_TAG "v<version>"), CHANGELOG.md (a heading "## [<version>] - Unreleased" or
            "## [<version>] - YYYY-MM-DD"). --expect v<version> also checks a tag, and that the heading has the
            release date. --check checks read-only (default); --sync updates the derived files and workspace versions
            in uv.lock from CMakeLists.txt and verifies uv.lock via uv lock --check --offline without modifying
            CHANGELOG.md (--dry-run previews).

The full output of each step goes to build/logs/<tag>-<step>.log; the summary shows one line per step and, for a
failed step, its first error lines and its log. Stops at the first failed step.

Exit codes: 0 done, 1 a step failed, 2 usage error (a missing tool or input). Requires Python 3.11+ (standard
library only), CMake, Ninja, a C++ compiler, uv, and on Windows the MSYS2 UCRT64 environment (gcc, objdump, pacman).
"""

from __future__ import annotations

import argparse
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

import job_summary
from _package import ModuleContext, bind_context
from _package import common as _common
from _package import deps as _deps
from _package import templates as _templates
from _package import tools as _tools
from _package import verify as _verify
from _package import version as _version

# Re-exported constants and exceptions (bound live via _CTX so monkeypatching works seamlessly).
ROOT = _common.ROOT
LOG_DIR = _common.LOG_DIR
DIST = _common.DIST
WINDOWS = _common.WINDOWS
PLATFORM = _common.PLATFORM
EXE = _common.EXE
LAUNCHER = _common.LAUNCHER
ETHERNET_BRIDGE = _common.ETHERNET_BRIDGE
SOCKETCAN_BRIDGE = _common.SOCKETCAN_BRIDGE
PCAP_LIBRARY = _common.PCAP_LIBRARY
LINE_CHARS = _common.LINE_CHARS
MAX_ERROR_LINES = _common.MAX_ERROR_LINES
ERROR = _common.ERROR
IMPLICIT_EXCLUDE = _common.IMPLICIT_EXCLUDE
UV_MANAGED = _common.UV_MANAGED

TIMELINE_PAGE = _common.TIMELINE_PAGE
TIMELINE_ELEMENT = _common.TIMELINE_ELEMENT
CLIENT_BUNDLES = _common.CLIENT_BUNDLES
PROTOCOL_SPECS = _common.PROTOCOL_SPECS
# Canonical schemas staged into schema/ of the tools archive (used by tools staging and archive verification).
ARCHIVE_SCHEMAS: dict[str, Path] = {
    "schema/dashboard.schema.json": ROOT / "gui" / "protocol" / "dashboard.schema.json",
    "schema/simulation.schema.json": ROOT / "schema" / "simulation.schema.json",
    "schema/scenario.schema.json": ROOT / "schema" / "scenario.schema.json",
    "schema/scenario-template.schema.json": ROOT / "schema" / "scenario-template.schema.json",
    "schema/run-request.schema.json": ROOT / "schema" / "run-request.schema.json",
    "schema/timeline.schema.json": ROOT / "schema" / "timeline.schema.json",
    "schema/control-metrics.schema.json": ROOT / "schema" / "control-metrics.schema.json",
}
# Canonical schemas copied into schema/ of the project template archive (and during `package.py verify`).
TEMPLATE_SCHEMAS: dict[str, Path] = {
    "simulation.schema.json": ROOT / "schema" / "simulation.schema.json",
    "scenario.schema.json": ROOT / "schema" / "scenario.schema.json",
    "scenario-template.schema.json": ROOT / "schema" / "scenario-template.schema.json",
    "run-request.schema.json": ROOT / "schema" / "run-request.schema.json",
    "dashboard.schema.json": ROOT / "gui" / "protocol" / "dashboard.schema.json",
}

GRPC_LICENSES = _deps.GRPC_LICENSES
SILKIT_LICENSES = _deps.SILKIT_LICENSES
RAPIDYAML = _deps.RAPIDYAML
LINUX_SYSTEM_LIBRARIES = _deps.LINUX_SYSTEM_LIBRARIES
MINGW_STATIC = _deps.MINGW_STATIC

PRERELEASE = _version.PRERELEASE
VERSION_IN_TEXT = _version.VERSION_IN_TEXT
WORKSPACE_LOCK_PACKAGES = _version.WORKSPACE_LOCK_PACKAGES
_LOCK_TABLE_HEADER_RE = _version._LOCK_TABLE_HEADER_RE
_LOCK_PACKAGE_HEADER_RE = _version._LOCK_PACKAGE_HEADER_RE
_LOCK_NAME_RE = _version._LOCK_NAME_RE
_LOCK_VERSION_RE = _version._LOCK_VERSION_RE

SH_WRAPPER = _templates.SH_WRAPPER
CMD_WRAPPER = _templates.CMD_WRAPPER
SOCKETCAN_ROW = _templates.SOCKETCAN_ROW
README_PYTHON_POSIX = _templates.README_PYTHON_POSIX
README_PYTHON_WINDOWS = _templates.README_PYTHON_WINDOWS
README = _templates.README

Usage = _common.Usage
StepFailed = _common.StepFailed

_CTX = ModuleContext(globals())


class Step(_common.Step):
    _ctx = _CTX


# Common helpers
first_errors = bind_context(_common.first_errors, _CTX)
run_steps = bind_context(_common.run_steps, _CTX)
python_versions = bind_context(_common.python_versions, _CTX)
client_package_path = bind_context(_common.client_package_path, _CTX)
names = bind_context(_common.names, _CTX)
need = bind_context(_common.need, _CTX)
sha256_of = bind_context(_common.sha256_of, _CTX)
copy_tree = bind_context(_common.copy_tree, _CTX)
built_with = bind_context(_common.built_with, _CTX)
minimal_path = bind_context(_common.minimal_path, _CTX)
run_json = bind_context(_common.run_json, _CTX)

# Version helpers and subcommand
project_version = bind_context(_version.project_version, _CTX)
text_versions = bind_context(_version.text_versions, _CTX)
pep440_version = bind_context(_version.pep440_version, _CTX)
uv_lock_problems = bind_context(_version.uv_lock_problems, _CTX)
_sync_uv_lock_text = bind_context(_version._sync_uv_lock_text, _CTX)
version_problems = bind_context(_version.version_problems, _CTX)
sync_versions = bind_context(_version.sync_versions, _CTX)
changelog_problems = bind_context(_version.changelog_problems, _CTX)
check_version = bind_context(_version.check_version, _CTX)
version_command = bind_context(_version.version_command, _CTX)

# ELF/PE dependency analysis and license collection
license_comments = bind_context(_deps.license_comments, _CTX)
elf_needed = bind_context(_deps.elf_needed, _CTX)
stage_linux_libraries = bind_context(_deps.stage_linux_libraries, _CTX)
pe_imports = bind_context(_deps.pe_imports, _CTX)
windows_system_dll = bind_context(_deps.windows_system_dll, _CTX)
stage_windows_dlls = bind_context(_deps.stage_windows_dlls, _CTX)
stage_grpc_licenses = bind_context(_deps.stage_grpc_licenses, _CTX)
stage_licenses = bind_context(_deps.stage_licenses, _CTX)
stage_msys2_licenses = bind_context(_deps.stage_msys2_licenses, _CTX)

# Tools and template subcommands
copy_template = bind_context(_tools.copy_template, _CTX)
tools_command = bind_context(_tools.tools_command, _CTX)
template_command = bind_context(_tools.template_command, _CTX)

# Verification helpers and subcommand
check_bridge_alone = bind_context(_verify.check_bridge_alone, _CTX)
check_socketcan_bridge_alone = bind_context(_verify.check_socketcan_bridge_alone, _CTX)
check_client_package_manifest = bind_context(_verify.check_client_package_manifest, _CTX)
verify_gui = bind_context(_verify.verify_gui, _CTX)
stop = bind_context(_verify.stop, _CTX)
verify_command = bind_context(_verify.verify_command, _CTX)


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="backslashreplace")
    parser = argparse.ArgumentParser(
        prog="scripts/package.py", description=__doc__.split("\n\n")[0],
        epilog=__doc__.split("\n\n", 1)[1] + "\nExamples:\n"
        "  scripts/verify-web.py --skip-e2e && scripts/package.py tools\n"
        "  scripts/package.py verify build/dist/vehicle-sil-tools-0.2.0-rc.1-linux-x86_64.tar.gz\n"
        "  scripts/package.py template            # after both tools archives are in build/dist/\n"
        "  scripts/package.py version --expect v0.2.0-rc.1\n",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    tools = sub.add_parser("tools", help="build and pack the tools archive of this platform")
    tools.add_argument("--build-dir", help=f"the build directory (default: build/package-{PLATFORM})")
    tools.add_argument("--no-build", action="store_true", help="pack the launcher already built there")
    tools.add_argument("--build-only", metavar="DIR",
                       help="only configure, build, check the compiler and export binaries/licenses to DIR")
    tools.add_argument("--prebuilt", metavar="DIR",
                       help="pack binaries and licenses exported by --build-only in DIR (skip configure and build)")
    tools.add_argument("--web", default=str(ROOT / "gui" / "web" / "dist" / "browser"),
                       help="the built screen (default: gui/web/dist/browser)")
    tools.add_argument("--client", default=str(ROOT / "build" / "gui-client" / "vehicle-sil-gui-client.mjs"),
                       help="the bundled client library (default: build/gui-client/vehicle-sil-gui-client.mjs); the parts are "
                            "vehicle-sil-gui-elements.mjs in the same directory")
    tools.add_argument("--client-package",
                       help="the client library's npm package (default: build/gui-client/vehicle-sil-gui-client-"
                            "<version>.tgz)")
    tools.add_argument("--timeline", default=str(ROOT / "build" / "gui-timeline" / "vehicle-sil-timeline.js"),
                       help="the bundled timeline element (default: build/gui-timeline/vehicle-sil-timeline.js)")
    tools.add_argument("--out", default=str(DIST), help="where the archive goes (default: build/dist)")
    tools.add_argument("--jobs", type=int, default=os.cpu_count() or 4, help="build jobs (default: the CPUs)")
    tools.add_argument("--cmake-arg", action="append", metavar="ARG", help="one more configure argument (repeatable)")
    tools.add_argument("--allow-missing-licenses", action="store_true",
                       help="Windows: only note a package without license files instead of failing (a local try only)")
    tools.add_argument("--shared-runtime", action="store_true",
                       help="Linux: VEHICLE_SIL_STATIC=OFF, libSilKit.so next to the launcher and the system's libstdc++ "
                            "(for a local try where no static libstdc++ is installed, not for a release)")
    tools.add_argument("--tag", default="package", help="prefix of the log names (default: package)")
    verify = sub.add_parser("verify", help="check a tools archive as a user uses it")
    verify.add_argument("archive", help="the tools archive of this platform")
    verify.add_argument("--keep", action="store_true", help="keep the directory it worked in")
    verify.add_argument("--cmake-arg", action="append", metavar="ARG",
                        help="one more configure argument for the template (repeatable)")
    verify.add_argument("--tag", default="package-verify", help="prefix of the log names (default: package-verify)")
    template = sub.add_parser("template", help="the template archive with the tools' SHA-256, and SHA256SUMS")
    template.add_argument("--out", default=str(DIST), help="where both tools archives are (default: build/dist)")
    version = sub.add_parser("version", help="print the version; check that every place agrees or sync from CMakeLists.txt")
    version.add_argument("--expect", metavar="TAG", help="also check that the tag is v<version>")
    version.add_argument("--check", action="store_true", help="check read-only that every place agrees (default)")
    version.add_argument("--sync", action="store_true",
                         help="sync derived files and uv.lock from CMakeLists.txt (preserves CHANGELOG.md)")
    version.add_argument("--dry-run", action="store_true", help="with --sync, preview updates without writing files")
    args = parser.parse_args()
    if platform.machine().lower() not in ("x86_64", "amd64") and args.command in ("tools", "verify"):
        print(f"package: error: only x86_64 is packaged (this is {platform.machine()})", file=sys.stderr)
        return 2
    try:
        return {"tools": tools_command, "verify": verify_command, "template": template_command,
                "version": version_command}[args.command](args)
    except Usage as e:
        print(f"package: error: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(job_summary.run(main))
