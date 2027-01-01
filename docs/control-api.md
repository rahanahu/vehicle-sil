# Using the Control API

[日本語](ja/control-api.md)

The Control API is a gRPC API for controlling and monitoring a running simulation from outside (`proto/vehicle_sil/control/v1/control.proto`). This page is the reference for starting it, authentication, declaring ECU variables, the list of calls, the Python client and the CLI, and the rules for controlling time. To try it one step at a time, start with the guide [Read and write signals from outside](howto/operate-signals.md).

| To find | See |
|---|---|
| How clients, the launcher and ECUs connect | [Overview](#overview) |
| Building a launcher with the Control Server | [Build](#build) |
| The address for `--control`, and when the server starts and ends | [Connect to the launcher](#connect-to-the-launcher) |
| Keeping a client to one run (`vehicle-sil-run`, `PingReply.run`) | [The run a call is for](#the-run-a-call-is-for) |
| Writing values before the first simulation step | [Write before the start (`--start-paused`)](#write-before-the-start---start-paused) |
| The order and rules of time commands | [Stdin commands and client commands](#stdin-commands-and-client-commands) |
| TLS, tokens and roles | [Authentication](#authentication) |
| Declaring variables in ECU code | [ECU variables](#ecu-variables) |
| Sending events with a virtual time from ECU code | [Events from the ECU (`log()`)](#events-from-the-ecu-log) |
| gRPC calls and the matching Python methods, CLI commands and roles | [List of calls](#list-of-calls) |
| The Python client | [Python](#python) |
| Running several simulations in one launcher (`Serve`, `RunHandle`) | [Run sequentially in one launcher (`Serve`, `RunHandle`)](#run-sequentially-in-one-launcher-serve-runhandle) |
| Reading the time and values as of the same instant | [Read time and values together (`snapshot()`)](#read-time-and-values-together-snapshot) |
| Asserting an output at a current stop, stepping until a condition holds, or waiting for a newer external sample | [Sample at a stop and wait for a condition (`sample()`, `step_until()`, `wait_until()`)](#sample-at-a-stop-and-wait-for-a-condition-sample-step_until-wait_until) |
| Analyzing recorded timelines offline (`Timeline`, `diff_timelines`) | [Analyze timelines offline (`Timeline`)](#analyze-timelines-offline-timeline) |
| Exporting `.canlog` recordings to Vector ASC or custom formats (`can_export`) | [Export CAN logs (`can_export`)](#export-can-logs-can_export) |
| Using it from the command line | [CLI](#cli) |
| Status codes and exceptions | [Errors](#errors) |
| What it cannot do, and limits | [Limitations](#limitations) |

## Overview

An ECU declares the variables that can be read and written from outside. Clients (Python, the CLI, the GUI) use the API of the Control Server to work with those variables and with virtual time. The Control Server runs inside the launcher when you add `--control` to `vehicle_sil_launch run`, the command that runs the simulation.

| Between | Protocol |
|---|---|
| Client and launcher (Control Server) | gRPC |
| Launcher and ECUs | SIL Kit |

- If an ECU built with `ecu_main` declares variables, the launcher can read and write them with no further code. ECU executables do not contain gRPC.
- `variables` in the `--describe` output lists the names and types of the variables of an ECU executable (see "JSON format" in [ecu-executable.md](ecu-executable.md#json-format)).
- An ECU that you start yourself instead of having the launcher start it (from a debugger, or in another terminal) connects to the same launcher. Add `manual: true` to the participant in the configuration file, or use `run --manual <name>` (see "Starting a participant yourself (`manual`, `--manual`)" in [simulation-config.md](simulation-config.md#starting-a-participant-yourself-manual---manual)).
- [internals/control.md](internals/control.md) details the guarantees: when writes are applied, ordering, limits and threads.

## Build

The prebuilt release tools archive (`vehicle-sil-tools-*`) already includes `vehicle_sil_launch` with `--control` (the Control Server) and the Python client with pre-generated gRPC stubs; you only need to build when compiling from source.

```sh
cmake --preset linux-gcc-release -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON
cmake --build --preset linux-gcc-release
```

In this build, `vehicle_sil_launch` has `--control`, and `features` in `vehicle_sil_launch version --json` includes `control-server`. In a build without the Control Server, `--control` is a usage error (exit code 4), and stderr explains how to rebuild.

| Topic | Details |
|---|---|
| If gRPC is not found | FetchContent fetches it. The first download and build take a few minutes. |
| gRPC on Windows (MSYS2 UCRT64) | Install it beforehand with `pacman -S mingw-w64-ucrt-x86_64-grpc`. |
| Running the Control Server tests as well | Use `linux-gcc-control` on Linux or `windows-mingw-control` on Windows (GCC Debug with this setting) with `scripts/verify.py <preset>` (see "Build vehicle-sil itself" in [build.md](build.md#build-vehicle-sil-itself)). |
| Dependency details | See [dependencies.md](dependencies.md). |

## Connect to the launcher

```sh
vehicle_sil_launch run --stdin-commands --start-paused --control 0 simulation.yaml
```

With `--control <address>`, the launcher starts the Control Server. `<address>` is one of these:

| `<address>` | Listens on |
|---|---|
| A port number only | That port on 127.0.0.1 (0 picks a free port). |
| `<host>:<port>` | That address. |
| `unix:<path>` | A socket at that path. |

The OS limits the length of a `unix:` path (107 bytes on Linux; a `%XX` such as `%20` counts as the 1 byte it stands for). If the path is too long, the launcher prints the length and the limit before it starts listening, and exits with a usage error (exit code 4): `the path of the socket is ... bytes long and this system takes ... at most: give a shorter path, for example unix:/tmp/vehicle-sil-control.sock`. Use a short path, for example under `/tmp`.

| Topic | Details |
|---|---|
| The actual address (the chosen port if you gave port 0) | Reported in `address` of the `control_server` event, and in the line `[vehicle_sil_launch] control server at <address>` of the human-readable output. |
| When the server starts | After the check passes, before the registry. A run whose check fails does not start it. |
| If it cannot start (the port is in use, for example) | Nothing starts, and the run ends with a setup error (`setup`, exit code 3). |
| What the server covers | The run of that launcher only. |
| What it handles (ECU variables) | The list of peers, values, writes, results of operations, subscriptions. |
| What it handles (virtual time) | Pause, resume, step, run until a time, speed, stop. |
| List of peers | Required participants from the configuration file are in the list even without an Agent. |

[examples/launch_control](../examples/launch_control) contains examples.

| Example | What it does |
|---|---|
| `write_and_read.py` | Minimal `Launch` script: starts paused, writes throttle before time 0, steps 500 ms and prints engine speed. |
| `write_before_start.py` | Starts the launcher from Python, connects, writes before the start, and reads the value back to verify it. |
| `pause_and_step.py` | Pauses a running simulation, writes at a given time, reads the time and values together with `snapshot()` to verify them, then changes the speed and runs to the end. |
| `serve_runs.py` | Keeps one resident launcher (`Serve`), prepares once, and runs two isolated simulations sequentially with `RunHandle` and `run.control()`. |

### When the run ends

When the run ends, whether normally, by a stop request, by `--timeout-ms` or by a participant failure, the launcher ends the participants and then closes the server before it prints the result.

| Topic | Details |
|---|---|
| Calls that are waiting (`Watch`, `WaitOperation`, `WaitPaused`) | `WaitPaused` ends as soon as the simulation is over, refused as the time calls below are (`FAILED_PRECONDITION`, the reason `not-running` and how the simulation ended), or with `CANCELLED` if the server closes first. `Watch` and `WaitOperation` end when the server closes (`Watch` with the end of its stream). |
| Clients that stay connected | The launcher does not wait for clients, so they do not delay its exit. |
| Between the end of the simulation and the closing of the server | Clients can read the values as of the end. A time call (`Pause`, `Resume`, `RunUntil`, `Step`, `SetSpeed`, `Stop`, and `WaitPaused`) is refused with `FAILED_PRECONDITION` and the reason `not-running`, and its message says how the simulation ended: for example `the simulation is not running: it was aborted because participant 'Bms' failed: its process exited with code 1; step works from the start of the run until the simulation ends`. |
| After the server has closed | Calls fail with `UNAVAILABLE`. Read how the run ended from its result (`Launch.wait()`, `RunHandle.wait()`). |

### The run a call is for

Each `ControlServer` instance has a non-empty run ID: an opaque printable ASCII string without spaces (at most 128 bytes). Compare it for equality only; do not take it apart. When `ServerOptions::run` is explicitly set (as `vehicle_sil_launch run` and `serve` do), the server validates and preserves it verbatim; when `ServerOptions::run` is omitted, `ControlServer` auto-generates a unique non-empty ID once at construction. The ID is immutable for that server instance's lifetime and distinct when a new `ControlServer` is created even at the same address. Note that an in-process simulation reset without recreating `ControlServer` does not rotate an auto-generated ID (custom C++ applications must recreate `ControlServer` per run).

gRPC connects a channel again by itself to whatever server listens at the address, so at a fixed address a client of an earlier run would reach the next run's server. A client names the run it means, and the server refuses calls for another run.

| Topic | Details |
|---|---|
| How a client learns the ID | `run` of `PingReply` (`Ping`), which is always non-empty on a current `ControlServer`. With `serve`, the launcher's events tell it too (see [simulation-events.md](simulation-events.md)). |
| How a call names the run | The metadata `vehicle-sil-run: <ID>`. In Python, `Control(address, run=<ID>)`, `Control(address)` (which pins `PingReply.run` on its single initial `Ping`), `Control.for_current_run(address)`, or `run.control()` / `launch.control()` (see [Python](#python)). The CLI pins `--run <ID>` or `PingReply.run` on its single initial `Ping`. |
| A call that names another run | Rejected with `FAILED_PRECONDITION`; `vehicle-sil-reason` in the trailing metadata is `run-changed`. Nothing of the call reaches the ECUs or the time. Clients never silently re-select another run after a server swap. |
| Empty `PingReply.run` from older/non-conforming servers | Rejected by the Python SDK and CLI before sending any mutation rather than proceeding unbound. |
| `ServerOptions::run_required` | Applies to both explicit and auto-generated IDs: when true, every call other than `Ping` must carry `vehicle-sil-run`; omitting it is rejected with `FAILED_PRECONDITION` (`vehicle-sil-reason`: `run-required`). |
| Launcher `run` / `serve --once` vs resident `serve` | `vehicle_sil_launch run` and `serve --once` set an explicit run ID with `run_required=false` (raw gRPC calls without `vehicle-sil-run` are still served); resident `vehicle_sil_launch serve` sets an explicit run ID with `run_required=true` (see [simulation-run.md](simulation-run.md)). |
| `Ping` | Never rejected for the run, so that a client can always learn the current one. |
| Order of the checks | The token (`UNAUTHENTICATED`), then the role (`PERMISSION_DENIED`), then the run (`run-required` / `run-changed`). A client without a valid token learns nothing about the run, and a client with one learns no more than `Ping` tells it. |
| The audit log | Each line always begins with `[run <ID>] ` (for both explicit and auto-generated IDs), so one file (`--control-audit-log`) can hold the lines of several runs. A rejected call is logged with the run it named. |

The run ID is not a credential: anyone who may call `Ping` can read it. It only keeps a client to its run. What a client may do is decided by its token and role (see [Authentication](#authentication)). To keep the clients of one run out of the next one completely, give each run its own credentials file.

### While a scenario runs

In a scenario run (`--scenario`) or while a dynamic scenario (`run_scenario` on an `--allow-scenarios` run) is active, a client can read, wait, move time and stop, but it cannot write variables. For a static scenario with `--after-scenario pause` (or `"after_scenario": "pause"` in a `--request` file / `serve` `intent`; launcher feature `scenario-handover`), a scenario that passes hands over to manual control on the same Run while paused, unlocking writes. For a dynamic scenario, writes are refused with `scenario-running` (`"variables cannot be written while a scenario is running: wait for scenario_result before writing"`) until the scenario finishes and emits `scenario_result`, at which point writes unlock automatically and free-run continues (with `handed_over` remaining `false`). Ending a dynamic scenario does not advance `time_epoch` or supersede an accepted time command: an in-flight `c.sim.run_until()` or `c.sim.step()` that crosses dynamic scenario end still verifies its stop (and an `if_time_epoch` taken before dynamic end remains valid if only dynamic end intervened), whereas a competing time command, a subsequent `run_scenario` start, or a static `after_scenario: "pause"` handover still increments `time_epoch` and invalidates prior epochs. Because `time_epoch` does not guarantee scenario liveness, check the scenario's outcome separately via `scenario_result` matched by `scenario_id` (for example `wait_scenario(scenario_id)`).

| Call | During scenario replay | After `after_scenario: "pause"` handover or dynamic `scenario_result` |
|---|---|---|
| Read and wait calls, `Stop` | Work as usual. | Work as usual. |
| Write calls (`Write`, `WriteBound`, `ForgetPeer`, `StartPeer`, `StopPeer`) | Rejected with `FAILED_PRECONDITION` (`vehicle-sil-reason`: `scenario-running`). | Unlocked on the same Run (`handed_over: true` after handover; `scenario: false` after `scenario_result`), and work as in a run without a scenario. |
| Calls that move time (`Pause`, `Resume`, `Step`, `RunUntil`, `SetSpeed`) | Work as in a run without a scenario (launcher feature `scenario-time`). They do not change the result of the scenario. | Work as usual (`Step`, `RunUntil`, `Resume` advance from the paused handover step, or free-run continues after `scenario_result`). |

`vehicle-sil-reason` in the trailing metadata (value `scenario-running`) identifies the rejection of a write before handover. For the table of calls and the guarantees, see "Watching variables during a run (`--control`)" in [scenario.md](scenario.md#watching-variables-during-a-run---control).

Handover rules:

- When `"after_scenario": "pause"` is requested and the scenario passes without a concurrent stop or abort, the launcher atomically pauses the simulation at the scenario's end controller step (`over_at_ms`), keeps the same Run (`PingReply.run` / `RunHandle`) and ECU state, emits `state` with `handed_over: true` and `scenario_over_at_ms`, and unlocks `Write`, `WriteBound`, `ForgetPeer`, `StartPeer`, and `StopPeer` while the run stays open. Even at `speed: "max"`, time remains paused at that step until `Step`, `RunUntil`, or `Resume`.
- When `"after_scenario": "stop"` (the default) is used, or when the scenario fails (`scenario-failed`, `scenario-timeout`, `scenario-write`, `scenario-not-observed`), ends `incomplete` (`stop_at_ms`, `Stop`, `stop`, interrupt, `--timeout-ms`, participant failure), or races with a stop request, handover does **not** occur: `handed_over` remains `false`, `Write`, `WriteBound`, `ForgetPeer`, `StartPeer`, and `StopPeer` stay refused with `scenario-running`, and the run ends.
- During a static scenario that contains `start` or `stop` steps, `Write`, `WriteBound`, `ForgetPeer`, `StartPeer`, and `StopPeer` stay rejected with `FAILED_PRECONDITION` (`vehicle-sil-reason: scenario-running`) across every phase — startup, waits, stopped gaps, failure tail, and shutdown — while global `Stop` remains available. `"after_scenario": "pause"` handover cannot be combined with static scenarios containing `start` or `stop` steps.

The scenario writes as the client `scenario`: its operations have `client` `scenario` (`Operation.client` in `Watch`, `GetOperation` and `WaitOperation`). This name is fixed. A watch that does not need the scenario's own operations (there can be one in every step) names it in `WatchRequest.operation_clients_excluded`: the operations of the clients in that list are not sent at all, and `Update.dropped` does not count them. An empty list sends every operation. The initial updates of a watch have no operations. A name matches `Operation.client` exactly: a gRPC client's `client` is `<name>@<the address of its connection>` and changes with each connection, so only a fixed name is useful in the list, and `scenario` is the only fixed name now. The GUI server's watch leaves out `scenario`. The Python client's `Control.watch()` has no argument for the list, so a Python watch receives the scenario's operations too.

### In a run that is connected outside

A run that is connected outside the simulation (`--connect`, or an enabled `role: bridge` participant) keeps real time unless it was started with `--time-policy free` (see "Time of a run that is connected outside (`--time-policy`)" in [simulation-connect.md](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)).

| Call | In a run that keeps real time |
|---|---|
| `Pause`, `Step`, `RunUntil`, `SetSpeed` with a speed other than 1 | Rejected with `FAILED_PRECONDITION`; `vehicle-sil-reason` in the trailing metadata is `outside-real-time`. A wrong argument (a step of 0, a speed out of range) gets this answer too, not `INVALID_ARGUMENT`. |
| `Resume`, `SetSpeed` with the speed 1, `Stop` | Work as usual. |
| Read, wait and write calls | Work as usual (the rule is about time only). |

With `--time-policy free` every call works as usual, and the run ends with the note `outside-time-changed` after the first call that pauses, steps or changes the speed.

### Write before the start (`--start-paused`)

With both `--control` and `--start-paused`, once all participants have joined, every participant stops before its step at time 0 and waits for `resume`, `step` or `run_until`, from stdin or from a client. Values written during this wait are applied in each ECU's step at time 0. Parameters can be written too.

```python
from vehicle_sil_control import Launch, ms

with Launch("vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
    with launch.control() as c:   # bound to launch.id and already holding at 0 ms
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(500))
        print(op.target("Engine").applied_at)    # 0 ms
```

In this pre-start hold, `c.write(updates=..., step=...)` (or `until=ms(0)` to run step 0 only) omits `at` with `late="apply_next"`, waits until every target has queued the write, advances and verifies the real stop, and confirms every target is `applied` at `0 ms`. If you compose the low-level calls yourself (`c.low.submit_write(...)`, `c.low.wait(seq, until="queued")`, `c.sim.step(...)`, `c.low.wait(seq, until="done")`), confirm that every participant has queued the write before advancing; otherwise the write may miss time 0. When using `allow_scenarios=True` with `start_paused=True`, call `c.sim.resume()` and then `wait_for_event("state", phase="running")` before `run_scenario()` so the dynamic scenario can advance (calling `step()` leaves step-0 hold but keeps the simulation paused).

The state while stopped:

| Where to look | Value |
|---|---|
| `GetTime` | `now` is 0, `paused` is true, `running` is false (not started yet) and `ended` is false. |
| `WaitPaused` | Returns 0 at once. |
| `phase` of the events | Stays `waiting`. |
| Launcher output | The line `standing still before the first step until a resume, step or run_until command ...`. |

What the commands accepted while stopped do:

| Command | Effect |
|---|---|
| `resume` | The simulation starts. |
| `step`, `run_until` | The simulation advances from 0 and stops at that time. |
| `run_until` 0 | The simulation runs the step at time 0 and stops at 0 (the same stop as `--start-paused` without `--control`). |
| `pause` with a time (after 0) | The simulation advances, as with `run_until`. |
| `pause` (without a time), `speed` | The simulation does not advance. `speed` sets the speed for when it does. |
| A stop request (Ctrl+C, the `stop` command, the end of stdin, `Stop` from a client) | The launcher stops waiting, runs one step at time 0, then stops. |

Note that `Pause` with a time advances only from this pre-start hold before step 0; once the simulation has started and is paused, `c.low.pause(at=T)` sets `pause_target` without resuming (use `c.sim.run_until(T)` to advance to `T` and pause from either state).

Commands accepted before the stop (during the check, or while waiting for the participants to join) also take effect. The simulation stops only if, at the moment it would stop, it is still due to stop at 0.

| Command accepted before the stop | Effect |
|---|---|
| `resume` | The simulation starts without stopping. |
| `step`, `run_until` | The simulation advances from 0 without stopping and stops at that time (the same result as accepting the command after the stop). |
| A later `pause` | The simulation stops again. |

Commands from stdin behave the same way.

How the time spent stopped relates to timeouts:

| Setting | Time spent stopped |
|---|---|
| None | The stop itself has no time limit. The launcher waits until a stop request arrives. |
| `start_timeout_ms` | Not counted while stopped. |
| `--timeout-ms` | Counted, the same way as time spent paused. |

- `start_timeout_ms` applies separately before the stop (until all participants have joined and the ECUs that expose variables have connected) and after the simulation advances (until all participants reach their first step).
- If a participant stops responding before the stop or after the advance, the error is `simulation-start`. The message lists the participants that have not reached that point and their states.
- If `--timeout-ms` passes and no client has come, the launcher runs the step at time 0, then aborts with the error `timeout`. The message says that the simulation was stopped before the first step.
- If `--timeout-ms` passes after the advance, the message also gives how long the simulation was stopped before the first step.
- If a required participant goes away during the wait (its process ends, for example), the launcher stops waiting at once and ends the run as one that did not start (`ended-before-start`).

`--start-paused` without `--control` (with `--stdin-commands` only) runs the step at time 0 and then stops at 0. In that case, and when you write after a pause, set `at` later than the time at which the simulation is stopped (see [Rules for writes](#rules-for-writes) below).

### Stdin commands and client commands

The launcher accepts time commands from stdin (`--stdin-commands`) and from clients. Both go through the same path and follow the same rules (`step` only while paused, for example).

| Client call | Command name | Argument |
|---|---|---|
| `Pause` | `pause` | `at_ms`, for a pause at a time (updates `pause_target`; does not resume if already paused after start) |
| `Resume` | `resume` | None (clears any planned `pause_target`) |
| `Step` | `step` | `ms`, and `at_ms` (the time at which the simulation stops after the step; only while actually paused or in the initial pre-start hold, with no future `pause_target > now`) |
| `RunUntil` | `run_until` | `at_ms` (advances to `at_ms` and pauses, whether currently paused or running) |
| `SetSpeed` | `speed` | The speed |
| `Stop` | `stop` | None |

| Topic | Rule |
|---|---|
| Processing order | One command at a time, in order. |
| Processing one command | Deciding whether to accept it, emitting the `command` event and handing it to the time gate happen with no other command in between. |
| Order in which commands take effect | The order of the events. |
| Where a command came from | `source` of the event (`stdin`, `eof`, `control_server`). |
| Stdin and a client send commands at the same time | The order of receipt decides which comes first. |
| Rounding of times | Up to whole milliseconds, then up to the controller's time step. The value in the event is the time at which the simulation actually stops. |

For example, if a `step` from a client and a `resume` from stdin overlap, the order of the events decides whether the simulation stops or keeps running. Time commands follow a "last call wins" rule: `resume` clears any planned `pause_target`, `pause` with `at_ms` while already paused after start updates `pause_target` without resuming, and `run_until` advances to `at_ms` and pauses whether the simulation is currently paused or running.

If the launcher does not accept a command, the client gets a gRPC error whose message is the same as `message` of the event.

| Reason for not accepting | Status code | `vehicle-sil-reason` in the trailing metadata |
|---|---|---|
| An argument error (a speed out of range, a step of 0 or less) | `INVALID_ARGUMENT` | None. |
| A command that is not possible now | `FAILED_PRECONDITION` | The `reason` of the event (`not-paused`, `not-running`, `outside-real-time` and the others in "Reason codes" in [simulation-events.md](simulation-events.md#reason-codes)). |

`Stop` is the same as `{"command":"stop"}` on stdin.

| Topic | Behavior of `Stop` |
|---|---|
| First and second call | The first stops the participants in order. The second ends them without waiting. |
| The result | `interrupted_by` is `"control server stop"`, `end` is `"stopped"`. The exit code is 0, or 5 if a scenario was stopped before its end (1 if the run found errors). |
| The reason text | Kept only in the audit log line. |
| After the simulation has ended (also when it never started) | Rejected like time commands (`accepted: false`, `FAILED_PRECONDITION`) once the launcher has taken the end. The result does not change. A `Stop` that arrives in the moment just before is accepted and changes nothing. |
| Order of events | In the same order as time commands. |

### Authentication

The listen address decides whether authentication is required.

| Address | Authentication |
|---|---|
| Loopback (a port number only, `localhost:<port>`, `[::1]:<port>`, a numeric `127.x.y.z:<port>`, `unix:<path>`) | None, unless you add `--control-credentials`. |
| An address that other computers can reach (`0.0.0.0:<port>`, for example) | TLS and credentials are required (`--control-tls-cert`, `--control-tls-key`, `--control-credentials`). |

- Anyone on the same computer can connect to a loopback address without authentication. Depending on the file permissions, other users on the same computer can also connect to a `unix:` socket.
- On an address that other computers can reach, missing TLS or missing credentials is a usage error (exit code 4).

A credentials file has one `<role> <name> <token>` per line.

```text
# role     name     token
viewer     guest    5e07d2... (a long random string)
operator   tester   0f3c9a...
admin      lead     7b21e4...
```

| Topic | Rule |
|---|---|
| `role` | One of `viewer`, `operator` and `admin`. |
| `token` | A secret string of at least 16 characters. |
| Comments | From a word that starts with `#` to the end of the line. |
| ECUs | Do not use tokens. |
| An `agent` line from an earlier version | A read error. Remove the line, as the message says. |
| A file with no entries (empty, or comments only) | A usage error, so that the option never leaves the server open to anyone. |
| Error messages | Give only the line number and what is wrong. They do not show the words of the line, because one of them may be a token. |
| Tokens as arguments | Not possible, because the launcher's arguments appear in `arguments` of the `hello` event and in the process list. |

The roles that calls require (for each call, see [List of calls](#list-of-calls)):

| Role | Allows |
|---|---|
| `viewer` | Reading only. |
| `operator` | Controlling time, writing, and starting or stopping individual peers (`StartPeer`, `StopPeer`). |
| `admin` | Global `Stop`, and stopping the last live virtual ECU via `StopPeer` when doing so would end a time-locked run (`operator` is refused with `PERMISSION_DENIED` and trailing metadata `vehicle-sil-reason: admin-required`). |

With `--control-audit-log <file>`, the launcher appends who changed what to the file, one line per call, beginning with `[run <ID>] ` (see [The run a call is for](#the-run-a-call-is-for)). If the file can no longer be written, the run goes on and those lines are lost.

There is no authentication between the ECUs and the launcher (SIL Kit). Anyone who can join the registry can write to the ECUs. Run the simulation on a closed network.

## ECU variables

An ECU class (a class that takes `Ecu&`) declares its variables in its constructor. The ECU's Control Agent (`Ecu::agent()`, one per ECU) holds the declarations. The same code works the same way with a SIL Kit `Peer` and with a local `Simulation()` or `LocalBench`.

```cpp
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        ecu.input("engine.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0});
        ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
        ecu.every(10ms, [this](vehicle_sil::SimTime) { rpm_ = 800.0 + 50.0 * throttle_; });
    }
private:
    double throttle_ = 0.0;
    double rpm_ = 800.0;
};
```

### Declaration functions

| Function | Declares |
|---|---|
| `input(name, &value, options)` | A variable that can be written from outside. |
| `input(name, get, set, options)` | A variable that can be written from outside, for when the setter does more than store the value. |
| `input_enum(name, &value, items, options)` | An enumerated variable that can be written from outside. |
| `output(name, &value, options)` | A variable that can only be read from outside. |
| `output(name, get, options)` | A variable that can only be read from outside, whose value a getter returns. |
| `output_enum(name, get, items, options)` | An enumerated variable that can only be read from outside. |

The types are bool, integer, real and enum (`vehicle_sil::control::Value` is `std::variant<bool, std::int64_t, double>`). Values are read and written on the ECU's step thread, so the model needs no locks.

An enumerated variable takes only the values of its items, a `std::vector<vehicle_sil::control::EnumItem>`. Each `EnumItem` has a `name` (`std::string`) and a `value` (`std::int64_t`). The C++ type is an `enum` or an integer type other than `bool`.

```cpp
enum class Gear : std::int8_t { Park, Reverse, Neutral, Drive };

class Body {
public:
    explicit Body(vehicle_sil::Ecu& ecu) {
        ecu.input_enum("body.gear", &gear_, {{"park", 0}, {"reverse", 1}, {"neutral", 2}, {"drive", 3}});
        ecu.output_enum("body.lamp", [this] { return lamp_; }, {{"off", 0}, {"on", 1}, {"blink", 2}});
    }
private:
    Gear gear_ = Gear::Park;
    std::uint8_t lamp_ = 0;
};
```

| Enum rule | Details |
|---|---|
| Items | At least one. Names and values are unique, and each value fits the C++ type. Otherwise the declaration throws `std::invalid_argument`. |
| Writing | Clients write either the integer value (`PeerWrite.value`) or the item name (`PeerWrite.item`; in Python pass a `str` in `write(updates=...)` or `low.submit_write()`, in the CLI pass the name to `set`). The server resolves item names against the target incarnation's schema. An unknown item name, a value not among the items, or `item` on a non-enum variable is `invalid`; setting both `value` and `item`, or neither, fails with `INVALID_ARGUMENT`. |
| Reading | Clients read the integer value. In Python, `Variable.items` (from `peers()`) maps each name to its value, and `Values.text(name)` gives the name of the value read. |

| C++ type | Variable type (`ValueType`) | `input()` / `output()` | `input_enum()` / `output_enum()` | Notes |
|---|---|---|---|---|
| `bool` | `bool` (`Bool`) | Supported | Compile error (`static_assert`) | — |
| Signed integers (`std::int8_t` .. `std::int64_t`, `int`, etc.) | `integer` (`Integer`) / `enum` (`Enum`) | Supported (`Integer`) | Supported (`Enum`) | Stored as `std::int64_t`; writes are checked against the C++ type range and `min`/`max`. |
| Unsigned integers up to 32 bits (`std::uint8_t`, `std::uint16_t`, `std::uint32_t`) | `integer` (`Integer`) / `enum` (`Enum`) | Supported (`Integer`) | Supported (`Enum`) | Range `0`..type max; stored as `std::int64_t`. |
| 64-bit unsigned integer (`std::uint64_t`) | `integer` (`Integer`) | `input()`: **Compile error (`static_assert`)**<br>`output()` without `min`/`max`: Supported (clamped) | `input_enum()`: **Compile error (`static_assert`)**<br>`output_enum()`: **Throws `std::invalid_argument` at runtime** | Control values are carried as `std::int64_t`, which cannot hold the full `uint64_t` range; use `std::int64_t` for writable inputs or enum values. Plain `output()` (with no `min`/`max`) saturates reads above `INT64_MAX` to `INT64_MAX`; `output()` with explicit `min`/`max` or `output_enum()` fails range checks (`std::invalid_argument`). |
| Floating-point (`float`, `double`, `long double`) | `real` (`Real`) | Supported | Compile error (`static_assert`) | Stored as `double` via `static_cast<double>(v)` on read (not clamped); writes are checked (not clamped) against finite `float` or `double` range (`real_max`) and `min`/`max`. |
| `enum` types | `enum` (`Enum`) | Compile error (`static_assert`) | `input_enum()`: Supported (except 64-bit unsigned underlying type)<br>`output_enum()`: Supported (except 64-bit unsigned underlying type, throws at runtime) | Values are carried as `std::int64_t`. Plain `input()` / `output()` accept only `bool`, integral, and floating-point types. |
| Other types (`std::string`, structs, pointers) | — | Compile error (`static_assert`) | Compile error (`static_assert`) | Only `bool`, integral, floating-point, and `enum` types are supported. |

| `VariableOptions` member | Meaning |
|---|---|
| `unit` | The unit. |
| `min`, `max` | The range. |
| `step` | The value increment. |
| `description` | A description. |
| `parameter` | If true, the variable is a Parameter: it can be written only before the first simulation step. |
| `availability` | If set, the variable reports whether it is in use, and this is its first state (usually `Availability::Unknown`). See "Availability of a variable" below. |

| Declaration rule | Details |
|---|---|
| When you can declare | Only before the run, while the ECU is being set up. |
| Declaring after the start | Throws `std::logic_error`. The message names the ECU. |
| The same name twice in one ECU | Throws `std::invalid_argument`. The message names the ECU. |
| What pointers and functions refer to | Objects that the ECU owns (the class that `Simulation::add()` creates, objects added with `emplace()`). |
| Destruction order | The ECU destroys the Agent after the networks and before the objects added with `emplace()`. |

### Agent options (`set_agent_options()`)

`set_agent_options(vehicle_sil::control::AgentOptions)` configures the sampling period and the bounded queue capacities of the ECU's Control Agent. Call it only before the first `input()`, `output()` or `agent()`. Calling it afterwards throws `std::logic_error`, and an invalid value throws `std::invalid_argument` at once; the message names the ECU.

| `AgentOptions` member | Default | Constraint | Meaning |
|---|---|---|---|
| `max_pending` | `256` | `> 0` | Maximum commands in flight (submitted and not yet consumed by `drain_results()`), and capacity of the command and result queues. |
| `max_events` | `1024` | `> 0` | Capacity of the `Agent::log()` event queue. Events beyond this limit are dropped and counted in `AgentStats::events_dropped`. |
| `sample_period` | `10ms` | `>= 0` | Variables are sampled in the first step at or after `0`, `sample_period`, `2 * sample_period`, ...; `0ms` (`SimDuration::zero()`) samples every step. |

```cpp
class Engine {
public:
    explicit Engine(vehicle_sil::Ecu& ecu) {
        ecu.set_agent_options({
            .max_pending = 512,
            .max_events = 2048,
            .sample_period = 20ms,   // or 0ms to sample every step
        });
        ecu.input("engine.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0});
        ecu.output("engine.speed", &rpm_, {.unit = "rpm"});
    }
private:
    double throttle_ = 0.0;
    double rpm_ = 800.0;
};
```

When `vehicle_sil_launch` runs a scenario on `ecu_main()` ECUs whose variables the scenario reads (unless `samples: as_sent`), it passes `--sample-every-step`, which calls `ecu.sample_every_step()` to override `sample_period` to `0` while keeping the other `AgentOptions` fields.

Every ECU has an Agent, because every ECU has the input `ecu.connected`, even if it declares no variables. So even in an ECU without declared variables, the Agent's work (applying writes, and reading the values every `sample_period`) runs in each step. An `ecu_main` ECU sends one values message every `sample_period` (10 ms by default). With `Peer`, the monitoring outputs (`PeerOptions::monitor`) are added as well.

### When a write is applied

A write from outside is applied in the first ECU step at or after the given virtual time, before the application's work. In that step, J1939 reception and the timers of protocol parts run before the write is applied, so they use the new value from the next step on. Values are read after the application and the LIN processing. The timing is the same with SIL Kit and locally.

Writes are not compared with the current value. Each write is applied, even with the same value, and calls the setter each time: 2 writes in the same step call it twice, in the order of (time, `seq`). So you can implement an input such as "once per press" with a getter that always reads false and a setter that counts its calls.

A command with several writes for one ECU (one `set` of a scenario with several variables of a participant, or one `Write` call) is not all or nothing:

| When the write fails | What is applied |
|---|---|
| A check fails when the Agent receives the command (name, type, range, writability): `invalid` | None of the command's writes. |
| A setter throws in the ECU step: `rejected` | The writes before it in the command are already applied and stay applied. That write and the ones after it are not applied. |
| The simulation ends before the command finishes: `cancelled` | `applied_writes` is `0` when nothing ran before cancellation, a known prefix count when reported, or empty when unknown (for example, a mixed command whose pre-step writes already ran before cancellation). |

Each ECU's result says which writes took effect. The ECU's writes are those of the request for it, in the order you gave them, counted from 0:

| Field (gRPC `TargetResult`, Python `Target`) | Meaning |
|---|---|
| `applied_writes` | How many took effect, from the first. `applied`: all of them. `rejected`: the position of the write whose setter threw. `cancelled`: what the ECU reported (`0` if nothing ran, a known prefix count `< n`, or empty when unknown). `invalid`, `late`, `busy`: 0. |
| `failed_write` | The position of the write that `reason` is about: the one that failed the check (`invalid`) or whose setter threw (`rejected`). Empty for `cancelled` and every other status. |

Either is empty (gRPC: not set, Python: `None`) when it is not known: while the write is open, for `unknown`, and in the cases that the comments of `TargetResult` in `control.proto` list. Use these fields, not `reason`, to tell which writes took effect: `reason` is text for people. A setter cannot be undone, so the Agent does not roll the earlier writes back. If a group of values must be applied together or not at all, check them in one setter, or validate them in the ECU before using them.

| How you write | Writes the ECU receives |
|---|---|
| A scenario's `set`, the Control API's `Write`, `agent().submit()` | As many as you write. |
| A GUI widget (`client.variables.bind`) | Fewer, when writes come in quick succession (see [gui.md](gui.md)). |

If values arrive before the server has received a widget's previous write, the widget merges them into the last one.

### Availability of a variable

An ECU whose application decides at run time which of its inputs and outputs it uses (for example from a configuration it reads in its first steps) can say so for each variable. A screen can then show an unused variable greyed out. The availability is information only: writes, reads, samples and scenarios do not look at it. A write to an `Inactive` variable is checked and applied as any other.

| State (`vehicle_sil::control::Availability`) | Meaning |
|---|---|
| `Unknown` | The application has not decided yet. |
| `Active` | In use. Every variable that does not report its availability counts as `Active`. |
| `Inactive` | Not in use in the present set-up of the ECU. |

| Rule | Details |
|---|---|
| Which variables report | Those declared with `VariableOptions::availability`, which gives the first state. Which variables report is fixed with the declarations; it does not change while the simulation runs. In `--describe` (and `check --json` / `check_config()`), an `ecu_main` executable with `"describe-availability"` in `features` marks those variables with `"reports_availability": true` without writing an initial state. |
| Changing the state | `ecu.set_availability(name, state)` from a step of the ECU (`on_step()`, `every()`, `at()`, a handler). The same state again does nothing. |
| Errors | A name the ECU did not declare, a variable declared without `availability`, and the variables vehicle-sil gives every ECU (`ecu.connected`, the monitoring outputs): `std::invalid_argument`. During the set-up (before the run): `std::logic_error`; give the first state in the declaration instead. |
| Where the state goes | To the Control Server, when it changes, and again once a second of simulation time (so a server that connects later gets it too). A subscription to the Hub receives it only if it asks (`SubscriptionOptions::availability`). The gRPC service passes it on as below, and the GUI server to the screens ("ECU variables" in [gui/protocol](../gui/protocol/README.md#ecu-variables)); the standard browser GUI dims a variable that is not in use and marks it so (see "Behavior common to all widgets" in [gui-screens.md](gui-screens.md#behavior-common-to-all-widgets)). |
| An ECU built with an older vehicle-sil | Reports nothing: all its variables count as `Active`. The check notes it (`control-link-revision`). |

```cpp
ecu.input("io.relay", &relay_, {.availability = vehicle_sil::control::Availability::Unknown});
ecu.every(10ms, [this, &ecu](vehicle_sil::SimTime) {
    if (config_read_) {
        ecu.set_availability("io.relay", relay_fitted_ ? vehicle_sil::control::Availability::Active
                                                       : vehicle_sil::control::Availability::Inactive);
    }
});
```

Over gRPC, `VariableInfo.availability` in `ListPeers` and in the `PeerInfo` of `Watch` declares it: `AVAILABILITY_UNSPECIFIED` for a variable that does not report, else the state it starts with. `Watch` with `availability = true` sends a `PeerAvailability` (the `availability` kind of `Update`) for each peer that has a variable that reports. It holds the state of every variable in the order of `schema`, and `AVAILABILITY_ACTIVE` for a variable that does not report. It comes after the `PeerInfo`, with the initial updates (before `initial_done`) and then when a state changes. A new incarnation starts again from the declared states; a `PeerInfo` sent again for the same incarnation (a reconnect, a change of its SIL Kit state) does not reset them, so keep the states until another incarnation comes, and drop a `PeerAvailability` of an incarnation that is not the peer's current one. A watch keeps only the latest state of each peer, so it can skip a change in between. `peers` narrows it as for the other kinds, and a watch that does not ask never receives it. The availability is information only: `Write`, `GetValues`, `GetSnapshot` and the values of `Watch` do not change with it. The Python client does not ask for it.

### Startup confirmation catalog (`StartCatalog`, `connection_id`)

In builds advertising the `initial-control-v1` feature, `PeerInfo.connection_id` (both in `ListPeers` and in `Watch`) carries the Hub's non-zero connection identifier assigned when an agent connects (`0` for SIL-Kit-only placeholder entries where `has_agent` is `false`). Every reconnect—including a reconnect of the same incarnation—receives a new non-zero `connection_id`.

`PeerInfo` also exposes the incarnation's step-origin information in both `ListPeers` and `Watch` (and on Python `Peer.first_step` / `Peer.first_step_origin`):

- `optional sint64 first_step_ns` (`Peer.first_step: Optional[SimTime]`): the observed virtual time of the incarnation's actual first step, latched once by the Hub when `sequence == 1` arrives (including explicit presence for `0 ns`), preserved across disconnect and same-incarnation reconnect, and cleared on a new incarnation. Absent when not yet observed or for SIL-Kit-only placeholder rows (`has_agent == false`). Latching `first_step_ns` does not emit an extra `Watch` `PeerInfo` update; the latched value is carried by `ListPeers` and by subsequent existing `Watch` `PeerInfo` deliveries (such as initial snapshot, disconnect, and reconnect).
- `FirstStepOrigin first_step_origin` (`Peer.first_step_origin: Literal["unspecified", "zero", "unknown"]`): the unobserved origin policy when `first_step_ns` is absent — `FIRST_STEP_ORIGIN_ZERO` (`"zero"`) for startup peers whose unobserved first step defaults to virtual time `0`, `FIRST_STEP_ORIGIN_UNKNOWN` (`"unknown"`) for late-joining or mid-run-restarted generations whose actual first step must not be assumed to be `0` (in timelines, `peer_generations[].first_step_ms` records only observed `sequence == 1` and remains `null` when unobserved), and `FIRST_STEP_ORIGIN_UNSPECIFIED` (`"unspecified"`) for SIL-Kit-only placeholder rows or older servers. Observed `first_step_ns` always takes precedence over `first_step_origin`.

A `Watch` that sets `WatchRequest.start_catalog = true` receives the run's frozen `StartCatalog` (`Update.initial`) at most once when the runner's start window freezes the expected control agents (before initial holding or step 0). Callers with `start_catalog = false` never receive `Update.initial`. Each `StartCatalog.Row` holds either a confirmed non-zero `connection` (`reason = ""`) or `connection = 0` with one of the canonical failure reasons (`missing`, `not-confirmed`, `incompatible`, `ended`, `cancelled`, `catalog-invalid`). An empty expected set is delivered as a present `StartCatalog` with empty `rows`. Late opt-in subscribers receive the same frozen `StartCatalog` once as part of their initial delivery.

### Events from the ECU (`log()`)

`ecu.log(level, text)` (`Ecu::log(control::EventLevel, std::string_view)`) records an event stamped with the ECU's current step time. Call it from a step of the ECU (`on_step()`, `every()`, `at()`, a handler).

```cpp
ecu.every(100ms, [this, &ecu](vehicle_sil::SimTime) {
    if (rpm_ > 6000.0) {
        ecu.log(vehicle_sil::control::EventLevel::Warning, "engine speed above 6000 rpm");
    }
});
```

| `vehicle_sil::control::EventLevel` | gRPC `EventLevel` | Python `EventInfo.level` |
|---|---|---|
| `Info` | `EVENT_LEVEL_INFO` | `"info"` |
| `Warning` | `EVENT_LEVEL_WARNING` | `"warning"` |
| `Error` | `EVENT_LEVEL_ERROR` | `"error"` |

| Topic | Details |
|---|---|
| Where events go | Over the Control link to the launcher. `Watch` sends them (Python: `watch()` yields `EventInfo` with `peer`, `time`, `level` and `text`), and `--record-events` records them in the timeline (see "Virtual-time ECU events (`events[]`)" in [timeline.md](timeline.md#virtual-time-ecu-events-events)). |
| Queue | Up to `AgentOptions::max_events` events wait in the ECU; more are dropped and counted (see [Agent options](#agent-options-set_agent_options)). |
| Standard output and standard error | Have wall-clock times only, and are not events. |

### How the connection is made

| How the ECU is built | Connection to the Control Server |
|---|---|
| An `ecu_main` ECU | Connects automatically. |
| Your own `Peer` | Create an `AgentTransport` to connect (see below). |
| A local ECU (`Simulation()`, `LocalBench`) | Does not connect. Read and write it with `agent()` from the same process. |

Only ECUs that are SIL Kit participants connect to the launcher's Control Server. For your own `Peer`, create `vehicle_sil::control_silkit::AgentTransport transport(peer.agent(), peer.runtime());` after the ECU has declared its variables and before `start()`. Destroy it after `peer.stop()` and before the `Peer`.

From the same process, write with `ecu.agent().submit()` and read with `latest()`. For an ECU added with `Simulation::add<App>()`, get its Agent with `sim.ecu(name).agent()` (example: `examples/vehicle`).

## List of calls

The gRPC calls, the matching methods of the Python client (`Control`; `sim.` marks synchronous time methods on `Control.sim`, `low.` marks low-level acceptance/query/passive-wait methods on `Control.low`), CLI commands, and the role each call requires:

| gRPC | What it does | Python | CLI | Role |
|---|---|---|---|---|
| `Ping` | Returns the server version (`server_version`), the vehicle-sil release the server was built from (`vehicle_sil`), the non-empty ID of its run (`run`), and capability tokens (`features`, including `"bound-write-v1"` and, when individual peer control is active, `"peer-control-v1"`). | `ping()` (returns `server_version`), `current_run()` (returns `run`) | None | `viewer` |
| `ListPeers` | Reads the list of peers and their variables. | `peers()`, `peer()` | `peers`, `show` | `viewer` |
| `GetValues` | Reads the latest values of one peer. | `values()` | `show` | `viewer` |
| `GetSnapshot` | Reads the time and values together. | `snapshot()` | `snapshot` | `viewer` |
| `Watch` | Subscribes to values, events, operations and more. | `watch()` | `watch` | `viewer` |
| `GetTime` | Reads the time state. | `sim.time()` | `time` | `viewer` |
| `WaitPaused` | Waits until the simulation is paused (passive wait; used internally by `sim.step()`, `sim.run_until()`, `sim.pause()`). | `low.wait_paused()` | `pause --wait`, `step`, `run-until` | `viewer` |
| `GetOperation` | Reads the current state of a write. | `low.operation()` | `operation` | `viewer` |
| `WaitOperation` | Waits for queued/final result of a write. | `low.wait()` (and `write()`) | `set` (`--wait`) | `viewer` |
| `GetCanSummary` | Reads live CAN ring-buffer retention and per-network drop statistics (`retention.available=false` when `--record-can` is off). | `can_summary()` | `can --summary` (`timeline can --summary` offline) | `viewer` |
| `QueryCanFrames` | Queries filtered, `frame_seq`-cursor-paged raw CAN wire frames from the live ring buffer (items always ascending `seq`; `limit` max 2000, `scan_limit_chunks` max 256). | `query_can_frames()` | `can` (`timeline can` offline) | `viewer` |
| `GetCanBuckets` | Aggregates matching live CAN frames into equal-width time buckets (`bucket_count` max 500, `scan_limit_chunks` max 256). | `can_buckets()` | `can --buckets` (`timeline can --buckets` offline) | `viewer` |
| `GetCanLatest` | Aggregates per-`(network, extended, id)` latest CAN frames across the live ring buffer (first-seen order; `max_keys` `1..65536`, default `4096`). | `can_latest()` | `can --latest` (`vehicle_sil_launch can-log latest` offline) | `viewer` |
| `QueryCanJ1939Messages` | Queries reconstructed 1-message = 1-row J1939 messages (single-frame, BAM, RTS/CTS) by original payload PGN with composite `(at_ns, first_seq)` cursor paging (`limit` max 2000, `scan_limit_chunks` max 256). | `query_can_j1939_messages()` | `j1939` (`timeline j1939` offline) | `viewer` |
| `GetCanJ1939MessageDetail` | Reads the full reconstructed J1939 payload (1–1785 bytes when `complete`) and chronological constituent raw frames for canonical 1-based `first_seq` (with `evicted` / `partial_frames_evicted` reporting). | `get_can_j1939_message_detail()` | `j1939 --detail` (`timeline j1939 --detail` offline) | `viewer` |
| `Write` | Writes variables. | `write()` (normal verified write), `low.submit_write()` (submit only), `low.submit_write_receipt()` (submit with immediate per-target intake receipt) | `set` | `operator` |
| `WriteBound` | Target-bound write using the same `WriteRequest`/`WriteReply` messages as `Write`, enforcing `WriteRequest.targets` (`peer`, `connection_id`, `incarnation`; advertised by `PingReply.features` containing `"bound-write-v1"`, failing with `UNIMPLEMENTED` on older servers). | `write()`, `low.submit_write()`, `low.submit_write_receipt()` | `set` | `operator` |
| `ForgetPeer` | Removes a disconnected peer. | `forget_peer()` | `forget` | `operator` |
| `PreparePeer` | Checks the selected definition with --describe and returns per-port choices and a single-use selection_id. StartPeer.local_definition must include that ID and all assignments. | — | — | GUI operator (local-peer-prepare-v1) |
| `StartPeer` | Starts a defined standby or previously stopped peer mid-run with optional one-shot `initial_inputs` (advertised by `PingReply.features` containing `"peer-control-v1"`). | `start_peer()` | None | `operator` |
| `StopPeer` | Stops one active peer bound by `WriteTarget` (`peer`, `connection_id`, optional `incarnation`) and returns once stopped (`forced` reports forced termination). | `stop_peer()`, `PeerHandle.stop()` | None | `operator` (`admin` if stopping the last live virtual ECU would end a time-locked run) |
| `Pause` | Pauses immediately or schedules a pause at `at` (does not resume if already paused after start). | `sim.pause()` (immediate + real stop), `low.pause(at=...)` (acceptance / reservation) | `pause` (`--at-ms`, `--wait`) | `operator` |
| `Resume` | Resumes (and clears any planned `pause_target`). | `sim.resume()` | `resume` | `operator` |
| `Step` | Advances by the given time and stops (only while actually paused or in the initial hold, with no future `pause_target > now`). | `sim.step()` (advances + verifies real stop) | `step` | `operator` |
| `RunUntil` | Advances to the given time and stops (whether currently paused or running). | `sim.run_until()` (advances + verifies real stop) | `run-until` | `operator` |
| `SetSpeed` | Changes the speed. | `sim.set_speed()` | `speed` | `operator` |
| `Stop` | Stops the simulation. | `sim.stop()` | `stop` | `admin` |

### Adding a local diagnostic on virtual CAN

Use a Run-bound Ping as the designated GUI Operator. Require both local-peer-prepare-v1
and local-peer-start-v1. Select a permitted peer file and confirm its canonical path and
SHA-256 before PreparePeer. Preparation runs live description but reserves no bus or
participant. Choose a bus for every port, even when there is only one choice. StartPeer
takes the returned selection ID, explicit assignments, peer name, path and digest in
its local definition. Leave the registered peer field empty. A new preparation for
the same origin replaces the previous selection.

After acceptance, select the saved origin in the same Run for each restart. The original
file can change or disappear. Executable identity, working directory, port choices and
occupancy are checked again. If the start response is lost, never automatically retry.
The designated Operator can reconcile a previously submitted version using Ping's
accepted_local_definitions receipts (see control.proto). A receipt identifies a saved
definition, not a live connection. Stop only the currently observed incarnation and
connection ID.

Notes for `StartPeer` and `StopPeer` (see [Starting and replacing SIL ECUs mid-run](simulation-connect.md#starting-and-replacing-sil-ecus-mid-run) for the full external-CAN scope):

- **External transmission and no automatic retry**: Prepare external buses for safe transmission before calling `StartPeer`. Once the operation begins, the ECU may transmit frames externally before `StartPeer` reports completion, and a failed or timed-out `StartPeer` cannot undo frames already sent. `StartPeer` is never retried automatically; inspect the target Run, the ECU name, generation, and state, the cleanup result (reuse is refused on `peer-start-reap-unconfirmed`), and external bus reception or behavior.
- **Wait/standby slots and post-join behavior**: Wait/standby slots control start timing only. Once joined, abnormal exit or failure of any SIL ECU (including a diagnostic ECU over SIL Kit) stops the entire Run; long or heavy initialization after joining synchronization delays existing ECUs and communication on other buses, so finish heavy initialization before connecting and choose initial startup when needed.
- **Real-time locked runs and wiring responsibility**: Stopping the last live virtual ECU via `StopPeer` in a real-time locked run closes intake for individual peer operations and dynamic scenarios and ends the run (requires `admin`; `operator` is refused with `admin-required`), while pure-SIL runs keep 0-ECU pause and rejoin. The validity of special wiring, shared physical buses, and bus-to-bus forwarding is your responsibility; different channel numbers or the absence of config warnings do not guarantee the absence of loops.

## Python

With the prebuilt tools archive (`vehicle-sil-tools-*`, for example in a project made from the template), the client package and its generated gRPC stubs are already in `<tools>/python`. Nothing needs to be installed or generated: set `PYTHONPATH` and run your script with uv (for what each argument does, see "Step 7: Read and write variables from Python" in [howto/first-ecu.md](howto/first-ecu.md#step-7-read-and-write-variables-from-python)).

```sh
T=tools/vehicle-sil-tools-<version>-linux-x86_64     # the tools directory
PYTHONPATH=$T/python uv run --no-project --no-build --python '>=3.11,<3.15' \
    --with-requirements $T/python/requirements-control.txt python script.py
PYTHONPATH=$T/python python -S script.py              # Launch and Serve only: no packages needed
```

From a repository checkout, install the packages and generate the stubs instead:

```sh
uv sync                                         # installs vehicle-sil-control (editable), grpcio, grpcio-tools, protobuf into .venv
source .venv/bin/activate                       # or put uv run in front of each command
python -m vehicle_sil_control.generate          # generates the stubs in python/vehicle_sil_control/_generated
```

If the repository checkout is read-only, generate the stubs into a writable directory with `uv run python -m vehicle_sil_control.generate --out <dir>` (set `UV_PROJECT_ENVIRONMENT=<venv-dir>` as well if `.venv` is not already built) and point `VEHICLE_SIL_CONTROL_STUBS` at it (`export VEHICLE_SIL_CONTROL_STUBS=<dir>`).

| Topic | Details |
|---|---|
| Python version | 3.11 or later. |
| Versions and dependencies | `python/pyproject.toml` (`dependencies = []`, `python -S` safe; shares pure Events v4 protocol constants and NDJSON command builders `protocol.py` and lazy gRPC helpers `grpc_helpers.py` with `gui/server`), `pyproject.toml` at the repository root (`uv sync`, or `uv sync --only-group control` for Control API packages only) and `uv.lock` (see "Python (uv)" in [build.md](build.md#python-uv)). In the prebuilt tools, `<tools>/python/requirements-control.txt` pins the packages that `Control` needs. |
| Standard library only vs native `.canlog` vs gRPC | `SimTime`, `ms`, `ns`, `s`, `check_config`, `CheckResult`, `Launch`, `Serve`, `RunHandle`, `LaunchError`, `ServeError`, `control_address`, `decode_j1939_id`, `vehicle_sil_control.can_log.can_log_path_for` (`from vehicle_sil_control.can_log import can_log_path_for`, not re-exported at package root), `vehicle_sil_control.can_log.assess_can_log_scope_loss`, `dbc_to_codec_json`, JSON-only / legacy inline `Timeline` & `diff_timelines`, `vehicle_sil_control.can_export` import, and `--help` use only the standard library (`python -S` safe, zero gRPC, zero native library). Binary `.canlog` and runtime codec operations (`CanLogReader`, `diff_can_logs()`, `export_can_log()`, `iter_can_frames()`, `CanCodecRegistry`, `Timeline` on timelines declaring `can_log`, and `timeline can` / `timeline j1939` / `timeline export` on `.canlog`, plus `--codec` with `.dbc`/`.json`) also require no gRPC (`python -S` safe) and lazily load `vehicle_sil_can_log_c` via `ctypes` (checking `VEHICLE_SIL_CAN_LOG_LIB`, bundled `_native/`, `build/can-log-c/`, and `build/*/libs/can_log/` — from a source checkout, build it standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`); `.yaml`/`.yml` codec files (`yaml_to_codec_json` / `--codec *.yaml`) import PyYAML lazily (optional `[yaml]` extra in `python/pyproject.toml`, pinned in `requirements-control.txt` of the prebuilt tools; the bare offline `python -S` path stays stdlib-only). `Control`, `Control.for_current_run()`, `launch.control()`, `run.control()`, `PeerHandle`, `StopPeerResult`, `WriteReceipt`, `WriteError`, `Sample`, `StepUntilResult`, and live gRPC CLI commands (`can`, `j1939`, `peers`, `snapshot`, etc.) import `grpcio`, `protobuf`, and generated stubs lazily on use (`generate --out DIR` writes elsewhere; set `VEHICLE_SIL_CONTROL_STUBS=DIR` to load them). |
| Outside `.venv` or without `uv sync` | Set `export PYTHONPATH=$PWD/python` before running `python -m vehicle_sil_control.generate` or your scripts, and install `pip install grpcio grpcio-tools protobuf`. |
| Without uv (MSYS2 UCRT64) | Set `export PYTHONPATH=$PWD/python` and install with `pacman -S mingw-w64-ucrt-x86_64-python-grpcio mingw-w64-ucrt-x86_64-python-grpcio-tools`. |

Choose between `Launch` and `Serve`:

| Helper | Launcher mode | Choose when |
|---|---|---|
| `Launch` | `vehicle_sil_launch serve --once` | You need one simulation run, or you use `VEHICLE_SIL_TRACE`, a fixed `registry_uri`, or `manual` participants (only allowed with `--once`). |
| `Serve` / `RunHandle` | `vehicle_sil_launch serve` (or `once=True`) | You run several simulations sequentially on one configuration file without restarting the launcher, want `prepare()` / `status()` ahead of runs, or need per-run `RunHandle` (`run.id`, `run.control()`, settled `status`, `launcher_ends`). |

### Start the launcher (`Launch`)

`Launch` starts the launcher as a 1-run child process. Internally it delegates to `Serve(..., once=True, control=True)` and `RunHandle`, running `vehicle_sil_launch serve --once --control <address>` (the Control Server is enabled by default with `address="0"`; unlike `Serve`, `Launch` takes no `control=` keyword), sending the initial `{"command":"run", ...}` on standard input, and reading the Events v4 (`vehicle_sil_events: 4`) stream on a separate thread. It uses only the standard library and needs no gRPC.

```python
from vehicle_sil_control import Launch, ms

with Launch("build/linux-gcc-release/tools/launch/vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
    with launch.control() as c:          # prepared, bound to launch.id, and already holding at 0 ms
        ...
    launch.stop()                        # stops the run and verifies reaping (leaving with also stops it if running)
    print(launch.wait()["result"])       # the same result as run --json
```

In `Launch(launcher, config, *, address="0", credentials=None, tls_cert=None, tls_key=None, audit_log=None, log_dir=None, timeout_ms=None, describe_timeout_ms=None, participant_start_timeout_ms=None, participant_stop_timeout_ms=None, events_stall_ms=None, request=None, intent=None, variant=None, params=None, scenario=None, case=None, disable=(), enable=(), manual=(), connect=None, time_policy=None, speed=None, start_paused=None, strict=None, stop_at=None, stop_at_ms=None, late_tolerance_ms=None, after_scenario=None, allow_scenarios=None, samples=None, record=(), record_after_fail_ms=None, record_events=None, record_can=None, can_max_bytes=None, timeline=None, peer=None, initial_inputs=None, arguments=(), cwd=None, stderr=None, keep_logs=True)`, all options after `config` are keyword-only. The host-configuration keyword arguments match `Serve(...)`, and the per-run keyword arguments match `Serve.start(...)`: pass at most one of `request`, `intent`, or inline per-run keyword arguments (`variant`, `params`, `scenario`, `case`, `disable`, `enable`, `manual`, `connect`, `time_policy`, `speed`, `start_paused`, `strict`, `stop_at`, `stop_at_ms`, `late_tolerance_ms`, `after_scenario`, `allow_scenarios`, `samples`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`), with optional `timeline`, `peer`, and `initial_inputs`. Passing `peer` starts an initial single-peer pure-SIL run via `serve`'s `run` command without manual Run ID entry (`launch.control()` binds to `launch.id` automatically; remains standard-library-only and `python -S` safe until `launch.control()` is called). Optional `initial_inputs` requires `peer` and maps single-line UTF-8 variable names (`<= 256` bytes, at most `4096` entries) to `bool`, signed 64-bit `int`, or finite `float` values applied before step 0; existing `request` / `intent` / inline keyword mutual exclusion and server-side combination restrictions (such as refusing static scenarios, `disable`/`enable`/`manual`, external connections, or faults) continue to apply. `samples` accepts `"every_step"` or a non-empty sequence of non-empty participant names (deduplicated preserving first-seen order; see [Free-run every-step sampling (`samples`)](simulation-run.md#free-run-every-step-sampling-samples)). The per-run time arguments `stop_at` (keyword alias of `stop_at_ms`; passing both raises `ValueError`), `stop_at_ms`, `late_tolerance_ms`, and `record_after_fail_ms` accept either integer milliseconds (`int`) or a whole-millisecond `SimTime` (such as `ms(500)` or `s(1)`); sub-millisecond `SimTime` values (such as `ns(500)`) and out-of-range values raise `ValueError`, while `bool`/`float` raise `TypeError`. Host wall-clock timeout arguments (`timeout_ms`, `describe_timeout_ms`, `participant_start_timeout_ms`, `participant_stop_timeout_ms`, `events_stall_ms`) take integer milliseconds (`int`) and reject `SimTime` with `TypeError`. `arguments` is restricted to host CLI flags of `serve --once`; passing per-run CLI flags such as `--speed`, `--stop-at-ms`, `--scenario`, `--param`, or `--request` in `arguments` raises `ValueError`.

| Member | Details |
|---|---|
| `id` | The opaque run ID assigned by the launcher (symmetric with `RunHandle.id`). |
| `address` | The address of the Control Server. It waits for the `control_server` event, then returns. |
| `control(*, timeout=None, **options)` | Returns a prepared `Control` bound to `launch.id` (delegates to `RunHandle.control(timeout=timeout, **options)`). Passing `run=...` raises `TypeError`. |
| `timeline()` | Loads and verifies the `Timeline` attributed to this run (delegates to `RunHandle.timeline()`, verifying both settled run output success and single-open `result["timeline_content"]` `bytes`/`sha256` match against the pinned child working directory; raises `ServeError`, a subclass of `LaunchError`, or `TimelineError`). Use a fresh output path/directory per run. |
| `pid`, `participant_pids` | The launcher child PID (`int`), and a `dict[str, int]` mapping each started participant name to its PID from Events v4 `participant`/`started` events seen so far. |
| `events` | The list of the events read so far, as dicts (`bad_lines` holds malformed stdout lines; `stderr_text` holds stderr when `stderr=subprocess.PIPE`). |
| `result` | The result. |
| `wait_for_event(event, timeout=60.0, after=None, **keys)` | Waits for the first event whose keys have the given values. |
| `send(command, *, timeout=30.0)` | Sends one command line to stdin within a single wall-clock `timeout` budget. |
| `run_scenario(*, scenario=None, yaml=None, case=None, params=None, cli_params=None, files_beside=None, wait=False, id=None, timeout=30.0)` | Runs a dynamic scenario on a `Launch(..., allow_scenarios=True, ...)` session (delegating to `RunHandle.run_scenario(...)`). Call `launch.wait_for_event("state", phase="running")` after starting the run before calling `run_scenario()`. With `start_paused=True`, the run holds before step 0 in `phase="waiting"`: resume via `c.sim.resume()` (from `launch.control()`) or `launch.send({"command": "resume"})` **before** `launch.wait_for_event("state", phase="running")` so the wait does not hang and the dynamic scenario can advance (`step()` leaves step-0 hold but keeps the simulation paused). |
| `wait_scenario(scenario_id=None, timeout=60.0)` | Waits for a dynamic `scenario_result` event on this run (delegating to `RunHandle.wait_scenario(...)`). |
| `request_stop(force=None, *, id=None, timeout=30.0)` | Requests stopping the run without waiting for its final `result` or child exit (delegating to `RunHandle.request_stop(...)`). |
| `stop(force=None, *, id=None, timeout=120.0)` | Requests stop, waits for the run `result`, verifies owned-participant reaping and single-run launcher exit (`returncode`), and returns the `result` dict within one shared `timeout` budget. Leaving `with` also stops and verifies reaping. |
| `wait(timeout=120.0)` | Waits for the run `result`, verifies owned-participant reaping and single-run launcher exit (`returncode`), and returns the `result` dict. On timeout, closes stdin so the launcher can cooperatively stop and reap owned participants within a finite cleanup budget before escalating to forced kill, still raises `LaunchError` (never converting a timeout to success), and attaches unconfirmed-reaping diagnostics via `add_note()` if reaping cannot be confirmed. |
| `close(timeout=60.0)` | Stops the run if still active, verifies owned-participant reaping and single-run launcher exit (`returncode`), joins I/O threads, and closes pipes (`__exit__` calls this; if an exception is already in flight and reaping is unconfirmed, diagnostics are attached via `add_note()`). |
| `returncode` | The exit code of the launcher. |

If the launcher ends without printing a result, or the run ends before the awaited event arrives, `LaunchError` is raised. Its message includes the result, error findings with their `detail` (such as `--describe` stderr, capped to 500 characters), and—on abnormal exit without a result—the command, exit code, and captured stderr tail.

If you start the launcher yourself, `control_address(lines)` returns `address` of the first `control_server` event in the event lines (strings or dicts). To validate a configuration or scenario and inspect described variables before starting a run, call `check_config(launcher, config, *, variant=None, scenario=None, case=None, params=None, disable=None, enable=None, manual=None, strict=None, file_only=False, timeout=30.0, cwd=None)` (standard library only; delegates strictly to `vehicle_sil_launch check --json`). It returns `CheckResult(ok, result, findings, participants, networks, scenario, raw)` with `.variables(participant=None, writable=None, include_builtin=False)`.

### Run sequentially in one launcher (`Serve`, `RunHandle`)

`Serve` runs `vehicle_sil_launch serve <file>` (or `serve --once <file>` when `once=True`) as a child process speaking Events v4 (`vehicle_sil_events: 4`) for sequential runs on one configuration file (see "[Running sequentially in one launcher (`vehicle_sil_launch serve`)](simulation-run.md#running-sequentially-in-one-launcher-vehicle_sil_launch-serve)" and "[Resident launcher (`serve`)](simulation-events.md#resident-launcher-serve)"). Like `Launch`, `Serve` and `RunHandle` use only the standard library; gRPC is imported only when you call `run.control()`. See [examples/launch_control/serve_runs.py](../examples/launch_control/serve_runs.py) for a complete runnable script.

Unlike `Launch`, each `runner.start(...)` returns a `RunHandle` with its own run ID (`run.id`) and starts a fresh run at virtual time 0 with no state carried over from earlier runs. `run.control()` connects a `Control` already bound to `run.id`. Restrictions of multi-run `serve` apply (`VEHICLE_SIL_TRACE`, fixed `registry_uri`, and `manual` participants are refused unless `once=True`; see "[Restrictions of `serve`](simulation-run.md#restrictions-of-serve)").

```python
from vehicle_sil_control import Serve

with Serve("build/linux-gcc-release/tools/launch/vehicle_sil_launch", "simulation.yaml", control=True) as runner:
    prep = runner.prepare()
    with runner.start(start_paused=True, stop_at_ms=500) as run:
        with run.control() as c:   # bound to run.id and already holding at 0 ms
            c.sim.resume()
        print(run.wait()["result"])
    with runner.start(scenario="scenarios/smoke.yaml") as run2:
        print(run2.wait()["result"])
```

Each run has a Control Server of its own. With the default `address="0"`, each run's server listens on a free port picked for that run (`run.address`), so a `Control` of an earlier run reaches no server: its calls raise `ControlError` with `code` `UNAVAILABLE`. Only when `Serve` is given a fixed `address` does such a `Control` reach the next run's server, which refuses it with the `reason` `run-changed` (see [The run a call is for](#the-run-a-call-is-for)). Either way, get a new `Control` from each run with `run.control()`.

In `Serve(launcher, config, *, once=False, control=False, address="0", credentials=None, tls_cert=None, tls_key=None, audit_log=None, log_dir=None, timeout_ms=None, describe_timeout_ms=None, participant_start_timeout_ms=None, participant_stop_timeout_ms=None, events_stall_ms=None, arguments=(), cwd=None, env=None, stdout=subprocess.PIPE, stderr=None, keep_logs=True, on_event=None, start_new_session=False, wait_ready=True, startup_timeout=30.0)`, `address`, `credentials`, `tls_cert`, `tls_key` and `audit_log` require `control=True`.

| `Serve` member | Details |
|---|---|
| `hello`, `instance`, `latest_status` | The initial `hello` event, its `launcher` instance ID, and the latest `ExecutionStatus` dict (updated from `status`, `prepare`, and `result` events; `None` before the first status). |
| `pid`, `returncode`, `stderr_text` | The child PID, exit code (`None` while running), and captured stderr tail (capped at 64 KiB) when `stderr=subprocess.PIPE`. |
| `prepare(*, variant=None, disable=(), enable=(), manual=(), id=None, timeout=30.0)` | Sends `prepare` and returns a `ServeReply` (`dict` subclass) holding the `prepare` reply (`accepted`, `status`, `metadata`, `findings`) plus normalized status properties (`.execution_status`, `.launcher_state`, `.prepared`, `.active_run_id`). |
| `status(timeout=30.0, *, id=None)` | Sends `status` and returns a `ServeReply` (`dict` subclass) holding the `status` event plus the same normalized status properties (`.execution_status`, `.launcher_state`, `.prepared`, `.active_run_id`). Module-level `execution_status(reply_or_event)` extracts the same normalized `ExecutionStatus` dict from any `prepare`, `status`, or `result` event. |
| `start(*, request=None, intent=None, ..., timeline=None, peer=None, initial_inputs=None, id=None, timeout=60.0)` | Starts one run and returns a `RunHandle`. Pass at most one of `request`, `intent`, or per-run keyword arguments (`variant`, `params`, `scenario`, `case`, `disable`, `enable`, `manual`, `connect`, `time_policy`, `speed`, `start_paused`, `strict`, `stop_at`, `stop_at_ms`, `late_tolerance_ms`, `after_scenario`, `allow_scenarios`, `samples`, `record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`). Optional `peer` starts an initial single-peer pure-SIL run via `serve`'s `run` command (bound automatically to `run.id`; stdlib-only / `python -S` safe until `run.control()`) and optional `initial_inputs` (requires `peer`; maps single-line UTF-8 keys `<= 256` bytes, at most `4096` entries, to `bool`, signed 64-bit `int`, or finite `float`) applies initial writes before step 0; server-side combination restrictions (such as refusing static scenarios, `disable`/`enable`/`manual`, external connections, or faults) still apply. `stop_at` (alias of `stop_at_ms`), `stop_at_ms`, `late_tolerance_ms`, and `record_after_fail_ms` accept integer milliseconds or whole-millisecond `SimTime`. An oversized inline intent automatically falls back to a temporary request file and cleans it up. |
| `wait(timeout=60.0)` | Waits for the launcher child process to exit, verifies child exit, I/O thread joins, and any unreported owned-participant reaping failures, and returns its exit code (unlike `RunHandle.wait()`, which waits for one Run's `result`). On timeout with an active run, gives cooperative stdin EOF a finite cleanup budget before escalating to forced kill. |
| `close_input()`, `close(timeout=60.0)` | `close_input()` stops admitting new sends and closes stdin (EOF shutdown) without blocking on a stuck writer; `close()` closes admissions, wakes waiters, ends stdin safely without deadlocking on `BufferedWriter`, waits for graceful exit then escalates to forced kill within a finite budget, verifies child exit, reader/writer thread joins, and any unreported owned-participant reaping failures (without retaining completed `RunHandle` instances), and removes remaining temporary request files. |

| `RunHandle` member | Details |
|---|---|
| `id` | The opaque run ID assigned by the launcher. |
| `address` | Where this run's Control Server listens (waits for this run's `control_server` event). |
| `start_event`, `result_event`, `events`, `participant_pids`, `result`, `status`, `launcher_ends` | The `run_start` event, the `result` event once finished, events for this run, a `dict[str, int]` of participant name to PID from `participant`/`started` events of this run, the `result` dict and embedded settled `status` (`ExecutionStatus`), and whether the launcher ends with this run. |
| `wait_for_event(event, timeout=60.0, after=None, **keys)` | Waits for the first matching event of this run. |
| `control(*, timeout=None, **options)` | Connects and prepares a `Control` bound to `run.id` within one monotonic `timeout` budget (default `60.0` s; see [Startup preparation (`run.control()`)](#connect-read-and-write-control) below). Passing `run=...` raises `TypeError`. |
| `timeline()` | Loads and verifies the `Timeline` attributed to this run. Requires a settled `result` event for this run (never opens on child EOF or requested path alone; attribution facts are captured immutably before `on_event` runs, so later mutations to public result/event dicts cannot alter verification), successful recording (no `timeline-write` or timeline setup failure; a failed scenario whose recording succeeded still loads), non-empty `result["timeline"]` matching requested `timeline=` resolved against the child working directory pinned at `Serve(...)` startup (unaffected by later parent `os.chdir()`), and valid `result["timeline_content"]` (`bytes` and lowercase hex `sha256`). Opens the regular file once from a single OS descriptor, verifies exact byte length and SHA-256 without re-opening by path, and parses those exact bytes strictly; lazy `.canlog` reads also require `can_log.bytes` and `can_log.sha256` (while non-CAN JSON queries need no native library). Raises `ServeError` with `reason` (`"run-not-finished"`, `"no-result"`, `"timeline-write"`, `"no-timeline"`, `"timeline-path-mismatch"`, `"unverified-timeline"`, `"timeline-missing"`, `"timeline-read"`, or `"record-replaced"`) or `TimelineError`. Use a fresh output path/directory per run because byte-identical re-emitted content cannot distinguish the physical creator. |
| `send(command, *, timeout=30.0)` | Sends a stdin command targeted at this run (`"run": run.id`) within a single wall-clock `timeout` budget. |
| `run_scenario(*, scenario=None, yaml=None, case=None, params=None, cli_params=None, files_beside=None, wait=False, id=None, timeout=30.0)` | Runs a dynamic scenario on a run started with `allow_scenarios=True`. Call `run.wait_for_event("state", phase="running")` after starting the run before calling `run_scenario()` (with `start_paused=True`, the run holds before step 0 in `phase="waiting"`: resume via `c.sim.resume()` from `run.control()` or `run.send({"command": "resume"})` **before** `run.wait_for_event("state", phase="running")` so the wait does not hang and the dynamic scenario can advance; `step()` leaves step-0 hold but keeps the simulation paused). Pass exactly one of `scenario` (path) or `yaml` (inline YAML string; strings that would exceed the 64 KiB stdin line limit spill automatically to a temporary file with `files_beside` defaulting to the config directory and are deleted afterward). Raises `ServeError` (with `reason` such as `"scenarios-not-allowed"`, `"scenario-busy"`, `"scenario-check-failed"`, `"not-set-up"`, and structured C++ findings in `ServeError.findings` when present, e.g. on `--strict` refusal) if refused; returns the `scenario_start` event (including `findings`) when `wait=False`, or awaits and returns a shallow copy of the `scenario_result` event with `"findings"` copied from the correlated `scenario_start` event (without mutating `run.events`) within the remaining `timeout` when `wait=True`. |
| `wait_scenario(scenario_id=None, timeout=60.0)` | Returns a shallow copy of an already buffered `scenario_result` event or waits for the next matching one (`scenario_id` if given, otherwise the next unconsumed one in order), attaching `"findings"` from the correlated `scenario_start` event (`[]` if absent, without mutating `run.events`). Raises `ServeError` if the run ends first or the timeout expires. |
| `request_stop(force=None, *, id=None, timeout=30.0)` | Requests stopping this run (`False` graceful, `True` forced, `None` default graceful) and returns the accepted `command` event (or `None` if the run already settled). Does not send when the result is already known, deduplicates concurrent/repeat requests without stacking (explicit escalation from accepted `force=False` to `force=True` is allowed), and raises `ServeError` on refusal or unknown outcome (`reason` `"send-timeout-unknown"`, `"reply-timeout-unknown"`, or `"stop-unknown"`). |
| `stop(force=None, *, id=None, timeout=120.0)` | Combines `request_stop()` and `wait()` in one shared `timeout` budget and returns the verified `result` dict. Concurrent `stop()`/`wait()` calls share an in-flight stop or terminal result without stacking. |
| `wait(timeout=120.0)` | Waits for this run's Events v4 `result` event, verifies owned-participant reaping evidence (captured immutably at `result` receipt; distinguishes intentional 0 owned participants and `manual` ECUs from missing/truncated reports or `reap_unconfirmed: true`, while returning confirmed `result == "failed"` runs normally), and returns its inner `result` dict. Never kills on timeout alone and never terminates the resident `Serve`. |

`Serve` keeps no history of completed runs and does not accumulate a stream-wide `events` list. Once a run's `result` event arrives, `Serve` drops its reference to that `RunHandle`, so the run's events and result are freed as soon as you release the handle (`keep_logs=False` omits `"log"` events from `RunHandle.events`). To observe every event across the whole stream (including `"log"` events even when `keep_logs=False`), pass `on_event=callback`. `on_event` runs sequentially on the reader thread outside `Serve`'s lock and before `Serve` updates its state and wakes waiting callers (so `Serve()`, `prepare()`, `start()`, `run.wait()`, and `close()` return only after the corresponding event has been delivered). Each call receives a shallow copy (`dict`) of the event; treat nested values as read-only and do not call `close()`, `wait()`, or blocking methods/properties that wait for events (`prepare()`, `status()`, `start()`, `run.wait()`, `run.wait_for_event()`, or reading `hello`, `instance`, `run.address`, or `run.control()` before those events are processed) inside the callback—doing so raises `ServeError`. Exceptions raised by `on_event` are passed to `sys.excepthook` without stopping the reader thread.

Leaving `with runner.start(...)` stops only that run (`force=False`) and verifies its `result` and owned-participant reaping (keeping `Serve` alive for the next run unless `once=True` or `launcher_ends` is true); closing `Control` alone never stops a run. If an exception is already in flight when leaving `with runner.start(...)`, `with Launch(...)`, or `with Serve(...)` and cleanup/reaping cannot be confirmed, diagnostics are attached via `add_note()` so the original exception propagates; otherwise `ServeError` (`reason="reap-unconfirmed"`) is raised. If a run ends with `launcher_ends: true` (for example exit code 6 when contaminated, or a single run with `once=True`), `Serve` cannot start further runs; leaving `with Serve(...)` closes the resident launcher. Command IDs on `Serve` are strictly monotonic and non-reusable; when a command is refused, times out (`reason` `"timeout"`, `"send-timeout-unsent"`, `"send-timeout-unknown"`, `"reply-timeout-unknown"`, `"stream-poisoned"`, or `"stop-unknown"` with `.command_id` and `.unsent`), or the launcher fails to start or exits unexpectedly (including `VEHICLE_SIL_TRACE` without `once=True`, reported with `reason="trace-enabled"`), `ServeError` (a subclass of `LaunchError`) is raised with `reason` when available; its message includes finding `detail` (such as `--describe` stderr) and, on abnormal process exit, the command, exit code, and captured stderr tail.

When reusing one surviving Run after a dynamic scenario ends and exclusive control is released, already-issued writes may still arrive late and any earlier scenario `FAIL` remains on the Run even if a follow-up scenario passes. For independent cases, start a new Run instead (only after confirming cleanup—no `reap_unconfirmed`—`launcher_ends is False`, `active_run_id is None`, `launcher_allowed["run"]["ok"] is True`, and clean idle `launcher_state in ("ready", "unprepared")`, where `"ready"` follows `prepare()` on a hot-eligible config and `"unprepared"` applies without `prepare()`; reject `"cold_only"`, `"contaminated"`, `"running"`, `"ending"`, `"preparing"`, and `"ended"`). In batch loops, never swallow `ServeError` (such as `reason="reap-unconfirmed"`) or an unconfirmed cleanup state as an ordinary case failure and start the next case—abort the batch immediately, and verify `runner.returncode == 0` after leaving `with Serve(...)` (and `launch.returncode == 0` after leaving `with Launch(...)`) before declaring overall pass. See the runnable examples in [examples/launch_control/continuous_cases.py](../examples/launch_control/continuous_cases.py) (`python -S` safe, zero gRPC), [examples/launch_control/rerun_and_compare.py](../examples/launch_control/rerun_and_compare.py) (`python -S` safe, zero gRPC), and [examples/launch_control/parallel_and_control.py](../examples/launch_control/parallel_and_control.py) (requires `--control` + gRPC stubs).

### Connect, read and write (`Control`)

To connect from another computer to a launcher that uses TLS and tokens, pass `token` and `root_certificates` (or `tls=True` to use the system's root certificates without `root_certificates`; see [Authentication](#authentication) above). For how to make the certificates and what the messages mean when a connection fails, see [howto/multi-pc.md](howto/multi-pc.md).

```python
from vehicle_sil_control import Control, ms

with Control("ctrl-pc:8510", token=token, root_certificates=open("server.crt", "rb").read()) as c:
    print([p.participant for p in c.peers()])
    c.low.wait_paused()                               # passive wait if another owner paused the run
    op = c.write(updates={"Engine": {"engine.throttle": 50.0}, "Body": {"cabin.lamp": 2}}, until=ms(500))
    print(op.target("Engine").applied_at)             # first applicable step after the paused time
    print(c.values("Engine").values["engine.speed"])
    for update in c.watch(peers=["Body"]):            # Peer, Values, EventInfo, Operation
        print(update)
        break
```

Virtual simulation times and durations are represented by the immutable type `SimTime` (not a subclass of `int`, storing integer nanoseconds `.ns` with `.ms` and `.s` properties). Construct them with `ms()`, `s()`, `ns()`, or `SimTime.from_ms()` / `from_s()` / `from_ns()`. Every simulation-time argument in `Control`, `Control.sim`, and `Control.low` (`c.write(updates=..., step=..., until=...)`, `c.sim.step`, `c.sim.run_until`, `c.low.submit_write(..., at=...)`, `c.low.pause(at=...)`, `c.sample(..., at=...)`, `c.step_until`) requires a `SimTime` and rejects bare `int`/`float` with `TypeError` (and arithmetic/comparisons between `SimTime` and bare numbers likewise raise `TypeError`). On `Launch` and `Serve.start`, the per-run timing options `stop_at`, `stop_at_ms`, `late_tolerance_ms`, and `record_after_fail_ms` accept either integer milliseconds (`int`) or whole-millisecond `SimTime` values (sub-millisecond remainders raise `ValueError`; `stop_at` and `stop_at_ms` are mutually exclusive), whereas host wall-clock timeout arguments (`timeout_ms`, `describe_timeout_ms`, `participant_start_timeout_ms`, `participant_stop_timeout_ms`, `events_stall_ms`) take integer milliseconds (`int`) and reject `SimTime` (as well as `bool`/`float`) with `TypeError`. Returned time fields (`TimeState.now`, `TimeState.pause_target`, `Values.time`, `Target.applied_at`, `EventInfo.time`) are `SimTime` (or `None` when unset); because `bool(ms(0))` is `False`, always check optional timestamps with `is not None` rather than truthiness (for example `target.applied_at is not None`). `TimeState` also exposes read-only `.ns`, `.ms`, and `.s` properties delegating to `self.now` (so `snap.time.ms` and `snap.time.now.ms` are equivalent). Pass `late="apply_next"` to `c.low.submit_write(data, at=..., late="apply_next")` to apply in the next step if `at` has already passed (default `"reject"`). Pass `timeout=<seconds>` to `c.watch(..., timeout=5.0)` to bound a watch stream in wall-clock seconds (`None` waits indefinitely; expiry raises `ControlError` with code `DEADLINE_EXCEEDED`).

When a run is started with `record_can=True` (`--record-can`), `Control` exposes six Viewer-role read-only methods against the live C++ `CanRingLog` returning the same dictionary shapes as offline `CanLogReader` / `Timeline`:
- `c.can_summary(*, timeout=None)`: returns `retention` (`available`, `recording`, `closed`, `clean_close`, `max_bytes`, `retained_bytes`, `chunk_count`, `total_frames`, `retained_frames`, `dropped_frames`, `untimed_dropped`, `oldest_seq`, `latest_seq`, `oldest_at_ns`, `latest_at_ns`, `oldest_ms`, `latest_ms`) and per-network `networks` drop statistics (`retention.available` is `False` when `record_can` is off).
- `c.query_can_frames(*, network=None, networks=None, can_id=None, can_ids=None, can_id_prefix=None, extended=None, rtr=None, fd=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, from_ns=None, to_ns=None, from_ms=None, to_ms=None, direction="forward", after_seq=None, before_seq=None, limit=500, scan_limit_chunks=None, timeout=None)`: returns filtered raw wire frames in ascending `seq` order along with `retention`, `networks`, `has_more`, `scan_limited`, `cursor_seq`, `scanned_chunks`, `skipped_chunks`, `total_chunks_in_range`, and `requested_evicted`. `can_id_prefix` and `pgn_prefix` (CLI `--id-prefix` / `--pgn-prefix`) apply the shared 3-rule hex prefix matching (exact numeric, zero-padded display prefix, or unpadded hex prefix). Server caps: `limit` `<= 2000`, `scan_limit_chunks` `<= 256`.
- `c.can_buckets(*, ..., bucket_count=120, scan_limit_chunks=None, after_seq=None, exact=False, timeout=None)`: aggregates matching CAN frame counts into equal-width time buckets (`bucket_count` `1..500`, `scan_limit_chunks` `<= 256`).
- `c.can_latest(*, max_keys=4096, timeout=None)`: aggregates per-`(network, extended, id)` latest CAN frames across the retained ring in first-seen order (`max_keys` `1..65536`), returning `retention`, `entries` (`{latest, prev_data, prev_dlc, count, last_interval_ms, last_at_ms}`), and `overflow` (frames skipped from untracked IDs once `max_keys` is reached while tracked IDs continue updating).
- `c.query_can_j1939_messages(*, network=None, networks=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, transport=None, transports=None, status=None, statuses=None, from_ns=None, to_ns=None, from_ms=None, to_ms=None, direction="forward", after_at_ns=None, after_seq=None, before_at_ns=None, before_seq=None, limit=500, scan_limit_chunks=None, timeout=None)`: queries reconstructed 1-message = 1-row J1939 messages (single-frame, BAM, RTS/CTS) filtered by original payload PGN in ascending `(at_ns, first_seq)` order (`from_ns`/`to_ns` and `from_ms`/`to_ms` match when either `at_ns` or RTS/CTS `ack_at_ns` falls within the window). Server caps: `limit` `<= 2000`, `scan_limit_chunks` `<= 256`.
- `c.get_can_j1939_message_detail(first_seq, *, timeout=None)`: returns full reconstructed payload (1–1785 bytes when `status == "complete"`, `""` otherwise), transfer status / `abort_reason`, chronological constituent raw `frames[]`, and ring eviction flags (`found`, `evicted`, `partial_frames_evicted`) for canonical 1-based `first_seq`.

Normal writes, synchronous time control (`c.sim`), and low-level control (`c.low`) separate verified end-to-end operations from raw RPC submission, scheduling, and passive waiting:

| Method | Return | Contract |
|---|---|---|
| `c.write(*, updates, step=None, until=None, targets=None, timeout=None)` | `Operation` | Normal verified write. Verifies that every target is `applied` (and, when advancing from pause/hold, that the simulation actually stopped at the requested target). While paused after execution starts, composite writes (`step`/`until`) plan and verify known-period (`step > 0`) virtual-time targets on `first_step + k * step` when `first_step` is observed (including `0 ms`), or on `k * step` when unobserved with `first_step_origin == "zero"`; unobserved targets with `first_step_origin` `"unknown"` or `"unspecified"` are rejected before sending with `WriteError` (`stage="preflight"`, `outcome="not-sent"`, `reason="first-step-unknown"`), and unreachable targets with `reason="unreachable-step"` (zero writes and zero time advance for the whole batch). Initial hold (`holding=True`, applied at `0 ms`), free-running `write()`, `low.submit_write*()`, and explicit `low.wait()` keep their existing contracts. Raises `WriteError` on failure. |
| `c.sample(peer, *, at, timeout=None)` | `Sample` | Strict observation of one peer at the current real settled pause `at` (`GetSnapshot` with `settle=True`, `stable_stop=True`, no stepping or rounding; `time_epoch: int`). |
| `c.step_until(predicate, *, peers, step, max_duration, collect=False, timeout=None)` | `StepUntilResult` | Steps a paused simulation under sole time control until `predicate(snapshot)` returns built-in `True` or no controller-grid step fits in `max_duration` (`settle=True`, `stable_stop=True`, explicit non-empty `peers`). |
| `c.wait_until(peer, predicate, *, after=None, timeout=None)` | `Sample` | Polls `peer`'s latest sample (`settle=False`, `stable_stop=False`, zero time commands) until `predicate(values)` returns built-in `True` (`time_epoch=None`). Pass a previous `Sample` as `after` for a strictly newer observation. |
| `c.sim.step(duration, *, timeout=None)` | `TimeState` | Advances by positive `duration` from paused/initial hold (refused if a future `pause_target > now` is scheduled) and verifies the real stop (`time_epoch == start_epoch + 1`, exact target, no residual reservation). |
| `c.sim.run_until(at, *, timeout=None)` | `TimeState` | Advances to absolute `at` (or stays paused at `at`) and verifies the real stop. |
| `c.sim.pause(*, timeout=None)` | `TimeState` | Requests an immediate pause and waits until actually paused (without guessing a target time; leaves initial hold at `0 ms` if not started yet). |
| `c.low.submit_write(data, *, at=None, late="reject", timeout=None)` | `int` | Submits a single `Write` and returns `seq` without waiting for ECU receipt or advancing time (`late` defaults to `"reject"`). Raises `WriteError` if submission fails. |
| `c.low.submit_write_receipt(data, *, at=None, late="reject", targets=None, timeout=None)` | `WriteReceipt` | Submits one `Write` and returns `WriteReceipt(seq, accepted_at, operation)` so callers can inspect per-target post-intake status separately from later completion via `low.wait(seq, until="done")`: `sent`/`queued` (in progress), `invalid`/`busy` (immediate intake rejection, including peers already disconnected before intake -> `invalid`), `disconnected` (uncertain `done=False` after `queued` — wait on the same `seq` without re-sending), or already `applied` by reply time (`accepted_at` is `SimTime(0)` when present as `0` and `None` when omitted). Never auto-resends on unknown response. |
| `c.peer_handle(peer, *, timeout=None)` | `PeerHandle` | Returns a run- and generation-bound `PeerHandle(run, peer, connection_id, incarnation)` for a currently connected peer without manual Run ID input (`0` `ListPeers` once bound). |
| `c.start_peer(peer, *, initial_inputs=None, timeout=None)` | `PeerHandle` | Sends one `StartPeer` RPC (never auto-retrying) to start a standby or previously stopped peer mid-run and binds its returned generation atomically (`0` extra `ListPeers`). |
| `c.stop_peer(target, *, timeout=None)` / `handle.stop(*, timeout=None)` | `StopPeerResult` | Stops the exact `(run, peer, connection_id, incarnation)` generation identified by `PeerHandle` (`target` must be a `PeerHandle`, never a bare string). Never auto-retries. |
| `handle.write(values, *, step=None, until=None, timeout=None)` | `Operation` | Delegates to `Control.write(updates={handle.peer: values}, ..., targets={handle.peer: handle})`, pinned to `handle`'s exact generation. |
| `handle.submit_write(values, *, at=None, late="reject", timeout=None)` | `int` | Delegates to `Control.low.submit_write({handle.peer: values}, ..., targets={handle.peer: handle})`, pinned to `handle`'s exact generation. |
| `c.low.wait(seq, *, until="done", timeout=None)` | `Operation` | Waits for `WaitOperation`: `until="queued"` returns once no target is still `sent` (including rejections); `until="done"` waits for every target to reach a terminal status (not necessarily `applied`). |
| `c.low.operation(seq, *, timeout=None)` | `Operation` | Queries the current state of `seq` on the bound run (in-progress states are normal). |
| `c.low.pause(*, at=None, timeout=None)` | `TimeState` | Submits `Pause` (optionally reserving `pause_target = at`) and returns the acceptance `TimeState` without waiting for arrival (does not resume when already paused after start). |
| `c.low.wait_paused(*, timeout=None)` | `TimeState` | Passive wait (`WaitPaused` once, zero mutating RPCs) for observing a stop initiated externally (such as GUI or stdin). Returns immediately if already paused or in initial hold; does not correlate with a specific command. |

How `c.write(*, updates, step=None, until=None, timeout=None)` handles each start state (under one monotonic `timeout` budget, default `30.0` s):

- **Initial pre-start hold (`--start-paused`, `holding=True`, `now=0`) with `step=` or `until=`**: omits `at` with `late="apply_next"` (verifies application at `0 ms`; `until=ms(0)` runs step 0 and pauses at `0 ms`).
- **Paused after start at `P` (including post-step-0 `0 ms`) with `step=` or `until=`**: sends `at = P + ns(1)` with `late="reject"`, so every target applies in its first cycle strictly after `P` (`P < applied_at <= target`; post-start `until=ms(0)` is rejected before sending). Steady-state path uses 6 RPCs (`GetTime` -> `Write` -> `WaitOperation(queued)` -> `Step`/`RunUntil` -> `WaitPaused` -> `WaitOperation(done)`) with zero `ListPeers` on a prepared `Control`. If any target fails `queued` verification, no advance is sent.
- **Free-running with both `step` and `until` omitted**: calls `GetTime` first to confirm active free-running (if paused, in initial hold, ended, or time is unavailable, fails with `WriteError(stage="preflight", outcome="not-sent")`, 0 `Write` RPCs, and no time change), then sends `Write(at=None, late="apply_next")` and waits `WaitOperation(done)` (steady-state 3 RPCs).
- **Mismatched mode**: omitting both `step` and `until` while paused/holding, or passing `step`/`until` while free-running, fails in `preflight` (`outcome="not-sent"`) without sending `Write` or changing time.
- **Immediate intake receipt (`c.low.submit_write_receipt(...)`)**: accepts the same `targets=` bindings as `low.submit_write(...)` and returns `WriteReceipt(seq, accepted_at, operation)` (`accepted_at=SimTime(0)` when `accepted_at_ns` is present as `0`, `None` when omitted; negative `accepted_at_ns` or malformed `operation` raises `WriteError(stage="submit", outcome="unknown", reason="inconsistent-operation")` without auto-resending). A peer already disconnected before intake settles immediately as `invalid`, whereas a link drop after `queued` reports uncertain `disconnected` (`done=False`; wait on the same `seq` without re-sending); a target may also already be `applied` by the time the reply is returned. `WriteReceipt` is lazily exported from `vehicle_sil_control`, keeping offline `python -S` imports gRPC-free.

Individual peer handle rules:

- `c.start_peer(peer, *, initial_inputs=None, timeout=None)` requires `"peer-control-v1"` in `PingReply.features` and validates `initial_inputs` with the same rules as `Launch` / `Serve.start` (`bool`, signed 64-bit `int`, or finite `float`, `<= 4096` entries, single-line UTF-8 keys `<= 256` bytes). It never auto-retries on timeout or unknown failure; when `start_peer()` raises `ControlError`, check the target run, the peer name, generation, and state, cleanup status, and external bus reception or behavior (already-sent external frames cannot be undone).
- `start_peer()` updates per-peer generation binding with zero extra RPCs and without holding locks across RPCs: if a concurrent reader on the same `Control` first-binds the newly started `(connection_id, incarnation)` while `start_peer()` is in flight, `start_peer()` claims that binding in place without downgrading schema or rolling back a concurrent disconnect; replies that do not advance past the pre-RPC generation, duplicate `StartPeer` replies for a generation already claimed by `start_peer()`, stale replies behind a newer bound/pending generation, and conflicting incarnations are rejected with `invalid-peer` without rolling back newer state (note: without a wire request-correlation token, if an unbound peer is externally started and first-bound locally while a faulty server illegally echoes that same `(connection_id, incarnation)` to `start_peer()`, the client cannot distinguish that wire violation from a concurrent local first-observation).
- `c.peer_handle(peer, *, timeout=None)` obtains a `PeerHandle` for an already-running peer without entering a Run ID manually (raising `NOT_FOUND` if absent, or `FAILED_PRECONDITION` with `reason="peer-disconnected"` if disconnected or without an agent).
- `c.stop_peer(target, *, timeout=None)` and `handle.stop(*, timeout=None)` act strictly on the exact `(run, peer, connection_id, incarnation)` generation: bare peer name strings are rejected with `TypeError`, handles from another Run are refused before sending with `run-changed`, and handles from an earlier generation after a same-name restart are refused by the server without affecting the restarted peer. Neither ever auto-retries.
- `handle.write(...)` and `handle.submit_write(...)` reuse `Control.write(..., targets=...)` and `Control.low.submit_write(..., targets=...)` pinned to `handle`'s `(run, peer, connection_id, incarnation)`, so stale handles after a same-name restart or from another Run are rejected without affecting a newer generation.
- `PeerHandle` and `StopPeerResult` are lazily exported from `vehicle_sil_control` (loaded only when accessed), so offline `python -S` imports of `vehicle_sil_control`, `Launch`, and `Serve` stay gRPC-free.

When you need an explicit target timestamp or want to inspect receipt separately, compose `c.low.*` and `c.sim.*`:

```python
# Low-level: submit with an explicit timestamp, verify every target queued before advancing, then wait done.
seq = c.low.submit_write({"Engine": {"engine.throttle": 50.0}, "Body": {"cabin.lamp": 2}}, at=ms(100))
receipt = c.low.wait(seq, until="queued")
receipt.raise_for_status(allow_queued=True)
c.sim.run_until(ms(500))
result = c.low.wait(seq, until="done")
result.raise_for_status()
```

- `Operation.target(peer)` raises `KeyError(peer)` if absent; `Operation.ok`, `Operation.failed_targets(allow_queued=False)`, and `Operation.raise_for_status(allow_queued=False)` inspect and enforce outcomes and never treat empty `targets` (or `done=False` when `allow_queued=False`) as success.
- Do **not** call `c.low.wait_paused()` after `c.sim.step()`, `c.sim.run_until()`, or `c.sim.pause()` — those methods already verify their own real stop. Reserve `c.low.wait_paused()` strictly for passively waiting on an externally initiated stop, and `c.low.pause(at=T)` for setting a reservation without waiting for arrival.

`c.low.wait(seq, until="done", timeout=30.0)` waits up to `timeout` wall-clock seconds for the operation `seq` (gRPC `WaitOperation`) and returns it:

| `until` | Returns when | While the simulation is paused |
|---|---|---|
| `"done"` (the default) | Every target has a final status (`applied`, `late`, `rejected`, `cancelled`, `invalid`, `busy`, `unknown`). | Blocks for a write that a target has queued: the target decides it in a step, so only advancing time ends the wait. |
| `"queued"` | No target is still `sent`: each has received the write (`queued`) or has another status. | Returns: receiving a write needs no step. |

If `timeout` passes first, `c.low.wait()` raises `ControlError` with `code` `DEADLINE_EXCEEDED`. So while paused in low-level code, wait with `until="queued"`, verify all targets accepted it, advance time, then wait for `"done"`.

Reading values (`c.values()`, `c.snapshot()`, `c.watch()`) returns `Values` objects whose `.values` dict maps variable names to their Python values (`bool`, `int`, `float`). Call `vals.text(name)` to resolve an enum variable's integer value to its declared item name (returns `None` if `name` is absent, not an enum, or its integer has no matching item). Pass `builtin=False` to `c.values(peer, builtin=False)` or `c.snapshot(peers=(), builtin=False)` to filter to application-declared variables only (`not v.builtin`). Note that `builtin=False` is an application-declared variables filter (it also drops deterministic built-in variables such as `ecu.connected`, `peer.steps`, and `j1939.*`); when comparing runs for determinism, keep `builtin=True` and exclude only the two wall-clock monitoring variables (`peer.speed` and `peer.app_time_max_us`).

| What happened | How it shows in Python |
|---|---|
| A normal `c.write(...)` fails (preflight, refusal, ECU rejection, partial apply, stop mismatch, timeout) | Raises `WriteError` (subclass of `ControlError`) with structured `stage`, `outcome`, `seq`, `operation`, `failed`, `code`, `reason` (see [Errors](#errors)). |
| Any other RPC fails | Raises `ControlError` (see [Errors](#errors)). |
| Low-level `c.low.wait()` / `c.low.operation()` observes an ECU rejection | Returns `Operation` with per-target failure status (`invalid`, `late`, `rejected`, etc.); call `op.raise_for_status()` to raise `WriteError`. |

Every `Control` pins itself to one run on its single initial `Ping` on the same channel (see [The run a call is for](#the-run-a-call-is-for)): if `run=<ID>` is passed, `Ping` verifies `PingReply.run == <ID>` (failing with `reason="run-changed"` on mismatch); if `run=None`, `Control` pins the non-empty `PingReply.run` returned by the server (rejecting empty `PingReply.run` from older/non-conforming servers before any mutation). Once pinned, every subsequent RPC (including `low` mutations) sends `vehicle-sil-run: <ID>`, and if the address later belongs to another run, every call except `ping()` and `current_run()` fails with `ControlError` (`reason="run-changed"`) without re-selecting the new run. Make a new `Control` for the new run.

```python
from vehicle_sil_control import Control

with Control.for_current_run("127.0.0.1:8510", token=token) as c:   # pins the current run via one Ping on the same channel
    print(c.run)                                                     # its non-empty ID
    c.sim.stop()                                                     # stops that run, never a later one
```

| Member | Details |
|---|---|
| `Control(address, ..., run=<ID>)` | Connects lazily on first call with one `Ping` on the same channel. When `run=<ID>` is set, verifies `PingReply.run == <ID>`; when `run=None` (default), pins the server's non-empty `PingReply.run`. All subsequent calls attach `vehicle-sil-run`. |
| `Control.for_current_run(address, ...)` | Eagerly connects and pins `PingReply.run` via one `Ping` on the same channel so `c.run` is available immediately. Takes the arguments of `Control()` except `run`. Rejects an empty `PingReply.run` with `ControlError` (`FAILED_PRECONDITION`). |
| `run` | The pinned run ID (`str`), or `None` only on a lazy `Control(address)` before its first RPC. |
| `prepared_peers` | Immutable `Mapping[str, Peer]` captured during `run.control()` startup preparation (empty mapping for direct `Control(...)`). |
| `current_run()` | The ID of the run the server currently belongs to (`PingReply.run`, always non-empty on a current `ControlServer`). Never rejected for the run: compare it with `run` to see whether the `Control` still reaches its run. |

`run.control(*, timeout=None, **options)` (and `launch.control(...)`) returns a prepared `Control` bound to `run.id` using one shared monotonic `timeout` budget (default `60.0` s) across waiting for the `control_server` event, `Ping`, a single short-lived `Watch`, definition freezing, and final readiness commit:

- `Ping` verifies protocol version `"vehicle-sil control v1"`, matching release version, and explicit `run` match (`reason="run-changed"` if mismatched).
- The short-lived `Watch` sets `start_catalog=True`, `simulation=True`, and `time=True` (with `values=False`, `events=False`, `operations=False`). It waits for `initial_done` and an effective `StartCatalog` match (`connection_id` and complete peer definitions), regardless of arrival order; it does not wait for initial values or unlisted optional ECUs.
- Initial-hold enforcement uses the authoritative `start_paused` boolean published by the launcher on `run_start` (missing or non-boolean values are rejected with `ServeError(..., reason="unknown-start-paused")` rather than defaulted). When `start_paused` is `True`, the first `run.control()` on that run also verifies actual `holding` at `t=0` (`holding=True`, `paused=True`, `running=False`, `ended=False`, `now == SimTime(0)`) and fails (`reason="initial-hold-released"`) if already released. Subsequent `run.control()` calls on the same run reuse `StartCatalog` without re-waiting for initial `holding`.
- The shared monotonic deadline is re-checked after definition freezing and immediately before committing readiness, so post-`Watch` expiration raises `ControlError` (`DEADLINE_EXCEEDED`) without marking initial preparation complete (while preserving an earlier successful preparation). The short-lived `Watch` is cancelled on all paths, and the newly created channel is closed before raising on failure or timeout.
- Validated expected peers captured during preparation are exposed as immutable `Control.prepared_peers`.

Use the `vehicle_sil_control` of the same vehicle-sil release as the launcher. Direct `Control(address, ...)` connects lazily on its first call or watch, performing one `Ping` on the same channel to check protocol version `"vehicle-sil control v1"`, the server's release, and the non-empty run ID (verifying equality if `run=` was given, or pinning `PingReply.run` if omitted). Another release is refused with `ControlError` (`code` `FAILED_PRECONDITION`): `the control server is vehicle-sil <X>; this vehicle_sil_control is <Y>: use the vehicle_sil_control of the same release as the launcher`. A `Ping` that fails (the server is not there yet) is tried again at the next call.

### Rules for writes

| Topic | Rule |
|---|---|
| Writing after a pause (normal API) | Use `c.write(updates=..., step=...)` or `until=...`: after start it automatically submits `at = P + ns(1)` with `late="reject"` so every target applies in its first step strictly after `P`. |
| Writing after a pause (low-level API) | With `c.low.submit_write(data, at=...)`, set `at` later than the paused time (`c.sim.time().now`), for example `paused + ns(1)`. |
| Resending | Neither `c.write()` nor `c.low.submit_write()` resends automatically. |
| Multiple writes in the same ECU step | Applied in `(at, seq)` order. For equal `at`, server receipt order (`seq`) decides which value remains. |

- At the time at which the simulation is stopped, some peers have already run their step. A low-level write for that time, or without `at`, can therefore be `late`, or the step that applies it can vary from run to run.
- A peer decides whether a write is late in its next step, when it takes the write: if it has already run a step at or after `at`, the write is `late` with the default `late="reject"`, or applied in that next step with `late="apply_next"`. A write with an `at` at or before the paused time can be such a write, and its result comes only after time advances.
- The exception is when the launcher's `--start-paused` holds the simulation before the first step (see [Write before the start](#write-before-the-start---start-paused) above), where `c.write(...)` omits `at` with `late="apply_next"` and verifies application at `0 ms`.
- Because writes within the same step execute in `(at, seq)` order, a pre-existing reservation at a later timestamp in the same step runs *after* a normal `c.write()` at `P + ns(1)` (for example, at `P = 100 ms` with a 10 ms ECU, a pre-queued `c.low.submit_write(..., at=ms(109))` writing `20` and a normal `c.write(..., step=ms(10))` writing `80` at `100_000_001 ns` both apply at `110 ms` in setter order `80 -> 20`, leaving `20`). Returning normally from `c.write()` confirms that its input was applied, not that no later-timestamp reservation overwrote it in the same step.
- If the connection drops before the response arrives, the write may still have been accepted. Sending the same write again makes a separate operation; inspect the known `seq` with `c.low.operation(seq)` instead of retrying blindly.

### Read the time state

| Goal | Use |
|---|---|
| Advance or pause yourself and wait for the real stop | `c.sim.step(duration)`, `c.sim.run_until(at)`, `c.sim.pause()`. Each returns the settled paused `TimeState` (do not follow with `c.low.wait_paused()`). |
| Passively observe a stop initiated externally (GUI / stdin) | `c.low.wait_paused()`. Issues one `WaitPaused` (zero mutating RPCs) and returns immediately if already paused or in initial hold. |
| Schedule a pause target without waiting for arrival | `c.low.pause(at=T)`. Returns the acceptance `TimeState`; does not resume when already paused after start. |
| Read the time and the values of several peers as of the same instant | `c.snapshot(peers=())` (see [Read time and values together](#read-time-and-values-together-snapshot) below). |
| Subscribe to the time state | `watch(time=True)`. It gives the latest state about every 100 ms, so a short pause may not appear. |

- If you call `c.sim.time()` and `c.values()` separately, the simulation may advance between them. Nothing is guaranteed about how the two relate.
- `c.sim.step()`, `c.sim.run_until()`, and `c.sim.pause()` return the settled paused `TimeState` after verifying the real stop (including `time_epoch` increment and no residual `pause_target` on advances). Ending a dynamic scenario does not advance `time_epoch`, so an advance crossing dynamic scenario completion still verifies `time_epoch == start_epoch + 1` unless another time command, a new dynamic scenario start, or a static handover intervened (check scenario outcome separately by `scenario_id`; `time_epoch` does not guarantee scenario liveness). In contrast, `c.low.pause(at=T)` returns the immediate acceptance `TimeState`, where `paused` may still be false while running or `pause_target` records the scheduled stop.
- Calling `c.low.pause(at=T)` while already paused after start updates `pause_target` without resuming; while a future `pause_target > now` is scheduled, relative `c.sim.step()` (and paused `c.write(..., step=...)`) is refused with `future-pause` without side effects (clear it with `c.sim.pause()` or advance explicitly with `c.sim.run_until(T)`). Calling `c.sim.resume()` clears any planned `pause_target` ("last call wins"). Use `c.sim.run_until(T)` to advance to `T` and pause whether currently paused or running.
- **Time rounding and past-target rules:** Both relative (`Step`) and absolute (`RunUntil`, `Pause(at)`) targets first round up to integer milliseconds (`ceil_ms`), then round up to the controller's `time_step` grid. For `RunUntil(T)`, the past-target check runs *after* integer-ms ceil and *before* controller-grid rounding:
  - While paused at `P`: a `T` before `P` after integer-ms ceil is rejected with `INVALID_ARGUMENT` (`out-of-range`, naming the current time; for example, at `P = 100 ms`, `99 ms` is rejected as past, whereas `99 ms + 1 ns` rounds up to `100 ms` and is accepted as current). `T == P` is not an error: the simulation stays paused at `P` and `c.sim.run_until(P)` returns that `TimeState`. A future `T > P` rounds up to the controller grid and stops at the rounded target.
  - In the initial pre-start hold before step 0: `RunUntil(0)` (`c.sim.run_until(ms(0))` or `c.write(..., until=ms(0))`) releases the hold, runs step 0, and pauses at `0 ms` (whereas a post-start `c.write(..., until=ms(0))` is rejected).
  - While running: `T <= now` is not an error (time may pass `T` before the request arrives); the simulation pauses at the next controller step (`>= max(P, T, accepted_now)`, up to one controller step ahead of `accepted_now` if not already paused on receipt).
- When `TimeState.running` is false, `ended` is true if the simulation has ended, and false if it has not started yet.

### Peers and variable information (`peers()`, `watch()`)

`peers()` and `watch()` return the same peers with the same contents.

| Peer field | Meaning |
|---|---|
| `has_agent` | Whether an Agent has ever connected (false by default). |
| `simulation_state` | The SIL Kit state. |
| `virtual_time` | Whether the Agent runs on the simulation's time, as the Agent's hello says. False means a real-time peer, or no Agent. |
| `step` | Fixed virtual-time step size (`PeerInfo.step_ns`; `None` if real-time, no Agent, or unspecified). |
| `sample_period` | Variable sampling period (`PeerInfo.sample_period_ns`; `SimTime(0)` for every step, `None` if no Agent). |
| `connection_id` | Hub's non-zero connection ID assigned on agent connect (`0` for SIL-Kit-only placeholder entries where `has_agent` is `false`). |

| Variable field (each element of `schema`) | Meaning |
|---|---|
| `builtin` | Whether vehicle-sil added the variable (true) or the application declared it (false). |
| `source` | For a variable to which the variable map of the configuration file (`participants[].variables`) applies, its name in the executable. Empty if no mapping applies. |
| `availability` | Declared initial availability state (`"unknown"`, `"active"`, or `"inactive"`) if the variable reports availability, or `None` if undeclared (always `"active"` when connected). |

- The server decides `builtin` by the name: true if the name starts with `ecu.`, `peer.`, `j1939.`, `can.`, `lin.` or `eth.`. If the application declares a variable whose name starts with `j1939.`, that variable is true as well.

With `PeerOptions::monitor` (enabled by default), each SIL Kit `Peer` adds the read-only monitoring variables below at runtime (`builtin: true`). They are available via the Control API and the browser GUI, not in `--describe` or scenarios:

| Variable | Type / Unit | Meaning |
|---|---|---|
| `peer.steps` | int | Steps run by the peer. |
| `peer.speed` | float (`s/s`) | Simulation seconds per wall-clock second since the previous sample (`0` at the first sample; includes paused time). |
| `peer.app_time_max_us` | float (`us`) | Longest application and LIN stage of a step since the previous sample (excludes J1939 handling and applying commands). |
| `j1939.<net>.bus_state` | enum | CAN controller error state (`unknown`, `error_active`, `error_passive`, `bus_off`). |
| `j1939.<net>.<counter>` | int | Network statistics counters: `frames_received`, `frames_sent`, `send_failures`, `send_queue_full`, `receive_overflows`, `held_dropped`, `address_violations`, `transport_aborts_sent`, `transport_aborts_received`, `transport_timeouts`, `transport_rejected`, `transport_bam_dropped`, `transport_bam_replaced`. |
| `j1939.<net>.node<i>.address` | int | Current address of J1939 node `i`. |
| `j1939.<net>.node<i>.address_state` | enum | Address claim state (`fixed`, `not_started`, `claiming`, `claimed`, `cannot_claim`). |

`<net>` uses the mapped simulation network name if `--map-network` is set (see "Peer monitoring" in [internals/control.md](internals/control.md#peer-monitoring) for details).

For a peer with a variable map, these are after mapping:

| Topic | Peer with a variable map |
|---|---|
| Names, types, ranges, units, read values and written values in `schema` | All after mapping. |
| `builtin` | Decided by the mapped name. |
| Reason text when a write is rejected | Uses the mapped name. |
| Text when the ECU side rejects a write | Has the form `engine.speed (the executable's rpm_x10): ...`, with the value as the executable has it. |
| A mapping that did not match a variable of the executable | Writes to the names of that mapping (the common name and the name in the executable) are rejected as `invalid`, and the reason says why the mapping did not match. The value can still be read under the executable's name. |

### Simulation state (`watch(simulation=True)`)

A subscription to the simulation state returns `SimulationState`.

| `SimulationState` field | Meaning |
|---|---|
| `participants` | The SIL Kit state of each required participant. |
| `failed_participant`, `failure_reason` | The participant that failed, and the reason. |
| `ended` | Whether the simulation has ended. |
| `error` | Why the server could not read the state. The state keeps its previous value. |

- If a client is slow and the server cannot keep all intermediate states, the number of dropped states goes into `Update.dropped` of gRPC. Python's `watch()` does not return this number. Failures and the end remain in later states, so dropping never loses them (but see "When the run aborts" below).
- While the server cannot read the state, `peers()` also reports it with a `ControlWarning` on every call, including the second and later calls from the same place. Your warning filters decide whether the warning is shown, raised or ignored; the library does not change the filters.

| Topic | Details |
|---|---|
| When to start the watch | Before the events you want to see, for example right after connecting and before you resume. A watch first sends the current state, then each change; it does not replay earlier states. |
| Delay | The server reads the state about every 50 ms of wall-clock time, and a watch sends a change in its next round (at most about 100 ms later). A state can therefore show late, and a state that lasts shorter can be missed. |
| When the run aborts | The launcher ends the participants and closes the server soon after (see [When the run ends](#when-the-run-ends)), so the stream can end before a state with the failure reaches it. |
| Why the run ended | Read it from the result: `Launch.wait()` or `RunHandle.wait()` (`findings`, for example `participant-failed`; see "Run findings (`code`)" in [simulation-run.md](simulation-run.md#run-findings-code)). |

### Read time and values together (`snapshot()`)

The time of a peer's values (`Snapshot.time_ns`, `Values.time` of the Python client) is the start of the ECU step at whose end they were read, as in [the scenario's "Values that conditions see"](scenario.md#values-that-conditions-see).

```python
c.sim.step(ms(100))
snap = c.snapshot()                       # all peers; c.snapshot(["Engine", "Body"]) to narrow it down
if snap.consistent:                       # the values are those of the paused time snap.time.now
    print(snap.time.now, snap.values["Engine"].values["engine.speed"])
```

`snapshot(peers=(), builtin=True, *, settle=False, timeout=None)` (gRPC `GetSnapshot`) returns `Snapshot(time, values, consistent, settled, peers, run)`: the pinned run ID (`Snapshot.run`), the time state (the same `TimeState` as `sim.time()`, including `time_step`, `holding`, and `time_epoch`), the latest live values of each sampled peer (`Snapshot.values`, the same `Values` as `values()`, including `Values.text()` for enum names), per-peer liveness and availability metadata (`Snapshot.peers`, mapping each peer to `PeerSnapshot(peer, incarnation, connected, virtual_time, values, settled, availability, connection_id)`), and `consistent` / `settled`, which the server reads in one go. Pass `builtin=False` to include only application-declared variables (`not v.builtin`) in `Values.values` and `PeerSnapshot.availability`; for determinism comparisons across runs, keep `builtin=True` and exclude only the two wall-clock variables (`peer.speed` and `peer.app_time_max_us`). The server reads the time state first, then the values of all peers at the same instant.

Definition binding, validation, and deadlines:

- **Bound definitions (zero steady-state `ListPeers`):** `Control` binds each peer's immutable definition `(peer, incarnation, connection_id, schema)` once per run—inheriting `prepared_peers` from `run.control()` with `0` `ListPeers` calls on first and subsequent reads. The first observation of an unresolved optional ECU validates and binds full `PeerInfo` via `ListPeers` *before* `GetSnapshot` (`0` `ListPeers` on 2nd+ reads). Each `GetSnapshot` attempt validates against the definitions bound *before* sending that request; if it encounters newly joined unbound agent peer(s), it discards the pre-fetched reply, reuses definitions already bound by concurrent readers (or binds missing targets via `ListPeers`), and issues a fresh `GetSnapshot` within the same deadline. Any detected unsolicited forward generation drift (`incarnation` mismatch, advancing `connection_id`, or `schema` mismatch outside an explicit `start_peer()` call on this `Control`) persistently invalidates that peer on the `Control` so subsequent and concurrent reads of it fail closed with `ControlError` (`0` extra RPCs) instead of returning stale metadata or silently rebinding, while unrelated already-bound peers continue to work (silent same-run rebinding is unsupported; call `start_peer()` for an explicit mid-run restart, open a fresh `Control`, or start a new run). In `GetSnapshot`, `PeerValues.connection_id` carries the Hub's non-zero `ConnectionId` (`0` on `Watch` `Update.values` or unknown peers; retained across disconnect while `connected == false`; latched at run end when `time.ended == true`, or `0` if disconnected before run end). A stale older `connection_id` response fails only the current call (`stale-connection`) without poisoning healthy bindings; `sample()`, `step_until()`, and `wait_until()` also reject missing/`0` `connection_id` on live or connected rows with `missing-id` (ended runs fail with `not-running`).
- **Stable-stop bracket (`GetSnapshotRequest.stable_stop`):** When `stable_stop=true` (used by `sample()` and `step_until()`, not `snapshot()` or `wait_until()`), the server reads `TimeControl::state()` both before and after `Hub::latest_of()` (no nested locks). Any change in `available`, `paused`, `holding`, `running`, `ended`, `now_ns`, `time_epoch`, `time_step_ns`, or `pause_target_ns` fails the call with `ABORTED` and trailing metadata `vehicle-sil-reason: stop-changed`; speed-only changes are allowed. When `settle_timeout_ms > 0` waits across iterations, every read including the final adopted observation is bracket-checked. When the server has no time control, both reads see `available == false` and the call succeeds with `time.available == false`.
- **Full pre-filter validation:** Before exposing any value or applying `builtin=False` / CLI `--var`, `snapshot()` validates the target peer set, `incarnation`, time consistency invariants (`settled=True` requires `consistent=True` and every peer row `settled=True`; `consistent=True` requires `time.available`, `time.paused`, `not time.ended`, and every connected virtual-time peer sample `<= time.now`), array lengths (`len(values) == len(schema)`), protobuf `Value` oneof kinds (`bool`/`integer`/`enum`/`real`, finite `real`), and `availability`. Wire anomalies and corrupt values or availability entries hidden by `builtin=False` or `--var` fail closed with `ControlError`.
- **Availability and unsampled/disconnected peers:** For connected peers where no variable declares availability and the wire array is empty, `PeerSnapshot.availability` maps every variable to `"active"`; explicit `"inactive"` / `"unknown"` states are preserved as observation info and never block writes. Wire anomalies—a non-empty availability array on a non-reporting peer, a non-`"active"` state on a non-reporting variable, or an empty/mismatched/invalid array on a reporting peer—fail closed with `ControlError`. Disconnected peers carry `values=None` and `availability={}` (omitted from `Snapshot.values`). Connected unsampled peers carry `values=None` (omitted from `Snapshot.values`, never fabricating `0`s) while retaining their connected `availability` map; peers with zero declared variables (`schema == ()`) are distinguished from unbound definitions.
- **Single deadline and thread-safe `close()`:** One monotonic deadline computed at entry bounds the initial release check, any `ListPeers`, `GetSnapshot` / `GetValues` (both server `settle_timeout_ms` and gRPC deadline), and final decoding/commit right before returning (`DEADLINE_EXCEEDED` at or past the deadline). Definition locks are never held during RPCs, waits, or decoding; concurrent `close()` cancels in-flight calls and rejects return commit cleanly with `ControlError` (`reason="closed"`).

The guarantees apply to peers that run on the simulation's time, while the server can control time (`time.available`).

| `consistent` | Guarantee |
|---|---|
| True or false (also while running) | The values are not older than the time: every value of each peer's steps that started before `time.now` is included. |
| True | Time is stopped at `time.now` (`time.paused`), and no value comes from a step after `time.now`. |
| False | The simulation is running, has ended, or advanced during the call so that a value from a later step got in. Values and time are present even when it is false. |

- The values can be newer than the time, by as much as the simulation advanced during the read.
- When `consistent` is true, the values are those of the time at which the simulation is stopped: from every step before `time.now`, and from none after it.
- If you call `snapshot()` after `c.sim.step()` / `c.sim.run_until()` / `c.sim.pause()` (or `c.low.wait_paused()`), and nobody advances the simulation in between, `consistent` is true.
- With the default `settle=False` (`settle_timeout_ms = 0`), whether the values of a step that starts exactly at `time.now` are included is not defined, because they are received while the simulation is stopped. `Values.time` and `Snapshot.settled` tell you which.
- With `settle=True` (`settle_timeout_ms > 0`, bounded by `timeout`, default 30 s), the server waits event-driven until every requested connected virtual-time peer that schedules a sample at `time.now` (according to its `step` and `sample_period`) has published it, then returns with `settled == True`. Off-grid pauses, unsampled steps (`sample_period > step`), the `--start-paused` pre-start hold (`running == False`), disconnected peers, peers without an Agent, and real-time peers return immediately with zero wait. `Values.time` always preserves each ECU's own sample timestamp (for example, paused at 30 ms with a 20 ms ECU sample period reports `time.now == ms(30)` and `values[peer].time == ms(20)` with `settled == True`). If the wait expires while still paused with a scheduled peer unsettled, the call fails with `DEADLINE_EXCEEDED`.

Assumptions and limits:

| Topic | Details |
|---|---|
| Assumption of the guarantees | The ECU sends its values from inside its step. ECUs built with `ecu_main` do. |
| If the assumption does not hold | The launcher prints the warning `control-link-late-values`, and values may be missing even when `consistent` is true. |
| "The values of a step" | The last sample read before that time. An Agent reads every `sample_period`, which can be longer than a step. |
| Values of real-time peers (`virtual_time` false in `peers()`) | No guarantee. `consistent` and `settled` are decided without looking at them. |
| Disconnected peers | Their stale last values are not returned as live values by `GetSnapshot` or `GetValues` (nor after a reconnect until a new sample arrives): `GetSnapshotReply.values` omits `snapshot` and sets `connected = false`, `GetValues` returns `has_values = false`, and Python `snapshot().values` leaves the peer out. Check `snapshot().peers[name].connected` or `c.peers()` to see whether a peer is connected. After simulation end (`time.ended == true`), `GetSnapshot` reports `connected = true` and retains the final committed `snapshot` (and availability) only for peers that were connected when the run began ending and did not fault-disconnect; peers that disconnected mid-run or fault-disconnected keep `connected = false` with no `snapshot` or availability. |

Which peers `values` contains:

| Topic | Details |
|---|---|
| `values` in Python | Only peers that have values. Peers without values yet, participants without an Agent and unknown names are left out. |
| The gRPC response (`GetSnapshotReply.values`) when names are given | One entry per name, in the order given (a repeated name once). |
| The gRPC response when no names are given | The peers that have an Agent, in name order. |
| A peer without live values | Has no `snapshot` (no sample yet, disconnected, or reconnected before a new sample arrives). |
| A name without an Agent | Has no `incarnation` either. |
| Order of the values | The order of the schema of that `incarnation` (`ListPeers`). |

| Topic | Details |
|---|---|
| Role | `viewer` can call it. |
| Names per call | Up to 1024. More gives `INVALID_ARGUMENT`. |
| The response is larger than the limit of one message (4 MiB) | `RESOURCE_EXHAUSTED`. As the message says, split the peers over several calls. Nothing is guaranteed about how separate calls relate. |

### Sample at a stop and wait for a condition (`sample()`, `step_until()`, `wait_until()`)

Choose the observation/wait API by who advances time:

| Method | Who advances time | `GetSnapshot` mode | Returns |
|---|---|---|---|
| `c.sample(peer, *, at, timeout=None)` | Already stopped at `at` (no stepping or rounding) | `settle=True`, `stable_stop=True` | Frozen, slotted `Sample` (`time_epoch: int`) |
| `c.step_until(predicate, *, peers, step, max_duration, collect=False, timeout=None)` | This test only (sole control of simulated time) | `settle=True`, `stable_stop=True` | `StepUntilResult(matched, time, steps, snapshot, samples)` |
| `c.wait_until(peer, predicate, *, after=None, timeout=None)` | Another system / real-time run (zero time commands) | `settle=False`, `stable_stop=False` | Frozen, slotted `Sample` (`time_epoch=None`) |

Use `sample()` as the primary API to prove that an ECU produced a physical sample at the current stop (rather than relying on Timeline zero-order-hold values or hardcoding `t % period == 0`, which silently pass missing samples when an ECU's period changes). A `settled` snapshot can still contain an older sample (for example, paused at 30 ms with a 20 ms ECU sample period reports `settled == True` and `values[peer].time == ms(20)`, which `sample()` rejects with `wrong-sample-time` for `at=ms(30)` and `wrong-stop` for `at=ms(20)`). For `step_until()`, name every peer needed by the predicate (`peers` must be explicit and non-empty; `peers=()` and `builtin` filtering are not accepted). Check `r.matched`, then read `r.time` and `r.snapshot` (never stash timestamps inside predicates). The last step can be shorter than `step` when clamped to `max_duration`. Every selected ECU must publish at each evaluation point. Use `wait_until()` with the previous `Sample` as `after` for a newer observation; it never advances simulated time, and a newer observation does not prove what caused it.

```python
from vehicle_sil_control import ms, s

# 1. sample(): assert an output at the current real settled pause (no stepping or rounding)
c.sim.run_until(ms(30))
eng = c.sample("Engine", at=ms(30), timeout=5.0)
assert eng.values["engine.speed"] >= 100, (eng.run, eng.peer, eng.time, eng.sequence)

# 2. step_until(): sole time progression, explicit non-empty peers, built-in bool predicate
# (from initial hold at 0 ms with Engine default throttle 20%, reaches 1000 rpm at 190 ms)
r = c.step_until(
    lambda snap: snap.values["Engine"].values["engine.speed"] >= 1000,
    peers=["Engine"],
    step=ms(10),
    max_duration=s(2),
    collect=True,
    timeout=5.0,
)
assert r.matched, (r.steps, r.time, r.snapshot.time.time_epoch)
reached_at = r.time
speed = r.snapshot.values["Engine"].values["engine.speed"]

# 3. wait_until(): poll latest sample in a running / external-time simulation
c.sim.resume()
before = c.wait_until("Engine", lambda v: v["engine.speed"] >= 0, timeout=5.0)
after = c.wait_until("Engine", lambda v: v["engine.speed"] >= 1100, after=before, timeout=5.0)
assert after.sequence > before.sequence
```

`Sample` is a frozen, slotted dataclass with `run: str`, `peer: str`, `incarnation: str`, `connection_id: int` (`> 0`), `sequence: int` (`> 0`), `time: SimTime`, `values: Mapping[str, Number]` (read-only `MappingProxyType`), and `time_epoch: int | None` (`int` from `sample()`, `None` from `wait_until()`). `StepUntilResult` preserves field order `(matched, time, steps, snapshot, samples)` and implements `__bool__` returning `self.matched`; its `snapshot` and `samples` expose read-only `Mapping` views so predicates cannot mutate returned evidence.

Two locked contract rules apply:

- **Sole time control in `step_until()` (post-hoc conflict detection):** `step_until()` uses normal `Step(duration_ns)` -> `WaitPaused` -> `verify_stop` -> strict `GetSnapshot(settle=True, stable_stop=True)` (`S + n * (Step, WaitPaused, S)` on a prepared `Control`, zero per-step `GetTime` or `ListPeers`). Give `step_until()` sole control of simulated time. A competing time command can cause an extra step before the SDK reports an inconsistent stop (`stop-unverified`, `stop-changed`, or `foreign-stop`); conflicts are never turned into `matched=True` or normal `matched=False`, and the SDK never resends, replans, or rolls back.
- **Built-in `bool` predicate return only (`step_until()` and `wait_until()`):** Both predicates are synchronous, single-argument, read-only, and called once per valid evaluation point. Both predicates must return a built-in Python `bool` (`type(answer) is bool`). Any other return type (`0`, `1`, `None`, strings, `[]`, `[False]`, `(False,)`, generators, awaitables, `numpy.bool_`, etc.) raises `TypeError` immediately with zero extra `Step`, poll, sleep, or re-evaluation. Aggregate multiple conditions with `all(...)` / `any(...)`. Exceptions raised by the predicate propagate as the exact same instance. (`bool(result) == result.matched` on `StepUntilResult` is a separate caller-side convenience.)

| Rule | Details |
|---|---|
| Explicit `peers` (`step_until`) | Required, non-empty sequence of non-empty `str` (`str`/`bytes`/empty rejected before sending). Order-preserving deduplication, single-pass consumption of iterables. No `builtin` parameter; all signals are included. Unrelated peer B missing/disconnected/reconnecting does not break explicit target A. |
| Initial hold vs executed `0 ms` | During `--start-paused` initial hold (`holding=True`, all targets unsampled), `step_until()` skips initial evaluation (0 steps, `matched=False`, `samples=[]` if `max_duration` < 1 grid). Partial samples during hold or missing samples at a real stop (including executed `0 ms`) fail with `wrong-stop` / `missing-sample`. `sample()` always rejects initial hold (`wrong-stop`). |
| Grid alignment, `max_duration`, and `future-pause` | Computes `remaining = end_ns - now_ns`, `cap = (remaining // grid_ns) * grid_ns`, and sends unrounded `duration = min(step.ns, cap)` via `plan_step` (rejecting non-ms grid mismatches with `unsupported-grid` and signed `int64` overflow with `out-of-range`). Checks `pause_target > now` (`future-pause`) **only when stepping is required** (initial match or `cap == 0` succeeds with 0 steps while preserving the reservation). |
| `wait_until()` monotonicity and `after` | Requires same `run`, `peer`, `incarnation`, and `connection_id` as `after` (no time control or virtual time required). Invalid `after` (wrong type, wrong `peer`, empty IDs, non-positive `connection_id`/`sequence`, non-`SimTime` or negative `time`) raises `TypeError`/`ValueError` before RPCs. With `after=None`, unsampled peers wait without calling the predicate; once sampled or given `after`, missing samples raise `missing-sample`, identical `(sequence, time)` skips re-evaluation, and regressed `sequence`, regressed `time`, or changed `time` with same `sequence` raise `regression`. |
| Single wall-clock deadline | Default `30.0` s shared across initial `Ping`, peer binding, lock waits, RPCs, decoding, predicate checks, and `wait_until()` sleep intervals (`min(0.010, remaining)`). Expiry raises `ControlError` with `DEADLINE_EXCEEDED`. `collect=True` appends each evaluated snapshot once (`samples[-1] is snapshot`); `collect=False` leaves `samples == []`. |
| The end of the run | Ended runs are rejected (`not-running`). For `step_until()`, set `stop_at_ms` later than `max_duration` can reach. |

| Outcome / `ControlError.reason` | Meaning and action |
|---|---|
| `matched=False` | Predicate did not match within `max_duration` (normal outcome). Inspect `r.steps`, `r.time`, and `r.snapshot`. |
| `wrong-stop` / `wrong-sample-time` / `missing-sample` | Stop state, sampling period, or `samples` alignment mismatch. Values are never interpolated or substituted. |
| `not-paused` / `not-available` / `not-running` / `no-time-step` / `not-virtual` | Check who drives time, run lifecycle state, and target clock type. |
| `future-pause` | A future `pause_target > now` reservation remains active; clear it explicitly before stepping. |
| `unsupported-grid` | Non-millisecond controller grid disagrees with whole-ms `Step` rounding. |
| `stop-unverified` / `stop-changed` / `foreign-stop` | A competing command or stop change occurred (may have already advanced). Do not resend; inspect actual state or start a new run. |
| `TypeError` (predicate return) | Predicate did not return built-in `bool` (`True`/`False`); use `all(...)` for multiple conditions. Exceptions raised inside the predicate propagate unchanged. |
| `connection-changed` / `incarnation-changed` / `run-changed` / `stale-connection` | First three do not reuse the old binding; `stale-connection` fails only the current call without poisoning healthy bindings. |
| `regression` / `invalid-sequence` / `missing-id` / `run-missing` | Non-advancing/regressed `sequence` or sample time, missing/zero `connection_id` (older server), or missing bound Run ID. |
| `CANCELLED` / `DEADLINE_EXCEEDED` / `UNAVAILABLE` | Transport/deadline failure (distinct from `matched=False`); in-flight time commands are never auto-resent. |

### Analyze timelines offline (`Timeline`)

`Timeline` reads `*.timeline.json` files (format 2, 3, or 4; `vehicle_sil_launch run --timeline` writes format 4) with **zero gRPC dependencies** (`python -S` safe). Keep **no gRPC** distinct from **no native library**: JSON-only and legacy inline `Timeline` workflows require only the Python standard library and load no native library (`can_log` is absent, so sibling `.canlog` files are never probed or opened). Likewise, `Serve` and `Launch` wrappers run under `python -S` (stdlib-only) and load gRPC lazily only when calling `control()`. Native CAN library (`vehicle_sil_can_log_c`) loading is lazy on `.canlog` queries.

**Wall-clock exclusion and reading comparisons (`is_wall_clock_variable()`, `diff_timelines()`):**
- Python `is_wall_clock_variable()` and TypeScript `isWallClockVariable()` share the exact same participant-prefix rules: valid internal spaces are allowed (e.g., `"Engine ECU"`), leading/trailing whitespace on non-empty names is not trimmed, and empty, whitespace-only (Unicode `White_Space` + BOM `U+FEFF`), ASCII C0/DEL, lone surrogates, leading `-`, and reserved `SimulationController` prefixes are rejected. Only `peer.speed` and `peer.app_time_max_us` match; deterministic built-ins (`ecu.connected`, `peer.steps`, `j1939.*`) are kept.
- CLI `timeline diff` exit code `0` means comparison completed — not that either run passed (exit code unchanged). `diff.identical == true` means compared targets matched — not that either run passed, not that physical samples exist at every timestamp, and not proof of a common root cause. Always verify both run outcomes, required variables, recording interval, missing/dropped data, expected total sample counts (when required), `active` availability only for series requiring it, and independently expected observations; missing required diagnostic observations mean `INCONCLUSIVE`, not `PASS`.
- Timeline `sampled` series use change-point compression even with `samples="every_step"`; do not infer interval sample counts from `points`/`window.total` or whole-run `samples`. Use validated `Sample`, scenario decision evidence (`sample_ms`), or independent ECU logs for exact timestamps/counts. See [examples/launch_control/rerun_and_compare.py](../examples/launch_control/rerun_and_compare.py).

When `*.timeline.json` declares a top-level `can_log` object, always keep `*.timeline.json` and `*.canlog` together as a pair when moving, copying, or sharing them: `Timeline.load(path)` lazily attaches a single-handle pinned `CanLogReader` on the sibling `.canlog` file (`can_log_path_for(path)`) via `vehicle_sil_can_log_c` and verifies `clean_close`, retention fields, and `bytes`/`sha256` (when present) on that same OS handle before querying — raising `TimelineError` if the sidecar is missing, incomplete/corrupted, or mismatched, so `summary()`, `window(include_can=True)`, `diff()`, `can_summary()`, `can_latest()`, `can_frames()`, `can_buckets()`, `can_j1939_messages()`, and `can_j1939_message_detail()` read the exact full binary ring log owned by that run. Explicit offline `Timeline.load(path)` stays compatible with older recordings that omit `timeline_content` or `can_log` `bytes`/`sha256` and makes no run-attribution claim (whereas `RunHandle.timeline()` / `Launch.timeline()` enforce `result["timeline_content"]` and require `can_log.bytes`/`can_log.sha256` before trusting a `.canlog` sidecar). (`with Timeline.load(path) as tl:` or `tl.close()` closes the OS file handle immediately; `vehicle_sil_control.can_log.CanLogReader` and `diff_can_logs()` also operate on `*.canlog` files directly, owning a single C++ OS file handle via the `vehicle_sil_can_log_c` C ABI for verification and `summary()`, `query()`, `buckets()`, `latest()`, `j1939_messages()`, `j1939_message_detail()`, `stats()`, `query_native()`, and `diff_can_logs()` with zero subprocess spawns or path reopens — inspect `reader.native_library_path` or override with `VEHICLE_SIL_CAN_LOG_LIB`, build `vehicle_sil_can_log_c` standalone in a source checkout with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`, while prebuilt tools archives bundle it under `_native/` and the standalone `vehicle_sil_launch can-log` CLI remains available for command-line inspection.) Drill-down queries (`summary`, `window`, `stats`, `events`, `can_frames`, `can_summary`, `can_latest`, `can_buckets`, `diff`) return bounded, JSON-serializable dicts with total/limit/truncation metadata so callers can inspect runs progressively without loading whole series at once (`value_at` and `availability_at` return a single scalar value or availability state, or `None`).

```python
from vehicle_sil_control import Timeline, diff_timelines

with Timeline.load("run.timeline.json") as tl:
    s = tl.summary()
    if s["failures"]:
        slice_data = tl.window(
            variables=["Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
            around_failure=True,
            before_ms=200.0,
            after_ms=100.0,
            limit=50,
        )
        print(slice_data["from_ms"], slice_data["to_ms"])
    print(tl.value_at("Engine.engine.speed", 300.0))

    # Page across empty scan-limited chunks and filter multiple PGNs via pgns=[...]
    after_seq = None
    frames = []
    while True:
        page = tl.can_frames(
            network="J1939_CAN",
            pgns=[0xF004, 0xFF10],
            from_ms=150.0,
            to_ms=350.0,
            after_seq=after_seq,
            scan_limit_chunks=16,
            limit=50,
        )
        frames.extend(page["items"])
        if not page["has_more"] or page["cursor_seq"] is None or len(frames) >= 50:
            break
        after_seq = page["cursor_seq"]
    print(len(frames), page["requested_evicted"], page["scan_limited"], page["retention"]["dropped_frames"])

delta = diff_timelines("before.timeline.json", "after.timeline.json", atol=1e-6)
print(delta["identical"], delta["variables"]["total"])
```

| Symbol / method | Details |
|---|---|
| `Timeline.load(path)`, `Timeline.from_dict(data)`, `to_dict()`, `close()`, `faults`, `can_log`, `can_log_path` | Loads and validates format 2, 3, or 4 (`vehicle_sil_timeline` in `2, 3, 4`), rejecting unsupported versions (such as 1 or 5) and format 2/3 inputs carrying v4-only `peer_generations` or `series[].gaps`. Normalizes format-2/3 timelines to canonical format 4 (converting format-2 step failures `steps[].failed` / `conditions[].value` to `steps[].failure` / `conditions[].actual`, validating `peer_generations[]`, `series[].gaps[]`, step failure, `can_evidence`, `series[].availability`, and `limits.availability_*` fields, normalizing `-0.0` to `0.0`, and removing `started_at_ms == at_ms` and explicit `null` compatibility values on optional `can_evidence` timing fields). `to_dict()` emits canonical format 4 without silently downgrading when `peer_generations` or `series[].gaps` are present (preserving `peer_generations`, `series[].gaps`, and `series[].availability` across roundtrips), preserves unknown top-level keys for forward compatibility, and raises `TimelineError` on malformed inputs or non-standard JSON constants (`NaN`/`Infinity`). `Timeline.load()` sets `can_log_path` only when the JSON declares `can_log` (validating required fields plus `bytes`/`sha256` when present, verifying the pinned sidecar handle on first CAN query, and closing it on `close()` / `with` exit); `faults` returns normalized defensive copies of optional `faults[]` entries (validated against `schema/timeline.schema.json`, with computed `applied`); `can_log` returns the optional top-level `can_log` metadata dict. |
| `summary(*, max_variables=50, max_events=10, max_can_ids=20, max_faults=50)` | Metadata (`file`, `variant`, `params`, `time_step_ms`, `recorded_to_ms`, scenario status and step counts), self-contained failed-step conditions (with `watch.conditions` indices resolved, formatted `expected_text` / `actual_text`, and the 5 I/O availability failure fields `expected_availability`, `actual_availability`, `availability_ms`, `availability_since_ms`, `availability_reason` when present) and failed writes, per-variable summaries (`initial`, `final`, `min`, `max`, `changes`, `first_change_ms`, `last_change_ms`, `points`, `not_applied_count`), ECU event counts and warning/error highlights, CAN frame counts by network / ID / standard 11-bit ID / 29-bit PGN (delegating to zero-dict `.canlog` `stats()` across 100% of retained chunks when `can_log` is declared and reporting `source: "can_log" \| "inline_preview"` and `complete`), selective communication fault summaries (`faults`), and `limits` / dropped warnings. |
| `window(*, from_ms=None, to_ms=None, around_failure=False, before_ms=200.0, after_ms=100.0, variables=None, participants=None, include_events=True, include_can=False, include_not_applied=False, limit=200)` | Slices series, events, overlapping selective communication `faults` (half-open `[effective_start_ms, effective_end_ms)` or requested interval when unapplied), and optional CAN frames (delegating to the verified sibling `.canlog` when `can_log` is declared) over `[from_ms, to_ms]` or around the first failure. Computes zero-order hold initial values in O(log N) via `bisect` respecting `sampled.last_ms` and without crossing `limits.dropped` missing intervals, attaches overlapping `dropped_gaps` per series (plus `initial_availability`, in-window `availability` transitions capped by `limit`, `availability_total`, `availability_truncated`, and overlapping `availability_dropped_gaps` on sampled series that record availability), preserves 3-column dither `[at_ms, value, base]` entries, and excludes unapplied written points (`not_applied_from`) unless `include_not_applied=True` (which preserves tri-state `applied`: `true` / `false` / `null` from `steps[].failed.writes[]`). `limit` caps points **per signal/series** (`limit_per_series`, and items for events, CAN, and faults), reported top-level as `limit_per_series`, `total_points`, and `truncated`. |
| `value_at(variable, at_ms, *, kind="sampled", include_not_applied=False)` | O(log N) zero-order hold scalar lookup for `"sampled"` or `"written"` series; returns `None` when no point exists at or before `at_ms`, when `kind == "sampled"` and `at_ms` exceeds the series `last_ms` horizon, or when `at_ms` falls strictly inside a `series[].gaps` unobserved interval (or after `after_ms` for a trailing open gap) or in a `limits.dropped` missing interval without an exact recorded point. |
| `peer_generations(participant=None)` | Returns defensive copies of optional top-level `peer_generations[]` entries (`participant`, `generation`, `first_step_ms`, `first_step_origin`, `reconnects`), optionally filtered to a single `participant` (`[]` when absent). |
| `series_gaps(variable, source="sampled")` | Returns defensive copies of optional `series[].gaps[]` entries (`after_ms`, `before_ms`, `kind`, `from_generation`, `to_generation`) for `(variable, source)` (`[]` when absent). On format 4 timelines emitted for confirmed intentional stops, `source="written"` also carries `kind: "ecu_stopped"` gaps. |
| `availability_at(variable, at_ms)` | O(log N) piecewise-constant lookup of the effective I/O availability state (`"active"`, `"inactive"`, `"unknown"`, or `None`) on the `"sampled"` series at `at_ms`. Completely independent of `series.last_ms`; returns `None` if `at_ms < 0`, `recorded_to_ms` is set and `at_ms > recorded_to_ms`, `at_ms` precedes the first recorded entry or no availability transitions exist, or `at_ms` falls inside a `limits.availability_dropped` eviction interval (including open-ended intervals where `dropped_before_ms` is `None`). |
| `stats(*, variables=None, participants=None, from_ms=None, to_ms=None, limit=None)` | Per-variable statistics (`min`/`max` for numeric types, safe handling of `bool`/`enum`/strings, `dropped_gaps`, and `last_change_ms` to tell plateaued signals from still-changing ones). |
| `events(*, participant=None, level=None, contains=None, from_ms=None, to_ms=None, limit=100)` | Filters structured ECU events by participant, level, substring, and time range. |
| `can_frames(*, network=None, networks=None, can_id=None, can_ids=None, can_id_prefix=None, extended=None, rtr=None, fd=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, from_ms=None, to_ms=None, from_ns=None, to_ns=None, after_seq=None, before_seq=None, direction="forward", scan_limit_chunks=None, limit=100)`, `can_summary()`, `can_buckets(..., exact=False)`, `can_latest(*, max_keys=4096)`, `decode_j1939_id(can_id)` | Filters recorded CAN frames (delegating to the verified sibling `.canlog` `CanLogReader` when `can_log` is declared, raising `TimelineError` if that sidecar is missing/incomplete/mismatched; reading inline `can_frames[]` only when `can_log` is absent or for in-memory `Timeline.from_dict()`), computes retention summaries (`can_summary()`), aggregates equal-width time buckets (`can_buckets()`, `bucket_count` `1..500`; `exact=False` uses O(chunks) header-level approximation for unfiltered interior chunks while decoding boundary chunks straddling `[from_ms, to_ms]`, and `exact=True` decodes every chunk for exact counts), and aggregates per-`(network, extended, id)` latest summaries (`can_latest()`, returning `{retention, entries, overflow}` with `prev_data` and `prev_dlc` via the C++ C ABI on `.canlog` files or inline `can_frames[]` when `can_log` is absent under `python -S`, where `overflow` counts skipped frames from untracked IDs past `max_keys`). Exact numeric filters (`can_id`/`can_ids`, `pgn`/`pgns`, `sa`/`sas`, `da`/`das`) can be combined with or replaced by 3-rule hex prefix filters `can_id_prefix` / `pgn_prefix` (CLI `--id-prefix` / `--pgn-prefix`, matching GUI `/can` and `j1939` CLI). Always distinguish an empty page with `scan_limited=True` (`has_more=True`, `cursor_seq != None` — continue paging), `requested_evicted=True` (loss in the **requested range**, distinct from recording-wide `retention["dropped_frames"]`), and scan-complete no-match (`scan_limited=False`, `has_more=False`, `requested_evicted=False`). Supports singular/plural filters, millisecond or integer nanosecond time bounds, monotonic `frame_seq` cursor paging (`after_seq`, `before_seq`, `direction="forward"\|"backward"` returning items in ascending `seq` order), bounded chunk scanning (`scan_limit_chunks`, returning `scan_limited` and `cursor_seq`), and `requested_evicted` reporting. `decode_j1939_id()` extracts 29-bit extended ID bit fields (`priority`, `pgn`, `pgn_hex`, `sa`, `sa_hex`, `da`, `da_hex`, `da_kind`, `pdu1`): for PDU1 (`PF < 240`), `da` / `da_hex` hold `PS` with `da_kind` `"specific"` (`DA != 0xFF`) or `"global"` (`DA == 0xFF`); for PDU2 (`PF >= 240`), `da` and `da_hex` are `None` (`null` in JSON) with `da_kind == "none"`, so `da=0xFF` matches only PDU1 Global frames and never PDU2. |
| `can_j1939_messages(*, network=None, networks=None, pgn=None, pgns=None, pgn_prefix=None, sa=None, sas=None, da=None, das=None, da_kind=None, transport=None, transports=None, status=None, statuses=None, from_ms=None, to_ms=None, from_ns=None, to_ns=None, direction="forward", after_at_ns=None, after_seq=None, before_at_ns=None, before_seq=None, limit=500, scan_limit_chunks=None)`, `can_j1939_message_detail(first_seq)` | Queries C++-reconstructed 1-message = 1-row J1939 messages (single-frame, BAM, and RTS/CTS) from the verified sibling `.canlog` sidecar via `CanLogReader.j1939_messages()` / `j1939_message_detail()` (raises `TimelineError` on inline-only timelines without `can_log`). Supports original payload `pgn`/`pgns` and `pgn_prefix`, `transport`, `status`, and composite `(at_ns, first_seq)` cursors; `can_j1939_message_detail(first_seq)` returns the full reconstructed payload (1–1785 bytes when `complete`, `""` otherwise) and chronological constituent raw `frames[]`. Pair with `CanCodecRegistry.decode_j1939_message()` for signal decoding (or `decode_frame()` / `decode_summary_batch()` for raw CAN frame dicts — specify only one of `id` or `can_id`, and use `bool` for `extended` and `rtr`; see [Runtime signal decoding](j1939-codec.md#runtime-signal-decoding-yaml-dbc-python-sdk-and-gui-rest-api)). |
| `diff(other, *, atol=1e-9, rtol=0.0, variables=None, participants=None, exclude_wall_clock=True, max_variables=50, max_events=20, max_can=20, max_faults=20)`, `diff_timelines(before, after, ...)` | Compares two timelines per `(variable, source)` independently (`sampled` and `written` are never merged or cross-compared) over `[0, min(end_a, end_b)]` on the union of timestamps, `sampled.last_ms` horizons, and dropped-gap boundaries using gap-aware zero-order hold and `atol`/`rtol`, and compares I/O availability history on `source == "sampled"` series carrying `availability` across the same variable/participant/wall-clock filter over `[0, common_end_ms]` (union of transition timestamps, `0.0`, `common_end_ms`, and `limits.availability_dropped` boundaries) in a top-level `availability` diff block (`items`, `total`, `limit`, `truncated`, where each item holds `variable`, `first_divergence_ms`, `before_at_first`, `after_at_first`, `final_before`, `final_after`, `transitions_before`, `transitions_after`, counting recorded `series[].availability` entries in `[0, common_end_ms]` including `state: null` disconnects). Also compares out-of-step scenario failures (`scenario_failure_diff`: `failed_at_ms`, `code`) and per-step verdict evidence in `step_diffs[]` (`before_kind`, `before_text` / `after_text` with single-sided CLI display for added/removed steps and paired before/after lines when step text changes, `condition_diffs`—including the 5 availability fields `before_expected_availability`/`after_expected_availability`, `before_actual_availability`/`after_actual_availability`, `before_availability_ms`/`after_availability_ms`, `before_availability_since_ms`/`after_availability_since_ms`, and `before_availability_reason`/`after_availability_reason`—`write_diffs`, `before_failure_write` / `after_failure_write` with variable names, and `can_evidence_diff` with `signal_diffs`) regardless of `variables`, `participants`, or `exclude_wall_clock` filters. Applies `atol`/`rtol` only to observed values, virtual timestamps (including `availability_ms` and `availability_since_ms`), and write values while comparing expectations (`expected[]`), identifiers, counts, availability state/reason strings, and decoded CAN signal strings strictly (distinguishing `bool` from `int`, treating `-0.0` as `0.0`, and ignoring `writes[].point` and `can_evidence.{seq, first_seq, last_seq}`). Reports `identical` (forced `False` whenever `availability["total"] > 0` even if `max_variables == 0`, whenever CAN frames were evicted or scan-limited in range, or whenever any scenario failure or step evidence differs), end-time diffs, per-series divergence (`first_divergence_ms`, `max_abs_diff`, `final_before` / `final_after` at `common_end_ms`, plus `last_before` / `last_before_ms` and `last_after` / `last_after_ms` for the last observed value and timestamp within `[0, common_end_ms]`), added/removed variables, event/CAN diffs (delegating `.canlog` comparisons to zero-dict `diff_can_logs()` across 100% of chunks with chunk-level CRC-32 + byte-exact fast-skip; direct `diff_can_logs()` calls reject reversed time bounds where both `from_ns` and `to_ns` are given with `from_ns > to_ns` by raising `CanLogError`), and selective communication `faults` diffs. Human-readable `timeline diff` CLI prints only changed fields (omitting tolerance-absorbed numeric differences) while `--json` returns full before/after context. Comparison guarantees apply to valid recordings produced by standard `vehicle-sil` recording paths (such as `vehicle_sil_launch run --timeline`); manually modified or structurally corrupted recordings are outside those guarantees. |

> **Compatibility with older readers:** Newly written `vehicle_sil_timeline: 4` files are explicitly rejected by older format 2/3 readers instead of silently carrying forward stale values across unobserved gaps. Existing `vehicle_sil_timeline: 3` files remain readable by `v0.11.0` and earlier readers (which still detect step, timestamp, error-code, and scalar differences, while ignoring `series[].availability` and `failure.conditions[].*availability*`).

### Export CAN logs (`can_export`)

`vehicle_sil_control.can_export` streams filtered raw CAN frames from `.canlog` files (or `.timeline.json` files with a verified `.canlog` sidecar) into Vector ASC (`.asc`) or any custom format implementing the thin `CanFrameWriter` protocol. It uses only the Python standard library (`python -S` safe, zero gRPC dependencies) and reads strictly through public `CanLogReader.query()` sequential paging with `O(page_size)` memory (transparently continuing past empty scan-limited pages).

```python
from vehicle_sil_control.can_export import AscWriter, export_can_log

report = export_can_log(
    "run.timeline.json",  # or "run.timeline.canlog" or an open CanLogReader / Timeline
    AscWriter(),
    "out.asc",
    network="J1939_CAN",
    from_ms=100.0,
    to_ms=500.0,
)
print(report.execution.written_frames, report.source_gaps.may_have_gaps, report.conversion.has_value_or_frame_loss)
```

| Symbol | Details |
|---|---|
| `CanFrame` | Frozen `slots=True` raw frame passed from reader to writer: `seq`, `at_ns`, `network`, `net_index`, `can_id`, `extended`, `rtr`, `fd`, `dlc`, `data: bytes` (no derived J1939 fields, hex IDs, or float milliseconds; call `decode_j1939_id(frame.can_id)` when needed). |
| `CanFrameWriter` | Minimal protocol: `mode: Literal["text", "binary"]`, `begin(ctx: ExportContext, stream)`, `write_frame(frame: CanFrame)`, and `finish() -> WriterSummary`. See [examples/can_export/export_tsv.py](../examples/can_export/export_tsv.py) for a runnable custom TSV writer (`python -S` safe). |
| `iter_can_frames(reader, *, ...)` | Streams matching `CanFrame` values in strictly increasing `seq` order using `CanLogReader.query()`, supporting the same singular/plural CAN & J1939 filters (`network`/`networks`, `can_id`/`can_ids`, `extended`, `rtr`, `fd`, `pgn`/`pgns`, `sa`/`sas`, `da`/`das`, `da_kind`, `from_ms`/`to_ms`, `from_ns`/`to_ns`, `after_seq`, `before_seq`, `page_size=4096`, `scan_limit_chunks=None`). |
| `export_can_log(source, writer, output, *, ...)` | Accepts a `.canlog` path, a `.timeline.json` path (verifying sidecar ownership via `Timeline.can_log` / `can_log_path` and `open_and_verify_can_log()`, failing explicitly on missing, corrupt, unclean-close, or wrong-run sidecars), or an open `CanLogReader` / `Timeline`. Rejects output paths that alias any input file (including symlinks, hardlinks, relative/case-insensitive paths, and the referenced `.canlog` sidecar of a `.timeline.json`) before starting. File outputs write to a staging file in the same directory, flush, apply POSIX `umask`-consistent permissions, close, and atomically replace via `os.replace()`; any mid-export error deletes the temp file and leaves any existing destination untouched. |
| `AscWriter(*, on_unsupported="error")` | Built-in Vector ASC (`.asc`) writer. Maps `.canlog` Network Table indices `0..N-1` deterministically to 1-based ASC channels `1..N` (`format_metadata["channel_map"]`), uses deterministic epoch header date `Thu Jan 01 12:00:00.000 am 1970`, and handles unrepresentable frames (negative timestamp or `fd and rtr`) by raising `CanExportFormatError` (`"error"`) or skipping and counting them under `skipped_reasons` (`"skip"`). |
| `ExportReport` (`execution`, `source_gaps`, `conversion`) | Three-axis JSON-serializable report (`to_dict()`): (1) `execution` (`complete`, `matched_frames`, `written_frames`, `skipped_frames`, `first_seq`, `last_seq`, `first_at_ns`, `last_at_ns`); (2) `source_gaps` (`SourceGapSummary` from shared `vehicle_sil_control.can_log.assess_can_log_scope_loss()`: `may_have_gaps`, `clean_close`, `requested_evicted`, `matching_networks_have_untimed_drops`, `matching_networks_untimed_dropped`, `recording_dropped_frames`, `recording_untimed_dropped`, `affected_networks`); (3) `conversion` (`has_value_or_frame_loss`, `value_losses`, `skipped_frames`, `skipped_reasons`, `omitted_source_fields`, `assumed_target_defaults`, `format_metadata`). |

- **Untimed drops and scope-loss honesty:** `untimed_dropped` frames had `event.timestamp < 0` at capture and carry no timestamp, so `source_gaps` reports them as `matching_networks_have_untimed_drops` / `matching_networks_untimed_dropped` (and recording-wide `recording_untimed_dropped`) rather than claiming confirmed drops inside `[from_ns, to_ns]`. Per-network eviction boundaries (such as `from_ns == retention.oldest_at_ns < network.dropped_before_ns`) and omitted `from_ns` leading eviction are detected via `assess_can_log_scope_loss()` while leaving `CanLogReader.query()["requested_evicted"]` unchanged.
- **Conversion loss vs. assumed target defaults:** In `AscWriter`, `conversion.value_losses` counts actual precision/value degradation from data present in `.canlog` (`timestamp_sub_us_rounded`, `classic_dlc_len_mismatch`), `conversion.skipped_reasons` counts skipped frames, `conversion.omitted_source_fields` lists source fields with no per-frame ASC slot (`["seq", "network_name_per_frame"]`), and `conversion.assumed_target_defaults` lists fixed conventions required by ASC syntax that `.canlog` v1 never recorded (`"header_epoch_date"`, `"direction_rx"`, and `"can_fd_brs_esi_zero"` when CAN FD frames are written) without setting `has_value_or_frame_loss`.
- **Verified ASC compatibility:** Exported `.asc` files are independently verified with `python-can` `ASCReader` (classic standard/extended, multi-bus, same-timestamp ordering, RTR, CAN FD payloads, and 200,000-frame logs). Compatibility with **Vector CANalyzer / CANoe** (and other commercial/GUI tools) has **not** been verified on real installations; CAN FD row conventions in particular may differ across tool versions.

## CLI

Pass `address` of the launcher's `control_server` event (in the human-readable output, the `control server at` line) to `--server` (default: `VEHICLE_SIL_CONTROL_SERVER`, fallback `127.0.0.1:8510`). `--token` (default: `VEHICLE_SIL_CONTROL_TOKEN`), `--root-cert` (default: `VEHICLE_SIL_CONTROL_ROOT_CERT`), and `--run <ID>` (default: `VEHICLE_SIL_CONTROL_RUN`) configure authentication, TLS, and the target run (see [The run a call is for](#the-run-a-call-is-for)). When `--run` is given, the CLI verifies `PingReply.run == <ID>`; when omitted, it pins the non-empty `PingReply.run` from the single initial `Ping` on the same channel so mutations never run unbound or silently switch runs (separate CLI invocations do not remember earlier runs—pass `--run <ID>` when calling `operation <seq>` for recovery). [List of calls](#list-of-calls) maps the live control commands to gRPC calls:

- `--version` (`vehicle-sil-control --version` / `python -S -m vehicle_sil_control --version`) prints `vehicle-sil-control <version>` and exits with code 0 (stdlib-only, `python -S` safe, zero gRPC imports).
- In prebuilt tools, the `vehicle-sil-control` wrapper runs offline stdlib commands (`timeline`, `--help`, `--version`) with `python -S -P` (falling back to `uv`). For gRPC/YAML commands, when dependencies are missing, it prints three options: `get_tools.py --setup-venv` (which also reuses a matching tools tree unpacked directly into `tools/current/` or `tools/` offline), setting `VEHICLE_SIL_PYTHON`, or `python -m pip install --require-hashes -r "<tools>/python/requirements-control.txt"` (see [Prebuilt tools](build.md#prebuilt-tools)).
- `--json` is accepted before or after any subcommand and outputs strict JSON (NDJSON lines for `watch`). Note the top-level shapes: `peers --json` outputs a top-level JSON array whose entries identify each peer by `"participant"`, and `time --json` / `show --json` do not include a `"run"` key (unlike `set --json` and `operation --json`).
- `stop` requires an `admin` role token when `--control-credentials` is enabled (`operator` tokens can pause/step/write and start/stop individual peers, but global `stop` is rejected with `PERMISSION_DENIED` `"the role operator may not stop"`, whereas `vehicle-sil-reason: admin-required` applies to individual `StopPeer` when stopping the last live virtual ECU in a time-locked run; see [Authentication](#authentication)).
- `show <peer>` accepts `--no-builtin` and repeatable `--var <name>`, and displays the sample timestamp.
- `snapshot [peers...]` reads simulation time and peer values atomically via `Control.snapshot()` (`--settle` waits on the server for scheduled samples at the paused time instead of returning immediately; `--no-builtin` filters built-in variables after full validation; repeatable `--var <name>` or `--var <peer>.<name>` validates against the same observation with zero extra `ListPeers` RPCs and exits with code 2 on unknown names; `--json` emits `run`, `time`, `consistent`, `settled`, `values`, and `peers` including `connection_id`, `settled`, `sample_ns`, `sequence`, and `availability`); `operation <seq>` reads the current status of a write operation via `c.low.operation(seq)` (use `--run <ID> operation <seq>` to query the exact original run).
- `set` uses the shared low-level write/verify path under one deadline, defaults `late` to `reject` (`--apply-late` for `apply_next`), defaults `--wait` to `queued` (`none|queued|done`), and never advances simulation time. Decimal integer literals (including leading zeros such as `010` -> `10`) are parsed in base 10; explicit `0x`/`0o`/`0b` radices follow standard rules; out-of-int64-range integers and non-finite floats are rejected before connecting with exit code 2. On failure, `set` preserves `run`, `seq`, and per-target results (distinguishing `applied_writes: null` vs `0` vs `N`) in both text and `--json` and exits with code 1.
- `step` and `run-until` verify the real stop using the same rules as `c.sim.step()` / `c.sim.run_until()`. `pause` without `--wait` submits `Pause` and prints acceptance state (`c.low.pause(at=...)`); `pause --wait` without `--at-ms` matches `c.sim.pause()` (waits for the real stop); `pause --at-ms T --wait` while already paused confirms the scheduled `pause_target` at the current paused time without auto-resuming. `watch` accepts `--no-values` and `--count`; `stop` accepts `--reason`.
- `can` queries the live CAN ring buffer of a run started with `--record-can` (Viewer role; lazy gRPC import; `--help` and pure argument validation stay `python -S` / zero-gRPC safe). Default mode queries raw wire frames (`--network`, `--id`, `--extended`/`--standard`, `--rtr`/`--no-rtr`, `--fd`/`--no-fd`, `--pgn`, `--sa`, `--da`, `--da-kind`, `--from-ms`, `--to-ms`, `--after-seq`, `--before-seq`, `--direction forward|backward`, `--scan-limit-chunks`, `--limit` up to `2000`). Alternate mutually exclusive modes: `--summary` (ring retention & per-network drops), `--buckets <N>` (`1..500`, optional `--exact`), and `--latest` (per-`(network, extended, id)` latest frames, optional `--max-keys <N>` `1..65536` and client-side `--network` filter). Raw query and `--latest` accept repeatable `--codec <NETWORK>=<FILE>` (`.dbc`, `.yaml`, `.yml`, `.json`; bare `<FILE>` when a single `--network` is passed) and `--dbc-mode {auto,raw,j1939}`. Note that `can --pgn` filters **raw 29-bit frame header PGNs** (such as TP.CM `0xEC00` / TP.DT `0xEB00`), not reconstructed payload PGNs—use `j1939 --pgn` for reconstructed J1939 messages.
- `j1939` queries live reconstructed J1939 messages (1 message = 1 row across single-frame, BAM, and RTS/CTS) from the live CAN ring buffer (Viewer role; lazy gRPC import; exact JSON and decode parity with offline `timeline j1939`). List mode filters by repeatable `--network`, reconstructed original `--pgn`, `--pgn-prefix`, `--sa`, `--da`, `--da-kind`, `--transport {single,bam,rts_cts}`, `--status <11 statuses>`, `--from-ms`/`--to-ms` (matching when either `at_ms` or RTS/CTS `ack_at_ms` falls within the window), composite `(at_ns, first_seq)` cursors (`--after-at-ns`/`--after-seq`, `--before-at-ns`/`--before-seq`, `--direction`, `--scan-limit-chunks`, `--limit` up to `2000`), and compacts payloads longer than 16 bytes to `data_preview` + `data_truncated: true` (omitting `frames[]` and >16-byte `data` unless `--full-data` is passed; `--codec` decodes against the full payload in memory before compacting). `--detail <FIRST_SEQ>` (mutually exclusive with list filter/paging flags) returns the full reconstructed payload, chronological constituent raw `frames[]`, `--codec` signal decode (`status: "transfer_incomplete"` with `signals: []` on incomplete/aborted transfers), and `evicted` / `partial_frames_evicted` reporting (exits `1` when neither found nor evicted; exits `0` with explicit eviction details when evicted).
- `timeline <summary|window|stats|events|can|j1939|export|diff>` analyzes `*.timeline.json` (and `*.canlog` for `timeline can` / `timeline j1939` / `timeline export`) files offline with zero gRPC dependencies (`python -S` safe). JSON-only / legacy inline timelines need only Python stdlib, while binary `.canlog` files (and timelines declaring `can_log`) lazily load `vehicle_sil_can_log_c` (bundled in `tools`; standalone source build `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`). Keep `*.timeline.json` and `*.canlog` paired when moving or sharing: `timeline can <file>` accepts either `*.timeline.json` (verifying and attaching the sibling `.canlog` only when `can_log` is declared in the JSON, and failing loudly if it is missing/corrupted/mismatched) or `*.canlog` directly; it supports the same raw filters (including `--rtr`/`--no-rtr`, `--fd`/`--no-fd`, `--codec`, `--dbc-mode`), `--summary`, and `--buckets <N>` (`--exact`) as live `can` (for multiple raw PGNs, use Python `Timeline.can_frames(pgns=[...])` or `vehicle_sil_launch can-log query`; `--da 0xFF` matches only PDU1 Global frames and excludes PDU2; conflicting `--da` and `--da-kind` combinations exit with code 2). `timeline j1939 <file>` provides the exact same reconstructed J1939 list/detail and `--codec` contract as live `j1939` against `.canlog` or verified `.timeline.json` sidecars (inline-only `.timeline.json` files without `can_log` exit with code 1). Note that `timeline window --limit` caps points **per signal** (`limit_per_series`, and availability transitions per series), `timeline summary` and `timeline window` report availability failure details and in-window availability transitions respectively, `timeline diff` prints `availability_diffs` and `condition_diffs` availability changes, and an empty `timeline can` or live `can` page with `scan_limited: true` and `cursor_seq` means scanning stopped at the chunk budget—keep paging with `--after-seq <cursor_seq>` (`--before-seq` for `backward`).
- `timeline export <file> --format asc -o <out|->` exports filtered frames from a `*.canlog` or verified `*.timeline.json` sidecar to Vector ASC (`.asc`) using the same filter flags as `timeline can` (`--network`, `--id`, `--extended`/`--standard`, `--pgn`, `--sa`, `--da`, `--da-kind`, `--from-ms`, `--to-ms`, `--after-seq`, `--before-seq`), plus `--on-unsupported error|skip` and `--json` (prints the 3-axis `ExportReport` JSON to stdout when writing to a file). Combining `-o -` (stdout) with `--json` is rejected pre-flight with exit code 2 and empty stdout; output paths aliasing the input or sidecar `.canlog` are rejected before writing.

```sh
export VEHICLE_SIL_CONTROL_SERVER=ctrl-pc:8510 VEHICLE_SIL_CONTROL_TOKEN=... VEHICLE_SIL_CONTROL_ROOT_CERT=server.crt
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100   # by default waits until every participant has queued it (--wait done: until applied; exits 1 on write failure)
python -m vehicle_sil_control set Body body.gear=drive                    # enum variables accept item names (non-numeric, non-boolean values) or integers
python -m vehicle_sil_control --run <ID> operation 1 --json                  # query the exact run for recovery
python -m vehicle_sil_control run-until 500
python -m vehicle_sil_control step 10
python -m vehicle_sil_control speed 1        # real time; max for as fast as possible
python -m vehicle_sil_control watch --peer Body --count 10 --json
python -m vehicle_sil_control can --summary --json
python -m vehicle_sil_control can --network CAN1 --pgn 0xEC00 --json
python -m vehicle_sil_control can --latest --network CAN1 --codec raw.dbc --json
python -m vehicle_sil_control j1939 --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json
python -m vehicle_sil_control j1939 --detail 3 --codec CAN1=wide20.dbc --json
python -m vehicle_sil_control stop

# Offline timeline analysis (zero gRPC, python -S safe; binary .canlog loads vehicle_sil_can_log_c):
python -S -m vehicle_sil_control --version
python -S -m vehicle_sil_control timeline summary run.timeline.json
python -S -m vehicle_sil_control timeline window run.timeline.json --var Engine.engine.speed --around-failure --limit 50 --json
python -S -m vehicle_sil_control timeline stats run.timeline.json --participant Engine
python -S -m vehicle_sil_control timeline events run.timeline.json --level error
python -S -m vehicle_sil_control timeline can run.timeline.json --pgn 0xF004 --da-kind none --json
python -S -m vehicle_sil_control timeline can run.timeline.json --network CAN1 --id 0x100 --codec raw.dbc --json
python -S -m vehicle_sil_control timeline can run.timeline.canlog --summary --json
python -S -m vehicle_sil_control timeline can run.timeline.canlog --after-seq 500 --scan-limit-chunks 16 --json
python -S -m vehicle_sil_control timeline j1939 run.timeline.json --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json
python -S -m vehicle_sil_control timeline j1939 run.timeline.json --detail 3 --codec CAN1=wide20.dbc --json
python -S -m vehicle_sil_control timeline export run.timeline.json --format asc -o run.asc --network J1939_CAN --from-ms 100 --to-ms 500 --json
python -S -m vehicle_sil_control timeline diff before.timeline.json after.timeline.json --json
```

### CAN / J1939 and signal-decode capability matrix (4 data sources)

The four CAN observation/recording sources share the same wire-frame and J1939 codec semantics where backed by C++ `CanRingLog` / `.canlog`, with explicit capability boundaries where no binary ring log exists (see [gui.md](gui.md) for browser `/can` UI workflows and [CLI (live `can` / `j1939` and offline `timeline can` / `timeline j1939`)](j1939-codec.md#cli-live-can--j1939-and-offline-timeline-can--timeline-j1939) for a side-by-side GUI + CLI walkthrough):

| Capability | Managed live Run (`--record-can --control`) | Server-held saved recording (`.canlog` / verified `.timeline.json`) | External monitor (`vehicle_sil_launch monitor`) | Local inline timeline (`.timeline.json` without `can_log`) |
|---|---|---|---|---|
| **Raw CAN query / filter / `--latest`** | **Yes**: CLI `can` (query, `--summary`, `--buckets`, `--latest`), Python `Control`, GUI `/can` | **Yes**: CLI `timeline can` (`python -S`), `vehicle_sil_launch can-log`, Python `CanLogReader` / `Timeline`, GUI `/can` | **Raw tail only**: 4,000-frame in-memory trace in GUI `/can` (no `.canlog` / gRPC ring) | **Preview only**: inline `can_frames[]` (up to 10k/bus, 20k total) via `timeline can` (`python -S`) / GUI `/can` |
| **Reconstructed J1939 search (single + BAM + RTS/CTS)** | **Yes**: CLI `j1939`, Python `Control.query_can_j1939_messages()`, GUI `/can` J1939 mode | **Yes**: CLI `timeline j1939` (`python -S`), Python `CanLogReader.j1939_messages()` / `Timeline.can_j1939_messages()`, GUI `/can` J1939 mode | **No** (single-frame 29-bit ID decode only; no TP reassembly) | **No** (`timeline j1939` exits 1; single-frame 29-bit ID decode only) |
| **Single J1939 detail (full 1–1785 B payload + constituent raw frames)** | **Yes**: CLI `j1939 --detail <FIRST_SEQ>`, Python `Control.get_can_j1939_message_detail()`, GUI `/can` inspector (reports `evicted` / `partial_frames_evicted` if ring wrapped) | **Yes**: CLI `timeline j1939 --detail <FIRST_SEQ>`, Python `CanLogReader.j1939_message_detail()` / `Timeline.can_j1939_message_detail()`, GUI `/can` inspector | **No** | **No** |
| **Signal decode (`--codec` DBC/YAML/JSON, >8 B TP, 64-bit string raw, aborted suppression)** | **Yes** (Raw + J1939 via `CanCodecRegistry` / `/api/can-codecs/*`) | **Yes** (Raw + J1939 via `CanCodecRegistry` / `/api/can-codecs/*`) | **Raw CAN only** (`can_id` definitions; no reconstructed TP rows) | **Raw CAN only** (`timeline can --codec` / `CanCodecRegistry.decode_raw`; no reconstructed TP rows) |
| **ASC export + count & drop/loss report** | **No while running** (open ring; export once ended & saved as `.canlog`) | **Yes**: GUI `/can` (**Export ASC**, `POST /api/runs/{run_id}/can/exports`), CLI `timeline export --format asc` (`python -S`), Python `export_can_log()` + `AscWriter` | **No** (no `.canlog`) | **No** (`export_can_log` and GUI export require binary `can_log`) |

Known constraints:
- **Raw `can --pgn` vs reconstructed `j1939 --pgn`:** `can --pgn` and `timeline can --pgn` match the raw 29-bit CAN wire header PGN (so BAM/RTS-CTS frames appear under TP.CM `0xEC00` and TP.DT `0xEB00`), whereas `j1939 --pgn` and `timeline j1939 --pgn` match the reconstructed original payload PGN (e.g. `0x1FF20` or `0xEF00`).
- **Live ring retention vs offline files:** Live `can` / `j1939` queries operate on the active `CanRingLog` (requires `--record-can`; server caps `limit <= 2000` and `scan_limit_chunks <= 256`). If the ring wraps, `requested_evicted` and `retention.dropped_frames` report loss and `j1939 --detail` reports `evicted: true` or `partial_frames_evicted: true`.
- **Zero-gRPC offline boundary:** `python -S -m vehicle_sil_control --help`, `can --help`, `j1939 --help`, and all `timeline` subcommands import zero `grpc`; live `can` / `j1939` execute gRPC only after CLI flag validation succeeds.

## Errors

A failed call returns a gRPC status code. In Python, it raises the exception `ControlError`.

| `ControlError` member | Details |
|---|---|
| `code` | The gRPC status code. |
| `reason` | The word the server gave when it rejected the call with a reason (`vehicle-sil-reason` in the trailing metadata: `run-changed`, `run-required`, `scenario-running`, `outside-real-time`, `stop-changed`, and the other reasons of a time command that is not possible now) or a client-side verification failure (`stop-unverified`, `foreign-stop`, `stale-connection`, `missing-id`, `wrong-stop`, `wrong-sample-time`, `missing-sample`, `regression`, `invalid-sequence`, `future-pause`, `unsupported-grid`, etc.; see [Sample at a stop and wait for a condition](#sample-at-a-stop-and-wait-for-a-condition-sample-step_until-wait_until)). Empty otherwise. |

| Status code | Returned when |
|---|---|
| `INVALID_ARGUMENT` | An argument is wrong (a speed out of range, a step of 0 or less, more than 1024 names for `snapshot()`, or invalid CAN/J1939 filter/cursor/`max_keys`/`first_seq` arguments in `QueryCanFrames` / `GetCanBuckets` / `GetCanLatest` / `QueryCanJ1939Messages` / `GetCanJ1939MessageDetail`). |
| `FAILED_PRECONDITION` | The call is not possible now (`step` while not paused, `Stop` after the end, writes during a scenario before handover, a pause or another speed in a run that is connected outside and keeps real time), or it is for another run than the server's (`run-changed`) or names no run where the server requires one (`run-required`). The Python client also raises it for a server of another vehicle-sil release. |
| `UNAUTHENTICATED` / `PERMISSION_DENIED` | Missing/invalid bearer token (`UNAUTHENTICATED`) or insufficient role (`PERMISSION_DENIED`) when `--control-credentials` is enabled. |
| `CANCELLED` | The server closed while the call was waiting (`WaitPaused`, which is otherwise refused with `FAILED_PRECONDITION` and `not-running` once the simulation is over). |
| `DEADLINE_EXCEEDED` | The call's wall-clock deadline expired (for example `Control.watch(..., timeout=...)` or a slow RPC). |
| `RESOURCE_EXHAUSTED` | The response of `snapshot()` was larger than the limit of one message (4 MiB). |
| `UNIMPLEMENTED` | The address answers gRPC but is not a vehicle-sil Control Server (it has no such call). |
| `UNAVAILABLE` / `NOT_FOUND` | The server is unreachable or a peer keeps restarting during `values()` / `snapshot()` (`UNAVAILABLE`); `peer(name)` found no peer of that name (`NOT_FOUND`). |

Writes during a scenario (before an `after_scenario: "pause"` handover) have the `reason` `scenario-running`.

| Python exception or warning | Raised when |
|---|---|
| `ControlError` | A call failed (`code` and `reason` describe the failure). |
| `WriteError` | Subclass of `ControlError`; raised by `c.write()`, `c.low.submit_write()`, and `Operation.raise_for_status()` when a write fails or cannot be verified as applied (see `WriteError` below). |
| `LaunchError` | The launcher ended without printing a result, or the run ended before the awaited event arrived. |
| `ServeError` | Subclass of `LaunchError`; a resident `serve` command (`prepare`, `start`, `status`, `run_scenario`, `wait_scenario`) was refused or timed out, or the resident launcher failed at startup or ended unexpectedly (`reason` holds the refusal/failure code when available, such as `"trace-enabled"`, `"busy"`, `"scenarios-not-allowed"`, `"scenario-busy"`, or `"scenario-check-failed"`). |
| `TimelineError` | Subclass of `ValueError`; a timeline file could not be read, is not format 2, 3, or 4, has malformed structure, or received an invalid query argument. |
| `CanLogError`, `CanExportError`, `CanExportFormatError` | `CanLogError` (`ValueError` subclass) is raised on invalid/corrupt `.canlog` files, sidecar verification mismatches, or invalid CAN query arguments. `CanExportError` (`CanLogError` subclass) covers export validation, input/output alias rejection, and writer accounting mismatches; `CanExportFormatError` (`CanExportError` subclass) is raised when a frame cannot be represented in the target format under `on_unsupported="error"`. |
| `ControlWarning` | `peers()` was called while the server cannot read the simulation state. |

### Structured `WriteError` and recovery

`WriteError` (subclass of `ControlError`) preserves what happened and what is already known without hiding partial effects or triggering blind retries:

| `WriteError` attribute | Type / values | Meaning |
|---|---|---|
| `stage` | `"preflight"` \| `"submit"` \| `"queued"` \| `"advance"` \| `"stop"` \| `"done"` | Phase where the failure occurred. |
| `outcome` | `"not-sent"` \| `"refused"` \| `"reported"` \| `"unknown"` | Disposition at that stage (`"not-sent"` only before `Write` was sent; `"refused"` on explicit pre-acceptance refusal; `"reported"` on confirmed target failure; `"unknown"` when delivery, stop, or completion could not be verified). |
| `seq` | `int \| None` | Server-assigned operation sequence number once known, else `None`. |
| `operation` | `Operation \| None` | Last verified `Operation` matching `seq` (never overwritten by a mismatched `seq` or request), else `None`. |
| `failed` | `list[Target]` | Failing target entries for the failed stage (may be empty for `"not-sent"`, `"refused"`, or `"unknown"` — empty `failed` does not mean success). |
| `code`, `reason` | `grpc.StatusCode`, `str` | Inherited from `ControlError`; underlying transport/gRPC error is chained via `__cause__`. |

```python
from vehicle_sil_control import WriteError, ms

try:
    op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(10), timeout=2.0)
except WriteError as err:
    print(c.run, err.stage, err.outcome, err.seq, err.operation)
    if err.seq is not None:
        # Inspect the same run explicitly rather than blindly retrying:
        latest = c.low.operation(err.seq)
        print(latest)
    raise
```

- Never auto-retry a failed write blindly: once `stage` passes `"preflight"` (or `outcome == "unknown"`), some or all targets may already be queued or applied (and a later `Step`/`Resume` can still apply already-queued writes).
- If the run is still open and `err.seq is not None`, inspect its state on the **same run** via `c.low.operation(err.seq)` (or from CLI: `python -m vehicle_sil_control --run <ID> operation <SEQ>`). Never guess an unknown `seq` or switch runs. To re-run a failed test cleanly, start a new run.

## Limitations

| Topic | Limitation |
|---|---|
| Peers that time control (pause, step, speed) stops | Only peers synchronized in virtual time. Real-time peers keep running. |
| Lateness at a set speed | If the simulation falls behind real time, it does not try to catch up later. |
| Operations that do not exist | Reset, starting and restarting participants, and selecting CAN or LIN channels. |
| Runs the server covers | One run only. The server closes when the run ends. With `serve`, each run has a server of its own. |
| Value subscriptions | Latest value only. A newer value that arrives before the client reads replaces the older one. |

- When a run at a set speed falls behind, it keeps going at the set speed, shifted back by the lateness (see "How lateness is measured" in [internals/virtual-time.md](internals/virtual-time.md#how-lateness-is-measured)).
- Read participant failures from the result of the run (`Launch.wait()`, `RunHandle.wait()`). While the run is open, the simulation state shows them too (`failed_participant` and `failure_reason` of `watch(simulation=True)`; see [Simulation state](#simulation-state-watchsimulationtrue)). Once the simulation is over, a time call that is refused with `not-running` says who failed and why, but only until the server closes, soon after the run ends (see [When the run ends](#when-the-run-ends)).
- To record every raw CAN/J1939 frame without missing intermediate frames, use `spy::Scope::on_frame` or `ecu.can().on_frame()` in an `ecu_main` ECU (or `Peer::tap()` / `TapPort` when driving a `Peer` or `LocalBench` directly in-process; `TapPort` is not exposed on `Ecu`). Do not rely on SIL Kit `TraceSinks` for CAN: the bundled `PcapFile`/`PcapPipe` sinks are Ethernet-only and throw on CAN frames, and `Mdf4File` requires Vector's external `SilKitExtension_Mdf` extension, which is not bundled with vehicle-sil.

| Limit (server default) | Value |
|---|---|
| Writes in one `write()` | Up to 4096 |
| Peer names in one `snapshot()` | Up to 1024 |
| Waiting calls and subscriptions at the same time | Up to 256 in total |

## See also

| To find | See |
|---|---|
| Reading and writing values, and pausing and stepping time, step by step | [Read and write signals from outside](howto/operate-signals.md) |
| Connecting from another computer, step by step (including making certificates) | [Run on several computers](howto/multi-pc.md) |
| Details of the guarantees (when writes are applied, ordering, limits, threads) | [internals/control.md](internals/control.md) |
| Events and stdin commands | [simulation-events.md](simulation-events.md) |
| Timeline recording (`--timeline`) and JSON format | [timeline.md](timeline.md) |
| What clients can do during a scenario | "Watching variables during a run (`--control`)" in [scenario.md](scenario.md#watching-variables-during-a-run---control) |
| Viewing and changing values in a browser | [gui.md](gui.md) |
