# SPDX-License-Identifier: MIT
"""Wrapper script and README text templates embedded in prebuilt tools archives."""

from __future__ import annotations

SH_WRAPPER = r"""#!/bin/sh
# vehicle-sil-gui: the browser GUI's server (docs/gui.md of vehicle-sil) with the vehicle_sil_launch of these
# tools. Its Python packages are pinned in python/requirements.txt: with uv, `uv run` installs them (once, in its
# cache); without uv, install them into a Python 3.11+ yourself and name it with VEHICLE_SIL_PYTHON (Linux).
set -e
self=$(readlink -f -- "$0" 2>/dev/null || printf '%s' "$0")
tools=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd)
python_dir="$tools/python"
launch="$tools/bin/vehicle_sil_launch"
uv_python=""
if [ -f "$launch.exe" ]; then launch="$launch.exe"; fi
if command -v cygpath >/dev/null 2>&1; then
  # MSYS2: the launcher and the Python are Windows programs. uv's own CPython, not MSYS2's MinGW Python, for
  # which PyPI has no wheels of these packages.
  python_dir=$(cygpath -w "$python_dir")
  launch=$(cygpath -w "$launch")
  uv_python="--managed-python"
fi
export VEHICLE_SIL_LAUNCH="$launch"
export VEHICLE_SIL_CONTROL_STUBS="$python_dir/vehicle_sil_control/_generated"
export PYTHONPATH="$python_dir"
if command -v uv >/dev/null 2>&1; then
  exec uv run --quiet --no-project --no-build $uv_python --python '@PYTHON@' \
    --with-requirements "$python_dir/requirements.txt" python -X utf8 -P -m vehicle_sil_gui "$@"
fi
if [ -n "$uv_python" ]; then
  echo "vehicle-sil-gui: uv is not installed in this MSYS2 shell. Install it with  pacman -S mingw-w64-ucrt-x86_64-uv" \
       "(MSYS2's Python cannot install the GUI server's packages: PyPI has no MinGW wheels of them)." >&2
  exit 2
fi
python=${VEHICLE_SIL_PYTHON:-python3}
if ! "$python" -X utf8 -P -c 'import aiohttp, pydantic, yaml' 2>/dev/null; then
  echo "vehicle-sil-gui: uv is not installed, and $python (VEHICLE_SIL_PYTHON) is not a Python 3.11+ that has the" \
       "GUI server's packages. Install uv (https://docs.astral.sh/uv/), or install the packages into a virtual" \
       "environment with  python3 -m venv <dir> && <dir>/bin/python -m pip install --require-hashes -r" \
       "'$python_dir/requirements.txt'  and set VEHICLE_SIL_PYTHON=<dir>/bin/python" >&2
  exit 2
fi
exec "$python" -X utf8 -P -m vehicle_sil_gui "$@"
"""

CMD_WRAPPER = r"""@echo off
rem vehicle-sil-gui: the browser GUI's server (docs/gui.md of vehicle-sil) with the vehicle_sil_launch of these
rem tools. Its Python packages are pinned in python\requirements.txt: with uv, "uv run" installs them (once, in its
rem cache); without uv, install them into a Python 3.11+ yourself and name it with VEHICLE_SIL_PYTHON.
setlocal
set "ERRORLEVEL="
set "VSIL_TOOLS=%~dp0.."
set "VEHICLE_SIL_LAUNCH=%VSIL_TOOLS%\bin\vehicle_sil_launch.exe"
set "VEHICLE_SIL_CONTROL_STUBS=%VSIL_TOOLS%\python\vehicle_sil_control\_generated"
set "PYTHONPATH=%VSIL_TOOLS%\python"
where uv >nul 2>nul || goto no_uv
uv run --quiet --no-project --no-build --managed-python --python "@PYTHON@" --with-requirements "%VSIL_TOOLS%\python\requirements.txt" python -X utf8 -P -m vehicle_sil_gui %*
exit /b %ERRORLEVEL%
:no_uv
if not defined VEHICLE_SIL_PYTHON set "VEHICLE_SIL_PYTHON=python"
"%VEHICLE_SIL_PYTHON%" -X utf8 -P -c "import aiohttp, pydantic, yaml" 2>nul || goto no_packages
"%VEHICLE_SIL_PYTHON%" -X utf8 -P -m vehicle_sil_gui %*
exit /b %ERRORLEVEL%
:no_packages
echo vehicle-sil-gui: uv is not installed, and %VEHICLE_SIL_PYTHON% (VEHICLE_SIL_PYTHON) is not a Python 3.11+ that has the GUI server's packages. Install uv (https://docs.astral.sh/uv/), or, with a Windows Python (python.org, not MSYS2's), install the packages into a virtual environment with  python -m venv DIR  and  DIR\Scripts\python -m pip install --require-hashes -r "%VSIL_TOOLS%\python\requirements.txt"  and set VEHICLE_SIL_PYTHON=DIR\Scripts\python.exe 1>&2
exit /b 2
"""

SOCKETCAN_ROW = ("| `bin/vehicle_sil_socketcan_bridge` | the SocketCAN bridge between a SIL Kit CAN network and a CAN interface of this "
                 "computer (a CAN adapter, or a virtual one such as `vcan0`); it needs no privileges and sets nothing on the "
                 "interface: `vehicle_sil_launch run --connect <network>=<interface>` starts it from here (`--interface <name>`, `--list-targets` by hand) |\n")

README_PYTHON_POSIX = """The Control API client (`Control`, gRPC) from Python: put `<tools>/python` on `PYTHONPATH` and run with
`python/requirements-control.txt`:

    PYTHONPATH=<tools>/python uv run --no-project --no-build --python '{python_versions}' \\
      --with-requirements <tools>/python/requirements-control.txt python -P your_script.py

`Launch`, `Serve`, and offline `Timeline` / `timeline` CLI (`summary`, `can`, `j1939`, `export --format asc`, and `.dbc`/canonical `.json` `--codec`) need no `requirements-control.txt` (zero gRPC; JSON-only timelines use only Python's standard library, binary `.canlog` sidecars and `--codec` lazily load the bundled `vehicle_sil_can_log_c` under `python/vehicle_sil_control/_native/`, and `.yaml`/`.yml` codecs require PyYAML without `-S` — e.g. `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m ...`; always keep `*.timeline.json` and `*.canlog` paired when sharing, as sidecars are verified and read only when `can_log` is declared):

    PYTHONPATH=<tools>/python python3 -S your_launcher_script.py

Inspect legacy YAML files before upgrading to YAML 1.2 Core (`migrate-check` and `.yaml`/`.yml` codecs use PyYAML, which is included in `python/requirements-control.txt` as well as `requirements.txt`):

    PYTHONPATH=<tools>/python uv run --no-project --no-build --python '{python_versions}' \\
      --with-requirements <tools>/python/requirements-control.txt python -P -m vehicle_sil_control migrate-check simulation.yaml"""

README_PYTHON_WINDOWS = """The Control API client (`Control`, gRPC) from Python (Command Prompt; in MSYS2 bash, use `PYTHONPATH=<tools>/python`
and `/` paths, keeping `--managed-python`):

    set "PYTHONPATH=<tools>\\python"
    uv run --no-project --no-build --managed-python --python "{python_versions}" --with-requirements <tools>\\python\\requirements-control.txt python -P your_script.py

`Launch`, `Serve`, and offline `Timeline` / `timeline` CLI (`summary`, `can`, `j1939`, `export --format asc`, and `.dbc`/canonical `.json` `--codec`) need no `requirements-control.txt` (zero gRPC; JSON-only timelines use only Python's standard library, binary `.canlog` sidecars and `--codec` lazily load the bundled `vehicle_sil_can_log_c` under `python/vehicle_sil_control/_native/`, and `.yaml`/`.yml` codecs require PyYAML without `-S` — e.g. `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m ...`; always keep `*.timeline.json` and `*.canlog` paired when sharing, as sidecars are verified and read only when `can_log` is declared):

    set "PYTHONPATH=<tools>\\python"
    python -S your_launcher_script.py

Inspect legacy YAML files before upgrading to YAML 1.2 Core (`migrate-check` and `.yaml`/`.yml` codecs use PyYAML, which is included in `python\\requirements-control.txt` as well as `requirements.txt`):

    set "PYTHONPATH=<tools>\\python"
    uv run --no-project --no-build --managed-python --python "{python_versions}" --with-requirements <tools>\\python\\requirements-control.txt python -P -m vehicle_sil_control migrate-check simulation.yaml"""

README = """# vehicle-sil {version} tools ({platform})

Prebuilt tools of vehicle-sil {version}: the launcher and the browser GUI. Build your ECUs with the same
vehicle-sil version (the ECU project template: GIT_TAG v{version}).

| Path | What |
|---|---|
| `bin/vehicle_sil_launch{exe}` | checks and runs a simulation configuration (`check`, `run`, `run --scenario`, `run --control`, `test`; `serve` keeps one launcher for several runs) |
| `bin/vehicle_sil_can_bus_simulator{exe}` | the simple CAN network simulator (arbitration, transmission time, selective CAN fault injection): `vehicle_sil_launch` starts it from here when a run declares `faults` rules |
| `bin/vehicle_sil_ethernet_bridge{exe}` | the Ethernet bridge between a SIL Kit Ethernet network and a network interface of this computer: `vehicle_sil_launch run --connect <network>=<interface>` starts it from here. Its `npcap` (Windows) and `pcap` (Linux) backends need Npcap or libpcap installed, which this archive does not contain; `packet` and `tap` (Linux) need nothing. The Vector XL CAN bridge is not in this archive: build it with the Vector XL Driver Library and put it next to `vehicle_sil_launch` or in a directory on PATH |
{socketcan_row}| `bin/vehicle-sil-gui`{cmd} | the browser GUI's server, with the launcher above (needs Python 3.11+; with uv, `uv run` installs its packages) |
| `python/` | the GUI server (`vehicle_sil_gui`, with the built screen, the timeline page and the client files) and the Control API client (`vehicle_sil_control`, with its gRPC stubs and bundled `vehicle_sil_can_log_c` native library under `vehicle_sil_control/_native/` for binary `.canlog` queries); `requirements.txt` pins the GUI server and client packages with hashes, and `requirements-control.txt` pins the Control API client packages (`grpcio`, `protobuf`, and `PyYAML` for `.yaml` codecs and `migrate-check`; `Launch`, `Serve`, and JSON/inline `Timeline` need no extra packages) |
| `client/vehicle-sil-gui-client.mjs` | the GUI client library as one ES module (for a screen without a build: import it with a relative path, or load it from `vsil/vehicle-sil-gui-client.mjs` of the GUI server) |
| `client/vehicle-sil-gui-elements.mjs` | the parts (`<vsil-run-controls>` and the others) as one ES module; it imports `./vehicle-sil-gui-client.mjs`, so keep the two files together (the GUI server serves both under `vsil/`) |
| `client/vehicle-sil-gui-client-{version}.tgz` | the same library as an npm package with its types: `npm install <this file>`, then `import ... from '@vehicle-sil/gui-client'` |
| `client/README.md`, `README.ja.md` | API reference and custom-element guide for `@vehicle-sil/gui-client` (English and Japanese) |
| `client/vehicle-sil-timeline.js`, `.d.ts` | the element `<vehicle-sil-timeline>`, which draws a scenario run's timeline on a screen of your own: `<script src>` it, or import it (the npm package has it as `@vehicle-sil/gui-client/timeline`); the GUI server serves it as `timeline/vehicle-sil-timeline.js` |
| `gui_starter/` | a screen of your own to start from (parts in HTML and a short script; it loads the library and the parts from the GUI server's `vsil/`, so it has no copy of them): `vehicle-sil-gui --web gui_starter simulation.yaml` |
| `schema/` | the JSON Schemas of the configuration (`simulation.schema.json`), of a scenario (`scenario.schema.json`), of a scenario template (`scenario-template.schema.json`), of a CAN/J1939 signal codec YAML (`codec.schema.json`, `vehicle_sil_codec: 1`; canonical JSON codecs use `schema_version: 1`), of a request file of `vehicle_sil_launch run --request` (`run-request.schema.json`), of `<configuration>.dashboard.yaml` (`dashboard.schema.json`), and of `vehicle-sil.yaml` (`project.schema.json`), and of the files that `vehicle_sil_launch run --scenario --timeline` (`timeline.schema.json`) and `vehicle_sil_launch run --control-metrics` (`control-metrics.schema.json`) write (for tools that read them): an editor with a YAML language server completes and checks a file whose first line is `# yaml-language-server: $schema=<path of the schema>`. `get_tools.py` of the project template copies them to the project's `schema/` |
| `protocol/` | offline machine-readable contracts for the GUI server API (`openapi.yaml` covering all 32 `/api/*` HTTP endpoints across 30 paths, and Draft 2020-12 JSON Schemas under `schemas/` for WebSocket frames and `vehicle-sil-gui --json`) |
| `skills/` | official user-facing agent skills (`vehicle-sil-scenarios`, `vehicle-sil-debug`, `vehicle-sil-probe`) for AI coding agents; copy `skills/vehicle-sil-*` into your project's `.agents/skills/` (for Claude Code, also link them under `.claude/skills/`, e.g. `ln -s ../../.agents/skills/<name> .claude/skills/<name>`) |
| `LICENSE`, `THIRD_PARTY_NOTICES.md`, `licenses/` | the license of vehicle-sil and the notices and license texts of what these tools contain |

Put `bin` on PATH, then, next to your simulation.yaml:

    vehicle_sil_launch check simulation.yaml
    vehicle_sil_launch run simulation.yaml --scenario scenarios/<file>.yaml
    vehicle-sil-gui simulation.yaml
    vehicle-sil-gui --web <your built screen, or gui_starter> simulation.yaml

{python_usage}

To use the bundled agent skills in an existing project, copy `skills/vehicle-sil-*` into `<project>/.agents/skills/`
(projects created from the template already include them there). When upgrading via `get_tools.py`, `.agents/skills/`
is left untouched so local edits and links are preserved—review any local changes and copy `skills/vehicle-sil-*` into
`<project>/.agents/skills/` to update. For Claude Code, link each skill under `.claude/skills/<name>`
(`ln -s ../../.agents/skills/<name> .claude/skills/<name>`).

Documentation: https://github.com/rahanahu/vehicle-sil/tree/v{version} (README.md, docs/howto/first-ecu.md,
docs/simulation-run.md, docs/gui.md, docs/control-api.md, docs/ai-workflow.md, docs/ethernet-bridge.md).
"""

__all__ = [
    "CMD_WRAPPER",
    "README",
    "README_PYTHON_POSIX",
    "README_PYTHON_WINDOWS",
    "SH_WRAPPER",
    "SOCKETCAN_ROW",
]
