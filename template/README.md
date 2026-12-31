# ECU project (vehicle-sil template)

[日本語](README.ja.md)

This is a project template for building ECUs with [vehicle-sil](https://github.com/rahanahu/vehicle-sil). Follow the steps in this README to build 2 ECUs, run them as one simulation, and read and write their values in the browser GUI. Then rewrite the ECUs into your own.

## Prerequisites

| Requirement | Linux | Windows |
|---|---|---|
| Compiler | GCC 12 or later, or Clang (with C++20 support) | MinGW-w64 GCC (MSYS2 UCRT64, or standalone UCRT64 MinGW-w64 on `PATH`) |
| CMake 3.21 or later, Ninja, Git | Distribution packages | MSYS2 packages or standalone installers on `PATH` |
| Python 3.9 or later (to run `get_tools.py`) | Distribution package or `uv` | MSYS2 Python, standalone Python, or `uv run --no-project` |
| Python 3.11 or later (for the GUI) | If you have [uv](https://docs.astral.sh/uv/), uv installs any missing Python and packages. | Windows [uv](https://docs.astral.sh/uv/) is required for normal PowerShell (`winget install astral-sh.uv`; `mingw-w64-ucrt-x86_64-uv` is only needed if running `uv` inside MSYS2). |

On Linux, install the requirements from the distribution's packages:

```sh
sudo dnf install gcc-c++ cmake ninja-build git python3    # Fedora
sudo apt install g++ cmake ninja-build git python3        # Debian, Ubuntu
```

The `g++` of Ubuntu 22.04 is GCC 11: there, install `g++-12` and configure with `CXX=g++-12`.

On Windows, install Windows [uv](https://docs.astral.sh/uv/) for normal PowerShell (`winget install astral-sh.uv`). For building the C++ ECUs, the CI-verified environment is the MSYS2 "UCRT64" shell, though standalone MinGW-w64 (UCRT64) GCC with CMake, Ninja, and Git on `PATH` also works without MSYS2 (avoid placing another toolchain's MinGW/GCC DLLs ahead of it on `PATH`). MSVC (Visual Studio) is officially unsupported for building template ECUs. In MSYS2 UCRT64, install the C++ build tools with (add `mingw-w64-ucrt-x86_64-python` / `mingw-w64-ucrt-x86_64-uv` only if you prefer running `get_tools.py` or `uv` inside MSYS2 instead of normal PowerShell):

```sh
pacman -S --needed git mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-ninja
```

To see which GCC comes first on `PATH`, run `gcc -dumpmachine`: a 64-bit MinGW-w64 GCC prints `x86_64-w64-mingw32`. It prints the same for the UCRT and the older MSVCRT runtime; `echo '#include <stdio.h>' | gcc -E -dM -x c - | grep -w _UCRT` prints `#define _UCRT` only with a UCRT toolchain.

Keep the prebuilt tools version (`VERSION` in `get_tools.py`, `0.16.0-rc.3`) and `GIT_TAG` in `CMakeLists.txt` (`v0.16.0-rc.3`) on the same release, or `check` will fail with `version-mismatch`. On Windows, the GUI runs on a Python that uv downloads (with prebuilt wheels). The GUI packages cannot be installed into the Python of MSYS2. External executables or tools built with other compilers (including MSVC) can still connect across process boundaries via SIL Kit or gRPC.

On WSL, place the project on the WSL Linux filesystem (such as under `~/`) rather than `/mnt/<drive>` (9p builds are much slower), and do not share one working tree or `node_modules` between Windows and WSL.

Run every command in the directory where you extracted the template (the one that contains `simulation.yaml`). Use the `vehicle_sil_launch` and `vehicle-sil-gui` that you add to `PATH` in step 2.

On Windows, run `get_tools.py`, add `tools/current/bin` to `PATH`, and run `vehicle_sil_launch`, `vehicle-sil-control`, `vehicle-sil-gui`, and Python scripts in **normal PowerShell**. Run `cmake --preset windows` and `cmake --build --preset windows` in **MSYS2 UCRT64** (or standalone UCRT64 MinGW on `PATH`); built ECU executables carry their runtime DLLs next to them in `bin/` and run from normal PowerShell.

## Overview

| Step | What you do | What you get |
|---|---|---|
| 1 | Extract the template | Your project directory |
| 2 | Download the prebuilt tools | `vehicle_sil_launch` and `vehicle-sil-gui` under `tools/` |
| 3 | Build and run | 2 ECUs in `bin/`, and the results of the check, the run and the scenario |
| 4 | Use the ECUs in the browser GUI | A screen where you watch and write variables |

## Step 1: Extract the template

Download `vehicle-sil-template-0.16.0-rc.3.zip` from the [releases page](https://github.com/rahanahu/vehicle-sil/releases) of vehicle-sil, extract it, and rename the directory to the name of your project. To manage it with Git, run `git init` there (`.gitignore` excludes `build/`, `bin/` and `tools/`).

The template and the tools exist only for released versions. To copy `template/` from a repository checkout manually, extract the release archive or copy with `cp -a template/. <project>/` (never `cp template/* <project>/`, which drops dotfiles such as `.gitignore`). Note that `.agents/skills/vehicle-sil-*` and `schema/` are packaged into the release template zip and are **not** committed under `template/` in a git clone: in a git clone, `.agents/skills/` at the repository root contains skills for developing `vehicle-sil` itself, whereas the user-facing skills live under `skills/vehicle-sil-*` and the packaged JSON Schemas come from repository-root `schema/*.json` plus `gui/protocol/dashboard.schema.json` (copy them into your project if needed, or run `get_tools.py` for schemas). A manual copy's `get_tools.py` also has no SHA-256 of the tools (pass it with `--sha256` in step 2).

## Step 2: Download the prebuilt tools

```sh
python3 get_tools.py     # Windows (normal PowerShell): uv run --no-project python get_tools.py (or: python get_tools.py)
# Optional: also create .venv with pinned gRPC/PyYAML packages and a .pth link to tools/current/python:
#   python3 get_tools.py --setup-venv
# Git Bash on Windows (adjust path printed by get_tools.py):
#   export PATH="$(cygpath -u '...\tools\current\bin'):$PATH"
# then run the PATH line that it prints (from Command Prompt or PowerShell, the line named after your shell)
```

`get_tools.py` does the following, in order:

| # | What it does |
|---|---|
| 1 | Downloads the tools archive for your OS from the releases page. |
| 2 | Checks the SHA-256 of the archive. |
| 3 | Extracts it to `tools/vehicle-sil-tools-0.16.0-rc.3-<OS>/` and creates/updates `tools/current` pointing to it. |
| 4 | Copies the JSON Schemas in the tools to `schema/`. |
| 5 | Prints the commands that add `tools/current/bin` to `PATH` and `tools/current/python` to `PYTHONPATH` (and, with `--setup-venv [DIR]`, sets up `.venv` with `requirements-control.txt` and `vehicle_sil_tools.pth`). |

`VERSION` and `URL` in `get_tools.py` set the version and the download URL. It never downloads the latest version on its own.

Run the line that it prints after `put their bin directory on PATH`, and run it again in every new shell (because it points to `tools/current/bin`, you do not need to edit your shell config across tool upgrades). On Linux and in an MSYS2 shell, it prints one `export PATH=...` line. Run from Command Prompt or PowerShell on Windows, it prints a line for each of the two: run the one named after your shell.

With `tools/current/bin` on `PATH`, you can run the unified `vehicle-sil-control` wrapper directly without setting `PYTHONPATH`: offline stdlib/native subcommands (`vehicle-sil-control timeline ...` for `summary`, `window`, `can`, `j1939`, `export --format asc`, and `.dbc`/canonical `.json` `--codec`) run automatically under `python3 -S -P`, while `migrate-check`, live `can`/`j1939`, and `.yaml`/`.yml` codecs use your `.venv` (from `get_tools.py --setup-venv`) or `site-packages`-enabled Python. To import `vehicle_sil_control` from your own Python scripts without `--setup-venv`, also run the `PYTHONPATH` line that `get_tools.py` prints (which adds `tools/current/python` to `PYTHONPATH`). Always keep `*.timeline.json` and `*.canlog` together as a pair when copying or sharing them.

### Verify the tools

If `vehicle_sil_launch version` prints the version, the tools are in `PATH`. The `README.md` in the extracted directory describes the contents of the tools.

### Troubleshoot the download

| Symptom | Cause | Fix |
|---|---|---|
| Prints `may not be published yet` and stops | The version of this README is not released yet. | If you have the tools archive of that version as a file (for example from a colleague), run `python3 get_tools.py --archive <file>`. Otherwise clone and build the vehicle-sil repository ("Build from the repository" in the vehicle-sil README) and use the `vehicle_sil_launch` of that build. |
| The download fails | Your computer cannot reach the releases page. | Download `vehicle-sil-tools-0.16.0-rc.3-linux-x86_64.tar.gz` (on Windows, `-windows-x86_64.zip`) in a browser, then run `python3 get_tools.py --archive <downloaded file>`. It still checks the SHA-256. |
| Prints `this copy of the template has no SHA-256` and stops | You copied `template/` from the repository, so it has no SHA-256. | Pass the value from `SHA256SUMS` on the releases page with `--sha256`. |

To extract the tools by hand instead of with `get_tools.py`, check the archive against `SHA256SUMS` on the releases page before you extract it, then add its `bin` to `PATH`.

## Step 3: Build and run

```sh
cmake --preset linux             # Release: linux-release | Windows (MSYS2 UCRT64 / standalone UCRT64 MinGW): windows / windows-release
cmake --build --preset linux     # Release: linux-release | Windows (MSYS2 UCRT64 / standalone UCRT64 MinGW): windows / windows-release
vehicle_sil_launch check simulation.yaml          # Windows: run vehicle_sil_launch in normal PowerShell
vehicle_sil_launch run simulation.yaml --stop-at-ms 1000
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

If Ninja is not installed, install `ninja-build` (or `mingw-w64-ucrt-x86_64-ninja` on MSYS2 UCRT64), or build without presets using Makefiles: `cmake -S . -B build/linux -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Debug && cmake --build build/linux` (on Windows MSYS2 UCRT64 / MinGW: `-G "MinGW Makefiles" -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++`).

| Command | What it does |
|---|---|
| `cmake --preset` | Downloads vehicle-sil and SIL Kit. To build against a local `vehicle-sil` repository checkout instead of fetching the tagged GitHub release (`GIT_TAG`), pass `-DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL=<repo>` (for example `cmake --preset linux -DFETCHCONTENT_SOURCE_DIR_VEHICLE_SIL=/path/to/vehicle-sil`). |
| `cmake --build` | Builds the 2 ECUs into `bin/`. The first build also compiles SIL Kit, which takes a few minutes. |
| `check` | Starts each ECU with `--describe` and checks the configuration file against that output. |
| `run` | Starts the registry and each ECU, and runs until the requested stop time (1000 ms). |
| `run --scenario` | Sets and checks values as the steps of the scenario say. |

### Verify the build and run

| Command | What you see on success |
|---|---|
| `check` | The last line is `passed: 0 errors, 0 warnings, 0 notes`. |
| `run` | The `ended` column is `exit code 0` for both ECUs. |
| `run --scenario` | Every entry in the `result` column is `ok`, and the exit code is 0. |

Step 1 of the guide "[Create your first ECU](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/howto/first-ecu.md)" shows the full output of `check` and `run`.

### Troubleshoot the build and run

| Symptom | Cause | Fix |
|---|---|---|
| `vehicle_sil_launch` is not found | You are in a new shell and have not run the command that adds the tools to `PATH`. | Run `python3 get_tools.py` again, then run the PATH line that it prints for your shell. |
| On Windows, an ECU exits without printing anything (`0xC0000135` / `0xC0000139`) | A required DLL is missing (`0xC0000135`) or an incompatible MinGW runtime DLL was loaded (`0xC0000139`, e.g., stale DLLs next to the executable or mismatched DLLs on `PATH`). | Non-static builds copy `SilKit.dll` and the toolchain's MinGW runtime DLLs next to each ECU via `vehicle_sil_add_ecu()` (`vehicle_sil_copy_runtime_dlls(<target>)`) in `CMakeLists.txt`. Verify that call is present (or build with `-DVEHICLE_SIL_STATIC=ON`). Because Windows normally loads DLLs next to the executable before searching `PATH`, for `0xC0000139` first inspect the DLLs next to `bin/<ecu>.exe` to confirm they match the build toolchain, and perform a clean rebuild with that same toolchain if needed so `vehicle_sil_copy_runtime_dlls()` copies matching DLLs. In MSYS2 UCRT64, `ldd bin/<ecu>.exe` lists imported DLLs; `where.exe <dll>` in PowerShell/cmd only lists candidate DLLs on `PATH` (it does not tell you which DLL Windows actually loaded). |
| `check` prints `version-mismatch` | The ECUs and the tools use different versions of vehicle-sil. | Make the versions match, as described in "Upgrade vehicle-sil" below. |

The `vehicle_sil_launch` of the tools is a single executable that needs no DLLs (the `bin` of the tools contains none).

## Step 4: Use the ECUs in the browser GUI

```sh
vehicle-sil-gui simulation.yaml
```

The browser opens a screen where you check the configuration file, run the simulation, and watch and write variables. To quit, press Ctrl+C.

`simulation.yaml` configures the 2 ECUs, and `simulation.dashboard.yaml` configures their screen layout (`vehicle-sil.yaml` also points to `simulation.yaml` as the project default). Choose real-time speed in the GUI to watch and change values until you stop the run.

On WSL, the GUI server listens on 127.0.0.1 inside WSL, and a browser on Windows opens it at the same address through WSL's localhost forwarding: open the printed `http://127.0.0.1:<port>/#token=...` URL there, including everything after `#token=`. Keep the shell that started the GUI server open: a server started in the background with `nohup` still ends when that WSL session exits (for example, when the `wsl.exe` that ran it returns).

## Control the simulation from Python

The prebuilt tools contain the Python client `vehicle_sil_control`, with its gRPC stubs, in `python/`; there is no package to install. Either let `get_tools.py --setup-venv` configure `.venv` for you, or put `tools/current/python` on `PYTHONPATH` and let uv install the packages pinned in `python/requirements-control.txt`:

```sh
T=tools/current
PYTHONPATH=$T/python uv run --no-project --no-build --python '>=3.11,<3.15' \
    --with-requirements $T/python/requirements-control.txt python your_script.py
```

On Windows with `uv`, add `--managed-python` after `--no-build`, so that uv uses its own Python (MSYS2's Python cannot install these packages). The `README.md` of the tools shows the same for the Command Prompt. `requirements-control.txt` pins `grpcio`, `protobuf`, and `PyYAML`, so live `Control`, live/offline `.yaml`/`.yml` codecs, and `migrate-check` all work with `requirements-control.txt` alone. `Launch`, `Serve`, and offline `Timeline` / `vehicle-sil-control timeline` (`summary`, `can`, `j1939`, `export`, and `.dbc`/`.json` `--codec`) require no packages from `requirements-control.txt`: `PYTHONPATH=$T/python python3 -S your_script.py` runs with zero gRPC dependencies (binary `.canlog` queries and signal decoding automatically use the bundled `vehicle_sil_can_log_c` native library under `$T/python/vehicle_sil_control/_native/`).

To put your own modules on `PYTHONPATH` too, separate the directories as the Python's OS does:

| Python | Separator | Example |
|---|---|---|
| Linux (WSL included) | `:` | `PYTHONPATH="$T/python:lib"` |
| Windows (Command Prompt, PowerShell, MSYS2 bash and Git Bash alike) | `;` | Command Prompt: `set "PYTHONPATH=tools\current\python;lib"`; bash: `PYTHONPATH="$T/python;lib"` (quoted, with relative or `C:/...` paths rather than `/c/...`) |

To set up a project `.venv` once with `get_tools.py` (writes `vehicle_sil_tools.pth` pointing to `tools/current/python`, so `PYTHONPATH` is not needed):

```sh
python3 get_tools.py --setup-venv
.venv/bin/python your_script.py                          # Windows: .venv\Scripts\python
vehicle-sil-control migrate-check simulation.yaml        # uses .venv automatically when present
```

For scripts that start a run, write values before the first step, pause and step, see [examples/launch_control](https://github.com/rahanahu/vehicle-sil/tree/v0.16.0-rc.3/examples/launch_control) of vehicle-sil; the API is in [Control API](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/control-api.md#python).

## What the template contains

| File | Contents |
|---|---|
| `engine/main.cpp` | The engine ECU (input variable `engine.throttle`, output variable `engine.speed`, sends the engine speed over J1939 every 100 ms). |
| `dashboard/main.cpp` | The dashboard ECU (receives the engine speed over J1939 and puts it in the output variable `dashboard.engine_speed`). |
| `engine_speed.hpp` | The message definition that the 2 ECUs share (PGN and data format). |
| `CMakeLists.txt`, `CMakePresets.json` | Include vehicle-sil with FetchContent and build the executables into `bin/` (`GIT_TAG` is the vehicle-sil version). |
| `simulation.yaml` | The configuration file that combines the 2 ECUs into one simulation (for scenarios, batch runs, and the browser GUI). |
| `scenarios/throttle_step.yaml` | A scenario that presses the throttle and checks the engine speed and the dashboard. |
| `simulation.dashboard.yaml` | The layout of the **Variables** screen of the GUI for `simulation.yaml`. |
| `vehicle-sil.yaml` | Optional project-level GUI defaults (`simulation` and `paths.*` under the project root). |
| `schema/` | JSON Schemas for the simulation, scenario, scenario-template, dashboard, run-request, project, derived-plugin (`derived.schema.json`, `vehicle_sil_derived: 1`), and CAN/J1939 codec YAML (`vehicle_sil_codec: 1`; canonical JSON codecs use `schema_version: 1`) files (packaged in the release template zip and refreshed by `get_tools.py`; in a git clone, the source files live under repository-root `schema/*.json` plus `gui/protocol/dashboard.schema.json`). |
| `.agents/skills/` | Official user-facing agent skills (`vehicle-sil-scenarios`, `vehicle-sil-debug`, `vehicle-sil-probe`, `vehicle-sil-ecu`, `vehicle-sil-gui`) for AI coding agents (packaged in the release template zip; in a git clone, these live under repository-root `skills/vehicle-sil-*`, while repository-root `.agents/skills/` is for `vehicle-sil` developers). |
| `get_tools.py` | Downloads the tools (`vehicle_sil_launch` and the GUI) to `tools/`, maintains `tools/current`, optionally sets up `.venv` (`--setup-venv`), and checks the version and SHA-256. |

Because `schema/` is there, editors that use a YAML language server offer completion and descriptions of keys, and check the format. The first line of each YAML file, `# yaml-language-server: $schema=...`, points to its schema. Write the same line in YAML files that you add.

Do not edit the files in `schema/` by hand: `get_tools.py` overwrites them with the schemas in the tools. It overwrites only files with the same names; files you added stay as they are.

AI coding agents that read `.agents/skills/` discover the bundled `vehicle-sil-*` skills automatically (for Claude Code, link each skill under `.claude/skills/<name>` with `ln -s ../../.agents/skills/<name> .claude/skills/<name>`). See [AI agent workflow](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/ai-workflow.md).

## Make it your own ECU

| Goal | What to change |
|---|---|
| Change what the ECU does | Rewrite the body of the class in `engine/main.cpp` (networks, J1939 nodes, variables, per-step work). |
| Rename the ECU | Change `ecu_main<...>(..., {.name = "Engine", ...})` in `main()`. |
| Add an ECU | Add `vehicle_sil_add_ecu(<target> SOURCES ... INCLUDE_DIRS ${PROJECT_SOURCE_DIR})` to `CMakeLists.txt`, and add the ECU to `participants` in `simulation.yaml`. |
| Rename the network (`J1939_CAN`) | Use the same name in the ECU code and in `networks` of `simulation.yaml`. |

The Manufacturer Code 0x7F0 is a placeholder. You can pass `J1939_PARTS` or `CODECS <yaml...>` to `vehicle_sil_add_ecu()`, or link optional helper targets alongside `vehicle_sil::simulation` in `CMakeLists.txt` (such as `vehicle_sil::j1939_parts`, `vehicle_sil::j1939_periodic_sender`, `vehicle_sil::j1939_monitor`, or `vehicle_sil::spy`; see [docs/build.md](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/build.md#use-from-another-project-fetchcontent)).

For the complete procedure to add an ECU, see the guide "[Create your first ECU](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/howto/first-ecu.md)".

### Minimal C++ examples: Raw CAN and J1939 multi-frame (BAM / RTS-CTS)

- **Raw CAN send and receive (`ecu.can()`, `can::Frame::standard` / `can::Frame::extended`)**:

```cpp
namespace can = vehicle_sil::can;

auto& raw = ecu.can("VehicleCAN");
raw.on_frame([this](const can::TimedFrame& f) {
    if (f.frame.format == can::IdFormat::Standard && f.frame.id == 0x100 && f.frame.length >= 2) {
        last_cmd_ = f.frame.data[0];
    }
});
ecu.every(50ms, [&raw](vehicle_sil::SimTime) {
    static_cast<void>(raw.send(can::Frame::standard(0x100, {0x42, 0x01})));
    // For 29-bit raw frames: raw.send(can::Frame::extended(0x18FF5001, {0xAA, 0xBB}));
});
```

- **J1939 multi-frame send and receive (9–1785 bytes via Transport Protocol)**: sending >8 bytes with `node.send()` automatically uses **BAM** when sent to `j1939::kGlobalAddress` (the default) or **RTS/CTS** when sent to a specific destination address; `node.on_message()` receives the reassembled payload once complete:

```cpp
namespace j1939 = vehicle_sil::j1939;

auto& node = ecu.j1939("J1939_CAN").add_node({.address = 0x00});
const std::array<std::uint8_t, 12> payload{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12};

// Broadcast (>8 bytes -> BAM) and destination-specific (>8 bytes -> RTS/CTS to 0x28):
ecu.every(200ms, [&node, payload](vehicle_sil::SimTime) {
    static_cast<void>(node.send(j1939::Pgn{0xFF20}, payload));        // BAM (global)
    static_cast<void>(node.send(j1939::Pgn{0xEF00}, payload, 0x28));  // RTS/CTS (DA=0x28)
});

// Receiver (either BAM or RTS/CTS arrives reassembled in one callback):
node.on_message(j1939::Pgn{0xEF00}, [this](const j1939::Message& m) {
    last_len_ = m.data.size(); // 12 bytes
});
```

## Distribute a single executable

To give an ECU executable to someone without any other files (`libSilKit.so`, `SilKit.dll`, MinGW DLLs), reconfigure with `VEHICLE_SIL_STATIC`. Use the Release preset for executables that you copy to other computers (for example, ECUs started with `manual: true` on another host): a Debug executable with SIL Kit linked in is much larger. Both presets build into `bin/`.

```sh
cmake --preset linux-release -DVEHICLE_SIL_STATIC=ON    # Windows: cmake --preset windows-release -DVEHICLE_SIL_STATIC=ON
cmake --build --preset linux-release                    # Windows: cmake --build --preset windows-release
```

SIL Kit and the C++ runtime are then linked statically into the executable (glibc on Linux stays a shared library). On Linux, this needs a static libstdc++ (`libstdc++-static` on Fedora). To switch back, reconfigure with `-DVEHICLE_SIL_STATIC=OFF`.

When you give the executable to someone, ship the license notices of what it contains with it. For the list, see "License notices to ship with the executable" in [docs/build.md](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/build.md) of vehicle-sil. The tools contain files ready to ship in `licenses/sil-kit/` (and, on Windows, `licenses/msys2/`).

## Upgrade vehicle-sil

Keep the ECUs and the tools on the same version of vehicle-sil. If the versions differ, `check` prints `version-mismatch`.

| # | What you do |
|---|---|
| 1 | From the template of the new version, copy `get_tools.py` and the `GIT_TAG` line of `CMakeLists.txt`. |
| 2 | Run `python3 get_tools.py` again. |
| 3 | Rebuild with `cmake --build --preset linux` (`windows` on Windows). |
| 4 | Inspect legacy YAML files with `vehicle-sil-control migrate-check <path>` (or `python3 -m vehicle_sil_control migrate-check <path>`, using `.venv` from `--setup-venv` or `requirements-control.txt`) and update format headers under the YAML 1.2 Core contract (`vehicle_sil_simulation: 3`, `vehicle_sil_scenario: 2`, `vehicle_sil_scenario_template: 2`, `vehicle_sil_project: 2`, `vehicle_sil_dashboard: 2`, `vehicle_sil_codec: 1`). When upgrading from format 1 simulation configurations, also move `stop_at_ms` and `speed` to run options or a run request, move `late_tolerance_ms` to the request file, move `start_timeout_ms` and `stop_timeout_ms` to `--participant-start-timeout-ms` and `--participant-stop-timeout-ms`, and keep `time_step_ms` in the configuration if you need a fixed step. |

`get_tools.py` copies the JSON Schemas in the tools to `schema/` again, updates `tools/current` to point to the new tools directory, and reports both updated and unchanged schema counts on one line. Editor completion and checks then know the keys of the new version (and if you use `.venv` via `--setup-venv`, run `python3 get_tools.py --setup-venv` again to sync pinned packages). It unpacks the updated official agent skills into `tools/current/skills/`, but leaves `.agents/skills/` and `.claude/skills/` untouched so your edits and links are never silently overwritten; if you use the official skills, review local changes and copy `tools/current/skills/vehicle-sil-*` into `.agents/skills/` (see [AI agent workflow](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/ai-workflow.md#updating-skills-in-an-existing-project)). The `CHANGELOG.md` of vehicle-sil lists the changes and what to do about them.

## What to read next

- Add an ECU and read and write its variables from Python: [Create your first ECU](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/howto/first-ecu.md) (also covers J1939 communication and starting an ECU from a debugger)
- Write J1939 nodes: [Writing J1939 nodes](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/j1939-guide.md), [J1939 typed messages](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/j1939-codec.md)
- Add read-only derived variable plugins (C99 header in `tools/current/include`): [Derived variable plugins](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/derived-plugins.md)
- Look up the configuration file and the commands: [Configuration file](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/simulation-config.md), [Checks](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/simulation-check.md), [Running](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/simulation-run.md), [Scenarios](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/scenario.md), [Browser GUI](https://github.com/rahanahu/vehicle-sil/blob/v0.16.0-rc.3/docs/gui.md)

## License

The files of this template are under MIT-0 (MIT No Attribution, `LICENSE`). A project that you create from a copy of the template does not need to keep the copyright or license notice of this template. The bundled `schema/` and `.agents/skills/` files are copied from vehicle-sil itself and remain under the MIT License. vehicle-sil itself and its dependencies, which the template pulls in, keep their own licenses (vehicle-sil is MIT; for the dependencies, see `THIRD_PARTY_NOTICES.md` of vehicle-sil).
