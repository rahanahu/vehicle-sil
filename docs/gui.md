# Browser GUI (`vehicle-sil-gui`)

[日本語](ja/gui.md)

`vehicle-sil-gui` is a tool that starts a simulation from the browser and reads and writes ECU variables with sliders, charts and other widgets. This page has a guide to using the GUI, and a reference for its arguments, its security and the features of its screens.

| Goal | Section |
|---|---|
| Watch and change values in the browser | "[Use the GUI](#use-the-gui)" |
| Build your own screen and have the GUI server serve it | The guide [Build your own screen for the browser GUI](howto/gui-screen.md) |
| Look up the arguments, the exit codes and how the GUI stops | "[Arguments and exit codes](#arguments-and-exit-codes)", "[Stopping and exiting](#stopping-and-exiting)" |
| Stop/restart individual ECUs, add unregistered diagnostics, or run direct Vector XL diagnostics | "[Individual ECU control and unregistered diagnostics](#individual-ecu-control-and-unregistered-diagnostics)" |
| Set project-wide GUI defaults (`vehicle-sil.yaml`) | "[Project configuration (`vehicle-sil.yaml`)](#project-configuration-vehicle-silyaml)" |
| See what the GUI protects against, and what it does not | "[Security](#security)" |
| Describe the layout of the Variables screen in a file | "[Dashboard files](gui-screens.md#dashboard-files)" |
| Monitor live, latest, replay, or external SIL Kit CAN traffic | "[The CAN monitor screen (`/can`)](gui-screens.md#the-can-monitor-screen-can)" |
| Read the timeline of a run: controls, colours and `Δt` | "[Logic analyzer](#logic-analyzer)" |
| Look up the rules that apply to your own screen | "[Reference for your own screen](gui-custom-screen.md#reference-for-your-own-screen)" |
| Find all external API specs, OpenAPI/JSON Schemas, and examples | [External API and Schemas](external-api.md) |
| Develop the GUI itself | "[Development](#development)" |

## Structure

The GUI server (Python) starts `vehicle_sil_launch` on the same computer and relays its progress and the ECU variables to the screen over HTTP and WebSocket. The launcher runs the simulation; the GUI only shows it. For tests and AI agents, the official interfaces remain `vehicle_sil_launch` and the Control API.

```mermaid
flowchart LR
  yours["Your own screen"] --> lib["Client library"]
  sample["Sample screens"] --> lib
  lib --> server["GUI server"]
  tool["Tool without a screen"] --> server
  server --> launcher["vehicle_sil_launch"]
  launcher --> ecu["ECU"]
```

Arrows point in the direction of the calls. The GUI is also an SDK for building your own screens. It has 4 parts:

| Part | Location | Role |
|---|---|---|
| GUI server | `gui/server` (the command is `vehicle-sil-gui`) | Starts the launcher, provides the API, and serves the screens' static files. |
| Server API | [gui/protocol](../gui/protocol/README.md) | Defines the HTTP and WebSocket shapes, the versioning and compatibility rules, and authentication, backed by offline-generated OpenAPI 3.1 (`build/gui-protocol/openapi.yaml`) and Draft 2020-12 WebSocket/CLI JSON Schemas (`build/gui-protocol/schemas/*.schema.json`, also bundled in `protocol/` of the prebuilt tools archive). Usable from any language. |
| Client library | [gui/client](../gui/client/README.md) (`@vehicle-sil/gui-client`) | A TypeScript library for the connection, run and time control, and ECU variables. It does not depend on any framework. `connect()` returns its front door: what a screen shows (`status`, `clock`, `controls`), the operations as Promises, and one variable at a time. |
| Sample screens | `gui/web` (Angular) | A reference implementation built only on the 3 parts above. The GUI server serves it unless you give `--web`. |

The library talks to the GUI server over HTTP and WebSocket ([gui/protocol](../gui/protocol/README.md) is the specification). The GUI server talks to the launcher through the launcher's stdin and stdout and through the Control Server (gRPC).

## Use the GUI

This guide uses the sample screens to start a simulation, read and write variables, pause and step time, and run a scenario.

### Prerequisites

| Requirement | Details |
|---|---|
| Template project | Complete step 1 of [Create your first ECU](howto/first-ecu.md): build the ECUs and add the tools' `bin` to `PATH`. |
| Python | 3.11 or later. If you have [uv](https://docs.astral.sh/uv/), uv installs Python and the packages. |
| Browser | A browser on the same computer as the GUI server. |

Run the commands in the template project's directory (the one that contains `simulation.yaml`). If you work from a build of the repository instead, use the right column:

| | Template project | Repository (after "[Quick start](../README.md#quick-start)" in the README) |
|---|---|---|
| Directory to run in | The one that contains `simulation.yaml` | The root of the repository |
| Command to start | `vehicle-sil-gui simulation.yaml` | `scripts/run-gui.py` |
| Configuration file used | `simulation.yaml` | `build/<preset>/examples/ecu_main/simulation.live.yaml` |

`examples/ecu_main/simulation.live.yaml` uses the same two ECUs as `simulation.yaml`. The stop time is chosen for each run.

### Overview

| Step | What you do | What you see |
|---|---|---|
| 1 | Start the GUI server | The Run screen in the browser, and the check result |
| 2 | Start the simulation | The state **Running** and the ECU log |
| 3 | Watch and write variables | Sliders and charts on the Variables screen |
| 4 | Pause time and advance one step at a time | Virtual time stopping, and how far a step advances it |
| 5 | Stop the run and exit | The result **Stopped** |
| 6 | Run a scenario | A table with the result of each scenario step |

"Step 1" to "Step 6" are the parts of this guide; anywhere else on this page, a "step" is a simulation step. The screen uses the same terms as this page, and text in bold is exactly what the screen shows.

### Step 1: Start the GUI server

```sh
vehicle-sil-gui simulation.yaml
```

#### Verify the GUI server

The terminal prints one URL line, and the browser opens.

```text
http://127.0.0.1:34457/#token=<token that changes on every start>
vehicle-sil-gui: open the URL above (it has the token); Ctrl+C stops the server
```

The browser shows the Run screen, with `simulation.yaml` selected under **Configuration file**. The GUI checks the selected configuration file at once, so the **Check** card shows **✓ Check: Passed (errors: 0, warnings: 0, notes: 0)** and the participants `Engine` and `Dashboard`.

#### Troubleshoot the GUI server

| Symptom | Cause | Fix |
|---|---|---|
| `vehicle-sil-gui` is not found | The tools' `bin` is not on `PATH`. | Run the `export PATH=...` line that `get_tools.py` printed. |
| The browser does not open | The environment cannot start a browser, or the browser cannot open a temporary file. | Paste the printed URL into the browser, including everything after `#token=`. |
| The screen says the token was rejected | The GUI server was restarted and issued a new token, or the URL lacks `#token=`. | Open the new URL printed by the GUI server in a new tab, or paste it into the address bar and reload. |
| `vehicle-sil-gui` exits with exit code 2 | An argument is wrong, or the launcher, the Python packages or the port cannot be used. | Follow the printed message (see "[Arguments and exit codes](#arguments-and-exit-codes)"). |
| A browser on another computer cannot open it | The GUI server listens on 127.0.0.1 only. | Use SSH port forwarding (see [Run on several computers](howto/multi-pc.md)). |

### Step 2: Start the simulation

Click **Start** at the top of the Run screen.

#### Verify the start

| Where to look | What it shows |
|---|---|
| The status bar at the top | **● Running**, with the phases going through **Check**, **Start**, **Join** and **Run** in that order. |
| **Participant status** | `Engine` and `Dashboard` show **● Joined** and **Variables: connected (18)**. |
| **Log** | Lines from `Dashboard` (such as `t=500 ms engine speed 1200 rpm (5 messages)`) keep coming. |

#### Troubleshoot the start

| Symptom | Cause | Fix |
|---|---|---|
| **Start** cannot be clicked | The check has errors. | Read the text under **Findings**, fix the configuration file or the ECU, and click **Check again** (see [simulation-check.md](simulation-check.md)). |
| **Variables: connected** does not appear | The launcher or the ECU does not support reading and writing variables. | Check "Reading and writing ECU variables" in "[Requirements](#requirements)". |

### Step 3: Watch and write variables

Open **Variables** in the navigation. The template has a dashboard file (`simulation.dashboard.yaml`; in a repository build, `scripts/run-gui.py` uses `examples/ecu_main/simulation.live.yaml` together with `simulation.live.dashboard.yaml`, which also includes the `rpm-bar` panel), so the screen shows the throttle of `Engine` (`Engine.engine.throttle`) as a slider and the engine speed (`Engine.engine.speed`) as a chart. Move the **Throttle** slider from 20 % to 40 % (when using your own ECUs, replace `Engine.engine.throttle` with your `<Participant>.<variable>` name).

#### Verify the variables

Below the slider, the screen shows the virtual time at which the write was applied, such as **✓ Applied in the step at 6.600 s**, and **Engine speed** rises from 1200 rpm to 1600 rpm. **Value at 8.870 s** below a value is the virtual time of the step in which that value was read.

![The Variables screen of the browser GUI. After the throttle is moved from 20 % to 60 %, the engine speed chart rises from 1200 rpm to 2000 rpm](images/gui-variables.png)

#### Troubleshoot the variables

| Symptom | Cause | Fix |
|---|---|---|
| A reason appears instead of the variables | There is no run, or the setup cannot read and write variables. | Start a run as in step 2. If the reason still appears, check "[Requirements](#requirements)". |
| A slider or switch cannot be used | The variable cannot be written: it is an output, the run has ended, the ECU is disconnected, or similar. | Read the reason shown in the widget (see "[Behavior common to all widgets](gui-screens.md#behavior-common-to-all-widgets)"). |
| The variable you look for is missing | Variables that are not in the dashboard file, and monitoring variables, appear at the end or in collapsed sections. | Enter part of the variable's name in **Filter by name** at the top. |

### Step 4: Pause time and advance one step at a time

1. Go back to the Run screen and click **‖ Pause** in the status bar.
2. In the **Time** card, enter `100` in **Step by (ms)** and click **Step**.
3. Click **▶ Resume**.

#### Verify pausing and stepping

| After | What it shows |
|---|---|
| Pause | The state in the status bar and in the **Time** card becomes **Paused**, and **Virtual time** stops advancing. |
| Step | **Virtual time** advances by 100 ms (for example, from 10.175 s to 10.275 s), and the card shows "The last step advanced 100 ms (the launcher rounds a step up to whole time steps)." |
| Resume | The state returns to **Running**, and **Virtual time** advances. |

You can edit values on the Variables screen while paused. Ordinary edits stay buffered locally for that screen until you press **Step** or **Resume** (only direct queued writes such as `enqueue()` wait as **Accepted** in the ECU queue before the next step). To set a value before the first step, select **Start paused** before you start (see "[Time control](#time-control)").

### Step 5: Stop the run and exit

Click **Stop** to stop the simulation, then press Ctrl+C in the terminal to exit the GUI server.

#### Verify the stop

The **Result** card shows **■ Stopped** and **How it ended: Stopped**. A run that you stop is not a failure; its result is **Stopped**. After Ctrl+C, `vehicle-sil-gui` exits with exit code 0. If you press Ctrl+C during a run, the GUI server stops the simulation first, then exits (see "[Stopping and exiting](#stopping-and-exiting)").

### Step 6: Run a scenario

A scenario ([scenario.md](scenario.md)) is a file that sets variables in a fixed sequence of steps and checks the results. The screen lists the scenarios in `scenarios/` next to the configuration file (or in the directories listed under `paths.scenarios` in `vehicle-sil.yaml`).

1. Start the GUI with `vehicle-sil-gui simulation.yaml` (if it is still running, select `simulation.yaml` under **Configuration file**).
2. Select `throttle_step.yaml` under **Scenario**.
3. Click **Start**.

#### Verify the scenario run

| Where to look | What it shows |
|---|---|
| The **Check** card (before the start) | "The scenario scenarios/throttle_step.yaml was checked too (steps: 6)." |
| The **Result** card | **✓ Passed** and **How it ended: The scenario ended** |
| The **Scenario** card | **✓ The scenario passed**, and a table of the scenario steps with their line, state and virtual time (for example, `set Engine.engine.throttle = 50` with **✓ Passed** and **0 ms**) |
| The **Timeline** link in the **Scenario** card | Opens a new tab with a chart of the steps and the values the scenario wrote and saw, in the GUI's language (see "[Timeline of a scenario run](#timeline-of-a-scenario-run)") |

While a scenario runs, you cannot write variables. For the detailed rules, see "[Scenarios](#scenarios)".

### What to read next

- Decide the layout of the Variables screen → "[Dashboard files](gui-screens.md#dashboard-files)"
- Save what you did in the GUI as a scenario file → "[Save your actions as a scenario](#save-your-actions-as-a-scenario)"
- Add a part to the sample screens, build your own screen, or drive the GUI from a tool → "[Build your own screen](gui-custom-screen.md#build-your-own-screen)" compares the 3 ways

## Requirements

| Feature | Requirement |
|---|---|
| Starting the GUI server | Python 3.11 or later and [uv](https://docs.astral.sh/uv/) |
| Checking and running a simulation | A `vehicle_sil_launch` whose `features` in `version --json` include `events`, `stdin-commands`, `request`, `time-commands`, `stdin-run-until`, `state`, `speed`, `start-paused`, `scenario`, `manual-participants`, `control-server` and `initial-control-v1` (every launcher of the same vehicle-sil version built with the Control Server has them; see [simulation-events.md](simulation-events.md)) |
| Time control | `time-commands`, `speed` and `start-paused` in `features` (all required, see above) |
| Reading and writing ECU variables (required to start the GUI server) | A launcher with a Control Server (`control-server` and `initial-control-v1` in `features`; built with `-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON`, for example with the presets `linux-gcc-control` or `windows-mingw-control`; see [control-api.md](control-api.md)), Python gRPC for the GUI server (`grpcio`, `protobuf`; `uv sync` installs them), and gRPC stubs generated from the same `proto/` (bundled in the prebuilt tools) |
| A simulation to run | A configuration file and the ECU executables it lists (the launcher starts them for check and run) |
| Screens | A build of the sample screens (the output of `npm run build` in `gui/web`) or a build of your own screen (`--web`) |
| Browser | A desktop browser: a current Chromium-based one (Chrome, Edge), which the tests use; Firefox should work too. The features that the screens and the timeline use need Chrome or Edge 123 or later (`light-dark()`), or Firefox 121 or later (`:has()`) |

- The prebuilt tools (see "[Quick start](../README.md#quick-start)" in the README) contain everything except Python: a launcher with a Control Server, the GUI server, the built screens and the gRPC stubs. You need only Python 3.11 or later; if you have uv, uv installs Python and the packages too. On Windows, use `uv` (`mingw-w64-ucrt-x86_64-uv` or Windows `uv`) so the GUI runs on a standard Windows Python with prebuilt PyPI wheels (`aiohttp`, `pydantic-core`, `grpcio`); MSYS2's `mingw-w64-ucrt-x86_64-python` cannot install the GUI packages (see "[Windows Python and `uv` matrix](build.md#windows-python-and-uv-matrix)" in build.md).
- Keep the GUI server, the launcher, and the client library on the same distribution version: compare `vehicle-sil-gui --version`, `vehicle_sil_launch version`, and your installed `@vehicle-sil/gui-client@<version>` (or the matching `client/` directory including `chunks/`). At startup, the GUI server refuses a launcher whose exact distribution version (including pre-release) or required `features` do not match (exit code 2; see below). The client library checks `vehicle_sil_gui` in `api/app` and WebSocket `hello` and stops on a mismatch (custom clients must check it too).
- If one of these is missing, the GUI server does not start. Before it listens, opens a browser or starts a run, it prints once on stderr why it cannot start, the module or executable concerned, the version found and the version needed, the Python it used, and what to run next (see [build.md](build.md)), and exits with exit code 2. There is no longer a mode without variables (`--no-variables` was removed).
- Using the screens needs no Node.js. Building them does: Node.js `^24.15.0 || ^26.0.0` (`gui/web/.nvmrc`: `24`) and npm `>= 11.12.1` as specified in `gui/web/package.json` and enforced by `gui/web/.npmrc` (`engine-strict=true`; see [gui/web/README.md](../gui/web/README.md)).

## Arguments and exit codes

```sh
vehicle-sil-gui [options] [<configuration file>]
```

| Argument | Meaning |
|---|---|
| `<configuration file>` | The file selected when the screen opens (a file under `--root`) |
| `--root <dir>` | The directory whose files the screen can choose from. Default: the directory of the given configuration file, otherwise the current directory |
| `--port <n>` | The port to listen on (127.0.0.1). The default 0 picks a free port. 80 cannot be used (browsers drop the port from `Host`) |
| `--no-browser` | Do not open the browser |
| `--direct-xl PEER SIL DIRECT BRIDGE` | Approve a `--root`-relative standalone peer YAML (`vehicle_sil_peer: 1`) together with its SIL executable, direct Vector XL executable, and Vector XL bridge executable (repeatable; executable relative paths resolve from the GUI server's startup directory; requires authentication, so cannot be combined with `--no-auth`) |
| `--launcher <path>` | The path of `vehicle_sil_launch` (a path that ends in `.py` is run with this Python) |
| `--external-registry <uri>` | Connect each run to a user-started loopback SIL Kit registry at `silkit://<loopback-host>:<port>` (port 1 to 65535, no path), such as official `sil-kit-registry` started with `--dashboard-uri` (see "[Observing GUI runs in Vector SIL Kit Dashboard](#observing-gui-runs-in-vector-sil-kit-dashboard)") |
| `--web <dir>` | Serve your own screen: its build output directory (must contain `index.html`). Default: the sample screens (see "[Files served with `--web`](gui-custom-screen.md#files-served-with---web)") |
| `--dev-origin <origin>` | Also accept requests from the screen's development server (`ng serve`, Vite and others; only of the form `http://127.0.0.1:<port>`) (see "[Use a development server](gui-custom-screen.md#use-a-development-server)") |
| `--json` | Print `{"vehicle_sil_gui": 7, "url": ..., "port": ..., "pid": ..., "instance": ...}` on one line instead of the URL (when a tool starts the GUI; with `--no-auth`, also `"auth": false` and no `#token=...` in `url`/`dev_url`) |
| `--keep-runs <n>` | Number of completed scenario timeline files kept on the server (default 4; minimum 1). Failed runs are kept ahead of older passing runs. |
| `--stop-timeout <seconds>` | On exit, how long to wait for a running simulation to stop before signaling the launcher. By default the server waits for the launcher to finish |
| `--participant-start-timeout-ms <ms>` | Wall-clock wait for required participants during startup (default 30000 ms) |
| `--participant-stop-timeout-ms <ms>` | Launcher’s wall-clock wait per participant shutdown stage (default 10000 ms) |
| `--check-timeout <seconds>` | The time limit of a check (including `--describe` of each ECU) (default 120). After that, the check is stopped |
| `--silent-after <seconds>` | If the running launcher prints nothing (not even a heartbeat) for longer than this, notify the screen (default 5; 1 or more) |
| `--no-save` | The screen saves no configuration file. Use it when the GUI is only for looking, or others may see the token (see "[Security](#security)") |
| `--allow-command-changes` | The screen also saves an edit that changes the commands that run, and new files. Then anyone with the token can run any command as you (see "[Security](#security)"). Not together with `--no-save` |
| `--no-auth` | Disable token authentication for HTTP API and WebSocket connections (prints a warning on stderr and omits `#token=...` from the URL). Any local process on this computer can control simulations and edit configurations under `--root`; `127.0.0.1`, `Host`, `Origin`, CSP and `--root` checks still apply (see "[Security](#security)") |

| Exit code | Meaning |
|---|---|
| 0 | Stopped (Ctrl+C, SIGTERM) |
| 1 | Failure while running |
| 2 | Argument error (an unknown option such as the removed `--no-variables` included), a missing requirement (gRPC, protobuf, matching gRPC stubs, a launcher with `control-server` and `initial-control-v1`), or the launcher or the port cannot be used |

### What happens at startup

- The GUI server prints `http://127.0.0.1:<port>/#token=<...>` on one line and opens it in the browser.
- It does not pass the URL to the browser directly. It has the browser open a temporary file that only you can read (a page that only redirects to the URL; deleted after 30 seconds or when the server exits).
- With `--no-auth`, the printed URL is `http://127.0.0.1:<port>/` (no `#token=...`), the browser opens it directly without a temporary file, and a warning is written to stderr (and `--json` includes `"auth": false`).
- If the browser cannot open that file (a browser that cannot read the temporary directory, for example), or no browser opens, paste the printed URL into a browser.
- Ctrl+C stops the server. A running simulation is stopped first.
- When you select a configuration file on the screen, the launcher checks it, running each ECU with `--describe`, and the screen shows the `--describe` output of each participant (step size, networks, number of variables).
- Relative executable paths in the configuration file are relative to the directory that contains the configuration file (the launcher's rule).
- If you start without `--web` and there is no build of the sample screens (`npm run build` in `gui/web`), the server shows a page with the build instructions.

### Project configuration (`vehicle-sil.yaml`)

An optional `vehicle-sil.yaml` file at `--root` configures project-wide defaults for `vehicle-sil-gui` (the default simulation file and root-relative locations for scenarios, dashboard, and recordings). When `vehicle-sil.yaml` is absent, legacy sibling resolution applies (`scenarios/` and `<configuration>.dashboard.yaml` next to each configuration file).

```yaml
# yaml-language-server: $schema=schema/project.schema.json
vehicle_sil_project: 2
simulation: configs/bench/simulation.yaml
paths:
  scenarios:
    - scenarios/common
    - configs/bench/scenarios
  dashboard: dashboards/bench.dashboard.yaml
  recordings: recordings
```

| Key | Required | Details |
|---|---|---|
| `vehicle_sil_project` | Yes | Format version. Always integer `2`. |
| `simulation` | No | Default simulation configuration file under `--root` (root-relative `.yaml` or `.yml` path; must contain `vehicle_sil_simulation` and cannot name `vehicle-sil.yaml` itself). Used when `vehicle-sil-gui` starts without a `<configuration file>` positional argument; an explicit CLI `<configuration file>` takes precedence. |
| `paths` | No | Mapping of optional root-relative project paths (`scenarios`, `dashboard`, `recordings`). May be empty (`{}`). |
| `paths.scenarios` | No | Root-relative scenario directory string or non-empty list of up to 32 directories under `--root`, scanned in order (duplicates are deduplicated) instead of the default sibling `scenarios/` directory next to each configuration file. Directories that do not exist yet are allowed. |
| `paths.dashboard` | No | Root-relative dashboard YAML file (`.yaml` or `.yml`, not `vehicle-sil.yaml` itself) under `--root`. When set, overrides `<configuration>.dashboard.yaml` for configurations under `--root`; custom `panels:` listed inside that dashboard file still resolve relative to the dashboard file's own directory. |
| `paths.recordings` | No | Root-relative directory under `--root` exposed as `recording.directory` in `GET api/recording`. May not exist yet. |

- **Path rules**: every path in `vehicle-sil.yaml` is resolved relative to `--root` using `/` separators. Leading or trailing `/`, empty segments (`//`), `.` or `..`, backslashes (`\`), `:` / drive letters, hidden `.`-prefixed segments, and paths escaping `--root` are rejected.
- **Symbolic links**: for directory paths (`paths.scenarios` and `paths.recordings`), symbolic links anywhere in the existing directory chain under `--root` are rejected. For file paths (`simulation`, `paths.dashboard`) and `vehicle-sil.yaml` itself, broken symlinks or symlinks leading outside `--root`, to hidden paths, to non-YAML/non-regular targets, or to `vehicle-sil.yaml` itself are rejected.
- **Save protection**: `vehicle-sil.yaml`, the configured `paths.dashboard` file, and files inside `paths.scenarios` directories cannot be overwritten or created through `POST api/config`, even with `--allow-command-changes` (see "[Security](#security)").
- **Reading limits and errors**: follows the unified YAML 1.2 Core input contract ([yaml-input-contract.md](yaml-input-contract.md); legacy `vehicle_sil_project: 1` is rejected—run `python3 -m vehicle_sil_control migrate-check vehicle-sil.yaml` before upgrading). UTF-8 without NUL bytes, at most 64 KiB, single YAML document (`---` second document rejected), no YAML aliases/anchors/merge (`&name`, `*name`, `<<`), no explicit tags, nesting depth up to 8, up to 1000 values, and scalar length up to 1024 characters; duplicate keys, unknown keys, and non-string path values (such as `null`) are rejected (`on`/`off`/`yes`/`no` are valid strings). An invalid `vehicle-sil.yaml` or a missing/non-simulation `simulation` target causes `vehicle-sil-gui` to exit with exit code `2` at startup.
- **Editor completion**: the JSON Schema is [schema/project.schema.json](../schema/project.schema.json) (bundled as `schema/project.schema.json` in both the project template and prebuilt tools archives). Put `# yaml-language-server: $schema=schema/project.schema.json` on the first line of `vehicle-sil.yaml` for editor completion and validation.

### Hot Start and Cold Start

The GUI server can pre-warm a resident `vehicle_sil_launch serve` process through `POST api/prepare` (Hot Start) when a configuration is eligible, and falls back to per-run Cold Start (`serve --once`) automatically otherwise.

- Hot Start skips restarting the `vehicle_sil_launch` process only; `--describe`, the Control Server, the SIL Kit registry/controller, and ECU startup still run from virtual time 0 on every run, and you can inspect the per-phase startup breakdown via Events v4 `phase` events (`t_ms`; see "[Events (`serve [--once]`)](simulation-events.md#events-serve---once)").
- The server falls back to Cold Start (`serve --once`) when a configuration fixes `registry_uri` or sets `manual: true` on a participant, when manual participants are requested for the run (`manual` in the GUI/API, equivalent to `--manual`), when `VEHICLE_SIL_TRACE` is set, or if the resident launcher exits unexpectedly (see "[Running sequentially in one launcher (`vehicle_sil_launch serve`)](simulation-run.md#running-sequentially-in-one-launcher-vehicle_sil_launch-serve)").

### How the launcher is found

The GUI server looks for the launcher in `--launcher <path>`, the environment variable `VEHICLE_SIL_LAUNCH`, and `PATH`, in that order.

| Situation | What happens |
|---|---|
| The launcher found on `PATH` is in the current directory | The server does not use it and exits with exit code 2. |
| The launcher is of another vehicle-sil version than this GUI server (compared in full, pre-release included) | The server prints both versions (use the `vehicle_sil_launch` of the same version) and exits with exit code 2. A launcher replaced while the server runs is refused the same way (`launcher-unusable`). |
| The launcher lacks one of the features above in `features` | The server prints what is missing (use the `vehicle_sil_launch` of the same vehicle-sil version) and exits with exit code 2. A launcher replaced while the server runs is refused the same way (`launcher-unusable`). |

The server refuses a launcher in the current directory because Windows searches the current directory before `PATH`: starting the GUI in a folder you received from someone would run whatever program is in it. To use that launcher, name it with `--launcher`.

### Start script in the prebuilt tools

With the prebuilt tools, add their `bin` to `PATH` and start the GUI in the directory of the configuration file, as in `vehicle-sil-gui simulation.yaml`. `bin/vehicle-sil-gui` (`bin\vehicle-sil-gui.cmd` in the Windows command prompt) does the following:

| What it does | Details |
|---|---|
| Passes the launcher | Passes the tools' `vehicle_sil_launch` to the GUI server in the environment variable `VEHICLE_SIL_LAUNCH`. |
| Passes the gRPC stubs | Passes the tools' stubs in the environment variable `VEHICLE_SIL_CONTROL_STUBS`. |
| Installs the packages and starts | With `uv run`, installs the packages in `python/requirements.txt` (versions and hashes pinned) and starts the server (from the second start on, uv installs them from its cache). |
| Chooses Python | uv chooses a version for which the pinned packages have wheels (from 3.11 up to the tested version in `.python-version`), and downloads it if needed. |

- Packages are never built from source.
- Without uv, install the packages into a virtual environment of Python 3.11 or later with `python -m pip install --require-hashes -r <tools>/python/requirements.txt`, and name that Python in the environment variable `VEHICLE_SIL_PYTHON`. If something is missing, the script says so and exits with exit code 2.
- The GUI server's Python does not load modules from the current directory (`python -P`).
- Because `bin/vehicle-sil-gui` launches the server through `uv run`, automation stopping it should send `SIGTERM` or signal the process group (`killpg` on POSIX, `taskkill /T` on Windows) rather than sending `SIGKILL` to the `uv` PID alone (which would leave the child Python process running).
- When starting `vehicle-sil-gui` from a wrapper script and reading `--json` from stdout, avoid letting long-lived grandchild handles inherit the read pipe indefinitely (for example, do not hold stdout/stderr pipes open across unrelated subprocesses, and read only the first JSON line instead of waiting for process EOF). A `--port` conflict exits immediately with exit code `2`.

### Start from the repository

Run `uv sync` at the root of the repository, then start the GUI and name the launcher you built with `--launcher`. The command below uses the ECU example from the build (`build/<preset>/examples/ecu_main/`; CMake copies the configuration file next to the executables).

```sh
uv run vehicle-sil-gui --launcher build/<preset>/tools/launch/vehicle_sil_launch \
  build/<preset>/examples/ecu_main/simulation.yaml
```

`scripts/run-gui.py` does this in one command. It looks under `build/` for a launcher with a Control Server and starts the GUI server with the example's `simulation.live.yaml` next to it. It does not build anything.

```sh
scripts/run-gui.py
```

| Situation | What `scripts/run-gui.py` does |
|---|---|
| The launcher, the example, the screen build or uv is missing | Prints the command that makes it and exits with exit code 1. |
| A file given with `--launcher` or as the configuration file does not exist | Argument error (exit code 2). |
| `--launcher` names a launcher outside `build/` (one from extracted tools, for example) | There is no example next to it, so give the configuration file too. |
| With `--dry-run` | Prints only what it found and the command it would run. |

- The printed commands are meant to be run at the root of the repository. When you call the script from another directory, the first line says where to run them.
- A build keeps each bridge in a directory of its own (`build/<preset>/bridges/<name>/`), and the launcher looks for a bridge next to itself or on `PATH`. The script puts the directories of the bridges that the launcher's build has first on the GUI server's `PATH`, so that a run connected outside (`--connect`) and the list of connections find them. A launcher outside `build/` has its bridges next to it.
- On Windows, Ctrl+C stops everything. If only this script's process ends (a tool ends it, or you use End task), the GUI server and the running simulation keep running. To stop it from a tool, stop the whole process tree (`taskkill /T /PID <pid>`).

### Alternate Workbench sample app (repository only)

> [!NOTE]
> The standard `vehicle-sil-gui` screen (including the prebuilt tools archive) already includes the built-in **Workbench** high-density view (`Standard` / `Workbench` toggle, `S` / `M` / `L` density, filter chips, and per-bus gates) on the **Variables** screen (`/variables`; see "[Standard and Workbench views](gui-screens.md#standard-and-workbench-views)"). You do **not** need to build `gui/web/workbench` to use it.

`gui/web/workbench` is a separate, repository-only English-language sample application built on `@vehicle-sil/gui-client` (not included in the prebuilt tools archive). To build and start it from the repository root:

~~~sh
npm --prefix gui/web/workbench ci
npm --prefix gui/web/workbench run build
scripts/run-gui.py --workbench
~~~

The top **Network** menu selects a simulation configuration and calls `POST api/prepare` to use Hot Start when eligible (see "[Hot Start and Cold Start](#hot-start-and-cold-start)"). When a configuration defines `variants:`, a **Variant** menu appears and re-prepares with `{ file, variant }`. Each **Start** performs a single check before running, and Workbench views identify runs by configuration file and status rather than numeric run IDs. **Network Designer** edits its buses and ECU channel mappings. The top **Scenario** menu lists runnable YAML files in the server's `scenarios/` directory next to that configuration; when a scenario defines `cases:`, a **Case** menu appears (disabling cases whose `only:` excludes the selected variant), and the **Scenario** tab shows the typed **Scenario parameters** table (with provenance badges, typed inputs, and individual/all reset). **Free run** and **Record & start** have no automatic stop when **Stop at (ms)** is blank. A supplied limit applies to both Check and Start.

When a recorded run is started with **Record & start**, **Load recording** on the **Scenario** tab loads the recorded scenario YAML both mid-run (where `end_ms` is omitted so replay stops at the last `set` step) and after the run ends (where `end_ms` is finalized from the recorded run's end virtual time). When a scenario is selected and the launcher supports `scenario-handover`, **After scenario** lets you choose **Stop run** (default) or **Pause for manual control**; selecting **Pause for manual control** disables and omits **Stop at (ms)**. After a passed handover, **ECU I/O** unlocks on the same run so you can write inputs and continue with **1 step**, **Resume**, or **Speed**.

In **Settings → Scenario folder**, choose a local directory for opening and saving YAML from the **Scenario** tab. If the browser offers read-only folder access, **Save YAML** downloads the file. To run a local file on the server, put it in the selected network's server-side `scenarios/` directory and refresh the run list.

### Observing GUI runs in Vector SIL Kit Dashboard

Pass `--external-registry silkit://<loopback-host>:<port>` to `vehicle-sil-gui` (or to `scripts/run-gui.py`) to attach standard **Start** runs in the browser GUI and Workbench to a user-started official `sil-kit-registry` connected to Vector SIL Kit Dashboard (see "Observing runs in Vector SIL Kit Dashboard (`--external-registry`)" in [simulation-run.md](simulation-run.md#observing-runs-in-vector-sil-kit-dashboard---external-registry)).

```sh
sil-kit-registry --listen-uri silkit://127.0.0.1:8500 --dashboard-uri http://localhost:8082
vehicle-sil-gui --external-registry silkit://127.0.0.1:8500 simulation.yaml
# or, from a repository build:
scripts/run-gui.py --external-registry silkit://127.0.0.1:8500
```

- While idle (including Hot Start `POST api/prepare`), no participant connects to the external registry. Clicking **Start** mints a fresh `silkit://<host>:<port>/vsil-<16hex>` URI for that run, and clicking **Stop** followed by **Start** creates a separate Simulation in Vector SIL Kit Dashboard without mixing data from the previous run.
- Participants whose `command` in the configuration file (or selected variant) passes `--silkit-config` with a `Remote` metrics sink report standard SIL Kit metrics to Vector SIL Kit Dashboard while the GUI run is active.

## Stopping and exiting

| Action | What happens |
|---|---|
| **Stop** on the screen | Sends `stop` to the launcher's stdin; the launcher stops in order. |
| **Force stop** on the screen | Sends `stop` once more; the launcher stops without waiting for the participants to exit. Available directly from the top control bar across tabs while stopping or when manual participants remain. |
| The server exits (Ctrl+C, SIGTERM, terminal closed) | Stops a check at once, and closes the launcher's stdin so that the launcher stops in order. |
| A second Ctrl+C | Skips the waits. |
| The server is killed | The launcher sees the end of stdin and stops by itself. |

- A launcher that does not read stdin stops neither with **Stop** nor with **Force stop**. In that case, stop the server.
- When the server exits, it closes the launcher's input and waits for it to finish. If `--stop-timeout` is given and the launcher has not stopped within that time, the server sends SIGTERM (on Windows, Ctrl+Break) to its process group and kills the group 5 seconds later (on Windows, `taskkill /T /F`). A second signal skips both the initial wait and the 5-second wait. With no timeout, a launcher that cannot finish needs a second signal to force it to stop.
- The server can stop only the launcher and what is in the launcher's process group. Cleaning up the participants is the launcher's job (the launcher starts the participants in a process group of their own).
- If the launcher has exited but a process it started still holds its output open, the server waits 2 seconds, then ends the run and notifies the screen. That process may still be running.
- When running `bin/vehicle-sil-gui` via `uv run` from automation, stop it with `SIGTERM` or by signaling its process group (`killpg` on POSIX, `taskkill /T` on Windows) rather than `SIGKILL` to the `uv` PID alone.

## Security

The GUI server can start processes (the launcher starts the commands in the configuration file). It is therefore built on the assumption that only you use it, on your own computer, and protects itself as follows.

- **Listen address**: it listens on 127.0.0.1 only. Other computers cannot open it (to view it through SSH port forwarding, see [howto/multi-pc.md](howto/multi-pc.md); forward to the same port number). It accepts `Host` only as `127.0.0.1:<port>` (not `localhost`: a browser may connect to `::1` first, and another program can listen there).
- **Token**: by default, the server creates a new token on every start. The token is only in the printed URL, after `#token=`, and the screen removes it from the URL once it has read it. The API and WebSocket do not answer without the token. Do not give the URL to anyone. Only when `--no-auth` is passed explicitly does the server disable HTTP API and WebSocket token authentication; all other protections below (`127.0.0.1`, `Host`, `Origin`, no CORS, CSP, `--root`, `--no-save`, `--allow-command-changes`, external target checks, and the launcher's gRPC Control Server token) remain active.
- **Other web pages**: the server rejects requests from other web pages (`Host` and `Origin` checks; CORS is not allowed).
- **Configuration files**: the screen can use only configuration files under `--root`. Paths that lead outside it, and symbolic links that point out of the root, are rejected when checked (this cannot stop someone from swapping a link inside the root after the check, but anyone who can write to the root can put a configuration file there directly). The server builds the launcher's arguments in a fixed form and accepts no arbitrary command, except when it was started with `--allow-command-changes` (see "Saving a text" below).
- **Checking a text that is not saved**: a check of a configuration's text sent by a screen (`text` of `POST api/check`) starts nothing: the launcher takes each executable's `--describe` output from descriptions that the server saved from a check of the saved file. When the server has no such descriptions, or the saved file has changed since, it first checks the saved file, so its executables start with `--describe` (as when the Run screen opens a file). The server reads a configuration file's text for a screen (`GET api/config`); a screen can read only the text of configuration files under the root (not of a path with a part that starts with `.`, nor of a file without `vehicle_sil_simulation` near its top); the descriptions are in a temporary directory of the server, removed when it stops (see "The text of a configuration file" in [gui/protocol/README.md](../gui/protocol/README.md#the-text-of-a-configuration-file-apiconfig-text-of-apicheck-apidescribe)).
- **Saving a text**: a screen can save the text of a configuration file (`POST api/config`). By default, the server saves only an edit that keeps the commands that run: the launcher's check of the text compares it with the saved file (`check --compare-commands`), and the server saves only when the launcher says `"same"` (an edit of the networks, of their mapping or of `external`). The server compares no YAML itself, and saves nothing that cannot be compared. It writes only configuration files under the root: an existing one that `GET api/configs` lists as a simulation configuration, with the stamp that the screen read, through a new file in the same directory that replaces it. Every other file that it writes is in a temporary directory. `--no-save` saves nothing. With `--allow-command-changes`, the server also saves an edit that changes the commands that run, and makes new files (not dashboard files, nor in a `scenarios` directory). Anyone with the token can then run any command as you: they save it in a configuration file, and it starts with `--describe` at the next check. This includes the code of a screen served with `--web` and of its panels, which run on the same origin. Even by default, anyone with the token can rewrite what the launcher does not compare in the configuration files that the screen lists (the networks, `external`, `params`, comments, and a text whose check fails), and the server keeps no copy of the old content: when you use the GUI only to look, or others may see the token, start it with `--no-save`. With `--allow-command-changes`, the server says so on its standard error when it starts, and `allowed.save` of the API carries the same caution for the screen (see "Saving a text" in [gui/protocol/README.md](../gui/protocol/README.md#saving-a-text-post-apiconfig)).
- **ECU variables**: the server reads and writes them through the launcher's Control Server (a free port on 127.0.0.1).
  - For each launcher process, the server creates a new token and passes it to the launcher in a file that only you can read (`vehicle-sil-gui-control-*.txt` in the temporary directory; mode 0600 on POSIX).
  - A launcher started for one run (`vehicle_sil_launch serve --once`): the file is deleted after the launcher has read it (when the Control Server starts listening), and again when the run ends.
  - A persistent launcher (`vehicle_sil_launch serve`, prepared with `POST api/prepare`): the launcher reads the file again at the start of each of its runs, so the file stays while that launcher runs and is deleted when it exits (when the configuration changes, when it fails, or when the GUI server stops).
  - This token appears nowhere in the launcher's arguments, in events, in notifications to the screen or in error messages. Other processes on the same computer cannot use the Control Server without it.
  - The GUI server connects only to the `127.0.0.1:<port>` that the launcher reported.
  - Writes from the screen pass the same checks as the rest of the API (token, `Host`, `Origin`), and only values whose type and range fit reach writable variables in the variable list.
- **Scenarios**: the server passes to the launcher only scenarios in its list (`.yaml` / `.yml` in `scenarios` next to the configuration file, or in the root-relative directories listed under `paths.scenarios` in `vehicle-sil.yaml`). `..`, absolute paths, NUL, names that are too long, names that start with `.`, and symbolic links (files, and the scenario directories and the directories above them) are not listed and are rejected if requested. For a scenario to save, the server only returns the YAML as a string; it writes no file.
- **Connecting a network outside**: a target of `connect` (where a network of the file is connected to a real bus) reaches the launcher only if the last `POST api/connections` of that network of that file listed it as usable, written exactly so, and the file has not changed since; a run compares right before it starts the launcher (otherwise 400 `target-not-listed`; `none` needs no list). So a target that the screen sends can only be a device that the launcher found on this computer, and the list is made only for the network that the screen asks about. A bridge written in the configuration file (`role: bridge`, which `enable` or a variant may take in) is part of the file's contents, like any other command in it, and is not compared (see "Connecting a network outside" in [gui/protocol/README.md](../gui/protocol/README.md#connecting-a-network-outside-connect-time_policy-apiconnections)).
- **Project configuration (`vehicle-sil.yaml`)**: optional project-level defaults at `--root` are read with YAML's safe loader under bounded size/depth/node limits without aliases or tags, enforce strict `--root` confinement and symlink checks on all configured paths, and cannot be overwritten through `POST api/config` (see "[Project configuration (`vehicle-sil.yaml`)](#project-configuration-vehicle-silyaml)").
- **Dashboard files and custom panels**: the server reads and serves dashboard files (`.dashboard.yaml` next to the configuration file, or `paths.dashboard` from `vehicle-sil.yaml`) and custom panels (`.js` / `.mjs` in `panels/`) only from inside the root, as for configuration files. Dashboard files are read with YAML's safe loader, with limits on size, nesting and number of values, and aliases (`*name`) are not allowed. Panels are served from the same origin, so the CSP (`script-src 'self'`) is not relaxed. Panel module URLs carry a random value created at each start instead of the token (see "[Custom panels](gui-screens.md#custom-panels)").
- **Timeline files**: the files of scenario runs are in a temporary directory of the server (on POSIX, readable by you only), served only with the token (`api/timeline/<run_id>`), and removed when the server stops. The timeline page at `timeline/` is served without the token, as the screen's files are; it reads the token where the screens keep it, or receives it from an open same-origin GUI tab over `BroadcastChannel` when `sessionStorage` was not copied (see "[Timeline of a scenario run](#timeline-of-a-scenario-run)"). The token is never part of its address or browser history.
- **Screen files**: the server serves only the files in the directory the person who started it named (`--web`; otherwise the sample screens) (see "[Files served with `--web`](gui-custom-screen.md#files-served-with---web)"). That screen runs on the same origin with the token and can do everything the GUI can (with `--allow-command-changes`, that includes running any command as you). Give `--web` only screens you trust (as with the root, read what you received from others first).
- **Concurrent runs**: one server runs one run at a time. If several starts are requested at the same time, only one starts. Two servers can run two runs.

What it cannot protect against:

- **Other users of the same computer.** Anyone who can see the printed URL (the terminal, the `--json` output, logs of tools that read it) can see the token. Anyone with the token can set `Host` and `Origin` freely outside a browser, and so can use the whole API. The server does not put the token on the browser's command line (other users can sometimes read process arguments), but it does not protect what the terminal shows. Even without the token, someone who keeps WebSocket connections open can keep the screen from connecting (up to 16 unauthenticated connections are allowed and the oldest is closed when they overflow, so the screen gets through after a few tries, but it cannot outpace the rate at which the other side opens connections).
- **The contents of the root.** What is in the root runs as soon as you open it on the screen. The Run screen checks the selected configuration file at once, and the check starts each ECU executable with `--describe`. The Network design screen does the same for the file it opens. The Variables screen loads the modules in `panels:` of the dashboard file, and panels run inside the screen with the token (they can start a run, and so run the commands in the configuration files in the root). Anyone who can write to the root can run commands with the rights of the person using the GUI. Do not make an untrusted repository or directory the root (for something you received from others, first read the configuration files, `panels:` of `*.dashboard.yaml`, and the contents of `panels/`). Do not make a place that others can write to (a shared directory, somewhere under `/tmp` and so on) the root either.
- **Browser extensions.** Extensions can read the screen and its `sessionStorage` (which holds the token).
- **The token with `--allow-command-changes`.** Started with it, the server lets anyone with the token write any command into a configuration file. Other users who see the token, browser extensions, and the code of a `--web` screen or of a panel can then run commands as you. Start with it only when you work alone and want to change participants and commands on the screen.
- **Starting with `--no-auth`.** Token authentication is disabled for HTTP API and WebSocket requests: any local process on the same computer (including other local users' processes that can connect to `127.0.0.1:<port>` and set `Host` and `Origin`) can start and stop simulations, read and write ECU variables, and save configuration files under `--root` (unless `--no-save` is also given). Combined with `--allow-command-changes`, **any local process on this computer can run arbitrary commands as your user** (the server prints an extra warning on stderr and sets `allowed.save.caution`). Use `--no-auth` only in a trusted local environment, add `--no-save` when saving is not needed, and avoid combining `--no-auth` with `--allow-command-changes`.
- Programs that run with the same user's rights can do anything anyway, so they are out of scope.

## Time control

The launcher advances time; the GUI only passes commands and shows the results. What the commands mean and how lateness is counted follow the launcher's rules (see "Running at a set speed (`speed`)" in [simulation-run.md](simulation-run.md#running-at-a-set-speed-speed) and "Stdin commands (`run --stdin-commands`)" in [simulation-events.md](simulation-events.md#stdin-commands-run---stdin-commands)).

| When | Where on the screen | What you can do |
|---|---|---|
| Before the start | The **Configuration file** card | Choose the speed (**As configured**, **Fastest**, **Real time**, **Factor**) and **Start paused**. |
| During the run | The status bar | Click **Pause** and **Resume**. |
| During the run | The **Time** card | See the virtual time, the current speed, the actual speed and whether the run is paused; step (enter milliseconds) and change the speed. |
| After the end | The **Result** card | See how time went (speed, virtual time, real time taken, actual speed, time paused, lateness when the speed was paced). |

- A run that the GUI starts without a `speed` goes at real time (`1`); the launcher's own default (`max`) applies to the command line and to Python. The server tells the default in `limits.speed_default` of `api/app`.
- The launcher's `time-commands`, `stdin-run-until`, `state`, `speed` and `start-paused` are required when the server starts, so the server does not check them per command.
- In a run that is connected outside the simulation (a `role: bridge` participant in the file, or `connect` in the request of the run), the launcher refuses pause, step and a speed other than 1 with the reason `outside-real-time`, as it does on the command line (see "Time of a run that is connected outside (`--time-policy`)" in [simulation-connect.md](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)). The rule is the launcher's: the GUI server has none of its own and passes the answer on. `time_policy` (`"free"`) in the request lifts it, and the check's `time_lock` says whether the run keeps real time. The **Time** card shows the launcher's reason under pause and step, and the speeds other than **Real time** cannot be chosen (the card says that this run can go at real time only).
- Whether each time control can be used, why not, and the range of a step and of the speed come from the client library's `controls` (see [gui/client/README.md](../gui/client/README.md) and "[Control reason codes, caution codes, and `--time-policy`](gui-custom-screen.md#control-reason-codes-caution-codes-and---time-policy)"); the screen has no rule of its own. A reason that the screen has words for appears in the screen's language; any other reason appears in the launcher's English sentence. A caution (the command is accepted, but something is worth knowing first, such as `outside-not-real-time`) appears in the same place.
- A screen opened during a run, and other tabs, show the same time state (the server's summary holds the last `time` and `command` events).
- The findings `behind-real-time` and `coarse-time-step` appear among the result's findings, like any other finding.

### Start paused

- A run started paused stops at virtual time 0 once all participants have joined, and waits for resume or step.
- The speed of the previous run stays selected, but **Start paused** is not carried over from the previous run (so a run never starts paused without you noticing).
- Every run of the GUI server can read and write variables, so the run holds before the first step, that is, before the step at time 0 runs. This is a launcher rule; see "Write before the start (`--start-paused`)" in [control-api.md](control-api.md#write-before-the-start---start-paused). Variables written meanwhile are applied in the step at time 0.
- While held before the first step, the launcher writes no `time` events, but it accepts resume and step (`holding` in the launcher's `state` event; `isHolding(session)` in the library).

### Pause, resume and step

- **Pause** and **Resume** are separate buttons. From the start until the result, they are always in the same place, after **Start** and **Stop**. **Start** and **Stop** do not move, and after a stop is requested they stay in place, disabled.
- The button that cannot be used is disabled (a button in one position never changes its meaning while you press it). It stays focusable, and its description gives the reason. The **Time** card also shows the reason, unless the button would change nothing (already paused, not paused).
- In a very narrow window, the buttons show only their symbols (‖ and ▶) (screen readers still get the names).
- Stepping works only while paused. During a step, the run counts as paused, as in the launcher, so you can resume or step.
- For a step, the screen shows the amount the run actually advances, rounded up by the launcher to a multiple of the time step.
- Until the launcher answers a command (a `command` event arrives), the screen sends no next command (so a double click does not step twice).
- If no answer comes within 5 seconds (a launcher that does not read its input), the screen stops waiting, enables the controls again and says that no answer came (the bar's button descriptions give the same reason).
- Once the simulation has begun to end (phase **Stop**), time control is not available.
- When the launcher does not accept a command, the screen shows the reason.

### Lateness display

While the run is paced at a numeric speed (not as fast as possible), the screen shows the number of late steps, the maximum lateness, the total slip and the current lateness.

- Only when a step was later than the tolerance (`late_tolerance_ms`) does the screen say so in text, not only in color (in the status bar and the **Time** card; this stays even if you switch to **Fastest** later).
- The current lateness (`late_ms`) is shown only as a number and does not trigger the text. Small values within the tolerance come and go with every step synchronization (a step that stalls beyond the tolerance is counted as late by the launcher right away).
- Screen readers announce lateness in one place only, the status bar, and only once, when lateness appears (not every time the count changes).

### Time control API

| Request | What it does |
|---|---|
| `speed` and `start_paused` of `POST api/run` | The launcher's `--speed` and `--start-paused`. A run that starts without `speed` goes at real time (`1`): runs started from the GUI go at real time by default, runs started from the command line or Python at `max` (returns `{instance, run_id}` Ack on success, or synchronous `422 check-failed` on check failure without clearing the prior run screen) |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "pause"}` or `"resume"` | Pause, resume (returns `{run_id, command}` Ack) |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "step", "ms": <ms>}` | Step (only while paused; the launcher rounds up to a multiple of the time step; returns `{run_id, command}` Ack) |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "run_until", "at_ms": <ms>}` | Run until `at_ms` and pause (whether currently paused or running; returns `{run_id, command}` Ack) |
| `POST api/time` `{"run_id": "<run_id>", "instance": "<instance>", "command": "speed", "value": <number or "max">}` | Change the speed (a pause stays a pause; returns `{run_id, command}` Ack) |
| `POST api/stop-session` `{"force": <bool>, "run_id": "<run_id>", "instance": "<instance>"}` | Stop the named run (returns `{instance, run_id}` Ack; non-targeted `POST api/stop` is removed) |
| `POST api/prepare` `{"file": ...}` | Prepare the resident launcher (returns `{instance}` Ack) |
| `peer` and `initial_inputs` of `POST api/run` | Start a new run with only one initial participant (and optional boolean/numeric `initial_inputs` requiring `peer`) on a persistent `serve` resident; refuses single-run `serve --once` fallback with `409 launcher-unsupported` (`detail.mutated: false`) |
| `POST api/runs/<run_id>/peers/start` `{"instance": ..., "peer": ..., "keep_inputs"?: ..., "reset_inputs"?: ..., "initial_inputs"?: ..., "timeout_ms"?: ...}` | Start or restart one participant via Control Server `StartPeer` (`peer-control-v1`), resolving retained `kept_inputs` / `reset_inputs` / explicit `initial_inputs` once without automatic retries (`{instance, run_id, peer, connection_id, incarnation}`) |
| `POST api/runs/<run_id>/peers/stop` `{"instance": ..., "target": {"peer": ..., "incarnation": ..., "connection_id": ...}, "timeout_ms"?: ...}` | Stop one participant pinned to exact `(peer, incarnation, connection_id)` via Control Server `StopPeer` without touching `kept_inputs` or `Recording` (`{instance, run_id, peer, connection_id, incarnation, forced}`); refused while a scenario runs before handover (`409 scenario-running`) while global `POST api/stop-session` remains available |

`api/time` passes the same checks as the rest of the API (token, `Host`, `Origin`, JSON body). The server writes the command as one line to the launcher's stdin and returns `{run_id, command}` at once, without waiting for the launcher's answer (so a request never hangs on a stuck launcher; even with a launcher that does not read its input, it returns within about 2 seconds). State updates arrive on the single WebSocket stream numbered by `(instance, run_id, stream_seq)` (`run_id` is `"<instance>-<n>"`; reconnect delta log replay uses `auth` `{token, instance, run_id, after_stream_seq}` and `hello.replay.after_stream_seq`, while `GET api/session` remains a stationary read endpoint). Whether the command was accepted arrives in the launcher's `command` event. A command may carry an `id` (a whole number from 0 to 2^53); the launcher returns it in the `command` event that answers it, so a screen can tell that answer from the answers to other commands. `step` and `run_until` also accept an optional `if_time_epoch` (non-negative `int64`, `0` to `2^63 - 1`; omit to skip the check — `< 0` and `null` return HTTP 400 `invalid-field` from the GUI server, while integers `> 2^63 - 1` are forwarded to the launcher and refused with `invalid-argument`). For the shapes and the error `code`s, see [gui/protocol/README.md](../gui/protocol/README.md).

## Scenarios

Select and run a scenario ([scenario.md](scenario.md); a file that sets ECU variables in a fixed sequence of steps and checks the results) from the screen. The **Configuration file** card has the **Scenario** field.

| Item | Details |
|---|---|
| Location | By default, the list shows the `.yaml` and `.yml` files directly inside `scenarios` next to the configuration file (for `simulation.yaml`, `scenarios/` in the same directory). If `vehicle-sil.yaml` (`vehicle_sil_project: 2`) at `--root` sets `paths.scenarios` (a root-relative directory string or list of directories, e.g. `paths.scenarios: [scenarios, my_tests]`), the list scans those directories in order instead. Subdirectories such as `scenarios/templates/` are excluded so reusable template files do not clutter the scenario dropdown. Each choice shows the file name and, after it, the scenario's own `name:` (when the file has one), so you can tell scenarios apart before you select one. |
| Variants and cases | When a configuration defines `variants:`, a **Variant** selector appears; when a scenario defines `cases:`, a **Case** selector appears and disables cases whose `only:` excludes the selected variant (showing the reason). Before you choose a required variant or case, the screen shows calm selection guidance ("Choose a variant." / "Choose a scenario case.") instead of a red error count. Each GUI run executes one selected case (`1 POST /api/run = 1 Session = 1 Timeline`); use `vehicle_sil_launch test` from the CLI for batch matrix execution across cases. |
| Parameters | When a scenario defines parameters or template parameter metadata (`params`, `param_meta`, `missing_params`), the **Parameters** table shows each parameter's effective value, provenance badge (`scenario`, `configuration`, `variant`, `case`, `override`, `required`), and a type-appropriate input (`values` dropdown, `boolean` selector, `integer`/`number` numeric input, or `string` input that preserves strings such as `"0123"` without numeric coercion), along with individual **Reset** and **Reset all** buttons. Missing required parameters are highlighted until filled. |
| Check | When you select a scenario, the check also covers it (`check --scenario`, together with the selected `variant`, `case`, and typed `params`). Scenario errors appear as findings with the source file and line (including template `file:line` and call stack details). |
| After scenario | Choose **Stop and end the run** (default: stops the simulation when the scenario finishes) or, when the launcher supports `scenario-handover`, **Pause and hand over to manual control** (pauses at the scenario's end virtual time on the same run without restarting ECUs). Selecting handover disables and clears **Stop at (virtual ms)**. |
| Run | With **Stop and end the run**, the launcher runs the scenario from time 0 to its end, then stops the simulation. With **Pause and hand over to manual control**, if the scenario passes, the run pauses at the end virtual time (even at **Fastest** speed) until you **Step** or **Resume**. |
| Result and reset | When the run ends, the **Scenario** and **Result** cards show the overall verdict, case name, applied parameters, failed step `file:line`, expandable template `call_stack`, and failure message (including both signal values and sample times for variable-to-variable comparisons, and CAN/J1939 mismatch summaries for `expect_can` steps — see [CAN and J1939 assertions](scenario.md#can-and-j1939-assertions-codecs-expect_can) and [`steps[].can_evidence`](timeline.md#can-and-j1939-assertion-evidence-stepscan_evidence)), along with the step table (`<file>:<line>`, optional step `name`, state including `skipped`, virtual time, and **Show in timeline** button). **Reset** rechecks the registered run conditions with the current start-paused setting and retained target speed before stopping the selected run. |
| Variables | While a scenario runs, variables cannot be written (so that the scenario result does not change; the server also rejects writes with `scenario-running`). After a passed handover, normal writing and time controls (**Step**, **Resume**, **Speed**) unlock on the same run. |
| Timeline | After the run, the **Timeline** link of the **Scenario** card opens the run's timeline in a new tab, and the embedded `<vehicle-sil-timeline>` auto-expands focused on the failed step whenever a scenario fails (see "[Timeline of a scenario run](#timeline-of-a-scenario-run)"). |
| Recorded signals | When the launcher supports `record-signals` (on a scenario run, or on a manual run when the launcher also supports `manual-timeline`), the **Recorded signals** disclosure in the **Configuration file** card lets you pick `<participant>.<variable>` signals from described participants (empty by default; never defaults to recording all signals) to record on the timeline without affecting scenario pass/fail verdicts. Selected signals are checked before the run (`record` in `api/check` and `api/run`) and preserved in `session.intent` for reset. On manual runs with selected signals, stopping or completing the run writes a manual timeline (`scenario: null`) and opens it automatically in a full-width **Timeline** card without scenario steps or pass/fail verdicts. |
| Record after failure | When a scenario is selected and the launcher supports `record-after-fail`, the **Record after failure (ms)** input in the **Configuration file** card lets you keep recording sampled signals for `1`–`600000` virtual ms after a normal scenario assertion or wait-timeout failure (empty/off by default; `record_after_fail_ms` in `api/check`, `api/run`, and `session.intent`). |
| Virtual-time ECU events | When the launcher supports `record-events` (on a scenario run, or on a manual run when the launcher also supports `manual-timeline`), the **Record virtual-time ECU events** checkbox in the **Configuration file** card opts into recording bounded structured ECU control events (`Ecu::log()` / `control::Agent::log()`, including built-in bus disconnect/reconnect and J1939 address claim events) on the timeline (off by default; `record_events` in `api/check`, `api/run`, and `session.intent`). Raw child `stdout`/`stderr` pipes have only wall-clock arrival timestamps and are never placed on the virtual-time axis (they remain in the wall-clock **Log** card). |
| Virtual-time CAN frames | When the launcher supports `record-can` (on a scenario run, or on a manual run when the launcher also supports `manual-timeline`), the **Record virtual-time CAN frames** checkbox in the **Configuration file** card opts into passively recording virtual-timestamped CAN frames from configured `can` networks (off by default; `record_can` and optional `can_max_bytes` in `api/check`, `api/run`, and `session.intent`). Grounded virtual timestamps apply to time-synchronized virtual-time participants; frames arriving with `timestamp < 0` (such as from unsynchronized senders before step 0) are dropped and counted per network in `limits.can_dropped[].untimed_dropped`. Once virtual time is running (`t >= 0`), SIL Kit stamps frames from unsynchronized/real-time senders or external bridges with the controller's current virtual step time before `AddFrameHandler` runs. The inline `timeline.json` preview keeps at most 10,000 frames per network and 20,000 in all (`limits.can_dropped[]` and a notice in the **CAN frames** drawer say how many went and from which time; see "[Limits](timeline.md#limits)" in timeline.md), while the C++ CAN ring buffer and sibling `.canlog` sidecar retain 64 MiB by default (`can_max_bytes` in `65536..4294967296`, queried live and post-run via `/api/runs/{run_id}/can/{summary,frames,buckets}` in the virtual-scrolled CAN monitor; see "[Binary CAN ring log (`.canlog`, format 1)](timeline.md#binary-can-ring-log-canlog-format-1)"). To capture every frame without any ring eviction, record in an ECU with `spy::Scope::on_frame` (see "[Limitations](control-api.md#limitations)" in control-api.md). |

- Scenario files elsewhere cannot be selected (see "[Security](#security)").
- **Dynamic scenarios during a free-run (`run_scenario`)**: starting a scenario on demand during an active free-run (`--allow-scenarios` / `allow_scenarios: true` and stdin `run_scenario`) is supported only via the CLI (`vehicle_sil_launch run --stdin-commands --allow-scenarios` / `serve`) and the Python API (`Launch` / `Serve` / `RunHandle.run_scenario()`); it cannot be started from the browser GUI. In the GUI, choose the scenario before starting the run (and select **Pause and hand over to manual control** if you want to continue manually after a passing scenario). See "[Runs with dynamic scenarios (`--allow-scenarios`)](simulation-run.md#runs-with-dynamic-scenarios---allow-scenarios)" in simulation-run.md and "[Python](control-api.md#python)" in control-api.md.
- The step table advances with the launcher's `scenario_step` events. When the result arrives, it shows every step, including those that did not run. A screen opened during the run shows the same table.
- A scenario cannot start paused (**Start paused** is disabled), and **Pause and hand over to manual control** cannot be combined with **Stop at (virtual ms)**.
- Pause, step, speed changes and stop work as in a run without a scenario (the scenario result does not change). The GUI sends them as commands on the launcher's stdin; a Control Server client's time calls get the same answers.
- Handover happens only when the scenario completes with `passed`. A failed scenario, an early **Stop**, a `stop_at_ms` limit, or an incomplete/crashed run never hands over to manual control: writes remain locked and no handover badge appears.
- The Variables screen shows the values (writing widgets are disabled during replay and show "Cannot write while a scenario runs (view only)", then unlock after a passed handover).
- The server API is `GET api/scenarios?file=<configuration file>`, `variant`, `scenario`, `case`, `params`, `after_scenario`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, and `can_max_bytes` of `api/check` and `api/run`, and `session.intent` of the session summary (see "Scenarios" in [gui/protocol/README.md](../gui/protocol/README.md#scenarios)), plus `GET /api/runs/{run_id}/can/{summary,frames,buckets,latest,j1939/messages,j1939/messages/{seq}}` and `POST /api/runs/{run_id}/can/exports` for live/post-run CAN ring queries and ASC export; in the library, `front.scenarios({ file })` (`getLowClient(front).scenarios(file)` is the one-shot call under it), `variant`, `scenario`, `case`, `params`, `after_scenario`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, and `can_max_bytes` of `Intent`, `scenario` (`FrontScenario` with `case`, `params`, `handed_over`, and `over_at_ms`), `session.intent`, `isScenarioHandedOver` / `isScenarioRunning` (`@vehicle-sil/gui-client/low`), and for CAN/J1939 history queries `createCanQueryController()` (`@vehicle-sil/gui-client/can`) and `getLowClient(front).getCanSummary()` / `queryCanFrames()` / `getCanBuckets()` / `getCanLatest()` / `queryCanJ1939Messages()` / `getCanJ1939MessageDetail()` (see [Recipe 7 in `gui/client/README.md`](../gui/client/README.md#7-query-live-or-retained-can-and-j1939-history-createcanquerycontroller-getlowclient)).

### Timeline of a scenario run

When the launcher's `features` have `timeline`, the GUI server records the timeline of every scenario run (it gives the launcher `--timeline`; see "[Recording a run on a timeline](timeline.md)"). When the run has ended, passed or failed, the **Scenario** card shows the link **Timeline**. It opens the timeline page in a new tab: the steps and the values the scenario wrote and saw, over virtual time, and for a failed scenario the failed step, the condition that did not hold and the value it saw (see "[Viewing a timeline file](timeline.md#viewing-a-timeline-file)"). The page is in the GUI's language.

| Item | Details |
|---|---|
| Page | `timeline/` of the GUI server (`timeline.html`, `page.js` and `vehicle-sil-timeline.js` built into `build/gui-timeline/` by `npm run bundle:timeline` or `npm run build` in `gui/web`; the tools archive has them inside the GUI). The link is `timeline/?src=/api/timeline/<run_id>&lang=<ja or en>`. The page is one element `<vehicle-sil-timeline>`, which you can also put on your own screen (see "[Putting a timeline on your own screen](gui-custom-screen.md#putting-a-timeline-on-your-own-screen)"). |
| File | `GET api/timeline/<run_id>` (with the token, as every API request). By default the server keeps the files of the last 4 scenario runs (`--keep-runs N`, evicting older passing runs before failed ones), in a temporary directory of its own (`vehicle-sil-gui-timelines-*`), and removes them when it stops. If the file of a run is gone, the page says 404 `no-timeline`. |
| Launcher without `timeline` | The server does not give `--timeline`, and the card has no link. |
| Token | The link carries no token. The new tab starts with a copy of the GUI tab's `sessionStorage`, where the GUI keeps its token, and the page sends it with `Authorization: Bearer`. If the browser opens the link without copying `sessionStorage` (for example middle-click, Ctrl+click, or a WebView that drops the opener), the page requests the token from an open same-origin GUI tab over `BroadcastChannel` (keeping the token out of the URL and browser history). A page opened with no open GUI tab in the same browser context (for example in a separate profile/context or after closing the GUI tab) has no token and says so (HTTP 401): reopen it from an open GUI tab, use the same-tab expanded view, or add `#token=<token>` from the address the server printed to the end of the page's address (the page reads it, removes it from the address, and loads the file). |

- **Opening an existing local timeline file**: while `vehicle-sil-gui` is running (including when serving a custom screen with `--web`), you can open `http://127.0.0.1:<port>/timeline/` directly in the browser and use **Open a file** (or drag-and-drop) to view any saved `.timeline.json` file without a token.
- **Inspecting completed or `--speed max` runs**: Because live polling (`variables` / `watch`) samples at real-time intervals, completed runs and `--speed max` runs should be inspected via `timeline_url` / `GET api/timeline/<run_id>` (which holds every virtual-time step sample recorded during the run).
- The files are kept up to `--keep-runs` (default 4; failed runs are retained ahead of older passing ones) and removed when the server stops. To keep one permanently, fetch `api/timeline/<run_id>` with the token before it is evicted, or run the scenario with `vehicle_sil_launch run --scenario <scenario> --timeline <file>` yourself.
- The server API is top-level `timeline_url` of the summary and `GET api/timeline/<run_id>` (see "Timeline of a scenario run (`api/timeline`)" in [gui/protocol/README.md](../gui/protocol/README.md#timeline-of-a-scenario-run-apitimeline)); in the library, `front.timelineUrl` and `session.timelineUrl`.
- The **Scenario** card also has **Show the timeline here**, which spans the full content width once a timeline is available, offers a same-tab expanded view (full-viewport overlay closable with `Esc`, avoiding separate-tab auth issues in isolated WebViews), and renders `<vehicle-sil-timeline>` (`hide="header summary help tables toolbar"`; see "[Putting a timeline on your own screen](gui-custom-screen.md#putting-a-timeline-on-your-own-screen)"). When a scenario fails, it auto-expands with a single compact navigation bar, an above-the-fold failure summary strip, a zoom-preserving **Jump to failure** action (plus **Open CAN at failure** when CAN frames were recorded, and **Open CAN recording** / **Open CAN at this time** in the navigation bar to jump directly to `/can?timeline=api/timeline/<run_id>&at=<ms>`), explicit pre-failure window presets (`-150 ms`, `-300 ms`, **Around failure** when a post-failure tail was recorded, **Whole run**), and a signal filter bar (search, **All** / **Related to failure** / **Changed near failure** / **Inputs** / **Outputs** presets, participant chips, inline hide `×`, and inline restore chips). When virtual-time ECU events were recorded, a compact severity tick strip (grouping simultaneous timestamps with `×N`) and a synchronized **ECU events** table (participant/level/text filters, **Visible range only** toggle, `Δt` column, and click-to-pin cursor correlation; plus a dropped-events notice when `limits.events_dropped` is non-empty) appear below the waveforms even in embedded mode. When virtual-time CAN frames were recorded, a synchronized **CAN frames** drawer (network dropdown, ID/PGN/hex search, **Visible range only** toggle, stateless 29-bit J1939 `P`/`PGN`/`SA→DA` decode, `Δt` column, 500-row initial pagination, nearest-frame cursor highlight, click-to-pin correlation, and a dropped/untimed-frame notice when `limits.can_dropped` is non-empty) also appears below the waveforms without adding SVG elements to the chart. When selective communication faults (`faults[]`, from `can_bus_simulator` rules or `ecu_gate` per-bus gate `false` intervals) are present, shaded fault bands span the waveform lanes, a stacked **Faults** strip and `#summary-faults` count banner appear, and a **Communication faults** drawer lists all applied and unapplied faults with **Open CAN** jump actions (`opencan` -> `/can?timeline=api/timeline/<run_id>&at=<ms>`). Filtering and hiding signals only change display and never reset zoom, cursor, or selected event; switching to another run resets all selection, cursor, viewport, and filter state. Clicking **Show in timeline** on any step row opens and jumps to that step (preserving zoom when zoomed in).

### Logic analyzer

The timeline reads like a logic analyzer: one lane per variable over virtual time, with the scenario's steps, the ECU events and the CAN frames on the same axis. The controls below work on the timeline page, in the views on the Run screen (**Show the timeline here** of the **Scenario** card, and the **Timeline** card of a manual run that records), and in `<vehicle-sil-timeline>` on your own screen. The line above the chart lists the main ones.

| Control | What it does |
|---|---|
| Hover over the chart | Moves the cursor. Each lane shows its values at that time (`sent` and `seen`). |
| Click on the chart | Pins the cursor there. A click on the mark of a step focuses that step (the zoom stays); a click on an ECU event pins the cursor at the event. |
| Shift+click | Puts the `Δt` reference at that time. A Shift+click on the reference removes it. |
| Drag | Zooms in to the range you drag over. |
| Shift+drag | Pans. |
| Ctrl+wheel, Meta+wheel | Zooms in or out around the pointer. |
| Double-click | Shows the whole run. |
| `+` or `=`, `-` (chart focused) | Zooms in or out around the cursor. |
| `←`, `→` (chart focused) | Moves the cursor by one time step of the file, or by 1 % of the view when the file has none (10 times as far with Shift). |
| `Esc` (chart focused) | Unpins the cursor and removes the `Δt` reference. |
| `×` at the head of a lane | Hides the lane. The chips after **Hidden (n):**, and **Restore all**, bring it back. |
| **Y: Declared**, **Y: Fit** | Scales a number lane to the range the variable declares, or to its values. |
| **Show the failure**, **Whole run**, **Zoom out**, ◀, ▶, **Unpin cursor**, **Clear Δt**, **Participants** | The toolbar of the timeline page and of the element (`hide="toolbar"` removes it). ◀ and ▶ move the view by a quarter of its span. **Show the failure** appears for a failed run and keeps the zoom; **Unpin cursor** and **Clear Δt** appear while there is something to clear. |
| ◀, ▶, **Zoom out**, **Whole run**, **Unpin**, **Open CAN recording** / **Open CAN at this time**, and on a failure **Jump to failure**, **Open CAN at failure**, `-150 ms`, `-300 ms`, **Around failure** | The bar of the views on the Run screen, which hide the toolbar. They also have the filter bar of the signals: `/` puts the focus in its search, and `F` jumps to the failure. |
| **Visible range only**, **Show all (N)** | In the **ECU events** and **CAN frames** tables: show only the rows in the view, and show every matching row (a table shows the first 500; changing a filter goes back to 500). A click on a row pins the cursor at its time. |
| Click or press `Enter`/`Space` on a fault bar in **Faults**, or **Open CAN** in **Communication faults** | Pins the cursor at the fault start (`effective_start_ms ?? requested_start_ms`) and emits `opencan` (`{ atMs, fault }`) to open `/can?timeline=api/timeline/<run_id>&at=<ms>`. |

| What you see | Meaning |
|---|---|
| Solid blue line (`sent`) | The values written to the variable (by the scenario) |
| Thinner teal line (`seen`) | The values sampled from the ECU. On a bool or enum lane that has both, the legend says **sent (upper)** and **seen (lower)**. |
| Red dashed, orange dotted, thick grey on a `sent` line | A written value that the ECU did not apply (**not applied**), one where that is not known (**not known**), and the value that the ECU kept (**kept in the ECU**) |
| Shaded band on a lane | The values that a condition allows: green where it held, red where it did not, grey where that condition did not decide |
| Bar in the lane of the steps | A step from its start to its end: green passed, red failed, orange dashed unfinished, grey not run or skipped |
| Red dashed vertical line | The failure |
| Grey at the right | After the end of the record (**unrecorded**) |
| Orange with a dashed outline | Points dropped at the file's limits |
| Line with a triangle at the top, dashed purple line | The pinned cursor, and the `Δt` reference |
| Ticks of the ECU events | Blue info, orange warning, red error |
| Shaded vertical band across lanes, and stacked bar in **Faults** | Applied selective communication fault (`faults[]`), styled by placement (`can_bus_simulator` vs `ecu_gate`) and direction (`tx`, `rx`, `both`) |

These are the light colours; the dark ones are lighter shades of the same. To change them, see the custom properties in "[Putting a timeline on your own screen](gui-custom-screen.md#putting-a-timeline-on-your-own-screen)".

`Δt` is shown in two places:

- At the head of the axis lane (`#cursor-time` in the element): **Virtual time** without a cursor, **Cursor** and the time while you hover, **Pinned** and the time once pinned. With a `Δt` reference, `(Δt ±d)` follows, where d is the cursor time minus the reference.
- In the `Δt` column of the **ECU events** and **CAN frames** tables: the time of the row minus the `Δt` reference, else the pinned cursor, else the cursor under the pointer (`—` when there is none). To measure from one event to the others, Shift+click at its time and read the column.

When the file dropped ECU events or CAN frames at its limits, the table says how many and from which time.

### Save your actions as a scenario

In a run without a scenario that can read and write variables, the **Save as a scenario** card shows how many writes were applied in this run. Click **Save this run's writes as a scenario** to save the scenario YAML through the browser (file name `<configuration file name>-run<run number>.yaml`; the browser decides where). You can save after the run has ended too, until the next run starts.

```yaml
# Written by vehicle-sil-gui: the writes made through the GUI server in the run named below (from every
# screen and tool that used it) that were applied, each at the time of the step it was applied at.
# Not here: pauses and steps of the time, writes that were not applied (docs/gui.md).
# Add expect and wait_until steps to check what the ECUs do (docs/scenario.md), for example:
#  - expect: { Engine.engine.speed: { ge: 1500 } }
#    within_ms: 500
#  - wait_until: { Engine.engine.speed: { ge: 1500 } }
#    timeout_ms: 500
vehicle_sil_scenario: 2
name: "recorded from simulation.yaml (run 3)"
end_ms: 1000
steps:
  - at_ms: 0
    set:
      Engine.engine.throttle: 40.0
  - after_ms: 350
    set:
      Engine.engine.throttle: 12.5
```

| Item | Details |
|---|---|
| Included | Every write that went through the GUI server in this run and was applied. |
| Not included | Pauses and steps, writes that were not applied, checking steps (`expect`, `wait_until`), and writes made directly to the Control Server, not through the GUI server. |
| Form of the steps | Only a `set` per actual applied virtual time: step 1 uses `at_ms` and step 2+ use relative `after_ms` deltas from the previous step (so you can insert `expect ... within_ms` or `wait_until ... timeout_ms` between any two steps without triggering `scenario-time`); writes are not merged into a `ramp`. Multiple applied writes to the same ECU, variable, and actual applied time merge by Agent apply priority (requested time with omitted treated as actual applied time, `seq`, intra-request order). |
| Limit | Up to 2000 values are recorded per run. |

- Writes from other screens (other people) that have the same GUI server open, and writes from tools that use `api/write` (such as `examples/gui_client/variables.mjs` in the repository), are included too. They are not separated by screen or by person.
- **Mid-run vs. post-run save (`end_ms`)**: if you save while the run is still running (or if the run ended without a finalized `timing.sim_ms`, such as a crash or `not_started`), `end_ms` is omitted from the YAML and a comment notes that replay ends at the last `set` step. Once the run ends and the launcher reports `timing.sim_ms`, saving includes the finalized top-level `end_ms`, so replaying the saved file without edits continues up to the recorded run's end virtual time even if the last `set` occurred earlier. No dummy writes or always-true `expect` steps are generated.
- Put the saved file in `scenarios/` (or a directory listed under `paths.scenarios` in `vehicle-sil.yaml`), and it passes the check as is and can be run from **Scenario** (ECUs have different step times, so the same writes may become separate steps per ECU).
- Add checking steps (`expect`, `wait_until` — see the commented example in the file header) in an editor, or run with **Pause and hand over to manual control** to continue manually on the same run after replay finishes.
- Variables of a participant whose name contains `.` cannot be addressed in a scenario (everything up to the first `.` is the participant name), so they are left out. The card shows how many were left out, and the comments at the top of the file say why.
- The recorded YAML uses the exact same `vehicle_sil_scenario: 2` step syntax and `<participant>.<variable>` signal notation as hand-written and template/case scenarios (see "[Comparing the 3 ways to write a scenario](scenario.md#comparing-the-3-ways-to-write-a-scenario)"): you can add `expect`/`wait_until` steps or extract steps into a `vehicle_sil_scenario_template: 2` file and `cases:` without learning a different dialect.
- **Multiple launch generations (`segments`) and retained GUI inputs (`kept_inputs`)**: `GET api/recording` separates applied writes by peer launch generation when generation metadata is tracked. If all applied writes belong to one generation, top-level `yaml` matches that segment; if writes span multiple peer launch generations, top-level `yaml` is `null` and each generation is returned as its own replayable `vehicle_sil_scenario: 2` YAML in `segments[]` (using the enum definitions captured at write time; ECU start/stop is not replayed). Separately from the applied-only YAML, optional `kept_inputs` holds the last value accepted through the GUI server (`queued`, `disconnected`, `applied`, or `cancelled`) per peer and variable, independent of recording limits and `available: false`, retained across peer stop/disconnect unless a restarted peer's schema becomes incompatible, and excluding unaccepted or direct Control Server writes. For example, if `40` is applied, `50` is accepted and then cancelled before application, and a direct Control Server client writes `60`, `kept_inputs` holds `50` while the recorded YAML replays `40` at its applied time (and when `50` is also applied, the YAML records `50`).
- The server API is `GET api/recording` (returns `run_id`, `end_ms`, the recorded scenario YAML, and optional `kept_inputs` / `segments`; see "Recording actions (`api/recording`)" in [gui/protocol/README.md](../gui/protocol/README.md#recording-actions-apirecording)); in the library, `client.recording()`.

## Individual ECU control and unregistered diagnostics

While a simulation is running, you can stop or restart individual ECUs, attach unregistered standalone diagnostics without restarting the vehicle simulation, or run approved direct Vector XL diagnostics outside SIL Kit.

### Individual ECU stop and restart

In the **Participant status** card on the Run screen, controllable ECUs show individual **Stop** and **Start** controls (`POST api/runs/<run_id>/peers/stop` and `POST api/runs/<run_id>/peers/start`; see [gui/protocol/README.md](../gui/protocol/README.md#individual-peer-start-and-stop-apirunsrun_idpeersstart-apirunsrun_idpeersstop)). Before restarting a stopped ECU, choose how its writable inputs are initialized:

- **Reset inputs** (`reset`): start the ECU with its default initial values.
- **Keep GUI inputs** (`keep`): restore the last GUI-accepted input values (`kept_inputs`) held by the GUI server for that peer.
- **Explicit inputs** (`explicit`): pass explicit `var=value` initial inputs for that restart.

### Adding an unregistered diagnostic mid-run

A diagnostic tool does not need to be listed in `simulation.yaml`. Save a standalone peer definition (`vehicle_sil_peer: 1`; see "[Standalone peer definitions (`peer`, `vehicle_sil_peer: 1`)](simulation-config.md#standalone-peer-definitions-peer-vehicle_sil_peer-1)") under `--root`:

```yaml
vehicle_sil_peer: 1
name: Diagnostic
command: [./vehicle_sil_diagnostic]
```

During a running pure-SIL simulation (at least one CAN network, no fixed scenario, no external registry/`registry_uri`, no CAN `faults`, no external `--connect` or `role: bridge` participants, and no real-time lock), use the unregistered diagnostic controls on the Run screen:

1. Click **Check whether a diagnostic can join** (`POST api/runs/<run_id>/peers/definitions` with `{"instance": "..."}`) to list eligible peer definitions under `--root`.
2. Select the peer YAML and click **Check definition (run --describe)** (`POST api/runs/<run_id>/peers/prepare`). The launcher runs `--describe` and returns the tool's CAN ports and candidate virtual buses.
3. Choose the target virtual CAN bus for every port and click **Add diagnostic** (`POST api/runs/<run_id>/peers/attach`) to join the run once.
4. Click **Stop this diagnostic** when done. The GUI server keeps a saved copy of the prepared definition so you can rejoin with the same peer definition during the run even if the source file is later edited or removed.

### Direct diagnostics on Vector XL (`--direct-xl`)

To run a diagnostic client directly against a Vector XL CAN channel without starting a SIL Kit run, pass `--direct-xl PEER SIL DIRECT BRIDGE` (repeatable) to an authenticated `vehicle-sil-gui` server (cannot be used with `--no-auth`). Open the **Direct diagnostics (Vector XL)** panel on the Run screen to select an approved candidate, prepare its channel list (`POST api/direct/prepare`), and pick a channel to start (`POST api/direct/start`). A normal SIL Run **Stop** leaves active direct diagnostics running; the panel's **Stop all** button stops **both** the displayed SIL run (if active) and every displayed direct target (issuing the Run stop and the direct-only `POST api/direct/stop-all` request independently), while calling `POST api/direct/stop-all` directly stops only the direct targets. See [examples/diagnostic/README.md](../examples/diagnostic/README.md) and "[Direct Vector XL diagnostics](../gui/protocol/README.md#direct-vector-xl-diagnostics)" in `gui/protocol/README.md`.

## ECU variables

The GUI reads and writes the variables that ECUs declare (see "ECU variables" in [control-api.md](control-api.md#ecu-variables)) through the GUI server. The launcher's Control Server holds the values; the GUI server only relays them. Between the screen and the GUI server, value subscriptions (watch) and value notifications go over WebSocket, and writes over HTTP. Between the GUI server and the launcher, gRPC with a per-run token is used.

| Item | Details |
|---|---|
| Start | The GUI server starts the launcher (`serve --once`, or `serve` for a persistent launcher) with `--control 0 --control-credentials <file>` and connects to the address that the launcher's `control_server` event reports. |
| State | The state of the variable feature (`connecting`, `ready`, `failed`, `ended`) and its reason arrive in `variables` of the summary and in the `variables` notification. Without a run there is no summary; the client library then reports `unknown`. A run whose ECUs declare no variables is `ready` with an empty list. |
| List | The variables of each participant (name, type, role, unit, range, value increment, description, enum items, whether writable). |
| Values | When the screen watches selected variables, their last values arrive at the chosen period (20 ms or more) as delayed `values` frames carrying `{watch_id, run_id, sim_ms, paused, peers}` outside `stream_seq`. |
| Writes | Sent to `POST api/write` with the required target `instance` and `run_id`, returning `{run_id, operation}`. |
| After the end | The state becomes `ended`, and the last values read remain (until the next run starts). |

- **If the connection fails**: whether the server cannot connect or the connection drops, the run continues. Only the variables become `connecting` or `failed`; after a disconnection, the server reconnects automatically.
- **How values are read**: the GUI server reads from the launcher only the values of watched participants, at the requested rate (a fast simulation does not increase the amount read). It keeps only the last set of values and no history (history is on the screen's side; the library keeps it in a ring buffer). A screen that receives slowly gets the last values at the moment it can receive (stale values are not queued).
- **Values at the paused time**: when `paused` of a `values` notification is true, the notification holds the values of every step that started before `sim_ms`, and none of a step after `sim_ms`.
  - The GUI server reads time and values from the launcher's Control Server in one call (`GetSnapshot`; see "Read time and values together (`snapshot()`)" in [control-api.md](control-api.md#read-time-and-values-together-snapshot)), and sets `paused` to true only when the flag in that response (`consistent`) is true (a notification that the run paused is not enough).
  - The values of a step that starts exactly at `sim_ms` may arrive later while paused; in that case, another notification for the same time arrives.
  - While the run runs, `paused` is false. For the assumptions and limits, see "ECU variables" in [gui/protocol/README.md](../gui/protocol/README.md#ecu-variables).
  - With an older launcher that has no `GetSnapshot`, the variable feature is `failed` (with a reason).
- **Checks on writes**: the server rejects a write whose `run_id` (or `instance`) does not belong to the running run (`session-changed`; so a write sent while one run ends and the next starts is not written to the next run). A run that is running a scenario cannot be written either (`scenario-running`). The server checks type and range against the variable list before passing the write to the launcher (for `integer` inputs, prefer integer notation—floating-point notation is limited to exact integers within `±2^53`; `at_ms: null` is treated the same as omitting `at_ms` on `POST api/write` and `step-and-read`).
- **Results of writes**: results (operations) reach every screen as queued (`queued`), applied (`applied`, with the time of the step), too late (`late`), refused by the ECU (`rejected`, `invalid`) and so on. Results are never dropped. An operation with no result by the end of the run is completed as `unknown`. The results of a scenario's own writes do not come.

| To find | See |
|---|---|
| Shapes of notifications and requests, limits | "ECU variables" in [gui/protocol/README.md](../gui/protocol/README.md#ecu-variables) |
| The library API (including `bind` for building widgets) | "ECU variables" in [docs/gui-client-low-level.md](gui-client-low-level.md#ecu-variables) |
| A working example | `examples/gui_client/variables.mjs` in the repository |
| The Angular wrapper | `EcuVariables` (`gui/web/src/app/core/session/ecu-variables.ts`) |

`EcuVariables` provides `session`, `status`, `reason`, `peers`, `operations`, `find(ref)`, `peerConnected(peer)`, `watch()` that ends automatically when its component is destroyed, `open()` (callers must call `close()` explicitly; it does not auto-dispose), and `write()`.

### Live polling vs deterministic capture

Choose the right observation mechanism for your goal:

| Mechanism | How it works | What it gives you | What it does **not** guarantee |
|---|---|---|---|
| **Live GUI polling** (`watchPeriodMs` / `FrontVariable.subscribe(fn, { periodMs })` / `front.variables()` + `batchMs`) | Real-time latest-value snapshots (`GetSnapshot`) polled by the GUI server without blocking virtual time. Defaults: `100 ms` polling, `100 ms` WebSocket batching; configurable down to `20 ms` polling and `0..16 ms` batching (when `batchMs` is omitted, batching automatically tracks the shortest active watch period up to `100 ms`, and `front.clock.sim_ms` stays aligned with incoming `values.sim_ms` while a run is active). Use `front.variables(refs, { periodMs })` to receive a synchronized multi-variable snapshot once per frame. | Responsive live UI updates with low background overhead and zero interference with simulation determinism. | **Not a step-accurate recorder**: polling at 20 ms does **not** guarantee capturing pulses shorter than 20 ms or every intermediate step (especially when virtual time runs faster than real time at `speed > 1` or `max`). Actual update cadence and bandwidth depend on host load, variable count, and simulation speed. |
| **Deterministic capture (`--timeline`, scenarios, `Spy`)** | Recorded on the virtual-time step boundary inside the simulation (`vehicle_sil_launch --timeline` viewed with `<vehicle-sil-timeline>`, scenario `expect`/`wait_until`, or a `Spy::watch<M>()` participant reporting `count`, `last_ms`, `period_ms`, `spy.missed`). | Step-accurate transitions, reliable detection of short pulses (e.g., 1 ms ECU pulses), and bus-frame statistics independent of browser or wall-clock load. | Not meant as an unbounded continuous raw-frame stream inside live browser polling. |

If you need to inspect short pulses or verify exact step-by-step waveforms, record a scenario `--timeline` (or add a `Spy` participant / Control API test) rather than relying on 20 ms GUI polling.

## Known limitations

| What | Limitation |
|---|---|
| Rearranging widgets | You cannot rearrange widgets on the Variables screen and save the result. Write the layout in a dashboard file. |
| Variable values | The last value at the time the GUI server read it, not a record of every value (in a fast simulation, the values in between do not arrive). |
| Values that remain after the end | The last values read. If the launcher closes the Control Server early, they may be slightly older than the values at the end. |
| A GUI server installed outside the repository | Installing `vehicle-sil-gui` (which depends on grpcio and protobuf) is not enough: the GUI server also needs matching gRPC stubs (below) and does not start without them. |
| Connecting a network outside | The sample screens choose only where to connect, and always keep real time: they do not send `time_policy`. A screen of your own can send it (see "Connecting a network outside" in gui/protocol/README.md). |
| Windows | Only starting and checking are verified (`scripts/package.py verify`). |

- **gRPC stubs**: the GUI server needs the `vehicle-sil-gui` of the prebuilt tools (which bundles the stubs), or a GUI server run inside the repository (`uv run vehicle-sil-gui` after `uv sync`). The reason: inside the repository, the gRPC stubs are generated from `proto/` with `grpcio-tools`.
  - With a GUI server installed outside the repository, generate the stubs yourself and pass them in `VEHICLE_SIL_CONTROL_STUBS` (as with `PYTHONPATH`, the GUI server loads the code placed there; name only a directory of your own).
  - The stubs are not in the Python package (`vehicle-sil-gui`); they are in the prebuilt tools.
- **Windows**: how a running launcher is stopped (Ctrl+Break, `taskkill`) and the permissions of the temporary files have not been verified in practice. When you close the console, Windows ends the processes in about 5 seconds, so the server exits without waiting for `--stop-timeout` (the launcher sees the end of stdin).

## Development

Directories and tests for developing the GUI itself.

| Part | Location |
|---|---|
| GUI server | `gui/server` (Python package `vehicle_sil_gui`, a member of the uv workspace) |
| Sample screens | `gui/web` |
| Client library | `gui/client` (the screens use the server through it) |
| Server API reference | `gui/protocol` (README and examples) |

### Running the tests

`scripts/verify-gui.py` runs everything. For the server only, add `--skip-web`.

| Test | What runs it |
|---|---|
| Server tests | `scripts/verify-gui.py` |
| Screen tests | `scripts/verify-web.py` (`verify-gui.py` calls it) |
| A test that runs the minimal example `examples/gui_client/` with the stub launcher | `scripts/verify-gui.py` |
| Library tests | The `client` stage of `verify-web.py` |
| Building the client library (common-chunk ES modules) | The `bundle` stage of `verify-web.py` |
| Package | The `package` stage of `verify-web.py` |
| Build and unit tests of the timeline page and element `gui/timeline` (`build/gui-timeline/`) | The `timeline` stage of `verify-web.py` (the browser tests of the page: `--e2e-grep 'timeline page'`; of the element: `--e2e-grep 'timeline element'`; with the GUI: `--e2e-grep 'timeline'`). `npm run bundle:timeline` (also run by `npm run build` and `npm run test:timeline`) writes `build/gui-timeline/` and `gui/timeline/src/styles.ts` |
| Serving the screen template `examples/gui_starter` with `--web` and running it in a browser | The end-to-end test `starter.spec.ts` |

The server tests wait for what should happen with `wait_until` and `Socket.until` in `conftest.py`. Any other wait limit you write goes through `scaled(seconds)`. All of them are multiplied by the environment variable `VEHICLE_SIL_TEST_TIMEOUT_SCALE` (for the rules, see "Timeouts and the scale factor" under "Test names and how to run tests" in [code-map-testing.md](code-map-testing.md#timeouts-and-the-scale-factor)).

### The stub launcher and in-process runtime harness

Instead of starting the C++ launcher in every test, the GUI test suite uses an in-process Events v4 runtime harness (`gui/server/tests/fake_runtime.py`) and a deterministic Events v4 scenario launcher stub (`gui/server/tests/stub_launcher.py`).

| Item | Details |
|---|---|
| In-process runtime harness (`gui/server/tests/fake_runtime.py`) | Implements the `LauncherRuntime` and `RunHandle` boundary in-process so server unit and integration tests can drive Events v4 (`vehicle_sil_events: 4`) lifecycles, `LauncherState` transitions, `prepare` / `status` / `result` events, and time/stop commands deterministically without child processes. |
| Deterministic scenario launcher stub (`gui/server/tests/stub_launcher.py`) | A lightweight stand-in for `vehicle_sil_launch` (`version --json`, `check --json`, `connections --json`, `serve` and `serve --once`) over the configuration files in `gui/server/tests/configs/`, used by subprocess and Playwright end-to-end tests. |
| Fault injection | A `# replay-fault:` line in the configuration file (or `REPLAY_FAULT`) injects protocol, process, or timing faults (broken lines, abnormal exit, lateness, not reading stdin, not stopping and so on). |

- The stub launcher advertises `control-server` and starts a fake Control Server (`gui/server/tests/fake_control.py`; gRPC), as the GUI server requires. Tests that set `REPLAY_FEATURES` keep `control-server` in it; a stub without it is used only to check that the GUI server refuses to start. The `--describe` output of the variables matches how the fake Control Server produces values. `REPLAY_VARIABLES=more` adds variables that cover every widget kind.
- The GUI server's source of variables (`Source` in `vehicle_sil_gui/source.py`) can be replaced; the ordering tests (`test_variable_units.py`) use a source that answers as scripted.
- You can also run the GUI with the stub launcher.

  ```sh
  uv run vehicle-sil-gui --launcher gui/server/tests/stub_launcher.py gui/server/tests/configs/simulation.yaml
  ```

### Verify with the real launcher

`scripts/verify-gui.py --launcher build/<preset>/tools/launch/vehicle_sil_launch` (or the environment variable `VEHICLE_SIL_GUI_LAUNCHER`) runs the following tests with the ECUs of the ecu_main example built next to that launcher. Without a launcher, these show as "skipped" and are left out.

| Test | What it checks |
|---|---|
| `gui/server/tests/test_real_launcher.py` | That the real launcher's Events v4 (`serve` and `serve --once`) and `check --json` contract work end-to-end with the GUI server |
| `test_real_text_check.py` | Unsaved configuration text check and command comparison (`--text-from-stdin`, `--write-descriptions`, `--compare-commands`) with the real launcher |
| `test_real_variables.py` | Reading and writing variables, that a saved scenario passes the real check and runs, and the example `examples/gui_client/variables.mjs` |
| Screen end-to-end tests (`gui/web/e2e/real/`) | That writing the Engine throttle on the Variables screen changes the engine speed, that the example dashboard file's layout is followed, and that the custom panel shows the engine speed |

The screen end-to-end tests also check that values are visible while a scenario runs, that writing widgets show the reason and do not write, and that pause, resume and stop work.

## See also

| Document | Contents |
|---|---|
| [gui-screens.md](gui-screens.md) | The sample screens (Run, Variables, Network design, CAN), dashboard files, and custom panels |
| [gui-custom-screen.md](gui-custom-screen.md) | Building your own screen (`--web`), served files, CSP, token, `--time-policy` reason codes, and screen rules |
| [external-api.md](external-api.md) | Tag-pinned index of external API specs, OpenAPI/JSON Schemas, manuals, and runnable examples |
| [Build your own screen for the browser GUI](howto/gui-screen.md) | How to build a screen that shows one variable, starting from the screen template |
| [gui/client/README.md](../gui/client/README.md) | The client library (`connect()`, recipes, the `vsil-*` parts, framework setup) |
| [gui-client-low-level.md](gui-client-low-level.md) | Low-level `createClient()` API, full exports, `variables.bind()`, and lifecycle |
| [gui/protocol/README.md](../gui/protocol/README.md) | The server's HTTP and WebSocket API |
| [gui/web/README.md](../gui/web/README.md) | Developing the sample screens |
| [examples/gui_starter/README.md](../examples/gui_starter/README.md) | How to use the screen template |
| [simulation-run.md](simulation-run.md) | The launcher's `run` and its terms |
| [simulation-connect.md](simulation-connect.md) | Connecting a bus outside (`--connect`, `connections`) |
| [timeline.md](timeline.md) | Recording runs on a timeline (`--timeline`) and file format |
| [control-api.md](control-api.md) | ECU variables and the Control API |
| [scenario.md](scenario.md) | How to write scenario files |
