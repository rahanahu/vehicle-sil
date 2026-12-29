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

- **`--expect-xl` values**: `100,0,0,0` above is the Fake XL test-driver example (`vehicle_sil_vector_xl_bridge_on_fake`). With the real Vector XL driver, substitute the actual `hw_type,hw_index,serial,hw_channel` reported by `vehicle_sil_vector_xl_bridge --list-targets --json` for your target channel.
- **Channel contention scope**: `vehicle_sil_vector_xl_bridge` places an OS-level bridge mark scoped to the virtual device (`xl-virtual-<hw_type>-<hw_index>`) on Vector Virtual CAN or to each physical channel (`xl-<hw_type>-<hw_index>-<serial>-<hw_channel>`). When started from the GUI (`vehicle-sil-gui --direct-xl`), the GUI server reserves the selected channel by the 5-tuple `(target, hw_type, hw_index, serial, hw_channel)` (where `target` is `"virtual"` or `"physical"`, distinct from the 4-field `--expect-xl` CLI argument `hw_type,hw_index,serial,hw_channel`) within that server and surfaces external bridge marks as shared. Running `vehicle_sil_diagnostic_xl` directly from the CLI does not place a bridge mark, so other bridge processes' `--list-targets` output will not report it in `in_use`.

- Prints `vector-xl-ready` once on `stdout` (flushed) after port activation and the first real-time `Host` application step complete without a stop request or fault.
- Optional `--stop-on-stdin-eof`: requires the parent to pass a dedicated `stdin` pipe (an anonymous pipe for managed launchers such as the GUI server on Windows) and stops cleanly (`exit 0`) when that pipe reaches EOF. On POSIX, `--stop-on-stdin-eof` checks `S_ISFIFO` with `O_RDONLY` (excluding `O_PATH`), so read-only named FIFOs are also accepted, whereas `O_RDWR`/`O_PATH` FIFOs, regular files, `/dev/null`, sockets, PTYs, closed `stdin`, and write-end pipes (and any non-pipe `stdin` on Windows) are rejected with `exit 3` before opening the driver/port. An already-closed pipe exits `0` without opening the driver/port. Omitting `--stop-on-stdin-eof` keeps the default CLI behavior of ignoring `stdin`.
- If the initial controller chip-state query is refused before any query is answered, prints one line `vector-xl-monitor-unavailable <reason>` on `stderr` and continues running without promoting to a Fault. Subsequent chip-state failures after monitoring was established still terminate with Fault (`exit 1`).
- **Start failure and no unconditional retry:** port activation and real-time stepping start before `vector-xl-ready` is flushed and observed by a caller. Even if startup fails (for example, ready-line write failure, pre-ready fault, or caller startup timeout), CAN frames (`0x701`) may already have been transmitted on the bus; callers must not unconditionally retry a failed start.
- Errors and fault reasons go to `stderr`.
- Exit codes: `0` normal stop (`SIGINT` / `SIGTERM` / `Ctrl+Break` / console closed / `--stop-on-stdin-eof` EOF) or `--help`, `1` runtime fault, `3` setup failure (missing/mismatched/indistinguishable channel, non-pipe `--stop-on-stdin-eof`, or driver/port error), `4` invalid arguments.
