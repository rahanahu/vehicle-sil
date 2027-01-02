# Scenarios (`vehicle_sil_launch run --scenario`)

[日本語](ja/scenario.md)

This is the reference for the scenario file format and for the rules that apply when a scenario runs: timing, the values that conditions see, results, finding codes and output. To try scenarios one step at a time, start with the guide [Write tests with scenarios](howto/scenario-tests.md).

| To find | See |
|---|---|
| Keys, and how to write values and conditions | [File format](#file-format) |
| When a step starts and ends | [Timing](#timing) |
| The values that conditions see | [Values that conditions see](#values-that-conditions-see) |
| The ECU step in which a write is applied | [Writes](#writes) |
| Waveform types and keys | [Waveforms (`wave`)](#waveforms-wave) |
| Overlaying a dither (`dither`) | [Overlaying a dither (`dither`)](#overlaying-a-dither-dither) |
| `expect` beside `ramp` and `wave` | [Checking values during a ramp or wave](#checking-values-during-a-ramp-or-wave) |
| Asserting on CAN/J1939 messages and decoded signals (`codecs`, `expect_can`) | [CAN and J1939 assertions (`codecs`, `expect_can`)](#can-and-j1939-assertions-codecs-expect_can) |
| Using one scenario for several variants, requests or configurations | [Reusing a scenario](#reusing-a-scenario) |
| Parameters, variants and skipped steps | [Variants and parameters](#variants-and-parameters) |
| Comparing direct, template + case, and GUI-recorded scenarios | [Comparing the 3 ways to write a scenario](#comparing-the-3-ways-to-write-a-scenario) |
| How the result is decided, and the finding codes of a run | [Results](#results) |
| The finding codes of the check | [Check (`check --scenario`, start of `run --scenario`)](#check-check---scenario-start-of-run---scenario) |
| Human-readable output and JSON keys | [Output](#output) |
| Which values decide the result, and how to read an unknown one | [Values that carry the result](#values-that-carry-the-result) |
| Using a scenario with `--control` | [Watching variables during a run (`--control`)](#watching-variables-during-a-run---control) |
| Options you cannot combine, and what scenarios cannot do | [Incompatible options and limitations](#incompatible-options-and-limitations) |
| Which features a launcher has, and how to probe a binary | [Launcher feature names (`features`)](#launcher-feature-names-features) |

### Which feature should I use?

If you are new to scenarios, start with the hands-on walkthrough in [Write tests with scenarios](howto/scenario-tests.md) (it covers runnable examples, `check`/`run` outputs, and failure reading step by step). Use this map to jump directly to the right mechanism:

| Goal | Use | Reference |
|---|---|---|
| Learn scenarios end to end with runnable examples | Step-by-step guide | [Write tests with scenarios](howto/scenario-tests.md) |
| Set signals, sweep inputs, wait for conditions, or assert outputs | `set`, `ramp`, `wave`, `dither`, `wait_until`, `expect` (`within_ms`, `hold_for_ms`) | [File format](#file-format), [Values that conditions see](#values-that-conditions-see) |
| Guard a `set` write with a runtime condition (`< P` boundary, `set` only) | `if:` on `set` | [Conditional `set` (`if`)](#conditional-set-if) |
| Detect single-step consecutive-sample changes (`changed`, `rising`, `falling`) | `{ transition: ... }` in `expect` / `wait_until` | [Conditions](#conditions) |
| Match at least one of several single-comparison branches | Single-layer `any:` in `expect` / `wait_until` | [Conditions](#conditions) |
| Compute reusable stateful or cross-ECU read-only `real` signals | Derived variable plugins (`--derived`, `--allow-derived-plugin`) | [Derived variable plugins](derived-plugins.md) |
| Repeat a relative-time stimulus-and-check cycle N times | `repeat` | [Repeating steps (`repeat`)](#repeating-steps-repeat) |
| Test ECU power-cycle / process restart (fresh state, new generation) | `stop`, `start` | [Starting and stopping an ECU (`start`, `stop`)](#starting-and-stopping-an-ecu-start-stop) |
| Cut bus communication while keeping the ECU process and state alive | `ecu.connected`, `ecu.bus.<net>.*`, or `faults` | [Disconnecting an ECU from the bus](#disconnecting-an-ecu-from-the-bus) |
| Assert directly on Raw CAN / J1939 frames and decoded signals | `codecs`, `expect_can` | [CAN and J1939 assertions (`codecs`, `expect_can`)](#can-and-j1939-assertions-codecs-expect_can) |
| Reuse one scenario across variants, parameters, cases, or templates | `params`, `cases`, `template`, `only`, `absent: true` | [Variants and parameters](#variants-and-parameters) |
| Run adaptive loops, arbitrary branching (`else`, non-`set` guards), or cross-run sweeps | Python Control SDK (`vehicle_sil_control`) | [Read and write signals from outside](howto/operate-signals.md) |
| Confirm which scenario syntax and CLI flags your installed binary supports | `version --json`, `check --help`, `check --scenario-only` | [Target binary capability check](#target-binary-capability-check) |

A scenario is a file that sets ECU variables in a fixed sequence of steps and checks the results. `vehicle_sil_launch run <config> --scenario <scenario>` starts the simulation, runs the scenario to its end, stops, and reports the result in its exit code. A scenario is an automated test in itself.

With the same build, the same configuration file and the same scenario, the result is the same: which steps passed or failed, at which virtual time and with which values. A decision uses only virtual time and the values the ECUs send; there are no real-time waits or timeouts. So the result does not depend on the speed of the computer, on `speed`, on how much work the ECUs do, or on moving time during the run (pause, step, speed, `run_until`; see [Watching variables during a run (`--control`)](#watching-variables-during-a-run---control)).

This holds when:

- every participant runs in virtual time (`--describe` reports a time step for each ECU), and nothing connects the run outside the simulation (no `--connect`, no enabled `role: bridge` participant). `check --json` (and the `check` of `run --json`) names what connects a run outside in `time_lock.because`. A run that is connected outside runs in real time and gets input that differs every time, so its result is not promised to be the same;
- the ECUs themselves do not depend on real time or random numbers, and send their values within their steps (otherwise the run gets the warning `control-link-late-values`). What a participant outside the time synchronization does (an ECU without a time step, a `describe: false` participant, or one that is not in the configuration) can change the result. Of these, the launcher knows only the ECUs without a time step (the note `unsynchronized-time-changed`);
- the build is the same: the integer rounding of `sine`, `chirp` and `lag` can differ by 1 between operating systems and compilers (see [How values are computed](#how-values-are-computed)).

The controller's time step (`time_step_ms`), an `incomplete` run and a run that ended at `stop_at_ms` have their own exceptions: see "Recording a run on a timeline (`--timeline`)" in [timeline.md](timeline.md).

A scenario can use the variables that an ECU built with `ecu_main` declares, together with the built-in bus connection variables `ecu.connected` and `ecu.bus.<net>.{connected,tx,rx}` (see "Exposing variables (`--registry-uri`)" and "Built-in bus connection variables" in [ecu-executable.md](ecu-executable.md#built-in-bus-connection-variables)). `participants[].variables` in the output of `vehicle_sil_launch check --json` lists their names. Runtime-added `peer.*` and `j1939.<net>.*` monitoring variables are available only through the Control API and the browser GUI (they are not included in `--describe` and can neither be read nor written in scenarios; see "Peers and variable information (`peers()`, `watch()`)" in [control-api.md](control-api.md#peers-and-variable-information-peers-watch)). Scenarios do not use gRPC, so they also work in a build without the Control Server.

On this page, a "step" is one item of the scenario's `steps`. One advance of virtual time by an ECU or by the controller is an "ECU step" or a "controller step" (together, "simulation steps").

## Example

[examples/ecu_main/scenarios/throttle_step.yaml](../examples/ecu_main/scenarios/throttle_step.yaml) is a scenario for the Engine and Dashboard ECUs of [examples/ecu_main](../examples/ecu_main).

```yaml
vehicle_sil_scenario: 2
name: throttle step
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - after_ms: 50
    expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }
    hold_for_ms: 100
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
  - ramp: { Engine.engine.throttle: { to: 0, over_ms: 200 } }
  - expect: { Engine.engine.speed: { le: 1000 } }
    within_ms: 100
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml   # check only
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

The run prints this to stdout. The participants' own lines and one line per step (`[vehicle_sil_launch] scenario: line 10: ...: ok at 330 ms`) go to stderr.

<!-- vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario scenarios/throttle_step.yaml (throttle step): 6 steps

run: the simulation ran until the scenario was over (705 ms) and ended

scenario scenarios/throttle_step.yaml (throttle step): passed, 6 of 6 steps passed

line  step                                                              result  at
8     set Engine.engine.throttle = 50                                   ok      0 ms
10    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
12    expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms)  ok      490 ms
15    expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)   ok      490 ms
17    ramp Engine.engine.throttle to 0 over 200 ms                      ok      700 ms
18    expect Engine.engine.speed le 1000 (within 100 ms)                ok      700 ms

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 705 ms)

network    participant  sent  received
J1939_CAN  Engine          8         0
J1939_CAN  Dashboard       0         8

passed: 0 errors, 0 warnings, 0 notes
```

`at` is the virtual time at which the step's result was decided (see [Results](#results)). The run stops at 705 ms, when the scenario is over.

### Disconnecting an ECU from the bus

Writing `false` to `<participant>.ecu.connected` disconnects that ECU from every bus while it keeps running. The frames it sends do not reach the bus, and it receives no frames from the bus. Writing `true` reconnects it (see "Disconnecting from the bus (`ecu.connected`)" under "The `Ecu` class" in [internals/execution.md](internals/execution.md#disconnecting-from-the-bus-ecuconnected)). Use this to test that the other ECUs correctly detect that an ECU they talk to is gone.

[examples/ecu_main/scenarios/engine_disconnect.yaml](../examples/ecu_main/scenarios/engine_disconnect.yaml) disconnects Engine at 300 ms and checks that Dashboard detects the loss of the engine speed (`dashboard.engine_lost` is true when no engine speed has arrived for 300 ms). It then reconnects Engine and checks that Dashboard recovers.

```yaml
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Engine.ecu.connected: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

To disconnect or reconnect a single bus `<net>` (CAN, LIN, or Ethernet) and direction (`connected` for both TX and RX, `tx`, or `rx`) during a run—including conditionally after `wait_until`—write `false` / `true` to `<participant>.ecu.bus.<net>.{connected,tx,rx}` in `steps:` (`set:`), from the Python Control SDK, or from the browser GUI variable controls:

```yaml
steps:
  - wait_until: { Dashboard.dashboard.engine_speed: { ge: 1000 } }
    timeout_ms: 500
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

To suppress CAN traffic over fixed virtual-time windows `[from_ms, until_ms)` at the simulated bus without editing `simulation.yaml`, declare top-level `faults` directly in the scenario file (usable with `check`, `run`, and `test`). See "Choosing between bus-level `faults` and ECU-side gates" in [simulation-run.md](simulation-run.md#choosing-between-bus-level-faults-and-ecu-side-gates) for when to use `faults` versus `ecu.bus.<net>.*` / `ecu.connected`, `announce_again()` differences, and `CanBusSimulator` queue caveats.

## File format

A scenario is written in YAML following the shared YAML 1.2 Core input contract ([yaml-input-contract.md](yaml-input-contract.md)), or in JSON for `.json` files. Keep it in a file of its own, separate from the configuration file. Use `python3 -m vehicle_sil_control migrate-check <file>` to inspect legacy scenario files before upgrading their format version.

How the format grows:

- New words (keys, steps, conditions) are added without raising the version (`vehicle_sil_scenario: 2`). `vehicle_sil_launch version --json` shows them in `features` (see [Launcher feature names (`features`)](#launcher-feature-names-features)).
- The file is closed: a key that the launcher does not know is an error (`unknown-key`). An older launcher refuses a new word; it does not skip it silently.
- The version goes up when a word changes its meaning, is removed, or gets another default value. A file of an older version is refused with `format-version`.

### Top-level keys

| Key | Required | Meaning |
|---|---|---|
| `vehicle_sil_scenario` | Yes | The format version: `2` (legacy JSON format `1` is still accepted for `.json`). |
| `name` | No | The name of the scenario. The output shows it. |
| `samples` | No | How often the ECUs whose values the scenario reads send them: `every_step` (the default) or `as_sent`. See [How often the ECUs send their values](#how-often-the-ecus-send-their-values-samples). |
| `only` | No | The list of variants on which this scenario runs (`only: [small, medium]`). Without it, the scenario runs on every variant. See [Limiting a scenario to variants](#limiting-a-scenario-to-variants-only). |
| `params` | No | Default values of parameters (name → value). Use a parameter by writing `${name}` where a step takes a value. See [Parameters](#parameters-params-name). |
| `cases` | No | Named execution cases (`<name>: { params?, only? }`). Overrides parameters per case and optionally narrows `only`. See [Named cases (`cases`, `--case`)](#named-cases-cases---case). |
| `inputs` | No | Declarations per input (variable → `{ dither: <waveform> }`). Overlays a fine dither on the input from the start of the scenario. See [Overlaying a dither](#overlaying-a-dither-dither). |
| `end_ms` | No | Optional virtual end time in milliseconds (`0` to `10^12`). When all steps pass, the scenario holds until `end_ms` before finishing. Must not be earlier than the static end of the steps. |
| `faults` | No | Selective CAN communication fault rules (`network`, `participant`, optional `controller`, `direction`: `tx`/`rx`/`both`, `from_ms`, `until_ms`). Declaring `faults` in a scenario lets `check`, `run`, and `test` run fault injection without editing `simulation.yaml`. See [Selective CAN fault injection](simulation-config.md#selective-can-fault-injection-faults). |
| `codecs` | No | List of CAN/J1939 signal codec files (`{ network, file, dbc_mode? }`) attached to configured CAN networks for `expect_can` steps. Combined with `networks[].codecs` from `simulation.yaml`. See [CAN and J1939 assertions (`codecs`, `expect_can`)](#can-and-j1939-assertions-codecs-expect_can). |
| `steps` | Yes | The list of steps (at least 1). They run in order from the top. |

### Step keys

A step has one action and a time. Only `ramp` and `wave` can also have an `expect` (see [Checking values during a ramp or wave](#checking-values-during-a-ramp-or-wave)).

| Action | Syntax | What it does |
|---|---|---|
| `set` | `set: { <variable>: <value>, ... }` | Sets the values. |
| `ramp` | `ramp: { <variable>: { to: <value>, over_ms: <ms>, from: <value> }, ... }` | Moves the value along a straight line over `over_ms`. `from` is optional. |
| `wave` | `wave: { <variable>: { <waveform>: { ... }, around: <value>, for_ms: <ms> }, ... }` | Moves the value in a given waveform (`sine`, `square` and others). See [Waveforms](#waveforms-wave). |
| `dither` | `dither: { <variable>: { <waveform>: { ... } }, ... }`, `dither: { <variable>: none }` | Changes the dither overlaid on the input from the step's time. `none` removes it. See [Overlaying a dither](#overlaying-a-dither-dither). |
| `wait_until` | `wait_until: { <variable>: <condition>, ... }` | Waits until the condition holds. |
| `expect` | `expect: { <variable>: <condition>, ... }` | Checks that the condition holds at the step's time. |
| `expect_can` | `expect_can: { network: <net>, j1939\|raw: { ... }, match: first\|any, expect?: { ... } }` | Watches a CAN network for a matching J1939 or raw CAN message (and optional decoded signal expectations) within `within_ms`. See [CAN and J1939 assertions (`codecs`, `expect_can`)](#can-and-j1939-assertions-codecs-expect_can). |
| `start` | `start: <participant>` | Starts a stopped or standby (`enabled: false`) managed virtual-time ECU as a new generation. Literal registered participant name only. See [Starting and stopping an ECU (`start`, `stop`)](#starting-and-stopping-an-ecu-start-stop). |
| `stop` | `stop: <participant>` | Cleanly stops a running managed virtual-time ECU and ends its scenario operation state. Literal registered participant name only. See [Starting and stopping an ECU (`start`, `stop`)](#starting-and-stopping-an-ecu-start-stop). |
| `parallel` | `parallel: { branches: [ { steps: [ ... ] }, ... ] }` | Runs fixed-duration branches from the same start time (see [Fixed-time parallel branches (`parallel`)](#fixed-time-parallel-branches-parallel)). |
| `repeat` | `repeat: <n>` with `steps: [ ... ]` | Repeats a non-empty list of relative-time steps a fixed positive integer number of times at load time (see [Repeating steps (`repeat`)](#repeating-steps-repeat)). |
| `template` | `template: <path>` | Expands the steps of a scenario template file (`vehicle_sil_scenario_template: 2`). See [Step templates](#step-templates-template-vehicle_sil_scenario_template). |

| Key that goes with an action | Actions | Meaning |
|---|---|---|
| `name` | Any | Optional human-assigned name for the step, shown in run output and failure messages. Must be non-empty, non-whitespace-only, and contain no control characters; supports `${name}` parameter interpolation. |
| `at_ms` | Any | The time of the step (virtual time in milliseconds, 0 or more). |
| `after_ms` | Any | The time of the step, in milliseconds (0 or more) after the end of the previous step. |
| `after_steps` | `set`, `ramp`, `wave` | The time of the step, as a non-negative integer count of the target ECU's steps (`n × P`, converted to a fixed millisecond delay) after the planned end of the previous step. Mutually exclusive with `at_ms` and `after_ms`. See [Timing](#timing). |
| `if: { <variable>: <condition>, ... }` | `set` | Optional guard condition evaluated once at step start against the latest required sample strictly before the send-window boundary `P`. Rejected on all other actions (including `template` calls) and at static time `0`. See [Conditional `set` (`if`)](#conditional-set-if). |
| `params` | `template` | Arguments (`name: value`) passed to the template's declared `parameters`. |
| `steps` | `repeat` (required) | Non-empty list of relative-time steps repeated by `repeat` (no `at_ms` inside). |
| `timeout_ms: <ms>` | `wait_until` (required) | If the condition does not hold within this time, the step fails. |
| `within_ms: <ms>` | `expect`, `expect_can` (required) | For `expect`: passes if the condition holds at least once in `[T, T + within_ms]`. For `expect_can`: inclusive virtual-time window `[T, T + within_ms]` to wait for a matching CAN/J1939 message. The scenario moves to the next step as soon as the step passes. |
| `hold_for_ms: <ms>` | `expect` | Checks that the condition holds in every sample of `[T, T + hold_for_ms]`, both ends included; add `after_ms` of at least one ECU step before a following `set` on a watched variable (see [Values that conditions see](#values-that-conditions-see)). |
| `expect: { <variable>: <condition>, ... }` | `ramp`, `wave` | Checks that the condition holds all the time the value moves (from the step's time to its end). |
| `undersampled: ok` | `wave`, `dither` | The check does not report the step's waveform even if it is finer than the ECU step. |

A step with none of `at_ms`, `after_ms`, or `after_steps` is the same as `after_ms: 0`. `at_ms`, `after_ms`, and `after_steps` are mutually exclusive. `at_ms` cannot follow a wait step (`wait_until`, `expect` with `within_ms`, `expect_can`, `start`, or `stop`) — `check` rejects it with `[scenario-time]`, so use `after_ms` or `after_steps` instead (see [Timing](#timing)).

`within_ms` is measured from that step's start time `T`, checking `[T, T + within_ms]`. Consecutive steps without `at_ms` start at the end of the previous step (`after_ms: 0`), so their windows chain serially rather than starting from the same `T`:

```yaml
steps:
  - at_ms: 100
    set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

Here, the second step starts at `T = 100 ms` and checks `[100, 600]`. If it holds at 330 ms and ends at 340 ms (see [Timing](#timing)), the third step starts at `T = 340 ms` and checks `[340, 540]`.

### Variables and values

Write a variable as `<participant>.<variable name>`. The part up to the first `.` is the participant name; the rest is the name of the variable inside the ECU. A variable name may contain `.`: the variable `engine.speed` of participant `Engine` is `Engine.engine.speed`.

Write each value to match the variable's type.

| Variable type | Value |
|---|---|
| bool | `true` or `false` |
| integer | An integer (hexadecimal is allowed) |
| real | A number (decimal only) |
| enum | The name or the value of an item (the value may be hexadecimal) |

Rules for hexadecimal (`0x1F`):

| Topic | Rule |
|---|---|
| Where it is allowed | Integer and enum values: the value of `set`, `from` and `to` of `ramp`, the values of `wave`, the value of a condition, and parameters (`params`, `--param`) used in those places. |
| Where it is not allowed | Real values, times, `amplitude` and `tolerance` are decimal only. |
| Prefix and case | Use lowercase `0x` only (`0x1F`). Uppercase `0X1F` is rejected with `yaml-number-spelling` (quote `"0X1F"` if specifying an enum item with that exact name). |
| Quotes | Do not quote it. `"0x1F"` is a string and gives the same error as a quoted number (unless matching an enum item named `"0X1F"`). |
| Sign | Do not add a sign (`-0x10` and `+0x10` are rejected). Write negative values in decimal. |
| Output | Step texts and results show decimal: a step that sets `0x1F` shows `= 31`. |
| Out-of-range errors | Show both hexadecimal and decimal (`is 0x65 (101), outside its range`). |

The kind of declaration decides which variables a scenario can write.

| Kind of variable | Write | Read (conditions) |
|---|---|---|
| Input | Can be written with `set`, `ramp` and `wave`. | Yes. |
| Parameter | Can be written only with a `set` at time 0 (applied before the first simulation step); rejected at check time in dynamic scenarios (`run_scenario`, since step 0 has already passed). | Yes. |
| Output | Cannot be written. | Yes. |

Values of `set`, `ramp` and `wave` must be within the variable's range (`min`, `max`), checked using exact integer bounds for `integer` and `enum` (both by item name and by value) without floating-point rounding above `2^53`. `set` and `enum` (`points`, CSV, names, values, and inherited bases) support the full 64-bit signed integer range (`int64_t`), while `ramp`, `wave`, and `dither` on `integer` variables operate in the signed 32-bit integer range `-2147483648` to `2147483647` (`int32_t`; use `set` for larger 64-bit integers). For `integer` `ramp` and `points` with integer endpoints and no overlay, linear interpolation matches exact rational rounding; fractional endpoints on integer waveforms use direction-normalized fused multiply-add for forward/reverse symmetry (exact decimal rational arithmetic is not guaranteed for arbitrary fractional endpoints or superimposed waves). `ramp` works only on integer and real variables (integer values are rounded). Each waveform of `wave` works on certain types only.

### Conditions

A condition is a comparison, nothing more. A bare value means "equal". A mapping (the form `{ ge: 1700 }`) takes these operators:

| Operator | Holds when | Types |
|---|---|---|
| `eq` | Equal | Any |
| `ne` | Not equal | Any |
| `ge` | Greater than or equal | integer, real |
| `le` | Less than or equal | integer, real |
| `gt` | Greater than | integer, real |
| `lt` | Less than | integer, real |
| `near` and `tolerance` | The difference is at most `tolerance` | integer, real |

- With several operators on one variable, all of them must hold (`{ ge: 1700, le: 1900 }`).
- With several variables in one step, the conditions of all the variables must hold.
- Instead of a constant value, any operator above or a shorthand equality condition can compare against another variable's runtime sample with `{ variable: <participant>.<variable> }`:

```yaml
  - expect:
      Dashboard.dashboard.engine_speed:
        near: { variable: Engine.engine.speed }
        tolerance: "${max_lag_rpm}"
      Dashboard.dashboard.engine_lost: { ne: { variable: Engine.ecu.connected } }
```

- Variable-to-variable type rules: `integer` and `real` variables can be compared with each other across all 7 operators (exact 64-bit integer and integer-to-double comparison without `2^53` precision loss); `bool` variables take `eq` or `ne` with another `bool`; `enum` variables take `eq` or `ne` with another `enum` whose `(name, value)` item set is identical regardless of order (when underlying integer values match, use `variables.<name>.map` in `simulation.yaml` to align item names or shared subsets). Comparing a variable with itself is an error (`scenario-value`), and `${name}` parameters are not allowed inside `variable:` (`scenario-param`; `tolerance` still accepts `"${name}"`). Arithmetic expressions, inline `scale`/`offset`, general `not`, nested `any`/`all`, and past-time offsets are not supported.
- **Single-layer OR (`any:`)**: in standalone `expect` and `wait_until` steps, write `any:` with a non-empty list of single-variable, single-comparison items to pass when at least one branch holds at an evaluation point where **every** branch has a healthy, fresh, finite observation:

```yaml
  - at_ms: 100
    expect:
      any:
        - Engine.engine.speed: { lt: 10 }
        - Engine.engine.speed: { gt: 20 }
  - wait_until:
      any:
        - Engine.engine.speed: { ge: 1700 }
        - Dashboard.dashboard.engine_speed: { ge: 1700 }
    timeout_ms: 500
```

  - **Syntax rules and static rejections (`check`)**: `any:` must be the only key in `expect:` or `wait_until:` (mixing sibling keys is rejected), its value must be a non-empty list, and each list item must map exactly one `<participant>.<variable>` to a constant scalar value or one comparison operator (including `{ near: ..., tolerance: ... }` and `${param}` values). Nested `any:`/`all:`/`not:`, multi-key items, multiple comparison operators in one item (`{ ge: 10, le: 20 }`), `availability:`, `transition:`, `{ variable: ... }`, `any:` inside conditional `set`'s `if:` guard, `expect:` beside `ramp`/`wave`, and `samples: as_sent` are all rejected at check time. General `not:` is not provided (use `ne`). If any variable referenced in `any:` is `absent: true` or belongs to a participant excluded by the chosen variant, the entire step is skipped rather than dropping one branch.
  - **Healthy-observation semantics (`samples: every_step`)**: a `true` branch never hides an unhealthy branch (disconnected or stopped ECU, missing/stale sample under `every_step`, unobserved first step, no value yet after startup/restart, non-finite `NaN`/`Inf`, or an `Invalid`/unobserved `--derived` variable). For point `expect` and `hold_for_ms`, any unhealthy branch fails (or marks the run `incomplete` for missing `every_step` coverage), while healthy branch handoff across samples is allowed during `hold_for_ms`; when all branches are healthy and all evaluate to `false`, every branch is recorded in the failure. For `wait_until` and `expect` with `within_ms`, the step keeps waiting while any branch is unhealthy and passes at the first evaluation point where all branches are healthy, `every_step` coverage holds, and at least one branch is `true`.
  - **Timeline compatibility**: `run --timeline` emits `"combinator": "any"` on `steps[].watch` only for `any:` steps (omitted for implicit AND steps so existing AND timelines are unchanged). Older timeline readers that ignore unknown keys are not guaranteed to interpret `"combinator": "any"`.
- **I/O availability (`availability`)**: a condition mapping can also check the ECU-reported I/O availability of the left-hand variable (`VariableOptions::availability` / `set_availability()`) with `availability: active | inactive | unknown` (or `"${param}"` expanding to one of those three strings; YAML 1.1 boolean words such as `on`, `off`, `yes`, `no`, `true`, `false` are rejected with `scenario-value`).

```yaml
  - wait_until:
      AuxEcu.aux.lever_pos: { availability: "${expected_avail}" }
    timeout_ms: 500
  - expect:
      AuxEcu.aux.lever_pos: { availability: active, near: 0.8, tolerance: 0.05 }
    within_ms: 100
```

  - **Pure vs. compound conditions and simultaneous observation**: a pure availability condition (`{ availability: active }`, with no value operator) passes as soon as a complete availability report arrives with that state, even under `samples: as_sent`. A compound condition (`{ availability: active, ge: 0.5 }` or `{ availability: active, eq: { variable: Other.y } }`) requires the variable's availability to equal the expected state **and** a value sample taken at or after the time the variable transitioned to that state (`value_time >= availability_since_time`) that satisfies all value comparisons. Under `samples: every_step` (the default), a step that changes both value and availability simultaneously passes at that step; under `samples: as_sent`, value confirmation waits until the next periodic value sample (and fails with `no_value_since_availability` if the step or deadline ends before one arrives, so an older value sample cannot cause a false pass). Shorthand `{ variable: Other.y, availability: active }` is rejected; write `{ eq: { variable: Other.y }, availability: active }` instead.
  - **Four distinct states**: scenarios strictly distinguish (1) explicit `unknown` reported by the ECU (`{ availability: unknown }` passes), (2) non-reporting variables (`VariableOptions::availability` unset, built-in variables such as `ecu.connected` / `ecu.bus.<net>.*`, or Wire v2 revision 0; rejected at check time with `scenario-availability-unsupported` when `--describe` includes `describe-availability`, or failed immediately at runtime with `not_reported`), (3) reporting variables before their first step report (only the `Hello` declared initial state has arrived: never passes, fails with `no_sample_yet`), and (4) a disconnected Control Peer (`disconnected`; if only a right-hand comparison variable disconnects, the left-hand availability remains intact).
  - **Writes and enums**: writing to an `inactive` variable with `set`, `ramp`, `wave`, `dither`, or `inputs` works identically to an `active` variable, so availability and input-response behavior can be verified independently. On an `enum` variable that happens to have an item named `active` (or `inactive`/`unknown`), a bare value or value-operator operand resolves against the enum items while the `availability` key always checks ECU-reported I/O availability.
  - **`expect` beside `ramp`/`wave`**: once the first step inside the motion window `[from_ms, to_ms]` is observed (via a value sample or an availability report), `availability` is checked immediately (failing immediately on `no_sample_yet` or `mismatch`); if neither arrives during the window, the step fails at window close with `no_sample_in_window`.
  - **Checking the very first `active` sample after recovery**: neither `wait_until` followed by `expect` nor `expect` with `within_ms` guarantees that the value was already updated on the first `active` cycle itself (see [Wait steps and checking the first active sample after recovery](#wait-steps-and-checking-the-first-active-sample-after-recovery) and [examples/first_cycle_recovery](../examples/first_cycle_recovery)).
- **Previous-sample transitions (`transition`)**: a standalone `expect` or `wait_until` step can check a single-step transition between two consecutive real samples `(prev, curr)` from the same ECU (`curr.gen == prev.gen` and `curr.seq == prev.seq + 1` with no missing step in between) using `transition: changed | rising | falling` (or `"${param}"` expanding to one of those three strings):

```yaml
  - wait_until:
      Dashboard.dashboard.engine_lost: { transition: rising }
    timeout_ms: 450
  - expect:
      Dashboard.dashboard.engine_lost: { transition: falling }
    within_ms: 250
  - wait_until:
      Dashboard.dashboard.engine_speed: { transition: changed }
    timeout_ms: 300
```

  - **Operators & types**: `changed` holds when `curr != prev` on any real ECU variable (exact comparison on finite values only; no tolerance/epsilon, and `-0.0` equals `+0.0`). `rising` (`false -> true`) and `falling` (`true -> false`) require a `bool` variable (rejected with `scenario-value` on `integer`, `real`, or `enum`).
  - **Evaluation timing & watch boundary**: transitions evaluate only when a new real sample arrives at `curr.time` inside the step's watch time (`curr.time == at_ms` for point `expect`, or `curr.time` in `[from_ms, to_ms]` for `within_ms` / `wait_until`), comparing it against the immediately preceding sample even if `prev` arrived before `from_ms`—so point `expect` must align to an exact ECU step timestamp (use `within_ms` or `wait_until` otherwise; a held value from an earlier step never fabricates a transition and fails with `no_new_sample_at_time`).
  - **First sample, gaps, disconnects, restarts, and `NaN`**: on the very first sample (`no_prior_sample`), after a disconnect (`disconnected`), on the first sample after a stop/restart/reconnect (`generation_reset`), across a sequence/grid gap (`sequence_gap`), or when either sample is non-finite (`non_finite`), a transition never matches: point `expect` fails immediately with that structured `transition_reason`, while `within_ms` / `wait_until` keeps waiting for a later valid consecutive pair (missing `every_step` samples still report `Incomplete` / `scenario-missing-sample`).
  - **Strict scope**: requires `samples: every_step` (`samples: as_sent` and built-in variables such as `ecu.connected` are rejected with `scenario-transition-unsupported`). Must be the only variable in its step and the only clause on that variable (cannot be combined with value comparisons, `availability`, `hold_for_ms`, `expect` beside `ramp`/`wave`, `if` on `set`, or `any`). For duration stability over a window, use a value comparison (`eq` / `near`) with `hold_for_ms` in its own step. See [examples/ecu_main/scenarios/edge_transitions.yaml](../examples/ecu_main/scenarios/edge_transitions.yaml).

### Schema

The JSON Schema is [schema/scenario.schema.json](../schema/scenario.schema.json). In an editor that uses the YAML language server, put `# yaml-language-server: $schema=<path to the schema>` at the top of the file to get key completion, descriptions and shape checks. Line 1 of [the example file](../examples/ecu_main/scenarios/throttle_step.yaml) does this. The path is relative to the directory of the file you are writing.

| Topic | Details |
|---|---|
| What the schema checks | Only the shape of keys and values. |
| What the schema does not check | Whether the variables exist, whether values fit their type and range, and the order of times. `check --scenario` checks these (see [Check](#check-check---scenario-start-of-run---scenario) below). |
| Scenarios written in JSON | Bind them to the schema the same way as a configuration file (see "Editor completion" in [simulation-config.md](simulation-config.md#editor-completion)). |
| Template | `schema/` contains a copy. `get_tools.py` overwrites it with the schema of the tools version it downloads. |
| Tools archive | The schema is in `schema/`. |

### Paths to other files

`template: <path>`, `file` of `points`, and `file` of top-level `codecs` name another file with a relative path. The same rules apply to all three. The root is the directory of the scenario file given to `--scenario`.

| Topic | Rule |
|---|---|
| Starting point | The directory of the file that has the step: the scenario file, or the template file for a step inside a template (top-level `codecs` always starts from the scenario file's directory). |
| Separator | `/` between directories, on every OS. A path with `\` is an error. |
| `..` | Allowed while the path stays inside the root. A step in `templates/check.yaml` can name `../traces/drive.csv`. In a file that is in the root itself (the scenario file, or a template next to it), every `..` leaves the root and is an error. |
| Other errors | An absolute path (`/...`, `C:...`), an empty path, `//`, a trailing `/`, a path that names a directory, and a control character. |
| Parameters | `file` of `points` can contain `${name}`; `template` and `codecs[].file` paths cannot. |
| Finding code | `scenario-template-file` for `template`, `scenario-points-file` for `points`, `scenario-codec-file` for `codecs`. |

## Timing

The time T of a step is `at_ms`, or the planned end of the previous step plus `after_ms` (or `after_steps` × `P`, where `P` is the unique step period of the step's write targets). Before the first step, the "end of the previous step" is 0. For a dynamic scenario launched via `run_scenario` on an `--allow-scenarios` run, relative input times in the scenario (`at_ms`, `end_ms`, and `dither` phase) are anchored to the scenario's dynamic start virtual time `start_ms`, and reported output timestamps (`start_ms`, `over_at_ms`, and `steps[].start_ms` / `steps[].at_ms` / `steps[].end_ms`) are absolute virtual times (`over_at_ms` is `null` if it failed before beginning and `>= start_ms` once begun).

**Dynamic start alignment (`start_ms`)**: starting from the minimum origin `P + time_step_ms` after the guarded controller step `P`, the launcher first rejects any write target whose actual first step has not yet been observed (or is invalid) with `scenario-write` (0 writes, `start_ms: null`). Next, across `time_step_ms` and the active participants (those with a positive step period used by non-skipped steps or `inputs`), if every active peer has an observed actual first step and their step grids (`first_step + k × step`) share a common boundary whose combined period fits within `1000000000000 ms`, `start_ms` aligns to the smallest common boundary at or after `max(P + time_step_ms, max first_step)` (which matches exact 0-origin LCM alignment when all active peers start at 0). Otherwise—when phases never coincide (for example, `0 + 10k` ms and `805 + 100k` ms), an active read-only peer's first step is unobserved, or the combined period exceeds `1000000000000 ms`—the scenario anchors immediately at `P + time_step_ms` instead of waiting, and each ECU applies writes on its own actual `first_step + k × step` step grid (for example, starting at `900 ms` applies on the `805 + 100k` ms ECU at `905 ms`). Before the scenario begins or sends any writes, the launcher verifies that `start_ms`, all nominal times, and all active reflected ECU apply times fit within `1000000000000 ms`, failing with `scenario-time-overflow` (`start_ms: null`, 0 writes) otherwise.

**Fixed-delay conversion for `after_steps`**: on `set`, `ramp`, and `wave` steps (including inside templates), `after_steps: n` (integer `n >= 0`, supporting `${param}`) resolves the target ECU step period `P` after variable resolution and converts `n × P` into a fixed millisecond delay from the immediately preceding step's planned end—using the exact same reference base as `after_ms` (no per-ECU clocks, previous-write applied-time tracking, or ACK waiting). For example, if a `10 ms` ECU receives an ON write at `at_ms: 3` (requested `3 ms`, applied `10 ms`), a following OFF write with `after_steps: 1` requests `3 + 10 = 13 ms` and applies at `20 ms`; on a `20 ms` ECU it requests `3 + 20 = 23 ms` and applies at `40 ms`. When switching to a different-period ECU, the new step's own write targets determine `P`, with no guarantee that the previous ECU has already applied its write. On a `ramp` or `wave` with a beside `expect`, only the write targets of `ramp`/`wave` determine `P`. If a step writes to variables with mixed periods, targets whose period is unknown (such as a participant left out by a variant), or produces a sub-millisecond delay (`n × P` not an exact whole number of milliseconds) or multiplication overflow (`n × P > 1000000000000 ms`), `check` / `run` rejects it with `scenario-time` without falling back to `time_step_ms` or `1 ms`; explicitly `absent: true` variables on a described participant with a known unique period preserve known-length skip timing. In standalone `check --scenario-only` (without `simulation.yaml`), `after_steps` syntax/range/step-kind/mutual-exclusion are validated and the unresolved delay is reported as a note (`scenario-after-steps-unverified`).

| Step | Ends at | Known before the run |
|---|---|---|
| `set`, `dither`, `expect` (at one point) | T | Yes. |
| `ramp` | T + the longest `over_ms` | Yes. |
| `wave` | T + the duration of the longest waveform | Yes. |
| `expect` with `hold_for_ms` | T + `hold_for_ms` | Yes. |
| `wait_until`, `expect` with `within_ms`, `expect_can` (wait steps) | P + time step, where P is the first controller step after the time t of the deciding sample or CAN/J1939 message (`observable_at`) | Not until the run. |

The duration of a waveform is `for_ms`. For `pulse` it is `width_ms`, for `points` the time of the last point, and for `chatter` with `bounces` it is 2 × `bounces` × `interval_ms`.

A step whose end is known before the run runs at the time written, whatever the result of the previous step.

For example, `expect` with `hold_for_ms` checks the closed interval `[T, T + hold_for_ms]` and ends at `T + hold_for_ms`, so a following `set` without `after_ms` (`after_ms: 0`) runs at `T + hold_for_ms` and applies before that step's sample (see [Values that conditions see](#values-that-conditions-see)).

A wait step ends at P + time step because the launcher is sure to have the sample of time t at the next controller step, P. The earliest time at which a write of the next step can still be applied is P + time step, so the wait step ends there. In the example, the sample in which the engine speed reached 1700 is at 330 ms, P is 335 ms and the step ends at 340 ms.

For this reason, a step after a wait step cannot have `at_ms` (write `after_ms`, or `after_steps` on `set`/`ramp`/`wave`). An `at_ms` that goes back in time is also an error.

When testing exact virtual-time intervals (such as deadline boundaries), use fixed `at_ms` steps with `expect` (without `within_ms`) instead of `wait_until`:

```yaml
steps:
  - at_ms: 100
    set: { Table.table.test_hit_seq: 1 }
  - at_ms: 110
    expect: { Score.score.hits_processed: 1 }
  - at_ms: 2100
    set: { Table.table.test_hit_seq: 2 }
  - at_ms: 2110
    expect: { Score.score.combo: 2, Score.score.points: 300 }
```

The controller's time step is `time_step_ms` in the configuration file when specified. Otherwise, the launcher resolves it from the active ECU periods and any requested stop time. The result reports it as `timing.time_step_ms`; speed and scenario selection do not change it. See "Time steps and ECU steps" in [simulation-run.md](simulation-run.md#time-steps-and-ecu-steps) for the calculation and its limits.

### Wait steps and checking the first active sample after recovery

For a wait step (`wait_until`, `expect` with `within_ms`, or `expect_can`), **condition-met time (`at_ms`)** and **next-step start time (`end_ms`)** are intentionally distinct:

- `at_ms` is the virtual timestamp `t` of the deciding sample (or `observable_at` CAN message) when the condition first held.
- `end_ms` is `P + time_step_ms`, where `P` is the first controller step strictly after `t`. Because the next step starts at `end_ms`, any immediate `expect` after a wait step evaluates at `P + time_step_ms`, **not** at `t`.
- Do **not** assume a fixed offset (such as `+20 ms`) between `t` and `end_ms`: `P + time_step_ms - t` depends on `time_step_ms` and how `t` aligns with the controller step grid (for example, `+20 ms` when `time_step_ms` is `10 ms` and `t` is on-grid, versus `+10 ms` in `throttle_step.yaml` above where `time_step_ms` is `5 ms`).

This distinction matters when an ECU recovers from communication loss (`inactive -> active`) and must already publish the fresh value on that **very first** `active` cycle `t`:

- **`wait_until` + immediate `expect` misses a stale first cycle**: `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` becomes true at `t` (for example `810 ms`), but the next `expect` runs at `P + time_step_ms` (for example `830 ms`) and passes even if the ECU output a stale value at `810 ms` and only updated one cycle later (`820 ms`).
- **`within_ms` with a compound condition also misses it**: `expect: { Receiver.receiver.oil_temp: { availability: active, eq: 40 } }` with `within_ms` checks whether *any* sample in the window satisfies both together—it skips `810 ms` (`active` / stale `90`) and passes on `820 ms` (`active` / `40`).

Choose one of two patterns in [examples/first_cycle_recovery](../examples/first_cycle_recovery):

1. **Known recovery time (fixed virtual time)**: when the recovery frame and ECU step schedule are known, skip `wait_until` and assert both `availability` and the value at the exact `at_ms` without `within_ms`:

```yaml
steps:
  - at_ms: 800
    set: { Sender.ecu.connected: true }
  - at_ms: 810
    expect: { Receiver.receiver.oil_temp: { availability: active, eq: 40 } }
```

2. **Variable recovery time (saved `--timeline`)**: run `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` with `--timeline <file>`, then inspect `series[].availability` in the saved timeline to locate the `inactive -> active` transition timestamp `t_active` and verify `Timeline.value_at()` at `t_active` (failing if no `inactive -> active` transition occurred or if the value at `t_active` cannot be proven):

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/variable_recovery_wait.yaml --timeline run.timeline.json
PYTHONPATH=python python3 -S examples/first_cycle_recovery/check_first_active_sample.py \
  run.timeline.json --var Receiver.receiver.oil_temp --expected 40
```

### Starting and stopping an ECU (`start`, `stop`)

A static YAML scenario can stop and restart an individual managed virtual-time ECU in sequence using `stop` and `start` (see runnable example [examples/ecu_main/scenarios/engine_restart.yaml](../examples/ecu_main/scenarios/engine_restart.yaml)). When an ECU is stopped, all scenario operation state targeting that ECU ends (active lines, overlays such as `dither`, cached samples, availability, and first-step tracking). When it is started again, it is treated as a new ECU generation — test history, decided verdicts, and operations on other ECUs are preserved, and persistent data stored by the ECU itself is untouched. You never write generation or instance IDs in YAML.

```yaml
# yaml-language-server: $schema=../../../schema/scenario.schema.json
vehicle_sil_scenario: 2
name: engine stop and restart
steps:
  - at_ms: 100
    set: { Engine.engine.throttle: 60 }
  - at_ms: 1000
    expect:
      Engine.engine.speed: 2000
      Dashboard.dashboard.engine_speed: 2000
      Dashboard.dashboard.engine_lost: false
  - at_ms: 5000
    stop: Engine
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 1200
  - after_ms: 3000
    start: Engine
  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }
    within_ms: 1400
  - after_ms: 50
    set: { Engine.engine.throttle: 80 }
  - after_ms: 700
    expect:
      Engine.engine.speed: 2400
      Dashboard.dashboard.engine_lost: false
      Dashboard.dashboard.engine_speed: 2400
```

#### Rules and timing

- **Literal participant name only:** The value of `start` or `stop` must be a literal registered ECU name. Parameter substitution (`${name}`), whitespace-only names, control characters, and DEL are rejected.
- **Standalone serial action:** `start` and `stop` cannot be combined with another action (no `expect` beside them), cannot appear inside `parallel`, and are not allowed in dynamic `run_scenario` invocations. There is no `restart` shorthand or future-scheduled action queue.
- **Wait-step timing:** Both `start` and `stop` behave as wait steps. A following step cannot use absolute `at_ms` (rejected with `[scenario-time]`); use `after_ms` (or omit the time key for `after_ms: 0`). `after_steps` is not accepted on `start` or `stop`.
- **Distinct stop timestamps:** Confirming a normal stop requires normal process exit, SIL Kit Shutdown, descendant process reap, output stream completion, and old Control Hub/watch departure. Peer communication loss observed by another ECU (such as `Dashboard.dashboard.engine_lost: true`), stop confirmation, and the scenario observation tick are distinct events. A communication-loss expectation never overtakes an unfinished `stop` step; in the example above, `after_ms: 3000` is measured after the `Dashboard` loss-detection step finishes (or after `stop` completes when no wait step intervenes).
- **Normal stop vs abnormal exit:** Only a confirmed intentional stop clears the target ECU's operation state and emits an `ecu_stopped` gap in `--timeline`. A forced kill or abnormal exit fails the step without emitting `ecu_stopped`.
- **New-generation observation:** After `start`, assertions evaluate strictly against samples from the new generation — start confirmation alone does not satisfy a point `expect`. Restarted ECUs keep no pre-stop cached values, overlays, or availability. Follow the initial-state check with a new stimulus to verify TX/RX recovery, use `expect: { <loss_flag>: true } within_ms:` instead of `{ transition: rising }` after `stop` (under `--speed max`, loss may already be `true` when `stop` completes), and use `wait_until` / `expect ... within_ms:` rather than fixed cycle-dependent `after_ms` delays when waiting for a post-restart state before a conditional `set`.

#### Running access, stopped access, and standby ECUs

- **While running (before `stop` or after `start`):** Direct reads and writes follow the variable's normal permissions for `set`, `ramp`, `wave`, `dither`, `expect`, `wait_until`, `hold_for_ms`, `within_ms`, RHS `{ variable: ... }`, and `availability`. Parameter writes and arbitrary default-value injection after restart are not supported.
- **While stopped (or before `start` on a standby ECU):** Any direct action or reference targeting that ECU — including `dither: none`, motion-attached `expect`, RHS `{ variable: ... }`, and `availability` — is rejected both statically during `check` and at runtime with `scenario-peer`, and never carries over to the next `start`.
- **Passive recording (`--record`):** Requesting a variable via `--record` / `"record"` is allowed across standby and stopped intervals.
- **Standby ECUs (`enabled: false`):** An ECU declared `enabled: false` in the configuration stays disabled at initial startup and is prepared before the run only if a scenario step targets it with `start`.
- **Explicitly disabled ECUs (`--disable` / request `disable`):** Targeting an explicitly disabled ECU with `start` or `stop` (including inside nested templates) is rejected with `scenario-peer` without describing or starting it.
- **Runtime lifecycle conflicts:** Stopping the last live virtual-time ECU, issuing a duplicate `stop`, starting an already-running ECU, or starting a standby ECU with a J1939 NAME conflict is rejected before acceptance with `scenario-peer`.

#### Scope and limitations

- **Supported only for** local simple virtual CAN simulations with auto-assigned ports (existing ECUs advance virtual time under `--autonomous-late-join` during `start`), managed registered required SIL ECUs built with `ecu_main`, and serial static YAML scenarios.
- External registry, external connections, real-time pacing, detailed CAN, `faults`, manual or optional peers, incompatible managed peers, and `--after-scenario pause` handover are rejected and attributed to the first relevant `start` or `stop` step (preserving `file`, `line`, and `call_stack` for template expansions).
- **Standalone JSON Schema vs `check`:** `schema/scenario.schema.json` (Draft-07) validates representable syntax (one action, time-key exclusivity, literal target shape, direct `parallel` exclusions). Cross-step order, template expansion, participant membership, standby eligibility, and runtime mode rules are validated by `vehicle_sil_launch check`.
- **Sampling (`samples: every_step`) vs `--record`-only:** Under `samples: every_step`, every restarted target (including `--record`-only, unsubscribed, and standby ECUs) is validated against its checked schema and positive virtual period; period drift or an invalid wire period fails closed. If a `--record`-only ECU's restarted first step is unobserved, `peer_generations[].first_step_ms` stays `null` without by itself turning an otherwise passing run into a failure.
- **Virtual-time determinism:** Scenarios containing `start` or `stop` steps are outside strict cross-run virtual-time determinism guarantees; determinism guarantees for ordinary scenarios without `start`/`stop` steps are unchanged.
- **Failure tail (`--record-after-fail-ms`):** `scenario-peer` failures do not enter the `--record-after-fail-ms` passive tail.
- **Unobserved first write grid:** If a write after restart cannot resolve its first-step grid by its actual submission deadline, the write fails explicitly with `scenario-write` (it never defaults to grid 0 or carries over silently).

### End time (`end_ms`)

When the top-level `end_ms` (an integer from `0` to `1000000000000`, `10^12`; `${name}` parameter substitution is not supported at the top level) is omitted, the scenario ends as soon as all non-skipped steps are decided. Existing scenarios without `end_ms` keep that exact behavior.

When `end_ms` is present:

- **Static lower-bound check**: `end_ms` must not be earlier than the earliest possible end of `steps` (wait steps `wait_until`, `expect` with `within_ms`, and `expect_can` contribute minimum length 0, and subsequent `after_ms` and timed steps accumulate over them). An earlier `end_ms` fails the check with `scenario-time`.
- **Advancing after all steps pass**: once every step has passed (or been skipped), if `end_ms` has not been reached yet, the scenario keeps the simulation running until the controller step `P >= end_ms`. If a `wait_until`, `expect` with `within_ms`, or `expect_can` finishes later than `end_ms`, the scenario ends when that step (and any following steps) completes.
- **Exact settlement at `end_ms == last.at_ms`**: when the last step is a write at `end_ms`, the launcher drains and settles pending writes whose target ECU step is at or before `end_ms` at `P = end_ms` without advancing an extra controller step. If a misaligned ECU applies the write at a step after `end_ms`, the scenario waits until that write is settled so it never deadlocks.
- **Interaction with `dither`**: `dither` writes continue on each ECU step while holding up to `end_ms`, and stop strictly before `end_ms` (no unjudged `dither` write is emitted at `t >= end_ms`). If a `dither` write that belongs to no step fails after all steps have already passed (between the last step and `end_ms`), the scenario fails at the scenario level with `scenario-write` (`over_at_ms` is recorded, while the already-decided steps keep their `passed` or `skipped` status).
- **Interaction with `stop_at_ms`**: if `stop_at_ms < end_ms`, the simulation stops at `stop_at_ms` and the scenario becomes `incomplete` (exit code 5) even if all steps already passed, because `end_ms` was not reached. If `stop_at_ms >= end_ms` (including `stop_at_ms == end_ms` when all steps completed), the scenario passes.

### Fixed-time parallel branches (`parallel`)

A `parallel` step runs one or more `branches` starting from the same virtual time `G`. Within each branch, steps run sequentially using relative delays measured from that branch's previous planned end (`after_ms` or `after_steps`). The parent group's planned duration `L` is the longest branch end offset, and steps after the `parallel` block measure their relative delay from the planned join `G + L`.

```yaml
vehicle_sil_scenario: 2
name: boom and arm
steps:
  - name: move both axes while toggling switch
    parallel:
      branches:
        - steps:
            - ramp:
                Joystick.X: { from: 0, to: 100, over_ms: 1000 }
                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }
        - steps:
            - after_ms: 500
              set: { Body.switch: true }
            - after_ms: 1000
              set: { Joystick.X: 0 }
  - after_ms: 100
    set: { Body.complete: true }
```

With 10 ms ECU periods and start time `0 ms`, `Joystick.X` writes 101 ramp points (`0..1000 ms`) plus `0` at `1500 ms`, `Joystick.Y` writes 301 ramp points (`0..3000 ms`), `Body.switch` writes `true` at `500 ms`, the planned join is `3000 ms`, and `Body.complete` writes `true` at `3100 ms` (405 writes total). Reversing the order of `branches` preserves the per-target write sequence and the planned join `G + L`.

- **Structure and branch restrictions**: `parallel` accepts only `branches` (one or more entries), and each branch accepts only `steps` (one or more entries). The parent accepts optional `name`, `at_ms`, or `after_ms` (not `after_steps`). Inside branches, only fixed-length `set`, `ramp`, `wave`, `repeat`, and `template` calls that expand solely to those actions are allowed; `at_ms`, `wait_until`, `expect`, beside-`expect`, `expect_can`, `dither`, empty branches, and nested `parallel` are rejected even after template or repeat expansion. `Parameter` writes are allowed only when statically guaranteed to execute at Run absolute time `0` (never in dynamic `run_scenario`). Skipped leaves retain their known duration in `L` and do not participate in conflict checking; an all-skip group still holds its planned length `G + L` and finishes with status `skipped`.
- **`after_steps` interaction**: each branch step may use `after_steps`, converted to a fixed delay (`n × P`) from that branch's previous planned end. Mixed target periods within a single step remain rejected; split them across separate branches when each target should advance by its own period. Following a `parallel` block with `after_steps: 1` (for example `Body.complete` on a 10 ms ECU after the `3000 ms` join above) requests `3010 ms` without waiting for earlier confirmation.
- **Cross-branch conflict detection**: writes to the same real ECU input across *different* branches are rejected with `scenario-parallel-conflict` whenever their reflected ECU apply times `A(t)` can overlap (even if the written values are identical). At load/`check` time, conflict analysis assumes 0-origin ECU step grids using exact GCD lattice analysis for fixed/0-origin-aligned groups (`Q = 0`) and post-wait groups (`Q = C`, controller step). For example, on a 10 ms ECU, `501 ms` and `509 ms` conflict at origin `0` (both reflect to `510 ms`), whereas shifting the parent by `after_ms: 5` reflects them to `510 ms` and `520 ms` and passes. At runtime—when an ECU has a non-zero actual first step (such as a late-joining or restarted participant, where nominal times disjoint at 0-origin can reflect onto the same `first_step + k × step` cycle)—the engine re-checks all active spans of the `parallel` group at its concrete origin `G` using each peer's observed first step right before opening the group; on conflict, the group fails with `scenario-parallel-conflict` before opening, issuing zero writes for any branch of that group or later steps (earlier steps strictly before `G` have already run, while a group at the scenario origin issues zero writes overall; write targets with an unobserved first step fail with `scenario-write` rather than assuming 0). In standalone `check --scenario-only`, syntax and known lengths are checked and reflection conflicts are reported as note `scenario-parallel-unverified` (not authorization to run).
- **Planned join, confirmation, and post-failure continuation**: planned join `G + L` is distinct from write-application confirmation. When the final write of a `3000 ms` ramp is due for confirmation at the join, the launcher checks its result before sending `Body.complete` at `3010 ms`. If the write was rejected, both the `3010 ms` and `3020 ms` steps remain `not_run` (`issued: false`). Upon the first confirmed failure, the scenario stops issuing new writes immediately and performs no extra diagnostic re-queries, automatic cancellation, retry, or rollback; the parent group, scenario, and Run are marked `failed`. In a live `serve` Run with `--allow-scenarios`, once the failed scenario ends and releases exclusion, manual writes and subsequent dynamic scenarios are allowed again, each judged under its own `scenario_id`, while the earlier failure and overall Run `FAILED` verdict remain. Because already-issued writes may still take effect later, use a fresh Run when full state isolation is required.

### Repeating steps (`repeat`)

A `repeat` step pre-expands a non-empty list of relative-time `steps` a fixed positive integer number of times (`repeat: <n>`, or `"${param}"` resolving to a positive integer) when the scenario is read. Execution sees the expanded step sequence directly — with no runtime loop state — so timestamps, verdicts, failed step positions, post-failure `not_run` tails, and write ordering are identical to hand-written repeated steps (see [examples/ecu_main/scenarios/throttle_repeat.yaml](../examples/ecu_main/scenarios/throttle_repeat.yaml)).

```yaml
vehicle_sil_scenario: 2
name: repeated throttle
steps:
  - at_ms: 0
    repeat: 2
    steps:
      - set: { Engine.engine.throttle: 50 }
      - after_ms: 100
        expect: { Engine.engine.speed: { ge: 0 } }
      - set: { Engine.engine.throttle: 0 }
      - after_ms: 100
        expect: { Engine.engine.speed: { ge: 0 } }
```

- **Count and body validation**: `repeat` must be a fixed positive integer (`1` or more; zero, negative numbers, floats, booleans, quoted strings, and overflow values are rejected) and `steps` must be a non-empty list. Invalid counts, empty bodies, or counts exceeding the expansion budget are rejected immediately without iterating.
- **Timing rules**: optional outer `at_ms` or `after_ms` on the `repeat` step applies once to the first expanded step of iteration 1 only (combining with that step's own relative delay). Subsequent iterations continue from the end of the previous iteration (or after a wait step's actual completion boundary). Absolute `at_ms` is rejected anywhere inside a `repeat` body (including inside a `template` called from `repeat`).
- **Shared expansion budget and nesting**: `repeat` and `template` share the nesting depth limit of `16` (`scenario-template-depth`) and the total expansion budget of `10,000` expanded steps (`scenario-template-steps`). Scenarios without `repeat` or `template` are unaffected. Inside a `parallel` branch, `repeat` preserves all existing fixed-time branch restrictions.
- **Source attribution**: each expanded step preserves its original file, line number, and enclosing template `call_stack`.

### Conditional `set` (`if`)

A `set` step may carry an optional `if: { <variable>: <condition>, ... }` guard using the same condition grammar as `expect`.

```yaml
vehicle_sil_scenario: 2
name: conditional throttle guard
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - after_ms: 100
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 20 }
  - after_ms: 50
    ramp: { Engine.engine.throttle: { to: 0, over_ms: 100 } }
```

- **Scope (`set` only)**: `if` is allowed only on `set` steps (including `set` steps inside a `template`, `repeat`, or `parallel` branch). Attaching `if` to a `template` call step, `repeat`, `parallel`, `ramp`, `wave`, `expect`, `wait_until`, `dither`, `expect_can`, `start`, or `stop` is explicitly rejected by `check`.
- **Single-evaluation strict-`< P` read boundary**: For a conditional `set` scheduled at virtual time `T` in send window `(P, P + tick]`, the condition is evaluated **once** at step start against the latest required sample **strictly before `P`** (`t < P`) — never re-evaluated at the target ECU's apply cycle, and invariant to sample arrival order or whether unrelated steps settled at `P`. For example, with `tick = 5 ms`, `T = 20 ms`, and `P = 15 ms`, a 0-origin 5 ms ECU contributes its `10 ms` sample.
- **Fail-closed on missing evidence**: Static virtual time `0 ms` (rejected by `check`), `P = 0 ms`, unobserved variables, stopped or disconnected ECUs, post-restart generations before their first `< P` sample, non-finite values, and missing `every_step` samples or sequence gaps before `P` **never** evaluate as `false` — they fail the step immediately.
- **True vs. false outcomes and provenance**: When `true`, the existing write and line-placement path runs unchanged. When `false`, no write is sent, no apply record is produced, the input line's base value is left unchanged (so a following `ramp` or `wave` without `from`/`around` continues from the prior base), and the step preserves its planned 0 ms duration. Both `run --json` and `--timeline` record `condition` (`matched`, `evaluated_at_ms`, `reason`, and `samples[]` with `variable`, `value`, `sample_ms`, `generation`).

- **Avoiding false passes (`any:` and bus cuts):** Avoid `any:` conditions that can pass on transient ramp pass-through or are already subsumed by the preceding `wait_until`, and verify cross-ECU scenarios with a negative mutation (for example injecting `Engine.ecu.connected: false` at `at_ms: 0` must fail after the receiver timeout window, and moving a `speed_bounds_any.yaml` target into the deadband must fail). For steady-state checks, use `hold_for_ms` and place `after_ms` of at least one ECU step before a following `set`. For derived variable plugins, see [derived-plugins.md](derived-plugins.md) (packaged header `include/vehicle_sil/scenario/derived_plugin_v1.h`, manifest schema `schema/derived.schema.json`).

## Values that conditions see

An ECU sends one set of the values of all its variables at the end of an ECU step: a sample. The time of a sample is the time at which that ECU step started. Conditions look at these samples.

In a run with a scenario, every ECU whose values the scenario reads sends a sample after every ECU step (see [How often the ECUs send their values](#how-often-the-ecus-send-their-values-samples)). A value therefore stays what the last sample says until the ECU's next step, and a condition sees every value that a variable has at the end of an ECU step.

| Condition | Samples it looks at |
|---|---|
| `expect` at one point (time T) | For each variable, the last sample of its ECU from an ECU step that started at or before T ("the value at time T"). |
| `wait_until`, `within_ms` | The value at time T and every sample received after it. A change that holds for a single sample is not missed. |
| `hold_for_ms` | The same samples, up to and including the sample of T + `hold_for_ms` (the closed interval `[T, T + hold_for_ms]`). If any one of them does not satisfy the condition, the step fails at that sample's time. |
| `expect` beside `ramp` and `wave` | See [Checking values during a ramp or wave](#checking-values-during-a-ramp-or-wave). |

- A value that changes and changes back within one ECU step is invisible: the values are read at the end of the step. The step size of the ECU is the finest that a scenario can judge.
- A `hold_for_ms` step checks the closed interval `[T, T + hold_for_ms]` and ends at `T + hold_for_ms`. A following `set` without `after_ms` (`after_ms: 0`) runs at `T + hold_for_ms` and applies before sampling (see [`expect` at the same time as `set`](#expect-at-the-same-time-as-set)), so the last sample of the hold already shows that `set`'s value. When changing a watched state right after `hold_for_ms`, add `after_ms` of at least one ECU step (for example `after_ms: 10` for a 10 ms ECU):

  ```yaml
    - expect: { Engine.engine.throttle: 50 }
      hold_for_ms: 100
    - after_ms: 10   # at least one ECU step so T + 100 samples 50 before changing it
      set: { Engine.engine.throttle: 0 }
  ```
- **Interaction with `--stop-at-ms`**: when a scheduled stop is set, the scenario uses samples and write application times strictly before `stop_at_ms` (`< stop_at_ms`); an already-open check whose deadline falls at `stop_at_ms` decides at `stop_at_ms` (see "[During the run](simulation-run.md#during-the-run)" in simulation-run.md).
- An ECU must send its samples within its steps, as an `ecu_main` executable does. If an executable with its own Control API transport sends from another thread, a sample can arrive after the launcher has judged its time; that sample is not judged, and the run gets the warning `control-link-late-values`.
- No condition holds for a variable that has no sample yet (the finding says `it had no value yet (no sample of its ECU had arrived)`). In a variable-to-variable comparison, if either side has no sample yet or has a non-finite floating-point value (`NaN` or `Inf`), every operator—including `ne`—evaluates to `false`.
- When a condition compares two variables (`{ variable: ... }`), both the left-hand and right-hand ECUs are read by the scenario (`--sample-every-step` under `samples: every_step`, and `watched: true` with a `sampled` series in `--timeline`). At each virtual timestamp, all samples arriving for that timestamp across all participants are latched together before conditions are evaluated, so the result does not depend on participant order in `simulation.yaml`. When the right-hand variable is an input driven by the scenario (including with `dither`), the comparison uses the `sampled` value reported by the ECU rather than the scheduled `written` value.
- An `expect` at time 0 does not fail for lack of a sample: it looks at the sample of the ECU step that starts at 0 ms (`its sample of 0 ms`), which already shows the writes at time 0.
- A missing sample fails a step at time 0 when a `ramp` without `from` or a `wave` without `around` moves a variable that the scenario has not written yet (`scenario-write`). Writes at time 0 are handed over before the first simulation step, so there is no sample yet to take the start value from (see [Writes](#writes)).
- Variable conditions (`expect`, `wait_until`) judge participant variables; to assert directly on CAN/J1939 bus traffic and decoded signals, use `expect_can` (see [CAN and J1939 assertions (`codecs`, `expect_can`)](#can-and-j1939-assertions-codecs-expect_can)). A listen-only `Spy` participant (`vehicle_sil::spy::Spy`, see [Listen-only participants](j1939-guide.md#listen-only-participants)) remains useful when custom stateful C++ bus logic is needed.

### How often the ECUs send their values (`samples`)

How often an ECU sends a sample is the `sample_period` of its Agent (10 ms of virtual time by default; the ECU's code can change it). That is enough for a screen that shows the values, but not for a verdict: with samples further apart than the ECU steps, a condition does not see what a variable does between 2 samples. The top-level key `samples` says what the scenario judges with.

| `samples` | What the run does |
|---|---|
| `every_step` (the default) | The launcher starts every ECU whose variables (values or availability) the scenario reads with `--sample-every-step`, so it sends a sample after every ECU step, whatever its code says (see "Exposing variables (`--registry-uri`)" in [ecu-executable.md](ecu-executable.md#exposing-variables---registry-uri)). If such an ECU still sends its samples less often than its step, the scenario is not begun and the run fails with `scenario-not-observed`. |
| `as_sent` | Nothing is asked and nothing is refused: the scenario judges with the samples as each ECU sends them. The check adds the note `scenario-samples-as-sent`. |

- The scenario reads variables (values or availability) of an ECU when a condition (`expect`, `wait_until`, an `expect` beside `ramp` or `wave`, including pure `availability` conditions) names one of its variables, or when a `ramp` without `from` or a `wave` without `around` starts from the value of one of them that no earlier step has written. Skipped steps do not count.
- An ECU that the scenario only writes to, and every ECU in a run without a scenario, keeps its `sample_period`. What a screen or a Control API client receives from the other ECUs does not change.
- An executable can be asked only if its `--describe` lists `sample-every-step` in `features` (every `ecu_main` executable of this vehicle-sil does). For one that does not, the check gives the warning `scenario-samples-unsupported`, and the launcher starts it without the argument. The run still passes the start if the ECU sends a sample at least once per ECU step by itself (an ECU with a step of 10 ms or more and the default `sample_period`, or one whose code sets `sample_period` to 0).
- Use `as_sent` for a participant that cannot send a sample of every step (an executable that is not built with `ecu_main`, or one built with an earlier vehicle-sil that you cannot build again), or when the samples cost too much. What a scenario with `as_sent` does not see: an `expect` at one point reads a value up to one `sample_period` old, a value that changes and changes back between 2 samples never reaches the conditions, and a `hold_for_ms` that contains no sample passes on the value at its start.
- The cost: samples of every step are more work for the launcher when the ECU's step is shorter than its `sample_period` (a step of 1 ms sends 10 times the samples of the default). Only the ECUs whose variables (values or availability) the scenario reads pay it. A scenario whose conditions read variables of every ECU costs as much as if every ECU sent every step.
- A timeline file (`--timeline`) gets one point per sample. In a long scenario (minutes of virtual time with a step of 1 ms), the series reach the limits of the file and the older points are dropped (the note `timeline-limit`). The verdict does not depend on it.

### `expect` at the same time as `set`

With a sample of every ECU step, the ECU step that starts at time T takes a sample, so an `expect` right after a `set`, at the same time T, sees the value after the `set`.

With `samples: as_sent`, it depends on whether the ECU step that starts at T takes a sample. The ECU step that takes a sample is the first one at or after each multiple of `sample_period`. By default, that is an ECU step that starts at a multiple of 10 ms.

| ECU step that starts at T (`samples: as_sent`) | `expect` right after the `set`, at the same time |
|---|---|
| Takes a sample (example: `at_ms: 100`) | Sees the value after the `set`. |
| Does not take a sample (example: the 105 ms step of an ECU with a 5 ms step size) | Sees the previous sample (the value before the `set`) and fails. |

To check that a value was applied in such a scenario, use `expect` with `within_ms`; it holds on the next sample.

- **Same-time evaluation order (`scenario-same-time-order`)**: At the same virtual time `T`, every write at `T` is applied before any condition at `T` is judged, whatever the order of the steps in the file. An `expect` or `wait_until` written before a `set`, `ramp`, `wave` or `dither` at the same `T` therefore sees the written value, not the value before it. Because the file order suggests otherwise, `check` warns with `scenario-same-time-order`, but only when the condition and the write name the same variable (on the left-hand side, or as the `variable` of a comparison); a condition and a write on different variables at the same time get no warning. A `ramp` or `wave` whose value at `T` is the current value (such as a `ramp` without `from`, or a `sine` without `around` and `phase_deg`) does not change it at `T`, so it gets no warning either. Write the write first, or, to check the value before it, give the write a later time (`after_ms` or `at_ms`).
- **Downstream / cross-ECU reactions**: An `expect` at time `T` only reads the ECU sample taken at `T`. It does **not** wait for another ECU's periodic step or CAN/LIN bus propagation after a `set` at `T` (use `expect` with `within_ms` or `wait_until` to check downstream responses).

### Participants with a variable map (`variables`)

If a participant in the configuration file has `variables` (a variable map), the scenario uses the names and values after mapping (see [simulation-config.md](simulation-config.md#matching-variable-names-and-values-variables)). The configuration file absorbs the differences in names and units between executables, so one scenario is enough. A variable converted with a linear expression becomes a real, and rounding can make the value read back differ from the value written. Compare such values with `near` and `tolerance`.

### Disconnected Control peers (`PeerDisconnected`)

When a Control Peer disconnects (`PeerInfo::connected == false`), its cached last value is invalidated at the virtual disconnect time `t_disc` (delivered synchronously at virtual-time step boundaries). Until the same participant reconnects and sends a newer sample (`t > t_disc`), its variables are treated as unavailable (`PeerDisconnected`):

- `expect`, `wait_until`, `within_ms`, `hold_for_ms`, and `expect` beside `ramp`/`wave` (including variable-to-variable comparisons on either side) never pass on stale cached values from before `t_disc`; failure details report `participant '<name>' disconnected at <t> ms`.
- Likewise, Control Server `GetSnapshot` and `GetValues` omit stale cached values of disconnected peers (`PeerInfo::connected == false`).
- **Scope**: This guard applies specifically to **Control Peer disconnection** (`PeerInfo::connected == false`). A live ECU disconnected only from a bus (by `ecu.connected: false`, `ecu.bus.<net>.{connected,tx,rx}: false`, or CAN `faults`) keeps its Control link open and continues reporting its own variables. Scenarios verifying bus loss on live ECUs should therefore assert an explicit timeout or loss-detection state variable on the receiving ECU (such as `Dashboard.dashboard.engine_lost: true`).

## Writes

A `set` is a write stamped with time T. Each ECU applies it at the start of its first ECU step that starts at or after T, and the application sees the new value in that step. If T falls between 2 ECU steps, the write is applied in the next one.

| Topic | Rule |
|---|---|
| One `set` with several variables of the same participant | They are applied together in the same ECU step. |
| When `ramp` writes | For each variable, at T, T + step, T + 2 steps, … (in steps of that ECU), it writes the value on the line from `from` to `to`. At T + `over_ms`, it writes `to`. |
| Start value of `ramp` (without `from`) | The last value the scenario wrote to that variable. |
| Start value of a variable the scenario has not written yet | The value of the latest sample. Which sample it is, and whether there is one yet, depends on the controller's time step, because a write at T is sent in a time step before T (see "End of the record (`recorded_to_ms`)" in [timeline.md](timeline.md#end-of-the-record-recorded_to_ms)). For a result that does not depend on the time step, write `from`. |
| Neither a written value nor a sample | The step fails (write `from`). |
| Another writer (such as the ECU itself) changed the value after the scenario wrote it | The start value does not change. |
| When the result of a write is checked | At the controller step after the ECU step that applies it. |
| A write that was not applied (the ECU's setter rejected it, the target is not connected, and so on) | The step fails. |
| One `set` with several variables, and the ECU's setter rejects one of them | The step fails. **The variables before the rejected one in that `set` are already written and stay written.** The rejected one and the ones after it are not written. The message names them, and the timeline file marks each write (see "File format" in [timeline.md](timeline.md#file-format)). |
| A write of a `dither` while no motion runs | A write that belongs to no step is made once per ECU step (see [Overlaying a dither](#overlaying-a-dither-dither)). Writes for the same time and the same participant are combined into one write. If it is refused, the first step whose result is not yet decided fails (`scenario-write`). As with one `set`, the inputs of that participant before the rejected one are already written. |

A write is never too late for the ECU step at its time. The launcher holds each controller step with the time gate, and lets time advance only after it has handed the ECUs every write up to the next time step. It hands over the writes for time 0 while all participants wait before the first simulation step.

When a `dither` write that belongs to no step is refused, the message says which input's dither wrote which value and when. It says that the value is out of range only when the ECU's Agent refused the write for that reason. For other refusals (not connected, too many commands, an exception in the setter and so on), it gives the participant's answer and its reason. When a setter of the ECU rejected one input of a combined write, the message names that input and lists the inputs before it, which the ECU had already written. When it is not known which input of a combined write caused the refusal (too many commands, or an ECU that does not name the variable in its reason, for example), the message names the participant and lists every input and value of that write.

## Waveforms (`wave`)

`wave` moves a variable in a given waveform. The example below moves the throttle for 200 ms in a sine wave of ±5 % around its current value, at 10 cycles per second. It is a step of [examples/ecu_main/scenarios/throttle_wave.yaml](../examples/ecu_main/scenarios/throttle_wave.yaml).

```yaml
  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, for_ms: 200 } }
```

For each variable, write one waveform, and beside it the duration (`for_ms`) and, optionally, the center (`around`). One step can have several variables (each variable once). The step ends when its longest waveform ends.

### Waveform types

| Waveform | How the value moves | Types |
|---|---|---|
| `sine` | A sine wave of center ± `amplitude`. It starts at the center and reaches its maximum after a quarter period. | integer, real |
| `triangle` | A triangle wave with its peaks and troughs at the same places as `sine`. | integer, real |
| `sawtooth` | A sawtooth wave. It is at its minimum at the start of each period, rises in a straight line to its maximum and drops back. | integer, real |
| `square` | A square wave. It is high for `duty` % of each period, from the start of the period. | integer, real, bool |
| `pulse` | The value is `value` for `width_ms` only. When the pulse ends, a number returns to the value it had when the step started, and a bool becomes the opposite of `value` (whatever its value at the start). | integer, real, bool |
| `noise` | Random values. Each value is held for `hold_ms`. | integer, real |
| `chirp` | A sine wave whose frequency changes from `from_hz` to `to_hz` over `for_ms`. | integer, real |
| `lag` | Approaches `to` as a first-order lag (63 % at `tau_ms`, 99 % at 5 times that). | integer, real |
| `chatter` | Switch bounce: `to`, the original value, `to`, the original value, … changing every `interval_ms` and ending at `to`. | integer, real, bool |
| `points` | Follows a table of times and values. | Any |

### Waveform keys

| Waveform | Key | Required | Meaning |
|---|---|---|---|
| `sine`, `triangle`, `sawtooth` | `amplitude` | Yes | The swing from the center. |
| | `period_ms` or `frequency_hz` | One of them | The period (see "Period" below). |
| | `phase_deg` | No | Where in the waveform to start. 90 starts a quarter period in. |
| `sawtooth` | `falling: true` | No | Reverses the direction. |
| `square` | `low` and `high` | These or `amplitude` | The low and the high value. |
| | `amplitude` | This or `low` and `high` | Uses the 2 values center ± `amplitude`. |
| | `period_ms` or `frequency_hz` | One of them | The period. |
| | `duty` | No | The share of the period that is high (%). The default is 50. |
| | `phase_deg` | No | Where in the waveform to start. |
| `pulse` | `value` | Yes (optional for bool) | The value during the pulse. A bool without it is `true`. |
| | `width_ms` | Yes | The length of the pulse. |
| `noise` | `amplitude` | Yes | The spread of the random values (see the `distribution` row). |
| | `hold_ms` | Yes | How long each value is held. |
| | `seed` | Yes | The random seed (see "How values are computed" below). |
| | `distribution` | No | `uniform` (the default) is a uniform distribution over center ± `amplitude`. `gaussian` is a normal distribution with a standard deviation of `amplitude` (it never goes beyond 6 standard deviations). |
| `chirp` | `amplitude` | Yes | The swing from the center. |
| | `from_hz`, `to_hz` | Yes | The start and end frequencies (0 or more). |
| | `sweep` | No | `linear` (the default) changes by the same number of Hz every second; `log` changes by the same factor every second. |
| `lag` | `to` | Yes | The value it approaches. |
| | `tau_ms` | Yes | The time constant. |
| | `from` | No | The start value. Without it, the waveform starts from the current value. |
| | `settle: true` | No | Sets the value after the waveform ends to `to`. |
| `chatter` | `to` | Yes | The value it settles at. |
| | `interval_ms` | Yes | The interval between changes. |
| | `bounces` | This or `for_ms` beside the waveform | How many times the value returns to the original value. |
| | `seed` | No | With it, each change shifts earlier or later by up to 1/4 of `interval_ms`. |
| | `from` | No | The original value. Not for bool, where it is the opposite of `to`. |
| `points` | `[[<ms>, <value>], ...]` or a CSV file (`{ file: <path>, value: <column> }`, see [Reading points from a CSV file](#reading-points-from-a-csv-file)) | Yes | The table of times (ms from the start of the step, ascending) and values. |

A bool `square` takes neither `low` and `high` nor `amplitude`: its values are `false` and `true`.

The frequency rules of `chirp` depend on `sweep`:

| `sweep` | `from_hz` and `to_hz` |
|---|---|
| `linear` | Either may be 0 Hz, so the chirp can start or end at 0 Hz (both 0 is an error). |
| `log` | Both must be greater than 0. |

These 3 keys go beside the waveform, at the same level:

| Key | Meaning | Waveforms |
|---|---|---|
| `for_ms` | The duration. It need not be a multiple of the period. | Not for `pulse` and `points`, which have their own duration. `chatter` takes either `bounces` or `for_ms`. |
| `around` | The center. | Only waveforms with a center (`sine`, `triangle`, `sawtooth`, `square` with `amplitude`, `noise`, `chirp`). |
| `interpolate` | How the points of `points` are joined. | `points` only. |

- **Period**: either `period_ms` (an integer, 1 or more) or `frequency_hz` (a number greater than 0). Write a period shorter than 1 ms with `frequency_hz`.
- **Center** (`around`): when omitted, `around` uses the value written by a prior step—or, if the scenario has not written that variable yet, the current ECU sample value—as its baseline (decided the same way as `from` of `ramp`; see [Writes](#writes)). At `t = 0`, writes are handed over before the first simulation step so no sample has arrived yet; omitting `around` on an unwritten variable at `t = 0` therefore fails with `scenario-write`, so specify `around` explicitly (or `set` the variable in an earlier step).
- **`pulse`** takes no `around`. When it ends, a number returns to the value at the start and a bool becomes the opposite of `value` (to set another value, `set` it in the next step). A numeric `pulse` fails if there is no value at the start, so `set` one in an earlier step.
- **Start value**: write it as `from` for `lag` and `chatter`, and as the first point for `points`.
- `${name}` can also go in a numeric position inside a waveform (`amplitude: "${amp}"`).

`interpolate` for `points`:

| `interpolate` | Between points | Types |
|---|---|---|
| `linear` (the default for numbers) | Joined by straight lines. | integer, real |
| `hold` | The value is held until the next point. | Any (`hold` only for bool and enum) |

- Write `interpolate` beside `points`, not inside it (`{ points: [...], interpolate: hold }`). It stays there even if more ways to give the points are added.
- To make the value jump, use `hold` (with `linear`, 2 points at the same time are an error).
- If the first point is after 0, the value moves in a straight line from the current value to the first point (with `hold`, it stays at the current value until then).

### Value after the waveform ends

| Waveform | Value after it ends |
|---|---|
| Waveforms with a center | Returns to the center (`around`, or the value at the start if `around` is omitted). |
| `square` with `low` and `high`, bool `square` | Ends low. |
| `pulse` | A number returns to the value at the start. A bool becomes the opposite of `value`. |
| `points` | Stays at the value of the last point. |
| `chatter` | Stays at `to`. |
| `lag` | Stays at the value reached at `for_ms` (`to` with `settle: true`). |

A following `wave` without `around` or `ramp` without `from` starts from this value.

### How values are computed

A value depends only on the virtual time elapsed since the step started and on the numbers you wrote. It does not depend on the ECU step size, the controller time step or the speed of the run.

The random values of `noise` and `chatter` also come only from `seed`, the variable name (`<participant>.<variable>`) and the time. The same scenario gives the same values on every OS and every run, so you can reproduce a failed run exactly. Because the variable name is an input, 2 variables with the same `seed` do not get the same sequence; separate inputs never get correlated noise.

The write times are the same as for `ramp`. For each variable, at T, T + step, T + 2 steps, … (in steps of that ECU), the scenario writes the value for that time. At the end time, it writes the value after the waveform.

Integers are rounded to the nearest (exactly .5 rounds away from 0, and a value that differs from .5 only in the last digit of the calculation also rounds as .5). When a `dither` is active, it is added before this single final quantization. For `integer` `ramp` and `points` with integer endpoints in `int32_t` and no overlay, linear interpolation matches exact rational rounding. For fractional endpoints on integer signals, the direction is canonicalized and evaluated with fused multiply-add so forward and reverse segments agree at symmetric times (exact decimal rational arithmetic is not guaranteed for arbitrary fractional endpoints or superimposed waves). Even so, a value very close to a rounding boundary may differ by 1 between operating systems or compilers: `sine`, `chirp` and `lag` use C library functions whose last digit is not guaranteed to match. To check the result of a waveform on an integer input, allow a margin with `ge` and `le`.

Explicit literals and derived values are checked at different stages:

| Value | When it is checked |
|---|---|
| `set` values, `enum` `points`/CSV/names/values (full `int64_t`), explicit `low`, `high`, `value`, `to`, `from`, `around`, amplitudes, and `points` values; `around` ± `amplitude` when `around` is written on a `real` variable | By the check (`scenario-value`). |
| A `ramp` or `wave` that needs a base (`from`/`around` omitted, or `points` starting after `0 ms`) when the latest non-skipped step on that `integer` variable is a `set` outside `int32_t` | By the check (`scenario-value`). The check does not simulate time, phase, motion end values, or ECU samples. |
| `around` ± `amplitude` on an `integer` variable, a waveform without `around`, `noise` with `gaussian`, `dither` superposition, and inherited bases from prior motions or ECU samples | During the run, right before sending, after superposition and final quantization. On violation the command is not sent and the scenario fails with `scenario-write` (values are never clamped silently). On `integer` variables under a `dither`, the check may emit a warning estimate (`scenario-dither-range`). |

`square` switches the value itself between high and low, for an ECU input that watches the edges of a pin. For a PWM input, where the ECU receives the duty cycle or the frequency as a numeric variable, use `set`, `ramp` or `sine` on that variable.

`vehicle_sil::signal` ([`signal/waveform.hpp`](../libs/signal/include/vehicle_sil/signal/waveform.hpp)) has functions that do the same calculation. You can use them in your own C++ code.

### Reading points from a CSV file

Instead of a table, `points` can name a CSV file and one of its columns. Use this to play a recorded column of values into an input.
The example below is line 15 of [examples/ecu_main/scenarios/throttle_trace.yaml](../examples/ecu_main/scenarios/throttle_trace.yaml). It plays the column `throttle` of `throttle_trace.csv`, in the same directory, at the times (ms) in the first column.

```yaml
  - wave: { Engine.engine.throttle: { points: { file: throttle_trace.csv, value: throttle } } }
```

| Key | Required | Meaning |
|---|---|---|
| `file` | Yes | The CSV file, as a relative path from the directory of the file that has the step (the scenario file, or a template), with `/` between directories. See [Paths to other files](#paths-to-other-files). |
| `value` | Yes | The name of the value column. |
| `time` | No | The name of the time column. Without it, the first column. |
| `time_unit` | No | The unit of the times: `ms` (the default) or `s`. Either way, a time is counted from the start of the step and must come to a whole number of ms (`0.25` in `s` is 250 ms). |

- The first row of the CSV file holds the column names, and each row below it is one point. Cells are separated by `,` and can be enclosed in `"` (a `"` inside is written `""`). The file is UTF-8; a leading BOM, CRLF line ends and empty lines are fine. Every row has as many cells as the first row.
- The points go through the same checks as `[[<ms>, <value>], ...]` and give the same values: ascending times, values that fit the type and the range, `interpolate` beside `points`, and the warnings for points finer than the ECU step. A value cell is a number. For bool, write `true`, `false`, `1` or `0`; for enum, an item name or its value. Integer values can also be hexadecimal (`0x3C`).
- Different columns of one file can feed different variables. The check reads each file once. A file can have up to 100000 value rows and up to 16 MiB.
- `file`, `value`, `time` and `time_unit` can contain `${name}`, so one scenario can play different recordings.
- Errors about the file, the path or the columns are `scenario-points-file`. An error in a cell is the same as in `[[<ms>, <value>], ...]`: `value` for a time and `scenario-value` for a value. The finding points at the `file` line of the scenario, and its message gives the row and the column in the CSV file (cells are cut at 20 characters). For each `points`, only the first cell error is reported.

### Waveforms finer than the ECU step

An ECU takes its inputs once per ECU step. A waveform finer than that does not reach the ECU as written. The check (`check --scenario`, and the start of `run --scenario`) compares the waveform with the step size of the target ECU and reports, as a warning, what the ECU will actually see. Because it is a warning, the run can go ahead. With `--strict`, the check fails.

| Code | Reported when |
|---|---|
| `scenario-wave-undersampled` (warning) | The period is shorter than twice the step size (`sine`, `triangle`, `sawtooth`, `square`; for `chirp`, the higher frequency). |
| | A `sine` or `triangle` has the same value at every time at which the ECU takes a value (the period is twice the step size and the waveform starts at the center, so the ECU sees a constant). |
| | `width_ms` of `pulse`, `hold_ms` of `noise`, the interval between the points of `linear` `points`, or `interval_ms` of `chatter` (half of it with `seed`) is shorter than the step size. |
| | A `hold` `points` has a point that never reaches the ECU (the intervals between points are not checked). |
| `scenario-wave-duty` (warning) | The high time of `square` (period × `duty`) is not a multiple of the step size. The finding gives the duty the ECU sees. |
| | The period is not a multiple of the step size. |
| `scenario-wave-coarse` (note) | One period of `sine`, `triangle`, `sawtooth` or `chirp` is shorter than 8 ECU steps, so peaks and troughs may be missed. |
| `scenario-wave-not-checked` (note) | The step size of the target participant is unknown, so the waveform is not compared. |

Here is the warning for a square wave with a 30 ms period and a 25 % duty, written for an ECU with a 10 ms step size:

```text
warning: pwm.yaml:5: the square of Door.lamp is high for 7.5 ms of each period of 30 ms (duty 25 %), but participant 'Door' takes its inputs once per step of 10 ms: the ECU sees it high for 10 ms of each period (33.3 %). Make the high time (period x duty / 100) a multiple of 10 ms; to run it as it is without this message, add undersampled: ok to the step [scenario-wave-duty]
```

If the waveform is what you intend and you want to run it as it is, add `undersampled: ok` to the step. The 4 findings above are then not reported for that step.

```yaml
  - wave: { Door.lamp: { pulse: { width_ms: 3 } } }
    undersampled: ok
```

Notes for each waveform:

| Waveform | Notes |
|---|---|
| Smooth waveforms (`sine`, `triangle`, `sawtooth`) | The warning recommends a period at which the shape is visible (8 times the step size or more). |
| `pulse` shorter than the step size | If the pulse (including its start time, excluding its end time) contains the time of one ECU step, the ECU sees it for 1 ECU step. If not, the ECU does not see it. |
| `hold` `points` | They are meant for writing jumps, so short intervals between points are not reported. |

The sequence of values that the ECU sees does not depend on when the step starts: the writes are at T, T + step, …, and the ECU receives each one in a separate ECU step.

A short `pulse` is invisible because its start and end writes are applied in the same ECU step, and the later one wins. For an ECU with a 10 ms step size, a 5 ms pulse that starts at 107 ms is visible in the 110 ms step; one that starts at 101 ms is not. When the step's time is known before the run (`at_ms`, or after steps of known length), the warning says which case applies. When it is not known (after `wait_until`, for example), the warning says that it is not known.

For `hold` `points`, the check warns when the value of a point never reaches the ECU. That happens in 2 cases:

- None of the writes, made once per step size from the start of the step, falls in that point's interval. This cannot happen if you place the points at multiples of the step size.
- The write of the second-to-last point is applied in the same ECU step as the end write (the same rule as for a short `pulse`).

Anything that cannot run at all is an error, not a warning: a period or width of 0 or less, `noise` without `seed`, `points` whose times are not in ascending order, a waveform that does not fit the type (`sine` on a bool, for example), and values out of range.

## Overlaying a dither (`dither`)

`dither` overlays an endless waveform centered on 0 on an input.
The value written to the ECU is **the value that the steps placed on the input (the base), plus the dither at that time, rounded to the variable's type**.
The base is the value of a `set`, or the value of a `ramp` or `wave` at that time. The dither stays on while the base moves.

```yaml
vehicle_sil_scenario: 2
inputs:
  Engine.engine.throttle:
    dither: { triangle: { amplitude: 2, period_ms: 40 } }   # stays on to the end of the scenario
steps:
  - set: { Engine.engine.throttle: 50 }                     # moves between 48 and 52
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 1000 } }   # the base moves; the dither goes on
  - after_ms: 500
    dither: { Engine.engine.throttle: none }                # removes it and writes the base (80) once
  - after_ms: 500
    dither: { Engine.engine.throttle: { noise: { amplitude: 1, hold_ms: 10, seed: 7 } } }
```

A dither can be written in 2 places (a runnable example is [examples/ecu_main/scenarios/throttle_dither.yaml](../examples/ecu_main/scenarios/throttle_dither.yaml)):

- **Top-level `inputs`**: `inputs: { <variable>: { dither: <waveform> } }`. The dither is on from the start of the scenario.
- **The `dither` step**: `dither: { <variable>: <waveform> }` changes the dither from the step's time, and `dither: { <variable>: none }` removes it. The step takes no time (it ends at T). The word that removes a dither is `none`, not `off`, because some YAML tools read `off` as `false`.

The waveforms are `sine`, `triangle`, `sawtooth`, `square` with `amplitude`, and `noise`, written as in `wave`. Their keys are those of the same waveforms in `wave`, and numeric positions can hold `${name}`. `for_ms` (a dither has no end) and `around` (the center is the base) cannot be written. Waveforms with a duration (`pulse`, `lag`, `chatter`, `points`, `chirp`) and `square` with `low` and `high` are errors. Only integer and real inputs can take a dither.

- **Base**: a dither is applied only after a step has placed a value on the input. An input that is only declared gets no writes until its first `set`, `ramp` or `wave`. A `dither` step on an input without a base passes without writing (its result time is T).
- **The dither is a function of virtual time itself.** It counts from virtual time 0, not from the time of the `dither` step: a `triangle` with a 40 ms period peaks at 10, 50, 90 ms, … whenever it is placed. To shift it, write `phase_deg`. `noise` is built from `seed`, the variable name and the time, as in `wave`.
- **Added, then rounded**: on an integer input, the dither is added to the base before rounding. With a dither of +0.2 in the middle of a `ramp` from 10 to 11 (at 10.4), the sum is 10.6 and 11 is written. The next motion without `from` or `around` starts from the base without the dither (rounded to the type). A direct `set` outside `int32_t` while a dither is active is rejected on its base before sending (`scenario-write`); removing the dither with `dither: none` while no motion is active re-sends a pure `int64_t` `set` without restricting it to `int32_t`, whereas re-sending an active motion is checked as a waveform (`int32_t`).
- **When values are written**:
  - The writes of `set`, `ramp` and `wave` happen at the same times as without a dither, with the dither added. During a motion (from T to its end), only the motion's writes are made.
  - While no motion runs, base + dither is written once at each ECU step time of that ECU (0, step, 2 × step, …). If a step writes at that time, that write carries the dither and nothing is added.
  - A `dither` step writes once at T on an input with a base: the base when it removes the dither, or base + the new dither when it changes it. Writes of other steps at the same time also use the dither placed last at that time.
  - A `set` at a time between ECU steps, and the end value of a motion that ends between ECU steps, are applied in the next ECU step, before the dither write of that step's time (so the dither write is the value of that step).
- **Inputs without a dither do not change.** How often and what is written to them does not depend on whether other inputs have a dither. A `dither` on an input that acts once per write (a request input, for example) writes it at every ECU step.
- **Range**: if a base + dither value leaves the variable's declared range or `int32_t` (after superposition and final quantization), or if a direct `set` base is outside `int32_t` while a dither is active, the scenario stops before sending that command and fails with `scenario-write` (values are never clamped silently; the ECU's Agent remains the final check for physical type limits, runtime declarations, and setter rejections). The check warns when written values ± the amplitude can leave the range (`scenario-dither-range`, see [Check](#check-check---scenario-start-of-run---scenario)).
- **Variants**: if the variable of a `dither` step does not exist in the variant, the whole step is skipped, as with other steps. If an input declared in `inputs` does not exist, only that declaration is not used, and the note `scenario-input-skipped` says so. Type-independent syntax errors in `dither` and `inputs` `dither` (such as unknown keys, invalid shapes, or invalid waveform parameters) are still rejected before execution.
- The warnings for a dither finer than the ECU step (`scenario-wave-*`) are the same as for `wave`. To silence them, write `undersampled: ok` on the input in `inputs` or in the `dither` step.

## Checking values during a ramp or wave

An `expect` beside `ramp` or `wave` checks that the condition holds all the time the value moves.

```yaml
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 1000 } }
    expect: { Engine.engine.speed: { le: 3000 } }
```

For each variable in the condition, the check looks at every sample with a time from T to U.

| Symbol | Meaning |
|---|---|
| T | The time of the step. |
| E | The end time of the step. |
| U | The time of the ECU step in which the ECU of a written variable applies its end value (`to`, or the value after the waveform). |

U is E if E falls on an ECU step, and the next ECU step if E falls between 2 ECU steps. If the variables are on several ECUs, U is the latest of these. Samples before T (the values before the movement) and after U are not looked at. This keeps the result from depending on whether T and E fall on or between ECU steps. The variables of other ECUs are looked at in the same samples, from T to U.

| Topic | Rule |
|---|---|
| The step passes when | All writes are applied and the condition holds until U. |
| `at` of the result, and the end from which the next step counts | Stays E. Adding `expect` changes neither the step's time nor its end. |
| Order in which results are decided | While a write or the condition is still pending, this step's result is not decided, even if the result of a later step is decided first. |
| A variable with no sample in the interval | Counts as not checked, and the step fails at U (`no sample of <variable> in that time`). |
| `within_ms`, `hold_for_ms` | Not allowed (error). |
| The condition did not hold | The step fails at the time of that sample (`scenario-failed`). |
| A write was not applied | `scenario-write`. |
| Both happened | `code` is whichever the launcher learned of first (see [Results](#results)). |

- A variable without samples is handled differently from an `expect` with `hold_for_ms`: a sample before T is never used (see [Values that conditions see](#values-that-conditions-see)). In a variable-to-variable comparison, this applies symmetrically to the right-hand variable: samples before T are ignored on both sides, and at U any left-hand or right-hand variable with no sample in `[T, U]` fails the step. When constant and variable comparisons are combined on one variable (`{ ge: { variable: B.x }, le: 100 }`), each comparison is checked independently so a constant violation fails immediately without waiting for the right-hand variable's sample.
- To check over a different interval, put the `expect` in a step of its own after the `ramp` or `wave`.
- The failure message has the same form as for `hold_for_ms`, and shows the interval and the sample it looked at: `not true during the ramp (from 1000 ms to 2000 ms): at 1340 ms Engine.engine.speed le 3000, but it was 3050 (its sample of 1340 ms)`. When U differs from E, the interval gets `, where its end (2000 ms) takes effect`.

### When the `expect` variable is absent

If a variable of the `expect` is absent in the configuration file (`absent: true`, or a participant that the variant disables), only the `expect` is skipped. The `ramp` or `wave` runs as written. The conditions on the variables that are present are not checked either, as when a whole step is skipped. If a variable that the step moves is absent, the whole step is skipped (see [Skipping steps that use an absent variable](#skipping-steps-that-use-an-absent-variable)).

| Where it shows | Details |
|---|---|
| Step text | `ramp ... over 100 ms, expect not checked: <condition>` |
| The check's warning `scenario-mixed-absent` | Has the form `the ramp runs; its expect is not checked (...)`. Fails under `--strict`. |
| Counts | In the result lines of the check and the run (`1 expect not checked`), in `unchecked_expects` in JSON, and in the table of `vehicle_sil_launch test` (`1 expect was not checked`). |
| Reason | In the human-readable output, `line <line> expect not checked: <reason>` below the table. In JSON, `expect_skipped` of the step. |

## CAN and J1939 assertions (`codecs`, `expect_can`)

`expect_can` watches a configured CAN network (`kind: can`) for a target J1939 or raw CAN message within `within_ms` and optionally asserts decoded signal values, states, or named special values using the same C++ runtime decoder (`vehicle_sil::can_codec`) used by the offline CLI and GUI `/can` view (see [j1939-codec.md](j1939-codec.md)).

### Attaching codecs (`codecs`)

To select messages by codec `message:` name or assert decoded signals in `expect:`, attach `.yaml` / `.yml`, `.json`, or `.dbc` codec files either:

- on the CAN network in `simulation.yaml` via `networks[].codecs` (shared across all scenarios; see [CAN and J1939 codec definitions](simulation-config.md#can-and-j1939-codec-definitions-networkscodecs)), or
- at the top level of the scenario file via `codecs:` (scenario-specific, resolved relative to the scenario file's directory without escaping it).

Each entry of top-level `codecs:` is a mapping:

| Key | Required | Value |
|---|---|---|
| `network` | Yes | Name of a CAN network (`kind: can`) declared in `simulation.yaml` |
| `file` | Yes | Relative path to a `.yaml`, `.yml`, `.json`, or `.dbc` codec file inside the scenario directory (`${name}` is not allowed here) |
| `dbc_mode` | No | For `.dbc` files: `auto` (default), `raw`, or `j1939` |

Codecs from `simulation.yaml` (`networks[].codecs`) and scenario `codecs:` are registered together per network; conflicting message definitions on the same network fail `check --scenario` with `scenario-codec-conflict`. Header-only assertions (`j1939` with `pgn` or `raw` with `id`, without `message:` or `expect:`) need no codec file.

### `expect_can` keys and selectors

An `expect_can` step requires both `expect_can` and `within_ms` (positive integer ms of virtual time; `hold_for_ms` and `timeout_ms` are not allowed).

| Key of `expect_can` | Required | Value |
|---|---|---|
| `network` | Yes | CAN network name declared in `simulation.yaml` |
| `j1939` | Exactly one of `j1939` or `raw` | J1939 target selector: `message` (codec message name) and/or `pgn` (`0..0x3FFFF`; PDU1 PGNs with `PF < 0xF0` must have low byte `0`), plus optional `sa` (`0..0xFF`) and `da` (`0..0xFF`, valid only on PDU1 PGNs) |
| `raw` | Exactly one of `j1939` or `raw` | Raw CAN target selector: `message` (codec message name) and/or `id` (`0..0x1FFFFFFF`; `id > 0x7FF` contradicts `extended: false`), plus optional `extended` (`true` or `false`). RTR frames never match |
| `match` | Yes | Evaluation policy for matching target messages within `within_ms`: `first` or `any` |
| `expect` | No | Non-empty mapping `<signal>: <expectation>` of decoded signal assertions (requires `j1939.message` or `raw.message`) |

When both `message` and explicit header fields (`pgn`, `sa`, `da`, `id`, `extended`) are written, `check` verifies that they do not contradict the codec definition (`scenario-can-target`). Scalar fields of `expect_can` (including `network`, `match`, `message`, `pgn`, `sa`, `da`, `id`, `extended`, signal comparison operands, `tolerance`, `state`, `special`, and `within_ms`) accept `"${name}"` parameters.

Each signal entry inside `expect:` takes one of four mutually exclusive forms:

| Form | Syntax | What it checks |
|---|---|---|
| Scalar shorthand | `<number>` or `<enum_name>` | Same as `{ eq: <value> }`; requires decoded state `valid` |
| Comparison operators | `{ eq, ne, ge, le, gt, lt, near, tolerance }` | All listed operators must hold on the decoded value (`tolerance >= 0` is required with `near` and disallowed without it); requires state `valid`. Pure enum signals allow `eq`/`ne` with valid enumerator names; numeric signals with `VAL_` enumerators allow numbers or enumerator names for `eq`/`ne`, and numbers for ordering/`near` |
| Signal state | `{ state: valid \| not_available \| error \| out_of_range \| undefined \| special }` | Matches the decoded `SignalState` directly |
| Named special value | `{ special: "<name>" }` | Matches a named special value declared on that signal in the codec |

All signals listed in `expect:` must hold on the same candidate message.

### Target selection vs. expectations: `match: first` (A) vs. `match: any` (B)

Evaluation separates **target selection** from **expectation checking**:

1. **Target selection** decides whether an observed bus message is a candidate for this step: matching `network`, `j1939`/`raw` kind, header filters (`pgn`/`sa`/`da` or `id`/`extended`), complete transfer status, and — when `message:` is given — matching the named codec definition (including any multiplex selector). Unrelated frames, incomplete or aborted J1939 transport transfers, and fragments whose multiplex selector cannot be read are **not** target messages: they are ignored and never trigger `match: first` or increment `matched_count`.
2. **Expectation checking** runs only on selected target messages (checking payload length for the matched definition and every signal in `expect:`).

Choose `match` based on whether the very first target message must already satisfy `expect:`:

- **A — `match: first`**: the first target-matching message observed in `[from, until]` immediately decides the step. If its payload decodes and every signal in `expect:` holds (or `expect:` is omitted), the step passes; otherwise it fails immediately (`scenario-failed`) without waiting for later messages. Use `first` for command replies or one-shot events where a wrong initial response is itself a defect.
- **B — `match: any`**: evaluates each target-matching message in `[from, until]` and passes as soon as any one satisfies `expect:`. Mismatching target messages do not immediately fail the step; only the most recent mismatch is kept (`O(1)` memory) and reported in `can_evidence` if the window expires at `until` without a satisfying message. Use `any` for periodic broadcasts (such as J1939 `EEC1`) transitioning toward a target value.
- If no target-matching message arrives in `[from, until]`, both `first` and `any` fail at `until` with `scenario-failed` and `matched_count: 0`.

#### Concrete walkthrough: same bus, PGN, and SA with changing values

In [examples/ecu_main](../examples/ecu_main), setting `Engine.engine.throttle: 50` at `0 ms` causes `Engine` (`SA 0x00`) to transmit `EngineSpeed` (`PGN 0xFF10`) on `J1939_CAN` every `100 ms` with the same bus, PGN, and source address (`0 ms: 50 rpm`, `100 ms: 550 rpm`, `200 ms: 1050 rpm`, `300 ms: 1550 rpm`, `400 ms: 1800 rpm`). Define the message in `scenarios/codecs/j1939.yaml`:

```yaml
vehicle_sil_codec: 1
messages:
  - name: EngineSpeed
    proprietary_b: 0x10
    length: 2
    signals:
      - name: speed
        start_bit: 0
        length: 16
        unit: rpm
```

And assert `speed >= 1700` on that sequence in `scenarios/speed_check.yaml`:

```yaml
vehicle_sil_scenario: 2
name: j1939 speed check
codecs:
  - network: J1939_CAN
    file: codecs/j1939.yaml
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect_can:
      network: J1939_CAN
      j1939: { message: EngineSpeed, pgn: 0xFF10, sa: 0x00 }
      match: any           # switch to "first" to fail immediately on 0 ms (50 rpm)
      expect:
        speed: { ge: 1700 }
    within_ms: 500
```

Running `vehicle_sil_launch run simulation.yaml --scenario scenarios/speed_check.yaml` against that same bus sequence produces four distinct outcomes depending on `match`, `within_ms`, and the target selector:

| Variant | Verdict (exit code) | `at_ms` | `matched_count` | Deciding `can_evidence` / failure reason |
|---|---|---|---|---|
| `match: first`, `within_ms: 500` | `FAILED` (`1`) | `0 ms` | `1` | Fails immediately on the first target message (`0 ms: speed=50 rpm (expected ge 1700)`); the later `1800 rpm` message at `400 ms` never rescues it. |
| `match: any`, `within_ms: 500` | `passed` (`0`) | `400 ms` | `5` | Skips `50`, `550`, `1050`, and `1550 rpm`, and passes on the 5th message (`400 ms: speed=1800 rpm (ok)`). |
| `match: any`, `within_ms: 250` | `FAILED` (`1`) | `250 ms` | `3` | Deadline expires before `400 ms`; reports `matched 3 ... messages ... last at 200 ms: speed = 1050 rpm [state=valid] (expected ge 1700)`. |
| `match: any`, `sa: 0x01`, `within_ms: 250` | `FAILED` (`1`) | `250 ms` | `0` | No message matched `SA 0x01`; reports `no matching J1939_CAN j1939 'EngineSpeed' SA 0x01 arrived within 250 ms` (distinguishing missing traffic from wrong values). |

Executed CLI output excerpts for `match: first` (with `--record-can`) versus `match: any`:

```text
# match: first (exit code 1)
line 9 can evidence: J1939_CAN j1939 EngineSpeed (PGN 0xFF10, SA 0x00) at 0 ms first_seq=2 [matched=1]: speed=50 rpm (expected ge 1700)
error: scenarios/speed_first.yaml:9: expect_can J1939_CAN j1939 EngineSpeed SA 0x00 [first]: speed ge 1700 (within 500 ms): first matching J1939_CAN j1939 'EngineSpeed' SA 0x00 at 0 ms did not match: speed = 50 rpm [state=valid] (expected ge 1700) [scenario-failed]

# match: any (exit code 0)
line 9 can evidence: J1939_CAN j1939 EngineSpeed (PGN 0xFF10, SA 0x00) at 400 ms first_seq=6 [matched=5]: speed=1800 rpm (ok)
```

#### Combining `match: any`, `match: first`, signal states, and raw CAN

```yaml
vehicle_sil_scenario: 2
name: j1939 engine speed and response
codecs:
  - network: J1939_CAN
    file: codecs/j1939.yaml
  - network: J1939_CAN
    file: codecs/vehicle.dbc
    dbc_mode: auto
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect_can:
      network: J1939_CAN
      j1939: { message: EEC1, pgn: 0xF004, sa: 0x00 }
      match: any
      expect:
        EngineSpeed: { near: 1800, tolerance: 50 }
        DriverDemandTorque: { state: not_available }
    within_ms: 500
  - expect_can:
      network: J1939_CAN
      j1939: { message: CmdReply, pgn: 0xEF00, sa: 0x00, da: 0x28 }
      match: first
      expect:
        AckCode: Accepted
        FaultStatus: { special: FaultActive }
    within_ms: 200
```

Raw CAN assertions follow the same rules (including header-only existence checks without `message:` or `expect:`):

```yaml
steps:
  - expect_can:
      network: BodyCAN
      raw: { message: DoorStatus, id: 0x210, extended: false }
      match: first
      expect:
        DoorOpen: 1
        BatteryVolt: { ge: 11.5, le: 14.5 }
    within_ms: 100
  - expect_can:
      network: BodyCAN
      raw: { id: 0x18FF5001, extended: true }
      match: any
    within_ms: 200
```

### Virtual-time window, J1939 TP completion, and `--record-can` parity

- **Inclusive `[from, until]` window and arrival order**: an `expect_can` step starting at virtual time `T` watches the closed interval `[from, until]` (`from = T`, `until = T + within_ms`). At any timestamp `t`, watches starting at `from == t` open *before* CAN observations at `t` are evaluated, and watches expiring at `until == t` close *after* all CAN observations at `t` are evaluated. Multiple messages sharing the exact same virtual timestamp are evaluated individually in exact arrival order (never coalesced), so `match: first` sees the first one and `match: any` evaluates each in order. When `--stop-at-ms` is set, observations at `>= stop_at_ms` are excluded while an already-open `expect_can` check whose `until` equals `stop_at_ms` decides there (see "[During the run](simulation-run.md#during-the-run)" in simulation-run.md).
- **J1939 TP `started_at` vs. `observable_at`**: single-frame J1939 messages and raw CAN frames become observable at their frame timestamp (`started_at == at == observable_at`). Multi-frame J1939 Transport Protocol transfers (BAM and RTS/CTS) track both `started_at` (the `TP.CM` announcement time) and `observable_at` (the completion time: last `TP.DT` for BAM, or `TP.CM_EndOfMsgACK` `ack_at` for RTS/CTS). Window membership is tested against `observable_at`, so a TP transfer that starts before `from` (`started_at < from`) and completes inside `[from, until]` is observed at completion; incomplete, timed-out, or aborted transfers and unreadable-selector fragments are never decoded as physical values.
- **`--record-can` ON/OFF parity and Trace row linking**: scenarios with `expect_can` activate the passive RX-only CAN observer automatically, so `--record-can` is **not** required. Verdicts, timestamps, `matched_count`, and decoded signal values are identical with `--record-can` ON or OFF. When `--record-can` is enabled alongside `--timeline`, `steps[].can_evidence` also populates `.canlog` frame sequence links (`seq` for `raw`; `first_seq` and `last_seq` for `j1939`) so you can jump straight to the deciding row in `vehicle_sil_control timeline j1939` / `timeline can` and the GUI `/can` Trace view (see [CAN and J1939 assertion evidence (`steps[].can_evidence`)](timeline.md#can-and-j1939-assertion-evidence-stepscan_evidence)).

## Reusing a scenario

| You want to | Write | See |
|---|---|---|
| Run the same scenario on every variant | `variants` in the configuration file, and `vehicle_sil_launch test` | [Variants and parameters](#variants-and-parameters), "Running several scenarios (`vehicle_sil_launch test`)" in [simulation-run.md](simulation-run.md#running-several-scenarios-vehicle_sil_launch-test) |
| Change a value per variant | `params` and `${name}` | [Parameters (`params`, `${name}`)](#parameters-params-name) |
| Skip the steps that use a variable a variant does not have | `absent: true` in the variable's entry, or `enabled: false` on the participant of a variant | [Skipping steps that use an absent variable](#skipping-steps-that-use-an-absent-variable) |
| Run the scenario on some variants only | `only` | [Limiting a scenario to variants (`only`)](#limiting-a-scenario-to-variants-only) |
| Use another variable name or unit per implementation | `variables` in the configuration file | "Matching variable names and values (`variables`)" in [simulation-config.md](simulation-config.md#matching-variable-names-and-values-variables) |
| Use another network name per implementation | `network_names` in the configuration file (scenarios use the simulation's network names in `expect_can` and `faults`) | "Matching network names (`network_names`)" in [simulation-config.md](simulation-config.md#matching-network-names-network_names) |
| Share the scenario and the choices (variant, parameters, participants, speed) as a file | A request file: `--request` of `check`, `run`, and `test` (`test` accepts shared execution settings and rejects single-run keys such as `scenario`/`case`). The file does not name the configuration file; a relative scenario path is read from the directory of the configuration file | "Request files (`--request`)" in [simulation-run.md](simulation-run.md#request-files---request); [examples/ecu_main/requests/throttle_step.json](../examples/ecu_main/requests/throttle_step.json) |
| Share a sequence of steps across scenarios | `template: <path>` and a template file (`vehicle_sil_scenario_template: 2`) | [Step templates](#step-templates-template-vehicle_sil_scenario_template); [examples/ecu_main/scenarios/templates/throttle_check.yaml](../examples/ecu_main/scenarios/templates/throttle_check.yaml) |
| Compare direct hand-written, template + named-case, and GUI-recorded scenarios | Same `vehicle_sil_scenario: 2` step grammar and `<participant>.<variable>` vs `${name}` | [Comparing the 3 ways to write a scenario](#comparing-the-3-ways-to-write-a-scenario); [gui.md](gui.md#save-your-actions-as-a-scenario) |
| Run the same scenario on another configuration file | Give that file in the arguments. A participant that it lacks is the error `scenario-variable` | [Check (`check --scenario`, start of `run --scenario`)](#check-check---scenario-start-of-run---scenario) |

What a scenario cannot do now:

- Take the name of a participant as a parameter.

## Variants and parameters

When the configuration file has variants (`variants`), 3 mechanisms let one scenario serve every variant:

| Mechanism | What it does |
|---|---|
| [Parameters](#parameters-params-name) | Changes the values in steps per variant or per argument. |
| [Skipping steps](#skipping-steps-that-use-an-absent-variable) | Does not run the steps that use a variable the variant does not have. |
| [`only`](#limiting-a-scenario-to-variants-only) | Limits the variants on which the scenario runs. |

Write the differences between variants in the configuration file. Do not write steps that branch on variant names in the scenario. For the configuration side, see "Variants (`variants`, `--variant`)" and "Scenario parameters (`params`, `--param`)" in [simulation-config.md](simulation-config.md).

```yaml
vehicle_sil_scenario: 2
name: idle
params: { idle_rpm: 800, settle_ms: 500 }      # default values
steps:
  - set: { Engine.engine.throttle: 0 }
  - after_ms: ${settle_ms}
    expect: { Engine.engine.speed: { near: "${idle_rpm}", tolerance: 50 } }
  - expect: { Engine.engine.turbo: { le: 0.1 } }    # skipped on variants without a turbo
```

### Parameters (`params`, `${name}`)

Write `${name}` where a step takes a value, as the whole value. It reads as if the parameter's value were written there. The type and range checks are the same, and an error message shows which parameter the value came from and where it was set.

| Topic | Rule |
|---|---|
| Where it is allowed | The value of `set`, the value and `tolerance` of a condition, `to`, `from` and `over_ms` of `ramp`, the numbers and durations of `wave`, `at_ms`, `after_ms`, `timeout_ms`, `within_ms` and `hold_for_ms`, embedded `${name}` inside step `name` and `points` file/column names (`file`, `value`, `time`), and `params` values of a `- template:` call (embedded `${name}` for `type: string`). Pre-run `${name}` parameters never contain `.` and stay visually distinct from runtime ECU signals (`<participant>.<variable>`). |
| Where it is not allowed | Keys, variable names, `template` paths, and part of any value other than step `name`, `points` (`file`, `value`, `time`), and `type: string` template arguments (`"${a} rpm"`). These give the error `scenario-param`. Every `${` in interpolated strings must be a valid `${name}` (there is no escape). |
| Expressions | None (`${a+1}` gives the error `scenario-param`). If you need a calculated value, make it another parameter. |
| Inside `{ ... }` or `[ ... ]` | Quote it (`{ near: "${idle_rpm}" }`). YAML cannot read an unquoted `${` there. |
| JSON | Write it as a string. |
| Type when quoted | The value is read as written in the parameter (a number stays a number). |
| Values in `params` | A single value (a number, `true` or `false`, or a string). A value cannot use other parameters. |
| Names | Letters, digits and `_`, not starting with a digit. |

Values are applied in this order, and a later one replaces an earlier one. A name that is not in the scenario's `params` can still be used if a value comes from another place.

| Order | Where the value is written |
|---|---|
| 1 | `params` of the scenario |
| 2 | `params` of the configuration file |
| 3 | `params` of the selected variant |
| 4 | `params` of the selected case (`cases.<name>.params`) |
| 5 | `params` of the request file (`--request`) |
| 6 | The argument `--param <name>=<value>` |

| Error | Result |
|---|---|
| `${name}` with no value from anywhere | A check error, before the run (`scenario-param`). |
| `--param` with a name the scenario neither uses nor declares | A usage error (exit code 4). The message lists the scenario's parameter names. |

While a parameter has an error, the contents of the steps are not checked. Fix the parameters first.

### Named cases (`cases`, `--case`)

Add `cases` at the top level of a scenario to run the same steps or template calls under multiple named conditions (such as `無負荷`, `定格`, `上限直前`, or `-10C`) without duplicating the scenario file:

```yaml
vehicle_sil_scenario: 2
name: throttle load cases
params: { target_throttle: 50, timeout_ms: 500 }
cases:
  無負荷: { params: { target_throttle: 0, timeout_ms: 300 } }
  定格: { only: [medium], params: { target_throttle: 50, timeout_ms: 500 } }
  上限直前: { params: { target_throttle: 95, timeout_ms: 650 } }
steps:
  - set: { Engine.engine.throttle: "${target_throttle}" }
  - wait_until: { Engine.engine.speed: { ge: 750 } }
    timeout_ms: "${timeout_ms}"
```

Rules for `cases`:

- `cases` must be a non-empty mapping of case names to `{ params?, only? }`. Case values cannot be `null` (use `{}` for a case with no overrides).
- Use `cases` when variants share the same step sequence and only parameter values or `only` filters differ; when scenarios need different step sequences, split them into separate files (sharing repeated sequences via `template:`).
- Case names allow UTF-8 text (such as `無負荷`, `定格`, `上限直前`) and single-dash names like `-10C` or internal `a--b`, and forbid empty names, names starting with `--`, control characters (below `U+0020` or `U+007F`, including newlines), and invalid UTF-8.
- Every parameter in `cases.<name>.params` must be declared in top-level `params` or used in `steps` (`scenario-param` otherwise).
- When both top-level `only` and `cases.<name>.only` are present, raw variant names in both are validated first, and the effective variant filter is their intersection. An empty intersection fails with `scenario-variant` (not skipped).
- On `check --scenario` and `run --scenario`, a scenario with `cases` requires `--case <name>` (exit code `4` otherwise, listing available cases); `--case` on a scenario without `cases` also returns exit code `4`. On `test`, omitting `--case` expands `(variant, scenario, case)` in file order, while `--case <name>` (repeatable) filters to matching cases and skips caseless scenarios.

### Step templates (`template`, `vehicle_sil_scenario_template`)

Put shared step sequences in a template file (typically under `scenarios/templates/`, so `vehicle_sil_launch test simulation.yaml` or `vehicle_sil_launch test simulation.yaml scenarios/` does not treat it as a top-level scenario):

```yaml
vehicle_sil_scenario_template: 2
name: throttle and speed check
parameters:
  throttle:
    type: number
    description: Target throttle value
  timeout_ms:
    type: integer
    default: 500
    values: [200, 500, 1000]
  label:
    type: string
    default: throttle check
steps:
  - name: "${label}: apply"
    set: { Engine.engine.throttle: "${throttle}" }
  - name: "${label}: wait"
    wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: "${timeout_ms}"
```

Top-level keys of a template file (`schema/scenario-template.schema.json`):

| Key | Required | Meaning |
|---|---|---|
| `vehicle_sil_scenario_template` | Yes | The template format version: `1`. Passing a template directly to `--scenario` fails with `not-a-scenario`. |
| `name` | No | Optional static title for the template. |
| `parameters` | No | Formal parameter declarations (`name -> { type, default?, values?, description? }`). |
| `steps` | Yes | Non-empty list of steps (same step syntax as a scenario, including nested `- template:` calls). |

Each entry under `parameters` has:

| Key | Required | Meaning |
|---|---|---|
| `type` | Yes | One of `integer` (decimal or `0x...`), `number`, `boolean`, or `string` (YAML numbers, booleans, and `null` must be quoted; `--param` CLI values are accepted as strings). |
| `default` | No | Default value when the caller omits the argument. Without `default`, the argument is required at every call site. |
| `values` | No | Optional non-empty list of allowed values matching `type`. |
| `description` | No | Optional human description. |

Templates are **lexically isolated**: steps inside a template only see parameters declared in that template's `parameters` (`TemplateDefault < TemplateCall`). Scenario, configuration, variant, and `--param` values do not leak into templates unless passed explicitly via `params:` on `- template:` (where `"${outer}"` forwards the outer value without adding YAML quotes). When the same scenario parameter `${p}` is forwarded to multiple template parameters or typed direct steps, compatible numeric constraints narrow (`integer` + `number` becomes `integer`) and `values` lists intersect (an empty intersection is a `scenario-param` error); mixing `string` with numeric/boolean uses or `boolean` with numeric uses is a static `scenario-param` error (string interpolation such as `name: "Run ${p}"` adds no type constraint). When CLI `--param p=123` is bound only to `type: string`, `check --json` and `run --json` emit `"123"` consistently with `call_stack[].params`.

Relative paths in `template:` and `points: { file: ... }` start from the directory of the template that writes them (see [Paths to other files](#paths-to-other-files)). Nested calls enforce a cycle check (`scenario-template-cycle`), maximum depth of 16 (`scenario-template-depth`), and maximum of 10,000 expanded steps (`scenario-template-steps`). Findings and failed steps inside templates include their template `file:line` and `called from:` `call_stack` provenance.

### Comparing the 3 ways to write a scenario

Direct hand-written scenarios, template + named-case scenarios, and GUI-recorded scenarios all share the exact same `vehicle_sil_scenario: 2` format, timing rules, and step grammar (`set`, `ramp`, `wave`, `dither`, `wait_until`, `expect`, `at_ms`, `after_ms`). There is no separate template dialect or GUI dialect.

| Approach | Example | Step grammar | Pre-run condition vs. ECU signal | Typical workflow |
|---|---|---|---|---|
| Direct hand-written | [examples/ecu_main/scenarios/throttle_step.yaml](../examples/ecu_main/scenarios/throttle_step.yaml) | Standard `vehicle_sil_scenario: 2` steps | Literal values or `${name}`; `<participant>.<variable>` signals | Self-contained single-purpose test |
| Template + named cases | [examples/ecu_main/scenarios/throttle_cases.yaml](../examples/ecu_main/scenarios/throttle_cases.yaml), [templates/throttle_check.yaml](../examples/ecu_main/scenarios/templates/throttle_check.yaml), [throttle_template.yaml](../examples/ecu_main/scenarios/throttle_template.yaml) | Identical steps inside `vehicle_sil_scenario_template: 2` + `- template:` calls | `cases.<name>.params` + `${name}` args; `<participant>.<variable>` signals | Shared procedures run across named conditions (`--case`) |
| GUI-recorded | Saved via `GET api/recording` ([gui.md](gui.md#save-your-actions-as-a-scenario)) | Identical `at_ms` / `after_ms` + `set:` steps in `vehicle_sil_scenario: 2` | `<participant>.<variable>` keys; quoted enum strings | Capture manual writes, then add `expect`/`wait_until` or extract templates |

Side-by-side examples of all three forms:

1. **Direct hand-written** (single scenario with literal values):

```yaml
vehicle_sil_scenario: 2
name: throttle step
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

2. **Template + named cases** (shared `templates/throttle_check.yaml` using the exact same `set`, `wait_until`, and `expect` syntax, invoked under UTF-8 `cases:`):

```yaml
vehicle_sil_scenario: 2
name: throttle load cases
cases:
  無負荷: { params: { target_throttle: 0, min_speed: 750, wait_timeout_ms: 300 } }
  定格: { params: { target_throttle: 50, min_speed: 1700, wait_timeout_ms: 500 } }
  上限直前: { params: { target_throttle: 95, min_speed: 2600, wait_timeout_ms: 650 } }
steps:
  - name: "run load check"
    template: templates/throttle_check.yaml
    params:
      throttle: "${target_throttle}"
      min_speed: "${min_speed}"
      timeout_ms: "${wait_timeout_ms}"
```

3. **GUI-recorded** (written by the GUI server with the same `vehicle_sil_scenario: 2` header and `<participant>.<variable>` `set` steps, using `at_ms` for the first step and relative `after_ms` for later steps):

```yaml
vehicle_sil_scenario: 2
name: "recorded from simulation.yaml (run 3)"
end_ms: 1000
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 40.0 }
  - after_ms: 350
    set: { Engine.engine.throttle: 12.5 }
```

- **Visual and semantic distinction**: Pre-run parameters are always written `${name}` (never containing `.`, resolved before execution from `params`, `cases.<name>.params`, `--param`, or template `parameters`), whereas runtime ECU signals are always `<participant>.<variable>` (containing `.`, never wrapped in `${...}`).
- **Compatibility and migration**: Format `1` YAML scenarios and templates are rejected with guidance to inspect them via `python3 -m vehicle_sil_control migrate-check <file>` before bumping to `vehicle_sil_scenario: 2` / `vehicle_sil_scenario_template: 2`. Because GUI-recorded files use relative `after_ms` from step 2 onward (and include a commented `expect`/`wait_until` example in the header), you can insert `expect`/`wait_until` steps between any two steps without triggering `scenario-time`, or move repeated steps into a `vehicle_sil_scenario_template: 2` file and `cases:`, without changing step syntax.
- **Silent-misinterpretation guards**:
  - Passing a `vehicle_sil_scenario_template: 2` file directly to `--scenario` fails with `not-a-scenario` instead of running as an empty or partial scenario.
  - Calling `check` or `run` on a scenario with `cases:` without `--case <name>` fails with exit code `4` (`usage`) listing available cases rather than silently picking a default case (`test` expands all `(variant, scenario, case)` combinations unless filtered by `--case`).
  - Unknown keys (`unknown-key`), unquoted numeric/boolean values for `type: string` template parameters (`scenario-param`), undeclared parameter names inside lexically isolated templates (`scenario-param`), and unused `--param` names (exit code `4`) are rejected before execution.
- **Provenance diagnostics**: Step `name:`, template `file:line`, and `called from:` `call_stack` frames are preserved across `check`, `run`, `run --json`, `test` (`file:line` in `failure_reason()` and `--case` in `run_alone()`), `--timeline`, and the GUI **Scenario** card.

### Skipping steps that use an absent variable

Steps that use the following variables are skipped in the run. When every variable referenced by the step is absent, the check reports the note `scenario-step-skipped`. When a step mixes present and absent variables (including a present `ramp`/`wave` whose beside-`expect` uses an absent variable, or a condition comparing a present variable with an absent variable on either side), the check reports the warning `scenario-mixed-absent` (so `--strict` rejects it before execution). Type-independent syntax errors in conditions (such as unknown keys or invalid `tolerance`/`availability` values), `set` values (non-scalar, `null`, empty string, or integer overflow), `dither` steps, and `inputs` `dither` declarations (such as unknown keys, invalid shapes, or invalid waveform parameters), as well as unknown or invalid right-hand `{ variable: ... }` references under an absent left-hand variable and errors on present variables in the same step, are still reported as errors and never masked. (For an absent variable, `ramp` and `wave` still read only their duration fields.)

| Variable | Handling |
|---|---|
| A variable marked `absent: true` in the variable map of the configuration file (declared as missing from that executable) | Steps that use it are skipped. |
| A variable of a participant that the selected variant disables (`enabled: false` in the variant) | Steps that use it are skipped as well. That participant is not checked, so the variable name is not verified. |
| A variable of a participant disabled for another reason (`enabled: false` in the common part, `--disable`) | A check error (`scenario-variable`). |
| A variable of a participant that the variant disables and `--enable` enables again | Checked like the variables of any other participant. |
| A variable that has neither a mapping nor `absent` and is missing from the executable | A check error (`scenario-variable`). It is never skipped silently. |

For a participant that the variant disables, the reason reads `participant 'Door' is not in the variant medium (enabled: false in that variant)`.

Only the steps that use such a variable are skipped.

| Case | What is skipped |
|---|---|
| One step uses both present and absent variables | The whole step (including when an absent variable is on the right-hand side via `{ variable: ... }`). The present variables are not written either. |
| Only the `expect` beside `ramp` or `wave` uses an absent variable | Only that `expect` (see [When the `expect` variable is absent](#when-the-expect-variable-is-absent)). A runtime disconnection or runtime schema/enum mismatch on a present variable is never skipped and fails the step immediately. |
| A later step relies on a skipped `set` | The later step is not skipped; it runs. |

For a step that does not hold on some variants, either make it use an absent variable, or split the scenario and add `only`.

A skipped step still uses up the duration that its contents give, and `after_ms` of the next step counts from its end. This keeps the times of later steps the same on variants that skip the step and on variants that do not.

| Skipped step | Duration it uses up |
|---|---|
| `set`, `expect` without a duration | 0 |
| `ramp` | The longest `over_ms`. For an absent variable, `ramp` still reads `over_ms`, but not `to` and `from`. |
| `wave` | The duration of the longest waveform. For an absent variable, `wave` still reads `for_ms`, `width_ms`, the time of the last point, `bounces` and `interval_ms`, and nothing else. |
| `expect` with `hold_for_ms` | That duration |
| Wait steps (`wait_until`, `expect` with `within_ms`) | 0 (the step counts as ended at its time) |

Wait steps are the exception: their end is not known until the run, so they count as 0. A later step with `after_ms` then starts earlier than on variants that do not skip the wait step. If a step needs the time after the wait, either make it use the same variable as the wait step, so that both are skipped together, or split the scenario and add `only`.

| Topic | Rule |
|---|---|
| Reading the file | Does not depend on the variant. The error that `at_ms` is before the end of the previous step is reported the same way on variants that skip steps. |
| `at_ms` after a skipped wait step | Not allowed, the same as without skipping. |
| Duration of the last skipped step | Does not extend the run. The scenario ends when the results of all steps that are not skipped are decided. |
| Result of the step | `status` is `skipped` (also `skipped` in the human-readable output), with a reason. |
| Result of the scenario | Stays `passed` if all other steps pass, and the number of skipped steps is shown (`passed, 3 of 4 steps passed, 1 skipped` in the human-readable output, `skipped_steps` in JSON). |

If every checking step (`expect`, `wait_until`, and `expect` beside `ramp` and `wave`) is skipped, the scenario passes without checking anything. The check then reports 1 warning, `scenario-nothing-checked`. The warning lists the lines of the checking steps and what to do next: add `only` if the scenario is not meant for that variant, or add a variable map if it is. By default the run passes. With `--strict`, the check fails and nothing starts. A scenario that has no checking steps in the first place (only `set`, `ramp` and `wave`) does not get this warning.

### Limiting a scenario to variants (`only`)

A scenario with `only: [small, medium]` is meant for those variants.

| Case | Result |
|---|---|
| Passed to `check --scenario` or `run --scenario` with another variant (`--variant large`) | Error `scenario-variant`. Nothing starts. |
| `vehicle_sil_launch test`, which runs every variant | Marks that run `skipped` without running it (see "Running several scenarios (`vehicle_sil_launch test`)" in [simulation-run.md](simulation-run.md#running-several-scenarios-vehicle_sil_launch-test)). |
| `only` has a name that is not in `variants` of the configuration file | Error. |
| A scenario with `only` is passed with a configuration file that has no variants | Error. |

When the variant does not match, the contents of the steps are not checked, because they may not fit that variant.

## Results

The result of the scenario (`status` in JSON) is decided as follows:

| What happened | Scenario | Run |
|---|---|---|
| All steps passed (and `end_ms`, if set, was reached) | `passed` | By default (`after_scenario: "stop"`), the launcher stops the simulation at that controller step, and the run passes (exit code 0 if there are no other errors). With `after_scenario: "pause"` in a run request, the launcher pauses at that controller step for manual handover instead of stopping (see "Runs with a scenario (`--scenario`)" in [simulation-run.md](simulation-run.md#runs-with-a-scenario---scenario)). |
| One step failed | `failed` | The launcher stops the simulation, and the run fails (exit code 1). |
| An ECU whose values the scenario reads sends them less often than its step (`samples: every_step`) | `failed` | The scenario is not begun: every step stays `not_run`, the launcher stops the simulation before its first step, and the run fails (exit code 1) with the finding `scenario-not-observed`. |
| The requested `stop_at_ms` was reached first | `incomplete` | The run is `incomplete` (exit code 5): the scenario has no verdict. |
| The `stop` command, or `Stop` of the Control API, before a verdict | `incomplete` | The run is `incomplete` (exit code 5) if nothing else is wrong. |
| Ctrl+C or another interrupt, a participant failure, `--timeout-ms` | `incomplete` | These take precedence over the scenario. The rules of [simulation-run.md](simulation-run.md) apply unchanged (130 for an interrupt, 1 for a failure). |

- The launcher stops the run when all steps pass, so the run does not need a stop time.
- During a run, a manual stop preserves a failure already decided by the scenario engine, including its location during post-failure recording. It leaves completed scenarios unchanged. When the engine observes the stop while waiting for a write, it leaves the scenario incomplete even if a rejection has reached the hub. The operation keeps its own result. No further writes are issued after the stop is observed, and writes already handed to the hub are not rolled back.
- When `stop_at_ms` is reached first, results are decided as far as possible. Increase the requested stop time or leave it out.
- With `incomplete`, the finding `scenario-incomplete` shows how far the scenario got. It is a note when a stop or an interrupt cut the scenario short, and an error otherwise.
- If a write to an ECU that crashed fails first, the result of the run is still a participant failure, and the scenario is `incomplete`.

### When a step fails

When one step fails, the scenario ends there. Steps that had started become `unfinished`, and the steps after them `not_run`. Before sending the next controller step’s writes, the launcher waits for the relevant control agents’ due write results and samples needed to judge the current step. For example, a failed variable check at 10 ms prevents a write at 11 ms on a 1 ms controller grid.

A CAN or J1939 mismatch can become known later than its recorded message time. Background inputs already sent to the ECUs may still take effect. Once the mismatch is confirmed, the launcher sends no new background inputs or explicit sets.

The failure reported is the first one the launcher learned of, which is not always the first in virtual time. Before sending a command, the launcher validates every item in that command (after `stop_at_ms` filtering) against declared bounds, enum membership, and integer waveform/`dither` `int32_t` limits. If any item violates them, that command is **not sent** (and none of its items is recorded as sent), and the scenario fails with `scenario-write`; separate commands already sent or applied earlier may remain (there is no whole-scenario atomicity or rollback). A write that passes pre-send validation and is rejected at once by the ECU's Agent (physical type limit or setter error, for example) is detected when the launcher sends the writes for one time step ahead. Such a write can be reported before a condition that fails on a sample of an earlier time, and changing the time step can swap the two. The launcher sends the writes of a time step without waiting for each, and then looks at the ECUs' answers in the order sent: the first rejected one fails its step, and a step whose first write was sent after it stays `not_run`. A write the launcher itself cannot send (no control link, an unknown variable, no room) is known at once, and no write after it is sent.

If a write that a `dither` makes while no motion runs (a write that belongs to no step) fails pre-send validation or is refused, **the first step whose result is not yet decided** fails (`scenario-write`); if all steps have already passed while holding up to `end_ms`, the scenario itself fails with `scenario-write` and the decided steps stay `passed` (or `skipped`). The launcher sends no more writes once the scenario ends. To avoid out-of-range values, check the `scenario-dither-range` warning and adjust the amplitude.

### The `at` of a step

The `at` of each step (`at_ms` in JSON) is the virtual time at which the step's result was decided.

| Step | `at` |
|---|---|
| `set`, and a `dither` that wrote | The ECU step that applied the value |
| A `dither` that wrote nothing | T |
| `ramp`, `wave` | The end |
| `expect` at one point | T |
| `wait_until`, `within_ms` | The time of the sample on which the condition held |
| `expect_can` | `observable_at` of the deciding CAN/J1939 message (on pass, or on `match: first` immediate failure); the deadline `T + within_ms` when `within_ms` expires |
| `hold_for_ms` | The end (on failure, the time of the sample on which the condition did not hold) |
| `ramp` and `wave` with an `expect` beside them, when the condition did not hold | The time of the sample on which the condition did not hold |
| Timeout | The time of the timeout |

### A failing example

A failure finding shows the scenario file and line, the step, the time and the value at that time (when a variable-to-variable comparison fails, both variables' values and sample times are shown, such as `... but it was 1650 (its sample of 340 ms) while Engine.engine.speed was 1800 (its sample of 340 ms)`). The example below checks that the engine speed reaches 1700 rpm within 200 ms of setting the throttle, but the speed reaches it only at 330 ms (the `wait_until` of the example above).

<!-- throttle_response.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle response
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario throttle_response.yaml (throttle response): 3 steps

run: the simulation ran until the scenario was over (205 ms) and ended

scenario throttle_response.yaml (throttle response): FAILED, 1 of 3 steps passed

line  step                                                             result   at
4     set Engine.engine.throttle = 50                                  ok       0 ms
6     expect Engine.engine.speed ge 1700 (within 200 ms)               FAILED   200 ms
8     expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)  not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 205 ms)

network    participant  sent  received
J1939_CAN  Engine          3         0
J1939_CAN  Dashboard       0         3

error: throttle_response.yaml:6: expect Engine.engine.speed ge 1700 (within 200 ms): not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

The exit code is 1. The steps after the failed step do not run (`not run`). A `wait_until` timeout looks like this:

```text
error: s.yaml:4: wait_until Body.ticks ge 10; Body.level eq 6 (timeout 100 ms): timed out at 100 ms (100 ms after 0 ms): Body.level eq 6, but it was 5 (its sample of 100 ms) [scenario-timeout]
```

### Run finding codes

All of them are errors.

| `code` | Meaning |
|---|---|
| `scenario-failed` | An `expect` (including one beside `ramp` or `wave`) or `expect_can` did not hold, or the participant of a variable it reads is not connected in this run. |
| `scenario-timeout` | A `wait_until` did not hold within `timeout_ms`. |
| `scenario-write` | A write of `set`, `ramp`, `wave`, or `dither` was stopped before sending (a derived waveform or combined `dither` value was out of range or `int32_t`, a direct `set` outside `int32_t` had an active `dither`, an inherited base was out of `int32_t` or had the wrong type, an enum value was not a declared item, or a standalone `dither` grid write failed after all steps passed before `end_ms`), there was no start value for a `ramp` or no center value for a `wave`, or the ECU/Agent did not apply a sent write. |
| `scenario-peer` | A `start` or `stop` lifecycle step failed validation or execution (invalid/unsupported target, disabled ECU, incompatible run mode such as `--after-scenario pause`, stopped-ECU access, duplicate stop, already-running start, J1939 NAME conflict, stopping the last live virtual ECU, or abnormal stop/start failure). Excluded from `--record-after-fail-ms`. |
| `scenario-incomplete` | The simulation ended for another reason before the scenario was over. |
| `scenario-missing-sample` | Under `samples: every_step`, one or more expected per-step samples of a watched participant were missing or skipped (step-grid gap, stale sample at a check time, or sample sequence jump). The scenario ends as `incomplete` (`unfinished` step) rather than `passed` or `failed`. |
| `scenario-first-step-unobserved` | Under `samples: every_step`, a watched participant had no observed first step time (`sequence == 1`), so full-cycle sample coverage could not be verified without falling back to `0 ms`. The scenario ends as `incomplete` (`unfinished` step). |
| `scenario-not-observed` | The scenario was not begun: an ECU whose values it reads sends them less often than its step, so a condition would not see what a variable does between 2 samples. No condition was judged; this is not a condition that was false (`scenario-failed`). The message names the participant, its `sample_period` and its step. Build the executable again with this vehicle-sil, or write `samples: as_sent` (see [How often the ECUs send their values](#how-often-the-ecus-send-their-values-samples)). |

## Check (`check --scenario`, start of `run --scenario`)

The whole scenario is checked before the run. `vehicle_sil_launch check <config> --scenario <scenario>` only checks. If there are errors, `run` starts nothing. Findings carry the file name and line of the scenario, and appear together with the findings for the configuration file (`file` of the finding in JSON).

An example with errors: it misspells a variable name, writes to an output, sets a value out of range, has `at_ms` after a wait step, and gives `near` no `tolerance`.

<!-- throttle_mistakes.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle mistakes
steps:
  - at_ms: 0
    set: { Engine.engine.throttel: 50 }
  - set: { Engine.engine.speed: 1000 }
  - set: { Engine.engine.throttle: 150 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - at_ms: 600
    expect: { Engine.engine.speed: { near: 1800 } }
```

<!-- vehicle_sil_launch check simulation.yaml --scenario throttle_mistakes.yaml -->
```text
simulation.yaml: 2 participants, 1 network

participant  step   networks
Engine       10 ms  J1939_CAN (j1939 0x00)
Dashboard    5 ms   J1939_CAN (j1939 0x28)

network    kind  participants
J1939_CAN  can   Engine, Dashboard

scenario throttle_mistakes.yaml (throttle mistakes): 5 steps

error: throttle_mistakes.yaml:5: 'Engine.engine.throttel': participant 'Engine' has no variable 'engine.throttel': did you mean 'Engine.engine.throttle'? (vehicle_sil_launch check --json lists the variables) [scenario-variable]
error: throttle_mistakes.yaml:6: Engine.engine.speed is an output of its ECU: it can be read (expect, wait_until), not written; write one of the ECU's inputs instead [scenario-not-writable]
error: throttle_mistakes.yaml:7:36: the value of Engine.engine.throttle (real) is 150, outside its range (from 0 to 100 %) [scenario-value]
error: throttle_mistakes.yaml:10:12: at_ms after a step that waits (line 8): when that step ends is not known before the run; give this step after_ms (from the end of the step before it) instead [scenario-time]
error: throttle_mistakes.yaml:11: Engine.engine.speed: near needs tolerance (how far from the value it may be): add tolerance: <number> [value]

failed: 5 errors, 0 warnings, 0 notes
```

The check lists every error; it does not stop at the first one. The exit code is 1. It is also 1 when the scenario file is missing (`file`), unlike a missing configuration file, which gives 3.

| `code` | Severity | Meaning |
|---|---|---|
| `file`, `encoding`, `syntax`, `not-a-scenario`, `not-a-template`, `format-version`, `unsupported-yaml` | Error | The file cannot be read, is not a scenario or template, has another format version, or contains an anchor or a second document. |
| `unknown-key`, `duplicate-key`, `missing-key`, `value` | Error | An error in the shape of keys and values (2 actions in one step, `wait_until` without `timeout_ms`, `near` without `tolerance`, and so on). |
| `scenario-variable` | Error | A variable is not of the form `<participant>.<variable name>`, the participant or the variable does not exist, or the participant cannot be used (it is disabled, has `describe: false`, runs in real time, does not expose variables, or exposes them in another version or transport of the control messages than this `vehicle_sil_launch` speaks, as an ECU built with an older vehicle-sil). |
| `scenario-not-writable` | Error | The step writes to an output, or writes a Parameter other than with a `set` at time 0. |
| `scenario-value` | Error | A value does not fit the type, the range or the enum items. A `ramp` or a magnitude comparison is used on a non-numeric variable. The waveform of a `wave` does not fit the variable's type, an explicit `integer` waveform level or amplitude is outside `int32_t`, a `ramp`/`wave` needing a base follows an out-of-`int32_t` `integer` `set` (with no reset in between), or `around` ± `amplitude` is out of range on a `real` variable. A `dither` is written on a bool or enum variable. |
| `scenario-param` | Error | `${name}` has no value, a template call parameter violates its `type` / `values` / required contract, or `${...}` is in a key, variable name, `template` path, or disallowed partial value. (A `--param` with a name that is not in the scenario is the usage error `usage`.) |
| `scenario-template-file`, `scenario-template-cycle`, `scenario-template-depth`, `scenario-template-steps` | Error | A template file cannot be read or escapes the scenario directory (`scenario-template-file`), forms a cycle (`scenario-template-cycle`), exceeds `template`/`repeat` nesting depth 16 (`scenario-template-depth`), or exceeds 10,000 expanded `template`/`repeat` steps (`scenario-template-steps`). |
| `scenario-variant` | Error | The scenario's `only` (or its intersection with `cases.<name>.only`) does not include the selected variant, a `cases.<name>.only` intersection is empty, or a name in `only` is not a variant of the configuration file. |
| `scenario-time` | Error | `at_ms` is before the end of the previous step, `at_ms` comes after a wait step, `at_ms` is used inside `repeat` or `parallel`, `end_ms` is earlier than the earliest possible end of the steps, the durations of the steps add up to more than the time limit (1000000000000 ms), or `after_steps` has mixed target periods, an unknown target period, a sub-millisecond product `n × P` that is not an exact whole number of milliseconds, or a multiplication overflow (`n × P > 1000000000000 ms`). |
| `scenario-parallel-conflict` | Error | Two writes to the same real ECU input in different branches of a `parallel` step reflect onto the same ECU step (at check time under 0-origin, or at runtime under a participant's observed actual first step), or cannot be proven disjoint across possible start phases after a wait step. |
| `scenario-parallel-unverified` | Note | In standalone scenario check (`check --scenario-only` without `simulation.yaml`), `parallel` cross-branch reflection conflicts, ECU periods, and real I/O mappings cannot be verified. Does not fail `--strict` and does not authorize execution; run `check <config> --scenario <file>` to verify. |
| `scenario-after-steps-unverified` | Note | In standalone scenario check (`check --scenario-only` without `simulation.yaml`), `after_steps` cannot be converted because target ECU step periods are unknown without a configuration. Does not fail `--strict`; run `check <config> --scenario <file>` to verify periods and timing. |
| `scenario-wave-undersampled`, `scenario-wave-duty` | Warning | A `wave` or `dither` is finer than the step of the target ECU (see [Waveforms finer than the ECU step](#waveforms-finer-than-the-ecu-step)). A `dither` with an amplitude below 0.5 on an integer input also gives `scenario-wave-undersampled` (see below). |
| `scenario-wave-coarse`, `scenario-wave-not-checked` | Note | See the same section. |
| `scenario-dither-range` | Warning | A `dither` may take an input out of its range (an estimate from the text; see below). |
| `scenario-dither-unused` | Warning | An input with a `dither` declared in `inputs` gets no value from any step that runs (no `set`, `ramp` or `wave`; skipped steps do not count), so the dither is never written. |
| `scenario-input-skipped` | Note | An input declared in `inputs` is a variable with `absent: true` or a variable of a participant that the variant disables, so the declaration is not used. |
| `scenario-points-file` | Error | The CSV file of `points` (see [Reading points from a CSV file](#reading-points-from-a-csv-file)) is not under the scenario's directory, does not exist, cannot be read, is empty or is not UTF-8, a row has a different number of cells than there are columns, or there are too many rows. The `value` or `time` column does not exist or its name appears twice. |
| `scenario-availability-unsupported` | Error | A condition checks `availability` on a built-in variable (`ecu.connected`, `ecu.bus.<net>.*`), a Wire v2 revision 0 participant, or a variable whose `--describe` output (with feature `describe-availability`) does not set `reports_availability: true`. |
| `scenario-availability-unverified` | Note | A condition checks `availability` on a non-built-in variable of an older ECU executable whose `--describe` does not include `describe-availability` (Wire v2 revision 1+); support is verified at runtime from `Hello` (and fails immediately with `not_reported` if unsupported). Does not fail `--strict`. |
| `scenario-samples-unsupported` | Warning | The scenario reads variables (values or availability) of a participant whose executable does not say that it accepts `--sample-every-step` (no `sample-every-step` in the `features` of its `--describe`), so the run cannot ask it for a sample of every step. Not given for a participant without a description. See [How often the ECUs send their values](#how-often-the-ecus-send-their-values-samples). |
| `scenario-samples-as-sent` | Note | The scenario has `samples: as_sent` and reads variables (values or availability): it judges with the samples as each ECU sends them. |
| `scenario-nothing-checked` | Warning | Every checking step (`expect`, `expect_can`, `wait_until`, and `expect` beside `ramp` and `wave`) is skipped, so the scenario checks nothing. |
| `scenario-same-time-order` | Warning | An `expect` or `wait_until` appears earlier in the file than a value-changing write (`set`, `ramp`, `wave`, `dither`) to the same variable at the same virtual time. The write is applied first, so the condition sees the written value, not the value before it (see [`expect` at the same time as `set`](#expect-at-the-same-time-as-set)). |
| `scenario-mixed-absent` | Warning | The step mixes present and absent variables (`absent: true` or a variant-disabled participant), so the whole step is skipped (or, when only the `expect` beside a present `ramp`/`wave` uses an absent variable, the motion runs and its `expect` is not checked). Fails under `--strict` before execution. |
| `scenario-step-skipped` | Note | Every variable referenced by the step is absent (`absent: true` or a variant-disabled participant), so the step is skipped in the run. |
| `scenario-can-network` | Error | `codecs[].network` or `expect_can.network` names a non-CAN network (`lin` or `ethernet`) or a network not declared in `simulation.yaml`. |
| `scenario-codec-file` | Error | A codec file referenced by `networks[].codecs` or scenario `codecs:` cannot be read, has an invalid path, or (in scenario `codecs:`) escapes the scenario root directory. |
| `scenario-codec` | Error | A codec file has an unsupported extension (expected `.json`, `.yaml`, `.yml`, or `.dbc`), fails parsing, or fails codec document validation. |
| `scenario-codec-conflict` | Error | Two codec files registered on the same CAN network define conflicting messages. |
| `scenario-can-message` | Error | `expect_can.j1939.message` or `expect_can.raw.message` is not registered on that network, or is defined ambiguously across multiple codec files. |
| `scenario-can-target` | Error | Invalid or contradictory `expect_can` target selector: a PDU1 PGN with a non-zero low byte, `da` on a PDU2 PGN, `raw.id > 0x7FF` with `extended: false`, a codec message kind mismatch (`j1939` vs. `raw`), or `pgn`/`sa`/`da`/`id`/`extended` contradicting the named codec message. |
| `scenario-can-expect` | Error | `expect_can.expect` is written without naming a codec message (`j1939.message` or `raw.message`). |
| `scenario-can-signal` | Error | A signal name in `expect_can.expect` does not exist in the named codec message. |
| `scenario-can-value` | Error | Invalid signal expectation in `expect_can.expect`: ordering/`near` on a pure enum signal, unknown enumerator or `special` name, non-numeric operand or negative `tolerance`, invalid `state`, or combining mutually exclusive `state`, `special`, and comparison operators. |

How the check judges a `dither`:

- `scenario-dither-range` is **a warning-only estimate from the text**, at most one per dither (promoted to failure under `--strict`). It looks at the values that steps place on the input while that dither is on (as written: the value of `set`, `from` and `to` of `ramp`, `around` ± `amplitude` of `wave`, and so on), and at the value at which the input stays when a `dither` step is placed. Which dither is on is followed in the order of the steps: a value after the dither was removed or before it was changed is not paired with it, and skipped steps do not count. For `integer` variables, if any base (or base ± amplitude) may leave `int32_t`, that single warning reports the integer waveform range instead of also emitting a separate declared-range warning; otherwise, the check adds the amplitude to each value and subtracts it, rounds integers as the run does, and warns if the result is out of the declared range. A `noise` with `gaussian` is estimated at 3 times its amplitude (the standard deviation), and the message says "about".
- Times, phases, and motion end values are not simulated, so **a warning can remain where the run does not fail**: when the peaks of the dither and of the `wave` under it do not come at the same time, or when a `gaussian` value does not reach 3 times the amplitude. The run then passes, but with `--strict` the check fails. No key silences this warning. Lower the amplitude, move the value away from the end of the range, or remove the dither with `dither: { <variable>: none }` before that value.
- Conversely, the check does not look at values that are not known until the run, such as those of a `wave` without `around`, so a run can fail before sending (`scenario-write`) without a prior warning.
- A `dither` with an amplitude below 0.5 on an integer input gives `scenario-wave-undersampled`, because rounding returns the original integer value. If the value under the dither is at the end of the range, so that an amplitude of 0.5 would leave the range, the message does not suggest 0.5 or more; it says to move the value away from the end.

## Output

With `--timeline <file>`, `run --scenario` also writes the values that the scenario wrote and saw to a JSON file, in virtual-time order: the interval each step watched, the values at a failure, and the value series (see "Recording a run on a timeline (`--timeline`)" in [timeline.md](timeline.md)).

### Values that carry the result

A reader of the JSON or of a timeline file decides pass or fail from these values. New values can be added to them, so read an unknown value on the safe side.

| Where | Values |
|---|---|
| `run --json`: `result` and `end` | The whole run. It passed if `ok` is true (`ok` is true only when the exit code is 0; see [How a run ended (`end`, `ok`, `message`)](simulation-run.md#how-a-run-ended-end-ok-message)). `result` and `end` already have values that are neither a pass nor an error (`stopped`, `incomplete`, `interrupted`) |
| `scenario.status` of `run --json` | `passed`, `failed`, `incomplete`, `not_run` |
| `status` of a step (`run --json`, `scenario_step` of `serve [--once]`, the timeline file) | `passed`, `failed`, `unfinished`, `not_run`, `skipped` |
| `test --json`: `result`, `runs[].result` | The whole `test` and each run |
| `check --json`: `result`, `participants[].status`, `severity` of a finding | See [simulation-check.md](simulation-check.md#json---json) |

How to read them:

- For the result of a whole run (`result` and `end` of `run --json`), decide by `ok`, or by the exit code if there is no `ok`. An unknown `result` or `end` is then no problem, because `ok` stays right.
- For the values that have no `ok`, do not count an unknown value as a pass. Treat an unknown `severity` as an error, as the check does.
- A new value that counts as a pass, or that is neither a pass nor a failure (like `skipped` of `test`), is added only with a new format version, except to `result` and `end`, where `ok` stays right.
- Values that only describe (the `kind` of a step, the `op` of a condition, the `mode` of `watch`, the `source` of a series, the `kind` of a line) are shown by name and `text` when unknown, and not drawn.

### Human-readable output

| Part | Content |
|---|---|
| Check | The line `scenario <file> (<name>): <n> steps` (adding `, case <case>` when a case is selected). |
| Check (with parameters) | The line `parameters: <name> = <value> (<source>), ...`. |
| Run | One result line and the table of steps (line, optional `name` column when any step has one, step, result, and the virtual time at which the result was decided; `where` as `<file>:<line>` instead of `line` when any step comes from another file). |
| Run (for each skipped step) | `line <line> skipped: <reason>`. |
| Run (for each step whose `expect` beside it was skipped) | `line <line> expect not checked: <reason>`. |
| Run (for each decided `expect_can` step) | `line <line> can evidence: <network> <kind> ...` (summarizing header, timestamps, `seq`/`first_seq` when `--record-can` is active, `matched`, and per-signal results). |
| During the run (stderr) | One line each time the result of a step is decided. |

- If steps are skipped, the check line gets ` (<n> skipped)`. If `expect`s beside steps are not checked, it gets ` (<n> expect not checked)`. When both apply, they are joined with `, `.
- If `expect`s beside steps are not checked, the result line ends with `, <n> expect not checked`.
- A skipped step has `-` as its time in the table, and its line during the run has no ` at <time> ms`.

In a scenario with a `dither` (it has `inputs`, or a `dither` step that runs), the check part is followed by a list of what is placed on the inputs. The output for people of other scenarios does not change, and the list also appears in the check part at the start of `run`. The list has only the inputs on which a `dither` is placed or removed: it is there to show what comes under each dither, so the writes of other inputs are left out. It has one row per item, in the order of the `inputs` declarations and then the steps. `from` and `to` are the times of the text: `?` after a wait step, and `-` as the `to` of a `dither` without an end. The `from` of a declared dither is `first write`: it is applied from the first write to that input, so the text does not give its time. This is the list for [examples/ecu_main/scenarios/throttle_dither.yaml](../examples/ecu_main/scenarios/throttle_dither.yaml):

<!-- vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_dither.yaml: the lines -->
```text
input                   from         to    what                                                line
Engine.engine.throttle  first write  -     dither triangle amplitude 2 period 80 ms            10
Engine.engine.throttle  0 ms         0 ms  set = 50                                            14
Engine.engine.throttle  ?            ?     ramp to 80 over 300 ms (after the wait of line 16)  21
Engine.engine.throttle  ?            -     dither none (after the wait of line 16)             26
```

### `check --json` and the `check` of `run --json`

`scenario` is present only with `--scenario`.

| `scenario` key | Present | Meaning |
|---|---|---|
| `file`, `name` | Always | The scenario's file and name |
| `case` | Only if `cases` is defined | The selected case name (`--case` or request `case`), or `null` when unselected or unknown (omitted for scenarios without `cases`) |
| `cases` | Only if defined | Per-case summary objects in file order (`{ name, only }`, where `only` is the effective variant array or `null`) |
| `steps` | Always | The number of steps |
| `only` | Only if set | An array of variant names |
| `params` | Only if any | For each resolved parameter that the scenario declares or uses: `name`, `value`, `from` (type metadata lives in `param_meta`) |
| `param_meta` | Only if any | Template-derived parameter metadata (`{ name, type, values?, description? }`) for both resolved and missing parameters |
| `missing_params` | Only if any | Required parameter names that currently have no value (undefined root `${name}` references or omitted required template parameters) |
| `skipped_steps` | Only if any | The number of steps to be skipped |
| `unchecked_expects` | Only if any | The number of `expect`s beside steps that will not be checked |
| `inputs`, `lines` | Always (empty arrays in a scenario without a `dither`; `null` if the scenario could not be read) | See the next table |
| `end_ms` | Always | The scenario's `end_ms` (`null` if omitted) |

`value` in `params` is the effective value (`true` or `false`, a number or a string). `from` is one of `scenario`, `configuration`, `variant`, `case`, `command_line` and `request_file` (`params` of the file of `--request`).

Keys about the `dither`s:

| Key | Meaning |
|---|---|
| `inputs[]` | For each input declared in `inputs`: `variable`, `line` (the line of that input) and `dither` (`shape` and `text`, written as the same keys of `lines[]` below). Declarations that the variant does not use are left out. |
| `lines[]` | The list of what the text places on the inputs (the same rows as the human-readable list: only inputs on which a `dither` is placed or removed). Keys with the same names as in `lines[]` of the `--timeline` file have the same meaning and are written the same way (see "Input lines" in [timeline.md](timeline.md#input-lines-lines), which records what happened in the run): `variable`, `kind` (`dither`, `set`, `ramp`, `wave`), `line`, `step` (the step's `index`; null for an `inputs` declaration), `from_ms`, `to_ms`, `shape` (null for `set` and `none`) and `text` (with the variable). There is no `base` or `base_source`, because they are not known until the run. The keys that only the check has are `time_source` and `after_line`. |
| `lines[].time_source` | Where `from_ms` and `to_ms` come from, and whether the text gives them. `text`: the times of the text (`to_ms` is null only for a `dither` without an end, as in the timeline). `after_wait`: after a wait step, so not known before the run (both are null, and `after_line` is the line of that wait step). `first_write`: a dither declared in `inputs`, applied from the first write to that input (`from_ms` is null). |

### The `scenario` of `run --json`

`scenario` is at the top level (only with `--scenario`). With `--allow-scenarios`, dynamic scenario results appear instead in top-level `scenarios[]` (array of `{ "scenario_id", "scenario" }`, where each `scenario` matches this shape with `"start_ms"` right after `"status"` and `"file": "<inline>"` for inline `yaml`).

| Key | Meaning |
|---|---|
| `file`, `name` | The scenario file (as given in the argument) and the name (null if it has none). |
| `status` | One of `passed`, `failed`, `incomplete` (ended early for another reason) and `not_run` (the simulation did not start). |
| `over_at_ms` | The controller step at which the scenario ended (for `passed` and `failed`; null otherwise). |
| `skipped_steps` | The number of skipped steps. The key is present only if there is at least 1. |
| `unchecked_expects` | The number of `expect`s beside `ramp` and `wave` that were not checked. The key is present only if there is at least 1. |
| `end_ms` | The scenario's top-level `end_ms` in virtual milliseconds (`null` if omitted). |
| `parallel_groups[]` | Present only when the scenario contains `parallel` steps: one summary object per parent group (`group`, optional `name` / `file` / `call_stack`, `line`, `origin_ms`, `join_ms`, `status`). |
| `steps[]` | The result of each step (next table). |
| `case` | Present after `steps` only when a named case ran. |
| `params[]` | Present after `steps` only when the scenario declares or uses parameters (`name`, `value`, `from`). |

Static `inputs[]` and `lines[]` are in `check.scenario` (not duplicated here), and the `--timeline` path is at the top level (`timeline`, `null` without `--timeline`). A step counted in `unchecked_expects` did run, so it is not counted in `skipped_steps`.

| `steps[]` key | Meaning |
|---|---|
| `index` | The number of the step, from 1. |
| `file` | Present only when the step is defined in another file (for example, a template): that file's path. |
| `line` | The line in the scenario (or source) file. |
| `kind` | One of `set`, `ramp`, `wave`, `dither`, `expect`, `expect_can` and `wait_until`. |
| `name` | Present only when the step has a `name:`. |
| `text` | The text of the step. |
| `status` | The result of the step (next table). |
| `start_ms` | The time of the step. |
| `at_ms` | The time at which the result was decided. |
| `end_ms` | The end time. |
| `code`, `message` | Present when the step failed or was skipped (null otherwise). |
| `expect_skipped` | Present only on a `ramp` or `wave` that ran with the `expect` beside it skipped: the reason it was skipped. |
| `can_evidence` | Present only on a decided `expect_can` step (`passed` or `failed`): structured CAN/J1939 observation and decoded signal evidence (same object as `steps[].can_evidence` in [timeline.md](timeline.md#can-and-j1939-assertion-evidence-stepscan_evidence)). |
| `call_stack` | Present only for steps expanded from templates: list of caller frames (`file`, `line`, `name`, `params`) from outermost to immediate caller. |
| `parallel` | Present only on leaves of a `parallel` step (omitted for sequential scenarios): `{ "group", "branch", "leaf" }` (1-based coordinates in source order). |
| `issued` | Present only when the scenario contains `parallel` steps (omitted for sequential scenarios): `true` if at least one Hub write request was issued for the step (including immediate Busy/refusal; does not guarantee delivery, full issuance of split writes, or application), `false` otherwise. Missing `issued` in legacy results must not be interpreted as `false`. |
| `failure` | Present only on a `failed` step in `run --json` (omitted on other statuses, not emitted in `scenario_step` events, and separate from `steps[].failed` in a `--timeline` file): self-contained structured failure detail `{ "at_ms", "code", "conditions", "writes" }`, populated even without `--timeline`. Each entry of `conditions[]` holds `variable`, `expected[]` (`{ "op", "value", "tolerance" }`, with `"value": null` and `"variable"` for variable-to-variable comparisons; empty `[]` for a pure availability condition), `actual`, `sample_ms`, optional `compared[]` (`{ "variable", "value", "sample_ms" }`), and—when the condition specifies `availability`—five additive availability fields (`expected_availability`, `actual_availability`, `availability_ms`, `availability_since_ms`, `availability_reason`; omitted when the condition has no `availability`). Each entry of `writes[]` holds `variable`, `at_ms`, `value`, `applied` (`true`, `false`, or `null`), and `reason` (string or `null`); in scenarios with `parallel` steps, it also includes `expected_apply_ms` and `actual_apply_ms` (preserving known apply facts even on timing mismatch). On a failed `expect_can` step, `conditions` and `writes` are empty; inspect `can_evidence` and `message` for the CAN/J1939 details. |

| Step `status` | Meaning |
|---|---|
| `passed` | The step passed. |
| `failed` | The step failed. |
| `unfinished` | The step had started, but the scenario ended before its result was decided. |
| `not_run` | The step did not start. |
| `skipped` | The step was skipped (see [Skipping steps that use an absent variable](#skipping-steps-that-use-an-absent-variable)). |

The keys of a skipped step:

| Key | Value in a skipped step |
|---|---|
| `code` | `scenario-skipped` |
| `message` | The reason |
| `at_ms` | null (the result was decided before the run, not at a point in virtual time) |
| `start_ms`, `end_ms` | The time and end the step would have had without skipping (`start_ms` plus the duration its contents give) |

`start_ms` and `end_ms` of a skipped step do not mean that the simulation got that far.

- Times are numbers of milliseconds. They can have a fraction when an ECU step is finer than 1 ms. An unknown time is null.
- In a run that the launcher stopped because the scenario was over, `simulation` is `ended`.

Here is the `scenario` that `run --json` gives for the failing example of [Results](#results) above (`throttle_response.yaml`). For the other keys, see "JSON (`run --json`)" in [simulation-run.md](simulation-run.md#json-run---json).

<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml --json: the scenario -->
```json
  "scenario": {
    "file": "throttle_response.yaml",
    "name": "throttle response",
    "status": "failed",
    "over_at_ms": 205,
    "end_ms": null,
    "steps": [
      {
        "index": 1,
        "line": 4,
        "kind": "set",
        "text": "set Engine.engine.throttle = 50",
        "status": "passed",
        "start_ms": 0,
        "at_ms": 0,
        "end_ms": 0,
        "code": null,
        "message": null
      },
      {
        "index": 2,
        "line": 6,
        "kind": "expect",
        "text": "expect Engine.engine.speed ge 1700 (within 200 ms)",
        "status": "failed",
        "start_ms": 0,
        "at_ms": 200,
        "end_ms": null,
        "code": "scenario-failed",
        "message": "not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms)",
        "failure": {
          "at_ms": 200,
          "code": "scenario-failed",
          "conditions": [
            {
              "variable": "Engine.engine.speed",
              "expected": [
                {
                  "op": "ge",
                  "value": 1700,
                  "tolerance": null
                }
              ],
              "actual": 1050,
              "sample_ms": 200
            }
          ],
          "writes": []
        }
      },
      {
        "index": 3,
        "line": 8,
        "kind": "expect",
        "text": "expect Dashboard.dashboard.engine_speed ge 1700 (within 200 ms)",
        "status": "not_run",
        "start_ms": null,
        "at_ms": null,
        "end_ms": null,
        "code": null,
        "message": null
      }
    ]
  }
```

### `serve [--once]`

The event `scenario_step` (with the same keys as `steps[]`, without `failure`) is emitted when a step starts (`status` is `running`) and when its result is decided. The result event also has `scenario`.

For a step that is skipped, `scenario_step` (`status` `skipped`, `at_ms` null) is emitted once, when the time of the step is decided. Because that is known before the run, the event can come before virtual time reaches the step.

## Watching variables during a run (`--control`)

With both `--scenario` and `--control`, the Control Server also runs during a scenario (see "Connect to the launcher" in [control-api.md](control-api.md#connect-to-the-launcher); only in builds with the Control Server). A client can read, wait, move time and stop. While the scenario is running, it cannot write variables (`Write` and `ForgetPeer` are rejected with `FAILED_PRECONDITION` and `scenario-running`). If the run request sets `after_scenario: "pause"` and the scenario passes, the simulation pauses atomically at the end controller step on the same Run (`handed_over: true` in the `state` event) and unlocks `Write` and `ForgetPeer` for manual continuation (see "While a scenario runs" in [control-api.md](control-api.md#while-a-scenario-runs)); on failure, `incomplete`, or normal `after_scenario: "stop"`, writes are never unlocked.

| Client call | During a scenario |
|---|---|
| Read and wait: `Ping`, `ListPeers`, `GetValues`, `GetSnapshot`, `Watch`, `GetTime`, `WaitPaused`, `GetOperation`, `WaitOperation` | Work as usual. |
| Write variables, forget peers: `Write`, `ForgetPeer` | Rejected. |
| Move time: `Pause`, `Resume`, `Step`, `RunUntil`, `SetSpeed` | Accepted, as the same commands from stdin are (feature `scenario-time`). They do not change the result of the scenario (see below). |
| Stop: `Stop` | Accepted. A stop before a verdict leaves the scenario `incomplete`. If nothing else is wrong, `interrupted_by` is `"control server stop"` and the run result is `"incomplete"` (exit code 5). |

A rejected write:

| Topic | Details |
|---|---|
| Status code | `FAILED_PRECONDITION` |
| Reason | `vehicle-sil-reason` in the trailing metadata is `scenario-running` (`ControlError.reason` in Python) |
| Message | Says what was rejected, why, and what the client can do instead. |
| Role (see "Authentication" in [control-api.md](control-api.md#authentication)) | The call is rejected whatever the role. |
| Record | The call does not reach the Hub and does not become a `command` event. The audit log still gets a line. |

Pausing, stepping and changing the speed do not change the result of the scenario, whoever does it (a client or stdin) and whenever:

- The scenario writes and checks by virtual time alone. A pause, a step, a `run_until` or another speed changes where virtual time stands still and how fast it goes, not what happens at a virtual time. The steps of the result (status, times, messages) and the timeline file (`--timeline`) are the same, byte for byte, as in a run that nobody touched. The CTest test `launch_run.scenario_time_commands_same` checks this.
- This holds for a run in which every participant is in the time synchronization. A run that is connected outside the simulation follows `--time-policy` instead (see "Time of a run that is connected outside (`--time-policy`)" in [simulation-connect.md](simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)): by default pause, step, and run-until are rejected with `outside-real-time`. Speed remains adjustable. External devices pace themselves in wall-clock time and can affect the scenario result. In a run with a participant that runs in real time (one without a step), the calls are accepted and the run ends with the note `unsynchronized-time-changed`: that participant went on while the others stood still, so the result is not promised to be the same.
- `--timeout-ms` counts real time, so it also counts the time the simulation stands still. A scenario that is left paused until `--timeout-ms` runs out is `incomplete`, not `failed`; the run itself fails with the finding `timeout` (exit code 1). Without `--timeout-ms`, a run that a client pauses and leaves stands still until someone resumes or stops it: pass `--timeout-ms` to a run that nobody watches (CI).
- The values a time call can be rejected with are those of any run (for example `not-paused` for a `Step` while the simulation runs; see "Reason codes" in [simulation-events.md](simulation-events.md#reason-codes)).

The result of the scenario is also the same with or without clients that read. Read calls and subscriptions do not hold up the simulation. They do contend briefly for the same lock, so many reading clients can slow the run slightly in real time. The `timing` of a run at real-time speed can change by that much, but the result of the scenario does not. Subscriptions keep a bounded backlog for a client that does not read; what overflows is dropped and counted (for values, the latest one per peer is kept).

What a client sees:

| Situation | What the client sees |
|---|---|
| Writes of the scenario | Operations (operations in `Watch`, with `client` `scenario`). |
| While the scenario holds a controller step | Not a pause (`paused` of `GetTime` is false, and so is `consistent` of `GetSnapshot`). |
| While paused (by a client's `Pause` or by `pause` from stdin) | `paused` is true, and `consistent` behaves as in a run without a scenario. |

The stdin commands (`--stdin-commands`: `stop`, pause, resume, step, `run_until`, speed) work the same with a Control Server. A client and stdin move the same time: either can end a pause of the other.

## Incompatible options and limitations

- `--scenario` cannot be combined with `--start-paused` (a usage error, also with `--control`). A scenario completes its writes for time 0 before the first simulation step, and then advances on its own.
- `--stdin-commands` can be used (`stop`, pause, resume, step, `run_until`, speed). Pausing and stepping do not change the result of the scenario (see "Watching variables during a run (`--control`)" above).
- A scenario can use only variables of ECUs that are in the configuration file, are not disabled, are built with `ecu_main` and run in virtual time.
- Scenarios have no expressions, no per-variant branching and no variable maps (for CAN/J1939 bus messages, use `expect_can`; LIN and Ethernet frames are not asserted directly in scenarios).

## Launcher feature names (`features`)

When you use another version of `vehicle_sil_launch`, check `features` in the output of `vehicle_sil_launch version --json` for the following names to see which scenario features it supports.

| `features` name | Feature | Without it |
|---|---|---|
| `scenario` | `check --scenario` and `run --scenario` | Scenarios cannot be used. |
| `scenario-samples` | The top-level key `samples`, and a sample of every ECU step for the ECUs whose values a scenario reads | `samples` is an unknown-key error, and a scenario judges with the samples as each ECU sends them. |
| `scenario-wave` | The `wave` step | `wave` is an unknown-key error. |
| `scenario-motion-expect` | `expect` beside `ramp` and `wave` | An error that the step has 2 actions. |
| `scenario-points-file` | `points` from a CSV file | An error in the shape of `points`. |
| `timeline` | `run --scenario --timeline <file>` | `--timeline` is a usage error. |
| `scenario-control` | `--scenario` together with `--control` | The two cannot be combined. Only builds with the Control Server have this name. |
| `scenario-time` | Control Server clients can move time during a scenario (`Pause`, `Resume`, `Step`, `RunUntil`, `SetSpeed`) | These calls are rejected with the reason `scenario-running` (stdin commands work). Only builds with the Control Server have this name. |
| `scenario-end-ms` | The top-level `end_ms` key in scenarios | `end_ms` is an unknown-key error. |
| `scenario-handover` | `after_scenario: "pause"` in run requests (pausing at scenario pass for manual control) | `after_scenario` is an unknown-key error. |
| `scenario-cases` | Named scenario `cases:`, `--case` / request `"case"`, `cases` (`[{ name, only }]`), and `serve` inline `intent.cli_params` | `cases` and request `"case"` are unknown-key errors. |
| `scenario-templates` | Reusable scenario templates (`- template:`), `call_stack` provenance, and `param_meta` / `missing_params` | `template` is an unknown-key error. |
| `scenario-variable-compare` | Runtime variable-to-variable comparisons (`{ variable: <participant>.<variable> }`) in `expect` and `wait_until` | `variable` in a condition is an unknown-key or type error. |
| `scenario-availability` | I/O availability assertions (`{ availability: active \| inactive \| unknown }`) in `expect` and `wait_until`, check diagnostics (`scenario-availability-*`), failure evidence fields, and timeline `series[].availability` / `limits.availability_*` | `availability` in a condition is an unknown-key error. |
| `record-after-fail` | `--record-after-fail-ms <ms>` / `"record_after_fail_ms"` post-failure passive tail recording into `--timeline` | `--record-after-fail-ms` is a usage error and `"record_after_fail_ms"` is an unknown-key error. |
| `dynamic-scenarios` | `--allow-scenarios` / `"allow_scenarios"`, stdin `run_scenario` during free-run, `scenario_start` / `scenario_result` events, and `result.scenarios[]` | `--allow-scenarios` is a usage error, `"allow_scenarios"` is an unknown-key error, and `run_scenario` is an unknown command. |
| `faults` | Top-level `faults` in `simulation.yaml`, scenarios, and run requests, per-run `vehicle_sil_can_bus_simulator` management, `faults[]` in `timeline.json`, and `"fault"` events in Events v4 | `faults` is an unknown-key error. |
| `check-scenario-only` | `check --scenario-only` standalone syntax check without `simulation.yaml` (with optional `--text-from-stdin`) | `--scenario-only` is a usage error. |

### Target binary capability check

Not every syntax addition introduces a new string in `version --json`'s `features` array — for example, `repeat`, `if:` on `set`, `transition:`, and single-layer `any:` were added after `v0.16.0-rc.1` while `features` stayed unchanged. Before authoring scenarios that rely on post-`v0.16.0-rc.1` syntax or optional CLI flags (such as `--derived`) against an installed `vehicle_sil_launch`, run a quick pre-flight check:

1. Run `vehicle_sil_launch version --json` to inspect `vehicle_sil` and `features[]` (confirming `check-scenario-only`, `faults`, `scenario-availability`, `scenario-templates`, `scenario-cases`, etc.).
2. Run `vehicle_sil_launch check --help` to confirm the exact CLI options accepted by that binary (for example `--derived` and `--scenario-only`).
3. Probe newer YAML keywords directly without needing `simulation.yaml`:

```sh
printf 'vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n    steps:\n      - set: { A.x: 1 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    if: { A.x: 1 }\n    set: { A.y: 2 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_if.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { transition: rising } }\n    within_ms: 100\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_tr.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect:\n      any:\n        - A.x: { lt: 10 }\n        - A.x: { gt: 20 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_any.yaml
```

Exit code `0` confirms the syntax is supported by the target binary. Exit code `1` with `unknown-key` or `scenario-variable` means the binary predates that feature (such as `v0.16.0-rc.1`); expand `repeat:` explicitly (or use a `template:`), or switch to the Python Control SDK for features unavailable in that binary.

[simulation-events.md](simulation-events.md) lists every `features` name.

## See also

| To find | See |
|---|---|
| Write a scenario step by step | [Write tests with scenarios](howto/scenario-tests.md) |
| Configuration file, variants, arguments and exit codes | [simulation-config.md](simulation-config.md) |
| The check (`check`) | [simulation-check.md](simulation-check.md) |
| The run (`run`), and `test`, which runs several scenarios | [simulation-run.md](simulation-run.md) |
| Recording runs on a timeline (`--timeline`) and file format | [timeline.md](timeline.md) |
| Events (`serve [--once]`) and stdin commands | [simulation-events.md](simulation-events.md) |
| Reading values from outside during a run | [control-api.md](control-api.md) |
