# Scenarios, timelines and batch runs

This is the map for changes in this area. Start at [code-map.md](code-map.md); common test rules are in [code-map-testing.md](code-map-testing.md).

Related specifications and change areas: [scenario.md](scenario.md) / [simulation-run.md](simulation-run.md) / [Launcher, process, configuration and run](code-map-launcher.md) / [Control API, gRPC and launcher Control Server](code-map-control.md)

**On this page:** [Code and tests by directory](#code-and-tests-by-directory) / [What to update together](#what-to-update-together)

**Change topics:** [Variants and scenario parameters](#variants-and-scenario-parameters) / [Scenarios](#scenarios) / [Timeline files](#timeline-files) / [Running several scenarios](#running-several-scenarios)

## Code and tests by directory

### `examples/scenario_tests` (example for the guide "Write tests with scenarios")

The files that the guide [howto/scenario-tests.md](howto/scenario-tests.md) has users write. The files have the same content as the guide's blocks; users write them themselves, following the guide, in the build directory of `examples/ecu_main`.

| File | Details |
|---|---|
| `my_tests/throttle_up.yaml`, `my_tests/response_time.yaml`, `my_tests/throttle_motion.yaml`, `my_tests/dashboard_speed.yaml` | 4 scenarios |
| `simulation.variants.yaml` | A configuration file with 2 added variants |

The comments at the top of the files are not in the guide's blocks. The line numbers in the guide's output are those of the files without the comments.

- Build: none (the executables are the 2 of `examples/ecu_main`).
- `ctest -R`: `^launch_run\.scenario_guide`

`launch_run.scenario_guide` (`tests/launch/scenario_guide.cmake`) does the following in a working directory, in the order of the guide:

- Compares each file with the guide's block, then writes it
- Compares the output and exit codes of `check`, `run` and `test`
- Compares the keys of the `test --json` excerpt
- Also compares the blocks and output of `throttle_step.yaml` and `engine_disconnect.yaml` in `examples/ecu_main/scenarios`

## What to update together

### Variants and scenario parameters

For configuration or schema changes, see [configuration file or scenario keys](code-map-launcher.md#configuration-file-or-scenario-keys).

`variants` and `params` of the configuration file, `--variant`, `--param`, and `params`, `cases`, `${name}`, `--case` and `only` of scenarios. This also covers skipping steps that use a variable with `absent: true` or a variable of a participant that the variant disabled.

Where to change (configuration file side, `libs/config/src/config_variants.cpp`):

- `read_variants()`
- `kVariantKeys`, `kVariantParticipantKeys` (the lists of keys that a variant can change)
- `apply_variant()`, `choose_variant()`

Where to change (scenario side and around it):

- How `params` is read: `read_params()` in `libs/config/include/vehicle_sil/config/detail/yaml_reader.hpp`
- `DeclarationReader` (`read_header()`, `read_cases()`, `read_only_list()`, `read_root_params()`), `read_scenario_declaration()`, `resolve_case_selection()`, and `resolve_only_and_case()` in `scenario_declaration.cpp`; `ParamConstraintTracker` in `scenario_param_constraints.cpp`; `take_params()`, `resolve_params()`, `resolve_step_params()`, `inspect_scenario()`, and `skip()` in `scenario.cpp`
- The code that passes them on: `ScenarioContext` in `check.cpp`
- The code that skips: `issue_step()` in `scenario_run_steps.cpp` (`StepStatus::Skipped`)
- Arguments: `common()` in `tools/launch/main.cpp`

Documentation to update:

- "[Variants (`variants`, `--variant`)](simulation-config.md#variants-variants---variant)" and "[Scenario parameters (`params`, `--param`)](simulation-config.md#scenario-parameters-params---param)" in [simulation-config.md](simulation-config.md)
- "[Variants and parameters](scenario.md#variants-and-parameters)" and the `code` table in [scenario.md](scenario.md)
- [simulation-check.md](simulation-check.md): the `code` table and the JSON keys (`variant`, `variants`, `params`)
- [simulation-run.md](simulation-run.md)
- "[Events when the run does not start](simulation-events.md#events-when-the-run-does-not-start)" in [simulation-events.md](simulation-events.md)

When you add an item that a variant can change, update the key lists, `VariantParticipant`, `read_variant_participants()`, `apply_variant()` and the table in simulation-config.md together.

Tests:

- `launch.a_variant_*`, `launch.every_variant_*`
- `launch.scenario_parameter*`, `launch.scenario_only_*`
- `launch.scenario_steps_that_use_*`, `launch.scenario_times_are_the_same_*`, `launch.scenario_that_checks_nothing_*`
- `launch_run.variants`

### Scenarios

`run --scenario` and `check --scenario`.

Where to change:

| What | Location |
|---|---|
| Reading declarations, cases, and `only:` | `libs/scenario/src/scenario_declaration.cpp` (`read_scenario_declaration()`, `resolve_case_selection()`, `resolve_only_and_case()`) |
| Value comparison and parameter constraints | `libs/scenario/src/scenario_compare.cpp` (`holds()`, `Uint128` exact comparisons, `enum_items_match()`, value formatting); `scenario_param_constraints.cpp` (`ParamConstraintTracker`, YAML 1.2 scalar inference, type constraint lattice) |
| Reader pipeline, state, and call stacks | `libs/scenario/src/scenario.cpp` (`inspect_scenario()`, parameters, steps, `parallel` group reading, B3/B4-shared `convert_after_steps_to_delay_ms()` / `resolve_write_targets_period()` / `resolve_after_steps_delay()` fixed-delay resolution); `scenario_parallel_conflict.{hpp,cpp}` (pure cross-branch reflection interval / GCD lattice conflict checker); `scenario_reader.hpp` (`Reader`, `ScopeStack`, `VariableBindings`, `StepTimelineState`, `InputFlowState`, `FixedDelayResult`, `StepPeriodResolution`); `libs/config/include/vehicle_sil/config/config.hpp` (`SourceFrame`, `Finding::call_stack`) |
| Conditions, waves, values, and inputs | `libs/scenario/src/scenario_conditions.cpp` (unbound condition-YAML grammar and catalog binding for `expect`, `wait_until`, beside-`expect`), `scenario_values.cpp` (exact `int64_t` integer/enum write range checks via `vehicle_sil/control/range.hpp`, `in_range(double)` delegates `Integer` quantization to `detail::value_of_type()`, rejects `Causality::Parameter` writes when `ScenarioContext::dynamic` is true), `scenario_waves.cpp` (enforces signed 32-bit `int32_t` on explicit `Integer` waveform levels/amplitudes and keeps `around ± swing` error for `Real` only, while keeping full `int64_t` `EnumPoints` in `scenario_shapes.cpp`), `scenario_inputs.cpp` (`inputs`, dithers, `check_wide_set_inheritance()` single-pass static check for out-of-`int32_t` `set` inheritance, warning-only `check_dithers()`) |
| CAN expectations, codecs, and templates | `libs/scenario/src/scenario_can.cpp` (`expect_can:` parsing, J1939/Raw target and signal validation), `scenario_can_codecs.cpp` (`Scenario::uses_can_*`, `codecs:` via `libs/config`'s `codec_loader.hpp`, `expect_can:` AST traversal), `scenario_templates.cpp` (templates, `repeat` pre-expansion, scoping, `walk_steps_ast()`, `visit_silent_template_call()`) |
| Scenario engine lifecycle and virtual-time grid | `libs/scenario/src/scenario_run.cpp` (`ScenarioEngine`, `begin()`, `begin_at()`, `tick()`, `stopped_at()`, `cut_short()`, `superseded()`, `origin_`, `scenario_aligned_origin()`, `scenario_fits_within_max_time()`), `scenario_line.cpp` (`Line::move()` with `exact_base` for `Integer`/`Enum`, `Line::written()`), `scenario_run_internal.hpp` (`ScenarioEngine::Lines`) |
| Step progression state machine | `libs/scenario/src/scenario_run_steps.cpp` (`issue()`, `issue_step()`, `unusable()`, `started()`, `pass()`, `fail()`, `finish()`) |
| Input lines, dithers, write batching, and write judgment | `libs/scenario/src/scenario_run_writes.cpp` (`place()`, `evaluate_pending_conditions()`, `submit()`, `submit_one()` with single pre-send `WriteViolation` validation gate before `record_->written()` and `port_.write()`, `overlay_location_text()`, `taken_at_once()`, `fail_step_write()`, `fail_grid_write()`, `fail_grid()`, `judge_time()`, `applied_step()`, `can_settle_at()`, `settle_at()`, `judge()`, `judge_write()`) |
| Sample observation, watches, and CAN evidence | `libs/scenario/src/scenario_run_observe.cpp` (`observe()`, `observe_extra()`, `evaluate()`, `close()`), `scenario_run_can.cpp` (`ScenarioEngine::can_observation()`, `evaluate_can_observation()`, `close_can_watch()`, `CanEvidence` for `expect_can`) |
| Post-failure tail recording and timeline closure | `libs/scenario/src/scenario_run_record.cpp` (`begin_failing_tail()`, `finish_failing_tail()`, `observe_tail()`, `record_tail_sample()`, `close_record()`) |
| Why a step failed: the conditions not met and the writes not applied, in the message and in the record (`failed.conditions[]`, `failed.writes[]`) | `libs/scenario/src/scenario_failure.cpp` (`unmet()`, `unmet_values()`, `failed_write()`, `applied_text()`, `during()`) |
| The functions that compute `ramp` and `wave` values (implementations of `Waveform`) | `libs/scenario/src/scenario_shapes.cpp` |
| Reading `points` from a CSV file | `read_csv()` in `libs/scenario/src/scenario_csv.cpp` splits the file into cells. `files_beside()` in `libs/launch/src/probe/probe.cpp` reads it from the scenario file's directory. `resolve_scoped_path()` in `scenario_templates.cpp` checks the path; `file_points()` and `cell_value()` in `scenario_waves.cpp` convert the cells |
| Waveform calculation | `signal/waveform.hpp` in `libs/signal` (`linear_interpolate()` uses exact quotient/remainder arithmetic for `int32_t` integer endpoints and canonicalized direction + `std::fma` for fractional endpoints when `int_grid_margin` is true) |
| Integration into the launcher | `RunScenario` in `libs/runner/src/run_scenario.cpp` (`begin()`, `loop()`, `finish()`, `dynamic_loop()`, `run_dynamic_job()`, `finish_dynamic_job()`, `finish_dynamic()`) |
| The samples a scenario judges with (`samples`): which participants a scenario reads | `participants_read()` in `libs/scenario/src/scenario.cpp` |
| The check's findings `scenario-samples-*`, and which participants the run starts with `--sample-every-step` | `scenario_samples_findings()`, `sample_every_step_participants()`, and `sample_every_step_all_participants()` (applied to all capable `describe: true` participants when `allow_scenarios` is true) in `libs/scenario/src/scenario_check.cpp`; the plan keeps the answer in `RunMember::sample_every_step` |
| Refusing a scenario whose ECU sends less often than its step (`scenario-not-observed`) | `RunScenario::begin()` and dynamic job start; the finding is written in `libs/runner/src/run_assess.cpp` (`[scenario #<id>] ` prefix for dynamic scenarios) |
| The time gate's guard | `SimulationController::guard_from()` and `wait_guarded()` |
| The tap that receives every sample | `control::Hub::set_values_tap()` |
| The run's tap, from which the scenario takes its samples | `RunSamples` in `libs/runner/src/run_samples.cpp` (`dynamic_scenario_begins()`, `scenario_ends()`) |
| Reading `dither` (top-level `inputs`, the step) | `read_inputs()`, `read_dither()` and `read_overlay()` in `scenario_inputs.cpp`. The waveform is read by `read_shape()`, shared with `read_wave_of()` |
| The findings `scenario-dither-*`, static wide-`set` inheritance check, and the list of what is placed on the inputs (`Scenario::lines`) | `note_base()`, `note_lines()`, `check_wide_set_inheritance()` (temporary `wide_set` flags; no time/phase/end simulation), and warning-only `check_dithers()` (at most one `scenario-dither-range` per dither) in `scenario_inputs.cpp` |
| The writes of a dither in the engine | In `scenario_run_writes.cpp`: `submit()` (one write per ECU step while no motion runs; it belongs to no step, and writes for the same time are combined into one request), `place()` (places the dither on the line), `fail_grid()` (when such a write is refused, fails the first step not yet decided). The contract is "Dithers" in the comment of `ScenarioEngine` |

Documentation to update:

- [scenario.md](scenario.md): the format, times, how values are seen, writes, results, the table of finding codes, the output
- [scenario.md](scenario.md): the block after `<!-- vehicle_sil_launch run simulation.yaml --scenario ... -->` (`launch_run.scenario` compares it byte for byte)
- [scenario.md](scenario.md): the blocks of `<!-- throttle_mistakes.yaml -->` and `<!-- throttle_response.yaml -->`
- [scenario.md](scenario.md): the block after `<!-- vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_dither.yaml: the lines -->` (`launch_run.scenario_dither` compares it)
- [howto/scenario-tests.md](howto/scenario-tests.md): the files, output and exit codes that the guide shows (`launch_run.scenario_guide` runs them in the guide's order and compares)
- [simulation-config.md](simulation-config.md): the table of arguments
- [simulation-events.md](simulation-events.md): the `scenario_step` event, `scenario` of `features`
- "[Scenarios (`vehicle_sil_launch run --scenario`)](internals/control.md#scenarios-vehicle_sil_launch-run---scenario)" in [internals/control.md](internals/control.md)

Example files:

- The example file that is compared is `examples/ecu_main/scenarios/throttle_step.yaml`.
- The `wave` example is `examples/ecu_main/scenarios/throttle_wave.yaml`, and `launch_run.scenario_wave` runs it.
- The `dither` example is `examples/ecu_main/scenarios/throttle_dither.yaml`, and `launch_run.scenario_dither` runs it.
- The example of `points` from a CSV file is `examples/ecu_main/scenarios/throttle_trace.yaml` with `throttle_trace.csv`, and `launch_run.scenario_wave` runs it.
- The step template example is `examples/ecu_main/scenarios/throttle_template.yaml` calling `examples/ecu_main/scenarios/templates/throttle_check.yaml`.
- The repeat pre-expansion example is `examples/ecu_main/scenarios/throttle_repeat.yaml`.
- The named cases example is `examples/ecu_main/scenarios/throttle_cases.yaml` calling `examples/ecu_main/scenarios/templates/throttle_check.yaml` with `無負荷`, `定格`, and `上限直前`.
- The guide howto/scenario-tests.md shows `throttle_step.yaml`, `engine_disconnect.yaml` and the files of `examples/scenario_tests` (see "[`examples/scenario_tests`](#examplesscenario_tests-example-for-the-guide-write-tests-with-scenarios)").
- For the examples with errors and the failing examples, the files too are blocks in scenario.md. `launch_run.scenario` writes them out and compares the output of `check --scenario`, the output of `run --scenario` and `scenario` in `--json`.

Rules (the specification is in the comment of `ScenarioEngine` in `scenario_run.hpp`):

- Only virtual time decides results. Real-time waits and timeouts do not decide a result.
- The values of `ramp` and `wave` are functions only of the virtual time since the start of the step (`Waveform::value()`). They must not depend on how many times or in what order they are called.
- Random values are built from the seed, the variable name and the time (`seed_of_variable()` in `scenario_shapes.cpp`). The calculation uses integers only and is the same on every OS.
- The line of each input (the value that the scenario placed, and the `ramp` or `wave` moving it now) is `Line` in `libs/scenario/include/vehicle_sil/scenario/detail/scenario_line.hpp`. `Line::move()` chooses the start value of a motion without `from` or `around` once in step order before the writes at the step's time are sent (`place()` in `scenario_run_writes.cpp`), records `exact_base` for `Integer` and `Enum`, and leaves `motion.base` empty for invalid/out-of-`int32_t`/type-mismatched inherited bases so `has_value()` stays false and nothing leaks into same-time operations.
- One function, `motion_number()`, gives the values of a motion before rounding. The value to write is made in one place, `Line::written()` of the line, which adds the dither and then rounds to the type (`value_of_type()`). `ScenarioEngine::submit_one()` runs a single pre-send `WriteViolation` validation gate (after `stop_at_` filtering and before `record_->written()` and `port_.write()`), preserving exact `int64_t` direct-set bases under active overlays and leaving pure `int64_t` `set` re-sends on `dither: none` unrestricted when no motion is active. Code that you add to compute values calls the same function.
- Whether the ECU sees a value (a short `pulse`, the `points` of `hold`) follows one rule, `seen_between()` in `scenario_waves.cpp`.
- `read_scenario()` reads no file except through `ScenarioContext::read_file` (`check.cpp` and `test.cpp` pass `files_beside()`).
- Inline points and points from a CSV file both go through `read_points()`, so they get the same checks.
- In controller step P, only the samples and results of steps that started before P are looked at. Those from P on are handled in the next step, even if they have already been received.
- A write at time T is queued while the controller step before T is held (time 0 is the start window).
- In a run with a scenario, the controller's time step does not depend on the speed (`fine` of `detail::plan_time_step()`).
- The Hub's tap is called on the controller's SIL Kit thread, inside the Hub's lock. Do not add anything that waits or that calls the Hub.

What to update together when you add a waveform:

- The function in `signal/waveform.hpp`
- The implementation in `scenario_shapes.cpp`
- `read_wave_of()` in `scenario_waves.cpp` (keys, types, ranges, comparison with the step size)
- `definitions.wave` in `schema/scenario.schema.json` (run `python3 tests/schema/test_schemas.py --sync` to sync `schema/scenario-template.schema.json`)
- `WAVE_SHAPES_WITH_KEYS` and the samples in `tests/schema/test_schemas.py`
- The waveform table in [scenario.md](scenario.md)

Tests:

- `^launch\.scenario_`: with a fake ECU model, the result is the same when the receive order changes
- `launch.scenario_wave_*`: waveform values, values after the waveform ends, findings
- `launch.scenario_line_*` (`tests/scenario/test_scenario_line.cpp`): the input lines alone
- `launch.scenario_dither_*`, `launch.timeline_has_the_dithers_*` (the reference is `tests/launch/timeline/dither.yaml`)
- `launch.scenario_expect_beside_*`: the interval of an `expect` beside `ramp` and `wave`, the order in which steps are decided, skipping only the `expect` by variant
- `^signal\.`
- `launch_run.scenario`
- `launch_run.scenario_after_steps`
- `launch_run.scenario_parallel` (`tests/launch/launch_run_parallel.cpp`): §1 compound operation (405 writes across static check/run/timeline/reversed/test and dynamic file/inline serve), pre-start conflict rejection (0 writes), B3 `after_steps` integration (S08 pass, Y-end rejection with/without `--record-after-fail-ms`, `P=10`/`P=20` parity, mixed-period rejection & split-branch), Owner ①B post-failure continuation & fresh-Run isolation, skipped branch / all-skip planned length preservation
- `launch.scenario_parallel_*` (`tests/scenario/test_scenario_parallel_*.cpp`, `tests/launch/test_scenario_parallel_format.cpp`, `tests/runner/test_run_dynamic_revalidation.cpp`): reader, GCD conflict checker oracle, engine Plan A/Plan C execution, dynamic re-validation, output JSON/timeline/assess_run formatting
- `launch_run.scenario_wave`: the time at which the ECU saw the waveform, passing with a different time step, the warning and `undersampled: ok`
- `launch_run.scenario_expect_beside`: the sample that failed an `expect` beside `ramp` or `wave`, `expect_skipped`
- `launch_run.scenario_dither`: a real ECU, out of range, the example `examples/ecu_main/scenarios/throttle_dither.yaml`
- `launch_run.scenario_same`: the same result as fast as possible, at real-time speed, with a slow ECU and with pauses. The ECU reports the step in which a write was applied.
- `launch_run.scenario_time_commands_same`: the reference for "the judgement depends on virtual time alone". One scenario (writes for 0 ms, a wave with an `expect`, `within_ms`, `hold_for_ms`, `wait_until`, a ramp) is run untouched and then with `pause`, `resume`, `step`, `run_until` and `speed` from stdin, at real times that differ from run to run and at the very times the scenario writes and decides at. The `scenario` of the result, the `scenario_step` events and the timeline file must be the same, byte for byte.
- `launch_run.scenario_paused_timeout`: a scenario's run left paused until `--timeout-ms`: the run fails (`timeout`), the scenario is `incomplete`.
- `launch_run.scenario_failures`
- `launch_run.scenario_samples`: a value that is wrong for one ECU step between 2 samples of the ECU's own period fails a hold and an `expect`, and passes with `samples: as_sent`; an ECU that does not follow `--sample-every-step` is refused before the first step
- `tests/launch/test_scenario_samples.cpp`: the key `samples`, which participants a scenario reads, the check's findings, the plan and the arguments, the finding `scenario-not-observed`
- `core.time_gate_model_the_guard_*`, `core.virtual_time_gate_guard_*`
- `control.control_hub_tap_*`

### Timeline files

`run --scenario --timeline` (see "Recording a run on a timeline (`--timeline`)" in [timeline.md](timeline.md)).

Where to change:

| What | Location |
|---|---|
| The record, its limits and the rule that drops the older points | `TimelineRecord` in `libs/scenario/src/timeline.cpp` |
| Ring log & `.canlog` file reader / stats / diff | `CanRingLog`, `CanLogFileReader` (single pinned OS handle owned by C++ and Python `CanLogReader`), `CanLatestEntry`, `CanLatestResult`, `CanFileIdentity`, `can_log_path_for()`, `diff_can_logs()` (with `.canlog` v1 binary codec and `query()` / `buckets()` / `latest()` / `stats()` / `diff()`) in `libs/can_log/include/vehicle_sil/can_log/can_log.hpp` and `libs/can_log/src/can_log.cpp` (tests: `tests/can_log/test_can_log_lifetime.cpp`, `tests/can_log/test_can_log_c_api.cpp`, `tests/scenario/test_can_log.cpp`) |
| J1939 TP reconstruction (1 message = 1 row, session tracking) | `J1939SessionTracker` (`feed()`, `feed_frame()`, `advance()`), `BusReconstructor`, `ActiveSessionTrace`, `OpenOrphanGroup` in `libs/can_log/include/vehicle_sil/can_log/j1939_messages.hpp` and `libs/can_log/src/j1939_messages.cpp` (reusing `vehicle_sil::j1939::TransferSniffer`; see [J1939 map](code-map-j1939.md#libscan_log-recorded-j1939-message-reconstruction)) |
| J1939 checkpoint restore & chunk cache | `J1939SessionSnapshot` (`snapshot()`, `restore()`), `BusCheckpoint`, `CachedChunkEntry`, `ChunkJ1939Summary`, `J1939IndexCache` in `libs/can_log/include/vehicle_sil/can_log/j1939_messages.hpp` and `libs/can_log/src/j1939_messages.cpp` |
| J1939 message list query & detail lookup | `query_j1939_messages()` (composite `(at_ns, seq)` cursor and filters), `CompiledJ1939Filter`, `get_j1939_message_detail()`, `CanJ1939ConstituentFrame` in `libs/can_log/include/vehicle_sil/can_log/j1939_messages.hpp` and `libs/can_log/src/j1939_messages.cpp` (tests: `tests/can_log/test_j1939_messages.cpp`, CTest `^can_log\.`) |
| Standalone C ABI, timeline preview & scenario recorder | `vehicle_sil_can_log_c` (`libs/can_log/include/vehicle_sil/can_log/c_api.h`, `libs/can_log/src/c_api.cpp`; Python test: `tests/can_log/test_timeline_canlog_unit.py`), `populate_timeline_preview()` in `libs/scenario/include/vehicle_sil/scenario/can_log.hpp` and `libs/scenario/src/can_log.cpp`, tapped passively by `RunCanRecorder` (`libs/runner/src/run_can_recorder.{hpp,cpp}`) |
| Where the engine records writes and lines | `scenario_run_writes.cpp`: `submit_one()` (writes) and `place()` (input `lines[]`; `shape` comes from `ScenarioMotion::described`, filled by the scenario reader) |
| Where the engine records samples, watches, and failures | `scenario_run_observe.cpp` (`observe()`, `observe_extra()`), `scenario_run_steps.cpp` (`issue_step()`, `fail()`), and `scenario_failure.cpp` (failure text) |
| Where the engine records failing tails and closure | `scenario_run_record.cpp`: `observe_tail()`, `record_tail_sample()`, `close_record()`, and `finish_failing_tail()` (`recorded_to_ms`) |
| The file format | `format_timeline_json()` in `timeline_format.cpp` (including additive `can_log` metadata) |
| One point per line | `JsonWriter::begin_array_on_one_line()` in `libs/json/include/vehicle_sil/json/json_writer.hpp` |
| Opening and writing the file | `RunnerImpl::open_timeline()`, `write_can_log()`, and `write_timeline()` in `run.cpp`. `run_file()` (`run_file.cpp`) makes the text (it calls `format_timeline_json()`) and gives it to `write_timeline()` |
| The findings `timeline-write` and `timeline-limit` | `run_assess.cpp` |
| The argument | `tools/launch/cli_spec.cpp` and `tools/launch/cli_request.cpp` |
| The element `<vehicle-sil-timeline>` modules | `gui/timeline/src/`: non-DOM (`types.ts`, `reader.ts`, `model.ts`, `layout.ts`, `bands.ts`, `events-can.ts`, `format.ts`, `i18n.ts`), DOM/SVG (`context.ts`, `dom.ts`, `controls.ts`, `drawers.ts`, `summary-tables.ts`, `waveform-svg.ts`, `loader.ts`), `element.ts` (`VehicleSilTimelineElement`), `index.ts` |
| The element `<vehicle-sil-timeline>` CSS | `gui/timeline/timeline.css` (embedded into `gui/timeline/src/styles.ts` by `build.mjs` and loaded in its shadow root; `hide`, `compact` and `theme` are read there) |
| The one file that users load | `build/gui-timeline/vehicle-sil-timeline.js`, made by `gui/timeline/build.mjs` from `gui/timeline/src/` and `gui/timeline/timeline.css` (`npm run bundle:timeline`, also run by `npm run build` and `npm run test:timeline` in `gui/web`, which also generates `gui/timeline/src/styles.ts` and copies the standalone page files into `build/gui-timeline/`). Its types: `gui/timeline/vehicle-sil-timeline.d.ts` (by hand: keep it in step with the class) |
| The timeline page | `gui/timeline/timeline.html` and `page.js` (copied alongside the bundle into `build/gui-timeline/` by `build.mjs`): one element, and what the page adds (`?src=`, `?lang=`, `#token=`, a file dropped or chosen, a file embedded). The smallest page of a user: `gui/timeline/example.html` |
| The words (English and Japanese) | `gui/timeline/src/messages.ts`: every text the element and the page show, by key, in both languages (the unit tests check the keys; the lint refuses a string of words in `gui/timeline/src/` and `page.js`). The page says the element's `load.*` texts in its own words (`pageLoad.*`) through the element's `messages` property |
| The GUI server: `--timeline` for a scenario run, the files it keeps, the page and the file it serves | `gui/server/src/vehicle_sil_gui/timelines.py`, and `_start()`, `_keep_timeline()`, `get_timeline()` (`GET /api/timeline/<run_id>`) and `get_timeline_page()` in `server.py` |
| Offline Python timeline analyzer & diff (`Timeline`, `diff_timelines`, stdlib-only `python -S` safe) | `python/vehicle_sil_control/timeline.py` and `python/vehicle_sil_control/_timeline_diff.py` |
| The **Timeline** link of the sample screen | `ScenarioPanel` and `timelinePageUrl()` in `gui/web/src/app/run/scenario-panel.ts` |
| The timeline inside the sample screen (the model for Angular) | `TimelineView` in `gui/web/src/app/run/timeline-view.ts` |
| The element in the npm package and the tools archive | `gui/client/pack.mjs` (`@vehicle-sil/gui-client/timeline`), `TIMELINE_ELEMENT` in `scripts/_package/common.py` (`client/`) |
| A new kind of lane, or a new state of a sent value | `laneKind()` (`layout.ts`) and the branch in `variableLane()` (`waveform-svg.ts`), the state in `pointState()` and `holdSegments()` (`layout.ts`), a CSS class in `timeline.css` (then `npm run bundle:timeline`), and `KNOWN` (`types.ts`) for a value the page should draw instead of naming |

What to update together:

- `schema/timeline.schema.json`
- "Recording a run on a timeline (`--timeline`)" in [timeline.md](timeline.md)
- The reference files `tests/launch/timeline/*.timeline.json`. Do not edit them by hand; the `README.md` in that directory says how to write them again and which keys are not compared.
- `gui/timeline/src/`, when the page should draw a new key or value. Until then it ignores the key, or names the value without drawing it; another format version makes it refuse the file.

Rules:

- Recording happens only on the scenario thread (and in `begin()` on the thread of the start window). Nothing is recorded inside the Hub's tap.
- Without a recorder (no `--timeline`), the engine and the output of `run` do not change at all.
- The file holds only what virtual time decides (no real time, process IDs or lateness counts).
- Keys and values are only ever added, and readers must be able to ignore what they do not know (the schema does not close values with `enum`).
- The reference scenarios use no `sine`, `chirp` or `lag`. Their last bit can differ between C libraries, so they cannot be compared byte for byte.

Tests:

- `launch.timeline_*`: independence from the time step, steps that change with the time step, the reference files, the limits, how samples are counted, which writes of a failed `set` were applied and which point each is, a run that ended partway
- `launch.a_timeline_that_dropped_points_or_was_not_written_is_said`
- `launch_run.timeline` (the real launcher): the same file from 2 runs and at another speed, a file that cannot be opened, a file that cannot be written, a failing run, runs that end at `stop_at_ms` and by `--timeout-ms`, a run that does not start, the arguments
- `schema.files_and_launcher`
- The page, on the reference files and on its fixtures `gui/timeline/tests/fixtures/` (what the references do not have; `tests/schema/test_schemas.py` holds them to the schema): `gui/timeline/tests/*.test.mjs` (reading, the model, dynamic bands, CAN events, navigation and provenance, on Node: `npm run test:timeline` in `gui/web`).
- Browser tests (not in CTest; `scripts/verify-web.py` runs them): `gui/web/e2e/timeline.spec.ts` (`--e2e-grep 'timeline page'`) and `gui/web/e2e/timeline-element.spec.ts` (`--e2e-grep 'timeline element'`: the plain example, two on a page, every property and event, CSS in and out, a policy with no inline style).
- The GUI server's part: `gui/server/tests/test_timelines.py` (the argument with and without the feature, the file and the page with and without the token, the files kept by `run_id`), using `gui/server/tests/fake_runtime.py` and `gui/server/tests/stub_launcher.py`. The link and the page from the GUI, and the element inside the sample screen: `gui/web/e2e/timeline-link.spec.ts` (`--e2e-grep 'timeline'`); in the screen template: `gui/web/e2e/starter.spec.ts`.

### Running several scenarios

`vehicle_sil_launch test`. Each run is a plain `run`, so a change to `run --json` also changes `runs[].run`.

Where to change (`libs/launch/include/vehicle_sil/launch/test.hpp` and `src/usecases/test.cpp`):

| Function or member | Details |
|---|---|
| `list_scenarios()` | How scenarios are collected from a directory, and their order |
| `inspect_scenarios()` / `scenario::read_scenario_declaration()` / `scenario::inspect_scenario()` | Declaration-only case enumeration for normal `test` (no `--case`, no CLI `--param`), and selection/expansion inspection for `--case` filtering and `unused_params()` |
| `test_file()` | Calls `run_file()` for each run (`--case` filters cases in file order) |
| `format_test_text()` | The command that reruns a single run takes its arguments from `TestArguments` and appends `--case` when present |
| `format_test_json()` | `kTestFormat` |
| `TestReport::remarks()` | The findings for `test` as a whole: `test-nothing-run`, `test-runs-left`, `test-speed-set` and `request-params-unused` |
| `TestReport::result()` | Result and exit code |
| `ScenarioCheck::not_for_variant` (`scenario/scenario_check.hpp`) | Marks a run that does not match `only` as `skipped` |
| `CheckOptions::params_for_many` | Relaxes the check of `--param` |
| `CheckOptions::file_only` | Reads only the configuration file |
| `test()` in `tools/launch/main.cpp` | Arguments (positional `<config> [<scenario-or-dir>...]` and `--request`) |

Before `run_file()`, `test_file()` reads the configuration file, checks the variants, and rejects both a `--param` that no scenario uses and any enabled manual participant.

Documentation to update:

- "[Running several scenarios (`vehicle_sil_launch test`)](simulation-run.md#running-several-scenarios-vehicle_sil_launch-test)" in [simulation-run.md](simulation-run.md) (the table, exit codes, JSON keys)
- [simulation-config.md](simulation-config.md): the table of arguments and the table of exit codes
- The usage text of `vehicle_sil_launch`: `kUsage`

Tests:

- `launch.the_scenarios_of_a_directory_*`, `launch.a_test_*`, `launch.the_report_of_a_test_*`, `launch.the_command_of_one_run_alone_*` (`tests/launch/test_batch.cpp`; they start no processes)
- `launch_run.test_command`, `launch_run.test_interrupt`
