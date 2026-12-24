# Launcher, process, configuration and run

This is the map for changes in this area. Start at [code-map.md](code-map.md); common test rules are in [code-map-testing.md](code-map-testing.md).

Related specifications and change areas: [simulation-config.md](simulation-config.md) / [simulation-check.md](simulation-check.md) / [simulation-run.md](simulation-run.md) / [simulation-events.md](simulation-events.md) / [Scenarios, timelines and batch runs](code-map-scenario.md) / [Control API, gRPC and launcher Control Server](code-map-control.md) / [Core, step, signal and SIL Kit defaults](code-map-core.md) / [ECU, Peer, local execution and Simulation](code-map-execution.md) / [Vector XL and Ethernet bridges](code-map-bridges.md)

**On this page:** [Test labels](#test-labels) / [Code and tests by directory](#code-and-tests-by-directory) / [What to update together](#what-to-update-together)

**Change topics:**

- [`check` and `run` output](#check-and-run-output) / [Output and code copied into the guides](#output-and-code-copied-into-the-guides) / [Check rules and `code`](#check-rules-and-code) / [Request fields and the request file](#request-fields-and-the-request-file)
- [Configuration file or scenario keys](#configuration-file-or-scenario-keys) / [`network_names` in the configuration file](#network_names-in-the-configuration-file) / [`j1939_nodes` in the configuration file](#j1939_nodes-in-the-configuration-file) / [Events, stdin commands, `version --json`](#events-stdin-commands-version---json)
- [Timing of `run`](#timing-of-run) / [Participants you start yourself](#participants-you-start-yourself) / [Run traffic (`traffic`)](#run-traffic-traffic) / [Launcher limits](#launcher-limits)

## Test labels

### `launch` / `process`

For scenario, timeline or batch changes, see the [scenario change checklists](code-map-scenario.md#what-to-update-together).

| Test | Details |
|---|---|
| `launch.*` | Loading of configuration files, the check rules, human-readable and JSON output (starts no processes). Four test executables carry the name: `tests/config`, `tests/scenario` and `tests/runner` (each links only its own library, and has its name as a second label: `-L config`, `-L scenario`, `-L runner`) and `tests/launch` (the rest) |
| `launch_cli.*` | Runs `vehicle_sil_launch check` as an executable |
| `launch_run.*` | Runs `vehicle_sil_launch run` and `vehicle_sil_launch serve --once` as an executable |
| `config.*` | The boundary of `libs/config` (what its headers and sources may include) |
| `runner.*` | The boundary of `libs/runner` (the public headers reach no SIL Kit; it includes nothing of `libs/launch`) |
| `scenario.*` | The boundary of `libs/scenario` (what its headers and sources may include) |
| `process.*` | Tests of child processes |

`launch.*` compares a passing and a failing example of each rule, down to the message text and line numbers.

What `launch_cli.*` checks:

- Byte-for-byte comparison with the examples in [docs/simulation-config.md](simulation-config.md)
- An executable whose `--describe` fails, `--strict`, an unreadable file, argument errors
- `launch_cli.connect`: `check --connect` with the two bridges (their `main()` on the fake pcap library and the fake XL driver) copied under their real names into `connect_tools/` of the build directory: found on `PATH` and next to a copy of `vehicle_sil_launch`, not in the working directory; `networks[].outside`; a bridge that refuses its arguments; `run --disable bridge.<network>` and `test --connect` refused
- `launch_cli.request`: `check --request` and `run --request` with a request file: the same report as with the arguments, an argument wins, the file's scenario is read beside the configuration file, a file that is not named is not read, and a file with a mistake is a usage error.
- `launch_cli.connections`: `connections` with the same bridges: the `--connect` lines, which `check` then takes; `--json` (the bridge's list passed on, LIN without one); `--network`; bridges that cannot list (`library-missing`, `driver-missing`) and no bridge (`tool-missing`, exit code 1); the command line (exit code 4) and a file that cannot be read (exit code 3). `launch.connections_*` (`test_connections.cpp`) covers the rest without processes: the quoting, reading a list, the lists the launcher makes, each bridge asked once, the text and the JSON whole
- `launch_cli.descriptions`: `check --write-descriptions` and `check --descriptions`: with saved descriptions nothing starts (copies of the helper, which mark each start with `VEHICLE_SIL_HELPER_MARK`, as participants, `role: bridge`, the bridge of `--connect` and of a request file's `connect`), the same report as the check that saved them, a changed command or executable, a file that is missing, broken or of another version, a file that cannot be written; `check --text-from-stdin` (as the same text in the file, CRLF, too large, NUL); `run` and `test` refuse the three
- `launch_cli.compare`: `check --compare-commands`: `commands` of the JSON (`same`, `changed`, `not_compared` for a file that cannot be read, `null` without the option) and the notes, with `--text-from-stdin` and `--descriptions` (nothing starts), the text for people; `run` and `test` refuse it. `launch.commands_*` (`tests/config/test_compare_commands.cpp`) covers what is compared and what is not compared, without processes

What `launch_run.*` checks:

- Comparison with the examples in docs
- A failing ECU, participants that do not all join, a participant that does not end, processes left behind, interruption, an abnormal exit of the launcher
- Speed, pause and stepping, lateness behind real time
- `launch_run.ethernet`: the check and scenario of the 2 ECUs of `examples/ethernet`
- `launch_run.test_command`, `launch_run.test_interrupt`: `vehicle_sil_launch test`
- `launch_run.live`: the check of `simulation.live.yaml`, the example configuration file that runs until stopped, and a run that goes past 1000 ms before it is stopped
- `launch_run.connect_*` (`launch_run_connect.cpp`): `run --connect` with `connect_tools/` bridges (`fake0` on the fake pcap library answers; the fake XL driver echoes on `virtual:1`), so bridges join before any ECU starts and frames go both ways
- `launch_run.connect_*` failures and pauses: `connect-failed` (seen by bridge process, not the time limit), a bridge ending while waiting for a participant started by hand, a bridge killed or exiting 0 mid-run (`connect-lost`), and speed warnings with `--strict` and `--start-paused`
- `launch_run.connect_time_locked` and `connect_time_changed`: time commands during real time are refused with `outside-real-time` in order (including commands written before the config is read, reflected in state), and `outside-time-changed` with `--time-policy free` (one note on the first pause; `--strict` passes)
- `launch_run.connect_roundtrip` and `connect_nothing_received`: the result, `outside` events, and bridges' last statistics lines agree (only the last statistics line is emitted as a `log` event, once); `fake1` and an un-echoed channel emit `connect-nothing-received` (`--strict` and `--json`); tests wait on events/lines (no sleeps) and verify forbidden post-end output

What `process.*` checks:

- Capture of stdout and stderr, line-by-line forwarding, timeouts
- Empty stdin, the working directory, handles that are not inherited
- Stop requests, ending each process that was started
- Paths and arguments that contain spaces and non-ASCII characters

## Code and tests by directory

### `libs/process`

| Name | Location |
|---|---|
| `ChildProcess`, `run_captured()`, `current_executable()` (the path of this process's executable) | `process/child_process.hpp` |
| `Process` | `process/process.hpp` |

- Tests: `tests/process`
- `ctest -R`: `^process\.`

### `libs/config`

The configuration file and its check (pure: no process, no SIL Kit; `launch.*` tests it, `config.*` guards its boundary). Headers of `config/detail/` are for the launcher's own parts and for tests.

Public headers:

| Name | Location |
|---|---|
| `read_config()` | `config/config.hpp` |
| The check of the configuration (`CheckReport`, the rules) | `config/check.hpp` |
| Unified CAN/J1939 codec definition loader (`load_codec_document()`, `parse_codec_yaml_to_document()`, `parse_dbc_mode()`, `format_codec_conflicts()`) and `simulation.yaml` `networks[].codecs` preloading and validation (`PreloadedNetworkCodec`, `preload_network_codecs()`, `register_preloaded_network_codecs()`, `check_network_codecs()`) | `config/codec_loader.hpp` |
| `--connect`: `parse_connect()` and the grammar of a target (`read_connect_target()`, `backend_problem()`, `target_problem()`), `bridge_tool()` of a backend, `bridge_arguments()`, `connect_device_key()` (normalized selector key; Ethernet without backend, CAN separated by backend), `xl_virtual_channel_number()`, `no_bridge_here()` (LIN; the Vector XL bridge elsewhere than on Windows), and `bridge_working_directory()`, the bridge's own directory, where the check, `connections` and `run` start it | `config/connect.hpp` |
| The time lock and the speed a run starts at (`TimeLock`, `time_lock()`, `planned_speed()`, `time_lock_findings()`) | `config/time_plan.hpp` |

Implementation:

| What | Location |
|---|---|
| Reading the configuration file (`read_config()`, top-level orchestration, primitives, YAML validation, `executable_finding()`, `inherited_listen_variable()`) | `src/config_reader.hpp`, `src/config.cpp` |
| Configuration sub-readers: fuzzy-match suggestions, networks/external bus/`networks[].codecs`, and participants/commands/`network_names` | `src/config_match.cpp`, `src/config_networks.cpp`, `src/config_participants.cpp` |
| Configuration sub-readers: variable mappings, variants (`detail::apply_variant()`, overrides), and `j1939_nodes` | `src/config_variables.cpp`, `src/config_variants.cpp`, `src/config_j1939.cpp` |
| Unified JSON/DBC/Codec YAML loading into `can_codec::DefinitionDocument`, Codec YAML 1.2 parsing and math/indicator-profile helpers, and `networks[].codecs` preloading/validation | `src/codec_loader.cpp`, `src/codec_yaml.cpp`, `src/codec_yaml_math.{hpp,cpp}` |
| The counts of a `CheckReport`, `sort_findings()`, `connect_for_config()` | `src/check_report.cpp` |
| Reading the `--describe` JSON | `src/describe_read.cpp` |
| An ECU as the simulation sees it (`SeenEcu`): what its executable described, with the participant's entry applied. The check, `run` and the scenario read a description only through it (its name, step, networks, variables, control offer, features) | `config/detail/seen_ecu.hpp`, `src/seen_ecu.cpp` (with `seen_variables()`) |
| The reported networks under the names after `network_names` of the configuration file, with the J1939 nodes after `j1939_nodes` (`seen_networks()`) | `src/check_networks.cpp` |
| Check rules orchestration (`interpret_describe()`, shared helpers, `check_participants()`); file-only errors (`duplicate-name`, keys, value forms) are found while reading (`src/config_reader.hpp`, `src/config*.cpp`) | `src/check_rules_internal.hpp`, `src/check_rules.cpp` |
| Per-subject check rules: participants (`network_names`, control link, variable map), `j1939_nodes` overrides and CAN/J1939 address/NAME conflicts/fixes, and per-network membership, LIN, Ethernet, and bridge/`--connect` loops | `src/check_rules_participant.cpp`, `src/check_rules_j1939.cpp`, `src/check_rules_network.cpp` |
| Whether two configurations run the same commands (`compare_commands()`, `check --compare-commands`); it lays the variants over the common part with `detail::apply_variant()` of `src/config_variants.cpp` | `src/compare_commands.cpp` |
| The check of `--connect` (`check_connections()`: the requests, the bridges found and their `--describe`); the rules that need the whole simulation (the bridge as a participant of its network, `connect-loop`) are in `check_rules_network.cpp` | `src/check_connect.cpp` |
| The forms of `--connect` and the bridges' arguments. `find_tool()` (next to the launcher, then `PATH`) and the search of `PATH` that it shares with `find_executable()` (`detail::find_on_path()`) are in `libs/launch/src/probe/probe.cpp` | `src/connect.cpp` |
| Code shared by the readers of configuration files and scenarios | `config/detail/yaml_reader.hpp` |
| The time lock and the planned speed, `detail::plan_time_step()` (the default time step of the controller), `detail::coarse_time_step()` and `RunTiming::actual_speed()` | `src/time_plan.cpp` |

- Tests: `tests/config` (the rules and the readers, linked without the launcher's library, core and SIL Kit; the boundary), `tests/launch` (the outputs of the check and the executables of a participant, which look at the files of the machine)
- `ctest -R`: `^launch\.` (the rules; `-L config` for the part in `tests/config`), `^config\.` (the boundary)

### `libs/scenario`

The scenario (pure: no process, no SIL Kit; `launch.*` tests it, `scenario.*` guards its boundary). Headers of `scenario/detail/` are for the library's own parts, for `probe/probe.cpp` (`scenario_csv.hpp`) and for tests.

Public headers:

| Name | Location |
|---|---|
| `ScenarioCheck` (the scenario that `check --scenario` read) and `scenario_catalog()` (the participants of a checked configuration as a scenario can use them) | `scenario/scenario_check.hpp` |
| `read_scenario()`, which reads scenarios; `Waveform`, the interface for functions of time | `scenario/scenario.hpp` |
| `ScenarioEngine` | `scenario/scenario_run.hpp` |
| `TimelineRecord`, the record of `run --timeline` | `scenario/timeline.hpp` |

The files of the reader, the engine and the timeline are listed in [code-map-scenario.md](code-map-scenario.md). `scenario_catalog()` is in `src/scenario_check.cpp`.

- Tests: `tests/scenario` (the reader and the engine, linked without the launcher's library, core and SIL Kit; the boundary), `tests/launch` (the timeline file as the launcher writes it, `test_scenario_timeline.cpp`)
- `ctest -R`: `^launch\.` (the reader and the engine; `-L scenario` for the part in `tests/scenario`), `^scenario\.` (the boundary)

### `libs/runner`

The run of the simulation: the registry, the controller, the child processes, the Hub, the scenario's steps, the time and stop commands with their rules, and what the run saw (internal; `launch.*` tests it, `runner.*` guards its boundary). It uses SIL Kit and the processes, and it knows no request file, output format or command line: `libs/launch` links it, not the other way round. The public headers reach no SIL Kit header; the parts of a run are behind `RunnerImpl`. Headers of `runner/detail/` are for the launcher's own parts (`run_words.hpp` is read by its output) and for tests.

Public headers:

| Name | Location |
|---|---|
| What a run saw, as a value in parts: `RunOutcome` with `setup`, `start`, `end` (how the simulation ended and why), `control` (what the control agents dropped), `scenario` (the scenario and its timeline file) and `close` (how the launcher's connection closed), then `timing`, `participants`, `outside`, `time_changed`, `time_lock`, `real_time_peers`, `traffic`. `assess_run()` judges it and `end_reason()` says why it ended | `runner/run_outcome.hpp` |
| `RunPlan` (passed check with `--connect` bridges at end, `members` of `RunMember` marking `--connect` bridges and targets, config directory, controller step, start speed, pre-step hold, limits, log/timeline paths), `plan_run()` (pure), `planned_outcome()` | `runner/run_plan.hpp`, `src/run_plan.cpp` |
| `run_file()` inputs: `RunRequest`, `RunObservers` (`runner/run_events.hpp`: `write_line`, `interrupt_name`, `before_start`), `RunLent` (controls or stop requests, control server, `RunEventSink`), and `RunLimits` (test-shortened waits) | `runner/run_plan.hpp`, `runner/run_events.hpp` |
| `RunChoices` (`run_choices()` in `launch/run.hpp`): `run_file()` copies request fields for `plan_run()` without retaining `RunRequest` across run threads; run parts read plan, observers, and controls via `detail::RunContext` (`tests/runner/test_run_plan.cpp`) | `runner/run_plan.hpp`, `src/run_plan.cpp` |
| `StopRequests`, the requests to stop that the caller of `run_file()` or `test_file()` owns and lends (the count the run reads, and the source of the first request); `StopKind` (operator, signal, supervisor), the four sources the library knows (`stop_source::kStopCommand` and the others) with their names, and `stop_kind()`. The signal and console-event names stay in the CLI | `runner/stop_requests.hpp` |
| `RunControls` (`Phase`, `phase_name()`, lent `StopRequests`, `TimeCommands`; `Phase::Ended` ends time commands first); `run_file()` refuses lent controls mismatched on `start_paused()`, `scenario()`, `allow_scenarios()`, or `control_server()` (`set_control_server()`) | `runner/run_controls.hpp` |
| `RunControls::submit_dynamic_scenario()`, `complete_dynamic_scenario()`, and `RunState` (`RunControls::publish()` combines static `scenario` and `TimeCommands::State::dynamic_scenario_running` into `RunState::scenario` and notifies observer on change) | `runner/run_controls.hpp` |
| `TimeCommands` (and `detail::TimeCommandsAccess` helpers `begin_dynamic_scenario()` and `end_dynamic_scenario()`, which update `TimeCommands::State::dynamic_scenario_running` and emit `state` atomically around dynamic execution) | `runner/time_commands.hpp` |
| The tools of a run that its parts share and the tests read: the participants' arguments (`detail::participant_arguments()`), the waits, this computer's addresses, the counts and the link lines of the bridges of `--connect`, the participants' lines and log names | `runner/detail/run_detail.hpp` |
| Control acceptance rules: `decide()` (by entry and run state; table in `src/control_rules.cpp`), `allowed()` (argument range without args), `always_refused()` (control-server write during a scenario, or `ControlSituation::dynamic_scenario_running`) | `runner/control_rules.hpp` |
| Control refusal reason codes `reason::*` (including `reason::kScenariosNotAllowed`, `reason::kScenarioBusy`, `reason::kScenarioCheckFailed`; pure) | `runner/control_rules.hpp` |
| `RunTraffic` (the result's `traffic`) | `runner/traffic.hpp` |
| `RunEvents`, the interface through which the parts of a run tell what happens while it lasts (the registry, the participants, the lines, the findings, the virtual time), with the values they pass (`ParticipantState`, `TimeEvent`); the caller's functions that the run calls back (`RunObservers`) and where a control server listens (`ControlServerInfo`). The run's parts include this header and not `events.hpp`: they do not know how the events are written | `runner/run_events.hpp` |
| `Command`, a command as it was read and as `TimeCommands` decided it | `runner/command.hpp` |

Implementation:

| What | Location |
|---|---|
| `run --connect` bridges as run-only participants after file participants (`detail::with_bridges()`), marked `RunMember::outside` in `RunPlan::members` by `plan_run()` (not a config field; file participants with `role: bridge` have none) | `src/run_connect.cpp` |
| Starting and watching `--connect` bridges: `RunStart::wait_for_bridges()`, `detail::stops_run()` in `look_at_children()` and `RunWatch::watch()`, `gone_before_start()`, findings `connect-failed` and `connect-lost` (`run_assess.cpp`) | `src/run_connect.cpp`, `src/run.cpp`, `src/run_participants.cpp`, `src/run_start.cpp`, `src/run_watch.cpp` |
| `outside-time-changed` (first time-changing command noted under lock by `TimeCommands::apply()`, read by `RunWatch::settle()` after `detach()`, judged by `time_changed_findings()` in `run_assess.cpp`) and bridge last line (`RunOutput::on_line()` under output lock) | `src/run_connect.cpp`, `src/run_assess.cpp` |
| `run --connect` bridge stats parsing: `detail::read_outside_counts()` reads `ethernet_bridge::format_statistics()` and `can_bridge::format_statistics()` (`launch.read_outside_counts_reads_the_lines_the_bridges_print`); `kOutsideDroppedKeys` in `run_detail.hpp` lists lost-frame keys | `src/run_outside.cpp` |
| `outside` event cadence & final counts: `detail::OutsideNote` paces `outside` events; `RunOutput::on_line()` stores counts under output lock (suppressing lines except last via `take_counts()`); `RunWatch::watch()` emits `outside_due()`; `RunParticipants::note_last_lines()` saves final counts | `src/run_outside.cpp` |
| Bridge link & bus health: `detail::OutsideState` accumulates `read_outside_link_line()` and `read_outside_stats()` (link/bus down spans, error-passive time); `outside_lost()` stops the run (`connect-lost`) after `RunLimits::outside_lost_after`; `take_link()` fills `RunOutside::link` | `src/run_outside.cpp` |
| Bridge device sharing (`device`, `marked`, `shared`, `peers` in `OutsideState`): `detail::foreign_sharing()` removes `RunParticipants::own_bridges()`; `RunOutput::outside_shared()` tracks sharing (`RunStart::wait_for_bridges()`, `RunWatch` `kOutsideSharedAfter`, `--strict`, `outside-device-shared`) | `src/run_outside.cpp`, `src/run_assess.cpp` |
| `RunState::outside` & `connect-nothing-received`: `OutsideState::facts()` (`sent_without_answer()`) builds state entries; `RunOutput::tell_outside()` pushes to `RunControls::set_outside()` (lock order: output, then `TimeCommands`; `EventStream::state()` writes them); `run_assess.cpp` builds `outside-*` | `src/run_outside.cpp`, `src/run_assess.cpp` |
| The order of a run from its setup to the end of its participants (`Runner`). `run_file()` sees it through `runner/detail/runner.hpp`, which reaches no SIL Kit header and none of the run's private headers; the parts of the run are behind a pointer (`RunnerImpl` in `src/runner_impl.hpp`) | `runner/detail/runner.hpp`, `src/runner_impl.hpp`, `src/run.cpp` |
| The classes that share the work of `run` | `src/run_*.cpp`, `src/time_commands.cpp` |
| `detail::ConnectionOf` owns the run's Hub (`RunControl`), registry, controller, and transport in close order; `Runner::run()` holds it alone until closing hands it to `detail::close_connection_within()` (`close_within()` in `runner/detail/run_close.hpp`) | `src/run_connection.hpp` |
| Closing-thread isolation: if closing hits its timeout, the closing thread retains `ConnectionOf` and reaches nothing else in the run (see the top comment in `src/run.cpp`), so `run_file()` destroys `Runner` normally | `src/run_connection.hpp`, `src/run.cpp` |
| This computer's addresses (the URI shown to other computers) | `src/host_addresses.cpp` |
| The watch of the running simulation (`RunWatch::watch()`), what is settled when it is over (`RunWatch::settle()`: the scenario's end, the timing, the traffic, how the simulation ended), and `StandStill`, which reports that virtual time does not advance | `src/run_watch.cpp` |
| Standalone passive CAN monitor session (`CanMonitorSession`, `CanMonitorBatch`, `CanMonitorSessionOptions`) behind the runner's SIL-Kit-free boundary: joins an external loopback registry in `LifecycleMode::Autonomous` with `virtual_time = std::nullopt`, taps CAN networks RX-only with `accept_untimed = true` via `RunCanRecorder`, and enforces `untap()`-before-`stop()` teardown | `runner/detail/can_monitor_session.hpp`, `src/can_monitor_session.cpp`, `src/run_can_recorder.{hpp,cpp}` |

The comment at the top of `run.cpp` and the class comments in each `run_*.hpp` describe the role of each class that shares the work of `run`, and which thread handles which state under which lock.

- Tests: `tests/runner` (the run's parts that need no launcher's library: the judgement, the close, the traffic, the rules of the controls, the plan; the boundary), `tests/launch` (the run with the event stream and the report, `test_run.cpp`, `test_run_controls.cpp`, `test_events.cpp`)
- `ctest -R`: `^launch\.`, `^launch_run\.` (the parts and the run; `-L runner` for the part in `tests/runner`), `^runner\.` (the boundary)

### `libs/launch`, `tools/launch`

`libs/launch/src` has five parts, one directory each: `usecases/` (`check.cpp`, `connections.cpp`, `execution_runtime.cpp`, `monitor.cpp`, `run_file.cpp`, `serve.cpp`, `test.cpp`), `request/` (`request.cpp`, `request_read.cpp`), `probe/` (`probe.cpp`), `format/` (outputs and `exit_codes.hpp`), and `endpoints/` (`command_input.cpp`, `control_server*.cpp`, `run_control_server.hpp`).

The public headers below stay flat in `include/vehicle_sil/launch/`. Include boundaries are in "Layers in `libs/launch`" of [architecture.md](architecture.md#layers-in-libslaunch); put each new file in the part whose job it does.

Public headers:

| Name | Location |
|---|---|
| `check_file()`, `Checked` (always carrying `file_sha256` and `hot_eligibility`), `HotEligibility`, `evaluate_hot_eligibility()`, and `--scenario` (`format_text()`, `format_json()`) | `launch/checked.hpp` |
| Host probing: `find_executable()`, `executable_status()`, `find_tool()`, `bridge_tools()`, `run_tool()`, `read_config_file()`, `read_config_stdin()` (`check --text-from-stdin`), `read_scenario_file()`, `files_beside()`, `environment_value()` | `launch/probe.hpp` |
| Saved `--describe` support for `check_file()`: `DescribeSource` (`describe_by_running()`, `describe_from_saved()`), `read_saved_descriptions()`, `write_saved_descriptions()`, `executable_stamp()` | `launch/probe.hpp` |
| `vehicle_sil_launch connections`: `list_connections()`, `list_connections_for()`, `connections_of()` (each bridge asked once per backend), `prefix_targets()`, `interpret_list()` (`tool-*`), `quoted_for_shells()`, and outputs | `launch/connections.hpp` |
| Connection target checks & merging: `check_requested()` (`--request`/`--connect`), `merge_connect()`, `connect_for_config()`, and `unknown_connect_network()` (validates explicit CLI `--connect` networks before stripping `none` or `--network` filtering) | `launch/connections.hpp` |
| `run_file()`, its result (`RunReport`; `format_run_text()` and `format_run_json()` write it), what a run borrows (`RunLent`) and the control server as the run sees it (`ControlEndpoint`) | `launch/run.hpp` |
| `ExecutionRuntime`, `ExecutionSink`, `ExecutionStatus`, `LauncherState`, `ConfigMetadata`, `LauncherEnd`, `ExecutionEnd`: transport-agnostic runtime managing Prepare, Run, Stop, Time commands, spontaneous `status` events, embedded post-transition `status` in `prepare` and `result`, and Shutdown for both resident `serve` and single-run `serve --once` | `launch/execution_runtime.hpp` |
| `Serve` (thin NDJSON adapter over `ExecutionRuntime` for `vehicle_sil_launch serve` and `serve --once`) | `launch/serve.hpp` |
| Standalone passive CAN monitor (`vehicle_sil_launch monitor`): `MonitorRequest`, `validate_monitor_request()`, `MonitorStop`, `handle_monitor_stdin_command()`, `format_monitor_frame_line()`, and `run_monitor()` (text or Events v4 NDJSON without `"run"`, loopback-only `--registry`, 1–32 `--network` names, `--stdin-commands`, `--timeout-ms`) | `launch/monitor.hpp` |
| `RunRequest` value split into `RunIntent` (user: variant, params, scenario, `allow_scenarios`, `--disable`, `--enable`, `--manual`, `--connect`, `--time-policy`, speed, `--start-paused`, `--strict`) and `RunHost` (caller: file, tool/log paths, limits, timeline, control server, stdin commands) | `launch/request.hpp` |
| Request cross-field rules: pure `validate_request()` emits `usage` findings (`--param`, `--timeline`, `--allow-scenarios`, `--start-paused`); `check_file()`, `run_file()`, `test_file()` (`TestOptions::request`) resolve paths (`CheckOptions` holds `file_only`, `params_for_many`, `fastest_by_default`) | `launch/request.hpp`, `src/request/request.cpp` |
| CLI parsing & error order: `read_request()` and `run()` (`tools/launch/cli_request.cpp`, `tools/launch/cli_spec.cpp`) call `validate_request()` at 3 points and refuse the first finding (with `--request`, once after all args); tested in `tests/launch/test_request.cpp` | `tools/launch/cli_request.cpp`, `tools/launch/cli_spec.cpp` |
| `--request` file parsing: pure `read_request_file()` and `read_request_intent()` built on `YamlReader` (rejects unknown/duplicate keys); `with_request_file()` and `merge_connect()` overlay CLI arguments field by field | `launch/request.hpp`, `src/request/request_read.cpp` |
| Request origin & path resolution: `RunRequest::origin` (`RequestOrigin` in `config/config.hpp`) attributes `validate_request()` and `time_lock_findings()` messages; `connect_for_config()` (`config/check.hpp`, `check_report.cpp`) drops unused networks (`connect-network-unused`); `check_file()` resolves scenario beside config | `launch/request.hpp`, `src/request/request.cpp` |
| Request file I/O & tests: `probe.cpp` reads the file (`read_request_file_text()`), `tools/launch/main.cpp` only names it (`read_request_argument()`); tested in `tests/launch/test_request_file.cpp`, `launch_cli.request`, `launch_cli.connect`, and `launch_run.connect_request` | `src/probe/probe.cpp`, `tools/launch/main.cpp` |
| `RunEventSink`, the per-run event interface that extends `RunEvents` with `phase()`, `check()`, `command()` and `state()` (`run_file()` and `RunLent::events` use this interface) | `launch/run_sink.hpp` |
| `EventStream`, which writes the Events v4 (`vehicle_sil_events: 4`) stream of `serve` and `serve --once` and implements `RunEventSink` | `launch/events.hpp` |
| `parse_command()` and `CommandInput`, which read the commands of `--stdin-commands` | `launch/command_input.hpp` |
| `format_timeline_json()`, which writes the file of `run --timeline` from the record and the scenario's result | `launch/timeline_format.hpp` |
| `format_control_metrics_json()` and `format_control_metrics_internal_error_json()`, pure JSON formatters for `run --control-metrics` (`vehicle_sil_control_metrics: 1`) | `launch/control_metrics_format.hpp` |

Implementation:

| What | Location |
|---|---|
| The overall flow of the check (`check_file()`), `evaluate_hot_eligibility()`, and pure C++20 FIPS 180-4 SHA-256 (`detail::sha256_hex()`) | `src/usecases/check.cpp`, `src/usecases/sha256.{hpp,cpp}` |
| Looking at the computer: the file system (where an executable or a bridge is, the configuration, scenario and points files), the environment (`PATH`, `VEHICLE_SIL_LISTEN_ON_NETWORK`) and the processes run for their output. The rules get what was found as values (`executable_finding()` in `config.cpp` gets the file's status) or as functions (`ConnectTools`, `ScenarioContext::read_file`); one exception left: `bridge_working_directory()` in `connect.cpp` makes a relative directory absolute | `src/probe/probe.cpp` |
| The file of saved descriptions (`check --write-descriptions`, `--descriptions`; JSON of the launcher's own, read only by the same version) and the `DescribeSource` that takes from it | `src/probe/saved_descriptions.cpp` |
| Atomic sibling temp-file + rename writer (`write_control_metrics_file()`, declared in `launch/probe.hpp`) for `run --control-metrics` | `src/probe/write_file.cpp` |
| Pure JSON formatting for `run --control-metrics` | `src/format/control_metrics_format.cpp` |
| The networks of the check's JSON as the executable described them (`write_reported_networks()`) | `src/format/reported_networks.cpp` |
| `connections`: the bridges' lists read (`TargetReader`) and passed on with every key (`write_node()`), the lists the launcher makes, the text and the JSON. The bridges run through `run_tool()` of `src/probe/probe.cpp` (`bridge_tools()`), as their `--describe` | `src/usecases/connections.cpp` |
| The check output | `src/format/check_format.cpp` |
| The result of a wrong command line or an internal error (JSON, result event) | `src/format/error_result.cpp` |
| `run_file()`: the check, the run's own controls and control server, `prepare_dynamic_scenario()` (dynamic `run_scenario` loading, param precedence, overflow and `samples` validation), the `Runner`'s two stages, the timeline file | `src/usecases/run_file.cpp` |
| `ExecutionRuntime`: explicit `LauncherState` (`unprepared`, `cold_only`, `preparing`, `ready`, `running`, `ending`, `contaminated`) and run state machine, `prepare()`, `start_run()`, `stop_run()`, `send_time_command()`, `send_dynamic_scenario()`, `status()`, `request_shutdown()`, and `run_loop()` | `src/usecases/execution_runtime.cpp` |
| `Serve`: NDJSON adapter mapping `ServeCommand` and `EventStream` onto `ExecutionRuntime` | `src/usecases/serve.cpp` |
| Standalone passive CAN monitor loop (`run_monitor()`), request validation, stdin stop handling, text formatting, and Events v4 (`hello`, `can_status`, `can_batch`, `can_dropped`) streaming over `CanMonitorSession` | `src/usecases/monitor.cpp` |
| Reading the commands of `--stdin-commands` and `serve` (`parse_command()`, `parse_serve_command()`, `prepare`, `status`, `stop.force`, `run_scenario`, inline `intent`) | `src/endpoints/command_input.cpp` |
| The command line, and the stdin and stdout threads | `tools/launch/main.cpp` |
| Control Server (`run --control`, when `VEHICLE_SIL_BUILD_CONTROL_SERVER=ON`): `run_file()` creates it from `RunHost::control` before the check, starts it between `Runner::prepare()` and `Runner::run()` (`src/run.cpp`), and stops it on return; the caller destroys `RunReport::ended_control_server` | `libs/launch/src/endpoints/control_server.cpp` |
| `ControlEndpoint` interface (`launch/run.hpp`) and request validation / lifecycle adapter called by `run_file()` | `libs/launch/src/endpoints/run_control_server.hpp` |

- Tests: `tests/launch`, `tests/multi_host`
- `ctest -R`: `^launch\.` (no processes), `^launch_cli\.` (`check`), `^launch_run\.` (`run`), `^multi_host\.`

`tests/multi_host` simulates 2 computers with Linux network namespaces. Where it cannot create the namespaces, it prints the reason and skips. With `VEHICLE_SIL_REQUIRE_MULTI_HOST=1`, it fails instead of skipping.

### `tools/common`

Command-line handling shared by the executables (target `vehicle_sil_cli`).

| What | Location |
|---|---|
| Argument handling | `vehicle_sil/cli/args.hpp` |
| `write_text()`, which writes UTF-8 text to stdout and stderr (UTF-16 to a Windows console) | `vehicle_sil/cli/console.hpp` |
| Handling arguments and paths as UTF-8 | `vehicle_sil/cli/utf8.hpp` |

- Tests: `tests/unit`
- `ctest -R`: `^unit\.`

### `examples/integrate_ecus` (example for the guide "Integrate and run several ECUs")

| File | Details |
|---|---|
| `dashboard_v1/main.cpp` | The same code as the dashboard ECU of `examples/ecu_main`, except that the network name is `VehicleCAN` |
| `simulation.yaml` | The engine and this ECU (`check` reports `unknown-network`) |
| `simulation.two-buses.yaml` | `VehicleCAN` added to `networks` |
| `simulation.fixed.yaml` | The dashboard ECU replaced with the one of `examples/ecu_main` |
| `simulation.network-names.yaml` | `simulation.yaml` with `network_names` on the dashboard ECU |
| `simulation.second-engine.yaml` | `simulation.fixed.yaml` with a second engine ECU, changed with `j1939_nodes` |
| `scenarios/engine_speed.yaml` | Scenario |

- Build: with `VEHICLE_SIL_BUILD_EXAMPLES`, the executable and the YAML files go to `build/<preset>/examples/integrate_ecus/`. The engine and the rebuilt dashboard ECU are used from the neighboring `examples/ecu_main/` through relative paths.
- `ctest -R`: `^launch_docs\.`

What `launch_docs.integrate_ecus` (`tests/launch/integrate_ecus.cmake`) compares:

- The files with the guide's blocks
- The keys of the `--describe` and `check --json` excerpts
- `check` of the 4 configuration files, `--disable Dashboard`
- The result of `run` and the output of the dashboard ECU
- `run` with a scenario

### `simulation.two-pcs.yaml` in `examples/ecu_main` (example for the guide "Run on several computers")

- Tests: `multi_host.docs` compares this file and its `check` output with the blocks of the guide [howto/multi-pc.md](howto/multi-pc.md).
- `ctest -R`: `^multi_host\.docs`

### `schema/` (JSON Schemas for configuration files and scenarios)

| File | Details |
|---|---|
| `schema/simulation.schema.json` | Configuration file |
| `schema/peer.schema.json` | Standalone peer definition (`vehicle_sil_peer: 1`) |
| `schema/scenario.schema.json` | Scenario |
| `schema/scenario-template.schema.json` | Scenario template (`vehicle_sil_scenario_template: 2`) |
| `schema/run-request.schema.json` | Request file of `check --request` and `run --request` (the code that reads it: `libs/launch/src/request/request_read.cpp`) |
| `schema/timeline.schema.json` | The file that `run --timeline` writes. It describes launcher output, for the tools that read it. It is in `schema/` of the tools archive, not staged into the template archive's `schema/` |
| `schema/control-metrics.schema.json` | The file that `run --control-metrics` writes. It describes launcher output, for the tools that read it. It is in `schema/` of the tools archive, not staged into the template archive's `schema/` |
| `gui/protocol/dashboard.schema.json` | Dashboard |

The configuration file and scenario schemas are for completion and checking in editors; the launcher does not read them. The code that the launcher uses to read files is the configuration reader (`libs/config/src/config_reader.hpp` and `libs/config/src/config*.cpp`: `config.cpp`, `config_match.cpp`, `config_networks.cpp`, `config_participants.cpp`, `config_variables.cpp`, `config_variants.cpp`, `config_j1939.cpp`) and the scenario's reader (`libs/scenario/src/scenario_reader.hpp` and the files it names).

| Where the copies are | Details |
|---|---|
| `schema/` in the template archive | Staged automatically by `copy_template()` in `scripts/_package/tools.py` (`TEMPLATE_SCHEMAS` in `scripts/_package/common.py`: configuration, scenario, scenario template, request file and dashboard schemas; no duplicate copies are tracked under `template/schema/`) |
| `schema/` in the tools archive | The same schemas, `timeline.schema.json`, and `control-metrics.schema.json` (`template/get_tools.py` copies all of them to the project's `schema/`) |
| Build directory | Copied at configure time when the examples are built (top-level `CMakeLists.txt`) |

Line 1 of an example YAML file copied to the build directory points to the schema copied there.

- Tests: `tests/schema/test_schemas.py` (split modules `tests/schema/test_schema_*.py` — `test_schema_request.py`, `test_schema_timeline.py`, `test_schema_project_gui_codec.py`, `test_schema_metrics_benchmark.py` — can also be run standalone)
- `ctest -R`: `^schema\.` (the part that needs no launcher also runs in `schema` of `scripts/verify-python.py`)

What `test_schemas.py` checks:

- The YAML files of the examples, the template and the documentation pass the schemas
- Passing and failing samples are run through both the schemas and `check`
- The keys of each mapping, the network kinds and the step kinds are the same as those that the launcher's error messages list
- The keys are in the tables of the documentation
- `template/schema/` holds no tracked copies and `TEMPLATE_SCHEMAS` in `scripts/_package/common.py` covers every template YAML modeline target from its canonical source
- Line 1 of the example and template YAML files points to a schema
- A schema copy exists where line 1 of an example copied to the build directory points
- The reference timeline files (`tests/launch/timeline/`), the fixtures of the timeline page (`gui/timeline/tests/fixtures/`) and the timeline file of an example run pass the timeline schema, and malformed files fail it

This test needs a Python with PyYAML and jsonschema (`uv sync`; on Windows, `mingw-w64-ucrt-x86_64-python-jsonschema` of MSYS2). Without them, configure prints the reason and does not register the test. CI confirms that `schema.files_and_launcher` is registered in `linux-gcc-debug`.

## What to update together

### `check` and `run` output

Where to change:

- The output of `vehicle_sil_launch check` and `run` (`libs/launch/src`)
- The result of a run: why it ended (`end_reason()`), the result (`RunReport::result()`) and the sentence for people (`RunReport::message()`) in `libs/launch/src/format/run_report.cpp`; the exit code and `ok` of each result in the one table of `libs/launch/src/format/exit_codes.hpp` (also the exit codes of `check` and `connections`)
- `examples/ecu_main/simulation.yaml`

Documentation to update:

- [simulation-config.md](simulation-config.md), [simulation-check.md](simulation-check.md), [simulation-run.md](simulation-run.md), [simulation-events.md](simulation-events.md): the code blocks directly after a `<!-- ... -->` line (compared by `launch_cli.docs` and `launch_run.docs`)
- The guides in [howto/](howto/): the copies of the blocks with the same markers (next entry)

Code and files to update:

- `examples/ecu_main/simulation.live.yaml` (the configuration file for working from the GUI; the run chooses the speed and stop time): `launch_run.live` confirms that it has the same participants and networks as `simulation.yaml`.
- `template.check_and_run` checks the template's file of the same name.
- `simulation.live.dashboard.yaml` in the build directory is a copy of `simulation.dashboard.yaml` made by CMake.
- The deterministic Events v4 scenario launcher stub (`gui/server/tests/stub_launcher.py`) and in-process runtime harness (`gui/server/tests/fake_runtime.py`) used by the GUI tests.
- `scripts/verify-gui.py --launcher <path>` verifies the real launcher's Events v4 (`serve` and `serve --once`) and `check --json` contract against the GUI server.

For how the blocks are compared and where the examples with errors are placed, see "[Documentation examples and tests](code-map-testing.md#documentation-examples-and-tests)".

### Output and code copied into the guides

Where to change:

- The output of `check` and `run` (same as the previous entry)
- The code of `examples/ecu_main` (including `scenarios/`) and `examples/launch_control`

Documentation to update:

- The guides in [howto/](howto/): the output code blocks (`launch_cli.docs` and `launch_run.docs` compare them with the reference blocks that have the same markers)
- The guides in [howto/](howto/): code quoted without a marker (not compared; keep it in sync by hand)

For the markers and tests of each guide, see "[Documentation examples and tests](code-map-testing.md#documentation-examples-and-tests)".

### Check rules and `code`

Where to change:

- `libs/config/src/check_rules_internal.hpp` and `libs/config/src/check_rules*.cpp` (`check_rules.cpp`, `check_rules_participant.cpp`, `check_rules_j1939.cpp`, `check_rules_network.cpp`)
- The code that reads configuration files is `libs/config/src/config_reader.hpp` and `libs/config/src/config*.cpp` (`config.cpp`, `config_match.cpp`, `config_networks.cpp`, `config_participants.cpp`, `config_variables.cpp`, `config_variants.cpp`, `config_j1939.cpp`)

Documentation to update:

- The table of `code` values in "[Checks](simulation-check.md#checks)" in [simulation-check.md](simulation-check.md) (no test compares this table; keep it in sync by hand)

### Request fields and the request file

What a check, a run or a test is asked to do is one value, `RunRequest`. The command line and the request file both fill it; the library checks it.

Where to change:

- A field: `RunIntent` (the user's choices) or `RunHost` (the caller's) in `libs/launch/include/vehicle_sil/launch/request.hpp`. A field that a check, a run or a test reads is passed to `check_file()`, `run_file()` or `test_file()` through the request, not as another option.
- A rule about fields that do not go together: `validate_request()` in `libs/launch/src/request/request.cpp`, the one place for such rules (a finding of code `usage`). A rule about what a value means for the configuration file is a check rule (see "Check rules and `code`").
- The command line: `tools/launch/main.cpp` turns arguments into fields and calls `validate_request()`. Its `cli::UsageError` is for the form of an argument (a missing or malformed value, an option that another command does not take), not for rules about meaning.
- The request file: `read_request_file()` in `libs/launch/src/request/request_read.cpp` is its only reader. An argument wins over the file field by field (`with_request_file()`); the GUI server only writes the file.
- Exit codes: the one table in `libs/launch/src/format/exit_codes.hpp` (0 passed or stopped by the operator, 1 failed, 3 file unreadable or setup failed, 4 usage error, `kExitIncomplete` a scenario cut short, `kExitInterrupted` interrupted). `check`, `connections` and `test` use the same file.

Code and files to update:

- `schema/run-request.schema.json` (`schema.files_and_launcher` compares the keys with the launcher)
- The fields that the GUI server validates and turns into a request file (`REQUEST_FIELDS`, `RunRequest` and `CheckTextRequest` in `gui/server/src/vehicle_sil_gui/contracts/`, `ConfigService.build_intent()` in `gui/server/src/vehicle_sil_gui/config_service.py`, and `request_text()` in `python/vehicle_sil_control/protocol.py`; see [the GUI map](code-map-gui.md#launcher-request-and-targets))

Documentation to update:

- [simulation-run.md](simulation-run.md#request-files---request) ("Request files (`--request`)") and the options table of [simulation-config.md](simulation-config.md)
- [simulation-run.md](simulation-run.md#exit-codes) ("Exit codes") and the exit code table of [simulation-check.md](simulation-check.md)

Tests: `tests/launch/test_request.cpp` (the rules), `tests/launch/test_request_file.cpp` (the file), `launch_cli.request`, `launch_run.connect_request` (the launcher as a process).

### Configuration file or scenario keys

For scenario-specific changes, see [variants and parameters](code-map-scenario.md#variants-and-scenario-parameters) and [scenario changes](code-map-scenario.md#scenarios).

Where to change:

- Keys of configuration files or scenarios, value forms, network kinds, step kinds (the configuration reader in `libs/config/src/config_reader.hpp` and `libs/config/src/config*.cpp`, and the scenario's reader in `libs/scenario/src/scenario_reader.hpp` and the files it names)

Code and files to update:

- `schema/simulation.schema.json`, `schema/scenario.schema.json` (and `python3 tests/schema/test_schemas.py --sync` to sync `schema/scenario-template.schema.json`): give every key a `description`. Editors show it as the description of the key. (`scripts/package.py` stages the template archive's `schema/` directly from these canonical files and `gui/protocol/dashboard.schema.json`.)
- The lists that the unknown-key error messages use (`k...Keys` at the top of `libs/config/src/config*.cpp` — `config.cpp`, `config_networks.cpp`, `config_participants.cpp`, `config_variables.cpp`, `config_variants.cpp`, `config_j1939.cpp` — and `libs/scenario/src/scenario_reader.hpp`)
- The samples in `tests/schema/test_schemas.py` (`CONFIG_SAMPLES`, `SCENARIO_SAMPLES`)
- For a key of the request file: `schema/run-request.schema.json`, `kKeys` in `request_read.cpp`, `REQUEST_SAMPLES`, the table of the keys in `docs/simulation-run.md`, and how `with_request_file()` lays an argument over it

How the key branches relate to the lists:

- Most of the code that reads files accepts keys in branches (`key == "..."`) and prints a separate list in the unknown-key message.
- When you add a branch, add the key to the list too.
- The tests compare the list, not the branches. If you forget the list, the schema passes the tests without the new key.

To add a step kind:

1. Add one `step_<kind>` to `definitions` in `scenario.schema.json` (the keys of that kind and the 2 time keys).
2. Add one line to `oneOf` of `definitions.step`.

Rules:

- The schema must not reject a file that the launcher reads (`check` reports the errors that the schema cannot reject).
- Where in doubt, make the schema loose, and add a passing and a failing form to the samples in `test_schemas.py`.
- When you add an example or template YAML file (`examples/`, `template/`), write `# yaml-language-server: $schema=<relative path to the schema>` on line 1.
- Do not change the number of lines of the comments at the top of existing examples. The line numbers of findings and steps appear in the output in the documentation and in the GUI tests.

Tests:

- `schema.files_and_launcher`

### `network_names` in the configuration file

`network_names` is a participant's network name map.

Where to change:

- Reading it, and the errors that the configuration file alone shows: `read_network_names()` and `check_network_names()` in `libs/config/src/config_participants.cpp`
- Merging the lines of a variant: `lay_network_names()` (`libs/config/src/config_variants.cpp`); turning them into arguments: `map_network_arguments()` (`libs/config/src/config_participants.cpp`)
- The network names that the check rules and the output look at

Rules:

- Check rules, tables, and JSON `networks` read reported networks only through `seen_networks()` (`libs/config/src/check_networks.cpp`), called by `SeenEcu::seen_networks()` (`libs/config/include/vehicle_sil/config/detail/seen_ecu.hpp`); reading `description.networks` directly misses the rename.
- `launch.described_networks_are_read_in_one_place` (`cmake/VehicleSilCheckDescribedNetworks.cmake`) scans `.networks`, `->networks`, and `::networks` in `libs/launch` and `tools/launch`; only `config.networks` is exempted, so avoid naming other struct members `networks`.
- When adding a rule or output, add a renamed-network case to `tests/config/test_check.cpp`.
- `detail::participant_arguments()` (`libs/runner/src/run_participants.cpp`) is the one place that builds the arguments of `run`. The start, the command of `manual` and the `participant` event use the same list (`--map-network` and `--j1939-node` come after the rest; with `describe: false`, after the placeholders are replaced; then `--sample-every-step` for a participant whose values the run's scenario reads, `RunMember::sample_every_step`).

Documentation to update:

- "[Matching network names (`network_names`)](simulation-config.md#matching-network-names-network_names)", the key table and the variant table in [simulation-config.md](simulation-config.md)
- `network-map-*`, `unknown-network`, `single-participant` and `network_map` in the JSON in [simulation-check.md](simulation-check.md)
- `network-names` in `features` in [simulation-events.md](simulation-events.md)
- The schema (`schema/simulation.schema.json` and its copy in the template)

Tests:

- `^launch\.` (`tests/config/test_config.cpp`, `tests/config/test_check.cpp`, `tests/runner/test_run.cpp`)
- `launch_run.network_names`: ECUs with different names communicate on one bus, a variant changes the map, the command of `manual` and the event, an executable that cannot take `--map-network`
- `schema.files_and_launcher`

### `j1939_nodes` in the configuration file

For the engine's types and implementation, see [J1939 engine](code-map-j1939.md#libsj1939-engine).

`j1939_nodes` gives a participant's J1939 nodes other addresses and NAME fields than its executable's code.

Where to change:

- Reading it, and the errors that the configuration file alone shows: `read_j1939_nodes()` and `check_j1939_nodes()` in `libs/config/src/config_j1939.cpp`
- Merging the entries of a variant: `lay_j1939_nodes()` (`libs/config/src/config_variants.cpp`); turning them into arguments: `j1939_node_arguments()` (`libs/config/src/config_j1939.cpp`; the text of an entry is `ecu_executable::format_j1939_node_argument()`, which `ecu_main` reads back)
- Applying the entries to the reported nodes: `seen_networks()` in `libs/config/src/check_networks.cpp`, with `j1939::apply_node_overrides()`
- The findings about the entries, and how `address-conflict`, `address-shared` and `name-conflict` say to fix them: `check_j1939_node_entries()` and `conflict_fix()` in `libs/config/src/check_rules_j1939.cpp`
- The `features` word that each setting needs: `kJ1939NodeSettingFeatures` in `vehicle_sil/config/config.hpp` (a setting added later gets its own word)

Rules:

- `seen_networks()` is the only place that applies the entries in the launcher. The rules read the outcome (`SeenNetwork::j1939_matches`, `unmatched_j1939_entries()`) and do not match again.
- The check and the executable apply the same rules (`vehicle_sil/j1939/node_override.hpp`). `launch.j1939_nodes_match_like_the_network_does` passes the same scenes through `seen_networks()` and a `j1939::Network`.
- An entry that takes no node keeps that participant's nodes on that network out of the rules of the addresses and NAMEs (`Rules::j1939_held`).

Documentation to update:

- "[Matching J1939 addresses and NAMEs (`j1939_nodes`)](simulation-config.md#matching-j1939-addresses-and-names-j1939_nodes)", the key table and the variant table in [simulation-config.md](simulation-config.md)
- `j1939-node-*`, `address-conflict`, `address-shared`, `name-conflict`, the participant table and `j1939_nodes` in the JSON in [simulation-check.md](simulation-check.md)
- `j1939-nodes` in `features` in [simulation-events.md](simulation-events.md)
- The schema (`schema/simulation.schema.json` and its copy in the template)

Tests:

- `^launch\.` (`tests/config/test_config.cpp`, `tests/config/test_check.cpp`, `tests/runner/test_run.cpp`, `tests/config/test_j1939_nodes_match.cpp`)
- `launch_run.j1939_nodes`: 2 copies of one ECU communicate with an entry, the check says which entry to write without one, a variant changes the entry, the command of `manual` and the event, a `describe: false` participant, an executable that cannot take `--j1939-node`
- `schema.files_and_launcher`

### Events, stdin commands, `version --json`

When changing events or commands consumed by the GUI, also check [GUI implementation and tests](code-map-gui.md#guiserver-guiprotocol-guiclient-guiweb) and the stub launcher and protocol examples listed under [Run traffic](#run-traffic-traffic).

Where to change:

- The Events v4 stream of `serve` and `serve --once` (including `scenario_start`, `scenario_result`, `scenario_step.scenario_id`), the commands of `--stdin-commands` and `serve` (`run_scenario`), `version --json` (`"dynamic-scenarios"` in `kFeatures`) (`libs/launch/src/format/events.cpp`, `libs/launch/src/endpoints/command_input.cpp`, `tools/launch/cli_*.cpp`)
- `result` and `result.scenarios[]` (`write_scenario_json()` with `include_start_ms`): `format_result_event()` in `libs/launch/src/format/run_format.cpp` (emitted via `RunEventSink::enqueue_result()` and `wait_result()`, or `EventStream::result()`), and dynamic scenario `RunReport::result()` roll-up in `libs/launch/src/format/run_report.cpp`.
- `command`, `phase`, and `state` events: `TimeCommands::apply()` (`TimeCommands::OnCommand`), `RunControls::set_phase()`, `RunControls::publish()`, and `TimeCommands` state changes (`TimeCommands::OnChange`) invoke `RunControls::Observers`.
- Event sink wiring: `ExecutionRuntime` (`libs/launch/src/usecases/execution_runtime.cpp`) wires `RunControls::Observers` to the per-run `RunEventSink` from `ExecutionSink::open_run()` (backed by `EventStream` in `Serve`); standalone `run_file()` writes to `RunLent::events` via `RunEventSink`.

Documentation to update:

- [simulation-events.md](simulation-events.md) ("Programmatic use"): the table of events and `state` values, the table of commands, the `features` table
- [simulation-events.md](simulation-events.md) ("Programmatic use"): the event examples (`launch_run.events` compares them byte for byte after substitution)
- "[Slow readers and readers that stop reading](simulation-events.md#slow-readers-and-readers-that-stop-reading)" in [simulation-events.md](simulation-events.md) ("Programmatic use"), when you change the invariants below
- [simulation-config.md](simulation-config.md): the table of arguments, when you change `--events-stall-ms`

Decisions for each change:

- When you add an event or a key, decide whether to add a name to `features`.
- If you change a meaning, raise `kEventsFormat`.
- Keep `kFeatures` in `events.hpp` and the `features` table in the documentation in sync by hand.
- When you add a `state` of `participant`, add it to the `state` table.
- When you add a finding, review `detail::settled_findings()` (whether it may be streamed midway).

Rules:

- The invariants of the thread that writes events and of the queue are described in the comment of `EventStream` in `events.hpp`. Make the documentation match it.
- The invariants are: the thread that produces events does not wait for the reader; only `log` may be dropped; and the time after which the launcher stops waiting for a reader that does not read.
- That time is set by `--events-stall-ms` (`events_stall_timeout()` and `kMinEventsStallMs` in `tools/launch/main.cpp`; the default is `EventStreamOptions::stall_timeout`).

Tests:

- `^launch\.` (`tests/launch/test_events.cpp`)
- `launch_run.events_stalled`, `events_slow`, `events_nonblocking`

### Timing of `run`

Speed, pause, stepping and lateness behind real time.

Where to change:

- `TimeCommands` in `libs/runner/src/time_commands.cpp`
- Time lock setup: `check_file()` invokes `on_time_lock` right after reading the configuration (before any `--describe`), and `run_file()` passes the lock to `RunControls::set_time_lock()`; until then `TimeCommands::apply()` queues non-stop commands in order until `set_time_lock()` decides them or `detach()` refuses them on config failure.
- Uniform shutdown: `RunControls::set_phase(Phase::Ended)` detaches `TimeCommands` before publishing phase and state under `TimeCommands`' mutex so every run (including one that never started) ends the same way; `run_file()` also closes runs that exit via exception.
- Time lock control rows (`ControlSituation::time_locked`, `time_free`) and `--time-policy free` caution: `libs/runner/src/control_rules.cpp`.
- The notes `outside-time-changed` and `unsynchronized-time-changed`: `time_changed_findings()` in `run_assess.cpp`, from `RunOutcome::time_changed`, `time_lock` and `real_time_peers` (`detail::real_time_peers()` in `time_plan.cpp`)
- Whether a time command, a stop or a write is taken, and the message of the refusal: the rows in `libs/runner/src/control_rules.cpp` (one place for `TimeCommands::apply()`, `RunControls::allowed()` and the control server's `observe_only`; a stop from standard input goes through `TimeCommands::apply()` too, as a control server's does; the rows are tested in `tests/runner/test_control_rules.cpp`)
- `detail::plan_time_step()` (the default time step of the controller), `detail::coarse_time_step()` and `RunTiming::actual_speed()` in `time_plan.cpp` (declared in `time_plan.hpp`; `check.cpp` uses it without `run.hpp`)
- `time_lock()`, `planned_speed()` and `time_lock_findings()` in `time_plan.cpp`: whether a run that is connected outside the simulation keeps real time (`--time-policy`), the speed it starts at, and the findings `outside-*` of the check. `check_file()` puts the result in `CheckReport::time_lock`, and the run reads the speed from there
- `RunNotes::note_time()` in `run_notes.cpp` (when a `time` is written; whether a look counts as standing still: `detail::noted_standing()` in `run_notes.hpp`. `paused` of `state` is `RunControls`' in `run_controls.cpp`)
- The event `state`: what is in it and when it is told, `RunControls::compose()` and `publish()` in `run_controls.cpp` (`paused` and `speed` come from `facts_of()` in `time_commands.cpp`, `pacing` from `detail::PacingWatch` in `run_pacing.hpp`); that only the latest one waits to be written, `EventStream::emit()` in `events.cpp`
- `RunWatch::note_timing()` in `run_watch.cpp`
- The time gate: `libs/core/src/simulation_controller.cpp`
- The gate's state and the lateness calculation: `libs/core/src/time_gate.cpp` (it has no clock)
- Waiting until a deadline: `libs/core/src/deadline_waiter.cpp`

Documentation to update:

- "[Running at a set speed (`speed`)](simulation-run.md#running-at-a-set-speed-speed)" in [simulation-run.md](simulation-run.md) (the definition of lateness, what happens when the run is late, time steps and ECU steps)
- [simulation-config.md](simulation-config.md): the table of configuration file keys; [simulation-run.md](simulation-run.md): the `timing` table; [simulation-events.md](simulation-events.md): the `time` and `command` events, the table of commands and the `features` table
- [simulation-run.md](simulation-run.md): the table of findings (`behind-real-time`, `coarse-time-step`)
- "[Pause, step and speed (time gate)](internals/virtual-time.md#pause-step-and-speed-time-gate)" in [internals/virtual-time.md](internals/virtual-time.md), when you change the definition of lateness
- simulation-config.md, when you change the definition of lateness

Rules:

- The definition of lateness is described in the comment of `TimeControlOptions` (`simulation_controller.hpp`). Make the documentation match it.
- The thread that reads stdin passes commands to the gate (without waiting). Do not add anything that waits inside the lock of `TimeCommands`.
- Check lateness numbers with the tests `core.time_gate_model_*`, examples with fixed times. Tests that use real time make one-sided checks only.

Tests:

- `core.time_gate_model_*`, `core.virtual_time_gate_*`, `core.*deadline_waiter*`
- `^launch\.`
- `launch_run.realtime`, `on_time`, `late`, `stall`, `speed_change`, `step_width`, `pause_step`, `run_until_stdin`, `state_on_arrival`, `paused_failures`, `time_usage`, `connect_time_changed`

### Participants you start yourself

`manual` and `--manual`. `run` does not own the process, so it learns of a failure only when the participant leaves the simulation.

Where to change:

- The code that reads them: `libs/config/src/config_participants.cpp` (`manual`) and `libs/config/src/config_variants.cpp` (`--manual` override)
- The code that prints a command instead of starting the process: `RunParticipants::show_manual()` and `detail::shell_command_line()` in `libs/runner/src/run_participants.cpp`
- Waiting for the start: `RunStart::wait_for_start()` in `run_start.cpp`
- The end: `RunParticipants::end_manual()`

Documentation to update:

- "[Starting a participant yourself (`manual`, `--manual`)](simulation-config.md#starting-a-participant-yourself-manual---manual)" in [simulation-config.md](simulation-config.md) and its examples (compared by `launch_run.manual`)
- [simulation-events.md](simulation-events.md): `manual` of the `participant` event, `manual-participants` of `features`
- "[Run the ECU from a debugger](howto/first-ecu.md#run-the-ecu-from-a-debugger)" in [howto/first-ecu.md](howto/first-ecu.md) (shows the same stderr lines and result table with the name `Cooler`; not compared, so keep it in sync by hand)
- The start deadline in "[The launcher's Control Server (`vehicle_sil_launch run --control`)](internals/control.md#the-launchers-control-server-vehicle_sil_launch-run---control)" in [internals/control.md](internals/control.md), when you change the values below

If you change the start limit, the `--start-timeout-ms` passed to the ECUs (`detail::ecu_start_timeout_ms()`) or the default registry port (`kManualRegistryUri`), update the same section of simulation-config.md and the start deadline in internals/control.md.

Tests:

- `launch_run.manual` (the example in docs)
- `launch_run.manual_*` (one per situation; `ctest -R '^launch_run\.manual'`)
- `launch.a_participant_started_by_hand_from_the_file_or_the_command_line`
- `launch.the_command_to_start_a_participant_by_hand_is_quoted_for_the_shell`

### Run traffic (`traffic`)

`traffic` in the run result: the J1939 frames sent and received on each network, and `delivered`.

Where to change:

| What | Location |
|---|---|
| The tap and the scenario's queue | `RunSamples` in `libs/runner/src/run_samples.cpp` |
| The latest few counts kept for each participant | `TrafficLatest` in `libs/runner/src/run_traffic.cpp` |
| Building the result | `count_traffic()` |
| `senders`, `receivers` and `delivered` of a network | The functions of `TrafficNetwork` |
| The network names and the positions of the counters, from the schema of the hello | `traffic_schema()` |
| Who is on which network | `traffic_plan()` (from `seen_networks()`) |
| Reading at the end | `RunWatch::settle()` in `run_watch.cpp` (`RunSamples::finish()`), which `Runner::run()` calls after `RunWatch::watch()` |
| The text and the JSON | `traffic_text()` and `write_run_json()` in `run_format.cpp` |

Documentation to update:

- "[Network traffic (`traffic:`)](simulation-run.md#network-traffic-traffic)" in [simulation-run.md](simulation-run.md) (how to read the line, how the counts are taken, what `sent` means, the table of reasons for not counting, the cases that differ from run to run), and the `traffic` table in "JSON"
- The `run` output examples in `simulation-run.md`, `scenario.md`, `simulation-config.md`, `simulation-events.md`, `howto/first-ecu.md` and `howto/scenario-tests.md` (the blocks that `launch_run.docs`, `launch_run.scenario` and others compare)
- `run-traffic` in `features`
- "[Samples the launcher receives (`RunSamples`)](internals/control.md#samples-the-launcher-receives-runsamples)" in [internals/control.md](internals/control.md)
- The GUI's stub launcher (`gui/server/tests/stub_launcher.py`), in-process runtime harness (`gui/server/tests/fake_runtime.py`), and protocol test fixtures (`gui/server/tests/test_protocol_examples.py`, `gui/client/src/testing/protocol-fixtures.ts`)

Rules:

- Inside the tap, only replace a participant's sets of counts and push onto the scenario's queue (no waiting, no call to the Hub).
- Keep no queue for `traffic`: no state that overflows while nobody takes anything out.
- The counts are the values of "the last step that started before the end time", so that the output does not depend on whether later samples arrived.
- Find the counters by the names that the Agent reported (`PeerInfo::sources`), and do not count those that a map applies to.
- Do not state the line as ratios (a participant that only receives is normal); `delivered` is `false` only when the counts alone settle it for every participant of the run that may be on the network.
- A participant without `--describe` may be on every network for which it has no counters (`TrafficNetwork::unplaced`: counters say where it is, not where it is not), making `delivered` of those networks `null` and printing numbers instead of `nothing sent`.
- `RunTraffic::unplaced` lists participants known on no network, each with one of two reasons: no hello by the end of the run (may vary across runs) or no counters (deterministic).
- Do not change the samples passed to the scenario (everything that the tap received after the scenario started, from the Agents of that moment; no limit; `RunSamples::scenario_begins()`).

Tests:

- `launch.the_numbers_are_those_of_the_last_step_*`, `launch.when_the_samples_come_*`, `launch.only_a_few_samples_are_kept_*`, `launch.a_flood_while_nobody_looks_*`, `launch.a_network_says_whether_*`, `launch.every_network_of_the_file_*`, `launch.a_participant_that_is_not_counted_says_why` (`tests/runner/test_traffic.cpp`)
- `launch.the_text_for_people`, `launch.the_json_report`
- `launch_run.traffic`: the same output in every run with the 2 ECUs of the example, buses split and joined with `network_names`, an ECU that declares no variables, participants that are not counted, a network on which nobody is known to be
- `^launch_run\.scenario`, `control_server.launcher`

### Launcher limits

Single sources:

- Numeric bounds: `schema/simulation.schema.json` (`definitions/millis/maximum`), `schema/run-request.schema.json` (`speed`, `stop_at_ms`, `late_tolerance_ms`, `record_after_fail_ms`), `schema/scenario.schema.json` (`end_ms`)
- Schema-external exit codes and protocol strings (`manual_stays_line`, `scenario_client`): `schema/shared-constants.json`

Code to update:

- C++: `libs/ecu/include/vehicle_sil/ecu/executable.hpp`, `libs/config/include/vehicle_sil/config/config.hpp`, `libs/launch/include/vehicle_sil/launch/run.hpp`, `libs/launch/include/vehicle_sil/launch/execution_runtime.hpp`, `libs/runner/include/vehicle_sil/runner/run_events.hpp`, `tools/common/include/vehicle_sil/cli/args.hpp`
- Python: `python/vehicle_sil_control/protocol.py`, `python/vehicle_sil_control/grpc_helpers.py`, `gui/server/src/vehicle_sil_gui/runtime.py` (`_FILE_ONLY_EXIT_CODES`; other GUI server modules import from `vehicle_sil_control`)
- TypeScript: `gui/client/src/client.ts`, `gui/client/src/protocol/server-http.ts`, `gui/web/src/app/run/speed-picker.ts`, `gui/web/src/app/run/run-page.ts`

Tests:

- C++: `launch.shared_values_numeric_bounds_match_schemas`, `launch.shared_values_exit_codes_and_strings_match_manifest`, and the `static_assert`s in `tests/launch/test_shared_values.cpp`
- Python: `tests/control_server/test_serve_unit.py` and `gui/server/tests/test_contracts.py`
- TypeScript: `gui/client/src/shared-constants.spec.ts`, `gui/web/src/app/run/speed-picker.spec.ts`, and `gui/web/src/app/run/run-page.spec.ts`
