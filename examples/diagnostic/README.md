# Diagnostic Example (SIL Kit and Direct Vector XL)

[日本語](README.ja.md)

This example runs one shared CAN diagnostic client (`diagnostic_core.hpp`) through two thin entrypoints:

- `vehicle_sil_diagnostic`: standard `ecu_main` executable (`Ecu::can("DIAG_CAN")`, `on_step`), built on every platform with zero dependency on Vector XL or `vxlapi`. Its `--describe` output announces `"vector-xl-direct"` in `features` to declare the paired direct Vector XL executable contract (not DLL or hardware availability).
- `vehicle_sil_diagnostic_xl`: direct Vector XL executable (no SIL Kit participant, Registry, or virtual clock), built only on Windows when the Vector XL Driver Library SDK is detected.

## Test-only protocol parameters

This example uses a minimal test-only request/response sequence on a dedicated test bus (`DIAG_CAN`). It is not a generic diagnostic standard (such as UDS or OBD-II) or a real-vehicle command.

- Sends 1 request `100 ms` after the first step (no automatic retries)
- Standard 11-bit CAN ID `0x701` (request) and `0x709` (response) with a 1-byte correlation payload (`0x01`)
- `30 ms` response timeout (`send_time <= ts < send_time + 30 ms`)

## Running on SIL

```sh
vehicle_sil_diagnostic --describe
vehicle_sil_diagnostic --local --run-for-ms 200
vehicle_sil_diagnostic --registry-uri silkit://localhost:8500
```

## Running directly on Vector XL (Windows with Vector XL SDK)

First inspect the available channels and read `hw_type`, `hw_index`, `serial`, and `hw_channel` from `can` in `--list-targets --json`:

```sh
vehicle_sil_vector_xl_bridge --list-targets --json
vehicle_sil_diagnostic_xl --xl-target virtual --xl-channel 1 --expect-xl 100,0,0,0
```

- Prints `vector-xl-ready` once on `stdout` (flushed) after port activation and the first real-time `Host` application step complete without a stop request or fault.
- Errors and fault reasons go to `stderr`.
- Exit codes: `0` normal stop (`SIGINT` / `SIGTERM` / `Ctrl+Break` / console closed) or `--help`, `1` runtime fault, `3` setup failure (missing/mismatched/indistinguishable channel or driver/port error), `4` invalid arguments.
