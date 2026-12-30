# Examples

[日本語](README.ja.md)

This page lists the examples by task, and describes what each one contains and how to run it.

## List of examples

The further down the list, the lower the layer an example uses.

| Goal | Example | Executables and files |
|---|---|---|
| Run your first ECUs (one sends, one receives) | [getting_started](getting_started) | `vehicle_sil_getting_started` |
| Use the protocol parts for ECU applications (Request, monitoring, identification) | [j1939/ecu_pair](j1939/ecu_pair) | `vehicle_sil_j1939_ecu_pair` |
| Define messages in YAML and use them | [typed_messages](typed_messages) | `vehicle_sil_typed_messages` |
| Build a custom protocol (answer a query by returning values periodically) | [pid_stream](pid_stream) | `vehicle_sil_pid_stream` |
| Build a custom protocol (sessions, writes, long data) | [j1939/param_service](j1939/param_service) | `vehicle_sil_j1939_param_service` |
| Inject faults, observe the communication and test it | [fault_injection](fault_injection) | `vehicle_sil_fault_injection` |
| Combine several ECUs, several networks and LIN into one simulation | [vehicle](vehicle) | `vehicle_sil_vehicle` |
| Build one executable per ECU and combine them into one simulation with a configuration file | [ecu_main](ecu_main) | `vehicle_sil_engine_ecu`, `vehicle_sil_dashboard_ecu` |
| Run one shared diagnostic client on SIL Kit (`ecu_main`) or directly on a Vector XL CAN channel | [diagnostic](diagnostic) | `vehicle_sil_diagnostic`, `vehicle_sil_diagnostic_xl` (Windows + Vector XL SDK) |
| Connect a standalone standard Vector SIL Kit C++ participant (no vehicle-sil headers or libs) | [standard_silkit_participant](standard_silkit_participant) | `standard_silkit_participant`, `simulation.yaml` |
| Find and fix mismatches between ECUs built separately | [integrate_ecus](integrate_ecus) | `vehicle_sil_dashboard_v1_ecu` |
| Add an ECU to the ECU project template | [first_ecu](first_ecu) | `cooler_ecu`, `read_cooler.py` |
| Write scenario tests | [scenario_tests](scenario_tests) | `my_tests/*.yaml`, `simulation.variants.yaml` |
| Verify the first `active` sample after CAN recovery (fixed `at_ms` and `--timeline` inspection) | [first_cycle_recovery](first_cycle_recovery) | `vehicle_sil_recovery_sender_ecu`, `vehicle_sil_recovery_receiver_ecu`, `check_first_active_sample.py` |
| Send and receive raw Ethernet frames | [ethernet](ethernet) | `vehicle_sil_ethernet_example`, `vehicle_sil_eth_sensor_ecu`, `vehicle_sil_eth_display_ecu` |
| Connect to the launcher's Control Server from Python | [launch_control](launch_control) | `write_before_start.py` |
| Write a value from Python, advance time and read a value (the shortest example) | [launch_control](launch_control) | `write_and_read.py` |
| Pause a running simulation and write at a specified time | [launch_control](launch_control) | `pause_and_step.py` |
| Run sequential simulations in one resident launcher (`Serve`, `RunHandle`) | [launch_control](launch_control) | `serve_runs.py` |
| Run a batch of named scenario cases with confirmed cleanup and fail-fast/continue exit codes (`Serve`, `python -S`) | [launch_control](launch_control) | `continuous_cases.py` |
| Rerun one failed case from `test --json` and compare timelines with required-observation checks (`python -S`) | [launch_control](launch_control) | `rerun_and_compare.py` |
| Combine `parallel` scenarios (static + dynamic + post-failure recovery) with `Control` API (`sample`, `step_until`) | [launch_control](launch_control) | `parallel_and_control.py` |
| Export a selected bus and time range from `.canlog` / `.timeline.json` to a custom TSV format (`CanFrameWriter`, `python -S`) | [can_export](can_export) | `export_tsv.py` |
| Call the browser GUI server without the screens | [gui_client](gui_client) | `run.mjs`, `time-and-stop.mjs`, `front.mjs`, `run-with-library.mjs`, `variables.mjs` (plain JavaScript) |
| Build your own screen for the browser GUI with standard `<vsil-*>` Web Components | [gui_starter](gui_starter) | HTML of `<vsil-*>` parts and a short script (no build) |
| Build a custom HTML/CSS screen without `<vsil-*>` (`bindRange`, `ManualInputs`, `enqueue`, momentary, `createWaveforms`) | [gui_custom](gui_custom) | Plain HTML/CSS + `main.js` / `screen.js` (no build) |
| Assemble the layers yourself (bus, host, driver, network) | [low_level](low_level) | `vehicle_sil_low_level` |

## How to run the examples

The executables are under `examples/` in the build tree (for example, `build/linux-gcc-release/examples/getting_started/vehicle_sil_getting_started`).

getting_started, typed_messages, pid_stream, fault_injection, vehicle, ethernet (`vehicle_sil_ethernet_example`) and low_level run without arguments. They print the result in a few lines and exit with 0 if it is as expected, or 1 if not. CTest runs them too (label `examples`). ecu_pair does not check its result.

## About each example

### getting_started

Read this first. It writes ECUs as classes that take `Ecu&` and runs them with `Simulation` on a virtual bus or on SIL Kit (`--silkit`).

### j1939/ecu_pair

Read this to build ECU behavior from protocol parts (`PeriodicSender`, `Requester`, `Monitor` and others). It runs on SIL Kit by default, and on a virtual bus with `--local`.

### typed_messages

Read this to handle signals without writing bit positions. It uses scaling, sign, enumerations, special values and messages of 9 bytes or more.

### pid_stream

The first example to follow when you write a protocol part yourself. It shows a protocol part that receives requests and replies periodically to the requester, and how to use it. You can replace the byte format.

For a new request from the same requester, it changes the period (`set_period()`) instead of recreating the sending protocol part. It builds replies of varying length by appending to a vector. It creates the protocol part for a new requester inside the handler, after it checks the limit (`max_streams`) and the free timer slots (`timers_free()`), and destroys it inside the handler or the timer on Stop or expiry. The tool's operations are scheduled at given times with `Ecu::at()`.

### j1939/param_service

Read this to build a protocol larger than pid_stream above (sessions, retries, block transfers).

### fault_injection

Read this to reproduce and check disconnection, address conflicts, frames lost in the middle of a transfer and injected raw frames on a virtual bus.

### vehicle

Read this to build a setup that spans 2 CAN networks and 1 LIN network. The LIN master and slave are also inside `Ecu&` classes. The engine ECU declares variables that are read and written from outside the simulation, and `main()` writes them at specified times. It runs on SIL Kit by default; with `--local` it runs on virtual buses (CAN and LIN) with the same result.

### ecu_main

Read this to build one executable per ECU and run them in one SIL Kit simulation. `main()` is the single line `ecu_main()`, and every ECU takes the same arguments (`--describe`, `--registry-uri`, `--local --run-for-ms`). [docs/ecu-executable.md](../docs/ecu-executable.md) explains how to run them and the `--describe` JSON. The CTest tests `ecu_main.*` run the 2 ECUs in separate processes and check them.

| File | Contents |
|---|---|
| `simulation.yaml` | The configuration file that combines the 2 ECUs into one simulation. Check it with `vehicle_sil_launch check` and run it with `vehicle_sil_launch run` ([docs/simulation-config.md](../docs/simulation-config.md)). |
| `simulation.live.yaml` | A configuration file that runs the same 2 ECUs at real-time speed until you stop them. Use it to watch and change values in the GUI (from the repository, `scripts/run-gui.py` starts the GUI with it). |
| `simulation.two-pcs.yaml` | A configuration file that runs the same 2 ECUs split across 2 computers ([docs/howto/multi-pc.md](../docs/howto/multi-pc.md)). |
| `simulation.dashboard.yaml` | How the browser GUI lays out the variables (see "Dashboard files" in [docs/gui-screens.md](../docs/gui-screens.md#dashboard-files)). |
| `panels/rpm-bar.js` | A custom panel (plain JavaScript) placed on the dashboard (see "Custom panels" in [docs/gui-screens.md](../docs/gui-screens.md#custom-panels)). |

### integrate_ecus

Read this to run the example of the guide [Integrate and run several ECUs](../docs/howto/integrate-ecus.md). Run it in `examples/integrate_ecus/` of the build tree.

| File | Contents |
|---|---|
| `simulation.yaml` | A configuration file that lists the engine ECU of ecu_main and a dashboard ECU (`vehicle_sil_dashboard_v1_ecu`) that calls the same bus by another network name (`VehicleCAN`). `check` reports the mismatch. |
| `simulation.two-buses.yaml` | A configuration file that only adds the name to `networks`. `check` and `run` both pass, but the dashboard ECU does not receive the engine speed. |
| `simulation.fixed.yaml` | A configuration file with the dashboard ECU replaced by the rebuilt one. |
| `simulation.network-names.yaml` | A configuration file that keeps the dashboard ECU as it is and maps its name onto `J1939_CAN` with `network_names`, for when it cannot be rebuilt. |
| `simulation.second-engine.yaml` | `simulation.fixed.yaml` with a second instance of the engine ECU, which `j1939_nodes` gives another J1939 address and NAME. |
| `scenarios/engine_speed.yaml` | A scenario that checks the reception. |

### first_ecu

Read this to see the finished files of the guide [Create your first ECU](../docs/howto/first-ecu.md). It contains an ECU with variables only (`Cooler`) added to the 2 ECUs of [template/](../template), the 4 lines added to CMake, a `simulation.yaml` with 3 ECUs and a script that reads and writes variables from Python.

It is not built on its own. The test build creates `cooler_ecu` next to the 2 ECUs of the template (`build/<preset>/tests/template/project/bin/`). The CTest test `template.first_ecu` compares the files and the output with the guide (`control_server.example_first_ecu` does this for the Python script).

### scenario_tests

Read this to see the finished files that you write in the guide [Write tests with scenarios](../docs/howto/scenario-tests.md). It contains 4 scenarios for the 2 ECUs of [ecu_main](ecu_main) (setting and checking values, response time, checks during `ramp` and `wave`, parameters and `only`) and a configuration file with 2 variants added.

There is nothing to build. Copy the files to `build/<preset>/examples/ecu_main/` and run them with `vehicle_sil_launch test simulation.variants.yaml my_tests/`. The line numbers in the output differ from the guide by the comment lines at the start of each scenario. The CTest test `launch_run.scenario_guide` compares the files, the output and the exit codes with the guide.

### first_cycle_recovery

Read this to verify that an ECU already publishes the new value on its **first** `active` cycle after communication recovery rather than holding a stale cached value for one cycle. It pairs two minimal 10 ms CAN ECUs (`vehicle_sil_recovery_sender_ecu`, `vehicle_sil_recovery_receiver_ecu`) with scenarios for the `wait_until` / `within_ms` anti-pattern, fixed-`at_ms` verification (known recovery time), and stdlib-only `--timeline` `inactive -> active` inspection (`check_first_active_sample.py`, `python3 -S` safe, for variable recovery times). See "Wait steps and checking the first active sample after recovery" in [docs/scenario.md](../docs/scenario.md#wait-steps-and-checking-the-first-active-sample-after-recovery).

### ethernet

Read this to have an ECU build Ethernet frames itself and send and receive them (`Ecu::ethernet()`; vehicle-sil has no TCP/IP stack). The sensor sends a value every 100 ms, and the display receives it and replies with an acknowledgement.

| Executable | Contents |
|---|---|
| `vehicle_sil_ethernet_example` | Runs the 2 ECUs in one process (on a virtual network without arguments, on SIL Kit with `--silkit`; the result is the same, and the example checks it itself). `--ethertype <number>` changes the EtherType of the frames. |
| `vehicle_sil_eth_sensor_ecu`, `vehicle_sil_eth_display_ecu` | The same ECUs turned into executables with `ecu_main()`. Run them with `vehicle_sil_launch run simulation.yaml --scenario scenarios/exchange.yaml` (the network has `kind: ethernet`; `ecu.connected` disconnects an ECU from the bus). |

The default EtherType (0x88B5) and the MAC addresses (locally administered addresses) are values that this example chose. They are not verified against the standard.

### launch_control

Python scripts that control simulations via `vehicle_sil_launch` (`serve --once` via `Launch`, or resident `serve` via `Serve` / `RunHandle`) and its Control Server (`--control`).

| Script | Contents | CTest |
|---|---|---|
| `write_before_start.py` | Starts the 2 ECUs of `ecu_main` with `--start-paused`, writes the engine throttle before the first step, advances 500 ms, and reads back and checks the engine speed (exits with 1 if it differs). | `control_server.example_write_before_start` |
| `write_and_read.py` | The first script of the guide [Read and write signals from outside](../docs/howto/operate-signals.md). Starts the 2 ECUs of `ecu_main` with `--start-paused`, writes 50 % to the throttle, advances 500 ms and prints the engine speed (the arguments are the path of `vehicle_sil_launch` and `simulation.yaml`). | `control_server.guide_operate_signals` (compares the full script and output shown in the guide) |
| `pause_and_step.py` | Runs the 2 ECUs of `ecu_main` at a quarter of real-time speed, watches the engine speed with `watch()` and pauses when it exceeds 1000 rpm. Then it writes the throttle with `at` set to 1 ms after the paused time, advances 100 ms, checks the step in which the write was applied and the time and values read with `snapshot()`, and switches to as fast as possible to run to the end (exits with 1 if anything differs). | `control_server.example_pause_and_step` |
| `serve_runs.py` | Starts one resident `vehicle_sil_launch serve --control` via `Serve`, calls `prepare()`, and runs two isolated simulations sequentially with `RunHandle` and `run.control()`, verifying per-run binding and fresh virtual time 0 state (exits with 1 if anything differs). | `control_server.example_serve_runs` |
| `continuous_cases.py` | Runs a planned list of named scenario cases (or a single `--case` rerun into a fresh `--out` directory) in one resident `Serve` process with confirmed cleanup/readiness checks, required-observation verification, incremental `results.json`, `--fail-fast`, and CI-safe non-zero exit codes (`python3 -S` safe, zero gRPC imports). | `control_server.c2_examples_unit`, `control_server.c2_integration` |
| `rerun_and_compare.py` | Reruns one selected failed case from a `vehicle_sil_launch test --json` report into a fresh `--out` directory (inserting extra flags right after `run`) and/or compares two timelines with `Timeline.load`, `diff_timelines`, required-observation checks, exact sample evidence checks, and observation-signature verdicts (`python3 -S` safe, zero gRPC imports). | `control_server.c2_examples_unit`, `control_server.c2_integration` |
| `parallel_and_control.py` | Combines B4 fixed-time `parallel` scenarios (static, dynamic file/inline with explicit `scenario_id` correlation, and post-failure exclusion release + manual write + follow-up scenario while the Run stays `failed`) with A5/A6 `Launch` + `Control` (`until=ms(0)`, `run_until`, `sample`, `step_until`, clean `stop()`). | `control_server.c2_examples_unit`, `control_server.c2_integration` |

`continuous_cases.py` and `rerun_and_compare.py` use only the Python 3.11+ standard library and offline `vehicle_sil_control` (`python3 -S` safe, no gRPC needed). The scripts that open `Control` (`write_before_start.py`, `write_and_read.py`, `pause_and_step.py`, `serve_runs.py`, and `parallel_and_control.py`) need a build with `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON` and a Python with gRPC (see "Python" in [docs/control-api.md](../docs/control-api.md#python)).

To start an ECU yourself (to run it from a debugger, for example), make that participant `manual` and connect it to the same launcher (see "Starting a participant yourself (`manual`, `--manual`)" in [docs/simulation-config.md](../docs/simulation-config.md#starting-a-participant-yourself-manual---manual)).

### can_export

Read this to write a custom offline CAN log exporter on top of `vehicle_sil_control.can_export` (`CanFrameWriter` and `export_can_log()`). `export_tsv.py` uses only the Python standard library (`python -S` safe, zero gRPC dependencies; loads `vehicle_sil_can_log_c` lazily when reading `.canlog` files) and exports a specified bus (`--network`) and time window (`--from-ms`, `--to-ms`) into a custom TSV format while reporting the 3-axis `ExportReport` (`--json`). See [Export CAN logs (`can_export`)](../docs/control-api.md#export-can-logs-can_export).

### gui_client

Read this to build your own tool on the same API as the GUI ([gui/protocol](../gui/protocol/README.md)). It runs the check, starts a run, reads events and waits for the end. Run it with `VEHICLE_SIL_GUI_URL='<URL>' node run.mjs <configuration file>`.

| File | Contents |
|---|---|
| `run.mjs` | Uses only the standard `fetch` and `WebSocket` of Node 22 or later. |
| `time-and-stop.mjs` | Uses only standard `fetch` and `WebSocket` of Node 22 or later: sends `{instance, run_id}` on `POST api/time` and `POST api/stop-session`, correlates numeric `id` between HTTP 200 and WebSocket `command` events (`accepted: true`/`false`), and reconnects with `after_stream_seq`. |
| `front.mjs` | Uses the client library's front door ([gui/client](../gui/client/README.md)) through `vehicle-sil-gui-client.mjs` (`connect()`, `status`, `controls`, `run.start()` / `run.done()`, with its sibling `chunks/` directory). |
| `run-with-library.mjs` | Uses the client library ([gui/client](../gui/client/README.md)) through its low-level entrypoint (`vehicle-sil-gui-low.mjs` with its sibling `chunks/` directory). |
| `variables.mjs` | Reads and writes ECU variables with the same library: starts paused, writes one variable before the first step, advances, pauses and checks the value. Needs a launcher with a Control Server. |

It is not part of the CMake build (`scripts/verify-gui.py` runs it against a stand-in launcher that replays the output of the real one, and checks it). For how to use it, see "Use from tools without a screen" in [docs/gui-custom-screen.md](../docs/gui-custom-screen.md#use-from-tools-without-a-screen).

### gui_starter

Read this to build your own screen, served by the GUI server (`vehicle-sil-gui --web <dir>`), with or without a framework. It is a screen of parts (`<vsil-run-controls>`, `<vsil-slider>`, `<vsil-value>` and others) that you change to your own ECU's variables, with a short script of your own for what the parts do not have. The page loads the parts and the library from the GUI server, so there is nothing to copy. Its [README](gui_starter/README.md) also explains how to use the library package (`.tgz`) with TypeScript and the framework of your choice.

It is not part of the CMake build (`scripts/verify-gui.py` serves it with `--web` against a stand-in launcher that replays the output of the real one, and checks it in a browser). For how to use it, see "Build your own screen" in [docs/gui-custom-screen.md](../docs/gui-custom-screen.md#build-your-own-screen).

### gui_custom

Read this when you want a custom HTML/CSS screen without `<vsil-*>` Web Components, served by `vehicle-sil-gui --web examples/gui_custom <config>`. It demonstrates ordinary input (`bindRange(input, { manual })` + shared `ManualInputs` `step`/`resume`), explicit immediate send (`enqueue`/`applied`), momentary press-and-hold (`createMomentary`/`bindMomentary`), recent live waveforms (`createWaveforms`), and explicit public CAN frame copying. See [examples/gui_custom/README.md](gui_custom/README.md).

### low_level

Read this to build a new backend or a test harness. Normally, use `Simulation`.

### standard_silkit_participant

Read this to connect a standalone C++ participant built only with the standard Vector SIL Kit C++ API (zero vehicle-sil headers or libraries) to a `vehicle_sil_launch` simulation. Its `CMakeLists.txt` supports standalone `find_package(SilKit REQUIRED)` builds against the official Vector SIL Kit SDK as well as repository builds. For configuration, explicit `time_step_ms`, deterministic simultaneous-timestamp handling, and cross-run restart rules, see [Connect a standard SIL Kit participant](../docs/howto/standard-silkit-participant.md).

### diagnostic

Read this to run the same test-only CAN diagnostic client (`diagnostic_core.hpp`) either in a SIL simulation (`vehicle_sil_diagnostic`, built everywhere with zero Vector XL dependency) or directly on a Vector XL CAN channel (`vehicle_sil_diagnostic_xl`, built on Windows when the Vector XL SDK is available). See [examples/diagnostic/README.md](diagnostic/README.md) for the test parameters and CLI usage.

## Executables started by integration tests

The integration tests start the executables below as separate processes. They are not meant as introductions.

| Example | Contents |
|---|---|
| [j1939/sender](j1939/sender), [j1939/receiver](j1939/receiver) | A sender that runs the J1939 stack on a real-time `Peer`, and a receiver that receives directly with SIL Kit CAN and checks the frames. |
| [lin](lin) | LIN master and slave peers (assembled from `ParticipantRuntime` and `SilKitLinPort`, without `Peer`). |
| [virtual_time](virtual_time) | Virtual-time peers (physical model, J1939 ECU, LIN sensor, body controller). |

## Use from an external CMake project

[fetchcontent_consumer](fetchcontent_consumer) is an example of an external project that includes vehicle-sil with FetchContent. It is configured and tested as a separate build (label `fetchcontent`). For the steps, see "Use from another project (FetchContent)" in [docs/build.md](../docs/build.md#use-from-another-project-fetchcontent).
