# Derived variable plugins (`--derived`, `--allow-derived-plugin`)

[日本語](ja/derived-plugins.md)

Derived variable plugins let you compute read-only `Real` variables — including stateful, multi-step, hysteresis, and cross-ECU calculations — inside static scenario runs without modifying or rebuilding `vehicle-sil`. Once declared, derived variables are read directly by standard scenario YAML `expect` / `wait_until` steps and recorded in `--timeline` files.

## Trust boundary and CLI usage

Declaration and native code authorization are strictly separated:

- **Declarative manifest (`--derived <manifest.json>`)**: declares plugin names, virtual participant/output names, cadence, trigger variable, real ECU inputs, and JSON config parameters. It **cannot** contain shared-library paths, runtime authorizations, or external commands (`schema/derived.schema.json`).
- **Validation (`check`)**: validates the manifest against checked ECU `--describe` schemas and checks scenarios and `--record` references **without loading any shared library**.
- **Execution (`run`)**: loads only libraries explicitly authorized on the command line via `--allow-derived-plugin <name>=<abs-path>` (repeatable). Request files (`--request`), simulation configurations, and environment variables never authorize native libraries.

```bash
# Validate manifest and scenario without loading any shared library
vehicle_sil_launch check simulation.yaml \
  --scenario scenarios/check_efficiency.yaml \
  --derived derived.json

# Run with explicit authorization for each declared plugin name
vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/check_efficiency.yaml \
  --derived derived.json \
  --allow-derived-plugin efficiency_monitor=/abs/path/to/libefficiency_monitor.so \
  --timeline out.timeline.json
```

### Supported entry points

| Command / Surface | Support |
|---|---|
| `vehicle_sil_launch check <config> --scenario <file> --derived <manifest.json>` | Supported (declarative only; `--allow-derived-plugin` is rejected) |
| `vehicle_sil_launch run <config> --scenario <file> --derived <manifest.json> --allow-derived-plugin <name>=<abs-path>` | Supported (repeatable `--allow-derived-plugin`; absolute paths required) |
| `serve`, `test`, `check --scenario-only`, `--request` JSON, `--allow-scenarios` | Rejected with explicit usage / schema errors |

When `--derived` is not passed, no plugin host is created and existing execution paths incur no extra runtime cost or dependencies.

## Declarative manifest (`schema/derived.schema.json`)

```json
{
  "$schema": "../../schema/derived.schema.json",
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_fast",
      "plugin": "efficiency_monitor",
      "participant": "Derived",
      "step_ms": 1,
      "trigger": "PressureEcu.probe.echo",
      "inputs": [
        "PressureEcu.probe.echo",
        "CurrentEcu.probe.echo"
      ],
      "outputs": [
        "eff.ratio",
        "eff.consec_fault"
      ],
      "config": {
        "ratio_min": 0.4,
        "ratio_max": 0.6
      }
    }
  ]
}
```

Key rules:

- `plugin` is the ABI plugin name (must match `VsilDerivedPluginV1::name` and `--allow-derived-plugin <name>=<abs-path>`). `id` is an optional unique instance alias (defaults to `plugin`) so one library can be instantiated multiple times with different configs, inputs, and outputs.
- `participant` creates a virtual read-only participant whose outputs have type `Real` and causality `Output` (writing to a derived variable in a scenario fails `check` with `scenario-not-writable`). It must not collide with any participant in the simulation configuration.
- `inputs` must reference real ECU variables only (derived-to-derived chaining is rejected). `trigger` must appear in `inputs`.
- Source ECUs are subscribed internally by the engine independently of `--record` or `--timeline`; unrequested input variables are never exposed in timeline series unless referenced by the scenario or `--record`.

## C99 ABI (`derived_plugin_v1.h`)

Plugins implement the pure C99 interface in `vehicle_sil/scenario/derived_plugin_v1.h` and export one symbol:

- **Packaged tools archive**: `include/vehicle_sil/scenario/derived_plugin_v1.h` — compile with `-Itools/current/include` (or `-I<tools>/include`). The manifest schema is bundled as `schema/derived.schema.json` in both the tools and template archives (refreshed by `get_tools.py`).
- **Source checkout**: [`libs/scenario/include/vehicle_sil/scenario/derived_plugin_v1.h`](../libs/scenario/include/vehicle_sil/scenario/derived_plugin_v1.h) — compile with `-Ilibs/scenario/include`.

```c
VSIL_DERIVED_EXPORT const VsilDerivedPluginV1* vsil_derived_plugin_v1(void);
```

Mandatory contract checked before starting any ECU or registry:

- `abi_version == VSIL_DERIVED_ABI_VERSION` (`1`).
- `name` is non-NULL, non-empty, and matches the declared and authorized plugin name exactly.
- All four callbacks (`create`, `destroy`, `reset`, `step`) are non-NULL.
- Callbacks must not throw C++ exceptions across the C ABI boundary.
- **`config_json_len` safety**: `config_json` passed to `create(config_json, config_json_len, out_handle)` is **not** guaranteed to be NUL-terminated. Check bounds and copy exactly `config_json_len` bytes into a NUL-terminated buffer before using string APIs (such as `strstr`/`strtod`).
- **Input validation**: in `step()`, verify `(inputs[i].flags & VSIL_SAMPLE_VALID) != 0` and `isfinite(inputs[i].value)` as well as finiteness of computed outputs before returning `VSIL_OUTPUT_NEW_SAMPLE`.
- On partial load failure, already-created instances are destroyed and unloaded in reverse load order before `run` exits with code `3` (`SetupFailed`).

### Runtime semantics

- **Trigger and 3-state outputs**: `step()` runs only when all declared inputs are healthy (`connected && !stopped && valid`) and the declared `trigger` variable produces a genuinely new real sample (`(gen, seq, sample_ns)`). Outputs report `VSIL_OUTPUT_NEW_SAMPLE` (finite IEEE-754 `double`), `VSIL_OUTPUT_HELD`, or `VSIL_OUTPUT_INVALID`.
- **Dependency stop/restart and Timeline gaps**: when any input becomes unhealthy, the host calls `reset()` once and publishes `Invalid` (never fabricating a pass on missing or stopped inputs). In `--timeline` recordings, previously observed derived series (including `--record`-only derived variables) record a `series[].gaps` entry with `kind: "derived_invalid"` and break hold interpolation across the outage, closing it on the next `VSIL_OUTPUT_NEW_SAMPLE` (even when the recovered value equals the pre-outage value). After a non-trigger dependency restarts, the plugin stays `Invalid` until the trigger emits a genuinely new sample (an older pre-outage slow trigger is never re-consumed).
- **Fail closed**: a non-zero return from `step()` or `reset()`, or a non-finite (`NaN`/`Inf`) output, fails the scenario closed with `derived-error` (preserving any prior scenario failure).
- **Windows DLL resolution**: on Windows, libraries are loaded with `LoadLibraryExW(..., LOAD_WITH_ALTERED_SEARCH_PATH)` using UTF-8-to-UTF-16 conversion, and OS diagnostics use `FormatMessageW` converted to UTF-8. Co-located dependent DLLs beside the plugin resolve without modifying `PATH`.

See [`examples/derived_plugin/README.md`](../examples/derived_plugin/README.md) for a minimal C99 plugin and build commands on Linux and Windows.
