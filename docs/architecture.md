# Architecture

[日本語](ja/architecture.md)

This page describes the overall structure of vehicle-sil (the processes and how they connect), lists the directories and targets, and explains the main classes and the design rules. For threads, ordering, invariants and other details, see the documents in the table under "[Internals](#internals)".

| To find | See |
|---|---|
| Which processes there are and how they connect | [Overview](#overview) |
| What each directory and target contains | [Directories and targets](#directories-and-targets) |
| What the main classes are responsible for | [Main classes](#main-classes) |
| Where code goes, and how time and execution modes are handled | [Design rules](#design-rules) |
| Behavior, threads and ordering in detail | [Internals](#internals) |

## Overview

vehicle-sil is a set of libraries and tools for building peers that simulate in-vehicle communication on Vector SIL Kit. It covers CAN (J1939 and raw CAN), LIN and Ethernet (raw frames). Peers run as separate processes on Windows (MinGW) or Linux. The same ECU code also runs on an in-process virtual bus without SIL Kit.

You build one executable per ECU (`ecu_main()`) and combine the executables into one simulation with a configuration file (`vehicle_sil_launch run`). The launcher hosts the SIL Kit registry and controller in its own process and starts the ECU executables as child processes. You start `manual` participants yourself.

```mermaid
flowchart LR
    ecu["ECU executable"] --- silkit(["SIL Kit"])
    launch["vehicle_sil_launch"] --- silkit
    bridge["Vector XL CAN Bridge"] --- silkit
    bridge --- bus["Real CAN bus,<br>Vector Virtual CAN"]
    client["Python, CLI,<br>GUI server"] --- launch
```

Each line in the diagram is a connection. The table lists what each one carries.

| Connection | What it carries | Details |
|---|---|---|
| ECU and SIL Kit | SIL Kit carries the buses (CAN, LIN, Ethernet) and the synchronization of virtual time. | — |
| ECU variables and the launcher | The ECU's variables (Control Agent) go to the launcher's Hub over SIL Kit publish/subscribe. | [internals/control.md](internals/control.md) |
| Python, CLI and the launcher | The launcher's Control Server (`run --control` or `serve --control`) receives operations from outside the simulation through the Control API (gRPC). | [control-api.md](control-api.md) |
| GUI server and the launcher | The GUI server (`gui/server`), a separate process, starts the launcher and, as a Control API client, relays it to the browser screens. | [gui.md](gui.md) |
| Vector XL CAN Bridge and the real CAN bus | The bridge connects them in real time. | [bridges.md](bridges.md) |
| Ethernet Bridge and external Ethernet | `vehicle_sil_ethernet_bridge` forwards frames between SIL Kit Ethernet and external Ethernet. The external interfaces are TAP devices, packet sockets and libpcap on Linux, and Npcap on Windows. | [ethernet-bridge.md](ethernet-bridge.md) |

Because every boundary above is a **process boundary** (SIL Kit sockets, gRPC, CLI JSON/NDJSON, or HTTP/WebSocket), participants and tools do not share a C++ ABI. Building vehicle-sil's own C++ libraries and ECU executables requires GCC/Clang on Linux or MinGW-w64 GCC on Windows (MSVC is officially unsupported), while external executables built with MSVC or any other toolchain/language can still join as separate SIL Kit participants (`manual: true`, `describe: false`) or Control API / GUI clients.

## Directories and targets

### Directories

Use the [code map](code-map.md) for source and tests by area, [examples](../examples/README.md) for runnable samples, and [CMakeLists.txt](../CMakeLists.txt) for the build tree.

### Targets

The category tells you where to start.

| Category | Meaning |
|---|---|
| User-facing | Libraries you use directly to write ECUs and to combine them into one simulation. Start with the classes `vehicle_sil::Ecu` and `vehicle_sil::Simulation`. |
| Foundation | Libraries you use through the user-facing libraries. You can also use them directly, but their API changes with the needs of the layers above. |
| Testing | Tools for tests and examples. |
| — | Executables, generated code and the CAN bridge have no category. |

API stability follows three tiers while the project is at 0.x:

- **User-facing**: Public ECU and simulation APIs (`vehicle_sil::Ecu`, `vehicle_sil::Simulation`, `vehicle_sil::j1939`, `vehicle_sil::spy`, `vehicle_sil::control`, etc.). Breaking changes can still occur across 0.x minor versions (`vehicle_sil::spy` is newer and still settling).
- **Foundation**: Lower-level building blocks (`vehicle_sil::local`, `vehicle_sil::peer`, `vehicle_sil::core`, `vehicle_sil::can`, `vehicle_sil::lin`, `vehicle_sil::eth`, `vehicle_sil::step`, etc.). They can be used directly (such as `LocalBench`), but change whenever the user-facing layer needs it.
- **Testing and internal**: `vehicle_sil::testkit` is for tests and examples, and internal libraries (`vehicle_sil::launch`, `vehicle_sil::runner`, `vehicle_sil::config`, `vehicle_sil::scenario`, `vehicle_sil::process`, etc.) are not public APIs and may change without notice.

For what each target links (the dependency direction), follow the area-specific dependency diagrams from [code-map.md](code-map.md#find-by-kind-of-information).

| Target | Category | Description | Details |
|---|---|---|---|
| `vehicle_sil::sim_base` (header-only) | Foundation | Basic types and functions for virtual time, simulation snapshots, and whether a registry URI is a loopback address. Used without SIL Kit. | — |
| `vehicle_sil::trace` (internal) | — | The profiling trace: records of steps and writes in per-thread rings, written per process as Chrome Trace Event JSON when `VEHICLE_SIL_TRACE` names a directory. Off, a record costs an atomic load and a branch. Standard library only. | [internals/trace.md](internals/trace.md) |
| `vehicle_sil::core` | Foundation | Manages the SIL Kit participant, the lifecycle, the status of other participants and the virtual-time steps with RAII. Independent of protocols. | [internals/core.md](internals/core.md) |
| `vehicle_sil::step` | Foundation | Runs the protocol processing of one participant in steps. Independent of the bus type and of SIL Kit. | The sections on the host and on driving in [internals/can.md](internals/can.md) |
| `vehicle_sil::lin` | Foundation | LIN master and slave, the interface to the bus and an in-process virtual LIN bus. Used in virtual time. Independent of SIL Kit and J1939. You usually use it through `Ecu::lin_master()` and `Ecu::lin_slave()`. | [internals/lin.md](internals/lin.md) |
| `vehicle_sil::lin_silkit` | Foundation | SIL Kit implementation of the `vehicle_sil::lin` port. `Peer` uses it. | — |
| `vehicle_sil::can` | Foundation | Backend-independent CAN foundation (the layer below the J1939 stack). Independent of SIL Kit. | [internals/can.md](internals/can.md) |
| `vehicle_sil::can_silkit` | Foundation | SIL Kit implementation of the `vehicle_sil::can` port (virtual time, and real time without time synchronization). | — |
| `vehicle_sil::can_netsim` | Foundation | Simple CAN Network Simulator. Uses the SIL Kit Network Simulator API to simulate CAN arbitration, transmission time and bus load in virtual time. | [internals/can.md](internals/can.md) |
| `vehicle_sil::eth` | Foundation | Foundation for raw Ethernet frames (from the destination address to the end of the payload, without FCS). Does not interpret the EtherType or the payload. Independent of SIL Kit. | [internals/ethernet.md](internals/ethernet.md) |
| `vehicle_sil::eth_silkit` | Foundation | SIL Kit implementation of the `vehicle_sil::eth` port (virtual time). | — |
| `vehicle_sil::j1939` | User-facing | The J1939 stack (namespace `vehicle_sil::j1939`, headers in `vehicle_sil/j1939/`). Independent of SIL Kit. | [internals/j1939.md](internals/j1939.md) |
| `vehicle_sil::j1939_broadcast_suppression`, `vehicle_sil::j1939_diagnostics` | User-facing | Protocol parts built only from the public API and the toolbox of `vehicle_sil::j1939`. | [internals/j1939.md](internals/j1939.md) |
| `vehicle_sil::j1939_periodic_sender`, `vehicle_sil::j1939_requester`, `vehicle_sil::j1939_monitor`, `vehicle_sil::j1939_address_commander`, `vehicle_sil::j1939_exchange` | User-facing | Protocol parts for ECU applications, also built only from the public API and the toolbox. | Usage: [j1939-guide.md](j1939-guide.md); internals: [internals/j1939.md](internals/j1939.md); [examples/j1939/param_service](../examples/j1939/param_service) |
| `vehicle_sil::j1939_codec` (header-only) | User-facing | J1939 typed messages. From PGs and signals defined in YAML, `vehicle_sil_add_j1939_codec()` generates C++ types at build time, so you send and receive signals as values without writing bit operations. | Usage: [j1939-codec.md](j1939-codec.md); internals: [internals/j1939.md](internals/j1939.md) |
| `vehicle_sil::ecu` | User-facing | `vehicle_sil::Ecu`, the class that ECU applications are built with. `Peer` and the ECUs of `LocalBench` implement it, so a class that takes `Ecu&` runs with the same code on a virtual bus and on SIL Kit. Independent of SIL Kit. | [internals/execution.md](internals/execution.md), [ecu-executable.md](ecu-executable.md) |
| `vehicle_sil::local` | Foundation | `vehicle_sil::LocalBench` runs ECUs without SIL Kit on in-process virtual buses (CAN, LIN, Ethernet) and advances virtual time on the calling thread. The local execution of `Simulation` uses it too. | [internals/execution.md](internals/execution.md) |
| `vehicle_sil::testkit` | Testing | J1939 test tools on top of `LocalBench`. | [internals/execution.md](internals/execution.md) |
| `vehicle_sil::peer` | Foundation | `vehicle_sil::Peer` creates one SIL Kit participant with its nodes and runs it in virtual time or in real time. Implements `Ecu`. | [internals/execution.md](internals/execution.md) |
| `vehicle_sil::simulation` | User-facing | `vehicle_sil::Simulation`, which runs ECUs in virtual time on an in-process virtual bus or as SIL Kit participants and reports failures as exceptions, and `ecu_main()`, which turns an ECU class into an executable. | Introduction: [examples/getting_started](../examples/getting_started); [ecu-executable.md](ecu-executable.md), [internals/execution.md](internals/execution.md) |
| `vehicle_sil::spy` | User-facing | `vehicle_sil::spy::Spy`, with which a listen-only participant writes what it hears on J1939 to ECU variables. Built only from the public APIs of `vehicle_sil::j1939` and `vehicle_sil::ecu`. Independent of SIL Kit. | [j1939-guide.md](j1939-guide.md#listen-only-participants) |
| `vehicle_sil_sim_controller` (executable) | — | CLI of the system controller. | — |
| `vehicle_sil::process` (internal) | — | Starts and manages child processes (see the paragraph below the table). | — |
| `vehicle_sil::launch` (internal; when SIL Kit is built from the submodule) | — | The core of the launcher: reads configuration files, checks them and runs whole simulations. | [simulation-config.md](simulation-config.md) |
| `vehicle_sil_launch` (executable) | — | `vehicle_sil_launch check`, `vehicle_sil_launch run` and `vehicle_sil_launch serve` (`serve --once`). A build with `-DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON` also has the Control Server of `run --control` and `serve --control`. | [simulation-config.md](simulation-config.md), [simulation-check.md](simulation-check.md), [simulation-run.md](simulation-run.md) |
| `vehicle_sil::control` | User-facing | The ECU's Control Agent, and `Hub`, the core of the Control Server. | [internals/control.md](internals/control.md) |
| `vehicle_sil::control_silkit` | User-facing | The layer that carries messages between the Control Agent and `Hub` over SIL Kit publish/subscribe. ECUs built with `ecu_main()` and `vehicle_sil_launch run` use it. It needs no gRPC. | [internals/control.md](internals/control.md) |
| `vehicle_sil::control_proto` (with `VEHICLE_SIL_BUILD_CONTROL_SERVER`) | — | Code generated from `control.proto` (internal to `control_grpc`). | — |
| `vehicle_sil::control_grpc` (same condition) | User-facing | The Control API (gRPC) server, for clients. ECU Agents connect through SIL Kit with `vehicle_sil::control_silkit`. `vehicle_sil_launch run --control` and `serve --control` use it. | [control-api.md](control-api.md) |
| `vehicle_sil::bridge_runtime` (internal) | — | `vehicle_sil::bridge_runtime::run_bridge()`, which the bridge executables call after their setup. Platform-independent. | [bridges.md](bridges.md) |
| `vehicle_sil::can_bridge_core` | — | The part of a CAN bridge that does not depend on its external side. Platform-independent. | — |
| `vehicle_sil::can_external` | `vehicle_sil::can_bridge_core`, `vehicle_sil::can`, `vehicle_sil::can_silkit` | `ExternalPortAdapter` for a protocol stack placed directly on an external CAN port. The CAN bridges do not link it. Platform-independent. | — |
| `vehicle_sil::vector_xl` (Windows only) | — | The Vector XL Driver backend. Windows only; requires the XL Driver Library. | — |
| `vehicle_sil_vector_xl_bridge` (Windows only, executable) | — | CLI of the bridge. | — |
| `vehicle_sil::eth_link` | — | The external side of the Ethernet Bridge. Independent of SIL Kit. | [ethernet-bridge.md](ethernet-bridge.md) |
| `vehicle_sil::ethernet_bridge_core` | — | `vehicle_sil::ethernet_bridge::EthernetBridge`, which carries frames between SIL Kit's `IEthernetController` and an `ExternalLink`. Platform-independent. | — |
| `vehicle_sil_ethernet_bridge` (executable) | — | CLI of the Ethernet Bridge. Built on every platform. The external interfaces are `tap`, `packet` and `pcap` on Linux, and `npcap` on Windows. | — |

The children of `run_captured()` and `Process` in `vehicle_sil::process` run in their own process group (on Windows, a process group and a job object) and inherit no handles other than the three standard ones. On Linux they receive SIGKILL when the calling thread ends. Processes are started with `fork` and `exec` on POSIX (`posix_spawn` for `ChildProcess`) and with `CreateProcessW` on Windows (paths and arguments are converted from UTF-8).

Consumers link only the targets they need. Dependencies are added with `EXCLUDE_FROM_ALL`, so a library you do not link is not built. This also applies to the vehicle-sil libraries when you include vehicle-sil from an external project.

## Main classes

See [core](internals/core.md) for lifetime and thread ownership, [execution](internals/execution.md) for running an `Ecu` on local or SIL Kit backends, and [LIN](internals/lin.md) for its ports and nodes. The public headers of each target define its classes and types.

## Design rules

### Rules for shared code

[`step.protocol_independence`](../tests/step/CMakeLists.txt) checks that shared code does not include bus headers, directly or transitively.

LIN is not on the host. The order within one step is currently "application → LIN `step(now)` → variable reads → CAN transmission". If LIN moved to the transmit stage of the host, the values written by LIN handlers would be read one step later. LIN ports have no receive buffer and run in virtual time only.

Do not create abstract classes or empty implementations only for future use.

### How time is handled

- Real time (wall clock) and simulation time (SIL Kit virtual time) are distinguished by type and name (`SimTime`).
- Pause and single-step use the time gate of `SimulationController`, and the Control API operates that gate (see "Pause, step and speed (time gate)" in [internals/virtual-time.md](internals/virtual-time.md#pause-step-and-speed-time-gate)).

Messages sent reactively from a receive handler are outside SIL Kit's delivery guarantee. To run a new protocol in virtual time, send within the step, or, as LIN does, establish an upper bound on arrival before you rely on it.

### Execution modes and communication backends

- The execution mode (virtual time or real time; `PeerOptions::virtual_time`) and the bus connection (a SIL Kit port, or a port you pass in, such as `ExternalPortAdapter` of Vector XL) are chosen independently.
- Real time also works entirely within SIL Kit (the minimal J1939 peer `examples/j1939/sender`).
- To pace virtual time to the wall clock, use the peer's `VirtualTimeOptions::real_time_factor` or the speed of the time gate (see "Coupling to real time" in [internals/virtual-time.md](internals/virtual-time.md#coupling-to-real-time)).
- Physical CAN and Vector Virtual CAN run in real time and do not take part in virtual-time simulations (see "Physical CAN and virtual time" in [bridges.md](bridges.md#physical-can-and-virtual-time)).

### Layers in `libs/launch`

`libs/launch` assembles and translates: it calls the layers below it in order and writes what they found as output. It holds no judgement (whether a configuration is valid, whether something can be done now, whether a run passed); that lives in `config`, `scenario` and `runner`. The libraries and the parts of `launch` are drawn apart, one picture each.

The four libraries (`process`, `control_grpc` and the others are left out):

```mermaid
flowchart LR
    launch["launch (libs/launch)<br>assembles and translates"]
    runner["runner (libs/runner)<br>the run"]
    scenario["scenario (libs/scenario)<br>scenario, timeline records"]
    config["config (libs/config)<br>config, check rules,<br>connect rules, time plan"]
    launch --> runner
    launch --> scenario
    launch --> config
    runner --> scenario
    runner --> config
    scenario --> config
```

The boundary tests below map public headers to the part that owns them.

```mermaid
flowchart TB
    usecases["usecases/<br>check, run, test, connections:<br>calls the other parts in order"]
    request["request/<br>RunRequest, reading argv and JSON"]
    probe["probe/<br>looks at the computer"]
    format["format/<br>outputs, exit codes"]
    endpoints["endpoints/<br>stdin commands, Control Server"]
    usecases --> request
    usecases --> probe
    usecases --> format
    usecases --> endpoints
```

| Part | Holds |
|---|--- |
| `usecases/` | `check_file()`, `list_connections()`, `run_file()`, `ExecutionRuntime`, `Serve`, `run_tests()`: probe, then the rules, then the plan, then the runner, then the output |
| `request/` | `RunRequest`, reading a request file, the rules about fields that do not go together |
| `probe/` | Looking at the computer (files, environment, the tools it starts); returns values. Also the file of saved descriptions that `check --write-descriptions` writes |
| `format/` | The outputs of check, run, test, events, timeline and connections (JSON and text), the table of exit codes |
| `endpoints/` | The commands on standard input and the Control Server, as calls on the run's controls |

- `endpoints/` may read the configuration's value types and its YAML reader (`config/detail/`): the commands on standard input are YAML or JSON, and `parse_command()` in `command_input.cpp` reads them there, not in `format/` (which writes). The Control Server's file (`control_server.cpp`, built only with `VEHICLE_SIL_BUILD_CONTROL_SERVER`) reads the files that `--control` names (TLS PEM texts, credentials; paths through `child_process.hpp`), checks those options itself, and translates gRPC time/status calls through `TimeCommands`' pure snapshot API (`ControllerSnapshot`, `TimeView`, `LeftParticipant` from `vehicle_sil::sim_base`) and the runner's stop requests without reaching `core` or SIL Kit. No file in `libs/launch` links `vehicle_sil::core` or includes SIL Kit headers; `launch.endpoints_boundary`, `launch.usecases_boundary` and `launch.no_silkit_boundary` guard that.
- What the launcher finds out from the computer (the file system, the environment, the output of the processes it runs) goes into `probe/`. The use cases call it and pass what it found to the rules as values or as functions. The runner does not use `probe` (it takes the check that passed).
- [Launcher tests](../tests/launch/CMakeLists.txt) enforce private and public header boundaries, including indirect includes.
- [Config](../tests/config/CMakeLists.txt) and [scenario](../tests/scenario/CMakeLists.txt) make decisions without the runtime. Config can use process path values, not subprocesses. [Runner tests](../tests/runner/CMakeLists.txt) keep the public interface independent of SIL Kit. Its implementation owns the run's SIL Kit objects behind `RunnerImpl`.
- The namespace of a library has the name of the library: `vehicle_sil::config`, `vehicle_sil::scenario`, `vehicle_sil::runner` and `vehicle_sil::launch` (what the scenario file reader keeps for itself is `vehicle_sil::scenario::reader`). A type tells which layer it belongs to by its name, and a layer above names what a layer below declares with the namespace (`config::SimulationConfig`). Headers write no `using namespace`; a test file may add one line for the unit it tests. A function found through the type of its argument (`operator==`, `to_string()`) is called without the namespace.
- The check of the configuration (`config/check.hpp`, `CheckReport`) does not know the scenario: the scenario depends on the configuration, not the other way round. What `check --scenario` read is `ScenarioCheck` (`scenario/scenario_check.hpp`), and `check_file()` returns it with the `CheckReport` as `Checked` (a `CheckReport` plus the scenario; copying it into a `CheckReport` drops the scenario, so take the result as a `Checked`) (`launch/checked.hpp`). The test `launch.config_files_do_not_reach_the_scenario` keeps `connections.hpp` from including the scenario, and `launch.request_boundary` does the same for the request.
- One exception is left: `bridge_working_directory()` in `connect.cpp` makes a relative directory absolute.
- Do not add code that looks at the computer outside `probe/`. Put it there and pass the result in. The files of each part are listed in [code-map-launcher.md](code-map-launcher.md).

### How a run is planned, observed and closed

The details of each part are in [code-map-launcher.md](code-map-launcher.md); this section keeps the shape and the promises.

- A run has two stages. `Runner::prepare()` checks for an interruption, opens the logs and the timeline, and returns the Hub of the run (or nothing, if the run cannot go on). Between the stages `run_file()` starts the Control Server (`ControlEndpoint::start()`, only when the run has one) on that Hub, so that it listens before the registry does. `Runner::run()` goes from the registry to the end.
- The run makes the Hub and the SIL Kit parts (registry, controller, transport) and closes them as one connection, in the reverse order of making: the transport, the controller, then the registry. The Control Server only borrows the Hub (it holds a `std::shared_ptr` and does not own the SIL Kit parts). A closing thread that was left at its limit therefore reaches only the connection, and the `Runner` can be destroyed as after any other run.
- `run_file()` sees the `Runner` through `runner/detail/runner.hpp`, which reaches no SIL Kit header, no header of the controller (`core/simulation_controller.hpp`) and none of the run's private headers: the parts of the run are behind a pointer (`RunnerImpl`, `src/runner_impl.hpp`).
- What `run_file()` gives to a run is of three kinds:
  - `RunPlan`: values, made by the pure `plan_run()` from the check that passed, its scenario, what was chosen for the run (`RunChoices`, which `run_choices()` copies from the request) and `RunLimits`. `plan_run()` does not know the request (`RunRequest`) or `check_file()`'s result type (`Checked`). The run does not write to the plan.
  - `RunObservers`: the caller's functions that the run calls back (lines, the name of an interruption, `before_start`).
  - `RunControls`: what the run borrows (the stop requests, the time commands) or makes for itself.

  The event sink (`RunLent::events`, `RunEventSink`) is `run_file()`'s: it writes the check there itself, and the phases and the state when it makes its own controls (with lent controls, the caller's observers write them), and gives the run only the interface the run knows (`RunEvents`).
- `ExecutionRuntime` (`launch/execution_runtime.hpp`) runs machine-readable sessions for both resident multi-run `vehicle_sil_launch serve` and single-run `vehicle_sil_launch serve --once` over the unified Events v4 (`vehicle_sil_events: 4`) stream. It tracks explicit `LauncherState` (`unprepared`, `cold_only`, `preparing`, `ready`, `running`, `ending`, `contaminated`), emits spontaneous `status` events on transitions, and embeds the settled post-transition `status` in `prepare` and `result`. Human and script `vehicle_sil_launch run` calls `run_file()` directly.
- What a check, a run or a test is asked to do is one value, `RunRequest` (`launch/request.hpp`), in two parts: the user's choices (`RunIntent`) and the caller's (`RunHost`: where the tools and logs are, the limits, whether it asks for a Control Server or for commands on standard input). `check_file()`, `run_file()` and `test_file()` take it; the command line and a request file are two ways to fill it. `check_file()` and `check --json` always output `file_sha256` and `hot_eligibility` (using `"trace-enabled"` when `VEHICLE_SIL_TRACE` is set). `validate_request()` (pure) is the one place for the rules about fields that do not go together. `tools/launch` only turns arguments into fields, so a `cli::UsageError` there means a malformed argument, never a rule about meaning.
- `--request <file>` reads the intent from a JSON file (`schema/run-request.schema.json`). There is one reader of the format (`read_request_file()`); an argument wins over the file field by field. Messages name the file when a value came from it.
- The bridges that `--connect` adds are marked in the plan (`RunMember::outside`, one `RunMember` for each participant). `ParticipantConfig` keeps only what the file says. The step plan is made from the configuration of the file, before the bridges are added.
- What a run saw is a `RunOutcome` in parts: `setup`, `start`, `end`, `control`, `scenario` and `close`, then `timing`, `participants` and the rest. Its shape is not the shape of the JSON output: `format_run_json()` writes the JSON, and `assess_run()` judges the outcome. Why the run ended is `end_reason()` of the outcome (`EndReason`: what asked first to stop decides between stopped and interrupted; an operator's stop that comes only while the participants end leaves the simulation's own end, unless it cut short the end of a required participant). The exit code and whether the result is a success come from one table (`libs/launch/src/format/exit_codes.hpp`, used by `RunReport::exit_code()`, `RunReport::ok()`, `check_exit_code()` and `ConnectionsReport::exit_code()`); the sentence for people is `RunReport::message()`, next to `RunReport::result()` in `libs/launch/src/format/run_report.cpp`.
- The exit codes: 0 for a pass or a stop by the operator, 1 for a failure, 3 for an unreadable file or a setup that failed, 4 for a usage error (also a request file that cannot be read), a code of its own for a scenario that was cut short and for an interruption.
- The code of the Control Server is in `libs/launch` (`src/endpoints/control_server.cpp`, built only with `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`; no public header of the library includes gRPC's). `run_file()` makes the server from what the request names for `--control` (`RunHost::control`), starts it and ends it; the caller destroys it after the result. `tools/launch` only copies the arguments into the request.

### How the GUI server hands a run to the launcher

```mermaid
flowchart LR
    screen["Screen"] -->|"choices"| server["GUI server<br>form, size, paths, connect targets"]
    server -->|"writes"| file["Temporary request file"]
    file -->|"--request / serve run"| launcher["vehicle_sil_launch<br>check and run rules"]
```

- The GUI server writes the choices of the screen as a request file (readable by the user only, removed when the check or run has ended), passes `--request` to `check --json`, and hands a run as `{"command":"run","request":"<file>"}` to a persistent `vehicle_sil_launch serve` resident (or single-run `vehicle_sil_launch serve --once` when `VEHICLE_SIL_TRACE`, a fixed `registry_uri`, or `manual` participants are used) over the Events v4 (`vehicle_sil_events: 4`) stream. It builds no other launcher option for the user's choices.
- The server checks only the form and size of a field, that a path stays under its root, and that a `connect` target was listed as usable by `POST api/connections` (`target-not-listed`). Every rule about meaning (the variant exists, the participant exists, the fields go together) is the launcher's check, and the server shows its findings.
- `POST api/connections` runs `connections --json` for one network of a file and keeps the usable targets. This list is what a later check or run may name, so a screen cannot pass a device that the launcher did not find on this computer.

## Internals

When you change vehicle-sil, or look up behavior and limitations, read only the document that covers it.

| Document | Contents |
|---|---|
| [internals/core.md](internals/core.md) | Guarantees of `ParticipantRuntime`, order of ownership and shutdown, threads and queues, time in real-time mode |
| [internals/can.md](internals/can.md) | CAN foundation: ports, events, `Steppable`, host, drivers, virtual bus, `TapPort`, SIL Kit port, bus timing, simple CAN Network Simulator |
| [internals/j1939.md](internals/j1939.md) | J1939 stack: engine, Address Claim, transport protocol, toolbox, protocol parts, typed messages, `Observer`, resource limits, known limitations |
| [internals/lin.md](internals/lin.md) | LIN master and slave, schedules, diagnostic frames, sleep and wakeup, ports and the virtual LIN bus |
| [internals/ethernet.md](internals/ethernet.md) | Ethernet foundation: frames, ports, channels (receive order, time, limits, filter), virtual network, SIL Kit port (senders without time synchronization), unverified values |
| [internals/execution.md](internals/execution.md) | `Ecu`, `Simulation`, `Peer`, `LocalBench` and the test kit (order within one step, ownership and destruction, disconnection from the bus) |
| [internals/virtual-time.md](internals/virtual-time.md) | Shared virtual time: how it advances, coupling to real time, time gate (pause, single-step, speed, lateness), receive order, integration of fixed-period `tick()` |
| [internals/control.md](internals/control.md) | Internals of the Control API: Control Agent, Hub, the SIL Kit transport, Control Server, the launcher's Control Server, scenarios |
| [internals/trace.md](internals/trace.md) | Profiling trace: taking one, reading the summary of `scripts/trace-report.py`, the records, clocks and other tools, cost |
| [bridge-contract.md](bridge-contract.md) | What the launcher and every bridge agree on: arguments, `--describe`, lists of devices, exit codes, the lines a bridge prints, the mark on a device, a bridge of your own |
| [bridges.md](bridges.md) | Vector XL CAN Bridge: first connection, forwarding behavior, bus monitoring, threads, test coverage |
| [ethernet-bridge.md](ethernet-bridge.md) | Ethernet Bridge: first connection, backends (`tap`, `packet`, `pcap`, `npcap`) and permissions, external interfaces, forwarding, filter, loop prevention, statistics and health lines, arguments, what was verified |

## See also

- Where things are: [code-map.md](code-map.md)
- SIL Kit pinning, patches, upstream behavior, gRPC: [dependencies.md](dependencies.md)
- Building, and including vehicle-sil in your own CMake project: [build.md](build.md)
