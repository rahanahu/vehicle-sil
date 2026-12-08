---
trigger: model_decision
description: "Apply when adding or modifying tests (C++, Python, GUI server, Playwright E2E, or tests/**/CMakeLists.txt) to prevent CI flakiness under 4-vCPU parallel load, TSan 4x scaling, and MSYS2 Windows."
---

# Test stability and Windows/MSYS2 rules

Follow [Test development](../../docs/code-map-testing.md) alongside these invariants whenever adding or editing tests:

1. **Use event sync and virtual-time boundaries instead of wall-clock waits**
   - Replace `sleep`, `waitForTimeout`, and tight `elapsed < X` checks with `threading.Event`, Promise/route gates, `until_async`, Playwright state/locator/response waits, or C++ `eventually()`.
   - When asserting sample/frame counts near a virtual-time stop boundary, pin the end with `detail::set_virtual_time_end` (or `VirtualTimeOptions::end`) rather than relying on `stop_at` alone; prevent `--scenario` startup `pause` races by starting at `--speed 0.0001` (`speed: 1e-4`) before restoring speed.
   - When scaling an upper bound with `scaled()` / `scaled_timeout()`, scale or gate the corresponding workload/timeout so the assertion never becomes vacuous under `VEHICLE_SIL_TEST_TIMEOUT_SCALE > 1` (and never scale negative "does not happen" checks).

2. **Never share tiny fault timeouts with happy paths**
   - Scope short fault-triggering flags (`--timeout-ms`, `--participant-start-timeout-ms`, `--participant-stop-timeout-ms`) exclusively to the timeout-fault case; never pass them or apply `min(scaled(...), cap)` caps to normal or recovery runs.

3. **Keep ports, subprocess IPC, and CTest timeouts safe**
   - Bind `127.0.0.1:0` (reading the assigned port after startup) instead of `free_port()` unless the test explicitly verifies fixed-port behavior.
   - Write child-to-parent PID, ready, marker, and credential files to a `.tmp` file, `flush` and `close`, then atomically replace via `os.replace` / `MoveFileExA` (`rename`), matching narrow/wide filename encoding on Windows.
   - Use `_vehicle_sil_scaled_ctest_timeout(...)` instead of raw numeric `TIMEOUT` values on `add_test` entries in `tests/**/CMakeLists.txt`.

4. **Handle Windows / MSYS2 differences on Linux**
   - When overriding `HOME` in a test environment, also set `USERPROFILE` (and `HOMEDRIVE` / `HOMEPATH` as needed) so Windows `Path.home()` / `expanduser` honors it; cover OS-branching scripts with Linux-runnable tests that mock `os.name == "nt"`.
   - Never run hundreds of test cases sequentially in one MSYS2 `bash` loop (forking is orders of magnitude slower on Windows); chunk across parallel workers or evaluate in Python.
