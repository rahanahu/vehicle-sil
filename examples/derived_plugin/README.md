# Derived variable plugin example

[日本語](README.ja.md)

This directory contains a standalone C99 derived variable plugin (`efficiency_plugin.c`) and its declarative manifest (`derived.json`). You can compile and attach new plugins without modifying or rebuilding `vehicle-sil`.

## Build the shared library

### Linux

```bash
cc -std=c99 -O2 -shared -fPIC \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o libefficiency_monitor.so
```

### Windows (MSYS2 UCRT64)

```bash
gcc -std=c99 -O2 -shared -static-libgcc \
  -I../../libs/scenario/include \
  efficiency_plugin.c -o efficiency_monitor.dll
```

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
