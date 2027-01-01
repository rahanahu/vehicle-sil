# Recording a run on a timeline (`--timeline`)

[日本語](ja/timeline.md)

This reference describes `--timeline <file>`, `--record`, `--record-events`, `--record-can`, `--can-max-bytes`, `--record-after-fail-ms`, the timeline viewer, the `vehicle_sil_timeline: 4` JSON file format (`schema/timeline.schema.json`), and the sibling `.canlog` binary CAN ring log format.

| To find | See |
|---|---|
| Viewing a timeline file in a browser | [Viewing a timeline file](#viewing-a-timeline-file) |
| Top-level keys, `watch`, and `failure` | [File format](#file-format) |
| CAN/J1939 assertion evidence (`steps[].can_evidence`) | [CAN and J1939 assertion evidence (`steps[].can_evidence`)](#can-and-j1939-assertion-evidence-stepscan_evidence) |
| `series[]`, `columns`, and `not_applied_from` | [Value series (`series[]`)](#value-series-series) |
| `lines[]` and `dither` lines | [Input lines (`lines[]`)](#input-lines-lines) |
| `recorded_to_ms` and time-step determinism | [End of the record (`recorded_to_ms`)](#end-of-the-record-recorded_to_ms) |
| Structured ECU events (`events[]`) | [Virtual-time ECU events (`events[]`)](#virtual-time-ecu-events-events) |
| Virtual-time CAN frames (`can_frames[]` and `.canlog`) | [Virtual-time CAN frames (`can_frames[]`)](#virtual-time-can-frames-can_frames) |
| Binary CAN ring log (`.canlog`, format 1) | [Binary CAN ring log (`.canlog`, format 1)](#binary-can-ring-log-canlog-format-1) |
| Point, event, and CAN frame limits (`dropped`) | [Limits](#limits) |

With `--timeline <file>`, `run` writes the values (and, when enabled, virtual-timestamped structured ECU events and CAN frames) recorded over virtual time to one JSON file — for a scenario run (`--scenario`), or for a manual run without `--scenario` when at least one variable is requested via `--record` (or `"record"` in a request file / `serve` `intent`), `--record-events` / `"record_events"` is enabled, or `--record-can` / `"record_can"` is enabled. The file is for tools that draw graphs or compare 2 runs. The launcher supports scenario timelines if `features` of `vehicle_sil_launch version --json` contains `timeline`, manual-run timelines if `features` contains `manual-timeline`, virtual-timestamped ECU events if `features` contains `record-events`, and virtual-timestamped CAN frames if `features` contains `record-can`.

```sh
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --timeline throttle_step.timeline.json
```

- The file is written after the run, and stderr gets the line `[vehicle_sil_launch] timeline: <file>` (a `log` event under `serve [--once]`). In the result of `run --json` and `serve [--once]`, top-level `timeline` holds the file name when `--timeline` wrote a timeline, and `null` otherwise (regardless of whether `--scenario` was passed); when the timeline (and sibling `.canlog` sidecar if `--record-can` was enabled) was written without error, `timeline_content` (`{ "bytes", "sha256" }`) is also emitted for exact content attribution (`RunHandle.timeline()` and `Launch.timeline()` verify it on a single open file descriptor). Use a fresh output path or directory per run, because byte-identical re-outputs cannot distinguish the physical creator. **Without `--timeline`, nothing else in the output of a run changes.**
- The file is opened before anything is started (missing directories are created). If it cannot be opened, the run ends with the error `setup` (exit code 3) and starts nothing. If the file cannot be written after the run (a full disk, for example), the error is `timeline-write`. The scenario result (`scenario.status`) does not change, but the finding is an error, so the run fails even when the scenario passed (exit code 1).
- If points, ECU events, or CAN frames were dropped (at the limits or because a CAN frame had no virtual timestamp), the `timeline:` line adds the dropped counts, and the run reports the note `timeline-limit` (see "Limits" below). The exit code does not change.
- The file is written whether the run passes, fails or ends partway. It is not written when a check error kept the run from starting anything.
- `--timeline` on a `run` with none of `--scenario`, `--record`, `--record-events`, or `--record-can` is a usage error (`check` and `test` do not take `--timeline`). Manual runs never default to recording all signals; for each recorded participant whose `--describe` advertises `sample-every-step`, the launcher enables `--sample-every-step` best-effort (with no error or warning if unsupported).
- Conversely, passing `--record`, `--record-after-fail-ms`, or `--record-events` (or `--record-events=true`) on the `run` CLI without `--timeline` fails with a usage error (exit code 4) so recording requests are not silently discarded. `--record-can` (or `--record-can=true`, optionally with `--can-max-bytes`) is accepted without `--timeline` when `--control` is given (keeping the live C++ CAN ring buffer active for gRPC CAN queries without writing a timeline file), and fails with exit code 4 if neither `--timeline` nor `--control` is given (`--record-events=false` and `--record-can=false` do not trigger this error; `--can-max-bytes` without `--record-can` / `"record_can": true` also fails with exit code 4). When effective recording fields come only from a `--request` file and `--timeline` is omitted (and, for `record_can` / `can_max_bytes`, `--control` is also omitted), `run` proceeds and emits the note `request-record-unused` instead (never fails `--strict`, and never emitted by `vehicle_sil_launch check`).
- The format is in `schema/timeline.schema.json` (JSON Schema). Line ends are LF on every OS.

| Option(s) | What is recorded in the timeline JSON | When you need it |
|---|---|---|
| `--timeline <file>` (plain, with `--scenario`) | Scenario steps, input `lines[]`, scenario `findings[]`, and `series[]` (`written` + `sampled`) only for variables used in the scenario | Default scenario charts, pass/fail inspection, and traces of scenario-used variables |
| `--record <participant>.<var>` (repeatable) | Adds `series[]` (`sampled`) for the specified variable (`recorded: true`) | Recording ECU variables the scenario does not write or watch, or recording variables in a manual run without `--scenario` |
| `--record-events` | Adds `events[]` with Runner confirmations and virtual-timestamped ECU logs (`Ecu::log()` / `control::Agent::log()`, including J1939 address-claim and `ecu.connected` events; excludes raw `stdout`/`stderr`) | Correlating ECU log messages with signals on virtual time |
| `--record-can` | Adds `can_frames[]` (bounded JSON preview) and writes the full byte-budgeted ring log to `<timeline>.canlog` (plus top-level `can_log` summary metadata): virtual-timestamped CAN frames across all configured `can` networks via a passive RX-only SIL Kit observer | Inspecting J1939 or raw CAN bus frames over short or 15+ minute runs (especially when `traffic:` shows `not counted: J1939 only (raw CAN/non-J1939 traffic not counted)`) |
| `--can-max-bytes <bytes>` | Sets the byte budget (`65536..4294967296`, default `67108864` = 64 MiB) of the C++ CAN ring buffer and sibling `.canlog` file (requires `--record-can` / `"record_can": true`) | Retaining more (up to 4 GiB) or less CAN history in long runs |

## Viewing a timeline file

The timeline page draws a timeline file as a chart. After a scenario run started from the browser GUI, open it with the **Timeline** link of the **Scenario** card: the GUI server records the run's timeline and serves the page in the GUI's language (see "Timeline of a scenario run" in [gui.md](gui.md#timeline-of-a-scenario-run)).

For an existing `.timeline.json` file you wrote with `--timeline`, if `vehicle-sil-gui` is already running (whether serving the sample screens or a custom `--web` UI), open `http://127.0.0.1:<port>/timeline/` in the browser (no token is needed for local files) and drop the file onto the page or click **Open a file** (and **Compare baseline…** to overlay a baseline). When `vehicle-sil-gui` is not running, you can open `build/gui-timeline/timeline.html` in the vehicle-sil repository (generated by `npm --prefix gui/web run bundle:timeline` or `npm --prefix gui/web run build`), or `python/vehicle_sil_gui/timeline/timeline.html` in the prebuilt tools archive as a local file (it needs `vehicle-sil-timeline.js` and `page.js` beside it) and drop or choose the file with **Open a file** (a button, so the keyboard works too). The page reads the file in the browser and sends nothing anywhere.

- If the scenario failed, the page opens on the failure: the step that failed and when, the launcher's message, each condition that did not hold with the value it saw, and, for a failed write, which writes for that time the ECU applied, which it did not, and for which no result says (not known).
- The chart has a lane for the steps and one for each variable: the inputs (the values sent, and the values seen when a condition reads them), then the other variables. The bands show the values that each condition allows (green: it held; red: it did not; grey: the step was not decided by it). A value sent that the ECU did not apply is red and dashed, one for which that is not known is orange and dotted; neither is drawn as a value the variable took. Drag across the chart to zoom in; double-click shows the whole run.
- Below the chart, tables hold the same steps, input lines and findings.
- The page is in English or Japanese: `?lang=en` or `?lang=ja` in its address, else the browser's language, else English. The names, values and messages of the file and the launcher are shown as they are.
- Served by a web server, the page also takes the file's address in `?src=` (and an optional same-origin baseline in `?compare=`, plus optional `?at=<ms>` to pin the cursor on load), on the same server only (`timeline.html?src=runs/after.timeline.json&compare=runs/before.timeline.json`). When both timelines load, the page overlays the baseline waveform, displays `Before → After (Δ)` cursor readouts, and automatically marks the earliest divergence returned by `earliestDivergenceMs(diffTimelines(before, after))`. You can also choose a local baseline file with **Compare baseline…**.
- The page reads formats 2, 3, and 4 (normalizing legacy format 2 and 3 files to canonical format 4 in memory without mutating the input, while preserving `peer_generations`, `series[].gaps`, `events[].generation`, and `events[].generation_reset`). For another format (including formats 1 and 5), or for format 2/3 files carrying v4-only `peer_generations`, `series[].gaps`, `events[].generation`, or `events[].generation_reset`, it says that it cannot show the file instead of drawing it. It ignores keys it does not know, and names the values it does not know, and values that are not of their variable's type, under their lane instead of drawing them. A file it cannot show leaves the page empty, so that nothing of the file before is taken for it; the name of the file shown is in the header. For browser and Node automation, `@vehicle-sil/gui-client/timeline` also exports `diffTimelines()`, `earliestDivergenceMs()`, and `isWallClockVariable()` with the same comparison semantics as Python's `diff_timelines()`—including out-of-step scenario failure diffs (`scenarioFailureDiff` / `scenario_failure_diff`), per-step verdict evidence diffs (`beforeText` / `afterText`, `conditionDiffs`—including the 5 I/O availability fields `beforeExpectedAvailability`/`afterExpectedAvailability`, `beforeActualAvailability`/`afterActualAvailability`, `beforeAvailabilityMs`/`afterAvailabilityMs`, `beforeAvailabilitySinceMs`/`afterAvailabilitySinceMs`, and `beforeAvailabilityReason`/`afterAvailabilityReason`—`writeDiffs`, `beforeFailureWrite` / `afterFailureWrite`, and `canEvidenceDiff`, unaffected by `variables`/`participants`/`excludeWallClock` filters), per-series last observed values within `[0, commonEndMs]` (`lastBefore` / `lastBeforeMs`, `lastAfter` / `lastAfterMs`) alongside `finalBefore` / `finalAfter` at `commonEndMs`, and the top-level `availability` diff block (`items`, `total`, `limit`, `truncated`, where each entry holds `variable`, `firstDivergenceMs`, `beforeAtFirst`, `afterAtFirst`, `finalBefore`, `finalAfter`, `transitionsBefore`, and `transitionsAfter`, counting recorded entries in `[0, common_end_ms]` including `state: null` disconnects, and setting `identical = false` whenever `availability.total > 0` before `maxVariables` truncation). `earliestDivergenceMs()` also considers `availability.items[].firstDivergenceMs` and `conditionDiffs` availability timestamps (`beforeAvailabilityMs` / `afterAvailabilityMs`), with Python/TypeScript exact integer parity across `-(2^53 - 1) .. (2^53 - 1)` while preserving each side's existing inline-preview vs `.canlog` CAN frame diff scope. Timeline comparison guarantees apply to valid recordings produced by standard generation paths (such as `vehicle_sil_launch run --timeline`); manually modified or structurally corrupted recordings are outside those guarantees.

To inspect a timeline file from the terminal without a browser or gRPC packages, add the prebuilt tools' `python/` directory (or `python/` in the repository) to `PYTHONPATH` and run the offline `vehicle_sil_control timeline` CLI (`python3 -S -m vehicle_sil_control timeline summary <file> --json`). JSON-only and legacy inline timelines need only the Python standard library; timelines that declare `can_log` (written by `--record-can`) and direct `.canlog` queries lazily load `vehicle_sil_can_log_c` (bundled in prebuilt `tools` under `python/vehicle_sil_control/_native/`; from a source checkout, build it standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`). Always keep `*.timeline.json` and `*.canlog` paired when moving or sharing them—offline tools verify and read the sibling `.canlog` only when `can_log` is declared in the timeline JSON. `timeline summary` renders availability expectation, observed state, timestamps, and `availability_reason` on failed conditions (without emitting `expected None` or fake value samples for pure availability failures), and adds `gaps_count` (int) and `gap_reasons` (sorted `{kind: count}` map, `{}` when `0`) to each variable entry in `--json` (and appends ` gaps=<N>` with optional reason breakdown such as ` gaps=2 (derived_invalid=1, ecu_stopped=1)` in text output only when `gaps_count > 0`, leaving 0-gap lines unchanged; `Timeline.stats()` includes the same range-scoped fields); `timeline window` includes per-series `initial_availability`, in-window `availability` transitions, `availability_total`, `availability_truncated`, and `availability_dropped_gaps`; and `timeline diff` prints both `availability_diffs` and the 5 availability fields in `condition_diffs` (as well as full `availability` and `condition_diffs` fields under `--json`). When `events[].generation` is present, existing display (`timeline summary`, `window`, `events`, `diff`, and the timeline viewer) shows `(gen N)` alongside the participant name—or `(gen N, reset R)` when optional `events[].generation_reset` is also present (no new CLI flags or filter options are added)—and event comparison matches `(at_ms, participant, generation, generation_reset or 0, level, text)`.

```sh
export PYTHONPATH="$PWD/tools/vehicle-sil-tools-<version>-linux-x86_64/python${PYTHONPATH:+:$PYTHONPATH}"
python3 -S -m vehicle_sil_control timeline summary throttle_step.timeline.json --json
```

- **Reading comparison results (`diff` / `timeline diff`) and default wall-clock exclusion:**
  - `is_wall_clock_variable()` (Python) and `isWallClockVariable()` (TypeScript) share the exact same participant-prefix contract: internal spaces are allowed (for example `"Engine ECU"`), leading/trailing whitespace on non-empty names is **not** trimmed, and empty, whitespace-only (Unicode `White_Space` + BOM `U+FEFF`), ASCII C0 (`< 0x20`), DEL (`0x7F`), lone surrogates (`0xD800..0xDFFF`), leading `-`, and reserved `SimulationController` prefixes are rejected (returning `false`). Only `peer.speed` and `peer.app_time_max_us` match; deterministic built-ins (`ecu.connected`, `peer.steps`, `j1939.*`) are kept.
  - CLI `timeline diff` exit code `0` means the comparison **completed**, not that either run passed (the exit code is intentionally unchanged). `diff.identical == true` means the compared targets matched — not that either run passed, not that physical samples exist at every timestamp, and not proof of a common root cause.
  - Before accepting `PASS`, verify **both** run outcomes, pre-declared required variables (ensuring at least one non-excluded comparison target remains after wall-clock exclusion), full coverage across any required `[from_ms, to_ms]` interval, missing/dropped data, expected total sample counts (when required), `active` availability **only** for series requiring it, and independently expected observations. Missing required diagnostic observations, zero effective comparison targets after wall-clock exclusion, or incomplete strict sample proofs mean `INCONCLUSIVE`, not `PASS`. See [examples/launch_control/rerun_and_compare.py](../examples/launch_control/rerun_and_compare.py).
- **Older viewers and `ecu_stopped` gaps:** Timeline viewers built before `ecu_stopped` support can misrender lifecycle timelines in two ways: holding a prior value across a gap after a rejected post-restart write, and extending a pre-stop `dither` overlay past the stop boundary. Use the updated viewer when inspecting timelines containing `ecu_stopped` gaps. In offline CLI inspection, `vehicle_sil_control timeline window` displays lifecycle `ecu_stopped` gaps separately from `limits.dropped` capacity gaps.

## File format

All times are virtual time in ms, and can be fractional. A variable is always referred to by the string `"<participant>.<name>"`.

| Key | Value |
|---|---|
| `vehicle_sil_timeline` | Version of this format (currently 4, sharing a single constant with `version --json` `formats.timeline`; readers accept 2, 3, and 4, normalize to 4, and reject unsupported versions such as 1 or 5) |
| `vehicle_sil` | The vehicle-sil version |
| `file`, `variant`, `params` | The configuration file (as given in the arguments), the variant (`null` if none), and the scenario parameters with the values in effect (the same form as `scenario.params` of `check --json`) |
| `time_step_ms` | The controller's time step (the same as `timing.time_step_ms` of `run --json`) |
| `scenario` | `file`, `name`, optional `case`, `status`, `over_at_ms`, `end_ms` (as in `run --json`), optional `failed_at_ms` (emitted when `status` is `"failed"` and a virtual failure timestamp exists, including post-steps dither write failures), and optional scenario-level failure metadata (`code`, `message`, `failed_file`, `failed_line`, `failed_name`, `failed_call_stack`, emitted when `status` is `"failed"` and no step has `status: "failed"`); `null` for a manual run (`--record`, `--record-events` or `--record-can` without `--scenario`) |
| `recorded_to_ms` | Always emitted at the top level (for both scenario runs and manual runs): the right edge of the recorded timeline in virtual time, or `null` if nothing was recorded (see "End of the record" below) |
| `variables[]` | The variables that the scenario uses (in order of first use), followed by any extra variables requested with `--record` / `"record"`: `name`, `participant`, `type`, `causality`, `unit`, `min`, `max`, `items` (enum), `ecu_step_ms` (the step size of that ECU), `written` (the scenario writes it), `watched` (a condition reads it), and optional `recorded` (`true` when requested via `--record` / `"record"`, omitted otherwise) |
| `steps[]` | The steps: the keys of `scenario.steps[]` of `run --json` (including optional `file`, `name`, `can_evidence`, `call_stack`), plus `lines`, `watch` and `failure` |
| `series[]` | The value series, including optional `gaps[]` for unobserved intervals on `sampled` series (see below) |
| `lines[]` | The line of each input: the values and motions that steps placed (see "Input lines" below) |
| `events[]` | Optional (emitted only when `--record-events` / `"record_events"` is enabled; omitted completely otherwise): virtual-timestamped structured ECU events (`at_ms`, `participant`, optional `generation`, optional `generation_reset`, `level`, `text`; see "Virtual-time ECU events" below) |
| `can_frames[]` | Optional (emitted only when `--record-can` / `"record_can"` is enabled; omitted completely otherwise): bounded JSON preview of virtual-timestamped CAN frames (`at_ms`, `network`, `id`, `extended`, `dlc`, `data`, and optional `rtr` / `fd`; see "Virtual-time CAN frames" below) |
| `peer_generations[]` | Optional (omitted when empty): per-`(participant, generation)` lifecycle records (`participant`, `generation`, `first_step_ms`, `first_step_origin`, `reconnects`; see "Peer generations (`peer_generations[]`)" below) |
| `faults[]` | Optional (emitted only when the run declared at least one selective CAN fault rule or recorded a `false` interval on a per-bus ECU gate `ecu.bus.<net>.{connected,tx,rx}`; omitted completely on clean runs): per-rule or per-interval fault command and effective application telemetry on the same virtual-time axis (see "Selective CAN faults" below) |
| `findings[]` | The check and run findings whose `code` starts with `scenario-` (the same form as in `run --json`). The finding `control-link-late-values`, which says that ECU values arrived later than guaranteed, appears with its `severity` and `code` only, the other keys `null` (in a run with this finding, the record can differ from run to run). Other findings, such as the real-time speed finding `behind-real-time`, are left out |
| `limits` | The limits on the number of points, the dropped points, and (when enabled) the limits and drop records for ECU events and CAN frames (see "Limits" below) |
| `can_log` | Optional (emitted only when `--record-can` / `"record_can"` is enabled and the sibling `.canlog` write succeeded; omitted otherwise): ownership-binding summary metadata (`format`, `max_bytes`, `total_frames`, `retained_frames`, `dropped_frames`, `untimed_dropped`, `oldest_seq`, `latest_seq`, `oldest_ms`, `latest_ms`, `bytes`, `sha256`) for the sibling `.canlog` binary file (contains no filename, wall-clock time, or random UUID so identical runs stay byte-for-byte deterministic; see [Binary CAN ring log (`.canlog`, format 1)](#binary-can-ring-log-canlog-format-1)) |

A reader ignores keys it does not know. For a value it does not know (`source` and `encoding` of a series, `mode` of `watch`, `op` of a condition, `kind` of a step, `kind` and `base_source` of a line, `type` of `shape`), it leaves that part undrawn and shows the name and `text`. Keys and values can be added without raising the format version. A step's `status` is not one of them: see [Values that carry the result](scenario.md#values-that-carry-the-result).

- **Compatibility with older readers**: All newly written timelines use `vehicle_sil_timeline: 4`. Older format 2/3 readers (`Timeline.load()`, `readTimeline()`, `can-replay`) explicitly reject format 4 instead of silently ignoring `peer_generations` / `series[].gaps` / `events[].generation` and carrying forward stale values across unobserved intervals. Existing `vehicle_sil_timeline: 3` files remain readable by `v0.11.0` and earlier readers (which still ignore `series[].availability` and `failure.conditions[].*availability*`), while current readers normalize format 2/3 to canonical format 4 and reject format 2/3 inputs carrying v4-only `peer_generations`, `series[].gaps`, `events[].generation`, or `events[].generation_reset`. Older format 4 readers (prior to `events[].generation` / `events[].generation_reset`) ignore those unknown optional keys and load without error, but cannot distinguish event generations or pre- from post-deletion `gen 1` events. Re-save capability differs by layer: Python `Timeline.to_dict()` reconstructs parsed event dictionaries and therefore drops unknown `events[]` keys (`generation` / `generation_reset`) when re-serializing, whereas TypeScript `@vehicle-sil/timeline` (where older `readTimeline()` passes unknown event keys through on the in-memory `RawTimeline` while `buildModel()` and `diffTimelines()` ignore them), CAN replay (`can-replay`), and JSON Schema are read-only / validation-only layers with no file re-save API.

Every key in this section is in every file. A key that does not apply has the value `null`. The exceptions are optional provenance/conditional keys: top-level `recording` (explicit `{ "events": true | false }` stream flags; emitted by current `vehicle_sil_launch`, omitted in legacy timelines), top-level `events` (plus optional `generation` and `generation_reset` on event items) and `limits.events_per_participant` / `limits.events_total` / `limits.events_dropped` (only when `--record-events` / `"record_events"` is enabled), top-level `can_frames` (plus optional `rtr` / `fd` on frame items), top-level `can_log`, and `limits.can_frames_per_network` / `limits.can_frames_total` / `limits.can_dropped` (only when `--record-can` / `"record_can"` is enabled), top-level `peer_generations` (omitted when empty), `gaps` on a `sampled` series (omitted when empty), top-level `faults` (plus optional `controller` and `requested_end_ms` on fault items, only when the run declared at least one fault rule or toggled a per-bus ECU gate `false`), `recorded` on a variable, `expect_skipped`, `can_evidence` (plus its conditional target, timing, and sequence keys), `file`, `name` and `call_stack` on a step, `variable` on `watch.conditions[].compare[]` and `failure.conditions[].expected[]`, `compared` on `failure.conditions[]`, `file` on a line, and `case`, `failed_at_ms`, `code`, `message`, `failed_file`, `failed_line`, `failed_name` and `failed_call_stack` on `scenario`, which are emitted only when applicable.

The `lines` of a step is an array of the positions (from 0) in the top-level `lines[]` of the lines that the step placed. It is empty for a step that writes nothing, a step whose time is after `recorded_to_ms`, and a step that sent no write.

The `watch` of a step is the condition that the step checks (`null` for a step without a condition).

| `mode` | Step | What it looks at | `to_ms` |
|---|---|---|---|
| `at` | `expect` at one point in time | The value at `from_ms` | `null` |
| `always` | `expect` with `hold_for_ms` | The value at `from_ms` and every sample up to `to_ms` | The step's time + `hold_for_ms` |
| `once` | `expect` with `within_ms`, `wait_until`, `expect_can` | The value at `from_ms` and the samples after it (or CAN/J1939 messages observable in `[from_ms, to_ms]` for `expect_can`, where `watch.conditions` is empty and decoded expectations live in `can_evidence`). The time at which the condition held is the step's `at_ms` | The wait limit |
| `during` | `expect` beside `ramp` and `wave` | Only the samples with times from `from_ms` to `to_ms` | The ECU step in which the final value enters the ECU (it can be after the step's `end_ms`; see "Checking values during a ramp or wave" in [scenario.md](scenario.md#checking-values-during-a-ramp-or-wave)) |

- `watch.conditions[]` has one entry per variable: `variable`, `compare[]` (`op` is `eq`, `ne`, `ge`, `le`, `gt`, `lt` or `near`; `value`, or `value: null` with `"variable": "<participant>.<name>"` when comparing two variables; `tolerance` for `near`, `null` for the other ops; empty `[]` for a pure availability condition), and optional `availability` (`"active" | "inactive" | "unknown"`, emitted only when the condition specifies `availability`).
- For a step that the scenario never reached (`not_run`), `from_ms` and `to_ms` are `null`.

The `failure` of a failed step holds what failed, aligned with `run --json`'s `steps[].failure` (`null` for other steps; the text for people is in `message`).

```json
"failure": {
  "at_ms": 1340,
  "code": "scenario-failed",
  "conditions": [
    {
      "condition": 0,
      "variable": "Engine.engine.speed",
      "expected": [
        {
          "op": "le",
          "value": 3000,
          "tolerance": null
        }
      ],
      "actual": 3050,
      "sample_ms": 1340
    }
  ],
  "writes": [],
  "write": null
}
```

- `conditions[]` lists every condition that did not hold. `condition` is the index (from 0) in `watch.conditions[]`, `variable` is the read variable, `expected` is the comparison array (same shape as `watch.conditions[].compare[]`; empty `[]` for a pure availability or transition condition), and `actual` and `sample_ms` are the value at that moment and the time of the sample it came from. Both `actual` and `sample_ms` are `null` for a condition that had no value yet, was non-finite, or got no sample in its `during` interval. When one or more variable-to-variable comparisons on that condition failed, `compared` lists the right-hand variables (`{ "variable", "value", "sample_ms" }`, with `value` and `sample_ms` `null` when the right-hand variable had no sample yet, was non-finite, or had no sample in a `during` interval). When the condition specifies `availability`, five additive fields are emitted together (omitted otherwise): `expected_availability` (`"active" | "inactive" | "unknown"`), `actual_availability` (`"active" | "inactive" | "unknown" | null`), `availability_ms` (`number | null`, time of the last complete availability report), `availability_since_ms` (`number | null`, observed transition time into `actual_availability`), and `availability_reason` (`"mismatch" | "not_reported" | "no_sample_yet" | "no_sample_in_window" | "no_value_since_availability" | "disconnected" | null`, where `null` holds only when the left-hand availability and simultaneous-observation requirement both passed and only a value comparison failed). When the condition specifies `transition` (`watch.conditions[].transition`: `"changed" | "rising" | "falling"`, omitted otherwise), four additive fields are emitted together on `failure.conditions[]` (omitted otherwise): `expected_transition` (`"changed" | "rising" | "falling"`), `previous` (`boolean | number | null`, previous consecutive sample value), `previous_sample_ms` (`number | null`, virtual time of the previous sample), and `transition_reason` (`"mismatch" | "no_prior_sample" | "no_new_sample_at_time" | "generation_reset" | "sequence_gap" | "disconnected" | "non_finite"`).
- `writes[]` and `write` describe a failed write (below). In a step that did not fail on a write, `writes[]` is empty and `write` is `null`.

For a step that failed on a write, `writes[]` holds every write that the scenario sent together for that time. In this example, one `set` wrote 2 variables of the participant `Body`, and the ECU's setter rejected the second one:

```json
"failure": {
  "at_ms": 20,
  "code": "scenario-write",
  "conditions": [],
  "writes": [
    {
      "variable": "Body.mode",
      "at_ms": 20,
      "value": 2,
      "point": 0,
      "applied": true,
      "reason": null
    },
    {
      "variable": "Body.level",
      "at_ms": 20,
      "value": 13,
      "point": 1,
      "applied": false,
      "reason": "level: out of range"
    }
  ],
  "write": 1
}
```

- `writes[]` lists the writes of the failed request in the order sent: every variable of the `set` (for all its participants), the one write of a `ramp` or `wave`, or the writes that the `dither`s made for that time. It is empty unless a write failed.
- The writes that `dither`s make while no motion runs belong to no step. The ones for the same time and the same participant reach the ECU together, like the variables of one `set`, so `applied` follows the same rules: the inputs before the rejected one are already written.
- `applied` says whether the ECU applied that write:

  | `applied` | Meaning |
  |---|---|
  | `true` | The ECU applied it. The value is in the ECU although the step failed. |
  | `false` | The ECU did not apply it: the ECU or its Agent refused it, it comes after the refused write in the same `set`, or it was never sent. |
  | `null` | Not known: no result came, or the ECU's result does not say which writes took effect. |

  An ECU applies the writes of one `set` one after the other and stops at the write that its setter rejects. So the writes before the rejected one are already applied (`true`), and the rejected one and the ones after it are not (`false`). When the ECU's Agent refuses a write as it receives it (wrong name, type or range), none of that participant's writes in the `set` is applied. The same holds when the `set` writes a parameter after the first step: the ECU refuses that participant's writes as a whole.
- `point` is the index (from 0) in the `points` of that variable's `written` series; that point is this write. It is `null` if nothing was sent. A point whose `applied` is `false` or `null` is at or after the `not_applied_from` of its series.
- `write` is the index (from 0) in `writes[]` of the write that caused the failure: the write that the ECU or its Agent pointed at when it refused (by its position among that participant's writes, not by its name), or the only write for the participant that refused. It is `null` if no single write is known to be the cause (a participant refused several writes together without pointing at one, or no result came), and in a step that did not fail on a write.
- If the step failed before it sent anything (the variable cannot be written, or a `ramp` or `wave` had no start value), `writes[]` holds that one write with `point: null` and `applied: false`. Its `value` is `null` if the value was never computed.

### CAN and J1939 assertion evidence (`steps[].can_evidence`)

On a decided `expect_can` step (both `passed` and `failed`; omitted on all other step kinds and on `not_run`/`unfinished`/`skipped` steps), `steps[].can_evidence` records the CAN or J1939 message observation and per-signal decode results that decided the step. The same object is emitted in `run --json` (`scenario.steps[].can_evidence`) and in `--timeline` (`steps[].can_evidence`).

```json
"can_evidence": {
  "network": "J1939_CAN",
  "kind": "j1939",
  "message": "EEC1",
  "pgn": 61444,
  "sa": 0,
  "at_ms": 260,
  "observable_at_ms": 260,
  "first_seq": 42,
  "last_seq": 42,
  "matched_count": 3,
  "signals": [
    {
      "name": "EngineSpeed",
      "expected": "near 1800 ± 50",
      "actual": "1800 rpm",
      "state": "valid",
      "matched": true
    }
  ]
}
```

| Key | Present | Value |
|---|---|---|
| `network` | Always | The CAN network observed by the `expect_can` step |
| `kind` | Always | `"j1939"` or `"raw"` |
| `message` | When a codec message was named | Matched/target codec message name (omitted for header-only assertions) |
| `can_id`, `extended` | `kind: "raw"` when known | Raw CAN arbitration ID (`0..536870911`) and 29-bit extended flag (`true`/`false`); omitted on `j1939` |
| `pgn`, `sa`, `da` | `kind: "j1939"` when known | J1939 PGN (`0..262143`), Source Address (`0..255`), and Destination Address (`0..255`, PDU1 only; omitted for PDU2 or on `raw`) |
| `at_ms` | When a target message arrived | Virtual time (ms) of the deciding CAN frame or J1939 message completion |
| `started_at_ms` | Multi-frame J1939 TP only | Virtual time (ms) when the transport transfer began (`TP.CM` announcement); omitted when identical to `at_ms` |
| `observable_at_ms` | When a target message arrived | Virtual time (ms) when the message became observable to the assertion (`ack_at_ms` for RTS/CTS, otherwise `at_ms`) |
| `ack_at_ms` | J1939 RTS/CTS only | Virtual time (ms) of the `TP.CM_EndOfMsgACK` frame; omitted for single-frame, BAM, raw, or unmatched steps |
| `seq` | `kind: "raw"` with `--record-can` | 1-based `.canlog` frame sequence number of the matched raw CAN frame (omitted when `--record-can` is off or no target matched) |
| `first_seq` | `kind: "j1939"` with `--record-can` | 1-based `.canlog` frame sequence number of the first frame of the matched J1939 message (omitted when `--record-can` is off or no target matched) |
| `last_seq` | `kind: "j1939"` with `--record-can` | 1-based `.canlog` frame sequence number of the last frame of the matched J1939 message (equals `first_seq` for single frames; omitted on `raw`, when `--record-can` is off, or when no target matched) |
| `matched_count` | Always | Number of target-matching messages evaluated before the step decided (`0` when none arrived within `within_ms`) |
| `signals[]` | Always | Per-signal results on the deciding message (`name`, `expected`, `actual`, `state`, `matched`); empty for header-only assertions or when `matched_count` is `0` |

- **Linking to `.canlog`, CLI, and GUI `/can` Trace:** Verdicts, timestamps, `matched_count`, and `signals[]` are identical whether `--record-can` is on or off. Canonical timeline output omits unset timing keys (`at_ms`, `started_at_ms`, `observable_at_ms`, `ack_at_ms`) rather than emitting `null` and omits `started_at_ms` when equal to `at_ms`; Python and TypeScript readers normalize explicit `null` on those optional timing keys and `started_at_ms == at_ms` to omitted on load, and timeline diff compares `can_evidence` without `seq` / `first_seq` / `last_seq` so step CAN evidence stays invariant across `--record-can` on/off. When `--record-can` is enabled, `seq` (raw) or `first_seq` (J1939) points directly to the deciding row in the sibling `.canlog` file:
  - Offline CLI (J1939): pass `first_seq` to `python3 -S -m vehicle_sil_control timeline j1939 <file> --detail <first_seq>` to inspect the full reconstructed payload and constituent raw frames (or `--network <net> --from-ms <observable_at_ms> --to-ms <observable_at_ms>` / `--from-ms <at_ms> --to-ms <at_ms>` to inspect surrounding traffic; `.dbc`/canonical `.json` `--codec` files work under `python3 -S`, whereas `.yaml`/`.yml` codecs require PyYAML so drop `-S` — e.g. `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m vehicle_sil_control ...`).
  - Offline CLI (Raw CAN): pass `seq - 1` to `python3 -S -m vehicle_sil_control timeline can <file> --after-seq <seq-1> --limit 1` to retrieve the exact raw frame.
  - Browser GUI (`/can`): open the run or timeline on `/can` and locate the row with matching `seq` / `first_seq` and timestamp `at_ms` in the **Trace** view (see [gui.md](gui.md#logic-analyzer)).

## Value series (`series[]`)

```json
{
  "variable": "Engine.engine.throttle",
  "source": "written",
  "encoding": "all",
  "columns": ["at_ms", "value"],
  "samples": null,
  "first_ms": null,
  "last_ms": null,
  "not_applied_from": null,
  "points": [
    [0, 50],
    [500, 50],
    [510, 47.5]
  ]
}
```

| `source` | Contents | `encoding` |
|---|---|---|
| `written` | Every write that the scenario sent. A point is `[time, value]`, where the time is when the write takes effect. **These are the values sent; they did not necessarily reach the ECU** (see `not_applied_from` below) | `all` |
| `sampled` | The sample values seen during the run, for variables that conditions read or that were requested with `--record` / `"record"` | `changes`: only samples whose value changed become points (even with `samples="every_step"`). Valid zero-change zero-order-hold intervals are expected; do **not** infer interval sample counts from `points` / `window.total` or whole-run `samples`. Use validated `Sample`, scenario decision evidence (`sample_ms`), or independent ECU logs for exact timestamps/counts. `samples` (the number of samples seen), `first_ms` and `last_ms` (the times of the first and the last sample) are kept beside the points. They are `null` in a `written` series |

- `columns` names the columns of a point: `["at_ms", "value"]`. **The `written` series of an input on which the scenario places a `dither` has 3 columns**: `["at_ms", "value", "base"]`. The third column, `base`, is the value before the dither is added and the type rounding is applied: the value of a `set`, or the value of a `ramp` or `wave` at that time (see "Overlaying a dither" in [scenario.md](scenario.md#overlaying-a-dither-dither)). A series has 3 columns when the text of the scenario places a dither on that input (a declaration in `inputs`, or a `dither` step with a waveform that runs in the variant). Then every point has 3 columns, also before the dither is placed and after it is removed, whether or not the run reached that step (the number of columns does not change with the controller's time step). A reader takes the columns by the names in `columns`.

  ```json
  {
    "variable": "Engine.engine.throttle",
    "source": "written",
    "encoding": "all",
    "columns": ["at_ms", "value", "base"],
    "samples": null,
    "first_ms": null,
    "last_ms": null,
    "not_applied_from": null,
    "points": [
      [0, 50, 50],
      [10, 52, 50],
      [20, 50, 50]
    ]
  }
  ```

- Only the variables that the scenario uses and any extra variables requested with `--record` (or `"record"` in a request file / `serve` `intent`) are recorded. A variable that the scenario writes has a `written` series, and a variable that a condition reads or that is requested with `--record` has a `sampled` series (a variable that is both has 2). Extra `--record` variables do not affect scenario verdicts or trigger scenario sampling warnings. The series follow the order of `variables[]`, with `written` first for each variable.
- Each point is on a line of its own. Times never go back. Several points can share a time (the end of a `ramp` and the next `set`); they are in the order sent.
- Values: a bool is `true` or `false`, an enum is the item's value (the names are in `variables[].items`), and a real that is not a number is `null`.
- A sample is the value at the end of an ECU step, with the time of the start of that step (see "Values that conditions see" in [scenario.md](scenario.md#values-that-conditions-see)). Read a `sampled` value as lasting from its point to the next point (the last point lasts until `last_ms`).
  - **Stop time vs physical sample time vs Timeline held value**: `Timeline.value_at(var, t)` (and C2 `--check-at-ms`) returns the zero-order-hold value up to `last_ms`—it does **not** prove a fresh physical sample occurred at `t` (for example, a 20 ms-period ECU holding 120 from 20 ms still returns 120 at 30 ms, and a 40 ms-period ECU holding 36 from 0 ms still returns 36 at 20 ms). Never hardcode ECU periods (`t % period == 0`) or inspect change-point `points` to assume a sample existed at `t`. To prove a physical sample at an exact timestamp, use `Control.sample(peer, at=...)` first (see [Sample at a stop and wait for a condition](control-api.md#sample-at-a-stop-and-wait-for-a-condition-sample-step_until-wait_until)), treating time mismatch as inconclusive / non-zero exit. If judging solely from an offline timeline at a single target timestamp, stop recording at that target timestamp and verify each required series' `last_ms` and valid value (never apply that end-of-run check to arbitrary interior past timestamps).
- **I/O availability series (`series[].availability`)**: emitted only on `source: "sampled"` series for variables referenced by at least one non-skipped `availability` condition (omitted when the scenario does not use `availability`). Each entry is `{ "at_ms": <number>, "state": "active" | "inactive" | "unknown" | null }` in ascending `at_ms` order with consecutive identical states deduplicated, representing the piecewise-constant effective availability over `[0, recorded_to_ms]`. `"unknown"` means the ECU explicitly reported `Availability::Unknown`; `null` marks an unobservable interval—before the first report (`t < availability[0].at_ms` or empty `[]`), after Control Peer disconnect (`{ "at_ms": t_disc, "state": null }`, including disconnects during `--record-after-fail-ms`), on confirmed intentional ECU stop (`{ "at_ms": t_stop, "state": null }`), or an interval evicted at `limits.availability_dropped`. Effective availability does not stop at `series.last_ms`: it holds from each entry's `at_ms` until the next entry or `recorded_to_ms`.
- **Peer generations (`peer_generations[]`)**: Optional top-level array (omitted when empty; v4-only, forbidden on format 2/3; format unchanged). Each entry identifies one participant generation with: `participant` (name), `generation` (integer `>= 1`, monotonic per participant across restarts and ABA incarnation reuse; emitter interoperability range is JSON integers without a fractional part in `1 .. 2^53 - 1` — see generation numeric compatibility under [`events[]`](#virtual-time-ecu-events-events)), `first_step_ms` (number or `null` — records only the Control Hub's authoritative `sequence == 1` observation; stays `null` when unobserved, including `--record`-only or unsubscribed ECUs or operator cancellation before the first step, never assumed `0` or inferred from start confirmation, latest value, or tick; unapproved pending starts are never included), `first_step_origin` (`"zero"` or `"unknown"`), and `reconnects` (integer `>= 0`, same-generation reconnect count distinguishing reconnect from restart).
- **Unobserved intervals (`series[].gaps[]`)**: Optional array on `source: "sampled"` and `source: "written"` series (omitted when empty; v4-only, forbidden on format 2/3; format unchanged) serving as the single authoritative source of unobserved intervals. Capacity eviction stays strictly in `limits.dropped`. Each entry holds: `after_ms` (number `>= 0`), `before_ms` (number `>= after_ms`, or `null` for a trailing open gap), `kind` (factual observed transition, **open enum** — currently `"ecu_stopped"` for a confirmed intentional `stop`, `"derived_invalid"` for a derived variable invalidation interval, `"disconnected"`, `"generation_changed"`, or `"schema_incompatible"`; readers accept any non-empty string and break zero-order hold without treating unknown reasons as errors or continuous data), `from_generation` (integer `>= 1`), and `to_generation` (integer `>= 1` or `null`). On `sampled` series, `ecu_stopped` spans from the last real sample of the stopped generation to the first real sample of the new generation (or `before_ms: null` for an open trailing gap); on `written` series, it spans from stop submission to the next command targeting that ECU (or `before_ms: null`). `derived_invalid` is emitted on previously observed derived `sampled` series (including `--record`-only derived variables) when a plugin returns `VSIL_OUTPUT_INVALID` or any dependency becomes unhealthy (see [derived-plugins.md](derived-plugins.md)), and closes on the next `VSIL_OUTPUT_NEW_SAMPLE` even when the recovered value equals the pre-outage value (leaving `before_ms: null` as an open trailing gap if no new sample arrives before the run ends). Forced kills and abnormal exits do **not** emit `ecu_stopped`. Real endpoints at `after_ms` and `before_ms` remain valid; strictly inside the gap (or after `after_ms` when `before_ms` is `null`) zero-order hold breaks (`None`/missing — never interpolating or carrying forward stale values or assuming `0`, even after a rejected first post-restart write). Equal-value first samples on a new generation or after `derived_invalid` recovery are preserved as an explicit point (`break_hold` in the C++ recorder — no new JSON key), and `diff_timelines` / `diffTimelines` detect both gap and generation divergences.
- "Changed" in `changes` means that the written text differs (`0` and `-0` differ; consecutive `null`s are the same).
- If `not_applied_from` of a `written` series is not `null`, the points from that index (from 0) on were sent but are not known to have reached the ECU. Do not draw them as if the value changed. These are:
  - The point of a write of the failed step whose `applied` is `false` or `null` (the `point` of that entry in `failed.writes[]`) and the points after it, whether the ECU's Agent refused the write at once or the ECU refused it in its step. A write of the same `set` (or of the same time's `dither` writes) that the ECU did apply (`applied: true`) is not marked.
  - Points whose time is after `scenario.over_at_ms` (no ECU advanced to that time).
- In a failed run and in a run that ended partway, some points before `not_applied_from` can also be writes that the scenario had not confirmed when the run ended (it had not yet seen their results; for a point at exactly `over_at_ms`, whether the ECU ran the step at that time differs from run to run). In a run that passed, every point was applied, with one exception: a `dither` write for the time of the last step may not have its result yet, because the scenario is over as soon as its last step passes.

## Input lines (`lines[]`)

Each variable that the scenario writes has one line. When a step's time comes, the step places what it does on the line: a `set` places a value, and a `ramp` or `wave` places a motion. `lines[]` lists the placed items for which at least one write was sent, in the order placed (time order; at the same time, step order; within one step, the order written).

```json
{
  "variable": "Engine.engine.throttle",
  "kind": "ramp",
  "line": 9,
  "step": 2,
  "from_ms": 500,
  "to_ms": 1500,
  "base": 50,
  "base_source": "line",
  "shape": {
    "type": "ramp",
    "to": 80,
    "over_ms": 1000
  },
  "text": "Engine.engine.throttle to 80 over 1000 ms"
}
```

| Key | Value |
|---|---|
| `variable` | The variable |
| `kind`, `file`, `line`, `step` | The kind of step that placed it (`set`, `ramp`, `wave`; for `dither`, see below), the optional source file (omitted when it is the root scenario file), the line in that file, and the step's `index` |
| `from_ms`, `to_ms` | The step's time and the end of the motion as written (`from_ms` + the duration). The same value for `set`. If the run ended first, points exist only up to `recorded_to_ms` |
| `base` | For `set`, the value written. For `ramp` and `wave`, the start value or the center of the swing (`from` and `around` in [scenario.md](scenario.md)). Written the same way as the series points (a number that the step wrote stays as written). `null` for shapes that carry their own values (`square` with `low` and `high`, `points` that start at 0 ms, and so on) |
| `base_source` | Where `base` came from (see the table below). `null` if `base` is `null` |
| `shape` | The shape of `ramp` and `wave`: `type` (`ramp` or the waveform name) and the keys and values written in the step (after parameters are applied). `null` for `set` |
| `text` | One line for people (this variable's part of the step's `text`) |

| `base_source` | Where `base` came from |
|---|---|
| `written` | A value written in the step (the value of `set`, `from`, `around`, or the other value of a bool) |
| `line` | The line's value: the value that the scenario had placed for the variable at that time (the value of an earlier `set` or the end value of an earlier motion, rounded for integers) |
| `sample` | The latest sample at that moment, for a variable that the scenario has not written yet. **Which sample it is depends on the controller's time step** (see "End of the record" below). The same holds for `line` bases after a motion that ends by returning to this value |

- `shape` holds only the keys written in the step (for the defaults of omitted keys, see the waveform tables in [scenario.md](scenario.md#waveform-keys)). `from` and `around` are not in `shape`; they become `base`. For `wave`, `shape` also holds `for_ms` (for waveforms that take `for_ms`). `shape` is there to display the line. The values are in the series, so do not compute them again from `shape`.
- Read the meaning of `base` from `shape.type`: the start value for `ramp`, `lag` and `chatter`, the center of the swing for waveforms with a center such as `sine`, and the value to return to at the end for `pulse`.
- **A `dither` line** (`kind` is `dither`) is a dither overlaid on an input. Each `inputs` declaration and each item that a `dither` step placed is one line.

  | Key | Value in a `dither` line |
  |---|---|
  | `line`, `step` | The line and `index` of the `dither` step. For an `inputs` declaration, the line of that input and `null` |
  | `from_ms` | The time of the first write that carried this dither (a dither placed on an input without a base starts at the first `set`, `ramp` or `wave`) |
  | `to_ms` | `null` (the text gives no end). **The earlier of the next `dither` line's `from_ms` and the first applicable written `ecu_stopped` stop boundary (`after_ms >= from_ms`) is the end of this dither** |
  | `base`, `base_source` | `null` |
  | `shape` | The waveform of the dither. `null` for `none` (removed) |

  A dither line comes after the lines that steps placed at that time, in the order in which the first writes were sent. The `lines` of a `dither` step are the positions of the dither lines that the step placed. A dither that no write ever carried (on an input that never got a base, or replaced by the next step before any write) does not become a line.
- The `shape` of `points` holds the number of points (`points`) and `interpolate`. For points read from a CSV file, it also holds `file`, `value`, `time` and `time_unit` as written (the column names only; the point values are in the series).
- The file holds only lines whose `from_ms` is at or before `recorded_to_ms` and **for which at least one write was sent** (the file records what happened). If the scenario failed before the first write of a line, the line is left out, and it is not in the step's `lines` either. Example: when one step moves several variables and the start value of one is not found, that variable and the variables written after it. A refused write was sent, so its line is included (as with the series points). So is the line of a write sent in the same time step after one that an ECU's Agent refused at once (the launcher sends the writes of a time step before it looks at the Agents' answers), for example a `ramp` after such a refused `set` of an earlier step at the same time. A write that the launcher itself could not send (no control link, for example) stops the writes after it.
- In a run where the scenario did not start, `lines` is empty.

## End of the record (`recorded_to_ms`)

Top-level `recorded_to_ms` is the virtual time at the right edge of the record (for both scenario runs and manual runs). The series hold only points up to this time, and `lines[]` holds only lines placed up to this time for which a write was sent.

| Scenario | `recorded_to_ms` |
|---|---|
| Failed (`failed`) | The `at_ms` of the failed step (or of the failed dither write when all steps had already passed; in a run that ended at `stop_at_ms`, the time it stopped). With `--record-after-fail-ms <ms>` (or `record_after_fail_ms`), a normal assertion or wait-timeout failure extends recording passively up to `at_ms + <ms>` (or the actual stop time if stopped earlier by the user, `stop_at_ms`, `--timeout-ms`, or a participant failure during the tail), with no new scenario steps, writes, motions, or dithers issued after failure detection (`over_at_ms`). |
| Passed (`passed`) | The latest `at_ms` of the steps (extended up to `min(end_ms, now)` when `end_ms` is set; with `after_scenario: "pause"`, the timeline closes at handover and does not record post-handover manual steps) |
| Ended partway (`incomplete`) | The latest time among observed samples and writes sent through the last controller time (0 if there were none). If a write was refused and then a participant failure became the result of the run, the time of that write (`failed` is `null` for every step, but `not_applied_from` is not `null`) |
| Did not start (`not_run`; if the simulation started but the scenario could not, `incomplete`) | `null` (the series are empty) |
| Manual run (`scenario` is `null`) | `stop_at_ms` when the run reached `stop_at_ms`; otherwise the latest sample, ECU event, or CAN frame time seen (`null` if nothing was recorded or the simulation did not start) |

- The controller sees samples only once per time step, so the time at which it knows that the scenario is over (`over_at_ms`) is usually after `recorded_to_ms`. The samples and writes in between are left out of the file. Two exceptions can place `over_at_ms` at or before `recorded_to_ms`: a run that failed on a write that the ECU's Agent refused at once (`over_at_ms` is the time step of the refusal while `recorded_to_ms` is the time of that write), and a run with `--record-after-fail-ms` (where `over_at_ms` stays at the failure detection tick while `recorded_to_ms` extends through the passive post-failure tail). Post-failure tail recording applies only to normal assertion or wait-timeout failures (`scenario-failed` / `scenario-timeout`) when `--timeline` is active; write errors (`scenario-write`), unusable-variable failures, passes, and early stops before failure do not enter the tail. No new scenario steps, writes, motions, or dithers are issued after failure detection (`over_at_ms`), while writes already pipelined for `(at_ms, over_at_ms]` before detection (when `time_step_ms >= ecu_step_ms`) may already have been applied by the ECU and remain visible in the timeline.
- **The same run gives the same file.** The file holds only what virtual time decides (no real time, process IDs or lateness counts), so a different speed (`--speed`) gives the same file. This holds for runs that passed and for runs that failed on a sample or a wait. If an ECU itself depends on real time or random numbers, its value series change too.
- For runs that passed and runs that failed on a sample or a wait, a different controller time step (`time_step_ms`) gives the same file, except `over_at_ms` and `time_step_ms`. The following do depend on the time step, in the same places as the scenario result does (see "Timing" in [scenario.md](scenario.md#timing) and "Results" in [scenario.md](scenario.md#results)):
  - The `end_ms` of a wait step that succeeded (`wait_until`, `expect` with `within_ms`, `expect_can`), and the times of the steps after it.
  - In a run where a step failed, the `status` of the other steps (the steps after the failed one and the steps in progress), which can be `passed`, `unfinished` or `not_run`, and their `start_ms`, `at_ms` and `end_ms`. The time step decides how far ahead the controller had sent and how many results it had seen before the failure was known. **So a `passed` step can have an `at_ms` after `recorded_to_ms`, and the points of that step's writes are not in the series** (the series and `recorded_to_ms` do not depend on the time step).
  - Everything in a run that ended with a write not applied. When a write that a `dither` makes while no motion runs (a write that belongs to no step) is refused, the step that fails (the first step not yet decided at that moment) also depends on the time step. If that write would be sent after the time step that decides the last step, with some time steps the scenario passes without sending it (see "When a step fails" in [scenario.md](scenario.md#when-a-step-fails)).
  - The start value of a `ramp` or `wave` without `from` or `around` on a variable that the scenario has not written yet (the `base` of a line whose `base_source` is `sample`), and the values of that motion. When that motion ends by returning to its start value (`pulse`, and waveforms that return to the center, such as `sine` without `around`), the `base` of the following motions without `from` or `around` (`base_source` `line`) comes from the same sample and changes the same way. The controller sends a write for time T in its own time step before T, and the start value is the latest sample seen by then. A coarse time step therefore gives an older sample, and before any sample has been seen (T is at most the length of the controller's first time step: with a 30 ms time step, times up to 30 ms), the step fails with `scenario-write` (no start value). For a result that does not depend on the time step, write `from` or `around`, or `set` the variable first.
- An `incomplete` run and a run that ended at `stop_at_ms` do not always give the same file, because real time can decide how far the run saw.

## Virtual-time ECU events (`events[]`)

When `--record-events` (or `"record_events": true` in a request file / `serve` `intent`) is set together with `--timeline`, the timeline records Runner confirmations of ECU starts, individual stops and failures, along with structured ECU events emitted through `Ecu::log()` / `control::Agent::log()` from every connected control agent (including built-in J1939 address-claim and `ecu.connected` bus disconnect/reconnect events, and even for participants whose variables are not listed in `--record`). When `record_events` is `false` (the default), `events` and the `limits.events_*` keys are omitted completely so existing timeline files remain byte-for-byte unchanged.

```json
{
  "at_ms": 300,
  "participant": "Engine",
  "level": "info",
  "text": "disconnected from its buses (ecu.connected false): what it sends does not leave, what the buses carry does not reach it"
}
```

| Key | Value |
|---|---|
| `at_ms` | Virtual time in ms of the ECU log or Runner confirmation |
| `participant` | Participant that logged the event or ECU whose outcome the Runner confirmed |
| `generation` | Optional (`integer >= 1`, Timeline v4 only): 1-based incarnation (generation) number of `participant`. Omitted on legacy format 2/3 records, when unknown, or by launchers that do not emit per-event generation metadata (current `vehicle_sil_launch` output omits this key); explicitly rejected on format 2/3 records and preserved on format 4 round-trip (see lifecycle and numeric compatibility below) |
| `generation_reset` | Optional (`integer >= 1`, Timeline v4 only, requires `generation`): 1-based deletion-reset ordinal distinguishing post-`ForgetPeer` `generation: 1` incarnations of an unregistered peer from earlier incarnations. Omitted when `0`, unknown, on format 2/3 records (explicitly rejected there), or by launchers that do not emit this key (current `vehicle_sil_launch` output omits this key). Never fabricated on older inputs and preserved on format 4 round-trip |
| `level` | Severity string (`"info"`, `"warning"`, or `"error"`) |
| `text` | Event message text |

- The Runner records `Runner: ECU start confirmed` at the run origin (0 ms) for each confirmed required initial ECU. For an optional ECU launched with the run, it records the virtual time when the controller first observes Running, even if the ECU joins after startup. A later start carries the same message at the virtual time of confirmation. See `peer_generations[].first_step_ms` for the first observed step, which can differ from the confirmation time.
- A fixed scenario retains starts confirmed at the origin during startup even when the scenario ends at 0 ms. Subsequent event collection includes only times strictly before the step that ends the scenario.
- A confirmed individual stop produces `Runner: ECU stop confirmed` or the warning `Runner: forced ECU stop confirmed`. The Runner warns after reaping an unexpected optional ECU exit and records an error for a run failure attributed to an ECU. Requests alone produce no confirmations. Reconnecting does not repeat a start. Ending the whole run does not imply individual stop confirmations. Raw child stdout and stderr remain in wall-clock logs.
- **Generation attribution and lifecycle distinction:** Current `vehicle_sil_launch` output omits both `events[].generation` and `events[].generation_reset`; the format 4 schema and readers (Python `Timeline`, CLI, diff, TypeScript `@vehicle-sil/timeline`, timeline viewer, and CAN replay) accept, validate, preserve on round-trip, display, and compare both optional keys when present. Under this format 4 contract, registered/managed participants retain generation history across `ForgetPeer` and same-incarnation ABA reuse so `generation` increases monotonically per new incarnation (for example, `1` -> `2`), while same-incarnation reconnects keep the same `generation` unchanged and do not increment `generation` or `generation_reset` (which stays omitted). Unregistered peers also increment `generation` on normal restarts without deletion, and a rejected `ForgetPeer` call while connected does not erase history or advance `generation_reset`; only after an unregistered peer disconnects and an explicit `ForgetPeer` deletion succeeds may a subsequent join with the same name restart at `generation: 1` with `generation_reset` starting at `1` (deleting an unrelated peer name `B` does not affect `A`, and deleting `A` leaves a first-time `B` with `generation_reset` omitted). Readers treat an omitted `generation_reset` as the legacy behavior (`0`) and never infer or backfill it on older inputs. Older format 4 readers ignore unknown optional `events[].generation_reset` (and, when predating `events[].generation`, also ignore `events[].generation`) and load without error, but cannot distinguish event generations or pre- from post-deletion `gen 1` events; layer-by-layer re-save behavior differs: Python `Timeline.to_dict()` drops unknown event keys when re-serializing, whereas TypeScript `@vehicle-sil/timeline` (where older `readTimeline()` passes unknown event keys through on the in-memory `RawTimeline` while `buildModel()` and `diffTimelines()` ignore them), CAN replay, and JSON Schema have no file re-save API. Unobserved intervals between disconnect and restart are recorded in `series[].gaps[]` (never assumed `0` and kept separate from `limits.events_dropped`).
- **Generation numeric compatibility:** For both `events[].generation` and `events[].generation_reset`, emitters target the interoperable range of JSON integers without a fractional part in `1 .. 2^53 - 1` (`1 .. 9007199254740991`), which round-trip losslessly across C++, JSON Schema, Python, and TypeScript. Reader acceptance differs by layer (all layers are not claimed identical):
  - **JSON Schema (`schema/timeline.schema.json`):** Draft-07 `integer >= 1` with no `maximum` (preserving compatibility with existing `peer_generations` readers; JSON `1.0` also satisfies Draft-07 `integer`). `events[].generation_reset` also requires `events[].generation` via Draft-07 `dependencies`.
  - **Python (`Timeline`):** strict `int >= 1` (accepts arbitrary-precision integers including `2^53`; rejects float `1.0` and `bool`; rejects `generation_reset` without `generation` or on format 2/3).
  - **TypeScript (`@vehicle-sil/timeline` and CAN replay):** `events[].generation` and `events[].generation_reset` require a JS safe integer in `1 .. 2^53 - 1` (JSON `1.0` parses as JS `1` and is accepted; `2^53` is rejected). Existing `peer_generations[].generation` and `series[].gaps[].{from,to}_generation` readers retain `Number.isInteger(v) && v >= 1` for backward compatibility (accepting JSON `1.0` and `2^53`, though values `>= 2^53` lose IEEE-754 integer precision).
- **Comparison and display:** Event comparison (`diff_timelines()` / `timeline diff` / viewer diff) matches events by the 6-tuple `(at_ms, participant, generation, generation_reset or 0, level, text)` and sorts deterministically by `(at_ms, participant, generation or 0, generation_reset or 0, level, text)`, so pre- and post-deletion `gen 1` events (or attributed vs omitted `generation_reset` / `generation`) are reported as a diff without synthesizing `generation_reset` in diff entries where it was omitted. Existing display (`timeline summary`, `window`, `events`, `diff`, and the timeline viewer) shows `(gen N)` when `generation` is present and `(gen N, reset R)` when both `generation` and `generation_reset` are present (no new CLI flags or filter options are added).
- Events are sorted by virtual time, participant and recording order through `recorded_to_ms`, including any `--record-after-fail-ms` tail. Read the saved array in order to distinguish a stop and restart of the same ECU at the same time. Comparison counts occurrences of each tuple above and ignores order alone.
- To emit an event from an ECU step (`on_step()`, `every()`, `at()`, or a receive handler), call `ecu.log()` with `vehicle_sil::control::EventLevel::Info`, `Warning`, or `Error` (no extra `#include` beyond `vehicle_sil/simulation/ecu_main.hpp` is required):

```cpp
ecu.log(vehicle_sil::control::EventLevel::Info, "hit scored");
// Levels: EventLevel::Info, EventLevel::Warning, EventLevel::Error
```

## Virtual-time CAN frames (`can_frames[]`)

When `--record-can` (or `"record_can": true` in a request file / `serve` `intent`) is set together with `--timeline`, the launcher attaches a passive RX-only SIL Kit CAN controller (`vehicle_sil_can_tap_<network>`) for each configured `can` network on `SimulationController`. The passive observer never calls `SetBaudRate()` or `SendFrame()`, so it does not affect `CanBusSimulator` bitrate conflict detection or CAN bus arbitration timing. When `record_can` is `false` (the default), no passive CAN controllers are created and `can_frames` and `limits.can_*` are omitted completely so existing timeline files remain byte-for-byte unchanged.

```json
{
  "at_ms": 260,
  "network": "J1939_CAN",
  "id": 217056256,
  "extended": true,
  "dlc": 8,
  "data": "FFFFFF201EFFFFFF"
}
```

| Key | Value |
|---|---|
| `at_ms` | SIL Kit `CanFrameEvent::timestamp` in virtual ms (for time-synchronized virtual-time participants: sender step time on direct SIL Kit CAN or exact arbitration end time `tx.end` with `CanBusSimulator`; for unsynchronized senders once `t >= 0`, the controller's current virtual step time stamped by SIL Kit; truncated at `recorded_to_ms` on close) |
| `network` | Name of the CAN network from `networks:` |
| `id` | CAN arbitration ID as an integer (`0..2047` when `extended` is `false`; `0..536870911` when `extended` is `true`) |
| `extended` | `true` for 29-bit extended ID (`IDE`), `false` for 11-bit standard ID |
| `dlc` | CAN Data Length Code (`0..15`) |
| `data` | Payload bytes as an uppercase hexadecimal string (`""` when empty or RTR) |
| `rtr` | Optional: present and `true` only for Remote Transmission Request frames; omitted otherwise |
| `fd` | Optional: present and `true` only for CAN FD frames; omitted otherwise |

- **Virtual-time grounding and mixed-run honesty:** Grounded virtual timestamps (`event.timestamp` = sender step time on direct SIL Kit CAN, or `CanBusSimulator` arbitration end time `tx.end`) apply to time-synchronized virtual-time participants. Frames arriving with `event.timestamp < 0` (such as from unsynchronized senders before `SimulationController`'s first step) are dropped and counted per network in `limits.can_dropped[].untimed_dropped` instead of fabricating a timestamp. Once virtual time is running (`t >= 0`), however, SIL Kit's synchronized receiver (`SimulationController`) stamps frames from unsynchronized/real-time senders (for example, external bridges in mixed runs) with the controller's current virtual step time before `AddFrameHandler` runs (matching `docs/internals/can.md`); `--record-can` does not alter mixed runs and cannot distinguish those frames after step 0.
- **Continuity across ECU stop, restart, and reconnect:** Both `can_frames[]` and sibling `.canlog` (format 1) record passive bus-observed virtual timestamps unchanged across ECU stop, same-name restart, and reconnect on the shared virtual-time axis. Passive bus observation does not infer or attribute a sender ECU or `generation`; correlate bus timestamps with `peer_generations[]`, `series[].gaps[]`, and (when present) `events[].generation` offline when needed.
- **Ordering and cutoff boundary:** Frames are ordered deterministically by `(at_ms, network, arrival order)` and truncated at `recorded_to_ms` (including any `--record-after-fail-ms` post-failure tail). Deterministic `< p` tick gating applies to scenario runs (including `end_ms` and `after_scenario: "pause"` handover, where recording stops at handover). Manual `--stop-at-ms` runs capture inclusively up to `stop_at_ms`, so concurrent output at `t == stop_at_ms` is best-effort (matching `--record` and `--record-events`). Without `CanBusSimulator`, frames transmitted by different ECUs at the exact same virtual timestamp may arrive in non-deterministic IPC order; with `CanBusSimulator`, arbitration serializes their timestamps deterministically.
- **J1939 29-bit decoding (offline analysis and CLI):** `Timeline.can_frames()`, `decode_j1939_id()`, and `python -S -m vehicle_sil_control timeline can` extract 29-bit J1939 fields (`priority`, `pgn`, `pgn_hex`, `sa`, `sa_hex`, `da`, `da_hex`, `da_kind`, `pdu1`) directly from each raw wire frame's `id` when `extended` is `true` without requiring a DBC. For PDU1 (`PF < 240`), `da` / `da_hex` hold the destination address (`PS`) and `da_kind` is `"specific"` (`DA != 0xFF`) or `"global"` (`DA == 0xFF`). For PDU2 (`PF >= 240`), `PS` is a Group Extension rather than a destination address, so `da` and `da_hex` are `null` (`None` in Python) and `da_kind` is `"none"`; `--da 0xFF` matches only PDU1 Global frames and never PDU2, while `--da-kind none` selects PDU2 frames (see [Analyze timelines offline (`Timeline`)](control-api.md#analyze-timelines-offline-timeline)). Note that `timeline can --pgn` filters raw 29-bit frame header PGNs (including TP.CM `0xEC00` and TP.DT `0xEB00`), whereas `timeline j1939 --pgn` filters reconstructed J1939 original payload PGNs across single-frame, BAM, and RTS/CTS transfers.

### Binary CAN ring log (`.canlog`, format 1)

When `--record-can` (or `"record_can": true`) is enabled, the launcher records every timed CAN frame into a byte-budgeted C++ chunked ring buffer (`CanRingLog`) and—when `--timeline <file>` is given—writes a sibling binary `.canlog` file beside `timeline.json`. Inline `can_frames[]` in `timeline.json` remains capped at `10,000` frames per network (`20,000` total) as a preview, while the `.canlog` sidecar stores the full retained ring buffer without expanding millions of frames into JSON.

- **Sidecar path rule (`can_log_path_for`) and atomic staging:** Replaces a trailing `.json` suffix (case-insensitive in C++) with `.canlog`, or appends `.canlog` otherwise (for example, `brake.timeline.json` -> `brake.timeline.canlog`). When `--record-can` is enabled, the launcher validates parent-directory writability via a temporary probe file before starting any participant (failing with `setup`, exit code 3, if unwritable) without truncating any pre-existing `.canlog`. At run end, `.canlog` is written to a unique staging file in the same directory (computing `bytes` and `sha256` while writing), flushed and closed, and then atomically renamed into place so open readers remain pinned to their original file and detect `has_changed_on_disk()`. Likewise, `timeline.json` is written via a staging file and atomically replaced (falling back to direct writes for non-regular paths such as `/dev/null`). When `--record-can` is disabled, the launcher never opens, creates, truncates, or deletes any sibling `.canlog` file.
- **Byte budget (`--can-max-bytes` / `"can_max_bytes"`):** Default `67,108,864` bytes (64 MiB), configurable from `65,536` (64 KiB) to `4,294,967,296` (4 GiB). Frames are packed into compact little-endian `16 + data_len` byte records (24 bytes for an 8-byte classic CAN frame; up to 80 bytes for 64-byte CAN FD) inside `65,536`-byte target chunks, retaining well over 15 minutes of 250 kbps / 80% busload traffic at the 64 MiB default. Each chunk accounts for `192 + payload_size` bytes (the 192-byte chunk header plus payload) toward `retained_bytes` and the `max_bytes` budget across C++ and Python readers. When the budget is exceeded, the oldest sealed chunk is evicted and per-network drop counters and dropped intervals are updated.
- **Flush and cutoff on exit, failure, or stop:** On normal completion, scenario failure, timeout, stop, or interrupt, `CanRingLog::close()` seals any trailing uncommitted active chunk so tail frames are never lost, and atomically replaces `.canlog` before `timeline.json`. Scenario runs apply the deterministic `< p` and `<= recorded_to_ms` cutoff (unless `after_scenario: "pause"` handed over, in which case `timeline.json` keeps the scenario cutoff while `.canlog` flushes all frames captured up to run end). Manual `--stop-at-ms` runs reaching `stop_at_ms` include frames with `at_ns <= stop_at_ms`.
- **`can_log` metadata in `timeline.json`:** Emitted at top level after `limits` only when `--record-can` is enabled and the sibling `.canlog` write succeeded (omitted when `record_can` is `false` or the sidecar write failed). It contains no file path, wall-clock time, or random UUID so identical runs written to different output paths stay byte-for-byte deterministic:

  | Key | Value |
  |---|---|
  | `format` | Binary `.canlog` format version (`1`) |
  | `max_bytes` | Configured ring buffer byte budget |
  | `total_frames` | Total timed CAN frames recorded (including evicted frames) |
  | `retained_frames` | Frames stored in the sibling `.canlog` file |
  | `dropped_frames` | Frames evicted from the ring buffer at `max_bytes` |
  | `untimed_dropped` | Frames rejected because SIL Kit delivered `event.timestamp < 0` |
  | `oldest_seq`, `latest_seq` | 1-based monotonic `frame_seq` of the oldest and newest retained frames (`0` if empty) |
  | `oldest_ms`, `latest_ms` | Virtual timestamps (ms) of the oldest and newest retained frames (`null` if empty) |
  | `bytes` | Exact byte size of the sibling `.canlog` file written for this run |
  | `sha256` | Lowercase 64-character hex FIPS 180-4 SHA-256 digest of the sibling `.canlog` file |

- **Binary layout (`.canlog` v1, all multi-byte integers little-endian):**
  - `0..63`: 64-byte File Header (`magic = "VSLCAN01"`, `format_version = 1`, `header_size = 64`, `file_flags`, `max_bytes`, `chunk_target_bytes`, `network_count`, `network_table_offset = 64`, `chunks_offset`).
  - Network Table: `network_count` entries of `uint16 name_len` + UTF-8 name, zero-padded to 8-byte alignment.
  - Chunks (each 8-byte aligned): 192-byte Chunk Header (`magic = "CHNK"`, `codec = 0` uncompressed with `1 = LZ4_BLOCK` and `2 = ZLIB_DEFLATE` reserved, `chunk_flags`, `first_seq`, `frame_count`, `payload_size`, `uncompressed_size`, IEEE `payload_crc32`, `min_at_ns`, `max_at_ns`, `net_mask`, `file_offset`, SplitMix64 512-bit `id_bloom`, 256-bit `pgn_bloom`, 256-bit exact `sa_bitmap`) followed by `payload_size` frame records (`int64 at_ns`, `uint32 id`, `uint16 net_idx`, `uint8 flags_dlc`, `uint8 data_len`, `uint8[data_len] data`).
  - EOF Chunk Index Table (`chunk_count × 192` bytes), Per-Network Drop Table (`network_count × 40` bytes: `total_frames`, `dropped_frames`, `untimed_dropped`, `dropped_from_ns`, `dropped_before_ns`), and 64-byte File Footer (`index_offset`, `drop_table_offset`, `chunk_count`, `footer_flags` with `clean_close` bit `0`, `total_frames`, `retained_frames`, `oldest_seq`, `latest_seq`, `magic = "VSLEND01"`). If a crash truncates a file before the footer is written, direct `CanLogReader` opens fall back to forward chunk recovery and report `clean_close: false`.
- **Sidecar ownership verification and offline queries:** Sibling filename adjacency alone does not establish ownership. `Timeline.load(path)` and the GUI server attach a sibling `.canlog` **only** when `timeline.json` emits top-level `can_log`; when `can_log` is absent, no sibling `.canlog` is probed or opened (unrecorded runs return 0 CAN frames and legacy inline `can_frames[]` timelines continue using inline frames without loading any native library). When `can_log` is present, always move, copy, and share `*.timeline.json` and `*.canlog` as a pair: opening the sidecar acquires a single pinned OS handle via `vehicle_sil_can_log_c` (bundled under `_native/` in prebuilt tools archives; in a source checkout, build it standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`) and verifies from that same handle that the file exists, `clean_close` is `true`, and `bytes`, `sha256` (when present; required on Run-attributed timelines returned by `RunHandle.timeline()` / `Launch.timeline()`, whereas explicit offline `Timeline.load(path)` remains compatible with legacy recordings without `bytes`/`sha256` and makes no run-attribution claim), and retention fields match `can_log`, failing loudly with distinct errors for missing, unverified, incomplete/corrupted, or mismatched (wrong-run) sidecars. Direct `.canlog` access (`CanLogReader(path)` and `python -S -m vehicle_sil_control timeline can <file.canlog>`) remains standalone. Both `Timeline` and `python -S -m vehicle_sil_control timeline can <file>` support exact numeric ID/PGN/SA/DA filters (`pgns=[...]` for multiple PGNs in the Python SDK) as well as 3-rule hex prefix filters (`--id-prefix` / `can_id_prefix` and `--pgn-prefix` / `pgn_prefix`, matching GUI `/can` and `j1939` CLI), monotonic `frame_seq` cursor paging (`--after-seq`, `--before-seq`, `--direction forward|backward` with items always returned in ascending `seq` order), bounded chunk scanning (`--scan-limit-chunks`, returning `scan_limited` and `cursor_seq`—continue paging even on an empty page until `has_more` is `false`), requested-range eviction warnings (`requested_evicted`, distinct from recording-wide `dropped_frames`), `--summary`, and `--buckets <N>` (see [Analyze timelines offline (`Timeline`)](control-api.md#analyze-timelines-offline-timeline)).

- **Reconstructed J1939 messages and signal decoding (`timeline j1939`, live `can` / `j1939`, and `--codec`):** `python -S -m vehicle_sil_control timeline j1939 <file>` reconstructs 1-message = 1-row J1939 traffic (single-frame, BAM, and RTS/CTS) from a `.canlog` file or a `.timeline.json` with a verified sibling `.canlog` sidecar (inline-only `.timeline.json` files without `can_log` exit with code 1). For a live managed run started with `--record-can --control`, the top-level `python -m vehicle_sil_control can` and `j1939` commands expose the exact same query, `--detail <FIRST_SEQ>`, `--codec`, and compact `--json` contract over gRPC (with `can --latest` also supported on the live ring). List mode filters by repeatable `--network`, reconstructed original `--pgn`, `--pgn-prefix`, `--sa`, `--da`, `--da-kind`, `--transport`, `--status`, `--from-ms`/`--to-ms` (matching when either `at_ms` or RTS/CTS `ack_at_ms` falls within `[from_ms, to_ms]`), and composite `(at_ns, first_seq)` cursors (`--after-at-ns`/`--after-seq`, `--before-at-ns`/`--before-seq`, `--direction`, `--scan-limit-chunks`, `--limit`), keeping `--json` rows compact (omitting constituent `frames[]`, capping `data_preview` to 16 bytes with `data_truncated: true`, and omitting >16-byte `data` unless `--full-data` is passed). Pass any row's canonical `first_seq` (`seq`) to `--detail <FIRST_SEQ>` for the full reconstructed payload (1–1785 bytes when `complete`, `""` otherwise) and all chronological constituent raw `frames[]`. Both raw `can` / `timeline can` and reconstructed `j1939` / `timeline j1939` accept repeatable `--codec <NETWORK>=<FILE>` (`.dbc`, `.yaml`, `.yml`, `.json`; bare `<FILE>` is allowed when exactly one `--network` is given) and `--dbc-mode {auto,raw,j1939}` (see [CLI (live `can` / `j1939` and offline `timeline can` / `timeline j1939`)](j1939-codec.md#cli-live-can--j1939-and-offline-timeline-can--timeline-j1939) and [CAN / J1939 and signal-decode capability matrix (4 data sources)](control-api.md#can--j1939-and-signal-decode-capability-matrix-4-data-sources)).
- **Exporting `.canlog` recordings:** Use the browser GUI `/can` **Export ASC** panel for server-held completed runs (see [Replay and cross-navigation](gui-screens.md#replay-and-cross-navigation)), `python -S -m vehicle_sil_control timeline export <file> --format asc -o <out|->` (accepting either `.canlog` or `.timeline.json` with sidecar ownership verification), or the thin stdlib-only Python writer API `vehicle_sil_control.can_export` (`export_can_log`, `iter_can_frames`, `AscWriter`, `CanFrameWriter`; see [Export CAN logs (`can_export`)](control-api.md#export-can-logs-can_export) and the custom TSV example [examples/can_export/export_tsv.py](../examples/can_export/export_tsv.py)). Exported `.asc` files are verified with `python-can` `ASCReader` (not verified on real Vector CANalyzer / CANoe installations).

## Selective CAN faults (`faults[]`)

When a run declares one or more selective CAN fault rules (from `simulation.yaml`, the scenario file, or the run request / `serve` `intent`), or when a per-bus ECU gate variable (`ecu.bus.<net>.{connected,tx,rx}`) enters a `false` interval during the run, `vehicle_sil_timeline: 4` includes the top-level `faults[]` array. On clean runs with no declared fault rules and no `false` interval on any per-bus ECU gate, `faults` is omitted completely so clean runs remain unchanged.

Together with `can_frames[]`, `series[]`, `events[]`, and `steps[]`, `faults[]` provides 4-layer observability on the shared virtual-time axis (ms):

1. **Command**: the requested target, direction, and interval (`network`, `participant`, optional `controller`, `direction`, `requested_start_ms`, optional/nullable `requested_end_ms`).
2. **Effective Application**: where and when the fault actually took effect, why it ended, and how many deliveries were affected (`placement`, `effective_start_ms`, `effective_end_ms`, `end_reason`, `drop_counts`, `matched_controllers`).
3. **Bus Observer View (`can_frames[]` unmodified)**: observed bus traffic in `can_frames[]` is never altered or synthesized from `faults[]`.
4. **ECU Reaction**: ECU state transitions, logs, and scenario verdicts on the same virtual-time axis (`series[]`, `events[]`, `steps[]`).

```json
{
  "index": 0,
  "placement": "can_bus_simulator",
  "network": "J1939_CAN",
  "network_kind": "can",
  "participant": "Engine",
  "controller": "J1939_CAN",
  "direction": "tx",
  "requested_start_ms": 200,
  "requested_end_ms": 800,
  "effective_start_ms": 200,
  "effective_end_ms": 800,
  "end_reason": "scheduled_end",
  "drop_counts": {
    "tx_canceled": 6,
    "rx_suppressed": 0
  },
  "matched_controllers": 1
}
```

| Key | Value |
|---|---|
| `index` | 0-based entry index: `can_bus_simulator` rules first (in merged deterministic order: `simulation.yaml`, then scenario, then run request), followed sequentially by any `"ecu_gate"` intervals |
| `placement` | Where the fault was applied in the simulation topology: `"can_bus_simulator"` (bus-level `faults` rule) or `"ecu_gate"` (`false` interval of `<participant>.ecu.bus.<net>.{connected,tx,rx}`) |
| `network` | Target network name (`<net>`, resolved to the simulation network name when renamed with `network_names` / `--map-network`) |
| `network_kind` | Bus kind of the faulted network: `"can"`, `"lin"`, or `"ethernet"` (required in formats 3 and 4; when reading legacy format 2, readers infer `"can"` for `"can_bus_simulator"` and `null`/`None` for `"ecu_gate"`) |
| `participant` | Target SIL Kit participant name |
| `controller` | Optional target SIL Kit CAN controller name on `participant`; omitted for `"ecu_gate"` entries and when a `"can_bus_simulator"` rule applies to all CAN controllers of `participant` on `network` |
| `direction` | Suppressed frame direction: `"tx"`, `"rx"`, or `"both"` (for `"ecu_gate"`, mapped from `tx`, `rx`, and `connected`) |
| `requested_start_ms` | Requested start of the half-open fault interval in virtual ms (integer `>= 0`) |
| `requested_end_ms` | Optional/nullable requested end of the half-open fault interval in virtual ms (integer `>= 0`, or `null` / omitted for open-ended faults and `"ecu_gate"` intervals still `false` at run end) |
| `effective_start_ms` | First virtual-time step boundary (ms) at which the fault took effect, or `null` if never active or `matched_controllers` is `0` |
| `effective_end_ms` | Virtual-time boundary (ms) at which the fault ceased to apply (scheduled end, clear time, or run end), or `null` if never applied |
| `end_reason` | Why the fault ended: `"scheduled_end"` (`"can_bus_simulator"` only), `"cleared"`, `"run_ended"`, or `"aborted"` |
| `drop_counts` | Object `{ "tx_canceled": <int>, "rx_suppressed": <int>, "measured"?: <bool> }` counting transmit requests canceled and incoming frame deliveries suppressed. `tx_canceled` and `rx_suppressed` remain non-negative integers for format 3/4 compatibility; placements that do not measure drop counts (`"ecu_gate"`, or fallback runs without a simulator report) emit `{ "tx_canceled": 0, "rx_suppressed": 0, "measured": false }` (displayed as unmeasured rather than `0`, and legacy `"ecu_gate"` timelines with `0/0` and no `measured` key are likewise treated as unmeasured; `"can_bus_simulator"` measured `0/0` omits `measured` or sets `"measured": true`) |
| `matched_controllers` | Number of matched controllers (`0` indicates an unmatched `"can_bus_simulator"` rule; `1` for `"ecu_gate"`) |

- **Per-bus ECU gate intervals (`placement: "ecu_gate"`)**: Each `false` interval recorded on `<participant>.ecu.bus.<net>.{connected,tx,rx}` (`true` → `false` starts the interval) produces an `"ecu_gate"` entry. Returning `false` → `true` (or a confirmed intentional ECU stop, which closes any open gate interval at the `ecu_stopped` stop boundary) closes it with `end_reason: "cleared"`; staying `false` through the end of the run records `requested_end_ms: null`, `effective_end_ms: recorded_to_ms`, and `end_reason: "run_ended"` or `"aborted"`. In lifecycle scenarios, each write's reflected due time on its actual generation grid is used to reconstruct both `written` points and `"ecu_gate"` intervals. If a per-bus gate never becomes `false` during a run, no `"ecu_gate"` entry is added and `faults` stays omitted on clean runs.
- **Tap placement asymmetry**: `can_frames[]` is captured by a passive bus observer (`vehicle_sil_can_tap_<network>`), which is preserved by `vehicle_sil_can_bus_simulator`. Under a `"tx"` or `"both"` cut on a sender, canceled frames never reach the bus and therefore do not appear in `can_frames[]` during `[effective_start_ms, effective_end_ms)`. Under an `"rx"`-only cut on a receiver, the sender still transmits onto the bus, so `can_frames[]` continues showing those frames even though the receiver drops them (`drop_counts.rx_suppressed` increases under `"can_bus_simulator"`).

## Limits

When a series, the ECU event buffer, or the CAN frame buffer has too many entries, **the older entries are dropped and the newer ones kept**. The end, where a failure is, is always kept in full.

- The series limits are 100,000 points per series and 1,000,000 points for all series together (limits on the points kept). They count the points of `sampled` and the `ramp` and `wave` points of `written`. `set` points are not counted and never dropped.
- When the total point limit is exceeded, older points are dropped from the series with the most points first, until those series have the same number of points.
- `limits` holds the limits (`points_per_series`, `points_total`) and the series that dropped points (`dropped[]`). If nothing was dropped, `dropped` is empty. `samples` and `first_ms` of a `sampled` series include the dropped points.

  | Key of `dropped[]` | Value |
  |---|---|
  | `variable`, `source` | Which series |
  | `dropped` | The number of dropped points |
  | `dropped_from_ms` | The time of the oldest dropped point |
  | `dropped_before_ms` | The time of the oldest point kept among those that can be dropped (all points of `sampled`; the `ramp` and `wave` points of `written`) |

- **Values are missing from `dropped_from_ms` up to `dropped_before_ms`.** A tool that draws the file must not join points across this interval. In a `written` series, `set` points remain in and before this interval (they are correct as the values sent at that time), but the `ramp` and `wave` values between such a point and `dropped_before_ms` are missing.
- When the scenario uses `availability` conditions, `limits` also holds `availability_per_series` (100,000), `availability_total` (1,000,000), and `availability_dropped[]` (empty when no availability transitions were evicted; independent of value-point limits). When the total availability limit is exceeded, older transitions are dropped from the series with the most kept transitions first.

  | Key of `availability_dropped[]` | Value |
  |---|---|
  | `variable` | Variable whose availability transitions were dropped |
  | `dropped` | Number of older availability transitions evicted |
  | `dropped_from_ms` | Virtual time of the oldest evicted transition (`null` if `dropped` is 0) |
  | `dropped_before_ms` | Virtual time of the oldest kept transition (`null` if no kept transitions remain, meaning `[dropped_from_ms, recorded_to_ms]` is unobservable) |

- When `--record-events` / `"record_events"` is enabled, `limits` also holds `events_per_participant` (2,000), `events_total` (5,000), and `events_dropped[]` (empty when no events were dropped). When the total event limit is exceeded, older events are dropped from the participant with the most kept events first.

  | Key of `events_dropped[]` | Value |
  |---|---|
  | `participant` | Participant whose events were dropped |
  | `dropped` | Number of older events evicted by the timeline recorder |
  | `dropped_from_ms` | Virtual time of the oldest evicted event (`null` if `dropped` is 0) |
  | `dropped_before_ms` | Virtual time of the oldest kept event for that participant (`null` if none kept or `dropped` is 0) |
  | `agent_dropped` | Number of events dropped inside the ECU's `control::Agent` before reaching the launcher, when reported by the transport (SIL Kit wire v2 currently reports `0`) |

- When `--record-can` / `"record_can"` is enabled, `limits` also holds `can_frames_per_network` (10,000), `can_frames_total` (20,000), and `can_dropped[]` (empty when no CAN frames were evicted or rejected as untimed). When the total CAN frame limit is exceeded, older frames are dropped from the network with the most kept frames first.

  | Key of `can_dropped[]` | Value |
  |---|---|
  | `network` | CAN network whose frames were dropped |
  | `dropped` | Number of older frames evicted by the timeline recorder |
  | `dropped_from_ms` | Virtual time of the oldest evicted frame (`null` if `dropped` is 0) |
  | `dropped_before_ms` | Virtual time of the oldest kept frame for that network (`null` if none kept or `dropped` is 0) |
  | `untimed_dropped` | Number of frames rejected because SIL Kit delivered `event.timestamp < 0` (never stamped with fabricated virtual time) |

- Inline `can_frames[]` in `timeline.json` has fixed JSON preview limits (`10,000` frames per network, `20,000` total) so the JSON file stays bounded. For long runs, use the sibling `.canlog` binary ring log (default `64 MiB`, configurable via `--can-max-bytes` / `"can_max_bytes"` up to `4 GiB`), which retains 15+ minutes of 250 kbps / 80% busload traffic by default and reports any eviction in `can_log` and `limits.can_dropped[].dropped_before_ms`. The traffic table of the result also gives each network's J1939 frame counts over the run (see [Network traffic](simulation-run.md#network-traffic-traffic)).

- In a run that dropped points (and no events or CAN frames), the stderr line is `[vehicle_sil_launch] timeline: <file> (without <N> older points, dropped at its limits: limits.dropped in the file)`. When ECU events or CAN frames were also or exclusively dropped (or untimed CAN frames were rejected), the stderr line names the relevant `limits.*_dropped` keys and counts as well, and the result reports the note `timeline-limit`. You can tell that entries are missing without opening the file.

## See also

| Document | Contents |
|---|---|
| [simulation-run.md](simulation-run.md) | Running simulations (`run`, `test`, `serve`), CLI output, and `--control-metrics` |
| [scenario.md](scenario.md) | Scenario YAML format, waveforms, dithers, variants, and step results |
| [Analyze timelines offline (`Timeline`)](control-api.md#analyze-timelines-offline-timeline) | Offline `Timeline` and `diff_timelines` API (`python -S` stdlib-only for JSON-only timelines; zero gRPC; lazy `vehicle_sil_can_log_c` for binary `.canlog`) |
| [examples/launch_control/rerun_and_compare.py](../examples/launch_control/rerun_and_compare.py) | Single failed-case rerun from `test --json` and R05 comparison / observation-signature checks (`python -S` safe) |
| [examples/launch_control/continuous_cases.py](../examples/launch_control/continuous_cases.py) | Resident `Serve` batch test runner with confirmed cleanup/readiness gating and CI-safe exit codes (`python -S` safe) |
| [examples/launch_control/parallel_and_control.py](../examples/launch_control/parallel_and_control.py) | Fixed-time `parallel` scenarios (static + dynamic) combined with `Launch` + `Control` (`sample`, `step_until`) |
| [Logic analyzer](gui.md#logic-analyzer) | Viewing scenario and recorded timelines in the browser GUI |
| [simulation-events.md](simulation-events.md) | NDJSON events (`serve`) and launcher `features` names |
| [external-api.md](external-api.md) | Index of schemas (`schema/timeline.schema.json`) and external integrations |
