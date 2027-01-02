# Building and integrating vehicle-sil

[日本語](ja/build.md)

This page explains how to build vehicle-sil itself and how to include vehicle-sil in your own CMake project.

| Goal | Section |
|---|---|
| Build the repository and run the tests | [Requirements](#requirements), [Build vehicle-sil itself](#build-vehicle-sil-itself) |
| Use the tools without building them | [Prebuilt tools](#prebuilt-tools) |
| Use vehicle-sil from your own CMake project | [Use from another project (FetchContent)](#use-from-another-project-fetchcontent) |
| Ship an ECU as a single executable that needs no other files | [Build a single executable (`VEHICLE_SIL_STATIC`)](#build-a-single-executable-vehicle_sil_static) |

## Requirements

| Requirement | Used for | Linux | Windows |
|---|---|---|---|
| Compiler | Every build | GCC (default) or Clang with C++20 support | MinGW-w64 GCC of MSYS2 UCRT64 |
| CMake 3.21 or later, Ninja | Every build | Distribution packages | MSYS2 packages |
| Git | Cloning, and applying the patches to SIL Kit | Distribution package | MSYS2 package |
| Python 3.11 or later with PyYAML | Building the tests and examples, generating typed messages | Install with [uv](https://docs.astral.sh/uv/) (recommended) | MSYS2 packages |
| Python 3.11 or later with grpcio, grpcio-tools and protobuf | The Python client of the Control API and the browser GUI server | Install with uv (recommended) | MSYS2 packages (CTest) / uv-managed Windows CPython (GUI and Control API) |

To build the Control Server and pull in gRPC with FetchContent, you need CMake 3.28 or later (see "gRPC and Protocol Buffers (Control Server, optional)" in [dependencies.md](dependencies.md#grpc-and-protocol-buffers-control-server-optional)).

### Compiler policy (MSVC unsupported) and process boundaries

**MSVC (Visual Studio C++ compiler) is officially unsupported** for building vehicle-sil libraries and C++ ECU executables. Supported toolchains are GCC and Clang on Linux, and MinGW-w64 GCC (MSYS2 UCRT64) on Windows.

However, vehicle-sil components communicate across **OS process boundaries** using wire and IPC protocols rather than in-process C++ ABI linking:

| Boundary | Protocol / Format | What it enables |
|---|---|---|
| Participants (`ecu_main`, bridges, external models) ↔ `vehicle_sil_launch` | SIL Kit (TCP / domain sockets) | Separate processes—including existing Windows/MSVC models using SIL Kit directly (`manual: true`, `describe: false`)—can join the same simulation without linking vehicle-sil's C++ libraries. |
| External tools / scripts ↔ `vehicle_sil_launch --control` | gRPC / Protocol Buffers | Any language or compiler with gRPC can control virtual time and ECU variables across the process boundary. |
| Launchers / GUI server ↔ `vehicle_sil_launch` | CLI, `--describe` JSON, Events v4 NDJSON | Language- and compiler-independent subprocess integration (`vehicle_sil_launch` in `vehicle-sil-tools-*-windows-x86_64.zip` is a standalone static MinGW executable with no runtime DLL dependencies). |
| Custom screens / tools ↔ `vehicle-sil-gui` | HTTP / WebSocket | Browser and Node.js clients integrate without C++ toolchains. |

After you clone, run `scripts/doctor.py` to see whether everything is in place. The script changes nothing; for anything missing, it prints how to install it.

### Python (uv)

`pyproject.toml`, `.python-version` and `uv.lock` at the repository root pin the Python version and the Python packages. With [uv](https://docs.astral.sh/uv/), the commands below install the development Python and all packages into `.venv`. If the computer does not have the Python version in `.python-version`, uv downloads it.

```sh
uv sync                        # everything (the default dev group)
uv sync --only-group codegen   # typed message generation only (PyYAML)
uv sync --only-group control   # Control API client only (grpcio, grpcio-tools, protobuf)
uv sync --only-group gui       # browser GUI server and tests (includes grpcio, protobuf, grpcio-tools)
```

`--only-group` removes the packages of the other groups from `.venv`. For example, after `uv sync --only-group control`, you cannot use `.venv` to generate typed messages. If in doubt, run `uv sync`.

Which Python CMake uses depends on how you build (see "How Python is found" in [dependencies.md](dependencies.md#how-python-is-found)).

| Build | Python that CMake uses |
|---|---|
| On Linux, with vehicle-sil as the top-level project (`.venv` has the required packages) | The Python in `.venv`, first. You do not need to activate the environment or name the Python. |
| The same build, without `.venv` or without the required packages | The one that `find_package(Python3)` finds. |
| A consumer's build that includes vehicle-sil with FetchContent or similar | Not the `.venv` of vehicle-sil. |
| A Windows build | Not the `.venv` of vehicle-sil. |

When you change the Python packages, update `uv.lock` with `uv lock` and commit both `pyproject.toml` and `uv.lock`. `uv sync --locked` fails if `uv.lock` does not match `pyproject.toml`.

To check the Python code with the oldest supported version (3.11) and with the version in `.python-version`, run `scripts/verify-python.py` (no C++ build needed). On 3.11, it also runs with exactly the lower bounds of the packages in `pyproject.toml`, so the lower bounds are versions that the tests have run on.

Without uv, you can install the packages listed in `[dependency-groups]` of `pyproject.toml` with pip.

### Python and Node.js version requirements

| Tool | Requirement | Rationale & verification |
|---|---|---|
| Python (repository, GUI, Control API, codegen) | `>= 3.11` (`pyproject.toml`; `.python-version` pins `3.14`) | Scripts and tests rely on Python 3.11+ standard library features (such as `tomllib`) and typing syntax. CI (`scripts/verify-python.py`) verifies both `3.11` (with the exact lower-bound dependency versions in `pyproject.toml`) and the pinned `.python-version` (`3.14`). |
| Python (`template/get_tools.py` only) | `>= 3.9` (standard library only) | Template users only need Python 3.9+ to unpack prebuilt tools, though running `vehicle-sil-gui` or `vehicle_sil_control` requires `3.11`–`3.14` (via `uv`). |
| Node.js & npm (building `gui/web` and `gui/client` only) | Node.js `^24.15.0 \|\| ^26.0.0` (`gui/web/.nvmrc`: `24`), npm `>= 11.12.1` | Required by Angular 22, TypeScript 6, Vitest 5, and Playwright (`gui/web/package.json`). `gui/web/.npmrc` sets `engine-strict=true` so `npm ci` stops outside this range, matching the Node 24 Active LTS environment in CI. Using prebuilt GUI screens requires no Node.js. |

### Windows Python and `uv` matrix

On Windows, CMake code generation / CTest and the browser GUI / Control API use **two separate Python installations** (`cmake/VehicleSilPython.cmake` intentionally skips `.venv` on Windows):

| Task on Windows | Python used | Packages / setup | Why |
|---|---|---|---|
| CMake build (`vehicle_sil_add_j1939_codec`), CTest schema & Control API tests | MSYS2 UCRT64 Python (`mingw-w64-ucrt-x86_64-python`) | `pacman -S mingw-w64-ucrt-x86_64-python-yaml` (plus `-python-jsonschema`, `-python-grpcio`, `-python-grpcio-tools` for tests) | MinGW CMake/CTest runs inside the MSYS2 UCRT64 environment; Windows `uv` `.venv` holds standard Windows CPython, which is not verified for MinGW builds. |
| Browser GUI (`vehicle-sil-gui`), `vehicle_sil_control` with gRPC, `scripts/verify-python.py` | Standard Windows CPython managed by `uv` (`mingw-w64-ucrt-x86_64-uv` or Windows `uv`) | `uv sync` (repository) or `uv run ...` (prebuilt tools) | Prebuilt PyPI wheels (`aiohttp`, `pydantic-core`, `grpcio`) target standard Windows CPython and cannot be installed into MSYS2 Python. |
| Template `get_tools.py` | Either MSYS2 Python or Windows Python (`>= 3.9`) | None (standard library only) | Runs everywhere; prints the `PATH` line matching the shell it was invoked from. |
| GUI web build & tests (`scripts/verify-web.py`) | Windows Python (python.org or MSYS2) + Windows Node.js | `npm --prefix gui/web ci` | Uses the Windows build of Node.js (`^24.15.0 \|\| ^26.0.0`) and Chromium. |

## Build vehicle-sil itself

A fresh clone does not have the SIL Kit patches (`patches/sil-kit/`) applied. `cmake --preset …` applies them during the configure step to a copy inside the build directory; `external/sil-kit` stays as upstream has it. The line `vehicle-sil: sil-kit (…) + … patch(es) … -> …` in the configure output shows the commit used, the patches applied and the location of the copy.

### Linux

On WSL, clone and build on the WSL Linux filesystem (for example under `~/`) rather than a mounted Windows drive such as `/mnt/c` (the 9p filesystem is much slower for builds), and do not share one working tree or `node_modules` between Windows and WSL.

```sh
git clone --recursive https://github.com/rahanahu/vehicle-sil.git
cd vehicle-sil
scripts/doctor.py                      # prints one line per requirement: is it in place?
uv sync                                # installs the Python packages that the build uses
cmake --preset linux-gcc-debug
cmake --build --preset linux-gcc-debug
ctest --preset linux-gcc-debug
```

In the 3 commands that name `linux-gcc-debug`, you can replace it with any preset below. "[Build from the repository](../README.md#build-from-the-repository)" in the README uses `linux-gcc-control`.

| Preset | Contents | Additional requirements |
|---|---|---|
| `linux-gcc-debug`, `linux-gcc-release` | GCC (Debug / Release) | None |
| `linux-clang-debug` | Clang (Debug) | None |
| `linux-clang-asan`, `linux-clang-tsan` | Clang Debug with AddressSanitizer + UBSan, or with ThreadSanitizer | None |
| `linux-gcc-asan`, `linux-gcc-tsan` | GCC Debug with sanitizers | The packages `libasan`, `libubsan` and `libtsan` |
| `linux-gcc-static` | Release with `VEHICLE_SIL_STATIC=ON` ("Build a single executable (`VEHICLE_SIL_STATIC`)" below) | A static libstdc++ (`libstdc++-static` on Fedora) |
| `linux-gcc-control` | GCC Debug with `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON` and `VEHICLE_SIL_FAULT_INJECTION=ON` (tests only) | If the computer has no gRPC: CMake 3.28 or later, and Git and a network connection for the first configure |

`linux-gcc-control` also builds the Control Server and its tests (see "Build" in [control-api.md](control-api.md#build)). The browser GUI (`vehicle-sil-gui` and `scripts/run-gui.py`) requires a Control Server build (`linux-gcc-control` on Linux; `windows-mingw-control` on Windows MSYS2 UCRT64); non-GUI launcher presets keep the Control Server optional. If CMake does not find gRPC, it pulls in a pinned version with FetchContent and builds it. The tests of the Python client are registered only if a Python with grpcio and grpcio-tools is available (`uv sync`).

`scripts/verify.py --linux` runs the 5 default presets (`linux-gcc-debug`, `linux-gcc-release`, `linux-clang-debug`, `linux-clang-asan`, `linux-clang-tsan`) marked in `CMakePresets.json`; it does not include `linux-gcc-static`, `linux-gcc-asan`, `linux-gcc-tsan` or `linux-gcc-control`. Run them by name, or pass `--all-linux` for every Linux preset.

The tests of the ThreadSanitizer presets suppress only reports known to be false positives. The suppressions are in `cmake/tsan-suppressions.txt`, each with its reason.

`-DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON` turns warnings in vehicle-sil's own targets into errors.

Before you commit, you can check with `scripts/verify.py --linux` (see "Verification and scripts" in [AGENTS.md](../AGENTS.md#verification-and-scripts)).

### Windows (MSYS2 UCRT64)

On Windows, choose one of two workflows:

| Workflow | Where C++ builds run | Where tools, Python, and GUI run |
|---|---|---|
| **Prebuilt ZIP + template** (`vehicle-sil-tools-*-windows-x86_64.zip` + `vehicle-sil-template-*.zip`) | MSYS2 UCRT64 (or standalone UCRT64 MinGW-w64 on `PATH`) for `cmake --preset windows` / `cmake --build --preset windows` | Normal PowerShell (`uv run --no-project python get_tools.py`, adding `tools/current/bin` to `PATH`, `vehicle_sil_launch`, `vehicle-sil-control`, `vehicle-sil-gui`) |
| **Self-build from this repository** | MSYS2 UCRT64 shell (`cmake`, Ninja, `ctest`) | Normal PowerShell (`uv sync`, `npm --prefix gui/web ci`, `npm --prefix gui/web run build`, `vehicle_sil_launch`, `scripts/run-gui.py`) |

For the **self-build** workflow, build with the GCC of MSYS2 (MinGW-w64, UCRT variant). Run the C++ configure, build, and CTest steps in the MSYS2 "UCRT64" shell: a bash with this GCC, CMake, and Ninja in `PATH`.

First, in PowerShell or the Command Prompt, install MSYS2 and open the UCRT64 shell:

```powershell
winget install MSYS2.MSYS2
C:\msys64\msys2_shell.cmd -ucrt64 -defterm -here -no-start
```

The second line opens the UCRT64 shell in the current terminal and the current directory. The "MSYS2 UCRT64" entry in the Start menu opens the same shell. If `echo $MSYSTEM` prints `UCRT64`, you are in the right shell. Run the `pacman`, `cmake`, and `ctest` steps below in this **MSYS2 UCRT64** shell (include `mingw-w64-ucrt-x86_64-grpc` when building `windows-mingw-control` for the Control Server and browser GUI):

```sh
pacman -S --needed git mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-ninja \
  mingw-w64-ucrt-x86_64-python mingw-w64-ucrt-x86_64-python-yaml mingw-w64-ucrt-x86_64-grpc
git clone --recursive https://github.com/rahanahu/vehicle-sil.git
cd vehicle-sil
cmake --preset windows-mingw-control
cmake --build --preset windows-mingw-control
ctest --preset windows-mingw-control
```

Switch back to **normal PowerShell** (at the repository root) for `uv sync`, building the web front end, and running `vehicle_sil_launch` or the GUI (built executables carry their runtime DLLs next to them and start outside MSYS2):

```powershell
uv sync
npm --prefix gui/web ci
npm --prefix gui/web run build
uv run --no-project python scripts/run-gui.py
```

(If you do not need the Control Server or browser GUI, you can use `windows-mingw-release` or `windows-mingw-debug` in the UCRT64 shell instead of `windows-mingw-control` and omit `mingw-w64-ucrt-x86_64-grpc`.)

There are 4 Windows presets (all use MinGW-w64 GCC and Ninja):

| Preset | Build type | Options | Additional requirements |
|---|---|---|---|
| `windows-mingw-debug` | Debug | Default shared SIL Kit & runtime DLLs | MSYS2 UCRT64 toolchain + `python` + `python-yaml` |
| `windows-mingw-release` | Release | Default shared SIL Kit & runtime DLLs | MSYS2 UCRT64 toolchain + `python` + `python-yaml` |
| `windows-mingw-static` | Release | `VEHICLE_SIL_STATIC=ON` (0 runtime DLLs) | MSYS2 UCRT64 toolchain + `python` + `python-yaml` |
| `windows-mingw-control` | Debug | `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`, `VEHICLE_SIL_FAULT_INJECTION=ON` | `mingw-w64-ucrt-x86_64-grpc` (or CMake 3.28+ with Git and network to build gRPC with FetchContent) |

To build ECUs with the project template without installing MSYS2 (using a standalone UCRT64 MinGW-w64 GCC, CMake, Ninja, Git, and `uv run --no-project python get_tools.py`), see [template/README.md](../template/README.md).

Where executables find the DLLs they load:

| Build | DLL behavior (`vehicle_sil_copy_runtime_dlls(<target>)`) |
|---|---|
| Non-static MinGW (`VEHICLE_SIL_STATIC=OFF`, default) | `POST_BUILD` copies both `SilKit.dll` (or `SilKitd.dll`) and the active toolchain's MinGW runtime DLLs (`libstdc++-6.dll`, `libgcc_s_{seh,dw2,sjlj}-1.dll` — `libgcc_s_seh-1.dll` on UCRT64 x86_64 — and `libwinpthread-1.dll` for GCC; `libc++.dll`, `libunwind.dll`, and `libwinpthread-1.dll` for Clang, not yet verified on Windows CI) next to each executable (`cmake/VehicleSilHelpers.cmake` / `cmake/VehicleSilCopyDlls.cmake` with a process lock for parallel Ninja builds). Built executables start outside the UCRT64 shell (e.g., PowerShell or `vehicle_sil_launch`) without adding `C:\msys64\ucrt64\bin` to `PATH`. |
| Static (`VEHICLE_SIL_STATIC=ON`, e.g., `windows-mingw-static`) | SIL Kit and the MinGW/C++ runtime are linked statically; `vehicle_sil_copy_runtime_dlls()` copies **0 DLLs**. |

The verified Windows MinGW configuration is **MSYS2 UCRT64 GCC** (tested in Windows CI with a stripped `PATH`). Clang-MinGW runtime DLL copying (`libc++.dll` / `libunwind.dll`, or `libstdc++` resolved via `--target` / `--sysroot`) is implemented in the CMake helpers, but it is **not yet verified end-to-end on native Windows CI** (planned follow-up).

If an executable still fails to start on Windows without printing anything:

| Exit code | Cause | How to diagnose & fix |
|---|---|---|
| `0xC0000135` | A required DLL was not found. | Confirm `vehicle_sil_copy_runtime_dlls(<target>)` is called for the target (or build with `VEHICLE_SIL_STATIC=ON`). For `vehicle_sil_vector_xl_bridge.exe`, a local source build copies `vxlapi64.dll` next to the executable automatically when present in the matched XL Driver Library SDK (see "[Build](bridges.md#build)" in bridges.md). To place `vehicle_sil_vector_xl_bridge.exe` next to prebuilt `vehicle_sil_launch.exe` (or copy it to another PC), build it with `windows-mingw-static` (`cmake --preset windows-mingw-static` and `cmake --build --preset windows-mingw-static --target vehicle_sil_vector_xl_bridge`) so only `vxlapi64.dll` (from `System32` or your Vector SDK/driver) is needed; a non-static build (`windows-mingw-release` / `windows-mingw-control`) also needs its sibling `SilKit.dll` and MinGW runtime DLLs in its own build directory and must not be mixed into prebuilt `tools/current/bin/`. |
| `0xC0000139` | An incompatible MinGW/GCC runtime DLL was loaded (for example, stale DLLs next to the executable or mismatched DLLs on `PATH`), leaving an expected entry point missing. | Windows normally loads DLLs next to the executable **before** searching `PATH`. First inspect the DLLs next to the executable and confirm they match the toolchain used to build it; if stale or mismatched DLLs are present, perform a clean rebuild with that same toolchain so `vehicle_sil_copy_runtime_dlls()` copies matching DLLs. In the MSYS2 UCRT64 shell, `ldd <exe>` lists imported DLLs; `where.exe <dll>` in PowerShell/cmd only lists candidate DLLs on `PATH` (it does not tell you which DLL Windows actually loaded). If resolution still falls back to `PATH`, put `C:\msys64\ucrt64\bin` ahead of other MinGW toolchains. |

## Prebuilt tools

The releases page provides the prebuilt tools as one archive per OS.

| Archive | Built on | Needed to run |
|---|---|---|
| `vehicle-sil-tools-<version>-linux-x86_64.tar.gz` | Ubuntu 22.04 (x86_64) | Only glibc 2.35 or later (the glibc of Ubuntu 22.04 or newer). No other shared libraries. |
| `vehicle-sil-tools-<version>-windows-x86_64.zip` | MinGW of MSYS2 UCRT64 | Single executables with no bundled DLLs (SIL Kit, gRPC and the C++ runtime are linked statically). |

The archive contains the items below. The `README.md` in the archive describes the contents in detail, and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) lists the bundled components and their licenses.

| Item | Notes |
|---|---|
| `vehicle_sil_launch` | With the Control Server. |
| `vehicle_sil_can_bus_simulator` | The simple CAN network simulator ([simulation-run.md](simulation-run.md#selective-can-fault-injection)), next to `vehicle_sil_launch`, where `vehicle_sil_launch` starts it when a run declares `faults` rules. |
| `vehicle_sil_ethernet_bridge` | The Ethernet bridge ([ethernet-bridge.md](ethernet-bridge.md)), next to `vehicle_sil_launch`, where `vehicle_sil_launch run --connect` finds it. Its `npcap` (Windows) and `pcap` (Linux) backends need Npcap or libpcap, which the archive does not contain: install them yourself. |
| `vehicle_sil_socketcan_bridge` (Linux archive only) | The SocketCAN bridge ([socketcan-bridge.md](socketcan-bridge.md)): a CAN adapter or `vcan0` of this computer. It needs no privileges; `vehicle_sil_launch run --connect CAN=can0` starts it. |
| GUI server and screens | Runs with the archive's `vehicle_sil_launch` (Control Server), pinned `python/requirements.txt` (including `grpcio` and `protobuf`), and pre-generated gRPC stubs under `python/vehicle_sil_control/_generated/` (no compiler or `grpcio-tools` needed). |
| Python client of the Control API | With the gRPC stubs, and `python/vehicle_sil_control/_native/` (`libvehicle_sil_can_log_c.so` on Linux, `vehicle_sil_can_log_c.dll` on Windows) for offline `.canlog` queries and `--codec` decoding. |
| GUI client library | Common-chunk ES modules (`client/` including `client/chunks/`, copied as a unit when used outside the GUI server), and an npm package with types. |
| Template for your own screen (`gui_starter/`) | Use it with `vehicle-sil-gui --web gui_starter simulation.yaml`. |
| JSON Schemas (`schema/`) | `simulation.schema.json`, `scenario.schema.json`, `scenario-template.schema.json`, `codec.schema.json`, `run-request.schema.json`, `dashboard.schema.json`, `project.schema.json`, `timeline.schema.json`, and `control-metrics.schema.json`. |
| GUI Server API contracts (`protocol/`) | Offline `openapi.yaml` and Draft 2020-12 JSON Schemas under `protocol/schemas/` (`ws-server`, `ws-client`, `ws-command-event`, `cli-json`). |
| Official user-facing agent skills (`skills/`) | `vehicle-sil-scenarios`, `vehicle-sil-debug`, `vehicle-sil-probe`, `vehicle-sil-ecu`, and `vehicle-sil-gui` for AI coding agents ([ai-workflow.md](ai-workflow.md)). |
| License notices | `LICENSE`, `THIRD_PARTY_NOTICES.md`, and `licenses/`. |

The official prebuilt archive does **not** include the Vector XL CAN Bridge (`vehicle_sil_vector_xl_bridge.exe` or `vxlapi64.dll`), because it cannot be built without the Vector XL Driver Library. If you need Vector XL with the prebuilt tools (or to copy to another PC), build the bridge separately with `windows-mingw-static` (`cmake --preset windows-mingw-static` and `cmake --build --preset windows-mingw-static --target vehicle_sil_vector_xl_bridge`) and place `vehicle_sil_vector_xl_bridge.exe` (with `vxlapi64.dll` from your Vector SDK/driver if not in `System32`) next to `vehicle_sil_launch` or on `PATH`; do not mix a non-static build's `SilKit.dll` or MinGW runtime DLLs into prebuilt `tools/current/bin/` (see "[Build](bridges.md#build)" in bridges.md).

On Windows with the prebuilt ZIP and template (`vehicle-sil-template-*.zip`), run `uv run --no-project python get_tools.py` (or `python get_tools.py`), add `tools/current/bin` to `PATH`, and run `vehicle_sil_launch`, `vehicle-sil-control`, and `vehicle-sil-gui` in **normal PowerShell**; build template ECUs (`cmake --preset windows` / `cmake --build --preset windows`) in **MSYS2 UCRT64** (or standalone UCRT64 MinGW; see [template/README.md](../template/README.md)).

To set up a Python virtual environment for `vehicle-sil-control`'s gRPC and YAML commands, run `python3 get_tools.py --setup-venv` (`python get_tools.py --setup-venv` on Windows). When you do not pass `--archive` and the standard versioned directory (`tools/vehicle-sil-tools-<version>-<platform>/`) is absent, `--setup-venv` also accepts an archive already unpacked directly into `tools/current/` or `tools/` offline without downloading—provided its `VERSION` matches strictly and it contains `python/requirements-control.txt` and `bin/vehicle_sil_launch` (`.exe` on Windows); existing `tools/current/` directories or symlinks are left untouched. If `get_tools.py` is not in the current directory, either set `VEHICLE_SIL_PYTHON` to a Python 3.11+ with the control dependencies installed, or install them directly with `python -m pip install --require-hashes -r "<tools>/python/requirements-control.txt"`.

To build your own screen for the browser GUI, install the client library of the same version with `npm install @vehicle-sil/gui-client@<version>` (from the npm registry), or `vehicle-sil-gui-client-<version>.tgz` from the releases page with `npm install <its URL or the file>`. You can then use the client library as `@vehicle-sil/gui-client` (see "Build your own screen" in [gui-custom-screen.md](gui-custom-screen.md#build-your-own-screen)). The same file is also in `client/` of the tools archive.

`scripts/package.py` creates the archives.

| Subcommand | What it does |
|---|---|
| `tools` | Creates the tools archive. |
| `verify` | Checks an archive by following the steps a user takes. |
| `template` | Creates the template archive. |

`scripts/package.py --help` prints the arguments (for example, `--grpc-prefix <dir>` reuses a prebuilt static gRPC install prefix that includes `licenses/grpc/` instead of rebuilding gRPC with FetchContent). When you push a tag `v<version>`, GitHub Actions creates and checks the archives on both OSes and attaches them to a draft release. When the draft is published, GitHub Actions puts its client library package on the npm registry (see "[Publish the client library to npm](code-map-build.md#publish-the-client-library-to-npm)" in code-map-build.md).

## Use from another project (FetchContent)

Write this in the `CMakeLists.txt` of your CMake project:

```cmake
cmake_minimum_required(VERSION 3.21)
project(example LANGUAGES C CXX)

include(FetchContent)

FetchContent_Declare(
  vehicle_sil
  GIT_REPOSITORY https://github.com/rahanahu/vehicle-sil.git
  GIT_TAG <release tag or commit hash to pin>)   # pin a release tag matching your tools (e.g., v0.5.0) or a full commit hash

FetchContent_MakeAvailable(vehicle_sil)

add_executable(example main.cpp)
target_link_libraries(example PRIVATE vehicle_sil::simulation vehicle_sil::j1939_periodic_sender)   # vehicle_sil::core if you need only core
vehicle_sil_copy_runtime_dlls(example)   # Windows: copies SilKit.dll and MinGW runtime DLLs for non-static builds (0 DLLs with VEHICLE_SIL_STATIC=ON; no-op elsewhere)
```

To start a new project, the quickest way is to copy the template [template/](../template), which already contains this (see "[Quick start](../README.md#quick-start)" in the README). [examples/fetchcontent_consumer](../examples/fetchcontent_consumer) is a complete example.

| Item | Behavior when you include vehicle-sil |
|---|---|
| SIL Kit | Fetched and configured automatically as a submodule of vehicle-sil. You do not set it up separately. |
| Patches to SIL Kit | The build uses a copy of the SIL Kit sources in the build tree, with the patches of `patches/sil-kit/` applied ([dependencies.md](dependencies.md)). |
| Git | Used to apply the patches. |
| Libraries you do not link | Not built. |

Common public CMake targets you can link (keep the pinned `GIT_TAG` on the same release as `vehicle_sil_launch` / `vehicle-sil-gui`; see [architecture.md](architecture.md#targets) for the complete target table and stability tiers):

| Target | Purpose |
|---|---|
| `vehicle_sil::simulation` | `vehicle_sil::Ecu`, `vehicle_sil::ecu_main()`, and `vehicle_sil::Simulation` (standard target for ECU executables) |
| `vehicle_sil::j1939_periodic_sender` | J1939 `PeriodicSender` helper (`<vehicle_sil/j1939/periodic_sender.hpp>`) |
| `vehicle_sil::j1939_monitor` | J1939 `Monitor`, request/response, and bus diagnostics helpers |
| `vehicle_sil::spy` | Listen-only `Spy` participant (`<vehicle_sil/spy/spy.hpp>`) exposing CAN/J1939 traffic as variables |
| `vehicle_sil::local`, `vehicle_sil::testkit` | In-process `LocalBench`, J1939 `FrameLog`/`J1939Events`, and fault injection for tests |
| `vehicle_sil::core` | Low-level SIL Kit lifecycle and controller runtime only |

A minimal `main.cpp`:

```cpp
#include <vehicle_sil/j1939/periodic_sender.hpp>
#include <vehicle_sil/simulation/simulation.hpp>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <span>

namespace j1939 = vehicle_sil::j1939;
using namespace std::chrono_literals;

// An ECU is a class that takes Ecu&. The ECU class also holds the model state (here rpm_)
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        auto& node = ecu.j1939("J1939_CAN1").add_node(
            {.address = 0x00, .name = j1939::Name{}.set_identity_number(0x2345).set_manufacturer_code(0x7F0)});   // the stack does the Address Claim
        node.attach<j1939::PeriodicSender>(j1939::Pgn{0xFF10}, 100ms,   // sends every 100 ms once it has an address
                                           [this](std::span<std::uint8_t> out) -> std::size_t {
                                               out[0] = static_cast<std::uint8_t>(rpm_ & 0xFF);
                                               out[1] = static_cast<std::uint8_t>(rpm_ >> 8);
                                               return 2;
                                           });
        ecu.every(10ms, [this](vehicle_sil::SimTime) { rpm_ = static_cast<std::uint16_t>(rpm_ + 10); });
    }
private:
    std::uint16_t rpm_ = 0;
};

int main() {
    vehicle_sil::Simulation sim(vehicle_sil::SilKitOptions{});   // SIL Kit virtual time; the registry runs in this process
    sim.add<Engine>("Engine", 10ms);
    sim.run_for(3s);
}
```

For receiving, Request and response, reception monitoring and writing tests, see [j1939-guide.md](j1939-guide.md).

To define signals in YAML and turn them into typed messages, call `vehicle_sil_add_j1939_codec(<target> <definition.yaml>)` and link `<target>`. This needs Python 3.11 or later with PyYAML ([j1939-codec.md](j1939-codec.md)).

### Build a single executable (`VEHICLE_SIL_STATIC`)

To ship an ECU executable without any other files, configure with `-DVEHICLE_SIL_STATIC=ON` (the default is OFF). SIL Kit is then built as a static library, and the executables that link SIL Kit also link the C++ runtime statically.

| What you build | How to set it |
|---|---|
| vehicle-sil itself | `cmake --preset linux-gcc-static` (`windows-mingw-static` on Windows) |
| Your project that includes vehicle-sil with FetchContent | Pass `-DVEHICLE_SIL_STATIC=ON` to the configure step, or write `set(VEHICLE_SIL_STATIC ON)` before `FetchContent_MakeAvailable`. |
| The template project | `cmake --preset linux -DVEHICLE_SIL_STATIC=ON` |

| OS | Files no longer needed | Additional build requirement |
|---|---|---|
| Linux | `libSilKit.so`, `libstdc++`, `libgcc_s` | A static libstdc++ (`libstdc++-static` on Fedora; on Debian and Ubuntu it is in `libstdc++-<version>-dev`) |
| Windows (MinGW) | `SilKit.dll`, `libstdc++-6.dll`, `libgcc_s_seh-1.dll`, `libwinpthread-1.dll` | None (linked with `-static`) |

On Linux, glibc stays a shared library. A program with glibc linked statically cannot load modules such as those for name resolution, which narrows the environments it runs in instead of widening them.

On Windows with `VEHICLE_SIL_STATIC=ON`, there are no runtime DLLs left to copy, so `vehicle_sil_copy_runtime_dlls()` copies 0 DLLs.

The executable grows by the size of SIL Kit.

#### License notices to ship with the executable

An executable linked with `VEHICLE_SIL_STATIC=ON` contains SIL Kit, the code that SIL Kit compiles in, and the C++ runtime. When you distribute it, ship these license notices with it:

| Contained | What to ship | Notes |
|---|---|---|
| vehicle-sil | `LICENSE` (MIT) | The vehicle-sil libraries are static libraries, so ship this with ECU executables built without `VEHICLE_SIL_STATIC` too. |
| SIL Kit | `external/sil-kit/LICENSE` | — |
| Code that SIL Kit compiles in | `external/sil-kit/ThirdParty/LICENSES.rst`, the license files of fmt, spdlog and asio under `external/sil-kit/ThirdParty/`, and the notice inside `external/sil-kit/SilKitConfig/ThirdParty/rapidyaml/rapidyaml.hpp` | — |
| libstdc++, libgcc (Linux, Windows) | Nothing | The GCC Runtime Library Exception requires no notice for programs compiled with GCC. |
| winpthreads, mingw-w64 C runtime (MinGW on Windows) | The files that MSYS2 installs in `/ucrt64/share/licenses/winpthreads/` and `/ucrt64/share/licenses/crt/` | The C runtime and the startup code are in every MinGW executable, with or without `VEHICLE_SIL_STATIC`. |

The prebuilt tools archive contains the same files. You can ship them as they are.

| Directory in the archive | Contents |
|---|---|
| `licenses/sil-kit/` | All files of the 2 SIL Kit rows in the table above. The notice inside `rapidyaml.hpp` is extracted into `rapidyaml-notices.txt`. |
| `licenses/msys2/` (Windows archive) | The license files of winpthreads and the C runtime that MSYS2 installs. |

## See also

- Commands to try first: "[Quick start](../README.md#quick-start)" in the README
- Verification scripts: [AGENTS.md](../AGENTS.md)
- Test labels and how to run tests: [code-map.md](code-map.md)
- Writing ECUs: [j1939-guide.md](j1939-guide.md)
- SIL Kit pinning, patches, gRPC, how Python is found: [dependencies.md](dependencies.md)
