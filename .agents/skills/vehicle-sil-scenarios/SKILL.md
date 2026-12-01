---
name: vehicle-sil-scenarios
description: >-
  Author, validate, and run vehicle-sil simulation configurations (simulation.yaml)
  and YAML test scenarios (vehicle_sil_scenario: 1). Use when creating or editing
  scenarios, discovering ECU variables and ranges via check --json, running single
  scenarios or batch test suites, or choosing between YAML scenarios, Control CLI,
  and Python Code Mode.
---

# Vehicle-SIL Scenarios and Configuration

Write and verify deterministic `vehicle-sil` simulations and YAML scenarios using a strict discover → author → check → run loop. Never guess participant names, variable names, ranges, or enum labels—query them from the target ECUs first.

## 1. Choose the execution surface

| Task | Preferred surface | Why |
|---|---|---|
| Deterministic regression tests, CI suites, multi-variant / multi-case matrices | YAML scenario (`vehicle_sil_launch run --scenario` / `test`) | Checked statically against ECU `--describe`, reproducible, works with `--timeline`. |
| Quick one-off inspection or manual nudge on a live `--control` run | Control CLI (`python -m vehicle_sil_control ... --json`) | Zero boilerplate for ad-hoc `peers`, `show`, `snapshot`, `set`, `step`. |
| Adaptive loops, branching logic, sweeps, or custom assertions across runs | Python SDK Code Mode (`Launch` / `Serve` + `Control`, see `vehicle-sil-probe`) | Full control over `SimTime`, `write_and_apply`, `step_until`, and offline `Timeline`. |

## 2. Discover schemas before writing YAML

Run `check --json` on the simulation configuration before writing or editing any scenario. If the configuration defines `variants:`, pass `--variant <name>`.

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --variant medium --json
```

From Python (stdlib-only, `python -S` safe):

```python
from vehicle_sil_control import check_config

res = check_config("vehicle_sil_launch", "simulation.yaml")  # add variant=... if needed
assert res.ok, res.findings
for var in res.variables(include_builtin=False):
    print(var)  # participant, name, type, causality, min, max, unit, items, initial
```

Use `res.variables(participant="Engine", writable=True)` to list only writable variables. Inspect these fields from `participants[].variables[]`:

- Full variable reference in YAML: `<participant>.<variable>` (for example, `Engine.engine.throttle`).
- `causality`:
  - `input`: writable at any time via `set`, `ramp`, `wave`, or `dither`, and readable in conditions.
  - `parameter`: writable **only** with `set` at `at_ms: 0` (applied before step 0), readable anytime.
  - `output`: read-only (conditions and `--record` only).
- `type`, `min`, `max`, `items` (for enums), `unit`, and `initial`: match types and bounds exactly.
- `networks[]` and `time_step_ms`: confirm bus names (`kind: can|lin|ethernet`) and controller step grid.

## 3. Author configuration and scenario YAML

### Minimal simulation configuration (`vehicle_sil_simulation: 2`)

```yaml
# yaml-language-server: $schema=schema/simulation.schema.json
vehicle_sil_simulation: 2
networks:
  - name: J1939_CAN
    kind: can
participants:
  - name: Engine
    command: [bin/engine_ecu]
    step_ms: 10
  - name: Dashboard
    command: [bin/dashboard_ecu]
    step_ms: 5
```

### Scenario structure (`vehicle_sil_scenario: 1`)

```yaml
# yaml-language-server: $schema=../schema/scenario.schema.json
vehicle_sil_scenario: 1
name: throttle step
params: { target_throttle: 50, min_rpm: 1700 }
steps:
  - name: apply throttle
    at_ms: 0
    set: { Engine.engine.throttle: "${target_throttle}" }
  - name: wait for engine rise
    wait_until: { Engine.engine.speed: { ge: "${min_rpm}" } }
    timeout_ms: 500
  - name: hold steady speed
    after_ms: 50
    expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }
    hold_for_ms: 100
  - name: dashboard receives speed
    expect: { Dashboard.dashboard.engine_speed: { ge: "${min_rpm}" } }
    within_ms: 200
  - name: release throttle
    ramp: { Engine.engine.throttle: { to: 0, over_ms: 200 } }
  - name: speed drops
    expect: { Engine.engine.speed: { le: 1000 } }
    within_ms: 100
```

| Step action | Required / common keys | Notes |
|---|---|---|
| `set` | `set: { P.v: val }` | Immediate value write at step start time. |
| `ramp` | `ramp: { P.v: { to: val, over_ms: ms, from?: val } }` | Linear sweep (integer/real); may include an `expect` checked over the ramp. |
| `wave` | `wave: { P.v: { <shape>: {...}, around: val, for_ms: ms } }` | Periodic input waveform; may include an `expect`. |
| `dither` | `dither: { P.v: { <shape>: {...} } \| none }` | Overlays or removes dither (or declare globally under top-level `inputs:`). |
| `wait_until` | `wait_until: { P.v: cond }`, `timeout_ms: ms` | Advances as soon as all conditions hold; fails on timeout. |
| `expect` | `expect: { P.v: cond }`, optional `within_ms` or `hold_for_ms` | Bare `expect` checks one instant; `within_ms` passes on first match; `hold_for_ms` requires every sample in `[T, T + hold_for_ms]` to hold. |
| `template` | `template: path.yaml`, `params: { ... }` | Expands a `vehicle_sil_scenario_template: 1` file. |

Condition operators: bare value (equality), `eq`, `ne`, `ge`, `le`, `gt`, `lt`, and `near` with `tolerance`. Any operator can compare against another runtime signal via `{ variable: P.other }`.

Top-level reuse keys: `only: [variantA, ...]` restricts variants; `cases: { low: { params: {...} }, high: { params: {...} } }` defines named cases; `end_ms` holds until a fixed virtual time after all steps pass.

## 4. Validate, run, and test loop

Always validate with `check --json` before running:

```sh
# 1. Static + ECU --describe validation (no simulation started)
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json

# 2. Single scenario run (bound wall-clock time with --timeout-ms)
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml \
  --speed max --timeout-ms 30000 --json

# 3. Full suite (all variants x scenarios x cases)
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json
```

Inspect the command-specific JSON keys:

- `check --json`: `result`, `errors`, `warnings`, `findings[]` (no top-level `ok`).
- `run --json`: `result`, `ok`, `end`, `findings[]`, `scenario.steps[].failure`, `end_detail`.
- `test --json`: `result`, `passed`, `failed`, `skipped`, `runs[]` (each entry's `run` holds `run --json` fields), `findings[]`.

Each entry in `findings[]` includes `severity`, `code`, `file`, `line`, and a fix hint in `message` (close variable/network names are suggested automatically). Pass `--strict` to treat warnings as errors.

When a run or test fails, switch to the `vehicle-sil-debug` workflow to inspect `failure` / `end_detail` / `rerun_args` and slice a targeted `--timeline` instead of guessing or dumping raw files.

## 5. Common pitfalls

- **Serial chaining of `within_ms` / `after_ms`**: A step with neither `at_ms` nor `after_ms` starts at `after_ms: 0` (the end of the previous step), not at `t = 0`.
- **Hexadecimal syntax**: Unquoted unsigned hex (`0x1F`) is allowed for integer/enum values and parameters; quoting `"0x1F"` makes it a string error. Real values, times, and tolerances must be decimal.
- **Variants and cases**: Configs with `variants:` require `--variant` on `check`/`run`; scenarios with `cases:` require `--case` on `check`/`run`. `test` runs every variant × case automatically unless filtered with `--variant` / `--case`.
- **Manual participants in `test`**: `test` rejects enabled `manual: true` participants (exit code 4). Pass `--disable <name>` or run scenarios individually with `run --scenario`.
- **External bridges lock time**: Runs with `--connect` or an enabled `role: bridge` participant default to `--time-policy realtime` (`speed: 1`) and reject `--speed max`, `--start-paused`, or `--after-scenario pause` unless `--time-policy free` is passed explicitly.
- **Stop-time grid**: When `time_step_ms` is fixed in `simulation.yaml`, `--stop-at-ms` must lie on that step grid (`stop-not-on-step`).
