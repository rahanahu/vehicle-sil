# Running a simulation (`vehicle_sil_launch run`)

[日本語](ja/simulation-run.md)

This reference describes what `vehicle_sil_launch run <file>` does and in which order, when it aborts and what it writes. It also covers `vehicle_sil_launch test`, which runs several scenarios in one command. For the list of arguments, see "Arguments and exit codes" in [simulation-config.md](simulation-config.md#arguments-and-exit-codes).

| To find | See |
|---|---|
| What `run` does and in which order | [How a run proceeds](#how-a-run-proceeds) |
| Keeping the choices of a run (variant, scenario, participants, connections, speed) in a file | [Request files](#request-files---request) |
| When a run aborts, and how timeouts are measured | [Abort conditions and timeouts](#abort-conditions-and-timeouts) |
| Whether ECU variables can be read and written (`control_link`) | [Connection to ECU variables](#connection-to-ecu-variables-control_link) |
| `speed`, and how lateness behind real time is measured | [Running at a set speed](#running-at-a-set-speed-speed) |
| Connecting a network to a real bus, and what happens when its bridge ends | [simulation-connect.md](simulation-connect.md) |
| Where each network can be connected on this computer | [`connections`](simulation-connect.md#where-a-network-can-be-connected-vehicle_sil_launch-connections) |
| The order in which participants are ended, Ctrl+C | [Stopping a run](#stopping-a-run), [Interrupting (Ctrl+C)](#interrupting-ctrlc) |
| Which addresses participants listen on, Windows Firewall | [Listen addresses](#listen-addresses) |
| Stderr, log files, the result table, the `code` of findings | [Output](#output) |
| Exit codes | [Exit codes](#exit-codes) |
| Keys of `run --json` | [JSON](#json-run---json) |
| Recording values, ECU events, and CAN frames to a timeline JSON file | [`--timeline`](timeline.md) |
| Seeing that file as a chart, and why a scenario failed | [Viewing a timeline file](timeline.md#viewing-a-timeline-file) |
| Recording cumulative Control Hub transport counters in a JSON file | [`--control-metrics`](#recording-control-hub-transport-metrics---control-metrics) |
| Running several scenarios on every variant | [`test`](#running-several-scenarios-vehicle_sil_launch-test) |
| Keeping one launcher process for sequential runs | [`serve`](#running-sequentially-in-one-launcher-vehicle_sil_launch-serve) |
| Observing participants, CAN topology and Metrics in Vector SIL Kit Dashboard | [`--external-registry`](#observing-runs-in-vector-sil-kit-dashboard---external-registry) |
| Passively monitoring CAN frames on an external loopback SIL Kit registry | [`monitor`](#passive-external-can-monitoring-vehicle_sil_launch-monitor) |
| Breaking changes and migration from v0.6.0 CLI usage | [Migrating from v0.6.0 CLI](#migrating-from-v060-cli) |

## How a run proceeds

| Stage | What `run` does |
|---|---|
| 1 | Runs the same check as `check`. |
| 2 | Starts the registry inside this process. |
| 3 | Runs the controller (participant name `SimulationController`) inside this process. |
| 4 | Starts each participant that is not disabled as a process of its own, in configuration file order. |
| 5 | Starts the simulation once all required participants have joined. |
| 6 | When the simulation ends, ends all participants and writes the result. |

Stage 1: If the check finds errors (with `--strict`, also warnings), `run` starts nothing, writes the check result and exits with code 1. For a configuration file with variants (`variants`), `run` checks the variant you select with `--variant <name>` and runs with that variant's executables, variable map and participants (see "Variants (`variants`, `--variant`)" in [simulation-config.md](simulation-config.md#variants-variants---variant)). If you omit `--variant`, `run` reports a usage error and starts nothing.

Stage 2: The registry address is `registry_uri`, or a free port on 127.0.0.1 if `registry_uri` is not set (with `--external-registry <uri>`, the launcher skips starting an in-process registry and connects the run to `<uri>/vsil-<id>`; see [Observing runs in Vector SIL Kit Dashboard (`--external-registry`)](#observing-runs-in-vector-sil-kit-dashboard---external-registry)). The first line on stderr gives that URI (`[vehicle_sil_launch] registry at silkit://127.0.0.1:<port>`). With `--control`, the Control Server starts before the registry and `run` writes the line `[vehicle_sil_launch] control server at <address>`.

Stage 3: The participants the simulation waits for (called "required participants" on this page) are those with `required: true` that are not disabled. The controller joins time synchronization with the time step (the configured or resolved `time_step_ms`). It holds each time step at its end and decides there on speed, pauses and single-steps. This applies at maximum speed too, which adds one synchronization per time step.

Stage 4: With `--connect`, `run` first starts the bridge of each connected network and waits until it runs (see [Connecting a bus outside](simulation-connect.md)). `run` does not start a `manual` participant; it prints the command that starts it. A participant that `run` starts gets the directory of the configuration file as its working directory and an empty stdin.

Stage 5: Before the start, `run` waits for the connection to the ECUs that expose variables (see [Waiting before the start](#waiting-before-the-start); normally there is no wait). With `--control` and `--start-paused`, every participant pauses before it starts the step at time 0, and the run waits for a `resume`, `step` or `run_until` command (see "Write before the start (`--start-paused`)" in [control-api.md](control-api.md#write-before-the-start---start-paused)). If `stop_at_ms` is set, the simulation stops when virtual time reaches it (in pure-SIL autonomous batch runs without a static scenario, steps starting at `stop_at_ms` are included and waited for before stopping). Otherwise it runs until a participant stops it, or until Ctrl+C.

Stage 6: For the order in which the participants are ended, see [Stopping a run](#stopping-a-run).

### Runs with a scenario (`--scenario`)

With `--scenario <file>`, `run` also checks the scenario. Once the simulation has started, `run` carries out the scenario steps and, by default (`after_scenario: "stop"`), stops the simulation when the scenario ends (see [scenario.md](scenario.md)).

| Item | With `--scenario` |
|---|---|
| The controller's time step | The same as the default with a set speed (`time_step_ms`, or a time step such that every ECU step starts at a controller step). |
| Values of parameters (`${name}`) | Can be overridden with `params` in the configuration file, `params` of the variant, `cases.<name>.params` via `--case <name>`, and `--param <name>=<value>`. |
| Scenario steps that use a variable the variant does not have (`absent: true`) | Skipped and shown in the result. |
| Scenario steps that use variables of a participant the variant disables | Also skipped and shown in the result. |
| After the scenario passes (`--after-scenario` / `after_scenario`) | Defaults to `"stop"`. Passing `--after-scenario pause` on `run` or `check` (or `"after_scenario": "pause"` in a `--request` file or `serve` inline `intent`) pauses the simulation atomically at the end controller step instead of stopping. |

A skipped step has `at_ms` null. If every checking step is skipped, the check reports the warning `scenario-nothing-checked` (see "Variants and parameters" in [scenario.md](scenario.md#variants-and-parameters)).

With `--after-scenario pause` / `"after_scenario": "pause"` (feature `scenario-handover`):

- When the scenario passes (including reaching `end_ms`, if set) without a concurrent stop or abort, the launcher pauses the simulation atomically at that controller step (`over_at_ms`), keeps the same Run and all ECU state, emits `state` with `handed_over: true` and `scenario_over_at_ms`, and holds paused even at `--speed max` until a `step`, `run_until`, or `resume` command arrives. With `--control`, `Write` and `ForgetPeer` unlock only once `handed_over` becomes `true` (see "While a scenario runs" in [control-api.md](control-api.md#while-a-scenario-runs)).
- If the scenario fails, ends `incomplete`, hits `stop_at_ms`, or receives a concurrent stop, handover does not occur (`handed_over` stays `false`, writes stay refused, and the run ends normally).
- Validation rules: `--after-scenario pause` (`"after_scenario": "pause"`) requires a scenario, cannot be combined with `stop_at_ms` (`--stop-at-ms`) or with static scenarios containing `start` or `stop` steps (rejected during `check` before launch), is rejected by `test`, requires `--stdin-commands` or `--control` in `run`, is refused under `--time-policy realtime` when connected outside (`outside-real-time`), and emits the note `outside-not-real-time` under `--time-policy free`. To override `"after_scenario": "pause"` from a `--request` file, pass `--after-scenario stop`.
- Individual ECU lifecycle notes: `scenario-peer` failures do not enter the `--record-after-fail-ms` passive tail; `scenario-first-step-unobserved` and `scenario-missing-sample` keep `incomplete` (`unfinished` step) across CLI, `run --json`, and Timeline JSON, distinct from ordinary `scenario-incomplete`; standby (`enabled: false`) ECUs remain disabled at startup and are prepared only when targeted by a scenario `start` step, while explicitly disabled (`--disable` / request `disable`) ECUs targeted by `start` or `stop` are rejected with `scenario-peer` without describing or starting them. Individual ECU start/stop operations (in scenarios and during free-run) require an automatic per-run loopback registry (omit `registry_uri` in `simulation.yaml` and `--external-registry`); when a run mode disables them, `check` (`scenario-peer`) and runtime individual `StopPeer` / `StartPeer` refusals (`unsupported-run`) name the concrete active reason(s).

### Runs with dynamic scenarios (`--allow-scenarios`)

With `--allow-scenarios` (or `"allow_scenarios": true` in a `--request` file or `serve` `intent`), a free-run can execute scenarios on demand during `phase: "running"` via stdin `{"command":"run_scenario",...}` commands (feature `dynamic-scenarios`).

- **Mutual exclusions and requirements**: Cannot be combined with `--scenario` / `"scenario"` (nor with `--case`, `--after-scenario pause`, or `--record-after-fail-ms`). In `run`, requires `--stdin-commands` (`serve [--once]` always reads stdin commands). Rejected by `test` (`--allow-scenarios` CLI and `"allow_scenarios": true` in `--request`). Allows `--param` without `--scenario` as run-level default parameters for dynamic scenarios. When started with `--start-paused`, `run_scenario` is refused with `not-set-up` while the simulation is held before step 0: `resume` first so the dynamic scenario can advance (a `step` leaves step-0 hold so `run_scenario` can be accepted, but keeps the simulation paused until resumed or stepped further).
- **Runtime effect**: Enables `--sample-every-step` on all enabled `describe: true` participants that declare an ECU step and support `sample-every-step`, without overriding an explicit `time_step_ms`. Dynamic scenarios do not record into `--timeline`.
- **Lifecycle and roll-up**: While a dynamic scenario runs, Control Server `Write` and `ForgetPeer` calls are refused with `scenario-running`, then unlocked automatically when `scenario_result` is emitted and the simulation continues in free-run (whether the scenario passed, failed, or ended `not-observed`). Findings from failed or incomplete dynamic scenarios appear in `findings[]` prefixed with `[scenario #<id>] `, each scenario entry is recorded in `result.scenarios[]`, any dynamic failure fails the run (`"failed"`, exit code 1), and an incomplete dynamic scenario on an otherwise clean stop or `stop_at_ms` completion makes the run `"incomplete"` (exit code 5).

### Free-run every-step sampling (`samples`)

In a free-run (no static `scenario`), `samples` in a `--request` file or `serve` `intent` selects which participants receive `--sample-every-step` (request JSON / `serve` `intent` only; no CLI flag).

- **Omitted (default)**: preserves the existing selection (`--record` with `--timeline`, and `--allow-scenarios`).
- **`"every_step"`**: passes `--sample-every-step` to every enabled, described, virtual-time participant that supports `sample-every-step`. Optional participants (`required: false`) are not promoted to required, and the controller's `time_step_ms` is unchanged.
- **Non-empty list of participant names**: adds `--sample-every-step` to the named participants (unioned with `record` + `--timeline` and `allow_scenarios`, deduplicated preserving first-seen order).
- **Pre-run rejections**: rejects an empty list `[]`, empty names, non-`"every_step"` strings, wrong types or `null`, combination with a static `scenario`, and `test`. Full checks also reject unknown (`samples-unknown-participant`), disabled (`samples-disabled-participant`), and unsupported (`samples-unsupported-participant`: `describe: false`, failed description, real-time / no virtual-time step, missing or incompatible control link, or missing `sample-every-step` in `--describe` `features`) participants.
- **`manual` participants**: the launcher includes `--sample-every-step` in the printed manual command line (and `participant_manual` event arguments). If the connected agent's effective `PeerInfo` reports `sample_period > 0` with `step <= 0` or `sample_period > step`, the launcher logs a diagnostic and emits the warning `sample-every-step-mismatch` (unless a static scenario already reports `scenario-not-observed`).

## Abort conditions and timeouts

### Before the start

| What happens | What `run` does | Finding |
|---|---|---|
| The process of a required participant ends | Abandons the start without waiting for `start_timeout_ms`. | `ended-before-start` |
| A required participant does not join within `start_timeout_ms` | Lists every participant that did not join and abandons the start. | `not-joined` |
| After all have joined, the process of a required participant ends while the run waits for the start | Abandons the start at once. | `ended-before-start` |
| After all have joined, a connection drops while the run waits for the start, with the process still running | Abandons the start at once. | `simulation-start` |
| After all have joined, the time limit for reaching the first step expires | Abandons the start; the message lists the participants that have not reached the first step and their states. | `simulation-start` |
| The bridge of `--connect` cannot be started, does not run within `start_timeout_ms`, or ends or leaves the simulation | Starts nothing more, or abandons the start at once. | `connect-failed` |

"Waits for the start" covers the wait for the ECUs that expose variables, and the pause before the step at time 0 with `--control` and `--start-paused`.

### During the run

| What happens | What `run` does | Finding |
|---|---|---|
| The process of a required participant ends with a nonzero exit code or by a signal | Aborts the simulation at once. | `participant-failed` |
| A required participant leaves the simulation in the Error state | Aborts at once. | `participant-failed` |
| A required participant leaves the simulation in another state | Coordinated runs: aborts if the simulation has not ended within 5 seconds. Pure-SIL managed standard virtual ECU runs without a static scenario (`stop_at_ms` set or unset): aborts at once (and if the participant exited with code `0` right as the run ended without confirmed SIL Kit `Shutdown`, fails after reaping while keeping the actual `end`/`simulation`). | `participant-failed` |
| A participant with `required: false` ends | Does not stop the simulation. | A warning for a nonzero exit code |
| The bridge of `--connect` ends, whatever its exit code | Aborts at once. | `connect-lost` |
| The run has not ended within the real time of `--timeout-ms` | Aborts. | `timeout` (error) |
| Virtual time does not advance for 10 seconds although the simulation is not paused | Writes one line to stderr and keeps waiting. | None |
| A coordinated participant stops the simulation before `stop_at_ms` | The run ends as it is (coordinated runs: runs with a static `--scenario`, external/network registry, `manual`, bridges/`--connect`, faults, real-time or non-standard participants). | `ended-before-stop-at` (note; not a failure, even with `--strict`) |

Whether a participant has left the simulation is decided from the controller's view. In pure-SIL runs without a static scenario where every enabled participant is a launcher-managed standard virtual-time ECU (`ecu_main` advertising `"autonomous-batch-start"`), the launcher starts them in autonomous batch mode regardless of whether `stop_at_ms` is set: they align their first step at `0 ms`, stop cleanly on controller shutdown, and an unexpected departure of a required ECU (such as external `SIGTERM` or unexpected exit `0`) aborts the run with `participant-failed` instead of ending the simulation with `ended-before-stop-at` (or, if it races with `stop_at_ms` or `Stop`, fails the run with `participant-failed` / `exit-code` while keeping the observed `end` and `simulation`). When `stop_at_ms` (`T`) is set in this mode, the controller includes ECU steps starting at `T` (for example, a 10 ms ECU runs 0..100 ms = 11 steps for `stop_at_ms: 100` and 0..90 ms = 10 steps for `stop_at_ms: 95`) while keeping reported virtual time and samples at `T`. Internally the controller synchronizes completion of `T` at `T + 1 ns`; if a participant schedules a step at exactly `T + 1 ns`, that extra step (and its side effects) can still run before shutdown. Once virtual time enters `T`, new time commands (`pause`, `resume`, `step`, `run_until`, `speed`) and new dynamic `run_scenario` commands are refused with `not-running` (without advancing `time_epoch`), while `stop` and interrupts remain accepted. Do not judge pass/fail from `simulation` (`reached_stop_at` vs `aborted`) alone—an unexpected departure near `T` can produce either depending on notification order; inspect `result` (`"failed"`) and `findings[]` (`participant` and `code`), and to detect runs that ended before `stop_at_ms`, compare `stop_at_ms` against reached virtual time (`timing.sim_ms`) rather than relying on `ended-before-stop-at` alone. When the simulation is aborted, the other ECUs still end on their own (exit code 0). The start does not wait for participants with `required: false` either.

While the simulation is paused, participant failures, stop requests and `--timeout-ms` are handled the same way.

In autonomous runs without an active scenario, individual mid-run start and restart target execution slots defined in the active run: standby slots configured with `enabled: false` (including the other participants defined in the vehicle configuration during a single-ECU initial run, which are kept as unprobed standby slots without starting at launch), or same-name restarts of ECUs whose previous process has been reaped (including the initial slot of a single-ECU run). This also supports manual runs connected to one or more external CAN buses under `--time-policy realtime` (local registry, simple CAN, managed described virtual-time ECUs; generated bridges stay outside synchronization and are not replaced mid-run—see [Starting and replacing SIL ECUs mid-run](simulation-connect.md#starting-and-replacing-sil-ecus-mid-run) for scope, wiring responsibility, and external-send warnings). Surviving ECUs continue without pausing, and a participant that fails mid-run startup is reaped locally so the same slot can be retried; however, frames may already have been sent externally before a failed or timed-out Start reports completion, and Start is never retried automatically. Standby slots control only start timing: once joined, failure of any SIL ECU (including a diagnostic ECU over SIL Kit) stops the entire Run, and heavy post-join initialization delays existing ECUs and other buses. Stopping the last live virtual ECU in a real-time locked run closes intake for individual peer operations and dynamic scenarios and ends the run, whereas pure-SIL runs without external time lock keep 0-ECU pause and mid-run rejoin. Requesting an undefined participant name that is not present in the active run's configuration is rejected without spawning a process or disrupting running ECUs. While a static or dynamic scenario is running, individual start and stop requests are refused (global stop remains accepted), and submitting a dynamic scenario while an individual start or stop is in progress is also refused until the operation finishes.

A scenario with a scheduled stop uses samples and write application times strictly before the stop. An already-open check can decide at the stop if its deadline falls there. A scenario cut short is `incomplete` (`run` exit 5) and counts as a failed case in `test`.

The host options `--participant-start-timeout-ms` (default 30000) and `--participant-stop-timeout-ms` (default 10000) set wall-clock waits.

### How `start_timeout_ms` is measured

`start_timeout_ms` limits the time until all required participants have joined.

| Case | How it is measured |
|---|---|
| From all joined to the first step | The remainder of `start_timeout_ms` is the limit (at least the time spent waiting for ECUs that expose variables + 1 second). |
| While paused before the step at time 0 with `--control` and `--start-paused` | Not counted. |
| After the run advances from that pause | `start_timeout_ms` applies again as the limit. |
| Until a required manual participant joins | No limit. |
| After everyone has joined, until the manual participants are ready for the first step | No limit. |
| Until the participants that `run` started have joined (in a run with manual participants) | `start_timeout_ms` is the limit. |
| After the manual participants are ready | `start_timeout_ms` is the limit. |

A manual participant is one that you start yourself (see [Starting a participant yourself](simulation-config.md#starting-a-participant-yourself-manual---manual)).

### How `--timeout-ms` is measured

With `--timeout-ms <ms>`, if the simulation has not ended `<ms>` of real time after it started, `run` aborts it and reports an error (`timeout`). By default there is no limit. Virtual-time `stop_at_ms` has no wall-clock limit: an ECU that hangs inside a step (including the final step at `stop_at_ms`) stops virtual time from advancing and never reaches shutdown, so use `--timeout-ms` in CI and similar settings.

| Case | How it is measured |
|---|---|
| A normal run | From the start of the simulation. |
| Time spent paused | Counted. |
| `--control` and `--start-paused` | From when the run pauses before the step at time 0 (the time spent paused counts too). |
| A run with a required manual participant | From when `run` starts waiting for the participants (see [Starting a participant yourself](simulation-config.md#starting-a-participant-yourself-manual---manual)). |

If the limit expires while the run is still paused by `--control` and `--start-paused`, `run` executes the step at time 0 and then aborts; the `timeout` message says that the run was paused before the first step. If the limit expires after the run has advanced, the message says how many ms of that time the run was paused.

### Message when virtual time stops advancing

If virtual time does not advance for 10 seconds during a run that is not paused, `run` writes a line of this form:

```text
[vehicle_sil_launch] virtual time has not advanced for 10 s (at t=<ms> ms, not paused): ...
```

The line lists the possible causes (a participant on another computer lost its network, a debugger holds a process, a process hangs inside a step) and mentions `--timeout-ms`. If virtual time still does not advance, the line is written again at 60 seconds and at 10 minutes. When virtual time advances again, `run` writes `virtual time advances again: it stood still for <s> s at t=<ms> ms`.

`run` does not abort; it keeps waiting. The line is not a finding (in `serve [--once]`, it is a `log` event). With a set speed, the time counts from the deadline of the time step; time spent waiting for the deadline at a slow speed does not count.

When a network goes down, SIL Kit takes a long time to notice that the connection has dropped (more than 10 minutes on Linux).

## Connection to ECU variables (`control_link`)

On top of the controller participant, `vehicle_sil_launch run` hosts the side that reads and writes ECU variables (`vehicle_sil::control::Hub` and `vehicle_sil::control_silkit::HubTransport`). An ECU built with `ecu_main` connects to it on its own, through SIL Kit publish/subscribe (see "Exposing variables (`--registry-uri`)" in [ecu-executable.md](ecu-executable.md#exposing-variables---registry-uri)). Every ECU has `ecu.connected`, so an ECU that declares no variables connects too. The configuration file needs nothing for this, and gRPC is not used. For how it works and what it guarantees, see "Transport over SIL Kit (`vehicle_sil::control_silkit`)" in [internals/control.md](internals/control.md#transport-over-sil-kit-vehicle_silcontrol_silkit).

The Hub inside `vehicle_sil_launch` uses this connection. With `run --control <address>` (only in builds with the Control Server), the Hub is exposed to clients (Python, CLI, GUI) as the gRPC Control API. For its use, see "Connect to the launcher" in [control-api.md](control-api.md#connect-to-the-launcher).

Whether an ECU exposes variables shows in the `--describe` output of its executable (`control`: the transport and the version of the message format; see "JSON format" in [ecu-executable.md](ecu-executable.md#json-format)). This lets the check find ECUs that do not expose variables and ECUs with a different version before the run.

If the configuration file has `participants[].variables` (a variable map), that participant's variables are read and written with the names and values after mapping (see [Matching variable names and values](simulation-config.md#matching-variable-names-and-values-variables)). Scenarios and Control API clients see only the mapped names and values.

### Connection state (`state`)

Each participant has one of 5 connection states. The state appears in `participants[].control_link` of the result and in the event `control_link`. It is the state at the moment the simulation started and is not updated when the state changes later. For a participant whose hello `run` does not wait for (see [Waiting before the start](#waiting-before-the-start)), it is the state just after the start, when every participant is at its first step.

| `state` | Meaning | Reading and writing variables | Finding |
|---|---|---|---|
| `connected` | `run` received hello, and a reply saying that the ECU can take commands | Possible | None |
| `no_hello` | The `--describe` output says that the ECU exposes variables, but no hello (or reply) arrived in time | Not possible in this run | Warning `control-link-no-hello` (run finding) |
| `version_mismatch` | The version of the message format differs from that of `vehicle_sil_launch` | Not possible in this run | Warning `control-link-version` |
| `not_offered` | The ECU has variables, but its `--describe` output says that it does not expose them (`--no-control`, or an older vehicle-sil executable without `control`) | Not possible | Note `control-link-not-offered` (check finding) |
| `none` | Nothing to connect to (an older vehicle-sil executable without variables, `describe: false`) | Not possible | None |

- For `version_mismatch`, the version comes from the `--describe` output or from the received hello. If the `--describe` output reveals the mismatch, it is a check finding; if only the hello reveals it, it is a run finding.
- `run` does not wait for a `not_offered` ECU.
- A participant whose `--describe` output does not offer variables but that sends hello is `connected`.
- The simulation runs in every state (with `--strict`, warnings are failures).
- `vehicle_sil_launch` reads and writes the variables only of ECU executables whose message format version is its own. An ECU built with vehicle-sil 0.1.0 under a newer launcher, or a newer ECU under the launcher of 0.1.0, takes part in the simulation, but its variables cannot be read or written; the check reports `control-link-version`.

### Waiting before the start

Once all required participants have joined, they all wait before the first step. During that wait, `run` waits for hello and the reply "can take commands" from every ECU that meets all of these conditions:

- Its `--describe` output says that it has a connection to its variables, with the same version as `vehicle_sil_launch`. This includes an ECU without variables: `run` reads the counts of its networks over the same connection.
- It is required and not disabled.

`run` does not wait for a `describe: false` participant, because it cannot know whether that participant has such a connection. If its hello arrives after the start, `control_link` stays `none`, and the entries of its `variables` map that do not match are still reported (`variable-map-not-applied`).

Because of the order in which SIL Kit connects participants, hello has normally arrived before this wait starts, so there is normally no wait. `run` waits, for up to 5000 ms, only when an ECU that says it has the connection has not sent hello. A Ctrl+C or a stop command during the wait ends it. If all participants joined just before the `start_timeout_ms` deadline, this wait can extend past `start_timeout_ms`.

### Guarantees during the run

When time is paused (`--start-paused`, `pause`, after a `step`), `run` has received the values and write results of every ECU step that started before the paused virtual time P. Those of the steps that start exactly at P arrive while the simulation is paused. If a message arrives later than this guarantee allows, `run` reports the warning `control-link-late-values`. This does not happen with ECUs built with `ecu_main`. The count is in `control_link.late_messages` of the result.

A participant that joins after the start (`required: false`, a real-time `Peer` that you started yourself, a restart under the same name) accepts writes once `run` has received its hello and then its reply "can take commands" (normally an instant later). Writes before that are not sent; they complete as Invalid at once. The same applies to writes to a participant that has started to leave the simulation (its lifecycle has started to stop, or it failed).

### Traffic and authentication

Values are not thinned out. An ECU sends all its variables every `sample_period` of its Agent (default: 10 ms of virtual time). The traffic grows with more ECUs, more variables and a higher speed. If the load is too high, increase the ECU's `sample_period`. In a run with a scenario, the ECUs whose values the scenario reads send after every ECU step instead, whatever their `sample_period` (see "How often the ECUs send their values" in [scenario.md](scenario.md#how-often-the-ecus-send-their-values-samples)).

There is no authentication between the ECUs and `vehicle_sil_launch`. Anyone who can join the registry can write ECU variables, in the same way as they can send frames on the bus. By default, the registry listens only on 127.0.0.1.

## Running at a set speed (`speed`)

With `speed` in a request file or `run --speed`, the controller paces virtual time to real time at every time step (`time_step_ms`). With `speed: 1`, 1000 ms of virtual time takes at least 1000 ms of real time. Use a set speed to run together with devices that work in real time, or when a person operates the simulation while watching a screen.

Pacing only adds waits, so it never makes the simulation faster than its slowest participant. At maximum speed (`max`), there is no pacing and no lateness is counted.

A run that is connected outside the simulation (`--connect`, or an enabled `role: bridge` participant) goes at speed 1 whatever speed is set here, unless you pass `--time-policy free` (see [Time of a run that is connected outside](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)).

Real-time devices do not wait for the simulation. When the simulation falls behind real time, the devices see different results. That is why `run` measures lateness with the definitions below and reports it.

### Definition of lateness

| Term | Meaning |
|---|---|
| Deadline | The real time at which a time step (the controller step that starts at virtual time T) may start at the earliest |
| Lateness | The real time at which the time step actually started, minus its deadline (0 if negative) |
| Late time step | A time step whose lateness exceeds `late_tolerance_ms` (default: 10 ms of real time) |
| Slip | The lateness of a late time step (the total is `slipped_ms`) |

The deadline is "base real time + (T − base virtual time) ÷ speed". The base is taken at the first time step and taken again at every resume. If the speed changes from one number to another during the run, the deadline of the next time step does not move. No time step starts before its deadline.

A time step starts when the controller has released the previous time step and knows that every participant step that starts before this time step has finished. Lateness includes any delay in the controller itself waking up, because devices cannot tell the difference.

After a late time step, the simulation does not try to catch up. That time step becomes the new base, and the simulation proceeds at the set speed from there. All later virtual time stays shifted later by that lateness. Lateness within the tolerance does not change the base, so the next time step makes it up naturally.

Counting runs from the time step after the base was taken to the last time step (including the time step of `stop_at_ms`).

| Case | How it is counted |
|---|---|
| A time step that is past its deadline but has not started yet | Counted with its lateness so far. |
| The run ends by timeout, failure or stop while a participant is stuck | That lateness stays in the result. |
| Time spent paused | Not counted. |
| While at maximum speed (`max`) | No time step is late. |
| A time step that was already past its deadline when the speed was set to maximum | It keeps the lateness it had, and is counted once, when it starts (real time spent at maximum speed is not added to its lateness). |
| The speed is set back to a number before that time step starts | The deadline of that time step is "the time of the change − the kept lateness". |

### What real-time devices see when the run falls behind

If a time step is 490 ms late, every later message comes out 490 ms late. The period does not change (a 10 ms message still comes out every 10 ms). The simulation does not catch up, because catching up would release the backlog (about 49 periods of messages in this example) within a few ms, which would upset the receivers' period and timeout checks.

The number of late time steps is the number of times lateness occurred. One slow step, however long, is 1 late time step. A simulation whose ECU steps never keep up with real time keeps slipping. `slipped_ms` and `actual_speed` show how far behind the whole run fell (the real time taken is never shorter than virtual time ÷ speed + `slipped_ms`).

The lateness of a single time step (`max_late_ms`) can be reported larger than it really was. When a participant finishes a step and immediately enters the next one, the controller learns that the step finished only after the next step. The controller learns it late by that amount (at most the real time that participant takes for 1 step). The value is never reported smaller than the real lateness.

So, for an ECU whose step computation repeatedly exceeds the real time available for a step (step size ÷ speed), the effective tolerance shrinks by the computation time of the next step. When the overestimated lateness exceeds the tolerance, the time step becomes late and the base is taken again, so from then on the run really is shifted by that amount. With such ECUs, set `late_tolerance_ms` to roughly "the time the devices can wait + the computation time of 1 ECU step".

### Time steps and ECU steps

Pacing happens only at time step boundaries. An ECU step that starts at virtual time T runs at the deadline of the first time step at or after T. Steps that start between time steps run together at the deadline of the next time step. They run later than the real time that corresponds to T, and never earlier.

This delay is at most "time step − (greatest common divisor of the time step and the ECU step size)". It is not counted as lateness. It is in `step_delay_ms` of `timing` in the result.

| Time step | ECU step size | Maximum delay |
|---|---|---|
| 10 ms | 1 ms | 9 ms |
| 10 ms | 15 ms | 5 ms |
| 10 ms | A multiple of the time step | 0 |

The automatic step is the greatest common divisor of 10 ms, the active ECU periods reported by `--describe` and the requested stop time, when supplied. Speed and scenario selection do not change it.

| ECU step sizes | Time step |
|---|---|
| 10 ms and 5 ms | 5 ms |
| 4 ms and 6 ms | 2 ms |
| Only 20 ms | 10 ms |
| A participant whose step size is unknown (`describe: false`) is present | 1 ms |
| The greatest common divisor is not a multiple of 1 ms | 1 ms |

If you set `time_step_ms`, that value is used. With a set speed, if ECU steps do not start at time step boundaries, the warning `coarse-time-step` is reported. The warning says by how many ms at most the steps are delayed and bunched together, and what value to write.

Both `check` and `run` report timing warnings for the requested speed. A run that starts at maximum speed can report the warning when a later speed command starts pacing.

With 5 ms and 10 ms ECU periods and a stop time of 1003 ms, an automatic step resolves to 1 ms and the run stops at exactly 1003 ms. With `time_step_ms: 5`, the launcher reports `stop-not-on-step` before startup.


### How fast a run can go

Estimate the speed before you build the ECUs, and check it after. The real time that 1 second of virtual time takes is roughly the sum of three parts.

| Part | What it depends on |
|---|---|
| Base cost | Time synchronization. It grows with the number of participants and with smaller ECU steps and time steps. |
| Computation of the slowest ECU | At each ECU step, the computation of the ECU that takes longest in that step, added up over the steps of 1 second. ECUs compute in parallel, so only the slowest one of each step is added. |
| Scenario writes | The writes of the scenario in that second (see below). |

The speed you can reach is roughly 1 second ÷ that real time. Speed 1 needs it to stay below 1 second.

To measure the base cost, run the same number of participants with the same step sizes, using light ECUs (for example the ECU of the template), at `--speed max` and without a scenario. From `timing` in the JSON result (`run --json`), the real time of 1 second of virtual time is `wall_ms` ÷ `sim_ms` × 1000 ms. Once the real ECUs exist, run the same configuration at `--speed max`. The `actual_speed` of that run is the highest speed this computer can be set to for that configuration. Trust the measurement over the estimate.

With many participants, the CPU can enter a power-saving state while it waits for the other ECUs, and the time to leave that state, or the difference between kinds of cores (performance and efficiency cores), can make the real time 10 to 50 percent longer than the estimate. It depends on the power settings of the PC and the OS (use a high-performance profile). This is a property of the computer, and it is the same where you really use the simulation. Check the speed on the PC you will use.

The scenario's writes for one time are sent together, and the run waits once for the ECUs to receive them. A time with more writes, or with more ECUs that receive them, takes longer. An ECU that a condition (`expect` and similar) reads sends its values at every one of its steps. If the speed is not enough, write less often, or reduce the ECUs that conditions read.

### Lateness warnings and what to do

If there is even 1 late time step, the warning `behind-real-time` is reported (a failure with `--strict`). The counts are in `timing` of the result, in the `time:` line of the human-readable output and in the `time` events of `serve [--once]`.

When the run falls behind, lower the speed or look for the cause.

| Cause | Fix |
|---|---|
| An ECU has a heavy computation in one step | Make that step lighter (a larger step size does not reduce lateness if a single step is heavy). |
| Many ECUs with small steps cause many synchronizations | Increase the ECU step sizes and `time_step_ms`. |
| You do not know which participant is slow | Disable the ECUs one at a time (`--disable`) and compare. To see whether the speed is reachable at all, see [How fast a run can go](#how-fast-a-run-can-go). |

`vehicle_sil_launch` does not know which participant is slow, because SIL Kit does not tell the controller how long each participant's step took.

The default `late_tolerance_ms` of 10 ms was chosen to be well below the timeouts of real-time devices and well above the jitter of OS timers. It is a length of real time and does not depend on the time step or the speed. Change it to match how long the devices can wait.

### Pausing, stepping and changing speed

Pause, single-step and change the speed during a run with stdin commands and with calls from Control Server (`--control`) clients (see [Stdin commands](simulation-events.md#stdin-commands-run---stdin-commands)).

`run --start-paused` pauses at virtual time 0 once all participants have joined, and waits for `resume` or `step`. Use it with `--stdin-commands` or `--control`.

| Options given with it | Where the run pauses |
|---|---|
| Only `--stdin-commands` | After it has executed the step at time 0. |
| `--control` | Before the step at time 0. |

In a run with a scenario (`--scenario`), these commands and calls are accepted too, and they do not change the result of the scenario: it writes and checks by virtual time alone (see "Watching variables during a run (`--control`)" in [scenario.md](scenario.md#watching-variables-during-a-run---control)). `--start-paused` cannot be combined with `--scenario`.

With `--connect`, the devices on the real bus do not stop or change speed with the simulation: `--start-paused` and a `--speed` other than 1 are refused unless you pass `--time-policy free`, and so are the commands that pause, step or change the speed while the run lasts (see [Time of a run that is connected outside](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)).

## Connecting a bus outside (`--connect`)

The full reference for `--connect`, `--time-policy`, bridge lifecycle, frame counts (`outside[]`), link/bus states, shared devices, and `vehicle_sil_launch connections` (`connections --json`) has moved to [simulation-connect.md](simulation-connect.md).

- Start bridges before ECUs as `bridge.<network>` and abort on `connect-failed` / `connect-lost` → [simulation-connect.md](simulation-connect.md)
- Keep real time (`realtime`) or unlock virtual time (`--time-policy free`) → [Time of a run that is connected outside (`--time-policy`)](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)
- List usable interfaces/channels on this computer (`vehicle_sil_launch connections`) → [Where a network can be connected (`vehicle_sil_launch connections`)](simulation-connect.md#where-a-network-can-be-connected-vehicle_sil_launch-connections)
- Inspect frame counts, link/bus health findings, and shared-device behavior → [Counting the frames to and from the bus](simulation-connect.md#counting-the-frames-to-and-from-the-bus), [The state of the link and the bus](simulation-connect.md#the-state-of-the-link-and-the-bus), [A device that another run uses too](simulation-connect.md#a-device-that-another-run-uses-too)

## Request files (`--request`)

A request file says what to run: the variant, the scenario and its parameters, the participants to leave out or to start by hand, where the networks are connected outside, and the speed. `check` and `run` read it with `--request <file>`; `connections --request <file>` says before a run whether its targets are there and can be used on this computer (see [Where a network can be connected](simulation-connect.md#where-a-network-can-be-connected-vehicle_sil_launch-connections)). Put into it what stays the same on one computer or for one kind of run (for example, the adapters of a test bench), and keep the configuration file the same for everyone.

For example, a test bench whose configuration file has the networks `ETH_EXT` and `CAN1` (with a configuration file that has neither, such as the example's, `check` notes both as unused and connects nothing):

```json
{
  "vehicle_sil_run_request": 1,
  "connect": { "ETH_EXT": "enp3s0", "CAN1": "physical:1" }
}
```

```sh
vehicle_sil_launch run simulation.yaml                                           # SIL Kit only
vehicle_sil_launch check --request bench.json simulation.yaml                    # what the next line would run
vehicle_sil_launch run --request bench.json simulation.yaml                      # connected as bench.json says
vehicle_sil_launch run --request bench.json --connect CAN1=none simulation.yaml  # this run: CAN1 on SIL Kit only
```

- An argument wins over the file, field by field (see [Arguments together with a request file](#arguments-together-with-a-request-file)).
- The launcher reads only the file that `--request` names. It never looks for one: not next to the configuration file, not in the working directory or the home directory, and not through an environment variable.
- `check --request` judges the same request as `run --request`, the speed, `start_paused`, and `after_scenario` for the [time lock](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy) included (as well as checking that `after_scenario: "pause"` has a scenario and no `stop_at_ms`). Check first, then run. One rule is left to `run`: that `start_paused` and `after_scenario: "pause"` need `--stdin-commands` or `--control`, which are arguments of `run` only.
- `test` accepts a request file with shared execution settings (`variant`, `params`, `disable`, `enable`, `connect`, `time_policy`, `speed`, `strict`, `stop_at_ms`, `late_tolerance_ms`) and harmless default values (`start_paused: false`, `after_scenario: "stop"`, `record: []`, `record_events: false`, `record_can: false`, `manual: []`). Batch-incompatible settings (`scenario`, `case`, non-empty `manual`, `start_paused: true`, `after_scenario: "pause"`, `samples`, non-empty `record`, `record_after_fail_ms`, `record_events: true`, `record_can: true`) are rejected with a usage error (exit code 4). CLI arguments override request fields (including `--strict=false`, `--time-policy realtime`, `--variant`, `--param`, `--disable`/`--enable`, `--stop-at-ms`). Unused parameters from `--request` emit the note `request-params-unused` (while unused CLI `--param` remains a usage error).
- Write the file as JSON. The launcher may read a looser form, but that is no promise: the schema and the other tools that read the file take JSON only.
- A mistake in the file (an unknown key, a key written twice, a value of the wrong type, `null`, another version) is a usage error (exit code 4) that names the file and the line; nothing is checked or started. Leave a key out to not set it.
- The JSON Schema is [schema/run-request.schema.json](../schema/run-request.schema.json). An editor completes and checks a file that names it in `"$schema"`.
- What the caller of the launcher decides is not in the file: the configuration file, `--log-dir`, `--timeline`, `--timeout-ms`, `--control`, `--stdin-commands` and `--json` are arguments only.
- `examples/ecu_main/requests/throttle_step.json` is a request file of the example: `vehicle_sil_launch run --request requests/throttle_step.json simulation.yaml`.

### Keys of a request file

| Key | Value | The same as |
|---|---|---|
| `vehicle_sil_run_request` | `1` (required) | |
| `$schema` | The path or URL of the schema, for an editor. The launcher skips it. | |
| `variant` | A text | `--variant` |
| `params` | A mapping of parameter names to values (a number, `true` or `false`, or a text). Used when a static or dynamic scenario runs. | `--param` |
| `scenario` | The path of the scenario file. A relative path is from the directory of the configuration file. | `--scenario` |
| `case` | The named case of the scenario (its `cases:`) to check or run. Requires `scenario`. | `--case` |
| `allow_scenarios` | `true` or `false` (default `false`). Allows dynamic `run_scenario` stdin commands during free-run. Cannot be combined with `scenario`; `run` needs `--stdin-commands`. | `--allow-scenarios[=true\|false]` |
| `samples` | Free-run every-step sampling: `"every_step"` (all enabled, described, supporting virtual-time participants without promoting optional participants or changing `time_step_ms`) or a non-empty list of participant names (unioned with `record` + `--timeline` and `allow_scenarios`). Cannot be combined with `scenario` or `test`; omit to keep the default selection. | Request JSON / `serve` `intent` only (no CLI flag) |
| `disable` | A list of participant names | `--disable` |
| `enable` | A list of participant names | `--enable` |
| `manual` | A list of participant names | `--manual` |
| `connect` | Maps a network name to its target string or, for Ethernet, an object with optional `physical` and `virtual` target strings. Use `"none"` for SIL Kit only. | `--connect`, `--connect-virtual` |
| `expect_xl` | Optional mapping of every Vector XL network in `connect` to the selected channel's `[hw_type, hw_index, serial, hw_channel]` (four unsigned 32-bit integers, including serial 0). Each network must exist and use a distinct channel. The bridge checks this identity before opening the port. With this mapping, `--connect` cannot replace a pinned target or add another XL target. | — |
| `time_policy` | `"realtime"` or `"free"` | `--time-policy` |
| `speed` | A number from 0.000001 to 1000000, or `"max"` | `--speed` |
| `start_paused` | `true` or `false`. `run` also needs `--stdin-commands` or `--control`, a way to go on. | `--start-paused[=true\|false]` |
| `stop_at_ms` | Virtual stop time (an integer from 1 to 10^12 ms). Omit for no automatic stop. | `--stop-at-ms` |
| `late_tolerance_ms` | Wall-clock lateness tolerance (an integer from 0 to 10^12 ms). Defaults to 10 ms. | Request JSON / `serve` `intent` only (no CLI flag) |
| `strict` | `true` or `false` | `--strict[=true\|false]` |
| `after_scenario` | `"stop"` (default: end when scenario finishes) or `"pause"` (pause at scenario pass for manual handover; requires `scenario`, cannot be combined with `stop_at_ms`, and `run` needs `--stdin-commands` or `--control`) | `--after-scenario` |
| `record` | A list of `"<participant>.<variable>"` names to sample and record into the `--timeline` file without affecting scenario verdicts | `--record` |
| `record_after_fail_ms` | Virtual-time post-failure tail duration (an integer from 1 to 600000 ms) to continue passive sample recording into `--timeline` after a normal assertion or wait-timeout failure. Requires `scenario`. | `--record-after-fail-ms` |
| `record_events` | `true` or `false`. Opts in to bounded recording of virtual-timestamped structured ECU events (`Ecu::log()` / `control::Agent::log()`) into `--timeline` (`events[]`). Raw `stdout`/`stderr` pipes remain wall-clock only and are not included. | `--record-events[=true\|false]` |
| `record_can` | `true` or `false`. Opts in to bounded recording of virtual-timestamped CAN frames via passive RX-only SIL Kit CAN observers into `--timeline` (`can_frames[]`, plus the sibling `.canlog` binary ring log) and live Control Server / event streams. Grounded virtual timestamps apply to time-synchronized participants; frames arriving with `timestamp < 0` (e.g. before the controller's first step) are dropped and counted instead of fabricating a timestamp, while once virtual time is running (`t >= 0`), SIL Kit stamps unsynchronized/bridge senders with the controller's current virtual step time. | `--record-can[=true\|false]` |
| `can_max_bytes` | Byte budget (`65536..4294967296`, default `67108864` = 64 MiB) for the C++ binary CAN ring buffer and sibling `.canlog` file. Requires `record_can: true` (refused on `test`). | `--can-max-bytes` |
| `faults` | Array of selective CAN communication fault rules (`network`, `participant`, optional `controller`, `direction`: `"tx"`/`"rx"`/`"both"`, `from_ms`, `until_ms`). Combined with rules from `simulation.yaml` and the scenario file for the run. | Request JSON / `serve` `intent` only (no CLI flag) |

### Arguments together with a request file

An argument wins over the file, field by field (including bidirectional overrides via `--flag=false`, `--after-scenario stop`, and `--time-policy realtime`).

| Key | With an argument for the same thing |
|---|---|
| `variant`, `scenario`, `case`, `speed`, `time_policy`, `stop_at_ms`, `after_scenario`, `record_after_fail_ms`, `can_max_bytes` | The argument replaces the file's value (for example, `--after-scenario stop` overrides `"after_scenario": "pause"` and `--time-policy realtime` overrides `"time_policy": "free"`). |
| `start_paused`, `strict`, `record_events`, `record_can`, `allow_scenarios` | Bidirectional override: `--<flag>` or `--<flag>=true` turns it on, and `--<flag>=false` turns it off even if the request file sets `true` (for example, `--strict=false`, `--start-paused=false`, `--record-events=false`, `--record-can=false`, `--allow-scenarios=false`). |
| `connect` | The CLI options `--connect` and `--connect-virtual` replace the complete saved selection for the named network. `--connect <network>=none` alone clears both interfaces for this run. |
| `params` | By name: `--param <name>=<value>` replaces the file's value of that parameter. The others stay; their `from` in the check JSON is `request_file`. |
| `disable`, `enable`, `manual` | The names of the file and of the arguments add up. Where they disagree about a name (the file's `disable` and `--enable`, the file's `enable` or `manual` and `--disable`, the file's `disable` and `--manual`), the argument wins. |
| `record` | The variable names of the file come first, followed by `--record` arguments, deduplicated while preserving first-seen order. |

No argument takes away the file's `scenario` or one of its `params` (`--scenario` and `--param` only replace them): for a run without them, use a request file that does not have them. `late_tolerance_ms`, `samples`, and `faults` have no CLI options and are set only in the request file or `serve` `intent` (`faults` can also be declared in `simulation.yaml` and scenario files).

Where a request file differs from the arguments:

| Case | Arguments | Request file |
|---|---|---|
| A relative scenario path | From the working directory | From the directory of the configuration file |
| A network to connect that the configuration file does not have | The error `connect-network` | The note `connect-network-unused`; the network is left out (one file serves several configuration files) |
| A parameter that the scenario does not have | Usage error | Usage error if the file names the scenario itself (`params idle_rmp in bench.json: …`). Otherwise (the scenario is from `--scenario`, which replaces the file's) ignored, with the note `request-params-unused` (one file serves several scenarios) |
| Parameters without a scenario | Usage error | Ignored, with the note `request-params-unused` (one file serves runs with and without a scenario) |
| Recording options (`record`, `record_after_fail_ms`, `record_events`, `record_can`, `can_max_bytes`) on `run` without `--timeline` | Usage error (exit code 4; `--record-can` / `--can-max-bytes` are accepted without `--timeline` when `--control` is given, and `--record-events=false` / `--record-can=false` do not trigger it) | Allowed; emits the note `request-record-unused` (omitted for `record_can` / `can_max_bytes` when `--control` is given; never fails `--strict`, and never emitted by `check`) |

A participant in `disable`, `enable` or `manual` that the configuration file does not have is a usage error from the file too, as it is from an argument; the message names the key and the file (`manual Engine in bench.json: …`).

A message about a value from the file names the key and the file, not an option: `speed 5 in bench.json is refused`. To run without a network that the file connects, the message says to take it out of `connect` in the file or to pass `--connect <network>=none`. With `"time_policy": "free"` in the file, the notes `outside-not-real-time` name the file too, because the file lifts the time lock for everyone who uses it (see [Time of a run that is connected outside](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)).

## Selective CAN fault injection

When a run declares one or more CAN fault rules (combining `faults` from `simulation.yaml`, the scenario file, and the request file / `serve` `intent`), the launcher automatically starts `vehicle_sil_can_bus_simulator` as a per-run coordinated participant and records per-rule results in `--timeline` (`faults[]`, see [timeline.md](timeline.md)) and Events v4 (`"fault"` events, see [simulation-events.md](simulation-events.md)). Runs with no fault rules do not start `vehicle_sil_can_bus_simulator`.

During a run, you can also disconnect or reconnect a single bus `<net>` (CAN, LIN, or Ethernet) and direction on an ECU by writing `false` / `true` to its built-in Control variables `ecu.bus.<net>.connected` (`both`), `ecu.bus.<net>.tx`, or `ecu.bus.<net>.rx` through scenario `steps:` (`set:`, including conditionally after `wait_until`), the Python Control SDK, or the browser GUI's normal variable controls (see "Built-in bus connection variables" in [ecu-executable.md](ecu-executable.md#built-in-bus-connection-variables)).

### Choosing between bus-level `faults` and ECU-side gates

| Aspect | Bus-level `faults` (`vehicle_sil_can_bus_simulator`) | Per-bus ECU gate (`ecu.bus.<net>.{connected,tx,rx}`) | Whole-ECU disconnect (`ecu.connected`) |
|---|---|---|---|
| Target buses | CAN only (network, participant, optional controller) | Single bus `<net>` on CAN, LIN, or Ethernet | All buses of the ECU at once |
| How it is triggered | Fixed virtual-time intervals `[from_ms, until_ms)` declared before the run | Dynamic during the run: scenario `steps:` `set:` (including after `wait_until`), Python SDK, or GUI variable controls | Dynamic during the run: scenario `steps:` `set:`, Python SDK, or GUI variable controls |
| Starts `vehicle_sil_can_bus_simulator` | Yes (per run) | No | No |
| Cut interval for `T1` → `T2` | `[T1, T2)` at simulated wire time (`step_sim` boundaries) | Symmetric `[T1, T2)` for both TX and RX (applied before port receive in step `T`) | TX: `[T1, T2)`, RX: `(T1, T2]` (applied after port receive in step `T`) |
| J1939 `announce_again()` on reconnect | No | No | Yes (controlled by `NetworkOptions::on_reconnect`) |
| Non-`ecu_main` / `--no-control` participants | Supported | Requires Control link | Requires Control link |

### TX confirmation and transmit buffer behavior

When an ECU is disconnected with `ecu.connected = false`, its per-bus TX gate is off (`ecu.bus.<net>.connected = false` or `ecu.bus.<net>.tx = false`), or its outgoing CAN traffic is suppressed in `vehicle_sil_can_bus_simulator` (`direction: tx` or `both`), `RawChannel`, `eth::Channel`, and similar channel layers report only `TransmitEvent::Failed` at the end of the step and do **not** emit `TransmitCompleted` (`TxConfirmation`).

- Embedded ECUs, integrated DLLs, or unlimited-retry senders that hold a transmit mailbox until `TxConfirmation` arrives can therefore fill or stall their sender-side transmit buffer while TX is suppressed.
- To test receiver-side communication timeout or loss detection **without** stalling the sender's transmit buffer, inject an `rx`-only cut on the receiving participant—either `direction: rx` in `faults` or `ecu.bus.<net>.rx = false`—instead of suppressing `tx` on the sender. Setting `ecu.bus.<net>.rx = false` discards only received frames and leaves the ECU's own transmissions, `TransmitCompleted` (`TxConfirmation`), and `outstanding` tracking unaffected.

### Constraints of selective CAN faults

- **Tap placement asymmetry**: Passive bus recording (`--record-can` / `can_frames[]`) observes frames at the simulated bus without mutating `can_frames[]`: frames canceled on `tx` do not appear on the bus, whereas frames suppressed only on `rx` at one receiver still appear on the bus and reach unaffected receivers. Conversely, ECU-local `TapPort` sits between the ECU and its SIL Kit port rather than inside `vehicle_sil_can_bus_simulator`.
- **`1 × step_sim` causal delay**: Because `vehicle_sil_can_bus_simulator` resolves frames on coordinated `time_step_ms` (`step_sim`) boundaries, simulated CAN delivery incurs a `1 × step_sim` causal latency and fault windows are evaluated on `step_sim` boundaries.
- **Combining ECU-side gates with `CanBusSimulator`**: When `vehicle_sil_can_bus_simulator` is also active in the same run, closing an ECU-side TX gate (`ecu.bus.<net>.{connected,tx} = false` or `ecu.connected = false`) at `T1` stops new sends from `T1` onward, but frames that the ECU already sent before `T1` and that are already queued inside `CanBusSimulator`'s FIFO can still remain in the simulator and be delivered after `T1`. Use a bus-level `faults` rule when pre-existing simulator-queued or straddling frames must be canceled at `T1`.
- **J1939 `announce_again()` difference**: Reconnecting via `ecu.connected` (`false` → `true`) triggers an automatic J1939 `announce_again()` address-claim broadcast. Neither reconnecting a per-bus gate (`ecu.bus.<net>.{connected,tx,rx}` `false` → `true`) nor ending a selective CAN bus fault window (`faults`) inside `vehicle_sil_can_bus_simulator` automatically triggers `announce_again()`.
- **J1939 TP RTS/CTS (`T2`/`T3`) continuation**: Selective CAN suppression does not reset active J1939 Transport Protocol RTS/CTS sessions; their `T2`/`T3` timers continue advancing in virtual time and time out normally.

## Stopping a run

When the simulation ends (also after an abort and on Ctrl+C), `run` ends the participants in this order:

1. Wait up to `stop_timeout_ms` for the required participants to end on their own (ecu_main executables end on their own when the simulation ends).
2. Ask the participants that are still running to stop (Linux: SIGTERM to the participant's process group. Windows: Ctrl+Break to its process group). Participants with `required: false` are stopped here, without a warning. For a required participant, this is an error (`did-not-end`).
3. Wait up to another `stop_timeout_ms` for the participants asked to stop, and the processes they started (process group; on Windows, job object), to end. Kill whatever remains, together with the processes it started (Linux: SIGKILL to the process group. Windows: terminate the job object).
4. If a participant ended on its own but processes it started remain, end them and report a warning (`left-processes`).

| Case | Difference |
|---|---|
| A participant that you start yourself (manual) | None of the items apply (see "How to stop" in [Starting a participant yourself](simulation-config.md#starting-a-participant-yourself-manual---manual)). |
| The simulation did not start | Item 1 is skipped and the order starts at item 2 (this is not an error of that participant). |
| On Windows, `vehicle_sil_launch` has no console | Ctrl+Break cannot be sent, so `run` kills the participant at once instead of item 2 (the message says so). |
| A second stop request (Ctrl+C or the `stop` command again), or one that comes during item 1 | The waits are skipped: `run` asks the participants to stop at once and kills what does not end. A participant killed this way gives no `did-not-end`: whoever asked chose not to wait. The note `ended-by-force` and the `message` of the result name it, whatever asked; it does not change the result or the exit code. |

An ecu_main executable that is asked to stop before the start ends at once (see [ecu-executable.md](ecu-executable.md)).

Each participant runs in its own process group (on Windows, a process group and a job object). Ctrl+C in the terminal reaches only `vehicle_sil_launch`, not the participants. On Windows, when `vehicle_sil_launch` has no console (no console to share with the participants), the participants are started without opening a console window.

### Closing the connection of `run` itself

After ending the participants, `run` closes its own SIL Kit connections (the connection to ECU variables, the controller, the registry) and then writes the result. The deadline is 5 seconds plus the longer of `stop_timeout_ms` and 5 seconds. If the connections have not closed by then, `run` stops waiting, adds the warning `connection-not-closed`, writes the result and exits the process without closing them. The rules for the result and the exit code do not change.

Another Ctrl+C or `stop` command also cuts this wait short. `run` then writes one line that says so and exits the same way. The user asked for this, so it is not a finding.

## Interrupting (Ctrl+C)

On Ctrl+C (SIGINT), SIGTERM or SIGHUP (Windows: Ctrl+C, Ctrl+Break), `vehicle_sil_launch` stops the simulation in order (the controller's stop), ends the participants as described in [Stopping a run](#stopping-a-run), records the interruption in the result and exits with code 130 (also when the interrupt comes only while `run` waits for the participants to end on their own, item 1 of [Stopping a run](#stopping-a-run)). An interrupt that comes later than that changes neither the result nor the exit code (see [How a run ended](#how-a-run-ended-end-ok-message)). The end of stdin with `--stdin-commands` (or `serve`) and a closed stdout under `serve [--once]` count the same way: the program that ran the launcher has gone. A run that a command stopped (`{"command":"stop"}`, `Stop` of the Control API) is not an interrupted run: see [How a run ended](#how-a-run-ended-end-ok-message).

| When it arrives | What `run` does |
|---|---|
| During the check | Interrupts after the check has finished (nothing is started). |
| Before the start | Stops the participants. |
| After the simulation has ended, while waiting for participants to end on their own | Stops that wait and asks them to stop (item 2 of "Stopping a run"). |
| The second time | Stops waiting and kills the remaining participants at once. |

| Signal or event | Handling |
|---|---|
| A signal that the program which started `vehicle_sil_launch` set to be ignored (SIGHUP with `nohup`, for example) | Stays ignored. |
| Ctrl+Z (SIGTSTP) in the terminal | Stops only `vehicle_sil_launch`. |
| Closing the console on Windows | Reaches the participants too, and Windows ends the processes within a few seconds. |

On Ctrl+Z, the participants keep running because they are in other process groups; only the registry and the controller stop. When the console is closed on Windows, the event goes to every process attached to the console at the same time (unlike Ctrl+C, it ignores process groups): a participant may stop the simulation or exit with `0xC000013A` before `vehicle_sil_launch` hears of the close, so the run may end as `failed` or before the result is written; the job objects end the participants. To interrupt a run in order, use Ctrl+C.

When a program drives `vehicle_sil_launch`, pass `--stdin-commands`, then write `{"command":"stop"}` to stdin or close stdin. The run then stops in order, as on Ctrl+C (see [Programmatic use](simulation-events.md)). This also stops in order a `vehicle_sil_launch` on Windows that has no console and so can receive neither signals nor Ctrl+Break. When the simulation stops, ecu_main executables end on their own. A participant that does not end on its own is killed at once instead of item 2 of "Stopping a run", because Ctrl+Break cannot be sent.

## Leaving no participant behind

Before it exits, `vehicle_sil_launch` ends every participant it started. Participants inherit no files or handles of `vehicle_sil_launch` other than stdin (empty), stdout and stderr (pipes that `vehicle_sil_launch` reads).

| OS | When `vehicle_sil_launch` is killed (including SIGKILL and crashes) |
|---|---|
| Windows | The participants and the processes they started end. |
| Linux | The participants receive SIGKILL, but processes they started can remain. |
| POSIX systems other than Linux | Not supported (participants remain). |

- Windows: each participant is in a job object, which ends the processes in it when its last handle closes. This holds however `vehicle_sil_launch` ends.
- Linux: participants receive SIGKILL when `vehicle_sil_launch` ends (the parent-death signal). Processes started by a participant remain after a kill because items 3 and 4 of "Stopping a run" do not run.
- Linux: processes that have left the participant's process group (by calling `setsid()` or similar) cannot be ended in any case.
- POSIX systems other than Linux have no parent-death signal.

## Listen addresses

A SIL Kit participant listens for connections from other participants. The addresses it listens on depend on whether the host of the registry URI is a loopback address.

| Host of the registry URI | Addresses participants listen on | Connections from other computers | Windows Firewall |
|---|---|---|---|
| A loopback address (always, in a run without `registry_uri`) | Loopback address only | Not possible. | Does not ask for permission to listen. |
| A non-loopback address (`silkit://0.0.0.0:8500`, for example) | All addresses, as SIL Kit does by default | Possible. | See "Windows Firewall" below. |

This table applies to the participants whose SIL Kit configuration vehicle-sil creates: ecu_main executables, programs that use `ParticipantRuntime` or `Simulation`, `vehicle_sil_can_bus_simulator`, the Vector XL CAN Bridge and the controller of `run`.

When participants listen on loopback only, TCP uses `127.0.0.1` (`::1` if the URI uses `::1`). On systems other than Windows, they also listen on a local-domain socket in a temporary directory.

In a loopback run, `run` and `serve` place the local-domain sockets of the child processes they manage in a per-run temporary directory and remove any leftover sockets and that directory when the run ends, even if a child terminates abnormally (for example, `SIGKILL`, a crash, or forced termination after a stop timeout). Local-domain sockets can still remain in the temporary directory when `vehicle_sil_launch` itself is killed with `SIGKILL`, for `manual`, standalone, or external SIL Kit binaries, or in non-loopback runs (standard POSIX `AF_UNIX` behavior).

With a non-loopback address, anyone who can connect to this computer can join the simulation, because SIL Kit has no authentication (note `registry-on-network`).

The registry listens on the address of its own URI, over TCP only (no local-domain socket). If another program or another `run` uses that port, or the host of `registry_uri` is not an address of this computer, `run` starts nothing and reports the `setup` error (exit code 3, `the registry cannot listen at <URI>: ...`). In parentheses, the error says which of these is likely and what to write in `registry_uri` instead.

### What counts as a loopback address

| Form | Examples |
|---|---|
| An IPv4 address in `127.0.0.0/8` (any numeric form that `getaddrinfo()` reads) | `127.0.0.1`, `127.1` |
| `::1` | `[::1]`, `[0:0:0:0:0:0:0:1]` |
| `127.x.x.x` mapped to IPv6 | `[::ffff:127.0.0.1]` |
| `localhost` (in any case) | `localhost`, `localhost.` |

Any other name counts as non-loopback, without name resolution.

### Windows Firewall

When `registry_uri` is not a loopback address, Windows Firewall asks whether the registry (`vehicle_sil_launch`) and the participant programs may listen, because both listen on all addresses.

Only `vehicle_sil_launch`, which hosts the registry, needs permission. Participant executables can join without it, because the participants connect out to the computer that runs the launcher. Participants that cannot connect to each other directly connect through the registry, which relays between them (see "SIL Kit versions that can be mixed" in [dependencies.md](dependencies.md#sil-kit-versions-that-can-be-mixed)).

| Permission | What happens |
|---|---|
| `vehicle_sil_launch` is not allowed | ECUs that join from other computers fail after about 5 seconds. |
| A participant on the computer that runs the launcher is not allowed | Each join from another computer takes about 5 seconds. |
| A participant on the joining computer is not allowed | In the tested setups, it joins normally. |

For the tested setups and the commands that grant permission, see "Firewall rules" and "Tested setups" in [Run on several computers](howto/multi-pc.md).

### The URI printed for joining from another computer

When `registry_uri` is not a loopback address, `run` writes a line with the URI for joining from other computers after the `registry at` line.

```text
[vehicle_sil_launch] from other computers, join at silkit://192.0.2.10:8500 (this computer's address): give it as --registry-uri to a participant started by hand on another computer ...
```

| Host of `registry_uri` | Address shown |
|---|---|
| `0.0.0.0` | The IPv4 addresses of this computer's active networks (except loopback and link-local `169.254.x.x`) |
| `[::]` | The IPv6 addresses (except loopback and link-local) and, on Linux, the IPv4 addresses |
| A specific address | That URI |

- The address of the network with the default route comes first. If there are other addresses, the line adds that the first one is that address. This is because addresses of the virtual networks of WSL, Docker and virtual machines often cannot be reached from other computers.
- On Linux, `[::]` also lists IPv4 addresses, because `[::]` also accepts IPv4 unless `net.ipv6.bindv6only` is `1`.
- On Windows, `[::]` accepts IPv6 only, so the line adds that for IPv4 you write `silkit://0.0.0.0:<port>`.
- If no address is found, the line says to look one up with `ipconfig` (Windows) or `ip addr`.

### The environment variable `VEHICLE_SIL_LISTEN_ON_NETWORK`

| Value | Meaning |
|---|---|
| `1` | Listen on all addresses even if the registry URI is a loopback address. |
| `0`, empty, unset | The rules above apply. |
| Any other value | An error (the participant cannot be created and fails with a message that gives the variable's name and value). |

`run` always passes this variable to the participants it starts: `1` if `registry_uri` is not a loopback address, otherwise `0`. It does not pass on the value from the environment of `vehicle_sil_launch` itself, and the controller does not use it. If that value differs from the one `run` passes, `run` reports the note `listen-variable-ignored`.

Why `1` is passed: when `registry_uri` is `0.0.0.0` (or `[::]`), `run` gives the participants on this computer a URI with `127.0.0.1` (`[::1]`). With only that, they would listen on loopback only, and SIL Kit passes that address unchanged to the participants on other computers too. A participant that receives it tries it on its own loopback address. If another program listens on the same port there, the participant connects to that program, waits for a reply forever and fails to join. Listening on all addresses prevents this.

For a participant that you start yourself (manual), the value to set appears in the command line that `run` prints and in `environment` of the `participant` event (`manual`), only when it is `1`. Also set `1` yourself for any other participant that runs on the registry's computer and connects to it through a loopback address (such as `127.0.0.1`), when participants on other computers join the same registry.

### Participants with their own SIL Kit configuration

| Participant | Addresses it listens on |
|---|---|
| A SIL Kit participant configuration is passed and has `Middleware.AcceptorUris` | As configured. |
| A SIL Kit participant configuration is passed without `Middleware.AcceptorUris` | The rules above (vehicle-sil adds them to the configuration). |
| A SIL Kit program that does not use vehicle-sil (a `describe: false` participant, for example) | As its own configuration says (all addresses if there is no `Middleware.AcceptorUris`). |

Pass a SIL Kit participant configuration with `--silkit-config` of ecu_main, `vehicle_sil_can_bus_simulator --participant-configuration` and similar options (see "Passing a SIL Kit configuration file (`--silkit-config`)" in [ecu-executable.md](ecu-executable.md#passing-a-sil-kit-configuration-file---silkit-config)).

## Output

| Destination | Content |
|---|---|
| Stderr | Participant output and the progress of `vehicle_sil_launch` itself |
| `--log-dir` files | Output per participant |
| Stdout | Only the result (human-readable or `--json`; NDJSON events under `serve [--once]`) |

Under `serve [--once]`, the lines that would go to stderr (participant lines and the progress of `vehicle_sil_launch`) go to stdout as events instead (see [Programmatic use](simulation-events.md)).

### Stderr

Each line of a participant's stdout and stderr goes to the stderr of `vehicle_sil_launch` with `[<participant name>] ` in front. The progress lines of `vehicle_sil_launch` itself start with `[vehicle_sil_launch] `. They report the registry URI, the URI for joining from other computers, the commands started, the start, virtual time not advancing, the end, and stops.

| Line content | Handling |
|---|---|
| A line longer than 4096 bytes | Split between UTF-8 characters. |
| Control characters (C0 except tab, DEL, C1 from U+0080 to U+009F) | Replaced with `?`. |
| Bytes that are not UTF-8 | Replaced with `?`. |

Participants must write UTF-8. The Windows console also shows the output as UTF-8, so characters in other code pages come out garbled.

If the reader of stderr stops (a pipe that nobody reads), `vehicle_sil_launch` also blocks where it writes to stderr.

### Log files (`--log-dir`)

With `--log-dir <dir>`, each participant's output is also written to `<dir>/<participant name>.log` (without `[name]`). The directory is created if it does not exist. `participants[].log` in the JSON names the file.

Logs from a previous run are overwritten only where the names match. Logs of participants that are not in the current configuration remain.

| Participant name | File name |
|---|---|
| Bytes other than ASCII letters, digits, `.`, `-` and `_` | Replaced with `_`. |
| Windows device names (`NUL`, `CON`, `PRN`, `AUX`, `COM1`–`COM9`, `LPT1`–`LPT9`, also before a `.`) | `_` is appended, on every OS. |
| Names that differ only in case | Treated as a collision; `-2` or similar is appended. |

### Stdout

Stdout gets only the result. The same result on the same computer gives the same output (it contains no times of day, durations, process IDs or registry URI). These values, which show how time progressed, differ from run to run:

- The `time:` line of the human-readable output
- `wall_ms`, `actual_speed` and `paused_ms` in `timing` of the JSON
- The lateness counts in `timing` of the JSON (`late_steps`, `max_late_ms`, `slipped_ms`, `late_ms`)

The network traffic counts (the `traffic:` line and table of the human-readable output, `traffic` in the JSON) are the same in every run when only ECUs that run in virtual time take part, all of them are there before the start, and the run ended at `stop_at_ms` or at the end of a scenario. They can differ from run to run in these cases:

- A run that ended by a stop request, `--timeout-ms`, a participant's failure or a participant that stopped the simulation (the virtual time at which it ended, `sim_ms`, differs, and so do the counts).
- A network on which a participant that does not run in virtual time (a real-time `Peer`, a bridge) sends frames (the receivers' counts differ).
- A participant that joined later (`manual`, `required: false`), or one that was started again (whether it is counted, and why not, differ).
- A short run with a `describe: false` participant (`run` does not wait for the connection to that participant's variables, so if it connects late, the participant is `no_sample` or `no_control_link`).

Line endings are LF on every OS. When writing to the Windows console, both `check` and `run` show the text as UTF-8 characters, whatever the console code page.

### Human-readable result

The human-readable result has these parts, in this order:

| Order | Content |
|---|---|
| 1 | The check tables and the check findings |
| 2 | The simulation line, which starts with `run:` |
| 3 | The `time:` line (when a speed is set, or when there was a paced time step) |
| 4 | With `--connect`, one `outside:` line for each connected network (`outside: ETH_EXT -> vEthernet (A) (bridge.ETH_EXT): 152 frames out, 3 from devices`; without the counts when they are not known) |
| 5 | The participant table (whether each is required, and how it ended; the bridges of `--connect` last) |
| 6 | The traffic on each network (the `traffic:` line and table; see [Network traffic](#network-traffic-traffic) below) |
| 7 | The run findings |
| 8 | The result line (`passed:`, `stopped:`, `incomplete:`, `failed:` or `interrupted:`, with the numbers of errors, warnings and notes from the check and the run together) |

If the check has errors, the `nothing was started:` line follows the check tables and findings.

<!-- vehicle_sil_launch run simulation.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

run: the simulation ran to stop_at_ms (1000 ms) and ended

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 1000 ms)

network    participant  sent  received
J1939_CAN  Engine         11         0
J1939_CAN  Dashboard       0        11

passed: 0 errors, 0 warnings, 0 notes
```

The `time:` line gives the speed, the overall actual speed (excluding pauses), the number of paced time steps and how many of them were later than the tolerance, the largest lateness, the total slip, and the time spent paused (if any). Here is the line from a run with `--speed 4`. Values between `<` and `>` differ from run to run. The time step follows the step size of Dashboard and becomes 5 ms, so there are 200 time steps.

<!-- vehicle_sil_launch run simulation.yaml --speed 4: the line of the time -->
```text
time: speed 4, ran at <actual_speed> times real time; <late_steps> of 200 paced steps more than 10 ms late (the latest by <max_late_ms> ms), <slipped_ms> ms behind in all
```

The `ended` column of the participant table:

| Shown | Meaning |
|---|---|
| `exit code <n>` | Ended on its own (a Windows NTSTATUS value is in hex, for example `0xC0000005`; `0xC000013A` is followed by what it means: Windows ended the process on a Ctrl+C, a Ctrl+Break or a closed console that the process did not handle itself) |
| `signal <name>` | Ended by a signal (Linux; for example `signal SIGSEGV`) |
| `stopped (SIGTERM), exit code <n>` | Ended after being asked to stop (`Ctrl+Break` on Windows) |
| `killed` | Killed |
| `not started` | Could not be started (or the run ended before it was started) |
| `not started (disabled)` | A disabled participant (the `required` column shows `-`) |
| `started by you (manual)` | A participant that you start yourself, which joined the simulation (`run` cannot know how it ended) |
| `not joined (manual)` | A participant that you start yourself, which did not join |

An example with a disabled participant. The check part is the same as the output of `check` (see [Disabling a participant](simulation-config.md#disabling-a-participant-enabled---disable---enable)).

<!-- vehicle_sil_launch run simulation.yaml --disable Dashboard -->
```text
simulation.yaml: 2 participants (1 disabled), 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    -      disabled

network    kind  participants
J1939_CAN  can   Engine

warning: simulation.yaml:8: network 'J1939_CAN': only Engine is on it, so what it sends there reaches no one: add the other participants of this network, or remove it; if it talks only to equipment outside, connect it outside to run it (external says what passes) [single-participant]
note: simulation.yaml:14: participant 'Dashboard': disabled (enabled: false, or --disable): it is neither checked nor started, and the other findings are about the simulation without it [participant-disabled]

run: the simulation ran to stop_at_ms (1000 ms) and ended

participant  required  ended
Engine       yes       exit code 0
Dashboard    -         not started (disabled)

traffic: J1939_CAN: 1 participant sent, 0 received (1 counted) (steps before 1000 ms)

network    participant  sent  received
J1939_CAN  Engine         11         0

passed: 0 errors, 1 warning, 1 note
```

### Network traffic (`traffic:`)

When the simulation started, the result shows after the participant table whether J1939 frames arrived on each network. The counts are the monitoring outputs `j1939.<network name>.frames_sent` and `frames_received`, which each ECU sends through its connection to the ECU variables (see [Connection to ECU variables](#connection-to-ecu-variables-control_link)). An ECU's own variables cannot have these names: the prefix `j1939.` is reserved (see "Reserved variable name prefixes" in [ecu-executable.md](ecu-executable.md#reserved-variable-name-prefixes)).

- The `traffic:` line gives, for each network of the configuration file, how many of the counted participants sent one frame or more, and how many received one or more (`J1939_CAN: 1 participant sent, 1 received (2 counted)`). In the first example above, Engine sends and Dashboard receives. Dashboard only receives, so 1 sent and 1 received is the normal result. The numbers are not ratios and need not equal `counted`. Frames did not arrive on a network with a sender, `0 received`, and only `counted` in the parentheses.
- If a participant was not counted, the parentheses add `1 not counted`. A network on which nobody sent and nobody received, with every participant counted, shows `nothing sent (2 counted)`. Otherwise a network on which nobody sent shows the numbers (`0 participants sent, 1 received (1 counted, 1 not counted)`). A network without a counted participant (a network used for LIN, Ethernet or raw CAN, for example) shows `not counted (3 participants)`. A network on which the launcher does not know who is on it shows `not counted (no participant known to be on it)`, with `, 1 unplaced` inside the parentheses if a participant is unplaced on it (below). Without any network in the configuration file, there is only the line `traffic: no network in use`.
- A `describe: false` participant of the run is unplaced on a network when its connection to ECU variables has no counters for that network. For such a participant, only the counters tell the launcher where it is, and nothing tells where it is not: it may use any other network without counters (as raw CAN, LIN or Ethernet). It may have received the frames of that network, so the parentheses of the network add `1 unplaced`, and the launcher does not say that frames did not arrive there. The reason is at the right of the participant's row (the table of reasons is below). A participant that the launcher knows on no network (a logger, a bridge or another tool) has one row after the networks, with `-` as the network. A participant that its counters place on one network has a row under each other network.
- With a `describe: false` participant in the run, a network on which it is unplaced therefore never shows frames as not arrived (`delivered` in the JSON is `true` or `null`, not `false`). This is the case for every network of a configuration with a logger or a bridge.
- The table has one row for each network and participant. The network name is the simulation's name (after `network_names`). The table lists only participants that the launcher knows to be on the network: those whose `--describe` output names the network, and, for `describe: false`, those whose variables include the counters of the network. A `describe: false` participant without a connection to ECU variables (a bridge or another tool) is not listed with counts under a network, even if it sends frames: it is unplaced (above). A network with no listed participant has one row with `-` as the participant.
- The counts are the values of each participant's last step that started before the virtual time at which the run ended (`steps before <ms> ms` in the line, `before_ms` in the JSON). Values of later steps may or may not arrive before the run ends, so they are not used.
- `sent` is the number of frames that the port accepted for sending before that step, not the number that went out on the bus (Address Claimed messages count too). `received` is the number of J1939 frames of other participants that the port delivered (frames of another node of the same participant, and frames that are not J1939, do not count).
- A participant that was not counted has `-` as its counts and the reason at the right of its row:

| Shown at the right | `not_counted` in the JSON | Meaning |
|---|---|---|
| `not counted: no control link` | `"no_control_link"` | Its connection to ECU variables did not connect (`--no-control`, or an executable without one) |
| `not counted: restarted` | `"restarted"` | A process with the same name was started again (its counts start again from 0) |
| `not counted: real time` | `"real_time"` | It does not run in virtual time (the times of its values are not the simulation's). This includes a participant that reports virtual time but whose values ran more than 64 controller time steps ahead |
| `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)` | `"no_counters"` | It has no counters for that network (it uses the network as raw CAN, LIN or Ethernet) |
| `not counted: counters mapped by variables` | `"mapped"` | The configuration's `variables` maps one of its counters (its values differ from the executable's) |
| `not counted: no sample before the end` | `"no_sample"` | No value of a step before the end arrived |

- An unplaced participant has `-` as its counts and one of two reasons at the right of its row:

| Shown at the right | `reason` in the JSON | Meaning |
|---|---|---|
| `unplaced: no control link` | `"no_control_link"` | No connection to its ECU variables had connected when the run ended. Either it has none (a logger, a bridge, another tool, `--no-control`), which is the same in every run, or its connection came too late in this run (`run` does not wait for the connection of a `describe: false` participant). The launcher cannot tell these apart. If the participant has a connection, a longer run places it |
| `unplaced: J1939 only (raw CAN/non-J1939 traffic not counted)` | `"no_counters"` | Its connection to ECU variables has no counters for the network (in the row with `-` as the network: for any network of the configuration file). This is the same in every run of the configuration |

Because the `traffic:` table counts J1939 counters only, raw CAN networks show `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)`. To inspect raw CAN frames, run with `--timeline <file> --record-can` (see [Virtual-time CAN frames (`can_frames[]`)](timeline.md#virtual-time-can-frames-can_frames)).

### Run findings (`code`)

| `code` | Severity | Meaning |
|---|---|---|
| `setup` | Error (exit code 3) | The registry cannot be started (the port of `registry_uri` is in use, for example), the controller cannot be created, `--log-dir` cannot be written, or the `--timeline` file cannot be opened |
| `start` | Error (warning for `required: false`) | A participant cannot be started |
| `ended-before-start` | Error | A required participant ended before the simulation started |
| `not-joined` | Error | The process of a required participant is running, but it did not join within `start_timeout_ms` |
| `simulation-start` | Error | All required participants joined, but the simulation could not be started |
| `participant-failed` | Error | A required participant failed during the run and the simulation was aborted, or (in pure-SIL autonomous batch mode) exited with code `0` without confirmed SIL Kit `Shutdown` after the run ended |
| `connect-failed` | Error | The bridge of `--connect` did not get to run before the simulation started, so the simulation was not started; if it failed before the participants of the file were started, they were not (see [Connecting a bus outside](simulation-connect.md)) |
| `connect-lost` | Error | The bridge of `--connect` ended while the simulation was running, and the simulation was aborted; or it had ended when the simulation ended; or its link or bus was down for 30 s (see [The state of the link and the bus](simulation-connect.md#the-state-of-the-link-and-the-bus)) |
| `outside-time-changed` | Note | In a run that is connected outside with `--time-policy free`, a command paused or stepped the simulation, or set a speed other than 1, while what is connected went on (one for the run, about the first such command; see [Time of a run that is connected outside](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)) |
| `unsynchronized-time-changed` | Note | In a run with a participant that runs in real time (no step), a command paused or stepped the simulation, or set a speed other than 1, while that participant went on (one for the run, about the first such command) |
| `connect-nothing-received` | Note | The bridge sent frames to the real bus, and none came from a device there. With an explicit virtual NIC, the bridge reports any physical-interface advisory directly. [Counting the frames to and from the bus](simulation-connect.md#counting-the-frames-to-and-from-the-bus) |
| `outside-link-down`, `outside-bus-off` | Warning | The link or the bus of a connected network was down while the simulation ran, and the bridge went on: how many times and how long in all (see [The state of the link and the bus](simulation-connect.md#the-state-of-the-link-and-the-bus)) |
| `outside-bus-errors`, `outside-frames-dropped`, `outside-loop-suspected` | Warning | The bridge of a connected network was error passive, dropped frames (even one), or stopped a loop of MAC addresses (the same section) |
| `outside-device-shared` | Warning (error where `--strict` stopped or did not start the run) | The device of a connected network was also used by a vehicle-sil bridge that is not part of this run: the process IDs, and when it was first seen (see [A device that another run uses too](simulation-connect.md#a-device-that-another-run-uses-too)) |
| `connect-target-shared` | Warning | Two networks of the run have different `--connect` values, but their bridges report one device (the same finding as the check's, for the case the check cannot see; same section) |
| `exit-code` | Error (warning for `required: false`) | A participant's exit code is not 0, or it ended by a signal (when none of the above applies) |
| `did-not-end` | Error | A required participant was still running `stop_timeout_ms` after the end of the simulation |
| `left-processes` | Warning | Processes started by a participant were still running after the participant ended |
| `connection-not-closed` | Warning | The SIL Kit connections of `run` itself did not close within the deadline (see [Stopping a run](#stopping-a-run)) after the participants were ended |
| `timeout` | Error | The simulation did not end within the real time of `--timeout-ms`, so it was aborted |
| `simulation` | Error | The simulation did not end normally (and the participant responsible is unknown) |
| `ended-before-stop-at` | Note | In a coordinated run, a participant stopped the simulation before `stop_at_ms` (not emitted when a required ECU's departure aborts a pure-SIL autonomous batch run with `participant-failed`) |
| `control-link-no-hello` | Warning | The hello of an ECU that should expose variables, or its reply that it can take commands, did not arrive before the start |
| `control-link-dropped` | Warning | `vehicle_sil_launch` dropped messages of the connection to ECU variables |
| `control-link-version` | Warning | The version of the message format in a received hello differs from that of `vehicle_sil_launch` |
| `control-link-late-values` | Warning | Values or results of an ECU arrived later than the virtual-time guarantee allows |
| `variable-map-not-applied` | Error | Some entries of the `variables` map in the configuration file do not match the variables that the ECU reported when it connected |
| `before-start` | Error | An action to perform while waiting for the start failed |
| `behind-real-time` | Warning | Some of the paced time steps were later than `late_tolerance_ms` |
| `coarse-time-step` | Warning | A speed is set, and the controller's time step is coarser than the ECU steps |
| `scenario-not-observed` | Error | The scenario was not begun: an ECU whose values it reads sends them less often than its step |
| `sample-every-step-mismatch` | Warning | `--sample-every-step` was requested for a participant (for example via `samples` on a `manual` ECU), but its connected agent's `PeerInfo` reported `sample_period > 0` with `step <= 0` or `sample_period > step` |
| `timeline-write` | Error | The `--timeline` file was opened but could not be written after the run |
| `timeline-limit` | Note | The `--timeline` file dropped older points at its limits |
| `request-record-unused` | Note | During `run` without `--timeline`, effective recording fields (`record`, `record_after_fail_ms`, `record_events`, `record_can`) came from `--request` and are unused because no `--timeline` file was given |
| `interrupted` | Note | The run was interrupted (a signal, the end of stdin, a closed stdout) |
| `stopped` | Note | A command stopped the run (`{"command":"stop"}`, `Stop` of the Control API), or cut short the wait for the participants to end after the simulation had ended |
| `ended-by-force` | Note | Participants that did not end when asked to were killed without the full wait, because a stop or an interrupt was asked for again (or while `run` waited for the participants to end) |

Notes on individual codes:

| `code` | Notes |
|---|---|
| `connection-not-closed` | Gives the time waited. The result is complete. |
| `connect-failed`, `connect-lost` | Give the network, the target, how the bridge ended and the line in which it said why (see [Connecting a bus outside](simulation-connect.md)). They take the place of `start`, `ended-before-start`, `not-joined`, `participant-failed` and `exit-code` for the bridge. `connect-failed` names `vehicle_sil_launch connections`, which lists where each network can be connected. |
| `timeout` | In a run with a required manual participant, also reported when the simulation did not start (it names what the run was waiting for). |
| `control-link-no-hello` | The message says whether the hello or the reply did not arrive (see [Connection state](#connection-state-state)). |
| `control-link-dropped` | Gives the numbers of rejected hellos, of unreadable messages, and of messages that matched no known ECU or none of its variables. |
| `control-link-version` | When the version in the `--describe` output differs, it is a check finding with the same `code`, and the run does not repeat it. |
| `control-link-late-values` | The ECU sends from outside its step (an error in hand-written communication code). |
| `scenario-not-observed` | No step of the scenario ran, and `scenario.status` is `failed`. The message names the participant, its `sample_period` and its step, and says how to fix it (see "How often the ECUs send their values" in [scenario.md](scenario.md#how-often-the-ecus-send-their-values-samples)). |
| `variable-map-not-applied` | Says which entries do not match, and why. |
| `before-start` | The action is supplied by the code that calls `run` as a function (internal use). |
| `behind-real-time` | Gives the number of late time steps, the largest lateness, the total slip, the overall actual speed and, if the run ended while standing still, the lateness at that moment. In a run that keeps real time because it is connected outside, it also says that what is connected does not wait: the run was that far off from it. |
| `coarse-time-step` | Gives by how many ms at most ECU steps are delayed and run bunched together, and the value to write in `time_step_ms`. |
| `timeline-write` | The file holds only part of the record, so do not use it. The scenario result does not change, but this finding fails the run (exit code 1). Free some disk space or name another file, then run again (see [Recording a scenario run on a timeline](timeline.md)). |
| `timeline-limit` | Gives the number of dropped points. The points at the end are all kept. The series and times are in `limits.dropped` of the file. If you need every point, make the scenario shorter. |

`connection-not-closed` should not happen with any configuration, so it indicates a bug in `vehicle_sil_launch` or SIL Kit. Report it with the result and the output of `run`.

`control-link-dropped` has 4 possible causes. The variables of the participant concerned can be missing or stale.

- More participants expose variables than the limit (256).
- An ECU built with a different vehicle-sil version is present.
- Another program writes to the same topics (`vehicle_sil.control.*`).
- The hello of a participant that joined during the run had not arrived yet.

If `control-link-version` appears, the message says which side is older: rebuild an older ECU with the vehicle-sil of `vehicle_sil_launch`, or use a `vehicle_sil_launch` of a newer ECU's vehicle-sil version.

With `variable-map-not-applied`, the entries that do not match are not applied. Those variables appear with the executable's names and values, and writes to the mapped names of those entries are rejected. The same information is also written once to the run's lines (`log`): at the start for an ECU that is connected by then, and at the end of the run for one that connected later. The check catches mismatches before the run, so this finding appears only for `describe: false` participants, or for executables that report variables different from their `--describe` output (see [Matching variable names and values](simulation-config.md#matching-variable-names-and-values-variables)).

When `before-start` appears, the simulation had started and was aborted at once.

`behind-real-time` and `coarse-time-step` belong to no participant (see [Running at a set speed](#running-at-a-set-speed-speed)).

## Exit codes

These are the exit codes of `run`. For the full table that includes `check` and `test`, and for the list of usage errors, see "Arguments and exit codes" in [simulation-config.md](simulation-config.md#arguments-and-exit-codes). The exit codes of `test` are also in [Running several scenarios](#running-several-scenarios-vehicle_sil_launch-test).

| Exit code | Meaning | `result` of `--json` |
|---|---|---|
| 0 | The simulation ended normally and every required participant exited with 0 (with `--strict`, also no warnings) | `"passed"` |
| 0 | A command stopped the run (`{"command":"stop"}`, `Stop` from a Control Server client) before the simulation ended, or a `{"command":"stop"}` cut short the end of a required participant that was still running after it, and nothing was wrong. A participant that was killed because the stop was asked for twice is not an error here (the note `ended-by-force` names it) | `"stopped"` |
| 1 | Check errors; nothing was started | `"check_failed"` |
| 1 | Run errors (a participant failed, the participants did not all join, a participant did not end when stopped, and so on) | `"failed"` |
| 3 | The configuration file cannot be read (missing file, syntax error, unknown format version, and so on) | `"unreadable"` |
| 3 | The registry or the controller cannot be set up (finding `setup`) | `"setup_failed"` |
| 3 | The result cannot be written to stdout, `--control-metrics` cannot be written on an otherwise passing/stopped run, or an unexpected failure of `vehicle_sil_launch` itself | |
| 4 | Usage error | `"usage"` |
| 5 | A command stopped the run before its scenario's end (or before the scenario began), and nothing else was wrong: the scenario has no verdict | `"incomplete"` |
| 130 | Interrupted: a signal (Ctrl+C, Ctrl+Break, SIGTERM), or the program that ran the launcher went away (end of stdin, closed stdout) | `"interrupted"` |

When several apply, the strongest decides, in this order: 4, 3, 130, 1, 5, 0. A run that a signal interrupted exits with 130 even if it also found errors; a run that a command stopped exits with 1 if it found errors (a scenario step that failed, a participant that failed or did not end, a warning with `--strict`). A `{"command":"stop"}` that comes only after the simulation has ended (while `run` waits for the participants to end) decides the result only if it cuts short the end of a required participant; otherwise the run ends as the simulation did, with 0 or 1. A script that waited for 130 after its own `stop` command must now accept 0 (and 5 for a scenario).

### How a run ended (`end`, `ok`, `message`)

The result says three things about the end, in the JSON of `run --json` and in the `result` event:

| Key | Value |
|---|---|
| `end` | Why the run ended (the table below). `null` if nothing was started |
| `ok` | `true` when the simulation result itself succeeded (`"passed"` or `"stopped"`, exit code 0). On a passing or stopped run whose `--control-metrics` file fails to write, `run --json` is unchanged (`ok` stays `true`) while the process exits with 3 |
| `message` | One English line for a person that says what the result is. It names what stopped the run by its kind (`by a stop request`, `by a signal`, `because its input closed`, `because its output closed`; the exact name is `interrupted_by`). A failure comes first (`The run failed (it was stopped by a stop request): …`), and the line then ends with the whole message of the first error, which can be long. Participants ended by force are named at the end of a line that has no error |

| `end` | Why the run ended | `result` |
|---|---|---|
| `"completed"` | It reached an end that was set: `stop_at_ms`, a participant ended the simulation, or the scenario was over | `"passed"`; `"incomplete"` if the requested stop time cut the static or an active dynamic scenario short; `"failed"` if errors were found (including failed dynamic scenarios) |
| `"stopped"` | A command stopped it (`{"command":"stop"}`, `Stop` of the Control API) before the simulation ended, or a `{"command":"stop"}` after the end cut short the end of a required participant | `"stopped"`; `"incomplete"` if its static or active dynamic scenario did not get to its end; `"failed"` if errors were found |
| `"interrupted"` | A signal or a console event, the end of stdin, or a closed stdout, before the simulation ended or while `run` waited for the participants to end on their own | `"interrupted"` |
| `"failed"` | It could not start or go on: a participant or a bridge failed, `--timeout-ms` passed, the participants did not all join | `"failed"` |
| `"setup_failed"` | The registry or the controller could not be set up | `"setup_failed"` |
| `null` | Nothing was started | `"check_failed"`, `"unreadable"`, `"usage"` |

- What asked first decides between `"stopped"` and `"interrupted"`: a Ctrl+C after a `stop` command is still the stop of that command. `interrupted_by` names what asked first.
- A `{"command":"stop"}` that comes only after the simulation has ended (it reached `stop_at_ms`, a participant ended or failed it, the scenario was over), while `run` waits for the participants to end on their own, cuts that wait short. If a required participant was still running, the stop decided how it ended, and `end` is `"stopped"` (the result `"stopped"`, or `"failed"` with errors). If every required participant had ended by itself and only the wait for the others was cut short, `end` stays as the simulation ended (`"completed"` or `"failed"`), and the result follows from it (`"passed"` or `"failed"`). In both cases `interrupted_by` names the command, and the note `stopped` says that it cut the wait short. `Stop` of the Control API is accepted until `run` has taken the simulation's end and is refused after it; one accepted in the moment between changes nothing.
- A stop request that comes later still changes neither `end` nor the result, and `interrupted_by` stays `null`: in the moment between the simulation's end and that wait, after `run` has asked the participants to stop (items 2 and 3 of [Stopping a run](#stopping-a-run); a first request there does not even cut the wait short, a second one does), while it waits for the participants you started yourself, or while it closes its own connection. This holds for a signal too: it exits with the result's code, not 130.
- The stop request, what went wrong while the participants ended, and the result are told apart. What went wrong while they ended is a finding of its own, whatever asked: `did-not-end` (an error) for a participant that `run` waited for in full, `exit-code` (an error) for one that failed by itself, `ended-by-force` (a note, no error) for one killed because the wait was cut short. The result then follows from `end` and the errors, in the order of [Exit codes](#exit-codes).
- A scenario that a stop or an interrupt cut short is `incomplete`, and the finding `scenario-incomplete` is then a note (it says where the scenario got to). When the run ended for another reason (a participant failed, `--timeout-ms`), the finding is an error, and the exit code is 1.
- `message` is for showing, not for deciding: decide with `ok`, `result`, `end` and `scenario.status`.

For a missing file, the exit code depends on the kind of file.

| Missing file | Exit code | Reason |
|---|---|---|
| The configuration file (`run nofile.yaml`) | 3 | The configuration file cannot be read, so the check cannot start. |
| The `--scenario` file | 1 | It counts as a check error (`code` is `file`). |
| A scenario path given to `test` (or a missing default `<config_dir>/scenarios`) | 4 | It is a usage error. |

## JSON (`run --json`)

One JSON object. The rules (key order, `null`, indentation, line breaks, how versions go up and how readers handle them) are the same as for the check JSON.

| Key | Value |
|---|---|
| `vehicle_sil_run` | Format version (currently 3) |
| `vehicle_sil` | vehicle-sil version of `vehicle_sil_launch` |
| `file` | The configuration file (as given in the arguments) |
| `result` | `"passed"`, `"stopped"`, `"incomplete"`, `"failed"`, `"interrupted"`, `"check_failed"` (check errors; nothing was started), `"unreadable"`, `"setup_failed"`, `"usage"` (see [Exit codes](#exit-codes)) |
| `end`, `ok`, `message` | Why the run ended, whether the result is a success, and one sentence for a person (see [How a run ended](#how-a-run-ended-end-ok-message)) |
| `strict` | Whether `--strict` was given |
| `errors`, `warnings`, `notes` | Counts for the check and the run together |
| `simulation` | How the simulation ended (see the table below). `null` if nothing was started |
| `interrupted_by` | What asked first to stop the run: a signal or a key (`"SIGINT"`, `"Ctrl+C"` and so on), or `"stop command"`, `"control server stop"`, `"end of input"`, `"output closed"`. Also set when `end` is `"stopped"`, and when a `stop` command came only while `run` waited for the participants to end on their own (then `end` may be how the simulation ended). `null` if nothing asked, or if the first request came later than that wait |
| `registry_uri` | Where the run's registry listened, as the participants got it: with port 0 in the file, the port it took (`registry_uri` of `check` is as written). `null` if no registry was started |
| `timing` | How time progressed (see the table below). `null` if nothing was started |
| `participants[]` | Result per participant (see the table below), in configuration file order, including disabled participants; then the bridges of `--connect` |
| `outside[]` | Networks with an external connection (see the table below), in configuration order. |
| `traffic` | The traffic on each network (see [Network traffic](#network-traffic-traffic) and the table below). `null` if the simulation did not start |
| `findings[]` | Run findings (same form as `findings[]` of the check) |
| `check` | The check result: the object of `check --json` without `participants` and `networks` (see below) |
| `scenario` | Only with `--scenario`: the scenario result (see "Output" in [scenario.md](scenario.md#output)). On a failed step whose `steps[].failure.conditions[]` entry specified `availability`, five additive fields are emitted on that condition: `expected_availability` (`"active" \| "inactive" \| "unknown"`), `actual_availability` (`"active" \| "inactive" \| "unknown" \| null`), `availability_ms` (`number \| null`, last complete availability report time), `availability_since_ms` (`number \| null`, observed transition time into `actual_availability`), and `availability_reason` (`"mismatch" \| "not_reported" \| "no_sample_yet" \| "no_sample_in_window" \| "no_value_since_availability" \| "disconnected" \| null`, where `null` means availability and simultaneous observation both held and only a value comparison failed); omitted when the condition has no `availability`. On a failed step whose condition specified `transition`, four additive fields are emitted together (`expected_transition`, `previous`, `previous_sample_ms`, `transition_reason`); omitted otherwise |
| `scenarios[]` | Only with `--allow-scenarios` (`allow_scenarios: true`): array of dynamic scenario results (`{ "scenario_id", "scenario" }` where `scenario` adds `"start_ms"` right after `"status"` and uses `"file": "<inline>"` for inline `yaml`; empty `[]` if none were started) |
| `timeline` | Name of the timeline file written by `--timeline` (as given in the arguments), or `null` without `--timeline` or if nothing started |
| `timeline_content` | Optional (present only when `--timeline`—and its sibling `.canlog` sidecar when `--record-can` is enabled—was written without error; omitted without `--timeline`, when nothing started, or on `timeline-write` failure): `{ "bytes": <int>, "sha256": "<64-char lowercase hex>" }` for the exact UTF-8 timeline JSON bytes written by this run |
| `end_detail` | Optional (present only on abnormal termination when a participant failed, a controller failure reason was recorded, or `--timeout-ms` expired; omitted on normal completion): `{ "failed_participant", "failure_reason", "timed_out", "timeout_ms" }` (`timeout_ms` is populated only when `timed_out` is `true`, and `null` for fields that do not apply) |

`check` leaves out the configuration of each participant and network and what each executable reported (`participants[]` with its variables, and `networks[]`), which every run of one configuration would repeat. Get them with `check --json` and the same options (`--variant`, `--disable`, `--enable`, `--manual`, `--request`, `--connect`), or from the event `check` of `serve`, which has the whole check. The run's own `participants[]` says how each participant ran. The selected variant (`variant`) and the parameters (`params`, `scenario.params`) are inside `check`. `check` also contains `scenario` (`file`, `name`, `steps`, `inputs[]` for dithers declared in `inputs`, and `lines[]` for what the text places on inputs: empty in a scenario without a `dither`, `null` if the scenario could not be read). Top-level `scenario` holds only runtime execution outcomes and does not duplicate `inputs[]` or `lines[]`.

Values of `simulation`:

| Value | Meaning |
|---|---|
| `"reached_stop_at"` | Ran until `stop_at_ms` |
| `"ended"` | A participant stopped it (with `--scenario`, also when the scenario ended and the launcher stopped it) |
| `"aborted"` | Aborted (also by `--timeout-ms`) |
| `"interrupted"` | Stopped by a stop request (Ctrl+C, the `stop` command and similar; `end` says which kind) |
| `"not_started"` | Did not start |

In a run with `--scenario`, look at `scenario.status` to tell which meaning `"ended"` has. If it is `"passed"` or `"failed"`, the run stopped because the scenario ended (or, after an `after_scenario: "pause"` handover where `scenario.status` is already `"passed"`, because a participant stopped it or a `stop` command ended the run with `"stopped"`, exit code 0 rather than `incomplete` exit code 5). If scenario steps were skipped, `scenario.skipped_steps` has their number (`status` stays `"passed"`). A skipped step has `at_ms` null. In any run with `--timeline`, top-level `timeline` holds the name of the timeline file, as given in the arguments, and `null` without it (see [Recording a scenario run on a timeline](timeline.md)).

Keys of `participants[]`:

| Key | Value |
|---|---|
| `name` | Participant name |
| `required` | `required` in the configuration file |
| `enabled` | `false` for a disabled participant (`ended` is `"not_started"`, `log` is `null`) |
| `manual` | `true` for a participant that you start yourself (`ended` is `"not_started"`, `exit_code` is `null`) |
| `for_network` | For the bridge that `run` started for `--connect`, the network it connects; `null` for a participant of the file |
| `ended` | `"exited"`, `"stopped"`, `"killed"`, `"not_started"` |
| `exit_code` | Exit code (`null` if the participant ended by a signal, was killed or was not started) |
| `signal` | `"SIGSEGV"` and so on (`null` if none) |
| `left_processes` | Whether processes it started were left behind |
| `reap_unconfirmed` | Present and `true` only when the launcher could not confirm that the participant process and its process group / job object finished exiting after shutdown/kill (omitted when confirmed; also emitted at the top level of `result` if a managed CAN fault simulator tree remained unconfirmed) |
| `log` | The `--log-dir` file (`null` if none) |
| `control_link` | State of the connection to ECU variables at the start (see the table below) |

The simulation waits for the participants whose `required` and `enabled` are both `true`. For `manual`, see [Starting a participant yourself](simulation-config.md#starting-a-participant-yourself-manual---manual).

Keys of `outside[]` (see [Connecting a bus outside](simulation-connect.md)):

| Key | Value |
|---|---|
| `network` | The network |
| `target` | The legacy or physical target as given. `none` for an explicit virtual-only connection. |
| `virtual_target` | The explicit virtual target as given. Omitted when unset. |
| `participant` | The bridge's name in `participants[]` (`bridge.<network>`) |
| `to_outside` | The frames that the bridge sent to the bus (`silkit_to_ext` in both), or `null` if no statistics line of the bridge could be read |
| `from_outside` | The frames that came from a device on the bus (`ext_from_devices` in both), or `null` as `to_outside` (see [Counting the frames to and from the bus](simulation-connect.md#counting-the-frames-to-and-from-the-bus)) |
| `counts` | Every `key=N` of the last statistics line of the bridge, with the bridge's own keys (an object; `{}` if no line could be read) |

Keys of `participants[].control_link` (see [Connection to ECU variables](#connection-to-ecu-variables-control_link)):

| Key | Value |
|---|---|
| `state` | `"connected"`, `"no_hello"`, `"version_mismatch"`, `"not_offered"`, `"none"` (`"none"` for a participant that was not started) |
| `variables` | For `connected`, the number of variables the ECU exposes (otherwise `null`) |
| `version` | For `version_mismatch`, the ECU's format version (otherwise `null`) |
| `late_messages` | Number of messages received later than the guarantee allows (normally 0) |

`variables` includes outputs such as `peer.` that are added when the ECU runs, so it can be larger than the count in `--describe`.

Keys of `timing` (for the definitions of the counts, see [Running at a set speed](#running-at-a-set-speed-speed)):

| Key | Value |
|---|---|
| `speed` | Speed at the end (a number or `"max"`) |
| `time_step_ms` | The controller's time step (configured or resolved for the run) |
| `ecu_step_ms` | The smallest ECU step size (milliseconds) |
| `step_delay_ms` | The largest amount by which ECU steps run later than the real time that corresponds to their virtual time, because the time step is coarser than the ECU steps (milliseconds) |
| `late_tolerance_ms` | The lateness tolerance (from `late_tolerance_ms` in the request file / `serve` `intent`, or the 10 ms default) |
| `sim_ms` | Virtual time reached (milliseconds; the time of the last time step that started) |
| `wall_ms` | Real time taken (milliseconds, including time spent paused) |
| `actual_speed` | Overall actual speed (`sim_ms` ÷ (`wall_ms` − `paused_ms`), 3 decimal places) |
| `paced_steps` | Number of paced time steps (time steps compared with a deadline) |
| `late_steps` | Of those, the number of time steps whose lateness exceeded `late_tolerance_ms` (the number of slips) |
| `max_late_ms` | Largest lateness of the paced time steps (milliseconds, rounded up; includes lateness within the tolerance) |
| `slipped_ms` | Total slip (the sum of the lateness of the late time steps; milliseconds, rounded up) |
| `late_ms` | Lateness of a time step that was past its deadline and had not started when the run ended (milliseconds, rounded up; 0 if none) |
| `paused_ms` | Real time spent paused (milliseconds) |

The times in `timing` run from the start of the controller's first time step (virtual time 0) to the start of the last time step. Starting the participants, stopping them and the wait until a failure is noticed are not included. When the run ends with the next time step past its deadline, and at maximum speed, the times run up to the end of the run.

| Key | Notes |
|---|---|
| `ecu_step_ms` | `null` when a participant's step size is unknown (`describe: false`), or when no ECU has a step. |
| `step_delay_ms` | Meaningful when the run is paced. |
| `step_delay_ms` | 0 means that every ECU step starts at a time step boundary. |
| `step_delay_ms` | `null` when a participant's step size is unknown. |
| `sim_ms` | In a run that ended by a participant failure or an abort, it varies by one time step from run to run. |
| `actual_speed` | `null` if the run lasted less than 1 ms. |
| `paced_steps` | Includes a last time step that was past its deadline and never started. |
| `slipped_ms` | The simulation as a whole fell this far behind the set speed. |
| `late_ms` | If not 0, the simulation ended while standing still (the lateness is included in `late_steps`, `max_late_ms` and `slipped_ms`). |

`sim_ms` varies because the moment the failure or abort is noticed can fall before or after the start of the controller's next time step.

Keys of `traffic`:

| Key | Value |
|---|---|
| `before_ms` | The virtual time at which the run ended (`timing.sim_ms`). The counts are from steps that started before it |
| `unplaced[]` | The participants of the run that the launcher knows on no network (see "[Network traffic](#network-traffic-traffic)"), in configuration file order: `participant` (its name), `reason` (`"no_control_link"` or `"no_counters"`; the table of reasons is in the same section). `[]` if there are none. Each of them is also in `unplaced` of every network |
| `networks[]` | Every network of the configuration file, in its order: `name` (the simulation's name), `kind`, `counted` (the number of counted participants), `senders` (how many of them sent one frame or more), `receivers` (how many of them received one or more), `delivered` and `unplaced` (see below) |
| `networks[].delivered` | Whether sent frames arrived. `true`: a counted participant sent, and another counted participant received. `false`: a counted participant sent, no counted participant received, every participant known to be on the network was counted, and the network's `unplaced` is empty. `null`: unknown (no counted participant, nobody sent, the only sender is the only receiver (it received the frames of a participant that the launcher does not count), or no counted participant received while a participant that was not counted is on the network or the network's `unplaced` is not empty) |
| `networks[].unplaced[]` | The participants of the run that may be on this network without the launcher knowing (`describe: false`, and no counters for this network), in configuration file order: `participant`, `reason` (as in `unplaced` above). `[]` if there are none. A participant that its counters place on another network is listed here and not in the `unplaced` of `traffic` |
| `networks[].participants[]` | In configuration file order (`[]` for a network on which nobody is known to be): `name`, `counted`, `not_counted` (`null` when counted; otherwise one of the strings of the table in "[Network traffic](#network-traffic-traffic)"), `virtual_time` (whether it runs in virtual time; `null` if its connection to ECU variables did not connect), `at_ms` (the time of the step whose counts were read), `frames_sent`, `frames_received` (these 3 are `null` when not counted) |

For a program that decides whether frames arrived, read `delivered` of each network: `false` means "sent and not delivered", and `null` cannot be decided, so read it as neither. With a `describe: false` participant in the run (a logger, a bridge), `delivered` is never `false` for a network whose `unplaced` lists it, because that participant may have received the frames; the network's `unplaced` says who and why. For each participant, read `not_counted` and `frames_received`. `delivered` follows from the counts alone. A participant does not count its own frames as received, so a received count of 1 or more at a participant other than the sender means that someone's frames arrived. The counts do not tell whose frames they were (they may be those of a participant that was not counted, or of a bridge).

<!-- vehicle_sil_launch run simulation.yaml --json -->
```json
{
  "vehicle_sil_run": 3,
  "vehicle_sil": "<version>",
  "file": "simulation.yaml",
  "result": "passed",
  "end": "completed",
  "ok": true,
  "message": "The run reached its end without errors",
  "strict": false,
  "errors": 0,
  "warnings": 0,
  "notes": 0,
  "simulation": "reached_stop_at",
  "interrupted_by": null,
  "registry_uri": "silkit://127.0.0.1:<port>",
  "stop_at_ms": 1000,
  "timing": {
    "speed": "max",
    "time_step_ms": 5,
    "ecu_step_ms": 5,
    "step_delay_ms": 0,
    "late_tolerance_ms": 10,
    "sim_ms": 1000,
    "wall_ms": <wall_ms>,
    "actual_speed": <actual_speed>,
    "paced_steps": 0,
    "late_steps": 0,
    "max_late_ms": 0,
    "slipped_ms": 0,
    "late_ms": 0,
    "paused_ms": 0
  },
  "participants": [
    {
      "name": "Engine",
      "required": true,
      "enabled": true,
      "manual": false,
      "for_network": null,
      "ended": "exited",
      "exit_code": 0,
      "signal": null,
      "left_processes": false,
      "log": null,
      "control_link": {
        "state": "connected",
        "variables": 25,
        "version": null,
        "late_messages": 0
      }
    },
    {
      "name": "Dashboard",
      "required": true,
      "enabled": true,
      "manual": false,
      "for_network": null,
      "ended": "exited",
      "exit_code": 0,
      "signal": null,
      "left_processes": false,
      "log": null,
      "control_link": {
        "state": "connected",
        "variables": 25,
        "version": null,
        "late_messages": 0
      }
    }
  ],
  "outside": [],
  "traffic": {
    "before_ms": 1000,
    "unplaced": [],
    "networks": [
      {
        "name": "J1939_CAN",
        "kind": "can",
        "counted": 2,
        "senders": 1,
        "receivers": 1,
        "delivered": true,
        "unplaced": [],
        "participants": [
          {
            "name": "Engine",
            "counted": true,
            "not_counted": null,
            "virtual_time": true,
            "at_ms": 990,
            "frames_sent": 11,
            "frames_received": 0
          },
          {
            "name": "Dashboard",
            "counted": true,
            "not_counted": null,
            "virtual_time": true,
            "at_ms": 995,
            "frames_sent": 0,
            "frames_received": 11
          }
        ]
      }
    ]
  },
  "findings": [],
  "check": {
    "vehicle_sil_check": 2,
    "vehicle_sil": "<version>",
    "file": "simulation.yaml",
    "result": "passed",
    "strict": false,
    "errors": 0,
    "warnings": 0,
    "notes": 0,
    "stop_at_ms": 1000,
    "time_step_ms": 5,
    "start_timeout_ms": 30000,
    "stop_timeout_ms": 10000,
    "registry_uri": null,
    "commands": null,
    "time_lock": {
      "locked": false,
      "because": []
    },
    "findings": [],
    "file_sha256": "0be5487a0a140ce1594c6a67f6f8a4971f4a8af63b8a46a0efb5cf5ec7b0ded1",
    "hot_eligibility": {
      "eligible": true,
      "reason": null,
      "message": null
    }
  },
  "timeline": null
}
```

The CTest test `launch_run.docs` also compares the examples of this section with a real run (byte for byte, except the `vehicle_sil` version and the values shown as `<wall_ms>`, `<actual_speed>` and `<port>`).

## Recording a scenario run on a timeline (`--timeline`)

The full reference for `--timeline <file>`, manual recording (`--record`, `--record-events`, `--record-can`), `--record-after-fail-ms`, the timeline viewer, and the `vehicle_sil_timeline: 4` JSON file format (`schema/timeline.schema.json`) has moved to [timeline.md](timeline.md).

- Record scenario or manual runs (`--timeline`, `--record`, `--record-events`, `--record-can`) → [timeline.md](timeline.md)
- View a timeline file in a browser → [Viewing a timeline file](timeline.md#viewing-a-timeline-file)
- JSON format (`series[]`, `lines[]`, `recorded_to_ms`, `events[]`, `can_frames[]`) and limits → [File format](timeline.md#file-format), [Limits](timeline.md#limits)

## Recording Control Hub transport metrics (`--control-metrics`)

With `--control-metrics <file>`, `vehicle_sil_launch run` writes a snapshot of the Control Hub's SIL Kit transport counters (`vehicle_sil::control_silkit::HubTransport::stats()`) to `<file>` as UTF-8 JSON (LF line endings on every OS) at the end of the run. The launcher supports it if `features` of `vehicle_sil_launch version --json` contains `control-metrics` (and `formats.control_metrics` is `1`).

```sh
vehicle_sil_launch run simulation.yaml --stop-at-ms 1000 --control-metrics build/metrics.json
```

- `--control-metrics` is opt-in and works on `run` only (`check`, `test` and `serve` reject it with exit code 4).
- It does **not** require `--control` and does **not** require `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`: the Control Hub SIL Kit transport runs on every `vehicle_sil_launch run`.
- It does not change virtual-time progression, scenario outcomes, stdout, `run --json`, default stderr, or exit codes when writing succeeds.
- The snapshot is opt-in (normal runs without `--control-metrics` do not read `HubTransport::stats()` during shutdown). When `--control-metrics` is given, the snapshot is read once after all participants have ended and the values tap has stopped, right before closing the launcher's SIL Kit connection (`before_transport_close`), bounded by the same connection-close timeout as the close itself (if that timeout expires before the snapshot completes, the file records `status: "unavailable"`, `unavailable_reason: "internal_error"`, and `counters: null`). Zero per-step messages or per-step I/O are added.

### Format and counter semantics

The format is defined by `schema/control-metrics.schema.json` (JSON Schema Draft-07). Every documented key is always present (`null` when not applicable); readers ignore unknown keys.

```json
{
  "vehicle_sil_control_metrics": 1,
  "vehicle_sil": "0.4.0",
  "file": "simulation.yaml",
  "variant": null,
  "status": "available",
  "unavailable_reason": null,
  "source": {
    "transport": "silkit",
    "collector": "HubTransport::stats",
    "scope": "cumulative_hub_transport_lifetime",
    "collection_point": "before_transport_close"
  },
  "run": {
    "result": "passed",
    "end": "completed",
    "simulation": "reached_stop_at",
    "ok": true,
    "sim_ms": 1000,
    "wall_ms": 42,
    "time_step_ms": 1,
    "interrupted_by": null
  },
  "counters": {
    "messages": 5000,
    "bytes": 412340,
    "handler_calls": 5015,
    "handler_time_ns": 18423900,
    "max_handler_time_ns": 148200,
    "hellos": 5,
    "last_words": 5,
    "late_messages": 0,
    "undecodable": 0,
    "unknown": 0,
    "refused_hellos": 0
  }
}
```

| Key | Type | Meaning |
|---|---|---|
| `vehicle_sil_control_metrics` | integer (`1`) | Format version. |
| `vehicle_sil` | string | Launcher version (`vehicle_sil::version()`). |
| `file`, `variant` | string \| `null` | Configuration path as given on the command line and resolved variant name. |
| `status` | `"available"` \| `"unavailable"` | `"available"` iff `HubTransport::stats()` was collected (`counters` is an object and `unavailable_reason` is `null`). When `"unavailable"`, `counters` is `null` (never zero). |
| `unavailable_reason` | string \| `null` | `null` when `"available"`; otherwise `"unreadable"`, `"check_failed"`, `"stopped_before_setup"`, `"interrupted_before_setup"`, `"setup_failed"`, or `"internal_error"`. |
| `source` | object | Provenance (`transport: "silkit"`, `collector: "HubTransport::stats"`, `scope: "cumulative_hub_transport_lifetime"`, `collection_point: "before_transport_close"` or `null`). |
| `run` | object | Outcome context (`result`, `end`, `simulation`, `ok`, `sim_ms`, `wall_ms`, `time_step_ms`, `interrupted_by`). `sim_ms` and `wall_ms` are `null` when the simulation did not start or aborted in `before_start`; `time_step_ms` is `null` when no run was planned; `result` and `time_step_ms` are `null` on an uncaught launcher exception (`internal_error` without a run report), whereas a post-run close timeout before stats capture populates `run` from the completed run with `unavailable_reason: "internal_error"`. |
| `counters` | object \| `null` | Exact snapshot of `HubTransport::stats()` when `"available"`, or `null` when `"unavailable"`. |

All counters are **cumulative over the entire lifetime of `HubTransport`** (from construction to `before_transport_close`, including start-window hellos/probes, simulation steps, pause/stop transitions, and shutdown last words). They do not isolate a steady-state sub-window.

| Key of `counters` | Unit | Meaning |
|---|---|---|
| `messages` | count | Decoded `step` and `submitted` messages handed to `Hub` (excludes hellos, Ready probe replies, undecodable, and unknown-session messages). |
| `bytes` | bytes | Total received payload bytes across all three Control Hub subscribers (`hello`, `step`, `submitted`). |
| `handler_calls` | count | Total receive-handler invocations (`on_hello`, `on_step`, `on_submitted`) on the controller's SIL Kit thread while `HubTransport` was open (`>= messages`, `>= hellos`). |
| `handler_time_ns` | nanoseconds (`steady_clock`) | Cumulative time spent inside the three Control Hub receive handlers on the controller's SIL Kit thread. Do not sum with wall-clock time or process CPU time. |
| `max_handler_time_ns` | nanoseconds (`steady_clock`) | Longest single receive-handler invocation (`0 <= max_handler_time_ns <= handler_time_ns`). |
| `hellos` | count | Accepted control agent hellos. |
| `last_words` | count | Agent last-word messages answered by the hub. |
| `late_messages` | count | Virtual-time agent step messages arriving after the controller had begun a later step. |
| `undecodable` | count | Received messages that could not be decoded for this wire version (including version-mismatch hellos). |
| `unknown` | count | Messages for an unknown non-ended session, or samples/availability not matching the peer's schema. |
| `refused_hellos` | count | Hellos refused (`max_links` exceeded or session collision). |

### Atomic write and error handling

- Missing parent directories are created automatically. The file is written to a sibling temporary file (`<file>.writing-<nonce>`) and atomically renamed over `<file>`, so a pre-existing file is never left truncated or partially written.
- Empty paths, trailing-slash directory paths, and existing directories are rejected without creating a temporary file.
- If `--control-metrics` points to the same path as the configuration file, `--scenario`, `--timeline`, `--request`, `--log-dir`, or a `--control-*` file (including relative/absolute aliases and symlinks), `run` rejects it up front with exit code 4 without modifying that file. Overwriting a separate pre-existing metrics file is allowed.
- No file is written on CLI usage errors (exit code 4).
- If writing the metrics file fails at the end of a run:
  - `vehicle_sil_launch` writes `error: cannot write control metrics to <file>: <reason>` to stderr.
  - Stdout and `run --json` remain unchanged (`ok` still reflects the simulation result).
  - If the run itself already had a non-zero exit code (for example `1`, `3`, `5`, or `130`), that exit code is preserved.
  - If the run succeeded (exit code `0`, `"passed"` or `"stopped"`), the process exits with `3`.

### Relationship to `VEHICLE_SIL_TRACE`

`--control-metrics` writes a public, schema-backed, zero-perturbation summary of the Control Hub SIL Kit transport for one run and is safe to use in speed baselines and CI benchmarks. For per-step critical-path breakdowns across the launcher and all ECU processes, use the internal profiling trace (`VEHICLE_SIL_TRACE`, see [internals/trace.md](internals/trace.md)). The two can be used together, though `handler_time_ns` then includes trace span recording inside receive handlers.

## Running several scenarios (`vehicle_sil_launch test`)

`vehicle_sil_launch test [options] [--] <config> [<scenario-or-dir>...]` runs the selected scenarios one at a time for each variant of the configuration file, and puts all the results in one table. It is meant for CI: one command, and its exit code tells you whether every scenario passes on every variant.

```sh
vehicle_sil_launch test simulation.yaml                                 # every variant × <config_dir>/scenarios/
vehicle_sil_launch test simulation.yaml scenarios/                      # every variant × the scenarios in the directory
vehicle_sil_launch test simulation.yaml --variant medium a.yaml b.yaml  # one variant × the listed files
```

### Which runs, in which order

The runs are every variant × every scenario.

| Item | Rule |
|---|---|
| Order | Variants in configuration file order; within each variant, scenarios in argument order, and within each scenario with `cases:`, cases in file order. |
| A configuration file without variants | Only the scenarios (and their cases, if defined) are listed. |
| `--variant <name>` | Runs only that variant (repeatable; overrides `variant` in `--request`; the order stays the configuration file order). |
| `--case <name>` | Runs only matching cases in file order (repeatable; skips scenarios without `cases`). Exit code `4` if no scenario defines `<name>`. |
| One run | The same as `run <config> --variant <variant> --scenario <scenario> [--case <case>] --speed max` (or the `speed` set in `--request`). |
| Speed | As fast as possible unless locked to real time or overridden by `speed` in `--request`. |
| Between runs | The registry, the controller and the participant processes are created anew (no state carries over from the previous run). |
| Concurrent runs | None. |

### Selecting scenarios

Pass `<config>` as the first positional argument, followed by zero or more `<scenario-or-dir>` paths (options may appear before or after `<config>`, and `--` ends options for paths starting with `-`). When no `<scenario-or-dir>` is given, `test` defaults to `<config_dir>/scenarios`.

| Given | Scenarios run | Order |
|---|---|---|
| Omitted (`test <config>`) | All `.yaml`, `.yml`, or `.json` files directly in `<config_dir>/scenarios` | File names compared as UTF-8 byte strings |
| A directory | All files directly in it whose names end in `.yaml`, `.yml` or `.json` | File names compared as UTF-8 byte strings |
| A file | That file, whatever its extension | The order given |

- `<config>` is validated first: passing a directory as `<config>` (such as `test scenarios/`) is a usage error (exit code 4), and an unreadable `<config>` exits with 3 even if `<config_dir>/scenarios` does not exist.
- In a directory, the extension is not case-sensitive, and subdirectories are not entered.
- The directory order is the same on every OS (upper case comes before lower case).
- A scenario from a directory is shown in the table as `<directory as given>/<name>`.
- Do not put YAML files that are not scenarios in the directory (if you do, that run fails the check).
- File paths are relative to the current directory, like the configuration file.
- A path that does not exist, a missing default `<config_dir>/scenarios`, or a directory with no scenario file is a usage error (nothing runs).

### Skipped runs, failed runs and interruption

| Case | What `test` does |
|---|---|
| A run whose variant is not in the scenario's `only` | Does not run it and marks it `skipped`. |
| Every run is `skipped` | After the table, writes one line with the warning `test-nothing-run` (`nothing was run: ...`). |
| A run failed | Still carries out the remaining runs. |
| `--fail-fast` is given and a run failed | Runs nothing after the first failure (the rest are `not run`). |
| Ctrl+C (first) | Stops the current run in the same order as `run`, skips the remaining runs and writes the table up to that point (exit code 130). |
| Ctrl+C (second) | As with `run`: ends the participants without waiting for them to end. |

A run whose variant is not in `only` is the error `scenario-variant` with `run`, but `test` does not count it as a failure. If that run's configuration or scenario has other errors, it is a failure, not `skipped`.

Every run is `skipped`, for example, when the variants selected with `--variant` are in no scenario's `only`. Then nothing has been checked. By default this passes (exit code 0); with `--strict`, it fails (exit code 1).

### Accepted options

| Option | In `test` |
|---|---|
| `--json`, `--strict[=true\|false]`, `--time-policy realtime\|free`, `--describe-timeout-ms`, `--disable`, `--enable`, `--stop-at-ms`, `--external-registry`, `--participant-start-timeout-ms`, `--participant-stop-timeout-ms` | Accepted (applied the same way to every run; CLI overrides `--request`, including `--strict=false` and `--time-policy realtime`). |
| `--timeout-ms` | Accepted (the limit for each run). |
| `--variant <name>` | Runs only matching variants in configuration file order (repeatable; overrides `variant` in `--request`). |
| `--case <name>` | Runs only matching cases in file order (repeatable; skips caseless scenarios; usage error if no scenario defines `<name>`). |
| `--param <name>=<value>` | Applied only to scenarios that declare or use that parameter (overrides `params` in `--request` by name). |
| `--request <file>` | Loads shared execution settings (`variant`, `params`, `disable`, `enable`, `connect`, `time_policy`, `speed`, `strict`, `stop_at_ms`, `late_tolerance_ms`) and harmless defaults (`start_paused: false`, `after_scenario: "stop"`, `allow_scenarios: false`, `record: []`, `record_events: false`, `record_can: false`, `manual: []`); rejects batch-incompatible settings (`scenario`, `case`, `allow_scenarios: true`, `samples`, non-empty `manual`, `start_paused: true`, `after_scenario: "pause"`, non-empty `record`, `record_after_fail_ms`, `record_events: true`, `record_can: true`). |
| `--speed`, `--connect`, `--connect-virtual`, `--log-dir`, `--stdin-commands`, `--control`, `--manual`, `--timeline`, `--record`, `--record-after-fail-ms`, `--record-events`, `--record-can`, `--can-max-bytes`, `--after-scenario`, `--allow-scenarios` | Usage error on the `test` CLI (`speed` and `connect` may be set in `--request`). |
| `--scenario`, `--scenarios` | Usage error (pass scenarios positionally after `<config>`). |

If no scenario has the name given to CLI `--param`, it is a usage error (nothing runs). This keeps a typo from being silently ignored. Unused parameters originating from `--request` emit a `request-params-unused` note instead of failing.

### How the configuration file is used

`test` reads the configuration file before the first run. If it cannot be read, nothing runs and the exit code is 3. If the configuration file has check errors, every run fails (each run is checked on its own).

`test` starts every participant itself. If the configuration of a variant to run has an enabled participant with `manual: true` (one that a person starts), every run would wait for a person. So `test` reports a usage error before the first run (exit code 4; the message names the participant).

| Goal | How |
|---|---|
| Run without that participant | Disable it with `--disable <name>`. |
| Run together with that participant | Run the scenarios one at a time with `run --scenario`. |

If you disable the participant with `--disable`, a scenario with steps that use its variables fails the check of that run.

### Output of `test`

Stderr gets the same lines as with `run` (participant output, launcher lines). Before and after each run, these lines appear:

```text
[vehicle_sil_launch] test 2 of 4: variant small, scenario scn/turbo.yaml
[vehicle_sil_launch] test 2 of 4: variant small, scenario scn/turbo.yaml: skipped (the scenario is only for medium (its only))
```

Stdout gets the following, in this order (no times of day, durations or process IDs):

| Order | Content |
|---|---|
| 1 | The table, one line per run |
| 2 | For each failed run: the whole error when the table cut it, and the command to rerun that run alone |
| 3 | Findings for the whole `test` (if any) |
| 4 | The result line |

```text
variant  scenario        result
small    scn/idle.yaml   passed
small    scn/turbo.yaml  skipped  the scenario is only for medium (its only)
medium   scn/idle.yaml   FAILED   line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but ...
medium   scn/turbo.yaml  passed   1 of 3 steps was skipped, 1 warning

medium scn/idle.yaml: line 4: expect Engine.rpm ge 650: not true at 100 ms: Engine.rpm ge 650, but it was 640 (its sample of 100 ms)
to see a failed run in full, run it alone: vehicle_sil_launch run sim.yaml --speed max --variant medium --scenario scn/idle.yaml

FAILED: 4 runs, 2 passed, 1 failed, 1 skipped
```

| `result` in the table | Meaning | Right column |
|---|---|---|
| `passed` | `run` passed for that run | The number of skipped steps, of `expect`s not checked and of warnings (only those present) |
| `FAILED` | The check or the run failed (exit code 1 or 3 of `run`) | The first error (with its line, for a scenario error) and the number of the rest |
| `skipped` | The scenario's `only` does not include this variant | The variants in `only` |
| `interrupted` | The run was interrupted midway | The signal or key that interrupted it |
| `not run` | Not run (interruption, `--fail-fast`, or the launcher's SIL Kit connection did not close after an earlier run) | The reason |

- The "`expect`s not checked" of `passed` are `expect`s beside `ramp` and `wave` (`1 expect was not checked`).
- To see what the warnings of a `passed` run are, run it alone or read `runs[].run` in `--json`.
- For a `FAILED` run that has only warnings under `--strict`, the right column shows the first warning.
- A configuration file without variants gives no `variant` column.
- When any run is for a named case, a `case` column appears after `scenario` (with `-` for caseless rows).

While it runs, `test` names each participant it starts (`starting Engine`) without the long command line that `run` prints; use the `run` command below to see it. The right column is cut at 80 characters (`...` at the end). Below the table, each failed run has its command to rerun it alone (`to see a failed run in full, ...`), for up to 10 runs (then `and N more failed runs` says how to run the others). When the table cut the error, or when several runs failed, the line before the command gives the run (`<variant> <scenario> <case>`) and the whole error. The command lists the options given to `test` that apply to that run, so executing it reproduces the exact same run and effective settings. The options listed are `--case` (when the run is for a named case), CLI `--param` (only names that are in that run's scenario; parameters from `--request` stay in `--request`), CLI `--disable`, CLI `--enable`, `--strict` or `--strict=false` (when overriding `--request`), `--request` (carried over when `test` was given `--request`), `--stop-at-ms` (when passed on the CLI without `--request` or overriding `--request`), `--participant-start-timeout-ms`, `--participant-stop-timeout-ms`, `--timeout-ms`, `--describe-timeout-ms` and `--external-registry`. The command has `--speed max` when `test` ran at its default speed; it omits `--speed` when `speed` came from `--request` or when the run went at speed 1 under the time lock (see [Time of a run that is connected outside](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)), and includes `--time-policy free` or `--time-policy realtime` when explicitly set on the CLI to establish or override `--request`. If a relative configuration file path starts with `-`, it is prefixed with `./` and placed right after `run` (no trailing `["--", "<config>"]`); option values starting with `--` use inline `--opt=<value>`. Paths and values that contain white space or similar characters are enclosed in `'...'` for POSIX shell display (`sh`, `bash`). `rerun_command` is POSIX shell display only and is **not** copy-paste compatible with Windows Command Prompt or PowerShell — on Windows and in machine callers, invoke `rerun_args` directly (`subprocess.run([launcher, *args], shell=False)`) from the original working directory and direct replay outputs to a new directory.

The last line is `passed`, `FAILED` or `interrupted`, followed by the counts of runs. The counts of `interrupted` and `not run` appear only when there are such runs.

| Case | End of the last line |
|---|---|
| The remaining runs were not run because a connection did not close | `(the launcher's connection to the simulation did not close)` |
| `--strict` was given | `(--strict)` |

### Findings for the whole `test`

Findings for the whole `test` are written after the table, one line each, as `<severity>: <configuration file>: <text> [<code>]` (in `--json`, in `findings[]`).

| `code` | Severity | Meaning |
|---|---|---|
| `test-nothing-run` | Warning | No run was carried out (every run is `skipped`), so nothing was checked (a failure with `--strict`) |
| `test-runs-left` | Error | Some runs were not carried out although `test` was not interrupted |
| `test-speed-set` | Note | Some runs went at speed 1, not as fast as possible, because a `role: bridge` participant or `connect` entry connects them outside the simulation (once for the whole `test`, with the note `outside-speed-set` of the first such run) |
| `request-params-unused` | Note | Parameters from `--request` that no scenario in the batch declared or used (ignored; does not fail even under `--strict`) |

`test-runs-left` appears when the launcher's own SIL Kit connection did not close after a run (that run has the warning `connection-not-closed`; see [Stopping a run](#stopping-a-run)). `test` then ends without starting another simulation in the same process. Select the `not run` runs with `--variant` and positional scenario arguments and run them again.

### Exit codes of `test`

| Exit code | Meaning |
|---|---|
| 0 | No run failed and none was left out |
| 1 | 1 or more runs failed |
| 1 | Some runs were not carried out although `test` was not interrupted (`test-runs-left`) |
| 1 | With `--strict`, no run was carried out (`test-nothing-run`) |
| 3 | The configuration file cannot be read (nothing was run) |
| 3 | The result cannot be written, or an unexpected failure of `vehicle_sil_launch` itself |
| 4 | Usage error (nothing was run) |
| 130 | Interrupted (130 even if a run failed before) |

`test` takes no stop command, so it has no exit code 5. A case that reaches its requested virtual stop time before the scenario is decided is incomplete and counts as a failed case (exit 1). A signal interrupts the test (130), and `--timeout-ms` is a wall-clock failure (1).

`skipped` does not count as a failure. Even if every run is `skipped`, the exit code is 0 without `--strict`. The error for a participant with `manual: true` in the configuration file is also 4.

### JSON (`test --json`)

One JSON object. The rules (key order, `null`, indentation, line breaks, how versions go up and how readers handle them) are the same as for the check JSON.

| Key | Value |
|---|---|
| `vehicle_sil_test` | Format version (currently 2) |
| `vehicle_sil` | vehicle-sil version of `vehicle_sil_launch` |
| `file` | The configuration file (as given in the arguments) |
| `result` | `"passed"`, `"failed"` (every case of exit code 1), `"interrupted"`, `"unreadable"`, `"usage"` |
| `strict` | Whether `--strict` was given |
| `variants` | The variants to run (in configuration file order). Empty for a configuration file without variants |
| `scenarios` | The scenarios to run (names as shown in the table, in run order) |
| `passed`, `failed`, `skipped`, `interrupted`, `not_run` | Number of runs with each result |
| `runs[]` | Result per run (see the table below), in run order |
| `findings[]` | Why nothing was run (when `result` is `"usage"` or `"unreadable"`), and the findings for the whole `test` (`test-nothing-run`, `test-runs-left`, `test-speed-set`, `request-params-unused`). Empty if there are none |

`findings[]` has the same form as `findings[]` of the check.

Keys of `runs[]`:

| Key | Value |
|---|---|
| `variant` | The variant (`null` for a configuration file without variants) |
| `scenario` | The scenario |
| `result` | `"passed"`, `"failed"`, `"skipped"`, `"interrupted"`, `"not_run"` |
| `reason` | The right column of the table (`null` if empty) |
| `run` | The same object as `run --json` for that run (`null` for `skipped` and `not_run`): its `check` has no `participants` or `networks`; `check --json --variant <variant>` gives them once for each variant |
| `case` | Present after `run` only when the run is for a named case (`cases:`) |
| `rerun_command` | Present only when `result` is `"failed"`: POSIX shell display command to reproduce that single run alone (same command shown below the text table; **not** Windows cmd/PowerShell copy-paste compatible) |
| `rerun_args` | Present only when `result` is `"failed"`: argument array excluding the executable name (for example `["run", "sim.yaml", "--speed", "max", "--scenario", "..."]`), suitable for direct process invocation (`shell=False`) from the original working directory into a new output directory. Relative config paths starting with `-` are prefixed with `./` right after `"run"` (no trailing `["--", "<config>"]`), while `--`-prefixed option values keep `--key=value`. Inserting extra options (`--timeline`, `--record`, `--record-events`, `--record-can`, `--record-after-fail-ms`) right after `"run"` works with both new reports and legacy `["--", "<config>"]` reports (new reports also allow appending them at the end) |

`formats` of `version --json` has the version of this JSON as `test`; `features` has no entry for `test`.

## Running sequentially in one launcher (`vehicle_sil_launch serve`)

`vehicle_sil_launch serve <file>` stays running for one configuration file and executes runs one at a time as stdin `{"command":"run"}` commands arrive. Each run creates and destroys its own SIL Kit registry, controller, hub, Control Server, participant processes and scenario, and starts at virtual time 0 with no state carried over from earlier runs.

```sh
vehicle_sil_launch serve [--once] [--external-registry <uri>] [--log-dir <dir>] [--timeout-ms <ms>] \
  [--describe-timeout-ms <ms>] [--participant-start-timeout-ms <ms>] [--participant-stop-timeout-ms <ms>] \
  [--events-stall-ms <ms>] [--control <address> [--control-credentials <file>] \
  [--control-tls-cert <file> --control-tls-key <file>] [--control-audit-log <file>]] \
  [--] <file>
```

- `serve` always writes NDJSON events to stdout and reads commands from stdin (see "Resident launcher (`serve`)" in [simulation-events.md](simulation-events.md#resident-launcher-serve)). Passing `--events`, `--stdin-commands`, or `--file-only` is a usage error.
- Per-run options (`--scenario`, `--case`, `--variant`, `--param`, `--after-scenario`, `--allow-scenarios`, `--speed`, `--strict`, `--start-paused`, `--stop-at-ms`, `--disable`, `--enable`, `--manual`, `--record`, `--record-after-fail-ms`, `--record-events`, `--record-can`, `--can-max-bytes`, `--connect`, `--connect-virtual`, `--time-policy`, `--request`, `--timeline`) are not accepted on the command line; pass them in the `"request"` file or inline `"intent"` object (and `"timeline"` path) of each `{"command":"run"}` command. Runs started with `"allow_scenarios": true` also accept `{"command":"run_scenario",...}` while running.
- `{"command":"prepare"}` re-validates the bound `<file>` (`--file-only` semantics, optional `"variant"`, `"disable"`, `"enable"`, `"manual"` arrays) and replies with `prepare`; `{"command":"status"}` replies with `status`.
- With `--log-dir <dir>`, each run writes its participant logs under `<dir>/<run ID>/`.
- With `--control-credentials <file>`, the credentials file is read again before each run so callers can rotate tokens per run.
- Only one run is executed at a time. A `run` or `prepare` command received before the launcher finishes and emits `result` (returning `status.launcher_state` to `ready` or `unprepared`) is refused (`busy`); nothing is queued.
- **Per-run fault isolation**: Selective CAN `faults` rules and `vehicle_sil_can_bus_simulator` child processes are strictly scoped to the run that declared them and are never retained in resident launcher state. Whether a fault-injected run completes normally or is stopped mid-fault before `until_ms`, a subsequent clean run starts without `vehicle_sil_can_bus_simulator` and carries over no fault state.
- A run that fails, times out or is stopped is never retried automatically.

### Restrictions of `serve`

- **Fixed registry address (`registry_uri` or `manual` participants)**: multi-run `serve` (without `--once`) refuses any run whose configuration fixes the SIL Kit registry address (an explicit `registry_uri`, or a `manual` participant waiting on the default port 8500) before describing or starting any participant. The run ends with a `usage` `result` explaining the reason and the launcher returns to `ready` (or `unprepared`) in `status`. A late participant from an earlier run could otherwise join the next run under the same name, because the run ID does not cover SIL Kit participant joins. Use `vehicle_sil_launch run` or `vehicle_sil_launch serve --once` for such configurations.
- **Profiling trace (`VEHICLE_SIL_TRACE`)**: multi-run `serve` (without `--once`) refuses to start when `VEHICLE_SIL_TRACE` is set (exit code 4, with a usage `result` event), because per-run trace rings stay in the resident process. Use `vehicle_sil_launch run` or `vehicle_sil_launch serve --once` to trace a single run.

### Stopping and exit codes of `serve`

- A targeted stdin `stop` (`{"command":"stop","run":"<run ID>"}`) or a Control API `Stop` with a matching run ID stops only the current run. When the run closes cleanly, the launcher emits `result` (returning `status.launcher_state` to `ready` or `unprepared`) and accepts the next `run`.
- An optional `"force"` boolean on stdin `stop` selects idempotent graceful stop (`false`, does not escalate on repeat) or immediate force stop (`true`, cuts close wait); omitting `"force"` preserves escalating `1 -> 2` behavior.
- While a run is already closing its own SIL Kit connection, a single late `stop` for that run does not cut the close wait short; only a second `stop` (`force: true` or escalated bare `stop`) or a launcher termination request does.
- `SIGINT`, `SIGTERM`, `SIGHUP` (Windows: `CTRL_C_EVENT`, `CTRL_BREAK_EVENT`, `CTRL_CLOSE_EVENT`), stdin EOF, or closed stdout ends the launcher. If a run is active, it is stopped and its `result` sets `"launcher_ends": true`, without returning to `ready`.
- If a run cannot close its own SIL Kit connection within the limit (`connection-not-closed`) or throws an internal error, the launcher sets `"launcher_ends": true` on that run's `result` and exits immediately with code 6 so the caller can start a fresh launcher for the next run.

| Exit code | Meaning |
|---|---|
| 0 | Stdin reached EOF while idle |
| 4 | Startup usage error (including `VEHICLE_SIL_TRACE` set without `--once`) |
| 6 | A run left the launcher in an unknown state (`connection-not-closed` or internal error; `"launcher_ends": true`) |
| 130 | Interrupted by a signal or console event, stdin EOF during a run, or closed event output |

## Observing runs in Vector SIL Kit Dashboard (`--external-registry`)

By default, `vehicle_sil_launch` runs an in-process SIL Kit registry built without the Vector SIL Kit Dashboard HTTP client. Passing `--external-registry silkit://<loopback-host>:<port>` connects `run`, `serve` (including Hot Start in [gui.md](gui.md)) and `test` to a user-started external `sil-kit-registry`—such as the official Vector `sil-kit-registry` started with `--dashboard-uri`—so Vector SIL Kit Dashboard displays each run's participants (`SimulationController` and every started participant), lifecycle state transitions, and network topology.

```sh
# 1. Start Vector SIL Kit Dashboard separately (browser UI on 8080, OTLP/REST ingestion on 8082),
#    then start an official Dashboard-capable sil-kit-registry once:
sil-kit-registry --listen-uri silkit://127.0.0.1:8500 --dashboard-uri http://localhost:8082

# 2. Run any existing scenario or configuration through the external registry:
vehicle_sil_launch run --external-registry silkit://127.0.0.1:8500 \
  --speed 1 --scenario scenarios/throttle_step.yaml simulation.yaml
```

- **Opt-in and loopback only**: Without `--external-registry`, `vehicle_sil_launch` starts its own in-process registry as before. `--external-registry` accepts loopback addresses only (`127.x.x.x`, `[::1]`, `localhost`), a concrete port from `1` to `65535`, and no `/path`, `?query` or `#fragment`. It cannot be combined with `registry_uri` in `simulation.yaml` (exit code 4).
- **Per-run isolation (`silkit://<host>:<port>/vsil-<id>`)**: For every run, `vehicle_sil_launch` appends a fresh 16-hex-digit simulation name (`silkit://127.0.0.1:8500/vsil-<16hex>`) and passes that URI to `SimulationController` and every started participant (`registry_uri` in `run --json`, the `registry` event of `serve`, and `[vehicle_sil_launch] registry at ...`). Consecutive `run`, `serve`, and GUI **Start** → **Stop** → **Start** runs appear as separate Simulations in Vector SIL Kit Dashboard without mixing participant states or colliding with a closing connection from the previous run. Keep the external `sil-kit-registry` running across runs so its background worker finishes flushing `SimulationEnd` events.
- **Unreachable external registry vs unreachable Dashboard**: If `sil-kit-registry` is not reachable at `--external-registry`, `SimulationController` fails during Stage 3 before any bridge or ECU process is started (`result: "setup_failed"`, exit code 3). If `sil-kit-registry` is running while Vector SIL Kit Dashboard is not reachable, `sil-kit-registry` logs warnings locally and the simulation still runs and completes normally.
- **Participant Remote Metrics (`--silkit-config`)**: To view SIL Kit counters and statistics in Vector SIL Kit Dashboard for a participant, pass a SIL Kit participant configuration file with a `Remote` metrics sink in `participants[].command` (or in a `variants` entry) of `simulation.yaml`:

```yaml
# remote-metrics.silkit.yaml
Experimental:
  Metrics:
    UpdateInterval: 1
    Sinks:
      - Type: Remote
```

```yaml
participants:
  - name: Engine
    command: [engine/vehicle_sil_engine_ecu, --silkit-config, remote-metrics.silkit.yaml]
    step_ms: 10
```

  `UpdateInterval` is measured in wall-clock seconds (minimum `1` second), so run paced (`--speed 1`, or an interactive GUI run) for at least 1–2 wall-clock seconds when inspecting periodic metrics; unpaced `--speed max` runs that finish in milliseconds complete before the first periodic flush.

## Passive external CAN monitoring (`vehicle_sil_launch monitor`)

`vehicle_sil_launch monitor` attaches passively to an external loopback SIL Kit registry without starting or coordinating a simulation, and prints or streams observed CAN / CAN FD frames on the named networks (feature `can-monitor` in `version --json`).

```sh
vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1
vehicle_sil_launch monitor --registry silkit://127.0.0.1:8500 --network CAN1 --network CAN2 --json --stdin-commands
```

| Option | Meaning |
|---|---|
| `--registry <uri>` | Required. Loopback SIL Kit registry URI (`127.x.x.x`, `[::1]`, `localhost`, concrete port `1`–`65535`, no `/path`, `?query`, or `#fragment`). |
| `--network <name>` | Required, repeatable (`1`–`32` unique non-empty names without control characters). Explicit CAN network names to tap passively. |
| `--name <participant>` | Optional SIL Kit participant name without control characters (default: `vehicle_sil_can_monitor_<pid>`). |
| `--json[=true\|false]` | Stream Events v4 NDJSON (`hello`, `can_status`, `can_batch`, `can_dropped`, `heartbeat`) to stdout instead of human-readable text lines (see "[Standalone CAN monitor (`monitor --json`)](simulation-events.md#standalone-can-monitor-monitor---json)"). |
| `--stdin-commands[=true\|false]` | Read JSON `{"command":"stop"}` on stdin and stop cleanly on stdin EOF. |
| `--timeout-ms <ms>` | Stop monitoring automatically after `<ms>` wall-clock milliseconds (`1`–`86400000`). |
| `--events-stall-ms <ms>` | Abort `--json` if writing events to stdout makes no progress for `<ms>` milliseconds (`1000`–`86400000`; default `30000`). |

- **Non-intrusive passive attachment (`autonomous-nosync`)**: `monitor` joins SIL Kit in `OperationMode::Autonomous` with **no** `TimeSyncService` (`virtual_time` disabled, `listen_on_network: false`). It never paces, pauses, or blocks coordinated virtual-time runs. Each CAN tap is strictly RX-only: it never calls `SetBaudRate()` or `SendFrame()`.
- **Explicit `--network` names required**: SIL Kit does not expose a discoverable list of active CAN buses to a passive participant, so every network to observe must be passed explicitly with `--network`.
- **Pre-start join and mid-run late join**: `monitor` enables its live capture ring before completing participant startup, so pre-start joins capture from the first frame. Mid-run late joins to an already running simulation or external registry typically complete peer handshake in ~2–9 ms when peers are active, or up to one simulation step when synchronous peers are sleeping between steps; frames transmitted before handshake completion are not observed retroactively.
- **Virtual timestamps vs untimed frames**: Frames emitted by time-synchronized participants carry their virtual timestamp (`at_ms >= 0` in `--json`, `<ms>` with 3 decimal places in text output). Frames from untimed or asynchronous senders (SIL Kit `timestamp < 0`) are preserved rather than dropped, appearing with `at_ms: null` in `--json` and `-` in text output (`<time_ms or ->  <bus>  <STD|EXT>[ FD][ RTR]  <0xID>  [<dlc>][  <hex>]`).
- **Bus observation vs ECU reception**: Observed frames reflect passive traffic on the virtual CAN bus and do not confirm that a specific target ECU received or processed them.

| Exit code | Meaning |
|---|---|
| 0 | Stopped cleanly (`{"command":"stop"}`, stdin EOF with `--stdin-commands`, or `--timeout-ms` elapsed) |
| 3 | External registry connection or runtime startup failure |
| 4 | Usage or argument validation error |
| 130 | Interrupted by an OS signal (`SIGINT`, `SIGTERM`, Ctrl+C) |

## Migrating from v0.6.0 CLI

The `vehicle_sil_launch` CLI was tightened after v0.6.0 to make command parsing stricter and everyday `run` usage clearer. Update scripts that rely on the old syntax as follows:

| Area | v0.6.0 behavior | Current behavior & migration |
|---|---|---|
| Pre-command options | Options before `<command>` (such as `vehicle_sil_launch --json run sim.yaml`) were accepted. | Rejected with exit code 4. Place all options after `<command>` (`vehicle_sil_launch run --json sim.yaml`). Top-level `--help`, `-h`, and `--version [--json]` remain accepted. |
| `--late-tolerance-ms` | Accepted on `check`, `run`, and `test` CLI. | Removed from the CLI (exit code 4). Set `"late_tolerance_ms"` in a `--request` JSON file (or `serve` `intent`). |
| `run` recording options without `--timeline` | `--record`, `--record-after-fail-ms`, `--record-events`, and `--record-can` without `--timeline` were silently ignored (exit code 0). | Passing them on the `run` CLI without `--timeline` now fails with a usage error (exit code 4). Add `--timeline <file>`, or disable inherited request flags with `--record-events=false` / `--record-can=false`. Recording fields coming only from `--request` without `--timeline` remain allowed and emit the note `request-record-unused`. |
| `--events` and usage stderr | `--events` printed a dedicated migration error, and usage errors printed the full help text on stderr. | `--events` is rejected as an unknown option (exit code 4; use `serve --once` or `serve`). Usage errors print a concise 1-line hint pointing to `vehicle_sil_launch <command> --help` (`--json` `result: "usage"` and exit code 4 are unchanged). |
| `--key=value`, `--flag=true\|false`, and `--after-scenario` | Only `--key value` and additive boolean flags were accepted; `after_scenario` was request-file only. | `--key=value`, `--flag=true\|false` (bidirectional `--request` overrides such as `--strict=false`, `--start-paused=false`, `--record-events=false`, `--record-can=false`), and `--after-scenario stop\|pause` on `run` / `check` are now supported. |
| `test` scenario arguments and `--request` | `test` required `--scenarios <dir or files>...` and only accepted `stop_at_ms` / `late_tolerance_ms` in `--request`. | `--scenarios` is removed (exit code 4). Pass scenarios positionally after `<config>` (`test sim.yaml scenarios/` or `test sim.yaml` defaulting to `<config_dir>/scenarios`). `test --request` now accepts shared execution settings (`variant`, `params`, `disable`, `enable`, `connect`, `time_policy`, `speed`, `strict`, `stop_at_ms`, `late_tolerance_ms`) and harmless defaults. |

```sh
# Before (v0.6.0):
vehicle_sil_launch --json run sim.yaml --late-tolerance-ms 25 --scenario scn.yaml

# After: put late_tolerance_ms in bench.json and pass options after the command:
vehicle_sil_launch run sim.yaml --json --request bench.json --scenario scn.yaml --strict=false
```

## See also

- How to write the configuration file, and the list of arguments → [simulation-config.md](simulation-config.md)
- Connecting a bus outside (`--connect`, `connections`) → [simulation-connect.md](simulation-connect.md)
- Timeline recording (`--timeline`, `--record`, `--record-events`, `--record-can`) and format → [timeline.md](timeline.md)
- The check and its findings → [simulation-check.md](simulation-check.md)
- The events of `serve [--once]`, and stdin commands → [simulation-events.md](simulation-events.md)
- How to write scenarios → [scenario.md](scenario.md)
- Reading and writing the variables of a running simulation from a program → [control-api.md](control-api.md)
- How to run on several computers → [howto/multi-pc.md](howto/multi-pc.md)
