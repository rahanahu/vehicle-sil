---
name: vehicle-sil-debug
description: >-
  Diagnose failed vehicle-sil simulation runs and scenario tests with low-context,
  progressive inspection. Use when vehicle_sil_launch run or test fails, times out,
  or aborts, to triage failure and end_detail JSON fields, rerun only the failing
  case with --timeline (--record-events, --record-can producing .canlog sidecars),
  drill down with python -S -m vehicle_sil_control timeline, and verify fixes with
  timeline diff.
---

# Vehicle-SIL Failure Debugging

Diagnose failed runs and scenario tests progressively while keeping context small.

**Core rule: never read raw `*.timeline.json` or binary `*.canlog` files in full.** Timeline files can contain tens of thousands of samples, and `.canlog` files are compact binary CAN ring logs. Always triage `run --json` / `test --json` first, record a timeline only for the failing case, and query both files with bounded `vehicle_sil_control timeline` commands (stdlib-only, `python -S` safe, zero gRPC dependencies).

## 1. Triage from `run --json` or `test --json` first

Before re-running anything, extract the structured failure from the JSON result you already have:

- **Overall outcome (`run --json`, or under `runs[].run` in `test --json`)**: `result`, `end`, `ok`, `message`, `findings[]`, `participants[]` (`ended`, `exit_code`, `signal`, `control_link`), and `traffic.networks[].delivered`.
- **Abnormal termination (`end_detail`)**: Present on `run --json` (and `runs[].run` in `test --json`) only when a participant failed, the controller recorded a failure reason, or `--timeout-ms` expired:
  - `failed_participant`, `failure_reason`, `timed_out`, `timeout_ms` (`timeout_ms` is non-null only when `timed_out` is `true`).
- **Scenario step failure (`scenario.steps[].failure`)**: Present on the `failed` step in `run --json` even without `--timeline`:
  - `at_ms`, `code`
  - `conditions[]`: `variable`, `expected[]` (`op`, `value`, `tolerance`, or `variable` for variable-to-variable checks), `actual`, `sample_ms`, optional `compared[]`
  - `writes[]`: `variable`, `at_ms`, `value`, `applied` (`true`, `false`, or `null`), `reason`
- **Batch test failures (`test --json`)**: Filter `runs[]` where `result == "failed"`. Each failed entry provides `rerun_args` (argument list without the executable) and `rerun_command` (shell string).

If `failure` or `end_detail` already identifies the bug (for example, a rejected write, wrong enum value, crashed ECU, or `check_failed` finding), fix it directly without recording a timeline.

## 2. Rerun only the failing case with `--timeline`

When you need time-series history, ECU logs, or CAN traffic, re-run **only** the single failing case with `--timeline`.

**Flag-placement rule for `rerun_args`**: When a configuration filename starts with `-`, `rerun_args` ends with `["--", "<config>"]`. Always insert extra flags (`--timeline`, `--record`, `--record-events`, `--record-can`, `--can-max-bytes`, `--record-after-fail-ms`) **immediately after `"run"`** (or before `"--"`), never blindly at the end.

```python
import subprocess

# rerun_args comes from test --json: failed_entry["rerun_args"]
# e.g. ["run", "simulation.yaml", "--speed", "max", "--scenario", "scenarios/a.yaml"]
# or   ["run", "--speed", "max", "--scenario", "scenarios/a.yaml", "--", "-sim.yaml"]
extra = ["--timeline", "fail.timeline.json", "--record-events", "--record-can"]
cmd = ["vehicle_sil_launch", rerun_args[0], *extra, *rerun_args[1:]]
subprocess.run(cmd, check=False)
```

Direct single-run example:

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  --record Engine.engine.speed --record-after-fail-ms 100 \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json
```

Choose recording flags deliberately:
- Plain `--timeline <file>`: records steps, input lines, variables referenced by the scenario, and any `faults[]` intervals (`placement: "can_bus_simulator"` from `faults:` rules or `placement: "ecu_gate"` from `ecu.bus.<net>.{connected,tx,rx} = false`).
- `--record <P.var>` (repeatable): adds signals not referenced by the scenario.
- `--record-events`: records virtual-timestamped `Ecu::log()` / J1939 address-claim / `ecu.connected` events.
- `--record-can`: records virtual-timestamped CAN frames across all CAN networks (essential when `traffic` reports `delivered: false` or `not_counted`).
  - **`.timeline.json` + `.canlog` pair**: `--timeline fail.timeline.json --record-can` writes **both** `fail.timeline.json` (which records the `can_log` sidecar ownership contract — including `bytes` and `sha256` — alongside a capped inline `can_frames[]` preview of up to `10,000` frames/network, `20,000` total) and a sibling binary ring log `fail.timeline.canlog` (default `64 MiB`, adjustable with `--can-max-bytes` from `65536` up to `4294967296`; suffix `.json` is replaced by `.canlog`). **Always keep both files together** when copying, archiving, or comparing—when `timeline.json` declares `can_log`, offline tools verify the sibling `.canlog` against that contract and raise an error if it is missing, incomplete/corrupted, or mismatched (runs without `--record-can` omit `can_log` and ignore any pre-existing sibling `.canlog`).
- `--record-after-fail-ms <ms>`: continues recording briefly after failure to see whether a signal was merely late.

## 3. Progressive offline timeline drill-down (`python -S`)

Set `PYTHONPATH=<tools>/python` (for prebuilt tools) or `PYTHONPATH=python` (inside a repository checkout). All `timeline` subcommands use only the Python standard library (binary `.canlog` queries lazily load `vehicle_sil_can_log_c` bundled in `<tools>/python/vehicle_sil_control/_native/`; in a repository checkout without a build yet, build it standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`).

```sh
# 1. Compact overview: scenario status, failures, per-variable min/max/final, faults, event & CAN counts, limits
python -S -m vehicle_sil_control timeline summary fail.timeline.json --json

# 2. Slice around the first failure (bounded per-series limit; includes zero-order-hold initial values)
python -S -m vehicle_sil_control timeline window fail.timeline.json \
  --around-failure --before-ms 200 --after-ms 100 --json
# Narrow further when needed: --var Engine.engine.speed --participant Dashboard --can --include-not-applied --limit 100

# 3. Check whether signals plateaued early or were still changing at failure (inspect last_change_ms)
python -S -m vehicle_sil_control timeline stats fail.timeline.json --participant Engine --json

# 4. Filter structured ECU events (only present when recorded with --record-events)
python -S -m vehicle_sil_control timeline events fail.timeline.json --level warning --json
python -S -m vehicle_sil_control timeline events fail.timeline.json --participant Engine --contains fault --json

# 5a. Check CAN recording and retention range FIRST (reads sibling .canlog automatically, or pass .canlog directly)
python -S -m vehicle_sil_control timeline can fail.timeline.json --summary --json

# 5b. Narrow CAN / J1939 frames to the target window, network, PGN, or source address
python -S -m vehicle_sil_control timeline can fail.timeline.json \
  --network J1939_CAN --pgn 0xFF10 --from-ms 150 --to-ms 350 --json
```

Check `limits` in `summary` and `dropped_gaps` in `window`/`stats`. If points, events, or CAN frames were dropped at limits, re-run with a narrower variable list, larger `--can-max-bytes`, or shorter duration before drawing conclusions across a dropped gap.

**Distinguish three different CAN findings** before diagnosing a bus issue:
1. **Not recorded or outside retention window** — `retention.available == false` (`--record-can` was off), `requested_evicted == true` / target time `< retention.oldest_ms` / `retention.dropped_frames > 0` (ring eviction, or a legacy inline-only timeline without `can_log`), or `scan_limited == true` (page forward with `--after-seq <cursor_seq>`). Do **not** claim "no frame was sent": re-run with `--record-can` and a larger `--can-max-bytes` (or if a declared `.canlog` sidecar error occurred, restore the matching sibling `.canlog`).
2. **Within retention window, no matching frame** — `retention.available == true`, `requested_evicted == false`, `scan_limited == false`, `untimed_dropped == 0`, target time falls inside `[retention.oldest_ms, retention.latest_ms]`, and `items` is empty. The passive bus observer genuinely saw no matching frame on the bus (sender never transmitted, or a `tx`/`both` fault or ECU gate canceled it before the bus).
3. **Frame on bus, target ECU reception unconfirmed** — `--record-can` taps the simulated bus passively (`vehicle_sil_can_tap_<network>`). Seeing a frame in `timeline can` proves bus transmission only, **not** that the target ECU received or processed it: an `rx`-only fault (`faults[]` with `direction: "rx"`, `drop_counts.rx_suppressed > 0`), a per-bus gate (`placement: "ecu_gate"`, e.g. `ecu.bus.<net>.rx == false`), an ID/PGN/SA/DA filter mismatch, or ECU logic can still discard it. Always cross-check `faults[]` (in `timeline summary`/`window`), `events[]`, and target ECU variables.

## 4. Verify the fix with `timeline diff`

After fixing the ECU, configuration, or scenario, re-run the same case to a second timeline file (keeping each `.timeline.json` together with its sibling `.canlog`) and compare:

```sh
python -S -m vehicle_sil_control timeline diff fail.timeline.json fixed.timeline.json --json
# Narrow comparison or tolerance: --atol 1e-6 --var Engine.engine.speed --participant Dashboard
```

From Python (stdlib-only):

```python
from vehicle_sil_control import Timeline, diff_timelines

with Timeline.load("fail.timeline.json") as tl:
    print(tl.summary()["failures"])
    print(tl.value_at("Engine.engine.speed", 200.0))
delta = diff_timelines("fail.timeline.json", "fixed.timeline.json", atol=1e-6)
print(delta["identical"], delta["variables"], delta["can"])
```

Inspect `identical`, `variables.items[]` (`first_divergence_ms`, `max_abs_diff`, `final_before`, `final_after`), `events`, `can`, and `faults` to confirm the fix resolved the failure without unintended regressions.

**Do not misinterpret uncomparable ranges in `timeline diff` as behavior changes:**
- Check `can.requested_evicted_before`, `can.requested_evicted_after`, and `can.scan_limited`: if any is `true`, `identical` is forced `false` because CAN comparison was incomplete across evicted or un-scanned chunks.
- Check `can.source_before` vs `can.source_after` (`"can_log"` vs `"inline_preview"`): a mismatch usually means one run omitted `--record-can` or is a legacy inline-only timeline without `can_log`.
- Check `common_end_ms`, `end_time_diff_ms`, and `limits.dropped` gaps before treating missing tail or gap intervals as behavioral differences.

## 5. Failure symptom triage map

| Symptom in JSON / summary | Likely cause | Next check |
|---|---|---|
| `result == "check_failed"` | Config/ECU/scenario mismatch before start | Read `check.findings[]`; run `vehicle_sil_launch check ... --json`. |
| `end_detail.timed_out == true` | ECU hung inside a step or wall-clock budget too tight | Check `timing.sim_ms` vs `wall_ms`; rerun with `--log-dir` to inspect ECU stderr. |
| `end_detail.failed_participant != null` | Required ECU crashed or exited non-zero | Inspect `participants[]` (`exit_code`, `signal`) and `--log-dir` logs. |
| `failure.writes[].applied == false` | Write rejected (range, read-only, late, disconnected) | Read `failure.writes[].reason`; re-check variable schema via `check --json`. |
| `failure.conditions[]` shows `actual` still moving at `sample_ms` | Response slower than `timeout_ms` / `within_ms` or step lag | Check `timeline stats` `last_change_ms` and `window --around-failure` with `--record-after-fail-ms`. |
| `failure.conditions[]` shows `actual` stuck at initial value | Bus frame not delivered, `faults[]`/gate cut, address-claim conflict, or ECU logic | Check `traffic.networks[].delivered`, `control_link.state`, `faults[]` in `timeline summary`, and `timeline can --summary --json` before filtering frames. |
| `result == "incomplete"` (exit 5) | `--stop-at-ms` cut off scenario before completion | Increase or omit `--stop-at-ms` when running with `--scenario`. |
