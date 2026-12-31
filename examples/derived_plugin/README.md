# Derived variable plugin example

[日本語](README.ja.md)

This directory contains a standalone C99 derived variable plugin (`efficiency_plugin.c`) and its declarative manifest (`derived.json`, validated against `schema/derived.schema.json`). You can compile and attach new plugins without modifying or rebuilding `vehicle-sil`.

## Build the shared library

With a packaged tools archive (header at `include/vehicle_sil/scenario/derived_plugin_v1.h`), pass `-Itools/current/include` (or `-I<tools>/include`). From a repository checkout, pass `-I../../libs/scenario/include`.

### Linux

```bash
# Packaged tools archive:
cc -std=c99 -O2 -Wall -Wextra -Werror -shared -fPIC \
  -Itools/current/include \
  efficiency_plugin.c -o libefficiency_monitor.so

# Repository checkout:
cc -std=c99 -O2 -Wall -Wextra -Werror -shared -fPIC \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o libefficiency_monitor.so
```

### Windows (MSYS2 UCRT64)

```bash
# Packaged tools archive:
gcc -std=c99 -O2 -Wall -Wextra -Werror -shared -static-libgcc \
  -Itools/current/include \
  efficiency_plugin.c -o efficiency_monitor.dll

# Repository checkout:
gcc -std=c99 -O2 -Wall -Wextra -Werror -shared -static-libgcc \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o efficiency_monitor.dll
```

> **ABI note:** `config_json` passed to `create(config_json, config_json_len, out_handle)` is not guaranteed to be NUL-terminated. `efficiency_plugin.c` copies `config_json_len` bytes into a NUL-terminated buffer (with an upper-bound check), validates `isfinite()` and `ratio_min <= ratio_max`, and checks `VSIL_SAMPLE_VALID` and finiteness in `step()`.

When a dependency becomes unavailable during a `--timeline` run, previously observed derived series record `derived_invalid` in `series[].gaps` and resume cleanly on the next new sample.

## Validate and run

```bash
# 1. Declarative check (loads no shared library)
vehicle_sil_launch check simulation.yaml \
  --scenario scenario.yaml \
  --derived derived.json

# 2. Run with explicit authorization
vehicle_sil_launch run simulation.yaml \
  --scenario scenario.yaml \
  --derived derived.json \
  --allow-derived-plugin efficiency_monitor="$(pwd)/libefficiency_monitor.so" \
  --timeline out.timeline.json
```

See [docs/derived-plugins.md](../../docs/derived-plugins.md) for full manifest, ABI, and runtime semantics.
