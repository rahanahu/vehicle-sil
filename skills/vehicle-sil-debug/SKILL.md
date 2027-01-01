---
name: vehicle-sil-debug
description: >-
  Diagnose failed vehicle-sil simulation runs and scenario tests with low-context,
  progressive inspection. Use when vehicle_sil_launch run or test fails, times out,
  or aborts, to triage failure, can_evidence (expect_can), and end_detail JSON fields,
  rerun only the failing case with --timeline (--record-events, --record-can producing
  .canlog sidecars), drill down with tools/current/bin/vehicle-sil-control timeline
  (summary, window, stats, events, can, j1939 --detail, --codec signal decode, Vector ASC
  export), and verify fixes with timeline diff.
---

# Vehicle-SIL Failure Debugging

Diagnose failed runs and scenario tests progressively while keeping context small.

**Core rule: never read raw `*.timeline.json`, binary `*.canlog`, or full `*.stderr.log` files into context.** Timeline files can contain tens of thousands of samples, `.canlog` files are compact binary CAN ring logs, and stderr logs can be megabytes long. Always redirect stdout JSON and raw stderr to separate files (`> test.json 2> test.stderr.log`), triage only a compact summary (`passed`/`failed` counts, failed cases, `failure`/`end_detail`, and `rerun_args`) first, record a timeline only for the failing case, and query timelines with narrowed `--var` / time window / CAN filters. Keep **no gRPC** distinct from **no native library**: `python -S` needs zero gRPC packages, JSON-only / legacy inline timelines need only Python stdlib, and binary `.canlog` queries (including timelines declaring `can_log`) lazily load `vehicle_sil_can_log_c` (bundled in `tools`; standalone build from source).

## 1. Triage from `run --json` or `test --json` first

Save stdout JSON and raw stderr to separate files first, then extract a compact summary rather than loading full JSON or stderr logs:

```sh
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json > test.json 2> test.stderr.log
python3 -S -c 'import json; d=json.load(open("test.json")); print({"result": d["result"], "passed": d["passed"], "failed": d["failed"], "skipped": d["skipped"], "failed_runs": [{"variant": r["variant"], "scenario": r["scenario"], "case": r.get("case"), "rerun_args": r.get("rerun_args")} for r in d["runs"] if r["result"] == "failed"]})'
```

Inspect these structured fields from `run --json` (or `runs[].run` for failed entries in `test --json`):

- **Overall outcome (`run --json`, or under `runs[].run` in `test --json`)**: `result`, `end`, `ok`, `message`, `findings[]`, `participants[]` (`ended`, `exit_code`, `signal`, `control_link`), and `traffic.networks[].delivered`.
- **Abnormal termination (`end_detail`)**: Present on `run --json` (and `runs[].run` in `test --json`) only when a participant failed, the controller recorded a failure reason, or `--timeout-ms` expired:
  - `failed_participant`, `failure_reason`, `timed_out`, `timeout_ms` (`timeout_ms` is non-null only when `timed_out` is `true`).
- **Scenario step failure (`scenario.steps[].failure`)**: Present on the `failed` step in `run --json` even without `--timeline`:
  - `at_ms`, `code`
  - `conditions[]`: `variable`, `expected[]` (`op`, `value`, `tolerance`, or `variable` for variable-to-variable checks), `actual`, `sample_ms`, optional `compared[]`
  - `writes[]`: `variable`, `at_ms`, `value`, `applied` (`true`, `false`, or `null`), `reason`
- **`run --json` vs `timeline.json` step/failure key mapping** (do not confuse the two wire schemas when writing one-liners):

  | Concept | `run --json` (`scenario.steps[]`) | `timeline.json` (`steps[]`) | `timeline summary --json` (`failures[]`) |
  |---|---|---|---|
  | Step outcome | `steps[].status` (`"passed"`, `"failed"`, `"unfinished"`, `"not_run"`, `"skipped"`) | `steps[].status` (same values) | Only failed steps listed in `failures[]` |
  | Failure detail object | `steps[].failure` (present on the failed step) | `steps[].failed` (`null` unless failed; object when failed) | Each `failures[]` item (`at_ms`, `code`, `conditions[]`, `writes[]`) |
  | Actual sampled value on failed condition | `failure.conditions[].actual` (paired with `variable`, `expected[]`) | `failed.conditions[].value` (paired with `condition` index into `watch.conditions[]`) | `failures[].conditions[].value` |
  | Failed write target & point link | `failure.writes[]` (`variable`, `at_ms`, `value`, `applied`, `reason`) | `failed.writes[]` (same fields plus `point` index into written series) | `failures[].writes[]` |
- **`expect_can` assertion evidence (`scenario.steps[].can_evidence`)**: Present on every decided (`passed` or `failed`) `expect_can` step in `run --json` (and `runs[].run.scenario.steps[]` in `test --json`, and `steps[]` in `--timeline` — read it from `run.json`/`rerun.json`, as `timeline summary` does not embed `can_evidence`):
  - Target & timing: `network`, `kind` (`"j1939"` or `"raw"`), optional `message` (codec message name), `pgn`/`sa`/`da` (for `j1939`) or `can_id`/`extended` (for `raw`), plus `at_ms`, `observable_at_ms`, optional `started_at_ms` (multi-frame TP), and optional `ack_at_ms` (RTS/CTS) when `matched_count > 0` (timing fields are omitted when `matched_count == 0`).
  - Decision: `matched_count` (`0` = no complete target message arrived in `[start_ms, at_ms]`; `>= 1` = target message(s) arrived and signal check failed — first target for `match: first`, last mismatch for `match: any`), `signals[]` (`{name, expected, actual, state, matched}`).
  - Direct `.canlog` links (present when `--record-can` is enabled and `matched_count > 0`): `first_seq` and `last_seq` for `j1939`, or `seq` for `raw` (`last_seq` is emitted for `j1939` only).
- **Batch test failures (`test --json`)**: Filter `runs[]` where `result == "failed"`. Each failed entry provides `rerun_args` (argument list without the executable, suitable for `shell=False` invocation — especially on Windows) and `rerun_command` (POSIX shell display only, **not** Windows cmd/PowerShell copy-paste).

If `failure`, `can_evidence`, or `end_detail` already identifies the bug (for example, a rejected write, wrong enum value, decoded signal mismatch in `can_evidence.signals[]`, crashed ECU, or `check_failed` finding), fix it directly without recording a timeline.

### Fast `expect_can` drill-down (`can_evidence` → exact message / raw frames)

When an `expect_can` step fails and you need the underlying payload, TP transfer status, or constituent raw wire frames, rerun **only** the failing case with `--timeline fail.timeline.json --record-can` (saving `> rerun.json`), then branch on `can_evidence.matched_count`:

- **`matched_count > 0` (target arrived, signal/length mismatch)**: Read `can_evidence.first_seq` (`j1939`) or `can_evidence.seq` (`raw`) from `rerun.json` and jump directly to that single row—zero bulk scanning:
  - J1939 (`.dbc`, `.yaml`/`.yml`, or canonical `schema_version: 1` `.json` codec): `tools/current/bin/vehicle-sil-control timeline j1939 fail.timeline.json --detail <first_seq> --codec <NETWORK>=<FILE> --json` (returns full 1–1785 B payload, decoded signals, and only its chronological constituent raw `frames[]`; for `.yaml`/`.yml` codecs, run `python3 get_tools.py --setup-venv` once first so `.venv` has PyYAML).
  - Raw CAN: `tools/current/bin/vehicle-sil-control timeline can fail.timeline.json --after-seq <seq-1> --limit 1 --codec <NETWORK>=<FILE> --json`.
- **`matched_count == 0` (no complete target message arrived in `[step.start_ms, step.at_ms]`)**: Check `timeline can fail.timeline.json --summary --json` first (retention/drops), then query `timeline j1939 fail.timeline.json --network <net> --pgn <pgn> --from-ms <start_ms> --to-ms <at_ms> --limit 50 --json` **without filtering `--status complete`** to catch `aborted_by_sender` / `aborted_by_receiver` / `timed_out` / `incomplete` TP transfers (then `--detail <first_seq>` on any aborted transfer). If nothing matches that PGN, broaden to `--network <net> --from-ms <start_ms> --to-ms <at_ms> --limit 50` (or rerun with `--record-after-fail-ms` to check if the message was simply late, and check `faults[]` in `timeline summary`).

## 2. Rerun only the failing case with `--timeline`

When you need time-series history, ECU logs, or CAN traffic, re-run **only** the single failing case with `--timeline`.

**Flag-placement and isolation rule for `rerun_args`**: Save the original scenario/config, variant, effective arguments, and external dependencies, then rerun the selected failure in a **new Run** with a **new output directory** from the original working directory (never overwrite originals). `rerun_args` prefixes `./` only to relative config paths starting with `-` and places the config right after `"run"` (no trailing `["--", "<config>"]`), keeping `--key=value` for `--`-prefixed option values. New reports allow appending extra flags at the end, and inserting them **immediately after `"run"`** stays compatible with legacy `["--", "<config>"]` reports as well:

```python
import subprocess

# rerun_args comes from test --json: failed_entry["rerun_args"]
# e.g. ["run", "simulation.yaml", "--speed", "max", "--scenario", "scenarios/a.yaml"]
# or   ["run", "./-sim.yaml", "--speed", "max", "--scenario", "scenarios/a.yaml"]
# (legacy reports may end with ["--", "-sim.yaml"]; inserting after "run" handles both)
extra = ["--timeline", "replay-001/fail.timeline.json", "--record-events", "--record-can"]
cmd = ["vehicle_sil_launch", rerun_args[0], *extra, *rerun_args[1:]]
subprocess.run(cmd, shell=False, cwd=original_cwd, check=False)
```

See `examples/launch_control/rerun_and_compare.py` (stdlib-only, `python -S` safe) for a complete rerun + R05 comparison template, `examples/launch_control/continuous_cases.py` (`python -S` safe) for cleanup-gated batch runs, and `examples/launch_control/parallel_and_control.py` for combined B4 `parallel` + A5/A6 `Control` sessions. (Offline JSON timelines and `Serve`/`Launch` wrappers need only stdlib; gRPC loads only on `control()`, and `vehicle_sil_can_log_c` loads lazily for `.canlog`.)

Direct single-run example:

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  --record Engine.engine.speed --record Dashboard.dashboard.engine_speed --record-after-fail-ms 100 \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json > rerun.json 2> rerun.stderr.log
```

Choose recording flags deliberately:
- Plain `--timeline <file>`: records steps, input lines, variables referenced by the scenario, and any `faults[]` intervals (`placement: "can_bus_simulator"` from `faults:` rules or `placement: "ecu_gate"` from `ecu.bus.<net>.{connected,tx,rx} = false`).
- `--record <P.var>` (repeatable): adds only the extra signals you need that are not referenced by the scenario.
- `--record-events`: records virtual-timestamped `Ecu::log()` / J1939 address-claim / `ecu.connected` events.
- `--record-can`: records virtual-timestamped CAN frames across all CAN networks (essential when `traffic` reports `delivered: false` or `not_counted`).
  - **`.timeline.json` + `.canlog` pair**: `--timeline fail.timeline.json --record-can` writes **both** `fail.timeline.json` (which records the `can_log` sidecar ownership contract — including `bytes` and `sha256` — alongside a capped inline `can_frames[]` preview of up to `10,000` frames/network, `20,000` total) and a sibling binary ring log `fail.timeline.canlog` (default `64 MiB`, adjustable with `--can-max-bytes` from `65536` up to `4294967296`; suffix `.json` is replaced by `.canlog`). **Always keep both files as a pair** when moving, copying, or sharing them—offline tools verify and read the sibling `.canlog` **only** when `timeline.json` declares `can_log` and raise an error if it is missing, incomplete/corrupted, or mismatched (runs without `--record-can` omit `can_log` and ignore any pre-existing sibling `.canlog`).
- `--record-after-fail-ms <ms>`: continues recording briefly after failure to see whether a signal was merely late.

## 3. Progressive offline timeline drill-down (`vehicle-sil-control`)

Use the packaged wrapper `tools/current/bin/vehicle-sil-control` (or `vehicle-sil-control` when `tools/current/bin` is on `PATH`). It automatically runs offline stdlib/native `timeline` commands under `python3 -S -P` (zero gRPC), and automatically picks `.venv` (set up once via `python3 get_tools.py --setup-venv`) when `.yaml`/`.yml` codecs or `migrate-check` need PyYAML. Distinguish **no gRPC** from **no native library** and **PyYAML**:
- **Stdlib-only**: JSON-only and legacy inline timelines (without `can_log`) run on Python 3.11+ stdlib alone.
- **Native library (zero gRPC)**: Binary `.canlog` queries (`timeline can`, `timeline j1939`, `timeline export`, `timeline diff` on timelines declaring `can_log`, and `CanCodecRegistry`) lazily load `vehicle_sil_can_log_c` (bundled in `tools/current/python/vehicle_sil_control/_native/`).
- **Codec files (`--codec`)**: `.dbc` and canonical `.json` (`schema_version: 1`, produced by `dbc_to_codec_json()` or `yaml_to_codec_json()`) require zero PyYAML and run under `python3 -S -P` via `vehicle-sil-control`. `.yaml`/`.yml` codecs (`vehicle_sil_codec: 1`, `schema/codec.schema.json`) and `migrate-check` lazily import PyYAML (installed into `.venv` by `python3 get_tools.py --setup-venv`).
- **Source-checkout / manual Python fallback**: Inside a `vehicle-sil` source checkout without packaged tools, build `vehicle_sil_can_log_c` (`cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`) and run `PYTHONPATH=python python3 -S -m vehicle_sil_control ...` (drop `-S`, or use `uv run --no-project --with pyyaml python -P -m vehicle_sil_control ...`, when passing `.yaml`/`.yml` codecs or `migrate-check`).

Follow this progressive drill-down (**failure reason → virtual time → bus/PGN → target message → constituent raw frames**) without dumping large recordings:

```sh
# 1. Compact overview: scenario status, failures (failure.at_ms), per-variable min/max/final, faults, event & CAN counts, limits
tools/current/bin/vehicle-sil-control timeline summary fail.timeline.json --json

# 2. Slice around the first failure, narrowed by --var and per-signal --limit (`limit_per_series`, NOT global across all signals)
tools/current/bin/vehicle-sil-control timeline window fail.timeline.json \
  --var Engine.engine.speed --var Dashboard.dashboard.engine_speed \
  --around-failure --before-ms 200 --after-ms 100 --limit 50 --json

# 3. Check whether signals plateaued early or were still changing at failure (inspect last_change_ms)
tools/current/bin/vehicle-sil-control timeline stats fail.timeline.json --participant Engine --json

# 4. Filter structured ECU events (only present when recorded with --record-events)
tools/current/bin/vehicle-sil-control timeline events fail.timeline.json --level warning --json
tools/current/bin/vehicle-sil-control timeline events fail.timeline.json --participant Engine --contains fault --json

# 5a. Check CAN retention range and per-network drops FIRST (optionally --buckets N [--exact] to locate bursts)
tools/current/bin/vehicle-sil-control timeline can fail.timeline.json --summary --json
tools/current/bin/vehicle-sil-control timeline can fail.timeline.json --network J1939_CAN --buckets 20 --json

# 5b. Search reconstructed J1939 messages (1 message = 1 row across single-frame, BAM, and RTS/CTS) around failure time
tools/current/bin/vehicle-sil-control timeline j1939 fail.timeline.json \
  --network J1939_CAN --pgn 0x1FF20 --from-ms 150 --to-ms 350 --limit 50 --codec wide20.dbc --json
# Filter aborted/incomplete transfers directly:
tools/current/bin/vehicle-sil-control timeline j1939 fail.timeline.json \
  --network J1939_CAN --transport rts_cts --status aborted_by_sender --from-ms 150 --to-ms 350 --json

# 5c. Drill into ONE target J1939 message by its canonical first_seq (full 1-1785 B payload, decoded signals, constituent raw frames[])
tools/current/bin/vehicle-sil-control timeline j1939 fail.timeline.json \
  --detail 3 --codec J1939_CAN=wide20.dbc --json

# 5d. Query raw CAN wire frames directly (classic CAN IDs, FD/RTR, or raw 29-bit headers like TP.CM 0xEC00 / TP.DT 0xEB00)
# Supports exact --id / --pgn as well as 3-rule hex prefix filters --id-prefix / --pgn-prefix:
tools/current/bin/vehicle-sil-control timeline can fail.timeline.json \
  --network J1939_CAN --pgn 0xEC00 --from-ms 150 --to-ms 350 --limit 50 --json
tools/current/bin/vehicle-sil-control timeline can fail.timeline.json \
  --network J1939_CAN --pgn-prefix F00 --from-ms 150 --to-ms 350 --limit 50 --json
tools/current/bin/vehicle-sil-control timeline can fail.timeline.json \
  --network CAN1 --id-prefix 0x10 --from-ms 150 --to-ms 350 --limit 50 --codec raw.dbc --json

# 6. Export a narrowed bus/time window to Vector ASC (requires binary .canlog or verified .timeline.json sidecar)
tools/current/bin/vehicle-sil-control timeline export fail.timeline.json \
  --format asc -o fail_window.asc --network J1939_CAN --from-ms 150 --to-ms 350 --json
```

Check `limits` and per-variable `gaps_count` / `gap_reasons` (rendered as ` gaps=<N> (...)` in text output only when `gaps_count > 0`) in `summary`, and `dropped_gaps` in `window`/`stats` (and `series[].gaps[]` entries such as `ecu_stopped`, `disconnected`, `generation_changed`, `schema_incompatible`, or `derived_invalid` when a derived variable's dependency became unavailable). Note that `--limit` in `timeline window` is a **per-signal (`limit_per_series`) limit**, so always pass `--var` / `--participant` as well when many variables exist. If points, events, or CAN frames were dropped at limits, re-run with a narrower variable list, larger `--can-max-bytes`, or shorter duration before drawing conclusions across a dropped gap.

**Quick `--json` key reference (avoid one-liner key mismatches):**
- `timeline summary --json`: variable entries use `variables.items[].name` (whereas `timeline diff --json` uses `variables.items[].variable`).
- `timeline j1939 --detail <FIRST_SEQ> --codec ... --json`: when `found` is `true`, `decoded` is at the top level (`d["decoded"]`, omitted when `found` is `false`), whereas list mode places `decoded` on each row (`d["items"][i]["decoded"]`).
- Offline helper `can_log_path_for` lives in `vehicle_sil_control.can_log` (`from vehicle_sil_control.can_log import can_log_path_for`), not at package root.

### Reconstructed J1939 (`timeline j1939`), `--codec`, and ASC export rules

- **Raw `timeline can --pgn` vs reconstructed `timeline j1939 --pgn`**: `timeline can --pgn` filters raw 29-bit CAN wire headers (so multi-packet BAM / RTS-CTS frames appear under TP.CM `0xEC00` and TP.DT `0xEB00`), whereas `timeline j1939 --pgn` filters **reconstructed original payload PGNs** (single-frame + BAM + RTS/CTS). `timeline j1939` requires a `.canlog` file or a `.timeline.json` with a verified sibling `.canlog` sidecar (inline-only `.timeline.json` files without `can_log` exit with code 1).
- **Compact list vs `--detail <FIRST_SEQ>`**: In `timeline j1939` list mode, constituent `frames[]` are omitted and payloads longer than 16 bytes are compacted to `data_preview` (first 16 bytes) with `data_truncated: true` (omitting full `data` unless `--full-data` is passed; `--codec` still decodes the full payload in memory before compacting). Pass a row's canonical `first_seq` to `--detail <FIRST_SEQ>` (mutually exclusive with list filter/paging flags) to inspect the full 1–1785 B payload, decoded signals, `evicted` / `partial_frames_evicted`, and **only that message's chronological constituent raw `frames[]`**.
- **Codec binding (`--codec`, `--dbc-mode`)**: Repeat `--codec <NETWORK>=<FILE>` (`.dbc`, `.yaml`, `.yml`, or canonical `.json`); bare `<FILE>` is accepted only when exactly one `--network` is passed (therefore always use `<NETWORK>=<FILE>` with `--detail`). Use `--dbc-mode {auto,raw,j1939}` (default `auto`) for `.dbc` files. YAML codec files require `vehicle_sil_codec: 1` (`schema/codec.schema.json`) and YAML 1.2 Core rules (no `010`, `0b`, `0o`, `1_000`, `<<` merge, or anchors; `scale`/`offset`/`min`/`max` accept exact decimal/fraction strings; omit unused optional fields rather than writing `null`); canonical `.json` codecs use a separate `schema_version: 1` format (generated by `dbc_to_codec_json()` / `yaml_to_codec_json()`, not `vehicle_sil_codec: 1`). Overlapping definitions on the same bus fail atomically with exit code 1. Decoded output uses exact decimal strings for 64-bit integer fields (`raw`, `raw_min`, `raw_max`) alongside `raw_hex`, supports >8-byte TP payloads and negative `scale`, and suppresses physical values (`decoded.status == "transfer_incomplete"`, `signals: []`) on incomplete/aborted TP transfers.
- **Vector ASC export (`timeline export`)**: Requires a `.canlog` or verified `.timeline.json` sidecar (not inline-only timelines; not an open live ring). Do not combine `-o -` (stdout) with `--json` (exit code 2); output paths aliasing the input or sidecar `.canlog` are rejected. Use `--on-unsupported error|skip` (default `error`) for unrepresentable frames (negative timestamp or `fd`+`rtr`). Always inspect the 3-axis `--json` report: `execution`, `source_gaps` (`may_have_gaps`, `requested_evicted`, `matching_networks_have_untimed_drops`), and `conversion` (`has_value_or_frame_loss`, `value_losses`, `skipped_reasons`). Exported `.asc` files are verified with `python-can` `ASCReader` (not verified on commercial Vector CANalyzer/CANoe).

**Distinguish four CAN query outcomes plus bus-vs-ECU reception** so an empty CAN/J1939 page (`items: []`) is never misread as "no frames sent":
1. **Not recorded (`retention.available == false`)**: `--record-can` was off (or legacy timeline had no CAN data).
2. **Not yet scanned (`scan_limited == true`, `has_more == true`, `cursor_seq != null`)**: chunk scan budget ran out before reaching later chunks. Even if `items` is empty, continue paging until `has_more == false`:
   - `timeline can`: pass `--after-seq <cursor_seq>` (`--before-seq <cursor_seq>` for `backward`).
   - `timeline j1939`: pass the composite cursor `--after-at-ns <cursor_at_ns> --after-seq <cursor_seq>` (`--before-at-ns` + `--before-seq` for `backward`).
3. **Requested range missing/evicted (`requested_evicted == true` or `retention.untimed_dropped > 0`)**: frames inside the **requested query range** were evicted or untimed (`requested_evicted` is specific to the requested range, whereas `retention.dropped_frames` is a recording-wide eviction total across the whole run). Do **not** claim "no frame was sent": re-run with a larger `--can-max-bytes` (or restore the matching sibling `.canlog` on sidecar verification errors).
4. **Scan complete, no matching frame**: `retention.available == true`, `requested_evicted == false`, `scan_limited == false`, `has_more == false`, `retention.untimed_dropped == 0`, `items` is empty, and either `retention.dropped_frames == 0` (nothing was evicted anywhere in `[0, recorded_to_ms]`, even when `total_frames == 0` with `oldest_ms == null` or when the queried window precedes `oldest_ms`—for example, a TX fault suppressed earlier frames) or the target time falls inside `[retention.oldest_ms, retention.latest_ms]`. Only then did the passive bus observer genuinely see no matching frame (sender never transmitted, or a `tx`/`both` fault / ECU gate canceled it before the bus).
5. **Frame on bus vs target ECU reception**: `--record-can` taps the simulated bus passively (`vehicle_sil_can_tap_<network>`). Seeing a frame in `timeline can` / `timeline j1939` proves bus transmission only, **not** that the target ECU processed it: an `rx`-only fault (`faults[]` with `direction: "rx"`, `drop_counts.rx_suppressed > 0`), a per-bus gate (`placement: "ecu_gate"`, e.g. `ecu.bus.<net>.rx == false`), an ID/PGN/SA/DA filter mismatch, or ECU logic can still discard it. Always cross-check `faults[]`, receiver `events[]` (`timeline events`), and receiver ECU variables (`timeline window`/`stats`).

**Filter matching & Python SDK offline queries**:
- `timeline can` accepts exact single numeric `--id`/`--pgn`/`--sa`/`--da` **and** 3-rule hex prefix filters `--id-prefix` (exact numeric, zero-padded 3-digit STD / 8-digit EXT prefix, or unpadded hex prefix) and `--pgn-prefix` (raw 29-bit frame header PGN: exact numeric, 4/5-digit padded prefix, or unpadded hex prefix), plus repeatable `--network`, `--extended`/`--standard`, `--rtr`/`--no-rtr`, `--fd`/`--no-fd`, `--da-kind`.
- `timeline j1939` accepts **repeatable** `--network`, `--pgn`, `--sa`, `--da`, `--transport`, `--status`, plus `--pgn-prefix` hex prefix matching on reconstructed original payload PGNs.
- For programmatic cursor paging across empty scan-limited pages, multiple raw PGNs (`pgns=[...]`), SDK signal decoding (`CanCodecRegistry`), or custom/ASC export (`export_can_log`, `AscWriter`), use the Python SDK (`python -S`, zero gRPC, uses bundled `vehicle_sil_can_log_c`):

```python
from vehicle_sil_control import CanCodecRegistry, Timeline
from vehicle_sil_control.can_export import AscWriter, export_can_log

with Timeline.load("fail.timeline.json") as tl, CanCodecRegistry() as codecs:
    codecs.register_dbc("J1939_CAN", "wide20.dbc")

    # 1. Reconstructed J1939 list with composite (cursor_at_ns, cursor_seq) paging
    after_at_ns = after_seq = None
    msgs = []
    while True:
        page = tl.can_j1939_messages(
            network="J1939_CAN",
            pgns=[0xF004, 0x1FF20],
            from_ms=150,
            to_ms=350,
            after_at_ns=after_at_ns,
            after_seq=after_seq,
            scan_limit_chunks=16,
            limit=50,
        )
        msgs.extend(page["items"])
        if not page["has_more"] or page["cursor_seq"] is None or len(msgs) >= 50:
            break
        after_at_ns, after_seq = page["cursor_at_ns"], page["cursor_seq"]

    # 2. Drill into one target message (full payload + constituent raw frames + decoded signals)
    if msgs:
        detail = tl.can_j1939_message_detail(msgs[0]["first_seq"])
        decoded = codecs.decode_j1939_message(detail["message"])
        print(detail["message"]["status"], len(detail["frames"]), decoded["status"])

    # 3. Export narrowed window to Vector ASC and inspect 3-axis loss report
    report = export_can_log(tl, AscWriter(), "fail_window.asc", network="J1939_CAN", from_ms=150, to_ms=350)
    print(report.execution.written_frames, report.source_gaps.may_have_gaps, report.conversion.has_value_or_frame_loss)
```

## 4. Verify the fix with `timeline diff`

After fixing the ECU, configuration, or scenario, re-run the same case to a second timeline file (keeping each `.timeline.json` together with its sibling `.canlog`) and compare:

```sh
tools/current/bin/vehicle-sil-control timeline diff fail.timeline.json fixed.timeline.json --json
# Narrow comparison or tolerance: --atol 1e-6 --var Engine.engine.speed --participant Dashboard
```

From Python (zero gRPC; JSON-only needs stdlib, `.canlog` uses `vehicle_sil_can_log_c`):

```python
from vehicle_sil_control import Timeline, diff_timelines

with Timeline.load("fail.timeline.json") as tl:
    print(tl.summary()["failures"])
    print(tl.value_at("Engine.engine.speed", 200.0))
delta = diff_timelines("fail.timeline.json", "fixed.timeline.json", atol=1e-6)
print(delta["identical"], delta["variables"], delta["can"])
```

Inspect `identical`, `variables.items[]` (`first_divergence_ms`, `max_abs_diff`, `final_before`/`final_after` at `common_end_ms`, and `last_before`/`last_before_ms`/`last_after`/`last_after_ms` within `[0, common_end_ms]`), `step_diffs[]` (`before_text`/`after_text`, `before_at_ms`/`after_at_ms`), `events`, `can`, and `faults` to confirm the fix resolved the failure without unintended regressions.

**Reading comparison verdicts accurately:**
- CLI `timeline diff` exit code `0` means the comparison **completed** — not that either run passed (exit code is intentionally unchanged).
- `diff.identical == true` means compared targets matched — not that either run passed, not that physical samples exist at every timestamp, and not proof of a common root cause.
- Verify **both** run outcomes, pre-declared required variables, recording interval, missing/dropped data, expected total sample counts (when required), `active` availability only for series requiring it, and independently expected observations before accepting `PASS`. Missing required diagnostic observations mean `INCONCLUSIVE`, not `PASS`.
- Timeline `sampled` series use change-point compression even with `samples="every_step"` — valid zero-change intervals are expected; do **not** infer interval sample counts from `points`/`window.total` or whole-run `samples`, and do **not** hardcode ECU periods (`t % period == 0`) to assume a sample occurred. `Timeline.value_at()` (and C2 `--check-at-ms`) returns zero-order-hold (held) values up to `last_ms`: when exact-timestamp physical sampling is required, prefer `Control.sample(peer, at=...)` (see `vehicle-sil-probe`) or, if judging solely from an offline timeline at a single target timestamp, stop recording at that timestamp and verify each required series' `last_ms` and valid value (never apply that end-of-run check to arbitrary interior past timestamps). Use validated `Sample`, scenario decision evidence (`sample_ms`), or independent ECU logs for exact timestamps/counts.

**Do not misinterpret uncomparable ranges in `timeline diff` as behavior changes:**
- Check `can.requested_evicted_before`, `can.requested_evicted_after`, and `can.scan_limited`: if any is `true`, `identical` is forced `false` because CAN comparison was incomplete across evicted or un-scanned chunks.
- Check `can.source_before` vs `can.source_after` (`"can_log"` vs `"inline_preview"`): a mismatch usually means one run omitted `--record-can` or is a legacy inline-only timeline without `can_log`.
- Check `common_end_ms`, `end_time_diff_ms`, and `limits.dropped` gaps before treating missing tail or gap intervals as behavioral differences.

## 5. Failure symptom triage map

| Symptom in JSON / summary | Likely cause | Next check |
|---|---|---|
| `result == "check_failed"` | Config/ECU/scenario mismatch or YAML input contract violation (`format-version` for `simulation`/`scenario`/`scenario_template`, `yaml-format-version` for `dashboard`/`project`/`codec`, `yaml-number-spelling`, `yaml-type`, `yaml-duplicate-key`, `yaml-syntax`) before start | Read `check.findings[]` (`file`, `line`, `column`, `path`); run `vehicle_sil_launch check ... --json` (`tools/current/bin/vehicle-sil-control migrate-check <file>` with `.venv` from `python3 get_tools.py --setup-venv` also inspects legacy YAML headers/values; in a source checkout, use `PYTHONPATH=python uv run python -m vehicle_sil_control migrate-check <file>`). |
| `end_detail.timed_out == true` | ECU hung inside a step or wall-clock budget too tight | Check `timing.sim_ms` vs `wall_ms`; rerun with `--log-dir` to inspect ECU stderr. |
| `end_detail.failed_participant != null` | Required ECU crashed or exited non-zero | Inspect `participants[]` (`exit_code`, `signal`) and `--log-dir` logs. |
| `failure.writes[].applied == false` | Write rejected (range, read-only, late, disconnected) | Read `failure.writes[].reason`; re-check variable schema via `check --json`. |
| `failure.conditions[]` shows `actual` still moving at `sample_ms` | Response slower than `timeout_ms` / `within_ms` or step lag | Check `timeline stats` `last_change_ms` and `window --around-failure` with `--record-after-fail-ms`. |
| `failure.conditions[]` shows `actual` stuck at initial value | Bus frame not delivered, aborted/incomplete J1939 TP, `faults[]`/gate cut, address-claim conflict, or ECU logic | Check `traffic.networks[].delivered`, `control_link.state`, `faults[]` in `timeline summary`, `timeline can --summary --json`, then `timeline j1939` (status/PGN around failure) and `--detail <first_seq>` + `--codec`. |
| `expect_can` step failed (`can_evidence.matched_count > 0`) | Target message arrived but decoded signal/state mismatched (`match: first` failed on first target, or `match: any` never satisfied before deadline) | Read `can_evidence.signals[]` in `run.json`; with `--record-can`, jump directly via `timeline j1939 --detail <first_seq>` or `timeline can --after-seq <seq-1> --limit 1`. |
| `expect_can` step failed (`can_evidence.matched_count == 0`) | No complete target message arrived in `[start_ms, at_ms]` (late message, aborted/incomplete TP, bus fault/gate, or wrong PGN/SA/DA/ID/selector) | Rerun with `--timeline --record-can --record-after-fail-ms`; check `timeline can --summary`, `faults[]`, and `timeline j1939 --network <net> --pgn <pgn> --from-ms <start_ms> --to-ms <at_ms>` (all statuses, incl. `aborted_*`/`timed_out`). |
| `result == "incomplete"` (exit 5) | `--stop-at-ms` cut off scenario before completion | Increase or omit `--stop-at-ms` when running with `--scenario`. |
