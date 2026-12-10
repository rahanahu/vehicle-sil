# Verifying the first active sample after communication recovery

[日本語](README.ja.md)

This example runs two 10 ms CAN ECUs (`Sender` and `Receiver`) to show why `wait_until` followed by an immediate `expect`—or `expect` with `within_ms`—can falsely pass when an ECU publishes a stale cached value on its very first `active` cycle after recovery, and how to test it reliably instead.

## What the ECUs model

- `Sender` (`sender/main.cpp`) sends `sender.oil_temp` on `CAN0` (`0x100`) every 10 ms.
- `Receiver` (`receiver/main.cpp`) outputs `receiver.oil_temp` with `VariableOptions::availability`. After 100 ms without frames it marks `receiver.oil_temp` `inactive` while keeping the last cached value (`90` degC).
- When `Sender` reconnects with a new value (`40` degC):
  - With `Receiver.receiver.buggy_first_cycle: false` (**normal / fixed**), `Receiver` updates `oil_temp` to `40` in the same 10 ms cycle that transitions availability `inactive -> active` (`810 ms`).
  - With `Receiver.receiver.buggy_first_cycle: true` (**buggy**), `Receiver` transitions availability to `active` at `810 ms` while still holding `90`, and applies `40` one cycle later at `820 ms`.

## Why `wait_until` + `expect` and `within_ms` miss the bug

```sh
cd build/linux-gcc-debug/examples/first_cycle_recovery
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/antipattern_wait_until_and_within.yaml \
  --param buggy_first_cycle=true
```

1. `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` sees `active` at `810 ms` (`at_ms: 810`), but a wait step ends at `P + time_step_ms` (where `P` is the next controller step after `810 ms`; here `P = 820 ms`, `end_ms = 830 ms`). An immediate `expect` runs at `830 ms` and passes on `40`.
2. `expect: { Receiver.receiver.oil_temp: { availability: active, eq: 55 } }` with `within_ms: 300` only requires *some* sample in the window to match both, so it skips the stale sample on the first `active` cycle and passes one cycle later.

## Pattern 1: Known recovery time (fixed `at_ms`)

When the recovery frame arrives at a known virtual time (`800 ms` -> first `Receiver` cycle at `810 ms`), assert both `availability` and the expected value at that exact `at_ms` without `within_ms`:

```sh
# Normal / fixed -> exit 0 (PASS)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/known_recovery_fixed_time.yaml

# Buggy -> exit 1 (FAIL at 810 ms: actual 90, expected eq 40)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/known_recovery_fixed_time.yaml \
  --param buggy_first_cycle=true
```

## Pattern 2: Variable recovery time (saved `--timeline`)

When recovery time is not fixed in advance, run `wait_until: { Receiver.receiver.oil_temp: { availability: active } }` with `--timeline`, then run `check_first_active_sample.py` (`python3 -S` stdlib-only) to locate the `inactive -> active` transition in `series[].availability` and prove the sampled value at that exact timestamp:

```sh
# Normal / fixed -> exit 0 (PASS at 470 ms)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/variable_recovery_wait.yaml \
  --timeline normal.timeline.json
PYTHONPATH=../../../../python python3 -S check_first_active_sample.py \
  normal.timeline.json --var Receiver.receiver.oil_temp --expected 40

# Buggy -> exit 1 (FAIL at 470 ms: value 90, expected 40)
../../tools/launch/vehicle_sil_launch run simulation.yaml \
  --scenario scenarios/variable_recovery_wait.yaml \
  --param buggy_first_cycle=true \
  --timeline buggy.timeline.json
PYTHONPATH=../../../../python python3 -S check_first_active_sample.py \
  buggy.timeline.json --var Receiver.receiver.oil_temp --expected 40
```

`check_first_active_sample.py` also fails if recovery never occurred (no `inactive -> active` transition) or if the value at the transition timestamp cannot be proven (missing availability history, `availability_dropped` or `limits.dropped` gaps, `last_ms` before the transition, `null` value, `control-link-late-values`, or `samples: as_sent` without an exact sampled point at the transition timestamp).
