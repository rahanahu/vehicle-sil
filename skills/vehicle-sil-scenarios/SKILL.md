---
name: vehicle-sil-scenarios
description: >-
  Author, validate, and run vehicle-sil simulation configurations (vehicle_sil_simulation: 3)
  and YAML test scenarios (vehicle_sil_scenario: 2), including ECU process stop/start,
  load-time repeat cycles, conditional set (if:), single-step transitions (transition:),
  single-layer OR (any:), derived variable plugins (--derived / --allow-derived-plugin),
  wait_until/within_ms/hold_for_ms assertions, Raw CAN and J1939 assertions (expect_can,
  codecs / vehicle_sil_codec: 1, can_evidence), selective CAN faults, and per-bus ECU gates
  (ecu.bus.<net>.{connected,tx,rx}). Use when creating or editing scenarios, probing target
  binary capabilities or ECU/built-in variables via check, running single scenarios or batch
  test suites, or choosing between YAML scenarios, derived plugins, Control CLI, and Python Code Mode.
---

# Vehicle-SIL Scenarios and Configuration

Write and verify deterministic `vehicle-sil` simulations and YAML scenarios using a strict discover → author → check → run loop. Never guess participant names, variable names, ranges, or enum labels—query them from the target ECUs first.

## 1. Choose the execution surface

| Task | Preferred surface | Why |
|---|---|---|
| Deterministic regression tests, CI suites, multi-variant / multi-case matrices | YAML scenario (`vehicle_sil_launch run --scenario` / `test`) | Checked statically against ECU `--describe`, reproducible, works with `--timeline`. |
| Reusable stateful, hysteresis, or cross-ECU computed read-only `real` signals inside static `run --scenario` | Derived variable plugin (`--derived <manifest.json>` + `--allow-derived-plugin <name>=<abs-path>`) | Declarative `check` loads no library; explicit `run` authorization; outputs work in `expect`, `wait_until`, `any:`, `if:`, and `--timeline`. |
| Quick one-off inspection or manual nudge on a live `--control` run | Control CLI (`tools/current/bin/vehicle-sil-control ... --json`; in a source checkout without packaged tools, `PYTHONPATH=python python3 -S -m vehicle_sil_control` for offline commands or `uv run python -m vehicle_sil_control` for live gRPC) | Zero boilerplate for ad-hoc `peers`, `show`, `snapshot`, `set`, `step`, and live `can` / `j1939` (`--codec`) inspection. |
| Adaptive loops, general branching (`else:`, conditional non-`set` actions), sweeps, or custom cross-run assertions | Python SDK Code Mode (`Launch` / `Serve` + `Control`, see `vehicle-sil-probe`) | Full control over `SimTime`, `c.write(updates=..., step=...)`, `c.sim.*`, `step_until`, and offline `Timeline`. |
| Custom browser operator panels, screens, or Node.js GUI client tools | `vehicle-sil-gui` + `@vehicle-sil/gui-client` (see `vehicle-sil-gui`) | Reuses `<vsil-*>` parts, `Front`, `ManualInputs`, and `stepAndRead` with CSP-safe delivery. |

**YAML scenario scope & hard limits (never invent unsupported syntax):**
- **Use plain YAML (`vehicle_sil_scenario: 2`)** for deterministic step sequences (`set` with optional `if:` guard, `ramp`, `wave`, `dither`, `wait_until`, `expect` with `within_ms`/`hold_for_ms`, single-variable consecutive-sample `{ transition: changed | rising | falling }`, single-layer `{ any: [...] }`, `expect_can`), fixed-count relative-time cycles (`repeat`), fixed-time `parallel` branches, parameterized `template`/`cases`/`only`, ECU power-cycles (`stop`/`start`), and bus cuts (`ecu.connected`, `ecu.bus.<net>.*`, `faults:`).
- **Explicitly unsupported boundaries (rejected by `check` — never emit):**
  - `if:` is supported **only** on `set` steps (including `set` inside `template`, `repeat`, or `parallel` branches). Never attach `if:` to a `template:` call step, `repeat`, `parallel`, `ramp`, `wave`, `expect`, `wait_until`, `dither`, `expect_can`, `start`, or `stop`; there is **no `else:`** key, **no `at_ms: 0`** on conditional `set`, and **no `any:` or `transition:`** inside `if:`.
  - `transition:` supports only `changed | rising | falling` — there is **no `unchanged`** operator (use value comparisons + `hold_for_ms` for duration stability). Never combine `transition:` with `any:`, `hold_for_ms`, `expect` beside `ramp`/`wave`, `if:`, built-in variables (`ecu.connected`), `--derived` variables, `samples: as_sent`, or `rising`/`falling` on non-`bool`.
  - `any:` is single-layer only in standalone `expect`/`wait_until` under `samples: every_step`: no nested `any:`/`all:`/`not:`, no sibling variable keys, no empty `any: []`, no multi-operator items (`{ ge: 10, le: 20 }`), no `{ variable: ... }` or `availability:` or `transition:` inside `any:`, and no `any:` inside `if:` or beside `ramp`/`wave`.
  - No inline arithmetic/expressions in YAML (use a `--derived` plugin for reusable static read-only `real` signals, or Python SDK Code Mode for arbitrary expressions, unbounded `while` loops, `else:` branching, or dynamic `${param}` in step keys / `start`/`stop` ECU names).

## 2. Probe binary capabilities and discover schemas before writing YAML

### Pre-flight target binary capability check

Before generating `repeat`, `if:` on `set`, `transition:`, single-layer `any:`, or `--derived` against an installed binary, verify what that binary actually supports. **`v0.16.0-rc.1` does NOT support `repeat`, `if:` on `set`, `transition:`, `any:`, or `--derived`**, and `version --json`'s `features[]` array alone does not distinguish those post-`rc.1` YAML keywords from `v0.16.0-rc.1`:

```sh
# 1. Inspect version and named features[] (e.g., check-scenario-only, faults, scenario-availability)
vehicle_sil_launch version --json

# 2. Confirm accepted CLI options (e.g., --derived, --scenario-only) before passing optional flags
vehicle_sil_launch check --help

# 3. Probe post-rc.1 YAML keywords directly without simulation.yaml (exit 0 = supported; exit 1 unknown-key/scenario-variable = unsupported)
printf 'vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n    steps:\n      - set: { A.x: 1 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_repeat.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 10\n    if: { A.x: 1 }\n    set: { A.y: 2 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_if.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect: { A.x: { transition: rising } }\n    within_ms: 100\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_transition.yaml
printf 'vehicle_sil_scenario: 2\nsteps:\n  - expect:\n      any:\n        - A.x: { lt: 10 }\n        - A.x: { gt: 20 }\n' \
  | vehicle_sil_launch check --scenario-only --text-from-stdin probe_any.yaml
```

If a probe fails with `unknown-key` / `scenario-variable` (or `check-scenario-only` / `--derived` is absent), do **not** emit that feature — expand `repeat:` explicitly (or use a `template:`), and fall back to Python SDK Code Mode when conditional logic, OR matching, edge detection, or derived calculations are needed on `v0.16.0-rc.1`.

### Discover ECU and built-in variables

Run `check --json` on the simulation configuration before writing or editing any scenario. If the configuration defines `variants:`, pass `--variant <name>`.

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --variant medium --json
```

From Python (stdlib-only, `python3 -S` safe — pass `PYTHONPATH=tools/current/python` in a packaged-tools project or `PYTHONPATH=python` in a source checkout, since `-S` skips `.venv` `site-packages`):

```python
from vehicle_sil_control import check_config

res = check_config("vehicle_sil_launch", "simulation.yaml")  # add variant=... if needed
assert res.ok, res.findings
for var in res.variables(include_builtin=False):
    print(var)  # participant, name, type, causality, min, max, unit, items, initial

# Built-in bus-control variables (ecu.connected, ecu.bus.<net>.{connected,tx,rx}) are hidden by default:
bus_vars = [v for v in res.variables(include_builtin=True) if v.get("builtin")]
```

Use `res.variables(participant="Engine", writable=True)` to list only writable ECU variables, or `include_builtin=True` to confirm exact `ecu.bus.<net>.{connected,tx,rx}` names. In raw `check --json`, these built-ins appear in `participants[].variables[]` with `"builtin": true`. (Runtime-only `peer.*` and `j1939.<net>.*` monitoring variables are absent from `check --json` and are readable only via Control API / GUI, not YAML scenarios.) Inspect these fields:

- Full variable reference in YAML: `<participant>.<variable>` (for example, `Engine.engine.throttle`).
- `causality`:
  - `input`: writable at any time via `set`, `ramp`, `wave`, or `dither`, and readable in conditions.
  - `parameter`: writable **only** with `set` at `at_ms: 0` (applied before step 0), readable anytime.
  - `output`: read-only (conditions and `--record` only).
- `type`, `min`, `max`, `items` (for enums), `unit`, and `initial`: match types and bounds exactly.
- `networks[]` and `time_step_ms`: confirm bus names (`kind: can|lin|ethernet`) and controller step grid.

## 3. Author configuration and scenario YAML

### Minimal simulation configuration (`vehicle_sil_simulation: 3`)

```yaml
# yaml-language-server: $schema=schema/simulation.schema.json
vehicle_sil_simulation: 3
networks:
  - name: J1939_CAN
    kind: can
    # Optional: attach CAN/J1939 codec files shared by all scenarios (kind: can only)
    # codecs:
    #   - codecs/j1939.yaml
    #   - { file: codecs/vehicle.dbc, dbc_mode: auto }
participants:
  - name: Engine
    command: [bin/engine_ecu]
    step_ms: 10
  - name: Dashboard
    command: [bin/dashboard_ecu]
    step_ms: 5
```

### Scenario structure (`vehicle_sil_scenario: 2`)

```yaml
# yaml-language-server: $schema=../schema/scenario.schema.json
vehicle_sil_scenario: 2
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
| `set` | `set: { P.v: val }`, optional `if: { Q.u: cond }` | Immediate value write at step start time (`set`, `ramp`, and `wave` also accept `after_steps: n`). Optional `if:` guard is allowed **only** on `set` at virtual time `> 0` (strict `< P` read boundary; no `else:`, no `any:`/`transition:` inside `if:`). |
| `ramp` | `ramp: { P.v: { to: val, over_ms: ms, from?: val } }` | Linear sweep (integer/real); may include an `expect` checked over the ramp. |
| `wave` | `wave: { P.v: { <shape>: {...}, around: val, for_ms: ms } }` | Periodic input waveform; may include an `expect`. |
| `dither` | `dither: { P.v: { <shape>: {...} } \| none }` | Overlays or removes dither (or declare globally under top-level `inputs:`). |
| `wait_until` | `wait_until: { P.v: cond }` or `{ any: [...] }`, `timeout_ms: ms` | Advances as soon as all conditions hold (or any healthy branch under `any:`); fails on timeout. |
| `expect` | `expect: { P.v: cond }` or `{ any: [...] }`, optional `within_ms` or `hold_for_ms` | Bare `expect` checks one instant; `within_ms` passes on first match; `hold_for_ms` requires every sample in `[T, T + hold_for_ms]` to hold (branch handoff allowed under `any:`). |
| `expect_can` | `expect_can: { network, j1939\|raw, match: first\|any, expect? }`, required `within_ms` | Watches a CAN bus over `[T, T + within_ms]` for a matching J1939 or raw CAN message and optional decoded signal expectations. |
| `stop` / `start` | `stop: <ECU>` / `start: <ECU>` (literal ECU name only) | Stops or restarts a managed virtual-time ECU process as a new generation (fresh initial state). Wait-step timing (no `at_ms` after, no `after_steps`, no `parallel`, no dynamic `run_scenario`). |
| `repeat` | `repeat: <n>` (`>= 1` or `"${param}"`), `steps: [...]` | Pre-expands relative-time `steps` `n` times at load time (no `at_ms` inside body; shares depth 16 / 10,000-step budget with `template`). Added after `v0.16.0-rc.1`. |
| `parallel` | `parallel: { branches: [ { steps: [...] } ] }` | Runs fixed-length branches (`set`/`ramp`/`wave`/`repeat`/matching `template`) from the same start time; parent joins at longest branch end (no `after_steps` on parent, no nested `parallel`/`start`/`stop`/wait/`expect`/`dither`). |
| `template` | `template: path.yaml`, `params: { ... }` | Expands a `vehicle_sil_scenario_template: 2` file. |

Condition operators: bare value (equality), `eq`, `ne`, `ge`, `le`, `gt`, `lt`, and `near` with `tolerance`. Any operator can compare against another runtime signal via `{ variable: P.other }` (implicit AND only; not inside `any:`).

### Conditional `set` (`if:`)

Probe `if:` support first if the target binary might be `v0.16.0-rc.1` (Section 2). A `set` step may carry an optional `if: { <var>: <cond>, ... }` guard (using standard implicit-AND condition grammar):

```yaml
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - at_ms: 100
    if: { Engine.engine.speed: { ge: 1700 } }     # evaluated once against latest sample strictly < P
    set: { Engine.engine.throttle: 10 }          # when false: no write, 0 ms duration, base stays 50
  - at_ms: 500
    if: { Engine.engine.speed: { ge: 1700 } }
    set: { Engine.engine.throttle: 10 }          # when true: writes 10
```

Key `if:` rules:
- **`set`-only (no `else:`)**: allowed on `set` steps (including `set` inside `template`, `repeat`, or `parallel` branches). Rejected on `template:` call steps, `repeat`, `parallel`, `ramp`, `wave`, `expect`, `wait_until`, `dither`, `expect_can`, `start`, and `stop`.
- **Strict `< P` read boundary and `at_ms > 0`**: evaluated once against the latest sample strictly before send boundary `P` (`t < P`). Static time `0 ms` (`at_ms: 0`) is rejected (`scenario-time`).
- **Fail-closed on missing evidence**: `P = 0`, unobserved variables, missing `every_step` samples/gaps before `P`, stopped/disconnected ECUs, post-restart unready generations, or non-finite/`Invalid` values fail the step instead of evaluating to `false`.
- **When `false`**: sends no write, preserves planned `0 ms` duration, and leaves the input's prior base value unchanged (so a following `ramp`/`wave` without `from`/`around` continues from the prior base). `any:` and `transition:` are rejected inside `if:`.

### Previous-sample transitions (`transition:`)

Probe `transition:` support first if the target binary might be `v0.16.0-rc.1` (Section 2). Use `{ transition: changed | rising | falling }` in a standalone `expect` or `wait_until` step to detect a consecutive-sample edge (`curr.gen == prev.gen` and `curr.seq == prev.seq + 1`; see `examples/ecu_main/scenarios/edge_transitions.yaml`):

```yaml
steps:
  - at_ms: 300
    set: { Engine.ecu.connected: false }
  - wait_until:
      Dashboard.dashboard.engine_lost: { transition: rising }   # bool only (false -> true)
    timeout_ms: 450
  - set: { Engine.ecu.connected: true }
  - expect:
      Dashboard.dashboard.engine_lost: { transition: falling }  # bool only (true -> false)
    within_ms: 250
  - set: { Engine.engine.throttle: 60 }
  - wait_until:
      Dashboard.dashboard.engine_speed: { transition: changed } # any real ECU var, exact finite curr != prev
    timeout_ms: 300
```

Key `transition:` rules:
- **Types & no `unchanged`**: `rising`/`falling` require a `bool` variable (`scenario-value` on integer/real/enum); `changed` checks exact `curr != prev` on finite values of any real ECU variable. There is **no `unchanged`** operator — for duration stability over a window, use a value comparison (`eq` / `near`) with `hold_for_ms` in its own step.
- **Strict scope**: requires default `samples: every_step`, a single real ECU variable alone in a standalone `expect` or `wait_until` step. Rejected with `samples: as_sent`, built-in variables (`ecu.connected`, `ecu.bus.<net>.*`), `--derived` variables (`scenario-transition-unsupported`), `hold_for_ms`, `expect` beside `ramp`/`wave`, `any:`, `if:`, or sibling clauses/variables. Keep `transition:` and `any:` in separate steps when both are needed.
- **Point `expect` vs `within_ms` / `wait_until`**: point `expect` requires a new sample at that exact ECU step timestamp and a prior sample (fails immediately on `no_prior_sample` / `no_new_sample_at_time`); prefer `within_ms` or `wait_until` unless asserting one exact ECU step.

### Single-layer OR (`any:`)

Probe `any:` support first if the target binary might be `v0.16.0-rc.1` (Section 2). Use single-layer `any:` in standalone `expect:` or `wait_until:` when a step must pass if **any one** of several single-comparison branches holds (for example, out-of-range bounds on the same variable, multiple discrete enum states, or either of two fault flags):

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

Key `any:` rules (rejected statically by `check` with `scenario-any` when violated):
- **Requires default `samples: every_step`** (`samples: as_sent` is rejected).
- **`any:` must be the sole key** in standalone `expect:` or `wait_until:` (no sibling variable keys, no `expect:` beside `ramp`/`wave`, and no `any:` inside conditional `set` `if:` guards).
- **Non-empty list of single-variable, single-comparison items**: each item maps one `<participant>.<variable>` to a scalar shorthand or one comparison operator (including `{ near, tolerance }` and `"${param}"`). Rejects empty `any: []`, non-sequence values, nested `any:`/`all:`/`not:`, multi-key items, multiple comparison operators in one item (`{ ge: 10, le: 20 }`), `availability:`, `transition:`, and `{ variable: ... }` (put `transition:` and `any:` in separate steps when both are needed). General `not:` is not supported (use `ne`).
- **Healthy-observation semantics**: a `true` branch **never** hides an unhealthy branch (disconnected/stopped ECU, missing/stale `every_step` sample, unobserved/pre-restart variable, `NaN`/`Inf`, or `Invalid`/unobserved `--derived` variable). During `hold_for_ms`, switching which branch is `true` across samples is allowed while all branches remain healthy. If any branch references an `absent: true` or variant-disabled variable, the entire step is skipped.
- **Avoid `any:` false passes**: avoid broad ramp-down pass-through checks or tautological `any:` clauses subsumed by the preceding `wait_until`; confirm failure with a negative mutation (e.g. setting `throttle: 30` into the `[1000, 1700]` deadband in `speed_bounds_any.yaml` must exit `1`).

### Derived variable plugins (`--derived`, `--allow-derived-plugin`)

When static scenarios need stateful, multi-step, hysteresis, or cross-ECU computed `real` signals without rebuilding `vehicle-sil`, use a C99 derived variable plugin (`docs/derived-plugins.md`, `examples/derived_plugin/`):

- **Strict trust boundary**:
  - `--derived <manifest.json>` (`vehicle_sil_derived: 1`, `schema/derived.schema.json`) declares `plugin`, virtual `participant`, `step_ms`, `trigger`, real ECU `inputs` (no derived-to-derived chaining; `trigger` must be in `inputs`), read-only `real` `outputs`, and optional `config`. It **cannot** contain shared-library paths or commands.
  - Packaged C99 ABI header: `include/vehicle_sil/scenario/derived_plugin_v1.h` (`-Itools/current/include`, or `-Ilibs/scenario/include` in a source checkout). `config_json` passed to `create(config_json, config_json_len, out_handle)` is **not** guaranteed to be NUL-terminated — copy `config_json_len` bytes into a NUL-terminated buffer with bounds check before parsing, and validate `VSIL_SAMPLE_VALID` and `isfinite()` in `step()`.
  - `vehicle_sil_launch check <config> --scenario <file> --derived <manifest.json>` validates manifest and scenario **without loading any shared library** (passing `--allow-derived-plugin` to `check` is rejected).
  - `vehicle_sil_launch run <config> --scenario <file> --derived <manifest.json> --allow-derived-plugin <name>=<abs-path>` loads only explicitly authorized plugin names with absolute library paths (repeatable). Omitting authorization fails closed before starting any ECU with `[derived-unpermitted]` (exit code 3). `--request`, `simulation.yaml`, and environment variables never authorize native plugins.
  - Unsupported entry points: `serve`, `test`, `check --scenario-only`, `--request` JSON, and `--allow-scenarios` reject `--derived`.
- **Scenario usage & fail-closed semantics**:
  - Derived outputs are read-only `real` variables: allowed in `expect`, `wait_until`, `any:`, `if:`, and `--record` / `--timeline`; rejected for writes (`scenario-not-writable`) and rejected with `transition:` (`scenario-transition-unsupported`).
  - `step()` runs only when all real inputs are healthy and `trigger` emits a genuinely new sample; dependency loss/stop calls `reset()` and publishes `Invalid` (never fabricating a pass, including inside `any:` or `if:`). Non-finite outputs or callback errors fail closed with `derived-error`.

```sh
# 1. Declarative check (loads no shared library)
vehicle_sil_launch check simulation.yaml --scenario scenarios/check_eff.yaml --derived derived.json

# 2. Run with explicit per-plugin absolute path authorization
vehicle_sil_launch run simulation.yaml --scenario scenarios/check_eff.yaml \
  --derived derived.json \
  --allow-derived-plugin efficiency_monitor=/abs/path/to/libefficiency_monitor.so
```

Top-level reuse keys: `only: [variantA, ...]` restricts variants; `cases: { low: { params: {...} }, high: { params: {...} } }` defines named cases; `end_ms` holds until a fixed virtual time after all steps pass.

### Waiting, holding, missing values, and skipped steps

Choose the assertion form by intent:
- **`wait_until` + `timeout_ms`**: Wait for a precondition to hold at least once in `[T, T + timeout_ms]`; advances on first match, fails with `scenario-timeout`.
- **Bare `expect`** (no `within_ms` / `hold_for_ms`): Checks the single sample at virtual time `T` (does **not** wait for downstream CAN/LIN propagation after a same-time `set`); fails with `scenario-failed`.
- **`expect` + `within_ms`**: Checks that a response holds at least once in `[T, T + within_ms]`; passes on first match, fails with `scenario-failed` at deadline.
- **`expect` + `hold_for_ms`**: Checks that a condition holds on **every** sample in closed `[T, T + hold_for_ms]`; fails immediately on the first violating sample (`scenario-failed`). Remember to put `after_ms` of at least 1 ECU step before a subsequent `set` that changes the watched variable.

**Missing / unobserved / disconnected / stopped values are NEVER treated as pass:**
- No sample arrived yet -> every condition (including `ne`) is false (`it had no value yet`), failing with `scenario-failed` / `scenario-timeout`.
- Missing/skipped per-step sample under default `samples: every_step` -> fails closed before start (`scenario-not-observed`) or ends `incomplete` (`scenario-missing-sample`, `scenario-first-step-unobserved`).
- Disconnected Control peer (`PeerDisconnected`) -> cached values invalidated at disconnect time (`participant '<name>' disconnected at <t> ms`); never passes on stale values.
- Stopped ECU (`stop: <ECU>`) -> any direct read/write is rejected (`scenario-peer`).

**Skipped steps (`absent: true` / variant-disabled ECUs only):**
- A step becomes `skipped` (`scenario-step-skipped` note) **only** when every referenced variable is statically declared `absent: true` in `simulation.yaml`'s `variables:` map or belongs to an ECU disabled by the selected variant (`enabled: false` in `variants`). It is never skipped for missing runtime samples or a stopped ECU.
- Mixing present and absent variables in one step skips the step and emits warning `scenario-mixed-absent` (fails `--strict`); skipping every checking step emits warning `scenario-nothing-checked`.

### ECU process lifecycle (`stop`, `start`) vs bus cuts

Use `stop`/`start` for **ECU power-cycle / process restart** (fresh state, new generation), NOT for cable/bus disconnection:

| Goal | Mechanism | Process & state | Access while inactive |
|---|---|---|---|
| Power-cycle / reboot ECU | `stop: <ECU>` then `start: <ECU>` | Process exits; `start` launches a new generation with fresh initial state (cached values, `dither`, and availability cleared). | Direct reads/writes/RHS `{ variable: ... }`/`availability` on the stopped ECU are rejected (`scenario-peer`). |
| Unplug all buses of a live ECU | `set: { <ECU>.ecu.connected: false \| true }` | Process & internal state stay alive; J1939 `announce_again()` on reconnect. | ECU keeps its Control link and reports variables; assert receiver loss (`engine_lost: true`). |
| Cut one bus / direction mid-run | `set: { <ECU>.ecu.bus.<net>.{connected,tx,rx}: false \| true }` | Process & state stay alive; single CAN/LIN/Ethernet bus. | Same as above; no `announce_again()` on reconnect. |
| Pre-scheduled CAN bus cut window | Top-level `faults:` (`[from_ms, until_ms)`) | Process & state stay alive; simulated CAN bus cut (static only, auto-starts `CanBusSimulator`). | Same as above; incompatible with `start`/`stop`. |

Runnable `stop`/`start` pattern (`examples/ecu_main/scenarios/engine_restart.yaml`):

```yaml
vehicle_sil_scenario: 2
name: engine stop and restart
steps:
  - at_ms: 100
    set: { Engine.engine.throttle: 60 }
  - at_ms: 1000
    expect: { Engine.engine.speed: 2000, Dashboard.dashboard.engine_lost: false }
  - at_ms: 5000
    stop: Engine
  - expect: { Dashboard.dashboard.engine_lost: true }   # watch a RUNNING peer while Engine is stopped
    within_ms: 1200
  - after_ms: 3000                                      # wait-step timing: use after_ms, never at_ms
    start: Engine
  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }  # fresh initial state (new generation)
    within_ms: 1400
  - after_ms: 50
    set: { Engine.engine.throttle: 80 }
  - after_ms: 700
    expect: { Engine.engine.speed: 2400, Dashboard.dashboard.engine_lost: false, Dashboard.dashboard.engine_speed: 2400 }
```

Key `stop`/`start` rules:
- Literal registered ECU name only (no `${param}` substitution, no whitespace/control chars).
- Standalone serial action: no beside-`expect`, no `parallel`, no dynamic `run_scenario`, no `after_steps`.
- Behaves as a wait step: steps after `stop` or `start` cannot use `at_ms` (`scenario-time`); use `after_ms` or omit the time key.
- Stopped-ECU access pitfall: never read or write `<ECU>.*` between `stop: <ECU>` and `start: <ECU>` (or before `start` on an `enabled: false` standby ECU) — rejected statically and at runtime with `scenario-peer`.
- Scope: local simple virtual CAN, managed required `ecu_main` ECUs, static YAML only; incompatible with `faults:`, `--after-scenario pause`, external registry/connections, detailed CAN, and `--disable <ECU>`. Outside strict cross-run virtual-time determinism.

### Repeating cycles (`repeat`)

Probe `repeat` support first if the target binary might be `v0.16.0-rc.1` (Section 2). `repeat` pre-expands a non-empty list of relative-time `steps` at load time (`examples/ecu_main/scenarios/throttle_repeat.yaml`):

```yaml
vehicle_sil_scenario: 2
name: throttle repeat
steps:
  - name: throttle pulse cycle
    at_ms: 0                                            # outer at_ms/after_ms applies once before cycle 1
    repeat: 3                                           # positive integer >= 1 (or "${param}")
    steps:
      - set: { Engine.engine.throttle: 50 }             # inside repeat: relative timing only (NO at_ms!)
      - wait_until: { Engine.engine.speed: { ge: 1700 } }
        timeout_ms: 500
      - set: { Engine.engine.throttle: 0 }
      - expect: { Engine.engine.speed: { le: 1000 } }
        within_ms: 200
```

Key `repeat` rules:
- `repeat` count must be a fixed positive integer `>= 1` (or `"${param}"` resolving to one; `0`, negative, float, bool, quoted strings rejected) with non-empty `steps:`.
- **Relative timing only inside `repeat`**: `at_ms` is rejected anywhere inside `repeat` or templates called by it (`scenario-time`). Use `after_ms`, `after_steps`, or omitted timing (`after_ms: 0`).
- **Shared budget & failure semantics**: shares max nesting depth `16` (`scenario-template-depth`) and max `10,000` expanded steps (`scenario-template-steps`) with `template:`. Because `repeat` is pre-expanded at load time, a failure stops at the exact expanded step and leaves all remaining iterations `not_run`. Allowed inside `parallel` branches only when the body contains fixed-length actions only.

### CAN and J1939 assertions (`codecs`, `expect_can`)

Use `expect_can` to assert directly on CAN / J1939 bus messages and decoded signals using the same C++ runtime codec engine as `timeline j1939` / GUI `/can`.

**Attaching codecs** (only needed when using `message:` or `expect:`; header-only `j1939: { pgn: ... }` or `raw: { id: ... }` assertions need no codec):
- **Shared across scenarios (recommended default)**: declare codecs once in `simulation.yaml` under `networks[].codecs` (string path or `{ file, dbc_mode? }`, resolved relative to `simulation.yaml` at project root, e.g. `codecs/j1939.yaml`; `kind: can` only). Every scenario and GUI/CLI run against that `simulation.yaml` inherits them automatically—no per-scenario duplication and no `..` path-escape errors from `scenarios/*.yaml`.
- **Scenario-local override/addition**: declare at scenario top level under `codecs:` (`- { network: <net>, file: <rel_path>, dbc_mode?: auto|raw|j1939 }`, resolved relative to the scenario file's directory with `..` escaping forbidden and no `${name}` placeholders in `file`). Keep scenario-local files under `scenarios/codecs/...` (referenced as `file: codecs/...`); never put project-root `../codecs/...` in scenario `codecs:`—attach project-root codecs in `simulation.yaml` `networks[].codecs` instead.
- Supported formats:
  - `.yaml`/`.yml`: authoring format declaring `vehicle_sil_codec: 1` (`schema/codec.schema.json`, YAML 1.2 Core).
  - `.dbc`: Vector DBC (`dbc_mode`: `auto` default, `raw`, or `j1939`).
  - Canonical `.json`: runtime JSON format declaring `schema_version: 1` (produced by `dbc_to_codec_json()` / `dbc_file_to_codec_json()` or `yaml_to_codec_json()` / `yaml_file_to_codec_json()`). Do **not** save a `vehicle_sil_codec: 1` document as `.json`—`schema/codec.schema.json` describes YAML codecs only.
- Conflicting definitions on the same bus fail `check --scenario` (`scenario-codec-conflict`).

Minimal YAML codec example (`vehicle_sil_codec: 1`; add optional `selector: { start_bit, length, value }` when multiple messages share one PGN, or use `can_id` + `extended` for raw CAN):

```yaml
# yaml-language-server: $schema=../../schema/codec.schema.json
vehicle_sil_codec: 1
messages:
  - name: EngineStatus
    pgn: 0xFF10             # or proprietary_b: 0x10; optional sa / da (PDU1 only)
    length: 8               # bytes (1..1785 for J1939; 1..64 for raw can_id)
    signals:
      - name: speed
        start_bit: 0        # bit offset = byte*8 + bit (byte_order: little default | big)
        length: 16
        scale: 0.125        # or exact fraction string "1/8"; optional offset, min, max
        unit: rpm
```

**Target selectors and signal expectations**:
- Required step keys: `expect_can` and `within_ms` (positive integer ms; `hold_for_ms` and `timeout_ms` are rejected).
- `network`: CAN network name (`kind: can`) from `simulation.yaml`.
- Exactly one of:
  - `j1939`: `message` and/or `pgn` (`0..0x3FFFF`; PDU1 `PF < 0xF0` must have low byte `0`), plus optional `sa` (`0..0xFF`) and `da` (`0..0xFF`, PDU1 only).
  - `raw`: `message` and/or `id` (`0..0x1FFFFFFF`; `id > 0x7FF` contradicts `extended: false`), plus optional `extended` (`true`|`false`). RTR frames never match.
- Optional `expect:` (requires `message:`): all listed signals must hold on the same message. Each signal uses one mutually exclusive form:
  - Scalar shorthand: `<number>` or `<enum_name>` (equals `{ eq: ... }`, requires state `valid`).
  - Operators: `{ eq, ne, ge, le, gt, lt, near, tolerance }` (`tolerance >= 0` required with `near` and disallowed without it; requires state `valid`).
  - State: `{ state: valid | not_available | error | out_of_range | undefined | special }`.
  - Named special value: `{ special: "<name>" }`.

**Target selection vs expectations — `match: first` vs `match: any`**:
- Evaluation separates **target selection** (bus, `j1939`/`raw` kind, header filters, complete transfer status, and codec `message`/selector match) from **expectation checking** (`expect:`). Unrelated frames, incomplete/timed-out/aborted J1939 TP transfers, and unreadable-selector fragments are **not** target messages—they are ignored and never trigger `match: first` or increment `matched_count`.
- Suppose the same bus, PGN (`0xF004`), and SA (`0x00`) send `EngineSpeed = 1000 rpm` at `100 ms` and then `1800 rpm` at `200 ms`, while the step checks `EngineSpeed: { near: 1800, tolerance: 50 }` with `within_ms: 500`:
  - **`match: first`** decides on the very first target message (`1000 rpm` at `100 ms`) and **fails immediately** (`scenario-failed`, `matched_count: 1`) without waiting for `200 ms`. Use `first` for command replies or one-shot events where a wrong initial reply is a defect.
  - **`match: any`** skips the mismatch at `100 ms` and keeps watching; it **passes** at `200 ms` (`matched_count: 2`). If the window expires with no satisfying message, it fails at `T + within_ms` keeping only the **most recent** mismatch in `can_evidence`. Use `any` for periodic broadcasts ramping toward a target value.
- If no complete target message arrives in `[T, T + within_ms]`, both `first` and `any` fail at `T + within_ms` with `matched_count: 0`.

**Deadline, TP completion, and `--record-can` independence**:
- Closed inclusive window `[T, T + within_ms]`: watches starting at `t` open before CAN observations at `t`, and watches expiring at `t` close after CAN observations at `t`. Same-timestamp messages are evaluated individually in arrival order.
- Multi-frame J1939 TP (BAM and RTS/CTS) is judged at completion (`observable_at`: last `TP.DT` for BAM; `TP.CM_EndOfMsgACK` for RTS/CTS), so a TP transfer that started before `T` (`started_at < T`) and finishes inside `[T, T + within_ms]` matches; incomplete or aborted TP transfers never produce a physical signal match.
- **`--record-can` is NOT required**: `expect_can` enables a passive RX-only bus observer automatically, so verdicts, timestamps, `matched_count`, and decoded `signals[]` are identical with `--record-can` ON or OFF. Adding `--timeline <file> --record-can` additionally populates `.canlog` frame sequence links inside `can_evidence` (`first_seq` and `last_seq` for `j1939`; `seq` for `raw`, where `last_seq` is omitted).

```yaml
# yaml-language-server: $schema=../schema/scenario.schema.json
vehicle_sil_scenario: 2
name: can and j1939 assertions
codecs:
  - { network: J1939_CAN, file: codecs/j1939.yaml }        # scenarios/codecs/j1939.yaml (vehicle_sil_codec: 1)
  - { network: J1939_CAN, file: codecs/vehicle.dbc, dbc_mode: auto }
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 50 }
  - expect_can:
      network: J1939_CAN
      j1939: { message: EEC1, pgn: 0xF004, sa: 0x00 }
      match: any                                           # tolerates intermediate values until target reached
      expect:
        EngineSpeed: { near: 1800, tolerance: 50 }
        DriverDemandTorque: { state: not_available }
    within_ms: 500
  - expect_can:
      network: J1939_CAN
      j1939: { message: CmdReply, pgn: 0xEF00, sa: 0x00, da: 0x28 }
      match: first                                         # first reply must already match
      expect:
        AckCode: Accepted
        FaultStatus: { special: FaultActive }
    within_ms: 200
  - expect_can:
      network: J1939_CAN
      raw: { id: 0x18FF5001, extended: true }              # header-only existence check (no codec needed)
      match: any
    within_ms: 100
```

### Communication cuts: `faults:` vs `ecu.bus.<net>.*`

Choose the mechanism by **when** the cut is triggered and **what** bus layer you need:

| Mechanism | Use when | Scope & constraints |
|---|---|---|
| Top-level `faults:` | Pre-scheduled virtual-time CAN cuts `[from_ms, until_ms)` declared before run start (in `simulation.yaml`, a **static** scenario, or a run request) | CAN only; auto-starts `vehicle_sil_can_bus_simulator` (adds `1 × step_sim` wire latency); works without a Control link / `ecu_main`; cancels frames already queued in the simulator. **Rejected in dynamic `run_scenario`** (`scenario-faults-dynamic`). |
| `set: { <P>.ecu.bus.<net>.{rx,tx,connected}: false \| true }` | Conditional or mid-run cuts (for example after `wait_until`, in Python Code Mode, or inside dynamic `run_scenario`) | Single bus `<net>` on CAN, LIN, or Ethernet; requires an ECU Control link; does not start `vehicle_sil_can_bus_simulator`. |
| `set: { <P>.ecu.connected: false \| true }` | Cutting all buses of an ECU at once, or when you specifically want J1939 `announce_again()` on reconnect | Neither `faults:` nor `ecu.bus.<net>.*` triggers J1939 `announce_again()` on reconnect. |

```yaml
# Pre-scheduled CAN cut (static scenario, simulation.yaml, or run request; NOT dynamic run_scenario)
faults:
  - network: J1939_CAN
    participant: Dashboard
    direction: rx
    from_ms: 200
    until_ms: 800
```

```yaml
# Conditional mid-run cut (works in static and dynamic scenarios on CAN/LIN/Ethernet)
steps:
  - wait_until: { Dashboard.dashboard.engine_speed: { ge: 1000 } }
    timeout_ms: 500
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: false }
  - expect: { Dashboard.dashboard.engine_lost: true }
    within_ms: 400
  - set: { Dashboard.ecu.bus.J1939_CAN.rx: true }
```

**Testing tips for bus cuts**:
- To test receiver timeout/loss detection without stalling the sender's TX buffer (`TxConfirmation` is withheld while TX is cut), inject an **`rx`-only cut on the receiver** (`direction: rx` or `ecu.bus.<net>.rx: false`) rather than cutting TX on the sender.
- A bus-cut ECU keeps its Control link open and keeps reporting variables—assert an explicit receiver timeout/loss variable (`engine_lost: true`), not Control disconnect.
- **Standalone peer definitions & `detailed_can` constraint**: Reusable or unregistered diagnostic peers are defined in standalone `vehicle_sil_peer: 1` files (`schema/peer.schema.json`, see `docs/simulation-config.md`). The C++ opt-in in-process `detailed_can` simulator (`RunIntent::detailed_can`) cannot be combined with selective CAN `faults:` (see `docs/dependencies.md`).

## 4. Validate, run, and test loop

Always validate with `check --json` before running:

```sh
# 1. Static + ECU --describe validation (no simulation started)
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json

# 2. Single scenario run (save JSON and stderr separately; bound wall-clock time with --timeout-ms)
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml \
  --speed max --timeout-ms 30000 --json > run.json 2> run.stderr.log

# 3. Full suite (save JSON and stderr separately, then print a compact summary for AI triage)
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json > test.json 2> test.stderr.log
python3 -S -c 'import json; d=json.load(open("test.json")); print({"result": d["result"], "passed": d["passed"], "failed": d["failed"], "skipped": d["skipped"], "failed_runs": [{"variant": r["variant"], "scenario": r["scenario"], "case": r.get("case"), "rerun_args": r.get("rerun_args")} for r in d["runs"] if r["result"] == "failed"]})'
```

Inspect only the compact summary and command-specific JSON keys first before opening any raw stderr log:

- `check --json`: `result`, `errors`, `warnings`, `findings[]` (no top-level `ok`; `scenario.steps` is an **integer step count**, whereas `run --json` emits `scenario.steps` as a **list of step objects**). For `expect_can` / `codecs`, `check --scenario` statically validates codec files/conflicts (`scenario-codec-file`, `scenario-codec`, `scenario-codec-conflict`), CAN targets (`scenario-can-network`, `scenario-can-message`, `scenario-can-target`), and signal expectations (`scenario-can-expect`, `scenario-can-signal`, `scenario-can-value`).
- `run --json`: `result`, `ok`, `end`, `findings[]`, `scenario.steps[].failure`, `scenario.steps[].can_evidence` (on every decided `expect_can` step: `network`, `kind`, `message`, header fields, `matched_count`, `signals[]`, plus `at_ms`/`observable_at_ms` and optional `started_at_ms`/`ack_at_ms` when `matched_count > 0`, and `first_seq`/`last_seq` for `j1939` or `seq` for `raw` when `--record-can` is on), and conditional `end_detail` (present only on abnormal termination). Note that `run` and `test` share exit code `1` across scenario failure, `check_failed`, and `--timeout-ms` expiry—always inspect `result` (and conditional `end_detail` on `run --json`, or nested under `runs[].run` in `test --json`, where `run` may be `null`) to distinguish them.
- `test --json`: `result`, `passed`, `failed`, `skipped`, `runs[]` (each entry's `run` holds `run --json` fields), `findings[]`.

Each entry in `findings[]` includes `severity`, `code`, `file`, `line`, and a fix hint in `message` (close variable/network names are suggested automatically). Pass `--strict` to treat warnings as errors.

### Reading failure reports

Every failure line (human-readable `error:` or `findings[]` / `scenario.steps[].failure` in `--json`) gives four facts:
1. **Location (`file:line`)** — for `repeat` or `template`, points to the original source line while the step table shows the exact expanded row that failed; all subsequent steps are `not run` / `not_run`.
2. **Step & virtual time (`at` / `at_ms`)** — when the verdict was decided (deadline `T + within_ms` / `T + timeout_ms`, or the first violating sample time for `hold_for_ms`).
3. **Expected vs observed (`... but it was <val> (its sample of <t> ms)`)** — shows the exact ECU sample value and timestamp (or `it had no value yet` / `participant '<name>' disconnected at <t> ms`).
4. **Finding code**:
   - Check-time: `scenario-variable`, `scenario-not-writable`, `scenario-value`, `scenario-time` (e.g. `at_ms` after wait/`stop`/`start` or inside `repeat`), `scenario-peer` (e.g. accessing a stopped ECU), `unknown-key` (unsupported syntax or older binary).
   - Run-time: `scenario-failed` (`expect` / `expect_can`), `scenario-timeout` (`wait_until`), `scenario-peer` (lifecycle conflict/error), `scenario-write` (refused/out-of-range write), `scenario-not-observed` / `scenario-missing-sample` / `scenario-first-step-unobserved` (missing per-step samples under `samples: every_step`), `scenario-incomplete` (early stop / abnormal exit / `--timeout-ms`).

When a run or test fails, switch to the `vehicle-sil-debug` workflow to inspect `failure` / `can_evidence` / `end_detail` / `rerun_args` and jump to the exact `timeline j1939` / `timeline can` rows instead of guessing or dumping raw files.

### Reruns, continuous batches, and comparisons

- **Rerun cleanly**: Save the original scenario/config, variant, effective arguments, and external dependencies. Rerun a selected failure in a **new Run** with a **new output directory** (never overwrite originals). Use `rerun_args` directly (`shell=False`) from the original working directory; `rerun_command` is POSIX display only.
- **Continuous batch runs**: Continue after a normal `FAIL` only after confirmed cleanup (no `reap_unconfirmed`) and readiness: `launcher_ends is False`, `active_run_id is None`, `launcher_allowed["run"]["ok"] is True`, and `launcher_state in ("ready", "unprepared")` (`"ready"` after `prepare()` on a hot-eligible config, `"unprepared"` without `prepare()`; reject `"cold_only"`, `"contaminated"`, `"running"`, `"ending"`, `"preparing"`, and `"ended"`). Never swallow `ServeError` (such as `reason="reap-unconfirmed"`) or an unconfirmed cleanup as an ordinary case failure and start the next case—abort the batch immediately, confirm `runner.returncode == 0` after `Serve` exits before recording overall PASS, never treat an unknown outcome as success, and exit non-zero on failure/error/inconclusive/unstarted (follow `examples/launch_control/continuous_cases.py`). Reusing one surviving Run after scenario end and exclusive-control release differs from a new Run: prior writes may arrive late and an earlier `FAIL` stays on the Run even if a later scenario passes.
- **Dynamic scenarios (`run_scenario()`)**: After `Launch(..., allow_scenarios=True)` or `runner.start(..., allow_scenarios=True)`, call `wait_for_event("state", phase="running")` before calling `run_scenario()`. With `start_paused=True`, the run holds before step 0 in `phase="waiting"`: resume via `c.sim.resume()` (from `control()`) or `send({"command": "resume"})` **before** `wait_for_event("state", phase="running")` so the wait does not hang and the dynamic scenario can advance (`step()` leaves step-0 hold but keeps the simulation paused).
- **Reading comparisons**: `timeline diff` exit code `0` means comparison completed (not PASS), and `diff.identical == true` means compared targets matched (not PASS, not samples at every timestamp, not proof of a common root cause). Verify both run outcomes, required variables, recording interval, missing/dropped data, expected sample counts (when required), `active` availability only where required, and independently expected observations; missing required observations mean `INCONCLUSIVE`. `sampled` series use change-point compression even with `samples="every_step"` — use validated `Sample`, scenario decision evidence (`sample_ms`), or independent ECU logs for exact counts/timestamps.
- **Public examples & dependencies**: Offline JSON timelines and `Serve`/`Launch` wrappers run under `python -S` (stdlib-only); gRPC loads only on `control()`, and the native CAN library loads lazily for `.canlog`.
  - `examples/launch_control/continuous_cases.py` (`python -S` safe)
  - `examples/launch_control/rerun_and_compare.py` (`python -S` safe)
  - `examples/launch_control/parallel_and_control.py` (needs `--control` + gRPC stubs)

## 5. Common pitfalls

- **YAML 1.2 Core scalar & syntax rules**: Owned YAML files require `vehicle_sil_simulation: 3`, `vehicle_sil_scenario: 2`, `vehicle_sil_scenario_template: 2`, and `vehicle_sil_codec: 1`. Quote strings that look like numbers, booleans, or null (`"010"`, `"true"`, `"null"`). `on`/`off`/`yes`/`no` are always strings (`true`/`false` are booleans). Integers accept decimal without leading zeros (`10`, `+5`) and lowercase `0x` hex (`0x1F`) only—quoting `"0x1F"` makes it a string error, and `010`, `0o10`, `0b1010`, `1_000`, `0X1F`, signed hex (`-0x10`), `.nan`/`.inf`, anchors/aliases/`<<` merge, explicit tags, duplicate keys, raw tabs, and multi-document YAML are rejected (`yaml-number-spelling`, `yaml-duplicate-key`, `yaml-syntax`). Real values, times, and tolerances must be decimal (`1.0`/`1e3` are rejected in integer fields).
- **Nullable fields & template parameter forwarding**: Use `variants.<name>: null` (or `{}`) for an empty variant override and `variables.<k>.unit: null` to clear an inherited ECU unit; omit other unused optional keys instead of writing `null`. Template `"${name}"` arguments preserve their resolved type without re-parsing expanded text as YAML. When upgrading legacy YAML files, inspect them first with `tools/current/bin/vehicle-sil-control migrate-check <path>` (run `python3 get_tools.py --setup-venv` once first so `.venv` has PyYAML; in a repository source checkout, use `PYTHONPATH=python uv run python -m vehicle_sil_control migrate-check <path>`).
- **Avoid `hold_for_ms` + omitted `after_ms` (`= 0`) boundary collision**: `expect` with `hold_for_ms` checks the closed interval `[T, T + hold_for_ms]` and ends at `T + hold_for_ms`. Placing a `set` right after it without `after_ms` (which defaults to `after_ms: 0`) runs that `set` at `T + hold_for_ms` before sampling, so the final hold sample already sees the `set` value. Add `after_ms` of at least one ECU step (for example `after_ms: 10` for a 10 ms ECU) before changing a watched variable after `hold_for_ms`.
- **Serial chaining of `within_ms` / `after_ms` and wait steps**: A step with neither `at_ms` nor `after_ms` starts at `after_ms: 0` (the end of the previous step), not at `t = 0`. `at_ms` cannot follow a wait step (`wait_until`, `expect` with `within_ms`, `expect_can`, `start`, or `stop`) and cannot appear anywhere inside `repeat` or `parallel`—use `after_ms` instead (`scenario-time`).
- **Stopped-ECU access (`scenario-peer`)**: Between `stop: <ECU>` and `start: <ECU>` (or before `start` on a standby `enabled: false` ECU), any direct read, write, RHS `{ variable: ... }`, or `availability` on that ECU is rejected with `scenario-peer`. Watch a running peer during the outage, and access the restarted ECU only after `start`.
- **`stop`/`start` and CAN-loss self-checks**: After `stop` under `--speed max`, `engine_lost` may already be `true` — use `expect: { <loss>: true } within_ms:` instead of `{ transition: rising }`. After `start`, verify fresh initial state and send a **new stimulus** to prove TX/RX recovery (use `wait_until` / `expect ... within_ms:` rather than fixed cycle-dependent `after_ms` delays before a post-restart `if:`). For cross-ECU scenarios, confirm injecting `<sender>.ecu.connected: false` at `at_ms: 0` fails (`exit 1`) after the receiver timeout window.
- **False-pass prevention checklist** (verify before trusting a green scenario):
  1. **Check both lower and upper bounds plus hold duration**: pair `ge` **and** `le` (or `near` + `tolerance`) with `hold_for_ms` long enough to catch transient overshoots/dips, leaving `after_ms` >= 1 ECU step before any subsequent `set`.
  2. **Stimulate after restart**: after `stop` -> `start`, confirm fresh initial state and apply a **new stimulus**, then assert both ECU output and peer communication recovery (do not stop at pre-stimulus idle values).
  3. **Audit every `any:` branch**: ensure no deadband, ramp-down pass-through, or tautological branch lets an unintended abnormal state pass.
  4. **Verify failure on injected faults**: confirm not only that the healthy run passes (`exit 0`), but also that a fault mutation (e.g., `<sender>.ecu.connected: false` or out-of-range target value) fails (`exit 1`).

```yaml
  - after_ms: 3000
    start: Engine
  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }
    within_ms: 1400
  - set: { Engine.engine.throttle: 80 }                         # new stimulus after restart
  - wait_until:                                                 # wait for both ECU output and CAN receiver recovery
      Engine.engine.speed: { ge: 2350, le: 2450 }
      Dashboard.dashboard.engine_speed: { ge: 2350, le: 2450 }
      Dashboard.dashboard.engine_lost: false
    timeout_ms: 1000
  - expect:
      Engine.engine.speed: { ge: 2350, le: 2450 }
      Dashboard.dashboard.engine_speed: { ge: 2350, le: 2450 }
      Dashboard.dashboard.engine_lost: false
    hold_for_ms: 200                                            # sustained stability
  - after_ms: 10                                                # >= 1 ECU step before next set
    set: { Engine.engine.throttle: 0 }
```
- **Conditional `set` (`if:`) boundaries**: `if:` is rejected at `at_ms: 0` (`scenario-time`), on `template:` calls or any non-`set` step, with `else:`, or with `any:`/`transition:` inside `if:`. Remember `< P` read semantics and fail-closed on missing/stopped inputs.
- **Transitions (`transition:`) and `--derived` constraints**: Never write `transition: unchanged` (use value comparison + `hold_for_ms`), never apply `rising`/`falling` to non-`bool`, never combine `transition:` with `any:` or `--derived` (`scenario-transition-unsupported`), and always pass `--allow-derived-plugin <name>=<abs-path>` on `run --derived` (never on `check`).
- **Verifying the very first `active` sample after communication recovery (`examples/first_cycle_recovery/`)**: Wait steps (`wait_until`, `expect` with `within_ms`, `expect_can`) record condition-met time `t` as `at_ms` while ending at `end_ms = P + time_step_ms` (`P` = first controller step strictly after `t`; never hardcode an observed offset such as `+20 ms`, because it varies with `time_step_ms` and grid alignment). Consequently, neither `wait_until(active)` followed by an immediate `expect(val)` (runs at `P + time_step_ms`) nor `expect: { availability: active, eq: val }` with `within_ms` (accepts any later sample) catches a stale value published on the first `active` cycle. Use:
  - **Known recovery time**: check at the exact virtual time `at_ms` without `within_ms` (`expect: { <var>: { availability: active, eq: <val> } }`, see `examples/first_cycle_recovery/scenarios/known_recovery_fixed_time.yaml`).
  - **Variable recovery time**: run `wait_until: { <var>: { availability: active } }` with `--timeline <file>`, then inspect `series[].availability` (`inactive -> active`) and `Timeline.value_at()` at that exact transition timestamp with `python3 -S examples/first_cycle_recovery/check_first_active_sample.py <timeline> --var <P.v> --expected <val>` (fails if no `inactive -> active` transition occurred or if the value at `t_active` cannot be proven; see `docs/scenario.md` "Wait steps and checking the first active sample after recovery").
- **Variants and cases**: Configs with `variants:` require `--variant` on `check`/`run`; scenarios with `cases:` require `--case` on `check`/`run`. `test` runs every variant × case automatically unless filtered with `--variant` / `--case`.
- **Manual participants in `test`**: `test` rejects enabled `manual: true` participants (exit code 4). Pass `--disable <name>` or run scenarios individually with `run --scenario`.
- **External connections and scenario time**. With an external target (including `--connect-virtual`) or an enabled `role: bridge`, the default `realtime` policy uses 1x when speed is omitted. Both policies accept explicit speeds, including `max`. Batch `test` reads an explicit speed from `--request`. Use `--time-policy free` for `--start-paused` or `--after-scenario pause`. External devices run on wall-clock time, so verify their timing and bandwidth at the chosen speed.
- **Stop-time grid**: When `time_step_ms` is fixed in `simulation.yaml`, `--stop-at-ms` must lie on that step grid (`stop-not-on-step`).
