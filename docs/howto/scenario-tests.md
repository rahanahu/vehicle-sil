# Write tests with scenarios

[日本語](../ja/howto/scenario-tests.md)

In this guide you write tests as scenarios and run them. A scenario is a YAML file that sets ECU variables and checks the results. `vehicle_sil_launch` starts the simulation, runs the scenario to the end and returns the result as its exit code, so you can use it in CI as is.

A scenario judges results by virtual time only. With the same configuration file and the same scenario, the time and value at which each step passes are the same in every run, however fast the computer is.

Each entry in a scenario's `steps` is a scenario step; in this guide, "step" on its own means a scenario step. "Step 1" to "Step 8" are the numbered parts of this guide. The unit by which an ECU advances virtual time is an "ECU step".

## Prerequisites

| Requirement | Details |
|---|---|
| Build | You have built with the `linux-gcc-control` preset, as described in "[Build from the repository](../../README.md#build-from-the-repository)" in the README. |
| Example ECUs | This guide uses Engine and Dashboard from [examples/ecu_main](../../examples/ecu_main). The build puts them, with their configuration file, in `build/linux-gcc-control/examples/ecu_main/`. |

Run these 2 lines in the root of the repository. Run every later command in the directory they change to, the one that contains `simulation.yaml`.

```sh
export PATH="$PWD/build/linux-gcc-control/tools/launch:$PATH"   # where vehicle_sil_launch is
cd build/linux-gcc-control/examples/ecu_main
```

Some things differ in other environments:

| Environment | What differs |
|---|---|
| You built another preset | Replace `linux-gcc-control` in the 2 lines above with the name of that preset. Scenarios also work in a build without the Control API. |
| Windows | Run the same commands in the MSYS2 UCRT64 shell. For how to build, see [build.md](../build.md). |
| Template project | Run the commands in the directory that contains `simulation.yaml`. Add the tools' `bin` directory to `PATH` as in step 1 of [Create your first ECU](first-ecu.md#step-1-build-and-run-the-template). `scenarios/` contains only `throttle_step.yaml`, so create `engine_disconnect.yaml`, `engine_restart.yaml`, `throttle_repeat.yaml`, `edge_transitions.yaml`, and `speed_bounds_any.yaml` from the blocks in this guide. |

## Overview

| Step | What you do | What you get |
|---|---|---|
| 1 | Run the bundled scenario | A table that shows that all 6 steps passed |
| 2 | List the available variables | The variable names to write in a scenario |
| 3 | Write your own scenario, check it and run it | `my_tests/throttle_up.yaml` |
| 4 | Run a failing scenario, read the finding and fix it | `my_tests/response_time.yaml` |
| 5 | Move an input and check values the whole time | `my_tests/throttle_motion.yaml` |
| 6 | Use parameters and variants | `my_tests/dashboard_speed.yaml`, `simulation.variants.yaml` |
| 7 | Run all scenarios in a directory at once | A table with the result of each run (variant and scenario) |
| 8 | Run in CI | An exit code and JSON |

Do Steps 1–8 in order. [examples/scenario_tests](../../examples/scenario_tests) contains the finished files of Steps 3–6. Read the sections that follow — "Disconnect an ECU from the bus", "Stop and restart an ECU", "Repeat a cycle of steps", "Conditional writes (`if:` on `set`)", "Detect single-step transitions (`transition:`)", "Match any one of several conditions (`any:`)", "Use derived variable plugins (`--derived`)", "Wait, hold, missing values, and skipped steps", and "Pitfalls" — when you need them.

## Step 1: Run the bundled scenario

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml
```

### Verify the bundled scenario

The last line on stdout is `passed:` and the exit code (`echo $?`) is 0. The last line counts the findings of both the configuration file check and the scenario (if the scenario fails, it is `failed:`).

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

| Part of the output | How to read it |
|---|---|
| The first 2 tables | The result of checking the configuration file against each ECU. |
| The `run:` line | The simulation stopped at 705 ms, when the scenario ended. |
| The `line` column | The line number in the scenario file. |
| The `at` column | The virtual time at which the step's result was decided. |

Stderr shows the output of the ECUs, and a line each time the result of a step is decided (`[vehicle_sil_launch] scenario: line 10: ...: ok at 330 ms`).

### What the scenario contains

Here is `scenarios/throttle_step.yaml` without its comments. It sets the throttle to 50 %, waits for the engine speed to rise, checks that the dashboard ECU has received it, then brings the throttle back. On an `expect`, `within_ms: 200` means that the condition must hold at least once within 200 ms, and `hold_for_ms: 100` that it must hold for the whole 100 ms (step 3 has the details).

<!-- examples/ecu_main/scenarios/throttle_step.yaml -->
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

The steps run from top to bottom. Each step has one action (`set`, `wait_until`, `expect`, `ramp` or `wave`) and a time.

| How to give the time | Meaning |
|---|---|
| `at_ms: 0` | Runs at virtual time 0 ms. |
| `after_ms: 50` | Runs 50 ms after the previous step ends. |
| Neither | Runs when the previous step ends. |

### Troubleshoot the bundled scenario

| Symptom | Cause | Fix |
|---|---|---|
| `vehicle_sil_launch` is not found | You are in a new shell and have not added it to `PATH`. | Run the 2 lines in "Prerequisites" in the root of the repository. |
| An error that ends in `[executable]` | The ECU executables are missing. | Build as the README describes. |
| `simulation.yaml` cannot be read (exit code 3) | You are in the wrong directory. | Run the `cd` in "Prerequisites". |

## Step 2: List the available variables

A scenario reads and writes the variables that the ECUs declare. The output of `check --json` lists their names and types in `participants[].variables`.

```sh
vehicle_sil_launch check simulation.yaml --json
```

### Verify the variable list

The `variables` of Engine include this entry:

<!-- scenario guide: check simulation.yaml --json, one variable -->
```json
        {
          "name": "engine.throttle",
          "type": "real",
          "causality": "input",
          "unit": "%",
          "min": 0,
          "max": 100,
          "step": null,
          "description": "accelerator pedal position",
          "initial": 20,
          "items": [],
          "builtin": false
        },
```

In a scenario, write a variable as `<participant name>.<variable name>`. This one is `Engine.engine.throttle`. The variables of the 2 example ECUs:

| Name in a scenario | Type | `causality` | Description |
|---|---|---|---|
| `Engine.engine.throttle` | real (0–100 %) | input | The throttle. The engine speed moves toward 800 + 20 × throttle rpm. |
| `Engine.engine.speed` | integer (rpm) | output | The engine speed. |
| `Dashboard.dashboard.engine_speed` | integer (rpm) | output | The engine speed that the dashboard ECU received over J1939. |
| `Dashboard.dashboard.engine_lost` | bool | output | True if the dashboard ECU has not received the engine speed for 300 ms. |
| `Engine.ecu.connected`, `Dashboard.ecu.connected` | bool | input | Every ECU has this variable. Writing false disconnects the ECU from the bus. |

| `causality` | What a scenario can do |
|---|---|
| input | Write it with `set`, `ramp` and `wave`; read it with `expect` and `wait_until`. |
| output | Read it only. |
| parameter | Write it only with a `set` at time 0. |

## Step 3: Write a scenario

Write a scenario that checks that the engine speed reaches 1800 rpm when the throttle is at 50 %. Create the directory `my_tests`, then create `my_tests/throttle_up.yaml` with the content below.

```sh
mkdir my_tests
```

> [!NOTE]
> This guide puts your new scenarios in `my_tests/` so they stay separate from the bundled `scenarios/` files when running CLI commands. The browser GUI (`vehicle-sil-gui`) discovers scenarios in `scenarios/` next to the configuration file by default, or in the directories listed under `paths.scenarios` in `vehicle-sil.yaml` (for example `paths.scenarios: [scenarios, my_tests]`; see "Scenarios" in [gui.md](../gui.md#scenarios)).

<!-- examples/scenario_tests/my_tests/throttle_up.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle up
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

| Key | What it does |
|---|---|
| `set` | Sets a variable to a value. |
| `wait_until` and `timeout_ms` | Waits until the condition holds. If it does not hold within `timeout_ms`, the step fails. |
| `expect` alone | Checks that the condition holds at that time. |
| `expect` and `within_ms` | Checks that the condition holds at least once within that time. As soon as it holds, the scenario moves on to the next step. |
| `expect` and `hold_for_ms` | Checks that the condition holds for the whole time. |

A condition is either a plain value (the variable must equal it) or one of `ge`, `le`, `gt`, `lt`, `eq`, `ne`, and `near` with `tolerance`. For all keys and conditions, see "File format" in [scenario.md](../scenario.md#file-format).

`wait_until` and an `expect` with `within_ms` both wait until the condition holds. Use `wait_until` to wait for the preconditions of a test, and `expect` for the response you want to test. They fail with different finding codes, `scenario-timeout` and `scenario-failed`, so the result shows which of the two failed. If the run request sets `stop_at_ms`, allow enough time for the scenario to finish before that limit. If it reaches the limit first, the scenario is `incomplete`; the run exits with code 5 if nothing else is wrong.

Before you run the scenario, check it with `check --scenario`. It finds errors in variable names, types, value ranges and the order of times without starting the simulation.

```sh
vehicle_sil_launch check simulation.yaml --scenario my_tests/throttle_up.yaml
vehicle_sil_launch run simulation.yaml --scenario my_tests/throttle_up.yaml
```

### Verify your scenario

After the 2 tables, the `check` output ends with these 3 lines:

<!-- scenario guide: check simulation.yaml --scenario my_tests/throttle_up.yaml, the end -->
```text
scenario my_tests/throttle_up.yaml (throttle up): 3 steps

passed: 0 errors, 0 warnings, 0 notes
```

The exit code of `run` is 0, and its output from the `run:` line on is:

<!-- scenario guide: run simulation.yaml --scenario my_tests/throttle_up.yaml, from the line run: -->
```text
run: the simulation ran until the scenario was over (445 ms) and ended

scenario my_tests/throttle_up.yaml (throttle up): passed, 3 of 3 steps passed

line  step                                                              result  at
4     set Engine.engine.throttle = 50                                   ok      0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
7     expect Engine.engine.speed near 1800 (tolerance 50) (for 100 ms)  ok      440 ms

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 445 ms)

network    participant  sent  received
J1939_CAN  Engine          6         0
J1939_CAN  Dashboard       0         6

passed: 0 errors, 0 warnings, 0 notes
```

### Troubleshoot your scenario

If you misspell a variable name, `check` reports it with the line number and how to fix it. Try it with a copy that has a misspelled name:

```sh
sed 's/engine.throttle/engine.throttel/' my_tests/throttle_up.yaml > mistake.yaml
vehicle_sil_launch check simulation.yaml --scenario mistake.yaml
```

The exit code is 1 and the output ends like this. `run --scenario` does the same check first, and starts nothing if it finds an error.

<!-- scenario guide: check simulation.yaml --scenario mistake.yaml, the end -->
```text
error: mistake.yaml:4: 'Engine.engine.throttel': participant 'Engine' has no variable 'engine.throttel': did you mean 'Engine.engine.throttle'? (vehicle_sil_launch check --json lists the variables) [scenario-variable]

failed: 1 error, 0 warnings, 0 notes
```

| Code | Cause | Fix |
|---|---|---|
| `scenario-variable` | The participant has no variable with that name. | Use a name from the output of Step 2. |
| `scenario-not-writable` | The step writes to an output variable. | Write to an input variable. |
| `scenario-value` | The value does not fit the variable's type or range (`min`, `max`). | Use a value within the range. |
| `scenario-time` | An `at_ms` comes after a wait step (`wait_until`, or `expect` with `within_ms`). | Use `after_ms` instead. The time at which a wait step ends is known only when the scenario runs. |

For all finding codes, see "Check (`check --scenario`, start of `run --scenario`)" in [scenario.md](../scenario.md#check-check---scenario-start-of-run---scenario).

## Step 4: Read a failure and fix it

Write a scenario that checks that the engine speed reaches 1700 rpm within 200 ms after the throttle is set. Create `my_tests/response_time.yaml` with this content:

<!-- scenario guide: my_tests/response_time.yaml with within_ms: 200 -->
```yaml
vehicle_sil_scenario: 2
name: response time
steps:
  - set: { Engine.engine.throttle: 50 }
  - expect: { Engine.engine.speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Engine.engine.speed: { le: 1800 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario my_tests/response_time.yaml
```

### Verify the fix

This scenario fails. The exit code is 1, and from the `run:` line on, the output is:

<!-- scenario guide: run simulation.yaml --scenario my_tests/response_time.yaml with within_ms: 200, from the line run: -->
```text
run: the simulation ran until the scenario was over (205 ms) and ended

scenario my_tests/response_time.yaml (response time): FAILED, 1 of 3 steps passed

line  step                                                result   at
4     set Engine.engine.throttle = 50                     ok       0 ms
5     expect Engine.engine.speed ge 1700 (within 200 ms)  FAILED   200 ms
7     expect Engine.engine.speed le 1800 (for 100 ms)     not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 205 ms)

network    participant  sent  received
J1939_CAN  Engine          3         0
J1939_CAN  Dashboard       0         3

error: my_tests/response_time.yaml:5: expect Engine.engine.speed ge 1700 (within 200 ms): not true at any time within 200 ms (from 0 ms to 200 ms): at the end Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

The `error:` line tells you everything about the failure.

| Part of the `error:` line | Meaning in this example |
|---|---|
| `my_tests/response_time.yaml:5:` | The failed step is on line 5 of the file. |
| `not true at any time within 200 ms (from 0 ms to 200 ms)` | The condition did not hold even once between 0 ms and 200 ms. |
| `at the end Engine.engine.speed ge 1700` | The condition that still did not hold at the end of that time (200 ms). |
| `but it was 1050 (its sample of 200 ms)` | In the sample at 200 ms, the engine speed was 1050 rpm. A sample is the value of a variable that the ECU sends at a fixed interval, every 10 ms by default. |
| `[scenario-failed]` | The finding code. It means that the condition of an `expect` did not hold. |

When one step fails, the scenario ends there and the simulation stops too (205 ms in the `run:` line). The later steps do not run, and the table shows them as `not run`.

The ECU in this example takes 330 ms to reach 1700 rpm (the `at` in the table of Step 3). If the ECU behaves correctly, fix the test instead. Change `within_ms: 200` on line 6 to `within_ms: 400`, and run the scenario again:

```sh
sed -i 's/within_ms: 200/within_ms: 400/' my_tests/response_time.yaml
vehicle_sil_launch run simulation.yaml --scenario my_tests/response_time.yaml
```

This time it passes, and the exit code is 0.

<!-- scenario guide: run simulation.yaml --scenario my_tests/response_time.yaml, the result -->
```text
scenario my_tests/response_time.yaml (response time): passed, 3 of 3 steps passed

line  step                                                result  at
4     set Engine.engine.throttle = 50                     ok      0 ms
5     expect Engine.engine.speed ge 1700 (within 400 ms)  ok      330 ms
7     expect Engine.engine.speed le 1800 (for 100 ms)     ok      440 ms
```

### Troubleshoot failures

These finding codes appear only when the scenario runs:

| Code | Cause | Fix |
|---|---|---|
| `scenario-failed` | The condition of an `expect` did not hold. | Look at the value and the time on the `error:` line, then fix the ECU or the scenario. |
| `scenario-timeout` | The condition of a `wait_until` did not hold within `timeout_ms`. | Find out why the precondition is not met, or increase `timeout_ms`. |
| `scenario-incomplete` | The run ended in the middle of the scenario: an ECU ended abnormally, the requested `stop_at_ms` was reached, Ctrl+C or `--timeout-ms` ended the run, or a stop (a `stop` on stdin, or `Stop` of the Control API) cut the scenario short. | Fix any error reported with it. If the requested `stop_at_ms` was reached, increase it or leave it out. |

For the rules of the result, see "Results" in [scenario.md](../scenario.md#results).

## Step 5: Check values while an input moves

`ramp` moves a value in a straight line over a set time. `wave` moves a value along a waveform, such as a sine wave or a pulse. With an `expect` beside it, either one checks that the condition holds in every sample while the value moves.

Create `my_tests/throttle_motion.yaml` with this content:

<!-- examples/scenario_tests/my_tests/throttle_motion.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle motion
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: 1800 }
    timeout_ms: 500
  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 200 } }
    expect: { Engine.engine.speed: { ge: 1800, le: 2400 } }
  - wave: { Engine.engine.throttle: { sine: { amplitude: 10, period_ms: 100 }, for_ms: 200 } }
    expect: { Engine.engine.speed: { le: 0xA28 } }
```

| Line | What it does |
|---|---|
| 7–8 | Raises the throttle to 80 % over 200 ms, and checks that the engine speed stays within 1800–2400 rpm the whole time. |
| 9–10 | Moves the throttle in a sine wave from 10 % below to 10 % above 80 % for 200 ms, and checks that the engine speed stays at or below 2600 rpm the whole time. |
| `0xA28` on line 10 | 2600 in hexadecimal. You can write integer and enum values in hexadecimal. |

```sh
vehicle_sil_launch run simulation.yaml --scenario my_tests/throttle_motion.yaml
```

### Verify the moving input

The exit code is 0, and the output contains this table. In the `ramp` and `wave` rows, the text after `expecting` is the condition that was checked while the value moved.

<!-- scenario guide: run simulation.yaml --scenario my_tests/throttle_motion.yaml, the result -->
```text
scenario my_tests/throttle_motion.yaml (throttle motion): passed, 4 of 4 steps passed

line  step                                                                                                           result  at
4     set Engine.engine.throttle = 50                                                                                ok      0 ms
5     wait_until Engine.engine.speed eq 1800 (timeout 500 ms)                                                        ok      350 ms
7     ramp Engine.engine.throttle to 80 over 200 ms, expecting Engine.engine.speed ge 1800, le 2400                  ok      560 ms
9     wave Engine.engine.throttle sine amplitude 10 period 100 ms for 200 ms, expecting Engine.engine.speed le 2600  ok      760 ms
```

`ramp` and `wave` do not move on to the next step until the movement ends. To check the result after the movement, put an `expect` in the next step. The last 2 steps of `throttle_step.yaml` in Step 1 do this, and so does `scenarios/throttle_wave.yaml` of the repository (the template does not have it).

To play recorded values into an input, save them as a CSV file and read it from `points`. The first row holds the column names and the first column holds the time in ms. Put the file in the scenario's directory or below it, and name the file and the value column (`value`):

```yaml
  - wave: { Engine.engine.throttle: { points: { file: throttle_trace.csv, value: throttle } } }
```

The repository's [examples/ecu_main/scenarios/throttle_trace.yaml](../../examples/ecu_main/scenarios/throttle_trace.yaml) does this (the template does not have it). For the rules, see "Reading points from a CSV file" in [scenario.md](../scenario.md#reading-points-from-a-csv-file).

### Troubleshoot ramps and waves

| Symptom | Cause | Fix |
|---|---|---|
| The step fails with `not true during the ramp (from ... to ...): at 430 ms ...` | The condition did not hold in one of the samples during the movement. | Look at the time and the value shown, then fix the ECU or the condition. |
| `within_ms` or `hold_for_ms` on the `expect` beside `ramp` gives a check error | The interval that an `expect` beside `ramp` checks is fixed: it is the time during which the value moves. | To check over another interval, put the `expect` in the next step. |
| The check reports the warning `scenario-wave-undersampled` for a `wave` | The waveform changes faster than the ECU steps. | Make the period longer. If this is intended, write `undersampled: ok` in that step. |
| `0x1F` in quotes gives a check error | `"0x1F"` is a string. | Remove the quotes. |

For reference:

| To find | See |
|---|---|
| The waveform types (`sine`, `square`, `pulse`, `noise` and others) and how to write them | "Waveforms (`wave`)" in [scenario.md](../scenario.md#waveforms-wave) |
| The samples that an `expect` beside `ramp` or `wave` looks at | "Checking values during a ramp or wave" in [scenario.md](../scenario.md#checking-values-during-a-ramp-or-wave) |
| Where you can write hexadecimal | "File format" in [scenario.md](../scenario.md#file-format) |

## Step 6: Use parameters and variants

Turn values in a scenario into parameters to run the same scenario with different values. With a configuration file that has variants (`variants`), `only` limits the variants that a scenario runs in.

First, create a configuration file with variants. Copy `simulation.yaml` and add 2 variants at the end. `full` uses both ECUs as they are; `engine_only` disables Dashboard.

```sh
cp simulation.yaml simulation.variants.yaml
cat >> simulation.variants.yaml <<'EOF'
variants:
  full: {}
  engine_only:
    participants:
      Dashboard: { enabled: false }
EOF
```

The 5 lines added:

<!-- examples/scenario_tests/simulation.variants.yaml: the lines added -->
```yaml
variants:
  full: {}
  engine_only:
    participants:
      Dashboard: { enabled: false }
```

Create `my_tests/dashboard_speed.yaml` with this content:

<!-- examples/scenario_tests/my_tests/dashboard_speed.yaml -->
```yaml
vehicle_sil_scenario: 2
name: dashboard speed
only: [full]
params: { throttle: 50, speed: 1800 }
steps:
  - set: { Engine.engine.throttle: "${throttle}" }
  - expect: { Dashboard.dashboard.engine_speed: { near: "${speed}", tolerance: 50 } }
    within_ms: 600
```

| Line | Meaning |
|---|---|
| `only: [full]` | Runs this scenario only in the variant `full`. It cannot run in `engine_only`, which has no Dashboard. |
| `params: { ... }` | The parameters and their default values. |
| `"${throttle}"` | The same as writing the value of the parameter `throttle` in its place. Inside `{ }`, put it in quotes. |

With a configuration file that has variants, select the variant with `--variant`. The first command runs with the default values; the second changes them with `--param`.

```sh
vehicle_sil_launch run simulation.variants.yaml --variant full --scenario my_tests/dashboard_speed.yaml
vehicle_sil_launch run simulation.variants.yaml --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400
```

### Verify parameters and variants

Both commands exit with code 0. The output of the second has this line and this table. The `parameters:` line shows where each value came from.

<!-- scenario guide: run --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400, the parameters -->
```text
parameters: throttle = 30 (--param), speed = 1400 (--param)
```

<!-- scenario guide: run --variant full --scenario my_tests/dashboard_speed.yaml --param throttle=30 --param speed=1400, the result -->
```text
line  step                                                                              result  at
6     set Engine.engine.throttle = 30                                                   ok      0 ms
7     expect Dashboard.dashboard.engine_speed near 1400 (tolerance 50) (within 600 ms)  ok      305 ms
```

If you select the variant `engine_only`, the launcher starts nothing, exits with code 1 and prints the error below.

```sh
vehicle_sil_launch run simulation.variants.yaml --variant engine_only --scenario my_tests/dashboard_speed.yaml
```

<!-- scenario guide: run --variant engine_only --scenario my_tests/dashboard_speed.yaml, the error -->
```text
error: my_tests/dashboard_speed.yaml:3: the scenario is only for the variant full (its only), not for engine_only: run it with --variant full, or add engine_only to only [scenario-variant]
```

### Troubleshoot parameters and variants

| Symptom | Cause | Fix |
|---|---|---|
| `the file defines variants ...: give --variant <name>` (exit code 4) | The configuration file has variants, and you did not give `--variant`. | Give `--variant` one of the variant names in the message. |
| `--param x=1: the scenario has no parameter x` (exit code 4) | You passed a parameter whose name is not in the scenario. | Correct the name. |
| A scenario with `only` gives an error when you run it with `simulation.yaml` | A configuration file without variants cannot run a scenario that has `only`. | Run it with a configuration file that has variants. |

You can also set parameter values in the `params` of the configuration file and in the `params` of each variant. These sections cover them, and how to write scenarios for variants whose executables or variable names differ:

| To find | See |
|---|---|
| Where you can write `${name}`, and the order in which values are decided | "Parameters (`params`, `${name}`)" in [scenario.md](../scenario.md#parameters-params-name) |
| What happens to a step that uses a variable the variant does not have | "Skipping steps that use an absent variable" in [scenario.md](../scenario.md#skipping-steps-that-use-an-absent-variable) |
| How to write `variants` in the configuration file | "Variants (`variants`, `--variant`)" in [simulation-config.md](../simulation-config.md#variants-variants---variant) |

## Step 7: Run several scenarios at once

`test` runs the scenarios in a directory one at a time, for each variant of the configuration file, and puts all the results in one table.

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/
```

### Verify the test run

The exit code is 0 and stdout is:

<!-- scenario guide: test simulation.variants.yaml my_tests/ -->
```text
variant      scenario                       result
full         my_tests/dashboard_speed.yaml  passed
full         my_tests/response_time.yaml    passed
full         my_tests/throttle_motion.yaml  passed
full         my_tests/throttle_up.yaml      passed
engine_only  my_tests/dashboard_speed.yaml  skipped  the scenario is only for full (its only)
engine_only  my_tests/response_time.yaml    passed   1 warning
engine_only  my_tests/throttle_motion.yaml  passed   1 warning
engine_only  my_tests/throttle_up.yaml      passed   1 warning

passed: 8 runs, 7 passed, 0 failed, 1 skipped
```

| Part of the table | How to read it |
|---|---|
| Row order | Variants in the order of the configuration file, scenarios in the order of their file names. |
| `skipped` | The variant is not in the scenario's `only`, so the scenario did not run. This does not count as a failure. |
| `1 warning` | A warning about the configuration file: in `engine_only`, Engine is the only ECU on `J1939_CAN` (`single-participant`). |

If any run fails, the exit code is 1. Try it by changing the parameter `speed` to a value that the engine never reaches:

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/ --param speed=3000
```

<!-- scenario guide: test simulation.variants.yaml my_tests/ --param speed=3000 -->
```text
variant      scenario                       result
full         my_tests/dashboard_speed.yaml  FAILED   line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (wit...
full         my_tests/response_time.yaml    passed
full         my_tests/throttle_motion.yaml  passed
full         my_tests/throttle_up.yaml      passed
engine_only  my_tests/dashboard_speed.yaml  skipped  the scenario is only for full (its only)
engine_only  my_tests/response_time.yaml    passed   1 warning
engine_only  my_tests/throttle_motion.yaml  passed   1 warning
engine_only  my_tests/throttle_up.yaml      passed   1 warning

full my_tests/dashboard_speed.yaml: line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (within 600 ms): not true at any time within 600 ms (from 0 ms to 600 ms): at the end Dashboard.dashboard.engine_speed near 3000 (tolerance 50), but it was 1800 (its sample of 600 ms)
to see a failed run in full, run it alone: vehicle_sil_launch run simulation.variants.yaml --speed max --variant full --scenario my_tests/dashboard_speed.yaml --param speed=3000

FAILED: 8 runs, 6 passed, 1 failed, 1 skipped
```

When a run fails, the remaining runs still run. The command on the `to see a failed run in full` line reruns only the failed run, as `test` ran it (`--speed max`: as fast as possible). With an external connection under `realtime`, `test` defaults to 1x. If you supply `speed` in `--request`, the rerun uses that same request file (see [Time of a run that is connected outside](../simulation-connect.md#time-of-a-run-that-is-connected-outside---time-policy)).

| Goal | How |
|---|---|
| Run only one variant | Add `--variant full`. |
| Run selected files | List the files after the configuration file. |
| Stop at the first failure | Add `--fail-fast`. |
| Run with a configuration file without variants | Write the command the same way: `test simulation.yaml scenarios/` (or `test simulation.yaml` to default to `<config_dir>/scenarios`). |

`test <config> <dir>` scans `.yaml`, `.yml`, and `.json` files directly inside `<dir>` only (non-recursive; subdirectories such as `templates/` are skipped, so pass nested files explicitly). For all rules of `test`, see "Running several scenarios (`vehicle_sil_launch test`)" in [simulation-run.md](../simulation-run.md#running-several-scenarios-vehicle_sil_launch-test).

## Step 8: Run in CI

The exit code gives the result, for `check`, `run` and `test` alike.

| Exit code | Meaning |
|---|---|
| 0 | Passed. |
| 1 | A step failed, or the check found an error. With `--strict`, a warning also gives 1. |
| 3 | The configuration file cannot be read. |
| 4 | The arguments are wrong. |
| 5 | `run` only: a `stop` command stopped the scenario before its end, so it has no verdict (see "Exit codes" in [simulation-run.md](../simulation-run.md#exit-codes)). |
| 130 | The run was interrupted, for example with Ctrl+C. |

To read the failures from a program, add `--json`. The result is written to stdout as one JSON document.

```sh
vehicle_sil_launch test simulation.variants.yaml my_tests/ --param speed=3000 --json > result.json
```

### Verify the CI job

The exit code is 1. `result.json` starts with the overall result, and `runs` lists the result of each run (variant and scenario). Here are the overall result and the first run, taken from that file:

<!-- scenario guide: test --json, an excerpt -->
```json
{
  "vehicle_sil_test": 2,
  "file": "simulation.variants.yaml",
  "result": "failed",
  "passed": 6,
  "failed": 1,
  "skipped": 1,
  "runs": [
    {
      "variant": "full",
      "scenario": "my_tests/dashboard_speed.yaml",
      "result": "failed",
      "reason": "line 7: expect Dashboard.dashboard.engine_speed near 3000 (tolerance 50) (within 600 ms): not true at any time within 600 ms (from 0 ms to 600 ms): at the end Dashboard.dashboard.engine_speed near 3000 (tolerance 50), but it was 1800 (its sample of 600 ms)"
    }
  ]
}
```

The `run` key of each entry in `runs` holds the JSON that `run --json` prints for that run. Its `scenario.steps[]` has the `line`, `status`, `code` and `message` of each step. Its `check` leaves out the participants with their variables and the networks, the same for every run of a variant: `vehicle_sil_launch check simulation.variants.yaml --variant full --json` gives them.

In CI, these options are also useful:

| Option | Used for |
|---|---|
| `--timeout-ms <ms>` | Sets a limit in wall-clock time. If an ECU hangs inside an ECU step, virtual time stops advancing and the run never ends. In `test`, the limit applies to each run. |
| `--strict` | Treats warnings as failures. |
| `--log-dir <dir>` | With `run`, keeps the output of each ECU in files. |
| `serve [--once]` | Writes the progress as one NDJSON event per line (`vehicle_sil_events: 4`). The `scenario_step` event is emitted when a step starts and when its result is decided. |

### Recording timelines (`--timeline`)

Pass `--timeline <file>` to record a virtual-time JSON trace for the timeline viewer (`timeline.html`), and add `--record*` flags when you need data beyond the variables referenced in the scenario:

| Option(s) | What is recorded | When you need it |
|---|---|---|
| `--timeline <file>` (plain, with `--scenario`) | Scenario steps, input `lines[]`, scenario `findings[]`, and `series[]` (`written` + `sampled`) only for variables the scenario writes or watches | Default scenario charts and failure inspection |
| `--record <participant>.<var>` (repeatable) | Adds `series[]` (`sampled`) for the named variable | Inspecting ECU variables the scenario does not reference (or manual runs without `--scenario`) |
| `--record-events` | Adds `events[]`: virtual-timestamped `Ecu::log()` / `control::Agent::log()` events (including J1939 address-claim and `ecu.connected` events) | Correlating ECU log messages on virtual time |
| `--record-can` | Adds `can_frames[]`: virtual-timestamped CAN frames across all `can` networks | Inspecting J1939 or raw CAN bus frames |

For the full schema, limits, and manual-run usage, see [timeline.md](../timeline.md).

| To find | See |
|---|---|
| The keys of `scenario` in `run --json` | "Output" in [scenario.md](../scenario.md#output) |
| All arguments and exit codes | "Arguments and exit codes" in [simulation-config.md](../simulation-config.md#arguments-and-exit-codes) |
| The events of `serve [--once]` | [simulation-events.md](../simulation-events.md) |

## Disconnect an ECU from the bus

Every ECU has the input `ecu.connected`. Write `false` to it, and the ECU disconnects from all buses while it keeps running. Write `true` to reconnect it. With this, you can test whether the other ECUs detect that the ECU they communicate with is gone.

Here is `scenarios/engine_disconnect.yaml` without its comments. It disconnects Engine at 300 ms and checks that `dashboard.engine_lost` of Dashboard becomes true within 400 ms. Then it reconnects Engine and checks that the value returns to false within 200 ms.

<!-- examples/ecu_main/scenarios/engine_disconnect.yaml -->
```yaml
vehicle_sil_scenario: 2
name: engine disconnect
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Engine.ecu.connected: true }
  - expect: { Dashboard.dashboard.engine_lost: false }
    within_ms: 200
```

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/engine_disconnect.yaml
```

### Verify the disconnection

The exit code is 0, and the output contains this table:

<!-- scenario guide: run simulation.yaml --scenario scenarios/engine_disconnect.yaml, the result -->
```text
scenario scenarios/engine_disconnect.yaml (engine disconnect): passed, 4 of 4 steps passed

line  step                                                             result  at
9     set Engine.ecu.connected = false                                 ok      300 ms
11    expect Dashboard.dashboard.engine_lost eq true (within 400 ms)   ok      505 ms
13    set Engine.ecu.connected = true                                  ok      520 ms
14    expect Dashboard.dashboard.engine_lost eq false (within 200 ms)  ok      605 ms
```

The `line` column counts lines in the file including its comments.

The code of the Dashboard ECU does the detection; the scenario only reads its output. The Dashboard in this example sets `engine_lost` to true when it has not received the engine speed for 300 ms. Choose `within_ms` to match how long you allow the detection to take.

| To find | See |
|---|---|
| What keeps running inside an ECU while it is disconnected | "Disconnecting from the bus (`ecu.connected`)" in [internals/execution.md](../internals/execution.md#disconnecting-from-the-bus-ecuconnected) |
| How J1939 behaves on disconnect and reconnect | "Disconnect an ECU from the bus (`ecu.connected`)" in [j1939-guide.md](../j1939-guide.md#disconnect-an-ecu-from-the-bus-ecuconnected) |

### Choosing between `ecu.connected` and `LocalBench` fault injection

`ecu.connected` is designed for scenario tests, the Control API, and multi-process SIL Kit simulations. When you need per-frame CAN fault injection or raw frame/event injection, write a C++ test using `Simulation()` (`LocalBench`) and `vehicle_sil::testkit::faults`:

| Fault mechanism | Works in scenarios / SIL Kit? | What it controls |
|---|---|---|
| `ecu.connected` (boolean variable) | Yes (scenarios, Control API, GUI, multi-process SIL Kit, and `LocalBench`) | Connects/disconnects an entire ECU across all its CAN, LIN, and Ethernet buses while its steps keep running. |
| `LocalBench` + `vehicle_sil::testkit::faults` | No (in-process `Simulation()` / `LocalBench` C++ tests only) | Per-endpoint directional outages (`endpoint().add_outage()`), per-frame drop/duplicate/delay/failure (`endpoint().set_fault_injector()` with `can::FaultAction`), raw frame injection (`inject()`), and port error events (`endpoint().inject_event()`). |

See "Test an ECU" in [j1939-guide.md](../j1939-guide.md#test-an-ecu) and [examples/fault_injection/main.cpp](../../examples/fault_injection/main.cpp).

### Negative self-check: confirm CAN loss fails

A cross-ECU scenario can pass vacuously if it checks only sender-side variables or stops before the receiver timeout window. Verify the test by injecting `Engine.ecu.connected: false` at `at_ms: 0` (for example in `throttle_step.yaml`) — the run **must** fail (`exit 1`) because `Dashboard.dashboard.engine_speed` never receives the rise:

```yaml
# Negative check: inject Engine.ecu.connected: false at t = 0; MUST fail (exit 1)
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50, Engine.ecu.connected: false }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
```

## Stop and restart an ECU

Use `stop` and `start` when you want to test an ECU power cycle or process restart rather than a cable disconnect. Choose between process lifecycle (`stop`/`start`) and bus cuts (`ecu.connected`, `ecu.bus.<net>.*`, `faults:`) by what the real ECU does:

| Mechanism | Process & internal state | Access while inactive | Typical use |
|---|---|---|---|
| `stop` / `start` | Stops the ECU process and starts a new generation with fresh initial state (e.g., `Engine.engine.throttle` returns to `20`, `Engine.engine.speed` to `1200`). | Any direct read or write of the stopped ECU's variables is rejected (`[scenario-peer]`). | Power-cycle, reboot, and fresh-start recovery tests. |
| `ecu.connected: false` / `ecu.bus.<net>.*: false` / `faults:` | Keeps the ECU process running with its existing internal state and Control link; only bus traffic stops. | The ECU keeps reporting its own variables; assert a receiver's loss signal (`engine_lost: true`). | Bus unplug, harness fault, or one-way RX/TX drop tests. |

Here is [examples/ecu_main/scenarios/engine_restart.yaml](../../examples/ecu_main/scenarios/engine_restart.yaml) without its comments. It sets throttle to 60 %, confirms steady speed, stops `Engine`, checks that `Dashboard` detects the loss, restarts `Engine` as a new generation, verifies its fresh default state (`throttle: 20`, `speed: 1200`), and applies a new throttle to confirm recovery.

<!-- examples/ecu_main/scenarios/engine_restart.yaml -->
```yaml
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

Check and run it:

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/engine_restart.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/engine_restart.yaml
```

### Verify the stop and restart

`check` confirms all 8 steps statically with exit code 0:

<!-- scenario guide: check simulation.yaml --scenario scenarios/engine_restart.yaml, the end -->
```text
scenario scenarios/engine_restart.yaml (engine stop and restart): 8 steps

passed: 0 errors, 0 warnings, 0 notes
```

`run` exits with code 0. Because process exit and restart involve live OS lifecycle transitions, `stop`/`start` scenarios are outside strict cross-run virtual-time determinism — the exact `at` timestamps from `stop` onward vary slightly between runs, while the step order, fresh-state check (`throttle eq 20; speed eq 1200`), `passed, 8 of 8 steps passed`, and `not counted: restarted` in the traffic table stay consistent:

```text
scenario scenarios/engine_restart.yaml (engine stop and restart): passed, 8 of 8 steps passed

line  step                                                                                                                    result  at
9     set Engine.engine.throttle = 60                                                                                         ok      100 ms
11    expect Engine.engine.speed eq 2000; Dashboard.dashboard.engine_speed eq 2000; Dashboard.dashboard.engine_lost eq false  ok      1000 ms
16    stop Engine                                                                                                             ok      7625 ms
18    expect Dashboard.dashboard.engine_lost eq true (within 1200 ms)                                                         ok      7630 ms
20    start Engine                                                                                                            ok      13455 ms
22    expect Engine.engine.throttle eq 20; Engine.engine.speed eq 1200 (within 1400 ms)                                       ok      13460 ms
24    set Engine.engine.throttle = 80                                                                                         ok      13520 ms
26    expect Engine.engine.speed eq 2400; Dashboard.dashboard.engine_lost eq false; Dashboard.dashboard.engine_speed eq 2400  ok      14220 ms
```

Key rules for `stop` and `start`:

- Both `stop` and `start` take a literal ECU name (no `${param}` substitution) and behave as wait steps, so steps after them must use `after_ms` (or omit the time key), never `at_ms`.
- After `start`, conditions evaluate strictly against samples from the new generation — pre-stop cached values and `dither` overlays are cleared. Follow the initial-state check with a **new stimulus** (like `throttle: 80`) and verify both sender and receiver variables to prove TX/RX recovered rather than observing cached values.
- Under `--speed max`, `Dashboard.dashboard.engine_lost` may already be `true` when `stop: Engine` completes; prefer `expect: { Dashboard.dashboard.engine_lost: true } within_ms:` over `{ transition: rising }`.
- To wait for a restarted ECU to reach a target state before a conditional `set` (`if:`), express the intent with `wait_until` or `expect ... within_ms:` instead of a fixed cycle-dependent `after_ms` delay.
- `stop`/`start` require auto-assigned ports and advance virtual time across `--autonomous-late-join` while existing ECUs keep running.
- See "Starting and stopping an ECU (`start`, `stop`)" in [scenario.md](../scenario.md#starting-and-stopping-an-ecu-start-stop) for standby ECUs (`enabled: false`) and scope limits.

### Failure contrast: accessing a stopped ECU

Between `stop: Engine` and `start: Engine`, you cannot read or write any `Engine.*` variable. Try checking `stopped_access.yaml`:

<!-- scenario guide: stopped_access.yaml -->
```yaml
vehicle_sil_scenario: 2
name: stopped access
steps:
  - at_ms: 100
    stop: Engine
  - expect: { Engine.engine.speed: 0 }
    within_ms: 200
  - after_ms: 100
    start: Engine
```

```sh
vehicle_sil_launch check simulation.yaml --scenario stopped_access.yaml
```

`check` rejects it immediately (exit code 1) without starting the simulation:

<!-- scenario guide: check simulation.yaml --scenario stopped_access.yaml, the end -->
```text
error: stopped_access.yaml:6: cannot access Engine.engine.speed while its ECU is stopped [scenario-peer]

failed: 1 error, 0 warnings, 0 notes
```

To fix it, observe a running peer such as `Dashboard.dashboard.engine_lost: true` while `Engine` is stopped, and read or write `Engine.*` only after `start: Engine`.

## Repeat a cycle of steps

Use `repeat` to run the same relative-time sequence of steps a fixed number of times without duplicating YAML blocks. `repeat` is pre-expanded at load time, so its virtual timestamps, verdicts, and failure behavior are identical to writing the steps out by hand.

> [!NOTE]
> `repeat` was added after `v0.16.0-rc.1`. If you are running an older binary, probe support first as described in [Notes](#notes).

Here is [examples/ecu_main/scenarios/throttle_repeat.yaml](../../examples/ecu_main/scenarios/throttle_repeat.yaml) without its comments. It pulses `Engine.engine.throttle` to 50 % and back to 0 % three times, waiting for speed to rise and checking that it drops back each cycle.

<!-- examples/ecu_main/scenarios/throttle_repeat.yaml -->
```yaml
vehicle_sil_scenario: 2
name: throttle repeat
steps:
  - name: throttle pulse cycle
    at_ms: 0
    repeat: 3
    steps:
      - set: { Engine.engine.throttle: 50 }
      - wait_until: { Engine.engine.speed: { ge: 1700 } }
        timeout_ms: 500
      - set: { Engine.engine.throttle: 0 }
      - expect: { Engine.engine.speed: { le: 1000 } }
        within_ms: 200
```

Check and run it:

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_repeat.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_repeat.yaml
```

### Verify the repeated cycles

`check` reports `12 steps` (3 cycles × 4 steps) with exit code 0, and `run` exits with code 0:

<!-- scenario guide: run simulation.yaml --scenario scenarios/throttle_repeat.yaml, the result -->
```text
scenario scenarios/throttle_repeat.yaml (throttle repeat): passed, 12 of 12 steps passed

line  step                                                     result  at
11    set Engine.engine.throttle = 50                          ok      0 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      330 ms
14    set Engine.engine.throttle = 0                           ok      340 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      470 ms
11    set Engine.engine.throttle = 50                          ok      480 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      610 ms
14    set Engine.engine.throttle = 0                           ok      620 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      750 ms
11    set Engine.engine.throttle = 50                          ok      760 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok      890 ms
14    set Engine.engine.throttle = 0                           ok      900 ms
15    expect Engine.engine.speed le 1000 (within 200 ms)       ok      1030 ms
```

Key rules for `repeat`:

- **Relative timing only inside `repeat`**: absolute `at_ms` is rejected anywhere inside `repeat` (`[scenario-time]`). Put an optional `at_ms` or `after_ms` on the outer `repeat` step (applied once before cycle 1), and use `after_ms`, `after_steps`, or omitted timing (`after_ms: 0`) inside `steps:`.
- **Fixed positive count and budget**: `repeat` must be an integer `>= 1` (or `"${param}"` resolving to one). `repeat` and `template` share a maximum nesting depth of 16 and a maximum of 10,000 expanded steps. See "Repeating steps (`repeat`)" in [scenario.md](../scenario.md#repeating-steps-repeat).

### Failure contrast: a step inside `repeat` fails

When an expanded step inside `repeat` fails, the scenario stops at that exact expanded step and marks every remaining cycle `not run`. Tighten `within_ms: 200` to `within_ms: 80` and run the copy:

```sh
sed 's/within_ms: 200/within_ms: 80/' scenarios/throttle_repeat.yaml > repeat_fail.yaml
vehicle_sil_launch run simulation.yaml --scenario repeat_fail.yaml
```

The exit code is 1, and from `run:` on, the output is:

<!-- scenario guide: run simulation.yaml --scenario repeat_fail.yaml, from the line run: -->
```text
run: the simulation ran until the scenario was over (425 ms) and ended

scenario repeat_fail.yaml (throttle repeat): FAILED, 3 of 12 steps passed

line  step                                                     result   at
11    set Engine.engine.throttle = 50                          ok       0 ms
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  ok       330 ms
14    set Engine.engine.throttle = 0                           ok       340 ms
15    expect Engine.engine.speed le 1000 (within 80 ms)        FAILED   420 ms
11    set Engine.engine.throttle = 50                          not run  -
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  not run  -
14    set Engine.engine.throttle = 0                           not run  -
15    expect Engine.engine.speed le 1000 (within 80 ms)        not run  -
11    set Engine.engine.throttle = 50                          not run  -
12    wait_until Engine.engine.speed ge 1700 (timeout 500 ms)  not run  -
14    set Engine.engine.throttle = 0                           not run  -
15    expect Engine.engine.speed le 1000 (within 80 ms)        not run  -

participant  required  ended
Engine       yes       exit code 0
Dashboard    yes       exit code 0

traffic: J1939_CAN: 1 participant sent, 1 received (2 counted) (steps before 425 ms)

network    participant  sent  received
J1939_CAN  Engine          6         0
J1939_CAN  Dashboard       0         6

error: repeat_fail.yaml:15: expect Engine.engine.speed le 1000 (within 80 ms): not true at any time within 80 ms (from 340 ms to 420 ms): at the end Engine.engine.speed le 1000, but it was 1250 (its sample of 420 ms) [scenario-failed]

failed: 1 error, 0 warnings, 0 notes
```

Reading the failure: row 4 (`line 15` in cycle 1) failed at `420 ms` because speed was still `1250` rpm (`its sample of 420 ms`) instead of `le 1000`; cycles 2 and 3 (the remaining 8 expanded steps) stayed `not run`.

## Conditional writes (`if:` on `set`)

Use an optional `if:` guard on a `set` step when you want to write a value only if an ECU variable already meets a condition at that point in the run.

> [!NOTE]
> `if:` on `set` was added after `v0.16.0-rc.1`. Probe binary support first as described in [Notes](#notes).

Create `conditional_set.yaml`. At `100 ms`, `Engine.engine.speed` is still below `1700` rpm so the guard evaluates to `false` (no write is sent and throttle stays `50` %). At `500 ms`, speed has reached `1800` rpm so the guard evaluates to `true` and lowers throttle to `10` %:

<!-- scenario guide: conditional_set.yaml -->
```yaml
vehicle_sil_scenario: 2
name: conditional throttle guard
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 100
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 10 }
  - at_ms: 500
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 10 }
  - after_ms: 500
    expect: { Engine.engine.speed: 1000 }
```

```sh
vehicle_sil_launch check simulation.yaml --scenario conditional_set.yaml
vehicle_sil_launch run simulation.yaml --scenario conditional_set.yaml
```

### Verify the conditional write

Both commands exit with code 0. The result table records `ok` for both conditional steps and prints why line 6 was `false` right below the table (evaluated once against the latest sample strictly before boundary `95 ms`, namely `500` rpm at `90 ms`):

<!-- scenario guide: run simulation.yaml --scenario conditional_set.yaml, the result -->
```text
scenario conditional_set.yaml (conditional throttle guard): passed, 4 of 4 steps passed

line  step                                                            result  at
4     set Engine.engine.throttle = 50                                 ok      0 ms
6     set Engine.engine.throttle = 10 if Engine.engine.speed ge 1700  ok      100 ms
9     set Engine.engine.throttle = 10 if Engine.engine.speed ge 1700  ok      500 ms
12    expect Engine.engine.speed eq 1000                              ok      1000 ms
line 6 condition false (boundary 95 ms): condition not met: Engine.engine.speed was 500 at 90 ms (expected Engine.engine.speed ge 1700)
```

Key rules for `if:` on `set`:

- **`set` only (no `else:`)**: `if:` is allowed only on `set` steps (including inside `template`, `repeat`, or `parallel` branches). Attaching `if:` to a `template` call step or any non-`set` action (`expect`, `wait_until`, `ramp`, `wave`, `repeat`, `parallel`, `start`, `stop`), or using `any:` / `transition:` inside `if:`, is rejected by `check`.
- **Strict `< P` boundary and `at_ms > 0`**: `if:` reads the latest sample strictly before send boundary `P`, so `at_ms: 0` is rejected.
- **Fail-closed on missing evidence**: unobserved variables, missing `every_step` samples, disconnected/stopped ECUs, or post-restart gaps fail the step instead of silently evaluating to `false`.
- **When `false`**: no write is sent, the planned 0 ms duration is preserved, and the input's previous base value stays unchanged (so a later `ramp` or `wave` without `from`/`around` continues from the prior base). See "Conditional `set` (`if`)" in [scenario.md](../scenario.md#conditional-set-if).

### Failure contrast: `if:` at virtual time 0 ms

Try checking `conditional_set_at0.yaml`, which puts `if:` at `at_ms: 0`:

<!-- scenario guide: conditional_set_at0.yaml -->
```yaml
vehicle_sil_scenario: 2
name: conditional at zero
steps:
  - at_ms: 0
    if: { Engine.engine.speed: { ge: 1000 } }
    set: { Engine.engine.throttle: 10 }
```

```sh
vehicle_sil_launch check simulation.yaml --scenario conditional_set_at0.yaml
```

`check` rejects it with exit code 1 before starting anything:

<!-- scenario guide: check simulation.yaml --scenario conditional_set_at0.yaml, the end -->
```text
error: conditional_set_at0.yaml:5:9: if cannot be used at virtual time 0 ms: no earlier ECU sample exists before time 0; move the conditional set to a later time (at_ms or after_ms > 0) [scenario-time]

failed: 1 error, 0 warnings, 0 notes
```

## Detect single-step transitions (`transition:`)

Use `{ transition: changed | rising | falling }` in a standalone `expect` or `wait_until` step to detect a change between two consecutive real ECU samples (`prev` and `curr`, with no missing step between them).

> [!NOTE]
> `transition:` was added after `v0.16.0-rc.1`. Probe binary support first as described in [Notes](#notes).

Here is [examples/ecu_main/scenarios/edge_transitions.yaml](../../examples/ecu_main/scenarios/edge_transitions.yaml) without its comments. It disconnects `Engine`, waits for `Dashboard.dashboard.engine_lost` to transition `false -> true` (`rising`), reconnects `Engine`, checks `true -> false` (`falling`), raises throttle, and waits for `Dashboard.dashboard.engine_speed` to change (`changed`):

<!-- examples/ecu_main/scenarios/edge_transitions.yaml -->
```yaml
vehicle_sil_scenario: 2
name: edge transitions
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - wait_until:
      Dashboard.dashboard.engine_lost: { transition: rising }
    timeout_ms: 450
  - set: { Engine.ecu.connected: true }
  - expect:
      Dashboard.dashboard.engine_lost: { transition: falling }
    within_ms: 250
  - set: { Engine.engine.throttle: 60 }
  - wait_until:
      Dashboard.dashboard.engine_speed: { transition: changed }
    timeout_ms: 300
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/edge_transitions.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/edge_transitions.yaml
```

### Verify edge transitions

Both commands exit with code 0, and `run` reports all 6 steps passed:

<!-- scenario guide: run simulation.yaml --scenario scenarios/edge_transitions.yaml, the result -->
```text
scenario scenarios/edge_transitions.yaml (edge transitions): passed, 6 of 6 steps passed

line  step                                                                             result  at
7     set Engine.ecu.connected = false                                                 ok      300 ms
9     wait_until Dashboard.dashboard.engine_lost transition rising (timeout 450 ms)    ok      505 ms
12    set Engine.ecu.connected = true                                                  ok      520 ms
13    expect Dashboard.dashboard.engine_lost transition falling (within 250 ms)        ok      605 ms
16    set Engine.engine.throttle = 60                                                  ok      620 ms
17    wait_until Dashboard.dashboard.engine_speed transition changed (timeout 300 ms)  ok      705 ms
```

Key rules for `transition:`:

- **Types and operators**: `rising` (`false -> true`) and `falling` (`true -> false`) require a `bool` variable; `changed` checks exact `curr != prev` on finite values of any real ECU variable. There is no `unchanged` operator — to verify stability over a duration, use a value comparison (`eq` / `near`) with `hold_for_ms`.
- **Strict scope**: requires default `samples: every_step`, a single real ECU variable alone in a standalone `expect` or `wait_until` step (no built-in variables like `ecu.connected`, no `--derived` variables, no `hold_for_ms`, no `expect` beside `ramp`/`wave`, no `any:`, no `if:`).
- **Point `expect` vs `within_ms` / `wait_until`**: point `expect` requires a new sample at that exact ECU step timestamp and a prior sample; prefer `within_ms` or `wait_until` unless you intentionally assert a transition on one exact ECU step. See "Conditions" in [scenario.md](../scenario.md#conditions).

### Failure contrast: wrong type and missing prior sample

First, `transition_fail.yaml` applies `rising` to the integer variable `Engine.engine.speed`:

<!-- scenario guide: transition_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: transition type mismatch
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until:
      Engine.engine.speed: { transition: rising }
    timeout_ms: 500
```

```sh
vehicle_sil_launch check simulation.yaml --scenario transition_fail.yaml
```

`check` rejects it with exit code 1:

<!-- scenario guide: check simulation.yaml --scenario transition_fail.yaml, the end -->
```text
error: transition_fail.yaml:7:42: transition 'rising' requires a bool variable, and Engine.engine.speed is integer: use 'changed' or a value comparison [scenario-value]

failed: 1 error, 0 warnings, 0 notes
```

Second, `transition_point_fail.yaml` checks a point `expect` transition at `at_ms: 0`, where no prior sample exists yet:

<!-- scenario guide: transition_point_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: transition point miss
steps:
  - at_ms: 0
    expect:
      Dashboard.dashboard.engine_lost: { transition: rising }
```

```sh
vehicle_sil_launch run simulation.yaml --scenario transition_point_fail.yaml
```

`run` fails immediately at `0 ms` (exit code 1) with `no prior sample yet`:

<!-- scenario guide: run simulation.yaml --scenario transition_point_fail.yaml, the error -->
```text
error: transition_point_fail.yaml:4: expect Dashboard.dashboard.engine_lost transition rising: not true at 0 ms: Dashboard.dashboard.engine_lost transition rising, but there was no prior sample yet (first sample was false at 0 ms) [scenario-failed]
```

## Match any one of several conditions (`any:`)

Use single-layer `any:` in a standalone `expect` or `wait_until` step when a step should pass if **at least one** branch holds (for example, checking that a signal stays outside a deadband, or waiting for either of two ECUs to reach a threshold).

> [!NOTE]
> `any:` was added after `v0.16.0-rc.1`. Probe binary support first as described in [Notes](#notes).

Here is [examples/ecu_main/scenarios/speed_bounds_any.yaml](../../examples/ecu_main/scenarios/speed_bounds_any.yaml) without its comments. It waits until either `Engine` or `Dashboard` reaches `1700` rpm, holds outside `[1000, 1700]` for `100 ms`, ramps throttle down, and checks that speed falls to `le 1000` (or exceeds `2500`):

<!-- examples/ecu_main/scenarios/speed_bounds_any.yaml -->
```yaml
vehicle_sil_scenario: 2
name: speed bounds any
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until:
      any:
        - Engine.engine.speed: { ge: 1700 }
        - Dashboard.dashboard.engine_speed: { ge: 1700 }
    timeout_ms: 500
  - after_ms: 50
    expect:
      any:
        - Engine.engine.speed: { lt: 1000 }
        - Engine.engine.speed: { gt: 1700 }
    hold_for_ms: 100
  - ramp: { Engine.engine.throttle: { to: 0, over_ms: 200 } }
  - expect:
      any:
        - Engine.engine.speed: { le: 1000 }
        - Engine.engine.speed: { ge: 2500 }
    within_ms: 200
```

```sh
vehicle_sil_launch check simulation.yaml --scenario scenarios/speed_bounds_any.yaml
vehicle_sil_launch run simulation.yaml --scenario scenarios/speed_bounds_any.yaml
```

### Verify single-layer `any:`

Both commands exit with code 0, and `run` prints:

<!-- scenario guide: run simulation.yaml --scenario scenarios/speed_bounds_any.yaml, the result -->
```text
scenario scenarios/speed_bounds_any.yaml (speed bounds any): passed, 5 of 5 steps passed

line  step                                                                                                      result  at
9     set Engine.engine.throttle = 50                                                                           ok      0 ms
11    wait_until any(Engine.engine.speed ge 1700 or Dashboard.dashboard.engine_speed ge 1700) (timeout 500 ms)  ok      330 ms
16    expect any(Engine.engine.speed lt 1000 or Engine.engine.speed gt 1700) (for 100 ms)                       ok      490 ms
22    ramp Engine.engine.throttle to 0 over 200 ms                                                              ok      690 ms
23    expect any(Engine.engine.speed le 1000 or Engine.engine.speed ge 2500) (within 200 ms)                    ok      690 ms
```

Key rules for `any:`:

- **Single-layer, one comparison per branch**: `any:` must be the only key in standalone `expect:` or `wait_until:`, with a non-empty list where each item maps one variable to a constant or one comparison operator. Nested `any:`/`all:`/`not:`, sibling variable keys, multi-operator items (`{ ge: 10, le: 20 }`), `transition:`, `availability:`, `{ variable: ... }`, `if:`, `expect` beside `ramp`/`wave`, and `samples: as_sent` are rejected by `check`.
- **Every branch must be healthy**: a `true` branch **never** hides a disconnected/stopped ECU, missing `every_step` sample, `NaN`/`Inf`, or `Invalid` `--derived` value in another branch. See "Conditions" in [scenario.md](../scenario.md#conditions).

### Failure contrast: all `any:` branches are false

Create `any_fail.yaml`, where speed at `500 ms` is `1800` rpm — neither `< 1000` nor `> 2000`:

<!-- scenario guide: any_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: speed bounds any failure
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 500
    expect:
      any:
        - Engine.engine.speed: { lt: 1000 }
        - Engine.engine.speed: { gt: 2000 }
```

```sh
vehicle_sil_launch run simulation.yaml --scenario any_fail.yaml
```

The exit code is 1, and the `error:` line lists every branch with its line number and observed sample:

<!-- scenario guide: run simulation.yaml --scenario any_fail.yaml, the error -->
```text
error: any_fail.yaml:6: expect any(Engine.engine.speed lt 1000 or Engine.engine.speed gt 2000): not true at 500 ms: none of the any: conditions held: Engine.engine.speed lt 1000 (line 9), but it was 1800 (its sample of 500 ms); Engine.engine.speed gt 2000 (line 10), but it was 1800 (its sample of 500 ms) [scenario-failed]
```

**Avoiding false passes with `any:`:**
- Do not pair a ramp-down `any:` check with a broad window that matches a brief pass-through value, and do not write a tautological `any:` whose branch is already guaranteed by the preceding `wait_until` (for example, `wait_until: { speed: { ge: 1700 } }` followed immediately by `any: [speed: { lt: 1000 }, speed: { gt: 1600 }]`).
- Confirm with a negative mutation: changing `Engine.engine.throttle: 50` to `30` (steady `1400` rpm, inside `[1000, 1700]`) in `speed_bounds_any.yaml` must exit `1`.

## Use derived variable plugins (`--derived`)

When a static scenario needs stateful, multi-step, hysteresis, or cross-ECU computed signals without rebuilding `vehicle-sil`, declare a read-only `real` virtual participant with `--derived <manifest.json>` and authorize the compiled C99 shared library explicitly at `run` time with `--allow-derived-plugin <name>=<abs-path>`.

Choose the right layer before writing a plugin:

| Need | Preferred approach |
|---|---|
| Direct variable comparisons, `any:`, `transition:`, `repeat`, or `if:` on `set` | Plain YAML scenario |
| Reusable stateful / arithmetic / hysteresis read-only `real` signals inside static `run --scenario` and `--timeline` | Derived variable plugin (`--derived` + `--allow-derived-plugin`) |
| Adaptive control loops, arbitrary runtime branching, or cross-run sweeps | Python Control SDK (`vehicle_sil_control`, see [Read and write signals from outside](operate-signals.md)) |

### Minimal declarative check and authorization boundary

Declaration and native execution are strictly separated: `check --derived` validates the manifest and scenario against ECU schemas **without loading any shared library**, while `run --derived` refuses to start unless every declared plugin name is explicitly authorized via `--allow-derived-plugin <name>=<abs-path>`.

Create `derived_demo.json` and `derived_check.yaml`:

<!-- scenario guide: derived_demo.json -->
```json
{
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "plugin": "speed_gap",
      "participant": "Derived",
      "step_ms": 10,
      "trigger": "Engine.engine.speed",
      "inputs": ["Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
      "outputs": ["gap.rpm"]
    }
  ]
}
```

<!-- scenario guide: derived_check.yaml -->
```yaml
vehicle_sil_scenario: 2
name: derived check
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Derived.gap.rpm: { le: 50 } }
    within_ms: 200
```

Validate declaratively without loading native code (exit code 0):

```sh
vehicle_sil_launch check simulation.yaml --scenario derived_check.yaml --derived derived_demo.json
```

<!-- scenario guide: check simulation.yaml --scenario derived_check.yaml --derived derived_demo.json, the end -->
```text
scenario derived_check.yaml (derived check): 3 steps

passed: 0 errors, 0 warnings, 0 notes
```

### Failure contrast: running without `--allow-derived-plugin` or using `transition:`

Running `run --derived` without `--allow-derived-plugin` fails closed before starting any ECU (exit code 3):

```sh
vehicle_sil_launch run simulation.yaml --scenario derived_check.yaml --derived derived_demo.json
```

<!-- scenario guide: run simulation.yaml --scenario derived_check.yaml --derived derived_demo.json, the error -->
```text
error: simulation.yaml: cannot set up the simulation: derived plugin 'speed_gap' (instance 'speed_gap') is not authorized: pass --allow-derived-plugin speed_gap=<abs-path> [derived-unpermitted]
```

Derived outputs are read-only `real` variables: you can read them in `expect`, `wait_until`, `any:`, `if:`, and `--record`, but you cannot write to them (`[scenario-not-writable]`) or use them with `transition:` (`[scenario-transition-unsupported]`). Try checking `derived_transition.yaml`:

<!-- scenario guide: derived_transition.yaml -->
```yaml
vehicle_sil_scenario: 2
name: derived transition
steps:
  - wait_until: { Derived.gap.rpm: { transition: changed } }
    timeout_ms: 200
```

```sh
vehicle_sil_launch check simulation.yaml --scenario derived_transition.yaml --derived derived_demo.json
```

<!-- scenario guide: check simulation.yaml --scenario derived_transition.yaml --derived derived_demo.json, the end -->
```text
error: derived_transition.yaml:4:50: Derived.gap.rpm is a derived variable and cannot be used with transition (transition requires a real ECU variable) [scenario-transition-unsupported]

failed: 1 error, 0 warnings, 0 notes
```

For building and running a full C99 plugin with `--allow-derived-plugin <name>=<abs-path>` (using the packaged header `include/vehicle_sil/scenario/derived_plugin_v1.h` via `-Itools/current/include` and manifest schema `schema/derived.schema.json`), see [derived-plugins.md](../derived-plugins.md) and [examples/derived_plugin](../../examples/derived_plugin). During `--timeline` runs, previously observed derived series record `derived_invalid` in `series[].gaps` whenever a dependency becomes unavailable.

## Wait, hold, missing values, and skipped steps

### Choosing `wait_until`, `within_ms`, and `hold_for_ms`

| Form | What it checks | When it decides | Failure code |
|---|---|---|---|
| `wait_until` + `timeout_ms` | Waits for a precondition to become true at least once in `[T, T + timeout_ms]`. | Advances on the first matching sample; fails at `T + timeout_ms` if unmet. | `[scenario-timeout]` |
| `expect` + `within_ms` | Checks that a response becomes true at least once in `[T, T + within_ms]`. | Passes on the first matching sample; fails at `T + within_ms` if unmet. | `[scenario-failed]` |
| `expect` + `hold_for_ms` | Checks that a condition holds on **every** sample in closed `[T, T + hold_for_ms]`. | Fails immediately on the first sample that breaks the condition; passes at `T + hold_for_ms`. | `[scenario-failed]` |
| Bare `expect` (no window) | Checks the single sample at virtual time `T`. | Decides at `T`. | `[scenario-failed]` |

Compare a `wait_until` timeout with a `hold_for_ms` violation. First, `wait_timeout.yaml` gives `wait_until` only `200 ms` when `Engine` needs `330 ms`:

<!-- scenario guide: wait_timeout.yaml -->
```yaml
vehicle_sil_scenario: 2
name: wait timeout
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 200
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario wait_timeout.yaml
```

The exit code is 1, and the finding reports `[scenario-timeout]` at `200 ms`:

<!-- scenario guide: run simulation.yaml --scenario wait_timeout.yaml, the error -->
```text
error: wait_timeout.yaml:5: wait_until Engine.engine.speed ge 1700 (timeout 200 ms): timed out at 200 ms (200 ms after 0 ms): Engine.engine.speed ge 1700, but it was 1050 (its sample of 200 ms) [scenario-timeout]
```

Next, `hold_fail.yaml` starts `hold_for_ms: 100` for `near: 1800, tolerance: 10` right after `wait_until: ge 1700` without letting the speed settle first:

<!-- scenario guide: hold_fail.yaml -->
```yaml
vehicle_sil_scenario: 2
name: hold failure
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.yaml --scenario hold_fail.yaml
```

Unlike `within_ms` (which waits until the deadline), `hold_for_ms` fails immediately at `340 ms` — the first sample inside `[340 ms, 440 ms]` where speed is `1750` instead of `1790..1810`:

<!-- scenario guide: run simulation.yaml --scenario hold_fail.yaml, the result -->
```text
scenario hold_fail.yaml (hold failure): FAILED, 2 of 3 steps passed

line  step                                                              result  at
4     set Engine.engine.throttle = 50                                   ok      0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok      330 ms
7     expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms)  FAILED  340 ms
```

<!-- scenario guide: run simulation.yaml --scenario hold_fail.yaml, the error -->
```text
error: hold_fail.yaml:7: expect Engine.engine.speed near 1800 (tolerance 10) (for 100 ms): not true for 100 ms (from 340 ms to 440 ms): at 340 ms Engine.engine.speed near 1800 (tolerance 10), but it was 1750 (its sample of 340 ms) [scenario-failed]
```

### Missing, unobserved, disconnected, and stopped values

Missing or unavailable data is **never** treated as passing a condition:

| Situation | What happens | Finding code |
|---|---|---|
| No sample has arrived yet for the variable | Every condition (including `ne`) evaluates to false (`it had no value yet`). | `[scenario-failed]` or `[scenario-timeout]` |
| A watched ECU drops or skips per-step samples (`samples: every_step`) | The scenario does not silently pass: it is refused before starting or ends `incomplete`. | `[scenario-not-observed]`, `[scenario-missing-sample]`, or `[scenario-first-step-unobserved]` |
| A Control peer disconnects (`PeerDisconnected`) | Cached pre-disconnect values are invalidated (`participant '<name>' disconnected at <t> ms`); checks never pass on stale values. | `[scenario-failed]` or `[scenario-timeout]` |
| An ECU is stopped via `stop: <ECU>` | Direct reads/writes on that ECU are rejected until `start: <ECU>`. | `[scenario-peer]` |

See "Values that conditions see" in [scenario.md](../scenario.md#values-that-conditions-see) and "Disconnected Control peers (`PeerDisconnected`)" in [scenario.md](../scenario.md#disconnected-control-peers-peerdisconnected).

### Skipped steps (`absent: true` and variant-disabled ECUs)

A step is `skipped` **only** when the configuration explicitly marks a variable `absent: true` in its variable map or disables that ECU in the selected variant (`enabled: false` in `variants`). It is never triggered by missing runtime samples or a stopped ECU.

Using `simulation.variants.yaml` from Step 6, run `optional_dashboard.yaml` under `--variant engine_only` (where `Dashboard` is disabled):

<!-- scenario guide: optional_dashboard.yaml -->
```yaml
vehicle_sil_scenario: 2
name: optional dashboard
steps:
  - set: { Engine.engine.throttle: 50 }
  - wait_until: { Engine.engine.speed: { ge: 1700 } }
    timeout_ms: 500
  - expect: { Dashboard.dashboard.engine_speed: { ge: 1700 } }
    within_ms: 200
  - expect: { Engine.engine.speed: { near: 1800, tolerance: 50 } }
    hold_for_ms: 100
```

```sh
vehicle_sil_launch run simulation.variants.yaml --variant engine_only --scenario optional_dashboard.yaml
```

The exit code is 0. `check` logs a `[scenario-step-skipped]` note, and the result table shows `3 of 4 steps passed, 1 skipped` with the reason right below the table:

<!-- scenario guide: run simulation.variants.yaml --variant engine_only --scenario optional_dashboard.yaml, the result -->
```text
scenario optional_dashboard.yaml (optional dashboard): passed, 3 of 4 steps passed, 1 skipped

line  step                                                              result   at
4     set Engine.engine.throttle = 50                                   ok       0 ms
5     wait_until Engine.engine.speed ge 1700 (timeout 500 ms)           ok       330 ms
7     expect Dashboard.dashboard.engine_speed (within 200 ms)           skipped  -
9     expect Engine.engine.speed near 1800 (tolerance 50) (for 100 ms)  ok       450 ms
line 7 skipped: participant 'Dashboard' is not in the variant engine_only (enabled: false in that variant)
```

If one step mixes a present variable and an absent variable, `check` warns with `[scenario-mixed-absent]` (failing under `--strict`). If every checking step in a scenario is skipped, `check` warns with `[scenario-nothing-checked]`. See "Skipping steps that use an absent variable" in [scenario.md](../scenario.md#skipping-steps-that-use-an-absent-variable).

## Replay to an end time and hand over to manual control

When you want a scenario to keep running after its last `set` or check — for example, a scenario recorded from an interactive run so that downstream ECUs like `Dashboard` finish reacting to the final `Engine.engine.throttle` write — set `end_ms` at the top level instead of adding dummy `set` or always-true `expect` steps:

```yaml
vehicle_sil_scenario: 2
name: throttle replay
end_ms: 1500
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 400
    set: { Engine.engine.throttle: 20 }
```

- Running `vehicle_sil_launch run simulation.yaml --scenario replay.yaml` advances virtual time cleanly to `end_ms` (1500 ms) and stops. Scenarios without `end_ms` keep ending as soon as their steps complete. See "End time (`end_ms`)" in [scenario.md](../scenario.md#end-time-end_ms).
- To replay those initial steps and then continue testing interactively on the **same Run** (preserving ECU internal state and virtual time), pass a run request file with `"after_scenario": "pause"` together with `--control` (or `--stdin-commands`):

```json
{
  "vehicle_sil_run_request": 1,
  "scenario": "replay.yaml",
  "after_scenario": "pause"
}
```

```sh
vehicle_sil_launch run simulation.yaml --request replay.request.json --control 0
```

While the scenario replays, writes from Control API clients are refused (`scenario-running`). Once all steps pass and `end_ms` is reached, the launcher pauses at `1500 ms` (`handed_over: true` in `state`) and unlocks writes on that same Run, so you can write new values, `step`, or `resume` as in [Read and write signals from outside](operate-signals.md). On failure, `incomplete`, or default `"after_scenario": "stop"`, writes stay locked and the run ends. See "Runs with a scenario (`--scenario`)" in [simulation-run.md](../simulation-run.md#runs-with-a-scenario---scenario) and "While a scenario runs" in [control-api.md](../control-api.md#while-a-scenario-runs).

## Pitfalls

The values that a scenario sees are the samples of the ECUs. In a run with a scenario, an ECU whose values the scenario reads sends one after every ECU step. The first 2 rows of this table apply only to a scenario with `samples: as_sent`, which takes the samples every `sample_period` of each ECU (10 ms of virtual time by default); see "How often the ECUs send their values" in [scenario.md](../scenario.md#how-often-the-ecus-send-their-values-samples).

| Symptom | Cause | Fix |
|---|---|---|
| An `expect` right after a `set` (at the same virtual time) fails on a downstream ECU's output | `expect` without `within_ms` checks only the sample taken at `T`, before the next CAN/LIN frame propagation or downstream ECU step. | Use `expect` with `within_ms` or `wait_until` when checking a downstream ECU reaction. |
| An `expect` with `hold_for_ms` fails at `T + hold_for_ms` with the value written by the next `set` step | `hold_for_ms` checks the closed interval `[T, T + hold_for_ms]`, while a following `set` without `after_ms` (`after_ms: 0`) runs at `T + hold_for_ms` and applies before sampling. | Add `after_ms` of at least one ECU step (e.g. `after_ms: 10`) on the `set` step after `hold_for_ms` (see the example below). |
| With `samples: as_sent`, an `expect` at the same time as a `set` sees the value from before the `set`, and fails | The ECU step that starts at that time may not take a sample. | Remove `samples: as_sent`, or use an `expect` with `within_ms` to check that the value was applied. |
| With `samples: as_sent`, a short pulse is not seen, with either `within_ms` or `hold_for_ms` | A value that changes and changes back between 2 samples does not appear in the condition. | Remove `samples: as_sent`, so that the ECU sends a sample after every ECU step. |
| The run fails before the first step with `scenario-not-observed` | An ECU whose values the scenario reads sends them less often than its step: its executable does not accept `--sample-every-step`, or says that it does and does not follow it (an executable that makes its own control agent). The finding message says which. | Build the executable again with this vehicle-sil, or make it send its values after every step (`sample_period` 0). If you cannot, write `samples: as_sent` at the top of the scenario. |
| An `after_ms` after a wait step does not match the time counted from the `at` in the table | A wait step ends a little after the time of the sample in which the condition held (`at`). | Leave a margin in the times. For how the time is decided, see "Timing" in [scenario.md](../scenario.md#timing). |
| `wait_until` + `expect` or `within_ms` passes even when the first `active` sample after recovery holds a stale value | A wait step passes on `t` (`at`) and ends at `P + time_step_ms` (`end`), so an immediate `expect` runs after `t`; `within_ms` accepts any later sample in the window. | Check at a fixed `at_ms` (without `within_ms`) when recovery time is known, or inspect `--timeline` `inactive -> active` with [examples/first_cycle_recovery](../../examples/first_cycle_recovery); see [Wait steps and checking the first active sample after recovery](../scenario.md#wait-steps-and-checking-the-first-active-sample-after-recovery). |
| `--scenario cannot be used with --start-paused` (exit code 4) | A scenario itself writes the values at time 0 when it runs. | Remove `--start-paused`. |
| A client connected with `--control` cannot write values while a scenario runs | While a scenario runs, a client cannot write: a write that is not in the scenario file would change the result. It can read, wait, pause, step and stop (pausing and stepping do not change the result). | To write after replay passes, use `"after_scenario": "pause"` in a `--request` file; or to write interactively from the start, use [Read and write signals from outside](operate-signals.md). |
| The variables of a participant cannot be used in a scenario | The variables of a disabled participant, a participant with `describe: false` and a participant that runs in real time cannot be used. | See "Incompatible options and limitations" in [scenario.md](../scenario.md#incompatible-options-and-limitations). |

For the rules of samples, see "Values that conditions see" in [scenario.md](../scenario.md#values-that-conditions-see).

When changing a watched state right after `hold_for_ms`, place at least one ECU step between the end of the hold and the `set`:

```yaml
  - expect: { Engine.engine.throttle: 50 }
    hold_for_ms: 100
  - after_ms: 10   # at least one ECU step so T + 100 samples 50 before changing it
    set: { Engine.engine.throttle: 0 }
```

## Notes

If you use a different version of `vehicle_sil_launch`, the `features` in the output of `vehicle_sil_launch version --json` tell you what it supports.

| `features` value | Feature |
|---|---|
| `scenario` | `--scenario` |
| `scenario-wave` | The `wave` step |
| `scenario-motion-expect` | `expect` beside `ramp` and `wave` |
| `scenario-points-file` | `points` from a CSV file |
| `scenario-end-ms` | Top-level `end_ms` |
| `scenario-handover` | `"after_scenario": "pause"` manual handover |
| `check-scenario-only` | `check --scenario-only` standalone syntax probe without `simulation.yaml` |

Some newer YAML keys — such as `repeat`, `if:` on `set`, `transition:`, and single-layer `any:` added after `v0.16.0-rc.1` — do not add a separate `features` entry in `version --json`. To confirm what an installed binary accepts before using newer syntax or CLI options (such as `--derived`), check `vehicle_sil_launch check --help` and probe the keyword directly with `check --scenario-only`:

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

Exit code `0` confirms the syntax is supported; exit code `1` with `unknown-key` or `scenario-variable` means the binary predates that feature. See "Launcher feature names (`features`)" in [scenario.md](../scenario.md#launcher-feature-names-features).

### Rerunning failures, continuous runs, and reading comparisons

- **Rerun a selected failure cleanly**: Save the original scenario/config, variant, effective arguments, and external dependencies. Rerun the selected case in a **new Run** with a **new output directory** so original results and recordings are never overwritten. Machine callers (especially on Windows) should invoke `rerun_args` directly (`subprocess.run([launcher, *args], shell=False)`) from the original working directory; `rerun_command` is POSIX shell display only. `rerun_args` prefixes `./` only to relative config paths starting with `-` right after `"run"` (no trailing `["--", "<config>"]`), while inserting extra options right after `"run"` stays compatible with legacy `["--", "<config>"]` reports.
- **Continuous batch testing**: Continue after a normal `FAIL` only after confirmed cleanup (no `reap_unconfirmed`) and launcher readiness: `launcher_ends is False`, `active_run_id is None`, `launcher_allowed["run"]["ok"] is True`, and `launcher_state in ("ready", "unprepared")` (`"ready"` after `prepare()` on a hot-eligible config, `"unprepared"` without `prepare()`; reject `"cold_only"`, `"contaminated"`, `"running"`, `"ending"`, `"preparing"`, and `"ended"`). Never treat an unknown outcome or unconfirmed cleanup as success, never carry an unconfirmed resource into the next case, and exit non-zero on failure, error, inconclusive, or unstarted cases. Continuing within the same surviving Run (after scenario end and exclusive-control release) differs from starting an independent new Run: already-issued writes may still arrive late, and an earlier `FAIL` remains on that Run even if a follow-up scenario passes.
- **Reading comparisons (`timeline diff` / `diff_timelines()`)**: CLI `timeline diff` exit code `0` means the comparison completed — not that either run passed (unchanged). `diff.identical == true` means compared targets matched — not that either run passed, not that physical samples exist at every timestamp, and not proof of a common root cause. Always verify both run outcomes, pre-declared required variables (with at least one effective comparison target remaining after wall-clock exclusion), full coverage across any required `[from_ms, to_ms]` interval, missing/dropped data, expected total sample counts (when required), `active` availability only for series requiring it, and independently expected observations; missing required diagnostic observations, zero effective comparison targets, or incomplete strict sample proofs mean `INCONCLUSIVE`, not `PASS`. Timeline `sampled` series use change-point compression even with `samples="every_step"` — do not infer interval sample counts from `points`/`window.total` or whole-run `samples`; use validated `Sample`, scenario decision evidence (`sample_ms`), or independent ECU logs for exact timestamps/counts.
- **Runnable examples and dependencies**: `Serve`/`Launch` wrappers and offline JSON-only `Timeline` run under `python -S` (stdlib-only); gRPC loads only on `control()`, and the native CAN library loads lazily for `.canlog` queries.
  - [examples/launch_control/continuous_cases.py](../../examples/launch_control/continuous_cases.py) — resident `Serve` batch runner with cleanup/readiness gating and CI-safe exit codes (`python -S` safe).
  - [examples/launch_control/rerun_and_compare.py](../../examples/launch_control/rerun_and_compare.py) — single failed-case rerun from `test --json` and R05 comparison / observation-signature checks (`python -S` safe).
  - [examples/launch_control/parallel_and_control.py](../../examples/launch_control/parallel_and_control.py) — fixed-time `parallel` scenarios (static + dynamic) combined with `Launch` + `Control` (`sample`, `step_until`).

## What to read next

- Look up the scenario format, timing, results and finding codes: [scenario.md](../scenario.md)
- Assert directly on Raw CAN / J1939 bus messages and decoded signals (`codecs`, `expect_can`, `match: first` vs. `match: any`): [CAN and J1939 assertions (`codecs`, `expect_can`)](../scenario.md#can-and-j1939-assertions-codecs-expect_can)
- Check values interactively while you change them, and pause and step time: [Read and write signals from outside](operate-signals.md)
- Run your ECU with ECUs that other people built: [Integrate and run several ECUs](integrate-ecus.md)
